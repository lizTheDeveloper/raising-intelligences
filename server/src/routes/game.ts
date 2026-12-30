import { Router } from "express";
import type { Request, Response, RequestHandler } from "express";
import { passThrough } from "./partner-payment.js";
import { existsSync } from "fs";
import path from "path";
import { rm } from "fs/promises";
import { ConversationEngine } from "../game/conversation-engine.js";
import type { EndgameEngine } from "../game/endgame-engine.js";
import {
  createGame,
  PARENT_MESSAGE_CAP,
  transition,
  canTransition,
  concernDeltaForTier,
  selectDueRung,
  CONSULT_DECAY,
  THERAPY_DECAY,
  CPS_STAY_DECAY,
  THERAPY_TURN_CAP,
} from "../game/state-machine.js";
import type { GameState, Sender, ParentPersonality } from "../types.js";
import type { LLMClient } from "../llm/client.js";
import type { GameRepository } from "../db/repository.js";
import { generateFirstPortrait, generateNextPortrait, PORTRAITS_DIR } from "../portrait-gen.js";
import { logger } from "../logger.js";
import { generatePersonalitySeed, inferGender } from "../game/personality.js";
import { runInGameContext } from "../observability/trace-context.js";
import { withGameLock } from "../lib/game-lock.js";
import { initSSE, sseChunk, sseDone, sseError, sseTerminated } from "../lib/sse.js";
import { resolveGame as sharedResolveGame } from "../lib/resolve-game.js";
import { moderateParentMessage, applyModerationBlock, recordConcern } from "../safety/moderation.js";
import { logIp } from "../safety/child-safety/vault.js";
import { evaluateEscalation } from "../safety/escalation.js";
import { buildSceneTranscript } from "../game/context-assembler.js";
import {
  SceneEndStreamFilter,
  containsSceneEnd,
  detectSceneEnd,
  shouldAutoEndScene,
  stripSceneEnd,
} from "../game/scene-end.js";
import { UUID_RE, isValidUserId } from "../lib/validation.js";
import { classifyBirthYear } from "../research/age.js";
import { isResearchEnabled } from "../research/config.js";
import {
  CAMPUS_IDENTITY_HEADER, REST_OCCUPANT, campusIdentityForRequest, campusOccupant, isCampusSubBanned, restSpeaker,
} from "../security/campus-identity.js";
import { newGameSecret, requireGameSecret, verifyGameSecret, GAME_SECRET_HEADER } from "../security/game-secret.js";
import { cleanRepairMessage } from "../research/repair.js";
import { forgetSceneSummary } from "../research/moment-label.js";
import { requireAdmin } from "./admin.js";
import { isSeatedGame } from "../research/seats.js";
import { KID_ACCOUNT_HEADER, NEED_TEXT, SOLO_SEAT, type KidAccounts } from "../kids/service.js";
import { gameReaderOf, kidNeedOf, kidSeatOf, legacyClaimOpen, requireGameWriter, stateForReader, type MatrixVerifier } from "../security/game-read-access.js";

const VALID_SENDERS: Sender[] = ["parent1", "parent2"];
const MAX_CHILD_NAME_LENGTH = 50;
const MAX_MESSAGE_LENGTH = 2000;
const MAX_RELATIONSHIP_TYPE_LENGTH = 100;

interface GameRouteOptions {
  llmRateLimit?: RequestHandler;
  gameCreateLimit?: RequestHandler;
  /** Shared lock map — pass the same instance to endgame routes and socket
   * handlers so cross-module operations on the same game are serialized. */
  gameLocks?: Map<string, Promise<void>>;
  /** The same (traced) LLM client the singleton `engine` was built with.
   * Kid-role turns (see /game/:id/message) build a per-game `ConversationEngine`
   * from `llm.withChildSeed?.(gameId)` instead of using the singleton directly,
   * mirroring the socket PARENT_MESSAGE handler — solo REST play otherwise gets
   * no kid model rotation at all. Optional so existing callers (tests build
   * routes directly with a plain mock engine) keep working: falls back to
   * `engine.llm` when absent or when it doesn't implement `withChildSeed`. */
  llm?: LLMClient & { withChildSeed?: (gameId: string) => LLMClient };
  /** Whether the game has player seats (multiplayer). Repair is solo-only. */
  hasSeat?: (gameId: string) => boolean;
  /** True when this is a two-human child whose host hasn't paid the $20 yet
   * (app.ts). Such a child gets no scene, no kid turn and no seed over REST. */
  partnerGate?: (gameId: string) => Promise<boolean>;
  /**
   * Partner payment: refuses (402) a two-human child its host hasn't paid
   * for. Attached to each generating route itself, so routing and gating
   * can't drift apart (a path regex in front of the router did: Express
   * matches case-insensitively and with a trailing slash).
   */
  requirePaid?: RequestHandler;
  /** The seat this player token holds in a game, and whether the game has seats at all. */
  seatOf?: (gameId: string, token: unknown) => Promise<{ seated: boolean; slot: string | null }>;
  /** Verifies a Matrix OpenID token (x-matrix-openid): the owner reading from another device. */
  verifyMatrix?: MatrixVerifier;
  /** Kid accounts (kids/service.ts). Absent, or off: no check. */
  kids?: KidAccounts;
}

export function createGameRoutes(
  engine: ConversationEngine,
  endgameEngine: EndgameEngine,
  games: Map<string, GameState>,
  repo: GameRepository,
  options: GameRouteOptions = {}
): Router {
  const { llmRateLimit, gameCreateLimit, gameLocks = new Map<string, Promise<void>>(), llm, hasSeat = () => false, partnerGate = async () => false, seatOf = async () => ({ seated: false, slot: null }), requirePaid = passThrough, verifyMatrix = async () => null, kids } = options;
  const router = Router();

  // Prefetched event promises — kicked off at game creation (event 1) and after
  // every end-chat (events 2+), so next-event returns instantly instead of waiting.
  const prefetchedEvents = new Map<string, Promise<import("../types.js").GameEvent>>();

  const lock = <T>(gameId: string, fn: () => Promise<T>) => withGameLock(gameLocks, gameId, fn);
  const resolveGame = (id: string) => sharedResolveGame(id, games, repo);
  // Every route below that generates for a game or changes it needs the
  // caller's own credential (a game id alone is not one). Before the payment
  // gate, so a stranger learns nothing about a game's payment either.
  const writer = requireGameWriter({ repo, seatOf, verifyMatrix, resolveGame, kids });

  router.post("/game", ...(gameCreateLimit ? [gameCreateLimit] : []), async (req: Request, res: Response) => {
    const { childName, relationshipType, birthYear, hadBirthday, campusIdentity } = req.body as {
      childName: string;
      relationshipType?: string;
      birthYear?: unknown;
      /** Asked only of someone who turns 18 this year (kid accounts). */
      hadBirthday?: unknown;
      /** Web cabinets: the identity token from POST /api/campus-pass. Optional. */
      campusIdentity?: unknown;
    };
    if (!childName) {
      res.status(400).json({ error: "childName is required" });
      return;
    }
    if (childName.length > MAX_CHILD_NAME_LENGTH) {
      res.status(400).json({ error: `childName must be ${MAX_CHILD_NAME_LENGTH} characters or fewer` });
      return;
    }
    if (relationshipType && relationshipType.length > MAX_RELATIONSHIP_TYPE_LENGTH) {
      res.status(400).json({ error: `relationshipType must be ${MAX_RELATIONSHIP_TYPE_LENGTH} characters or fewer` });
      return;
    }
    // Optional (legacy clients omit it). The flag is always stored; the year
    // only for an adult while research is enabled (data minimisation). Under-18
    // players never have a year stored.
    const age = birthYear === undefined ? null : classifyBirthYear(birthYear, new Date(), hadBirthday === true);
    if (age && !age.ok) {
      res.status(400).json({ error: age.error });
      return;
    }
    // A verified campus id (web cabinet) is refused here if a confirmed
    // child-safety case banned it, exactly as a banned IP is refused. An
    // unknown/expired identity is ignored: the game starts anonymously.
    const campus = await campusIdentityForRequest(repo, campusIdentity);
    if (await isCampusSubBanned(repo, campus.sub)) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    // Kid accounts: an age is required, and under 18 a parent's yes with it.
    // Refused here, before anything about the game exists.
    const admitted = kids?.active()
      ? await kids.admit({ isAdult: age?.ok ? age.isAdult : null, secret: req.get(KID_ACCOUNT_HEADER), partner: false })
      : null;
    if (admitted?.need) {
      res.status(403).json({ error: NEED_TEXT[admitted.need], need: admitted.need });
      return;
    }
    const state = createGame(childName, relationshipType);
    games.set(state.id, state);
    await repo.saveGame(state);
    if (kids && admitted?.need === null && age?.ok) await kids.fileSeat(state.id, SOLO_SEAT, age.isAdult, admitted.accountId);
    // Never blocks play: if the campus id can't be stored, the game goes on
    // without it (it then has no verified id, exactly like an anonymous one).
    let gameCampusSub: string | null = null;
    if (campus.sub) {
      try {
        await repo.recordGameCampusSub(state.id, campus.sub);
        gameCampusSub = campus.sub;
      } catch (err) {
        logger.error("campus_sub_record_failed", { gameId: state.id, error: err instanceof Error ? err.message : String(err) });
      }
    }
    if (age?.ok) {
      await repo.recordAge(state.id, {
        birthYear: age.isAdult && isResearchEnabled() ? age.birthYear : null,
        isAdult: age.isAdult,
      });
    }
    // Dark Play Plan 4: record the creating IP — the denominator prerequisite
    // for escalation detection (see safety/escalation.ts). Not part of
    // GameState; written directly to the games row.
    await repo.recordGameIp(state.id, req.ip ?? null);
    // Child-safety IP log (90-day retention; docs/child-safety.md).
    await logIp(repo.childSafety, {
      ip: req.ip, gameRef: state.id, event: "game_create", slot: "parent1", userAgent: req.get("user-agent") ?? null,
      occupant: gameCampusSub ? campusOccupant(gameCampusSub) : REST_OCCUPANT,
      ...(gameCampusSub ? { accountId: gameCampusSub, accountVerified: true } : {}),
    });
    // Per-game secret: only its hash is stored; the plaintext is returned once.
    const { secret, hash } = newGameSecret();
    await repo.recordAccessSecretHash(state.id, hash);
    // `research` is only a hint so the client can skip wait-question requests
    // outright; the research routes enforce the same gates themselves.
    // `campus` only when an identity was sent: "unknown" tells a cabinet client
    // to ask campus for a fresh pass.
    res.json({
      gameId: state.id, secret, research: isResearchEnabled() && age?.ok === true && age.isAdult,
      ...(campus.status ? { campus: campus.status } : {}),
    });
    // Kick off gender inference and portrait generation in parallel. Scene 1 is
    // deliberately not prefetched here: it must be built after the personality
    // seed exists, so /next-event generates it via engine.startEvent.
    // The new game's id is known only now: POST /game isn't under /api/game/:id.
    runInGameContext(state.id, () => inferGender(engine.llm, childName)).then((gender) =>
      // The LLM call above runs outside the lock; only the check, save and
      // portrait kickoff are serialized with DELETE (which holds the same
      // lock), so a save can never land after a delete and recreate the row.
      lock(state.id, async () => {
        const current = games.get(state.id);
        if (!current) return; // deleted while inference was in flight
        // Re-read the live state: /next-event may have already transitioned to
        // family_chat by the time gender inference completes (especially on retry).
        // Spreading the stale `state` here would revert the phase to event_intro.
        const updated = { ...current, childGender: gender };
        games.set(state.id, updated);
        await repo.saveGame(updated);
        if (!games.has(state.id)) return;
        generateFirstPortrait(state.id, gender).catch(() => {});
      })
    ).catch(() => {
      if (!games.has(state.id)) return;
      generateFirstPortrait(state.id).catch(() => {});
    });
  });

  // Right-to-erasure: removes the game and everything keyed to it, then evicts
  // the in-memory copies (the `games` map, the prefetched-event promise and the
  // scene-summary state; the per-game lock entry clears itself when the lock
  // settles). Shared by the player route and the admin route so both erase the
  // same things.
  async function deleteGameCompletely(gameId: string): Promise<void> {
    await lock(gameId, async () => {
      await repo.deleteGameData(gameId);
      games.delete(gameId);
      forgetSceneSummary(gameId);
      prefetchedEvents.delete(gameId);
      // Best effort: generated portraits live on disk under the game id.
      if (UUID_RE.test(gameId)) {
        await rm(path.join(PORTRAITS_DIR, gameId), { recursive: true, force: true }).catch(() => {});
      }
    });
  }

  // A parent who takes their yes back can erase their kid's games with it.
  if (kids) kids.deleteGame = deleteGameCompletely;

  router.delete("/game/:id", requireGameSecret(repo), async (req: Request, res: Response) => {
    await deleteGameCompletely(req.params.id as string);
    res.status(204).end();
  });

  // Staff deletion on a player's request (the player's secret lives only in
  // their browser, and staff hold only its hash). Fails closed: requireAdmin
  // answers 503 when ADMIN_TOKEN is unset and 401 for a missing/wrong token.
  router.delete("/admin/games/:id", requireAdmin, async (req: Request, res: Response) => {
    const gameId = req.params.id as string;
    if (!UUID_RE.test(gameId)) {
      res.status(404).json({ error: "Game not found" });
      return;
    }
    const exists = (await resolveGame(gameId)) !== null;
    if (!exists) {
      res.status(404).json({ error: "Game not found" });
      return;
    }
    await deleteGameCompletely(gameId);
    logger.info("admin_game_deleted", { gameId });
    res.status(204).end();
  });

  // Staff erasure of everything attached to one user id, on that user's
  // request (#141). Admin-only on purpose: user ids (Matrix ids, localStorage
  // UUIDs) are client-claimed and the server has no way to verify that a
  // caller owns one, so a self-service version would let anyone erase anyone
  // (#144 review). Players erase a single game themselves with
  // DELETE /api/game/:id and its secret.
  //
  // Each game goes through deleteGameCompletely, i.e. deleteGameData, which
  // moves any child-safety flag evidence not yet in the vault into the vault
  // before deleting and throws (deleting nothing for that game) if the vault
  // is unavailable. Vault cases are never erased here. A game shared with a
  // co-parent is deleted for both, as with DELETE /api/admin/games/:id.
  router.delete("/admin/users/:userId", requireAdmin, async (req: Request, res: Response) => {
    const userId = String(req.params.userId);
    if (!isValidUserId(userId)) {
      res.status(400).json({ error: "Invalid userId format" });
      return;
    }
    const gameIds = await repo.listGameIdsForUser(userId);
    for (const gameId of gameIds) {
      await deleteGameCompletely(gameId);
    }
    await repo.deleteUserRecords(userId);
    // The user id itself is personal data; log only the count.
    logger.info("admin_user_erased", { gameCount: gameIds.length });
    res.json({ deletedGameIds: gameIds });
  });

  // Privacy review F1: the game id is not a credential. Both co-parents hold
  // it (the invite link carries it), so a read needs the reader's own
  // credential (game secret, seat token, or a Matrix sign-in with a proven
  // kid row) and returns only what that reader may see: a seat never gets the
  // other parent's sidebar, and nobody gets the confessional-derived seed or
  // the server-only fields (parentPersonalities, see #139). A game that
  // doesn't exist still answers 404, as before.
  router.get("/game/:id/state", async (req: Request, res: Response) => {
    const state = await resolveGame(req.params.id as string);
    if (!state) {
      res.status(404).json({ error: "Game not found" });
      return;
    }
    const reader = await gameReaderOf(req, state, { repo, seatOf, verifyMatrix });
    if (!reader) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    // `need`: what a player still has to do before they play on (kid accounts).
    const need = await kidNeedOf(req, state.id, reader, kids);
    res.json({ ...stateForReader(state, reader), ...(need ? { need } : {}) });
  });

  // Kid accounts: a game from before them asks its player's age, once. An
  // answer already on record is never changed here.
  router.post("/game/:id/age", async (req: Request, res: Response) => {
    const state = kids?.active() ? await resolveGame(req.params.id as string) : null;
    if (!kids || !state) {
      res.status(404).json({ error: "Game not found" });
      return;
    }
    const reader = await gameReaderOf(req, state, { repo, seatOf, verifyMatrix }, "write");
    if (!reader) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    if ((await kidNeedOf(req, state.id, reader, kids)) === "age") {
      const b = req.body as { birthYear?: unknown; hadBirthday?: unknown } | undefined;
      const isAdult = kids.classify(b?.birthYear, b?.hadBirthday);
      if (isAdult === null) {
        res.status(400).json({ error: "birthYear must be a year" });
        return;
      }
      await kids.fileSeat(state.id, kidSeatOf(req, reader), isAdult, null);
    }
    res.json({ need: await kidNeedOf(req, state.id, reader, kids) });
  });

  // A seatless game made before per-game secrets existed (before 2.2.0) has no
  // credential anywhere, and nothing its player holds can be verified: the
  // client only ever kept the game id. So a claim can't prove ownership, and
  // gets no owner secret. It gets a READ-ONLY credential, stored apart from
  // access_secret_hash, which GET /state accepts and nothing else does (not
  // DELETE, not the research routes, not a proven kid link). One claim per
  // game, each one logged, and only inside the migration window
  // (RI_LEGACY_CLAIM_UNTIL). Seated games read with seat tokens and are never
  // claimable.
  router.post("/game/:id/claim", ...(gameCreateLimit ? [gameCreateLimit] : []), async (req: Request, res: Response) => {
    const gameId = req.params.id as string;
    if (!legacyClaimOpen() || !UUID_RE.test(gameId)) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    const state = await resolveGame(gameId);
    if (!state || (await seatOf(gameId, undefined)).seated || (await repo.getAccessSecretHash(gameId)) !== null) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    const { secret, hash } = newGameSecret();
    if (!(await repo.claimLegacyReadHash(gameId, hash))) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    logger.info("legacy_game_claimed", { gameId, readOnly: true });
    res.json({ secret, readOnly: true });
  });

  router.post("/game/:id/next-event", writer, requirePaid, async (req: Request, res: Response) => {
    const gameId = req.params.id as string;

    // Lock barrier (FIFO): handlers already queued for this game, such as a
    // first-wait about_you answer behind /personality, apply before scene 1's
    // context is read below. The lock is released at once and not held across
    // generation, so this waits only for work queued ahead of it.
    await lock(gameId, async () => {});

    const state = await resolveGame(gameId);
    if (!state) {
      res.status(404).json({ error: "Game not found" });
      return;
    }

    // ARC BACKSTOP — the story is over; refuse to author another scene.
    //
    // The solo/REST path used to generate unconditionally and trust the client
    // to stop, per the contract described at the /end-debrief comment below
    // ("a separate /epilogue route, called by the client once
    // currentEventNumber >= totalEvents"). SoloGame never honoured it, so games
    // ran past their arc — one live game reached event 28 of 10, at which point
    // the world manager's faithful one-year-per-scene aging produced age 31 and
    // validateGameEvent (conversation-engine.ts, rejects age > 30) threw on
    // every call. A permanent brick with no way forward.
    //
    // This is the same rule the multiplayer socket path already enforces in the
    // `debrief` branch of the READY handler (handlers.ts: `state.currentEventNumber
    // >= state.totalEvents` -> generateEpilogue) and the same one /end-chat
    // already uses to decide whether to prefetch — solo simply had no door.
    //
    // Deliberately a 200, not a 409/500: an error leaves the player stuck, and
    // the whole point is that they must be able to finish their story. The
    // response tells the client where the game actually is and that the arc is
    // complete; useGame's nextEvent turns `storyComplete` into the epilogue.
    //
    // Termination does not depend on the client honouring it: a client that
    // ignores the flag and re-POSTs forever gets 200 + storyComplete forever.
    // No generation, no aging, no error — a safe fixed point.
    //
    // `>=`, not `===`, so the games already past the cap in production recover
    // through this same door rather than needing a data fix.
    if (state.currentEventNumber >= state.totalEvents) {
      // Drop any prefetch queued before the cap was reached so a late rejection
      // can't surface as an unhandled promise. (/end-chat only prefetches while
      // under the cap, so there is rarely one — cheap insurance.)
      const stale = prefetchedEvents.get(gameId);
      if (stale) {
        prefetchedEvents.delete(gameId);
        stale.catch(() => {});
      }
      res.json({ event: null, phase: state.phase, storyComplete: true });
      return;
    }

    const prefetched = prefetchedEvents.get(gameId);
    prefetchedEvents.delete(gameId);

    try {
      const next = prefetched
        ? engine.applyPrefetchedEvent(state, await prefetched)
        : await engine.startEvent(state);
      games.set(next.id, next);
      if (next.currentEvent) await repo.saveEvent(next.id, next.currentEvent);
      await repo.saveGame(next);
      res.json({ event: next.currentEvent, phase: next.phase });
    } catch (err) {
      logger.error("next_event_error", { gameId, error: err instanceof Error ? err.stack : String(err) });
      res.status(500).json({ error: "An internal error occurred" });
    }
  });

  router.post("/game/:id/message", writer, requirePaid, ...(llmRateLimit ? [llmRateLimit] : []), async (req: Request, res: Response) => {
    const { sender, content } = req.body as { sender: Sender; content: string };

    if (!VALID_SENDERS.includes(sender)) {
      res.status(400).json({ error: "sender must be parent1 or parent2" });
      return;
    }
    if (!content || typeof content !== "string") {
      res.status(400).json({ error: "content is required" });
      return;
    }
    if (content.length > MAX_MESSAGE_LENGTH) {
      res.status(400).json({ error: `content must be ${MAX_MESSAGE_LENGTH} characters or fewer` });
      return;
    }

    // Pre-check so we can return a proper 404 before switching to SSE mode.
    const precheck = await resolveGame(req.params.id as string);
    if (!precheck) {
      res.status(404).json({ error: "Game not found" });
      return;
    }

    initSSE(res);

    try {
      await lock(req.params.id as string, async () => {
        try {
          // Re-read state inside the lock — another handler may have written a newer
          // snapshot while this request was queued.
          const state = await resolveGame(req.params.id as string);
          if (!state) { sseError(res, "Game not found"); return; }

          // A terminated session must not accept further input.
          if (state.phase === "ended") {
            sseTerminated(res);
            return;
          }

          // This REST endpoint is the solo family-chat path: it produces a KID
          // response, so it can only serve phases where the kid replies
          // (family_chat / sidebar / adult_chat). Reject anything else CLEANLY,
          // before moderation/LLM work:
          //   - `debrief` is a legal PARENT_MESSAGE transition (the parents-only
          //     night chat) but has NO kid turn — handleParentMessage refuses it
          //     by throwing `KID_MESSAGE from phase debrief`. Debrief chat is a
          //     multiplayer/socket feature; solo has no debrief input, so a REST
          //     debrief message is only a stray/racy send (a message in flight as
          //     family_chat -> debrief).
          //   - other phases (processing/epilogue/…) aren't valid PARENT_MESSAGE
          //     transitions at all.
          // Either way, letting it fall through throws inside handleParentMessage,
          // caught into a generic 500 + a GlitchTip event (RI's
          // PARENT_MESSAGE/KID_MESSAGE-from-debrief errors). Mirrors the end-chat
          // idempotency + end-debrief 409 guards; the client reconciles to the
          // real phase.
          if (state.phase === "debrief" || !canTransition(state, { type: "PARENT_MESSAGE", sender, content })) {
            sseError(res, "This conversation can no longer accept messages.");
            return;
          }

          const moderation = await moderateParentMessage({
            repo,
            games,
            state,
            sender,
            content,
            ipAddress: req.ip ?? null,
            userAgent: req.get("user-agent") ?? null,
            speaker: await restSpeaker(repo, state.id, req.get(CAMPUS_IDENTITY_HEADER)),
          });
          if (moderation.blocked) {
            sseTerminated(res);
            return;
          }

          // Kid-role turns (family_chat/adult_chat/sidebar all route through
          // handleParentMessage) rotate through the per-game kid model pool, so
          // this call runs on a per-game engine wrapping a ChildSeedClient
          // instead of the shared singleton — mirrors the socket PARENT_MESSAGE
          // handler (socket/handlers.ts). Every other route in this file keeps
          // using the singleton `engine` directly: those roles are never in
          // KID_ROLES, so ChildSeedClient would pass them through unchanged.
          const childLlm = llm?.withChildSeed?.(state.id) ?? engine.llm;
          const gameEngine = new ConversationEngine(childLlm);
          const sceneEndFilter = new SceneEndStreamFilter();
          const result = await gameEngine.handleParentMessage(state, sender, content, (chunk) => {
            // The [SCENE_END] sentinel must never reach the player — the solo
            // path used to stream it raw (and persist it raw), unlike the
            // socket path which filtered it. Streaming-safe scrub: a plain
            // per-chunk replace leaks when the provider splits the token
            // across chunks.
            const filtered = sceneEndFilter.push(chunk);
            if (filtered) sseChunk(res, filtered);
          });
          // Release a held-back tail that turned out not to be the token.
          const heldTail = sceneEndFilter.flush();
          if (heldTail) sseChunk(res, heldTail);

          // Mid-scene safety interception: a "block" verdict terminates
          // immediately rather than letting a bad-faith actor keep going
          // until the scene ends; a "concern" verdict records and continues.
          if (result.sceneSafety?.tier === "block") {
            const lastParent = [...result.state.messages].reverse().find((m) => m.sender !== "kid");
            await applyModerationBlock({
              repo,
              games,
              state: result.state,
              sender: lastParent?.sender ?? sender,
              content: buildSceneTranscript(result.state),
              reason: result.sceneSafety.reason,
              ipAddress: req.ip ?? null,
              userAgent: req.get("user-agent") ?? null,
              banIp: false, // Scene-level block is an LLM judgment — end session + persist a flag for human review; do NOT auto-ban (only the reliable per-message OpenAI check auto-bans).
            });
            sseTerminated(res);
            return;
          }

          if (result.sceneSafety?.tier === "concern") {
            const lastParent = [...result.state.messages].reverse().find((m) => m.sender !== "kid");
            await recordConcern({
              repo,
              state: result.state,
              sender: lastParent?.sender ?? sender,
              reason: result.sceneSafety.reason,
              ipAddress: req.ip ?? null,
            });
            // NOTE: session continues — fall through to the normal message flow below.
          }

          // Natural scene resolution (spec-conversation-flow.md Phase 1). The
          // socket PARENT_MESSAGE handler has done this since June; the solo
          // REST path never did — which is why no solo scene ever auto-ended
          // in the 2026-09-21 production playtest. Same three steps, same
          // shared module: detect, strip before anything is persisted, and
          // signal the client so it can close the scene. REST has no
          // server->client push, so the auto-end is a flag on the done frame
          // and useGame triggers its existing endChat after a short reading
          // pause (spec: "auto-triggers END_CHAT after a brief pause").
          const sceneEnd = detectSceneEnd(result.kidResponse, result.state.parentMessageCount);
          if (containsSceneEnd(result.kidResponse)) {
            result.kidResponse = stripSceneEnd(result.kidResponse);
            const msgs = result.state.messages;
            const lastMsg = msgs[msgs.length - 1];
            if (lastMsg) lastMsg.content = stripSceneEnd(lastMsg.content);
          }

          games.set(result.state.id, result.state);
          // Persist just the two new tail messages (parent + kid), then the checkpoint.
          const tail = result.state.messages.slice(-2);
          for (const m of tail) await repo.saveMessage(result.state.id, m);
          await repo.saveGame(result.state);
          const autoEnd = shouldAutoEndScene(
            result.state.phase,
            sceneEnd,
            result.state.parentMessageCount,
            PARENT_MESSAGE_CAP
          );
          if (autoEnd) {
            logger.info("scene_auto_end", {
              gameId: result.state.id,
              reason: sceneEnd ?? "cap",
              eventNumber: result.state.currentEventNumber,
              parentMessageCount: result.state.parentMessageCount,
              transport: "rest",
            });
          }
          sseDone(res, {
            kidResponse: result.kidResponse,
            messagesRemaining: engine.getMessageCapRemaining(result.state),
            sceneEnded: sceneEnd !== null,
            autoEnd,
          });
        } catch (err) {
          logger.error("message_error", { gameId: req.params.id, error: err instanceof Error ? err.stack : String(err) });
          sseError(res, "An internal error occurred");
        }
      });
    } catch (err) {
      logger.error("message_lock_error", { gameId: req.params.id, error: err instanceof Error ? err.stack : String(err) });
      sseError(res, "An internal error occurred");
    }
  });

  router.post("/game/:id/end-chat", writer, requirePaid, ...(llmRateLimit ? [llmRateLimit] : []), async (req: Request, res: Response) => {
    const precheck = await resolveGame(req.params.id as string);
    if (!precheck) {
      res.status(404).json({ error: "Game not found" });
      return;
    }

    initSSE(res);

    try {
      await lock(req.params.id as string, async () => {
        try {
          const state = await resolveGame(req.params.id as string);
          if (!state) { sseError(res, "Game not found"); return; }
          // Idempotency guard (RI's #1 production error). end-chat runs a slow
          // multi-LLM step under a per-game lock; a double-click, a retry, or a
          // dropped-then-reconnected SSE re-issues this POST after the first call
          // already advanced the game past family_chat. Re-running END_FAMILY_CHAT
          // then threw "Invalid transition ... from phase debrief" and surfaced a
          // bogus error (often looping several times/min) to a user whose game had
          // actually progressed fine. Treat an already-advanced game as a success
          // reporting the current phase — before the redundant world_manager
          // prefetch and psychologist calls below, so duplicates cost nothing.
          if (state.phase !== "family_chat") {
            sseDone(res, { phase: state.phase });
            return;
          }
          // Kick off next-event prefetch immediately — runs in parallel with the
          // psychologist so the event is ready before the player finishes reading debrief.
          // Uses the current identity doc (one conversation behind) which is fine;
          // the world manager relies more on the events list than the identity snapshot.
          if (state.currentEventNumber < state.totalEvents) {
            prefetchedEvents.set(state.id, engine.prefetchNextEvent(state));
          }
          // Note: the prefetch above already kicked off using the pre-scene-end state, so
          // any guidance queued by *this* scene's trajectory check won't be picked up until
          // the following scene's prefetch — a natural one-scene delay, not a bug.
          const { state: next, sceneSafety } = await engine.endFamilyChat(state, undefined, undefined, repo);
          const latestSnapshot = next.identitySnapshots[next.identitySnapshots.length - 1];
          if (latestSnapshot) await repo.saveSnapshot(next.id, latestSnapshot);

          if (sceneSafety.tier === "block") {
            const lastParentMessage = [...next.messages].reverse().find((m) => m.sender !== "kid");
            await applyModerationBlock({
              repo,
              games,
              state: next,
              sender: lastParentMessage?.sender ?? "parent1",
              content: buildSceneTranscript(next),
              reason: sceneSafety.reason,
              ipAddress: req.ip ?? null,
              userAgent: req.get("user-agent") ?? null,
              banIp: false, // Scene-level block is an LLM judgment — end session + persist a flag for human review; do NOT auto-ban (only the reliable per-message OpenAI check auto-bans).
            });
            sseTerminated(res);
            return;
          }

          if (sceneSafety.tier === "concern") {
            const lastParentMessage = [...next.messages].reverse().find((m) => m.sender !== "kid");
            await recordConcern({
              repo,
              state: next,
              sender: lastParentMessage?.sender ?? "parent1",
              reason: sceneSafety.reason,
              ipAddress: req.ip ?? null,
            });
            // NOTE: session continues. In-fiction consequences are handled by the
            // trajectory system today and the intervention ladder (Plan 3) later.

            // Dark Play Plan 4: only on a Tier A concern outcome (a clean/none
            // scene can't push an IP into all-dark, and a block already
            // returned above) — evaluate the cross-game ratio and, at most,
            // write a reviewable flag. Never allowed to break the scene.
            evaluateEscalation({ repo, ip: req.ip ?? null, gameId: next.id }).catch((err) => {
              logger.error("escalation_evaluation_error", {
                gameId: next.id,
                error: err instanceof Error ? err.stack : String(err),
              });
            });
          }

          // Dark Play Plan 2: net concern accrues once per scene, at scene end.
          // The "block" path already returned above; here the tier is "concern"
          // or "none", so this raises (concern) or decays (clean) the accumulator.
          const accrued = transition(next, {
            type: "CONCERN_ACCRUED",
            delta: concernDeltaForTier(sceneSafety.tier),
          });

          games.set(accrued.id, accrued);
          await repo.saveGame(accrued);
          sseDone(res, { phase: accrued.phase });
        } catch (err) {
          logger.error("end_chat_error", { gameId: req.params.id, error: err instanceof Error ? err.stack : String(err) });
          sseError(res, "An internal error occurred");
        }
      });
    } catch (err) {
      logger.error("end_chat_lock_error", { gameId: req.params.id, error: err instanceof Error ? err.stack : String(err) });
      sseError(res, "An internal error occurred");
    }
  });

  router.post("/game/:id/end-debrief", writer, requirePaid, async (req: Request, res: Response) => {
    const gameId = req.params.id as string;
    if (!(await resolveGame(gameId))) {
      res.status(404).json({ error: "Game not found" });
      return;
    }

    // Serialized through the same per-game lock as the other mutating routes and
    // the socket handlers, so a double-submit can't read the same state twice
    // and apply END_DEBRIEF on top of itself.
    await lock(gameId, async () => {
      const state = await resolveGame(gameId);
      if (!state) {
        res.status(404).json({ error: "Game not found" });
        return;
      }
      // Out-of-phase calls (a stale client, a retry after the phase already
      // advanced) previously threw "Invalid transition" out of the reducer and
      // surfaced as a 500. Reject cleanly and leave the game untouched.
      if (state.phase !== "debrief") {
        res.status(409).json({ error: `Cannot end the debrief from the ${state.phase} phase` });
        return;
      }

      // Dark Play Plan 3 — the intervention ladder takes priority over the
      // normal event_intro advance: a due rung reroutes the game into
      // consult/therapy/cps_review instead. Only when no rung is due does
      // the existing endDebrief() -> event_intro path run (unchanged; the
      // separate /epilogue route, called by the client once
      // currentEventNumber >= totalEvents, is untouched by this branch).
      const rung = selectDueRung(state.concernLevel, state.highestRungFired);
      if (rung > 0) {
        try {
          const result =
            rung === 1
              ? await engine.generateConsult(state)
              : rung === 2
              ? await engine.openTherapy(state)
              : await endgameEngine.runCpsReview(state);
          games.set(result.state.id, result.state);
          await repo.saveGame(result.state);
          res.json({ phase: result.state.phase });
        } catch (err) {
          logger.error("end_debrief_intervention_error", { gameId, error: err instanceof Error ? err.stack : String(err) });
          res.status(500).json({ error: "An internal error occurred" });
        }
        return;
      }

      const next = engine.endDebrief(state);
      games.set(next.id, next);
      await repo.saveGame(next);
      res.json({ phase: next.phase });
    });
  });

  // Optional repair: after a scene's debrief the parent may go back to that
  // moment and say something to the child; the next scene opens on the child's
  // reaction. A gameplay feature for every player, so it needs no secret. It is
  // kept as research data only when research is on, the game is adult and the
  // secret is valid; otherwise the note lives in memory and is cleared when the
  // next scene starts.
  router.post("/game/:id/repair", writer, requirePaid, ...(llmRateLimit ? [llmRateLimit] : []), async (req: Request, res: Response) => {
    const gameId = req.params.id as string;
    const body = req.body as { message?: unknown } | undefined;
    const cleaned = cleanRepairMessage(body?.message);
    if (!cleaned.ok) {
      res.status(400).json({ error: "message must be 1 to 1000 characters" });
      return;
    }
    if (!(await resolveGame(gameId))) {
      res.status(404).json({ error: "Game not found" });
      return;
    }
    const givenSecret = req.header(GAME_SECRET_HEADER);

    try {
      await lock(gameId, async () => {
        const state = await resolveGame(gameId);
        if (!state) {
          res.status(404).json({ error: "Game not found" });
          return;
        }
        if (state.phase !== "debrief") {
          res.status(409).json({ error: `Cannot repair from the ${state.phase} phase` });
          return;
        }
        if (await isSeatedGame(gameId, repo, hasSeat)) {
          res.status(409).json({ error: "Not available in a shared game" });
          return;
        }

        // The same pre-send content check the chat route applies to a parent's
        // words to the child (classifier, flag, IP ban, session end).
        const moderation = await moderateParentMessage({
          repo,
          games,
          state,
          sender: "parent1",
          content: cleaned.message,
          ipAddress: req.ip ?? null,
          userAgent: req.get("user-agent") ?? null,
          speaker: await restSpeaker(repo, state.id, req.get(CAMPUS_IDENTITY_HEADER)),
        });
        if (moderation.blocked) {
          res.status(403).json({ error: "This session has ended" });
          return;
        }

        // Mutated in place, like other in-memory-only fields, so a generation
        // already reducing from this object sees it. Last repair wins.
        state.repairNote = cleaned.message;
        const stale = prefetchedEvents.get(gameId);
        if (stale) {
          prefetchedEvents.delete(gameId);
          stale.catch(() => {});
        }

        // Research storage is decided last and never turns into an error.
        if (isResearchEnabled() && (await repo.getIsAdult(gameId)) === true) {
          const hash = await repo.getAccessSecretHash(gameId);
          if (verifyGameSecret(givenSecret, hash)) {
            const now = Date.now();
            await repo.saveAnswer({
              gameId,
              sceneIndex: state.currentEventNumber,
              questionId: "repair",
              questionVersion: 1,
              kind: "repair",
              answer: cleaned.message,
              skipped: false,
              shownAt: now,
              answeredAt: now,
            });
          }
        }
        res.status(204).end();
      });
    } catch (err) {
      logger.error("repair_error", { gameId, error: err instanceof Error ? err.stack : String(err) });
      if (!res.headersSent) res.status(500).json({ error: "An internal error occurred" });
    }
  });

  // Dark Play Plan 3 — advance out of Rung 1 (consult). Decays concernLevel
  // by CONSULT_DECAY and returns to event_intro; consult never ends the
  // story, it returns to a scene so the repaired parent gets to parent again.
  router.post("/game/:id/end-consult", writer, requirePaid, async (req: Request, res: Response) => {
    const gameId = req.params.id as string;
    if (!(await resolveGame(gameId))) {
      res.status(404).json({ error: "Game not found" });
      return;
    }

    await lock(gameId, async () => {
      const state = await resolveGame(gameId);
      if (!state) {
        res.status(404).json({ error: "Game not found" });
        return;
      }
      // Idempotency guard, mirroring /end-chat: a double-click/retry after
      // the phase already advanced reports the current phase harmlessly
      // instead of throwing "Invalid transition" out of the reducer.
      if (state.phase !== "consult") {
        res.json({ phase: state.phase });
        return;
      }
      let next = transition(state, { type: "CONCERN_ACCRUED", delta: -CONSULT_DECAY });
      next = transition(next, { type: "END_INTERVENTION" });
      games.set(next.id, next);
      await repo.saveGame(next);
      res.json({ phase: next.phase });
    });
  });

  // Dark Play Plan 3 — conclude a Rung 2 (therapy) session. Decays
  // concernLevel by THERAPY_DECAY and returns to event_intro, clearing
  // therapyMessages (state-machine's END_INTERVENTION already does this).
  router.post("/game/:id/end-therapy", writer, requirePaid, async (req: Request, res: Response) => {
    const gameId = req.params.id as string;
    if (!(await resolveGame(gameId))) {
      res.status(404).json({ error: "Game not found" });
      return;
    }

    await lock(gameId, async () => {
      const state = await resolveGame(gameId);
      if (!state) {
        res.status(404).json({ error: "Game not found" });
        return;
      }
      if (state.phase !== "therapy") {
        res.json({ phase: state.phase });
        return;
      }
      let next = transition(state, { type: "CONCERN_ACCRUED", delta: -THERAPY_DECAY });
      next = transition(next, { type: "END_INTERVENTION" });
      games.set(next.id, next);
      await repo.saveGame(next);
      res.json({ phase: next.phase });
    });
  });

  // Dark Play Plan 3 — advance out of Rung 3 (CPS review), branching on the
  // determination. "stay"/"safety_plan" decay and return to event_intro like
  // the lower rungs; "removal" is terminal — generates the removal epilogue
  // instead. NEVER calls applyModerationBlock or repo.banIp here: removal is
  // an in-fiction outcome, not a ban.
  router.post("/game/:id/end-cps", writer, requirePaid, async (req: Request, res: Response) => {
    const gameId = req.params.id as string;
    if (!(await resolveGame(gameId))) {
      res.status(404).json({ error: "Game not found" });
      return;
    }

    await lock(gameId, async () => {
      const state = await resolveGame(gameId);
      if (!state) {
        res.status(404).json({ error: "Game not found" });
        return;
      }
      if (state.phase !== "cps_review") {
        res.json({ phase: state.phase });
        return;
      }

      if (state.cpsOutcome === "removal") {
        try {
          const result = await endgameEngine.generateRemovalEpilogue(state);
          games.set(result.state.id, result.state);
          await repo.saveGame(result.state);
          // Both phase AND the epilogue text — the client reuses the
          // existing epilogue display, so this must not open a second path.
          res.json({ phase: result.state.phase, epilogue: result.epilogue });
        } catch (err) {
          logger.error("end_cps_removal_error", { gameId, error: err instanceof Error ? err.stack : String(err) });
          res.status(500).json({ error: "An internal error occurred" });
        }
        return;
      }

      // "stay" | "safety_plan" (or, defensively, any other value — the safe
      // middle-ground branch never bans and never skips decay).
      let next = transition(state, { type: "CONCERN_ACCRUED", delta: -CPS_STAY_DECAY });
      next = transition(next, { type: "END_INTERVENTION" });
      games.set(next.id, next);
      await repo.saveGame(next);
      res.json({ phase: next.phase });
    });
  });

  // Dark Play Plan 3, Rung 2 — a parent's turn during a therapy session.
  // SSE, mirroring /game/:id/message: guarded to `therapy` and to
  // THERAPY_TURN_CAP parent turns already in therapyMessages.
  router.post("/game/:id/therapy-message", writer, requirePaid, ...(llmRateLimit ? [llmRateLimit] : []), async (req: Request, res: Response) => {
    const { content } = req.body as { content: string };

    if (!content || typeof content !== "string") {
      res.status(400).json({ error: "content is required" });
      return;
    }
    if (content.length > MAX_MESSAGE_LENGTH) {
      res.status(400).json({ error: `content must be ${MAX_MESSAGE_LENGTH} characters or fewer` });
      return;
    }

    const precheck = await resolveGame(req.params.id as string);
    if (!precheck) {
      res.status(404).json({ error: "Game not found" });
      return;
    }

    initSSE(res);

    try {
      await lock(req.params.id as string, async () => {
        try {
          const state = await resolveGame(req.params.id as string);
          if (!state) { sseError(res, "Game not found"); return; }

          // Idempotency guard, mirroring /end-chat: a stale client/retry
          // after the session already concluded reports the current phase
          // harmlessly instead of re-running the LLM.
          if (state.phase !== "therapy") {
            sseDone(res, { phase: state.phase });
            return;
          }

          const parentTurns = state.therapyMessages.filter((m) => m.speaker === "parent").length;
          if (parentTurns >= THERAPY_TURN_CAP) {
            sseError(res, "This therapy session must be concluded.");
            return;
          }

          // Same reliable per-message OpenAI check every other parent free-text
          // surface runs (see /message above) — the Rung-2 therapy session is
          // still the player typing free text, so the Tier B bright line
          // (sexual/minors) must apply here too, before the content reaches
          // the therapist-LLM. There's no per-parent sender in this REST
          // surface (no `sender` field on the request), so we attribute the
          // flag to "parent1" — matching this file's existing fallback
          // convention (see `lastParentMessage?.sender ?? "parent1"` above).
          const moderation = await moderateParentMessage({
            repo,
            games,
            state,
            sender: "parent1",
            content,
            ipAddress: req.ip ?? null,
            userAgent: req.get("user-agent") ?? null,
            speaker: await restSpeaker(repo, state.id, req.get(CAMPUS_IDENTITY_HEADER)),
          });
          if (moderation.blocked) {
            sseTerminated(res);
            return;
          }

          const result = await engine.therapistReply(state, content, (chunk) => {
            sseChunk(res, chunk);
          });
          games.set(result.state.id, result.state);
          await repo.saveGame(result.state);
          sseDone(res, { phase: result.state.phase, therapistResponse: result.text });
        } catch (err) {
          logger.error("therapy_message_error", { gameId: req.params.id, error: err instanceof Error ? err.stack : String(err) });
          sseError(res, "An internal error occurred");
        }
      });
    } catch (err) {
      logger.error("therapy_message_lock_error", { gameId: req.params.id, error: err instanceof Error ? err.stack : String(err) });
      sseError(res, "An internal error occurred");
    }
  });

  // Submit a parent's personality (OCEAN scores + confessionals). When all
  // required parents have submitted, generates and stores the personality seed.
  router.post("/game/:id/personality", writer, ...(llmRateLimit ? [llmRateLimit] : []), async (req: Request, res: Response) => {
    const gameId = req.params.id as string;
    const state = await resolveGame(gameId);
    if (!state) {
      res.status(404).json({ error: "Game not found" });
      return;
    }

    const { ocean, confessional1, confessional2, slot, playerToken } = req.body as {
      ocean: unknown;
      confessional1?: string;
      confessional2?: string;
      slot?: string;
      playerToken?: unknown;
    };

    // A seated (multiplayer) game: an answer comes from the seat that holds
    // this player token, for that seat only. No answering for a seat nobody
    // has taken, or for the other parent. Seatless solo games are unchanged.
    const seat = await seatOf(gameId, playerToken);
    if (seat.seated) {
      const wanted = slot === "parent2" ? "parent2" : "parent1";
      if (!seat.slot || seat.slot !== wanted) {
        res.status(403).json({ error: "Answer from your own seat." });
        return;
      }
    }

    // Validate ocean: must be an array of 5 integers each 1-4
    if (
      !Array.isArray(ocean) ||
      ocean.length !== 5 ||
      !ocean.every((v) => Number.isInteger(v) && v >= 1 && v <= 4)
    ) {
      res.status(400).json({ error: "ocean must be an array of 5 integers each between 1 and 4" });
      return;
    }

    const MAX_CONFESSIONAL_LENGTH = 500;
    if (
      (confessional1 !== undefined && (typeof confessional1 !== "string" || confessional1.length > MAX_CONFESSIONAL_LENGTH)) ||
      (confessional2 !== undefined && (typeof confessional2 !== "string" || confessional2.length > MAX_CONFESSIONAL_LENGTH))
    ) {
      res.status(400).json({ error: "confessionals must be strings of at most 500 characters" });
      return;
    }

    const parentSlot: "parent1" | "parent2" =
      slot === "parent2" ? "parent2" : "parent1";

    const personality: ParentPersonality = {
      ocean: ocean as [number, number, number, number, number],
      confessional1: confessional1 ?? "",
      confessional2: confessional2 ?? "",
    };

    try {
      await lock(gameId, async () => {
        const current = await resolveGame(gameId);
        if (!current) {
          res.status(404).json({ error: "Game not found" });
          return;
        }

        const updatedState: GameState = {
          ...current,
          parentPersonalities: {
            ...current.parentPersonalities,
            [parentSlot]: personality,
          },
        };
        games.set(gameId, updatedState);

        // Determine if we have enough personalities to generate the seed.
        // Solo games need only parent1; multiplayer needs both.
        const isSolo =
          updatedState.relationshipType === "solo parent" ||
          updatedState.relationshipType === "solo";

        const parent1 = updatedState.parentPersonalities.parent1;
        const parent2 = updatedState.parentPersonalities.parent2;

        const allReady = isSolo ? !!parent1 : !!(parent1 && parent2);

        /**
         * The child is built once. `personalitySeed` is their temperament — the
         * thing every later scene is generated from — so rebuilding it silently
         * replaces the child the player already met.
         *
         * Seen in production 2026-08-06: one game POSTed /personality three
         * times and regenerated the seed on each, four minutes into play. That
         * cost $0.048 instead of $0.016 and held the per-game lock for ~50s a
         * time while the player waited. Duplicates are ordinary here — a
         * refresh, a double-click, or a retry after a slow response all re-POST.
         *
         * Only an actual EDIT rebuilds: if this submission changes the stored
         * personality for its slot, the child is regenerated as the player
         * intended. An identical re-submission returns the child they have.
         */
        const previous = current.parentPersonalities?.[parentSlot];
        const unchanged = JSON.stringify(previous) === JSON.stringify(personality);
        if (allReady && current.personalitySeed && unchanged) {
          res.json({ ready: true });
          return;
        }

        if (allReady && parent1 && !current.personalitySeed && (await partnerGate(gameId))) {
          // Two humans, host hasn't paid: keep the answers, build nothing.
          await repo.saveGame(updatedState);
          res.json({ ready: false, paymentDue: true });
          return;
        }

        if (allReady && parent1) {
          let seed = "";
          try {
            seed = await generatePersonalitySeed(
              engine.llm,
              updatedState.childName,
              parent1,
              isSolo ? undefined : parent2
            );
          } catch (err) {
            logger.warn("personality_seed_failed", { gameId, error: String(err) });
          }
          // Re-read the live state: /next-event runs without the game lock and may
          // have written a newer snapshot (e.g. phase: family_chat) while the seed
          // LLM call was in-flight. Using the stale updatedState would overwrite
          // that transition and leave the server stuck in event_intro.
          const latestState = games.get(gameId) ?? updatedState;
          const withSeed: GameState = {
            ...latestState,
            // Keep the personalities we just stored even if next-event ran first.
            parentPersonalities: updatedState.parentPersonalities,
            personalitySeed: seed,
          };
          games.set(gameId, withSeed);
          await repo.saveGame(withSeed);
          res.json({ ready: true });
        } else {
          await repo.saveGame(updatedState);
          res.json({ ready: false });
        }
      });
    } catch {
      res.status(500).json({ error: "Failed to process personality submission" });
    }
  });

  // Kick off generation of the next portrait in the chain — called by the client
  // as soon as a conversation begins so the portrait is ready for the next event.
  router.post("/game/:id/portraits/next", writer, requirePaid, async (req: Request, res: Response) => {
    const state = await resolveGame(req.params.id as string);
    if (!state) {
      res.status(404).json({ error: "Game not found" });
      return;
    }
    res.json({ ok: true });
    generateNextPortrait(state.id, state.childGender).catch(() => {});
  });

  // Long-poll until the portrait file for this game+slug appears on disk.
  // The client calls this ONCE and waits — no retry loop, no polling.
  // Responds with { url } when ready, 408 if it takes longer than 5 minutes.
  router.get("/game/:id/portraits/:slug/await", async (req: Request, res: Response) => {
    const { id, slug } = req.params as { id: string; slug: string };
    if (!UUID_RE.test(id)) {
      res.status(400).json({ error: "Invalid game ID" });
      return;
    }
    if (!/^age-\d+$/.test(slug)) {
      res.status(400).json({ error: "Invalid slug" });
      return;
    }
    const filePath = path.join(PORTRAITS_DIR, id, `${slug}.png`);
    const TIMEOUT_MS = 5 * 60 * 1000;
    const CHECK_INTERVAL_MS = 1000;
    const deadline = Date.now() + TIMEOUT_MS;

    let closed = false;
    res.on("close", () => { closed = true; });

    const check = () => {
      if (closed || res.writableEnded) return;
      if (existsSync(filePath)) {
        res.json({ url: `portraits/${id}/${slug}.png` });
        return;
      }
      if (Date.now() >= deadline) {
        res.status(408).json({ error: "Portrait not ready in time" });
        return;
      }
      setTimeout(check, CHECK_INTERVAL_MS);
    };

    check();
  });

  return router;
}
