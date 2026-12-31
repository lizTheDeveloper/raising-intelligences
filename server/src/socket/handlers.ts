import { STRANGER_RELATIONSHIP, type StrangerSlot } from "../stranger/matching.js";
import { randomUUID } from "node:crypto";
import type { StrangerService } from "../stranger/service.js";
import type { Server, Socket } from "socket.io";
import type { GameState, GameEvent, Sender, ParentPersonality } from "../types.js";
import { ConversationEngine } from "../game/conversation-engine.js";
import type { EndgameEngine } from "../game/endgame-engine.js";
import type { GameRepository } from "../db/repository.js";
import type { LLMClient } from "../llm/client.js";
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
import {
  SceneEndStreamFilter,
  containsSceneEnd,
  detectSceneEnd,
  shouldAutoEndScene,
  stripSceneEnd,
} from "../game/scene-end.js";
import { generateFirstPortrait, generateNextPortrait } from "../portrait-gen.js";
import { withGameLock } from "../lib/game-lock.js";
import { randomBytes } from "crypto";
import {
  type Session,
  type Player,
  type PlayerSlot,
  createSession,
  addPlayer,
  setReady,
  allReady,
  resetReady,
  getPlayer,
  getPlayerBySlot,
  getPlayerByToken,
  reconnectPlayer,
  disconnectPlayer,
} from "../game/session-manager.js";
import {
  SOCKET_EVENTS as E,
  type CreateGamePayload,
  type JoinGamePayload,
  type ReadyPayload,
  type ParentMessagePayload,
  type TherapyMessagePayload,
  type AdultChatPayload,
  type PersonalityPayload,
  type TypingPayload,
  type LobbyState,
  type ViewerState,
} from "./protocol.js";
import { generatePersonalitySeed } from "../game/personality.js";
import { runInGameContext } from "../observability/trace-context.js";
import { moderateParentMessage, applyModerationBlock, recordConcern } from "../safety/moderation.js";
import { logIp } from "../safety/child-safety/vault.js";
import { campusIdentityForRequest, isCampusSubBanned, sanitizeClaimedUserId, seatOccupant } from "../security/campus-identity.js";
import { evaluateEscalation } from "../safety/escalation.js";
import { getSocketIp } from "../lib/client-ip.js";
import { seatKey, type KidAccounts, type KidNeed } from "../kids/service.js";
import { buildSceneTranscript } from "../game/context-assembler.js";
import { captureException } from "../observability/sentry.js";
import { generateMultiplayerAlbums } from "../game/album-generator.js";
import { logger } from "../logger.js";
import { isResearchEnabled } from "../research/config.js";
import { loadParentContext } from "../research/parent-context.js";
import type { PartnerPayments } from "../payments/partner-payments.js";
import type { HostTools } from "../hosts/service.js";
import type { ShareService } from "../hosts/share.js";
import type { LearningService } from "../hosts/learning.js";

export interface SocketDeps {
  /** Stranger mode (Tier 4): matching, seat binding. Absent in most tests. */
  stranger?: StrangerService;
  /** Meetup host tools (absent, or inactive, unless RI_STRANGER_MODE=meetup). */
  hostTools?: HostTools | null;
  /** Host tools share codes (§5): the share step after the report card. */
  share?: ShareService | null;
  /** Host tools studio learning (STUDIO_LEARNING). */
  learning?: LearningService | null;
  /** Kid accounts. Absent, or off: no age is asked and nothing below changes. */
  kids?: KidAccounts;
  io: Server;
  games: Map<string, GameState>;
  sessions: Map<string, Session>;
  conversationEngine: ConversationEngine;
  endgameEngine: EndgameEngine;
  repo: GameRepository;
  /** The same (traced) LLM client the singleton engines were built with.
   * Kid-role turns build a per-game `ConversationEngine` from
   * `llm.withChildSeed?.(gameId)` instead of using the singleton directly, so
   * each game rotates its own kid model — see the PARENT_MESSAGE handler.
   * Optional so existing callers (tests build `SocketDeps` directly with a
   * plain mock client) keep working without kid model rotation: the
   * PARENT_MESSAGE handler falls back to `conversationEngine.llm` when absent
   * or when it doesn't implement `withChildSeed`. */
  llm?: LLMClient & { withChildSeed?: (gameId: string) => LLMClient };
  gameLocks?: Map<string, Promise<void>>;
  /** Lifetime of a device-handoff code. Injectable so tests can expire one
   * without waiting; production always takes the default. */
  handoffTtlMs?: number;
  /** The $20 per-child partner payment (payments/partner-payments.ts).
   * Optional so tests that build SocketDeps directly keep the free flow. */
  payments?: PartnerPayments;
}

/**
 * How long a device-handoff code stays redeemable.
 *
 * Long enough to walk outside and find the message you sent yourself; short
 * enough that a link left in a chat history is inert by the time anyone else
 * reads it. Single-use is the stronger of the two guarantees — this is the
 * backstop for a code that is minted and then never used.
 */
const HANDOFF_TTL_MS = 10 * 60 * 1000;

/** A minted, not-yet-redeemed handoff code's binding. */
interface HandoffClaim {
  gameId: string;
  slot: PlayerSlot;
  expiresAt: number;
}

/**
 * Deliberately identical for every rejection reason — expired, already
 * redeemed, never existed, or minted for a different game. Distinguishing them
 * would turn the JOIN handler into an oracle for probing codes.
 */
const HANDOFF_REJECTED = "That link has expired or was already used. Ask for a new one from the device you were playing on.";

interface SocketData {
  gameId?: string;
  slot?: Sender;
  /** IP-log occupant of the seat this socket holds (its token, hashed). */
  occupant?: string;
  /** The seat's verified campus id, bound with the seat (web cabinets). */
  campusSub?: string | null;
  /** Kid accounts: this seat's key, when its player is under 18. Their parent's yes is re-checked on every step. */
  kidSeat?: string;
}

// Mirrors routes/game.ts's MAX_MESSAGE_LENGTH — REST's /therapy-message
// enforces this cap but the socket THERAPY_MESSAGE handler didn't, so an
// over-length therapy message could reach the therapist-LLM unrejected on
// this transport. PARENT_MESSAGE has no length guard on either transport
// today, so there's nothing to mirror there; this constant exists only for
// THERAPY_MESSAGE parity with REST.
const MAX_MESSAGE_LENGTH = 2000;

/**
 * A game rehydrated from the database can come back in `event_intro` holding
 * the PREVIOUS scene's event, which is a state the live state machine never
 * produces (LOAD_EVENT is guarded on `currentEvent === null`).
 *
 * Why it happens: `reconstructState` (db/repository.ts) rebuilds `currentEvent`
 * as `events.find(e => e.eventNumber === currentEventNumber)`, but END_DEBRIEF
 * and END_INTERVENTION set `currentEvent: null` WITHOUT advancing
 * `currentEventNumber`. So a game parked between scenes persists as
 * "phase=event_intro, current_event_number=N" while the events table still
 * holds scene N — and any reload (JOIN after the 4h eviction sweep, a
 * reconnect into a restarted process, an invite link resumed later) resurrects
 * scene N as if it were pending.
 *
 * Two things then go wrong, both reported from live play: the event_intro
 * screen renders the previous scene's description (playtest note 7), and the
 * READY recovery branch calls beginChat() on it, dropping both players back
 * into the scene they just finished, transcript and all.
 *
 * `event_intro` + a loaded event is only ever a within-lock transient here, so
 * normalising it away on rehydration is lossless: the pair simply generate a
 * fresh scene at the next gate. The durable fix belongs in `reconstructState`
 * (the games row cannot represent "no current event"); this keeps the socket
 * transport correct in the meantime.
 */
function normalizeRehydrated(state: GameState): GameState {
  if (
    state.phase === "event_intro" &&
    state.currentEvent !== null &&
    sceneAlreadyPlayed(state)
  ) {
    return { ...state, currentEvent: null };
  }
  return state;
}

/**
 * Room holding every socket currently authenticated to one parent slot.
 *
 * STATE cannot be a plain room broadcast the way LOBBY/GENERATING/DOC_CHUNK are
 * — `viewerState` is slot-specific (it filters `visibleTo`, which is what keeps
 * a sidebar private). But addressing it to `player.connectionId`, a single
 * remembered socket id, made STATE the only message in the protocol that a
 * second socket for the same player never receives.
 *
 * `reconnectPlayer` overwrites `connectionId` and `addPlayer`'s
 * disconnected-slot reclaim replaces the whole player entry, while socket.io
 * leaves the superseded socket in the game room. That socket then keeps getting
 * LOBBY, GENERATING, KID_CHUNK and MESSAGE_DONE, and never another STATE: ready
 * counts and "building the next scene…" tick along live on top of a game view
 * frozen at whatever scene it last received. Every symptom of a "stuck" client
 * follows from that one asymmetry.
 *
 * A per-slot room fixes it at the addressing layer: every socket that joined as
 * that slot is a member, sockets that have gone away are removed by socket.io
 * itself, and the privacy boundary is unchanged (a slot room only ever contains
 * sockets that authenticated to that slot).
 */
function slotRoom(gameId: string, slot: Sender): string {
  return `${gameId}:${slot}`;
}

/**
 * The IP-log account fields for a seat: its verified campus id when it has
 * one (web cabinet), else the client-claimed Matrix userId, unverified. (A
 * claimed userId still reaches a case through the players row.)
 */
function seatAccount(
  player: { campusSub?: string; token: string },
  claimedUserId: string | undefined,
): { accountId: string | null; accountVerified: boolean; occupant: string } {
  const occupant = seatOccupant(player.token);
  return player.campusSub
    ? { accountId: player.campusSub, accountVerified: true, occupant }
    : { accountId: claimedUserId ?? null, accountVerified: false, occupant };
}

/** Binds a socket to the seat it now holds: slot, occupant and the seat's own campus id. */
function bindSeat(data: SocketData, gameId: string, player: { slot: Sender; token: string; campusSub?: string }): void {
  data.gameId = gameId;
  data.slot = player.slot;
  data.occupant = seatOccupant(player.token);
  data.campusSub = player.campusSub ?? null;
}

const NO_CAMPUS: { sub: string | null; status?: "verified" | "unknown" } = { sub: null };

/** JOINED's `campus` field: only when an identity was sent ("unknown" → the cabinet asks campus for a new pass). */
function campusField(campus: { status?: "verified" | "unknown" }): { campus?: "verified" | "unknown" } {
  return campus.status ? { campus: campus.status } : {};
}

/**
 * Whether the scene at `currentEventNumber` has already been played out.
 *
 * Two independent signals, because either can be absent:
 * - real family-chat messages stamped with this event number (debrief messages
 *   are the two parents talking afterwards, so they don't count as the scene
 *   being live); and
 * - an identity snapshot for this event number. `endChat` has no minimum
 *   message count, so a scene ended with zero parent messages leaves no
 *   messages at all — but IDENTITY_UPDATED always pushes a snapshot stamped
 *   with the finished scene's number, which makes it the reliable marker.
 */
function sceneAlreadyPlayed(state: GameState): boolean {
  return (
    state.messages.some(
      (m) => m.eventNumber === state.currentEventNumber && m.chatType !== "debrief"
    ) ||
    state.identitySnapshots.some((s) => s.eventNumber === state.currentEventNumber)
  );
}

function viewerState(state: GameState, slot: Sender, generating: boolean): ViewerState {
  const messages = state.messages.filter((m) => m.visibleTo.includes(slot));
  const otherSlot = slot === "parent1" ? "parent2" : "parent1";
  return {
    id: state.id,
    phase: state.phase,
    childName: state.childName,
    childGender: state.childGender,
    relationshipType: state.relationshipType,
    currentEvent: state.currentEvent,
    currentEventNumber: state.currentEventNumber,
    totalEvents: state.totalEvents,
    messages,
    parentMessageCount: state.parentMessageCount,
    messagesRemaining: PARENT_MESSAGE_CAP - state.parentMessageCount,
    sidebarActive: state.sidebarActive,
    sidebarUsed: state.sidebarUsed,
    interventionText: state.interventionText,
    therapyMessages: state.therapyMessages,
    generating,
    partnerPersonalitySubmitted: !!state.parentPersonalities[otherSlot],
    yourPersonalitySubmitted: slot !== "kid" && !!state.parentPersonalities[slot],
    epilogue: state.epilogue,
    reportCard: state.reportCard ?? "",
    payment: null,
  };
}

function lobbyState(session: Session): LobbyState {
  return {
    gameId: session.gameId,
    players: session.players.map((p) => ({
      slot: p.slot,
      displayName: p.displayName,
      ready: p.ready,
      connected: p.connected,
    })),
  };
}

export function registerSocketHandlers(deps: SocketDeps): void {
  const { io, games, sessions, conversationEngine, endgameEngine, repo, llm,
          gameLocks = new Map<string, Promise<void>>(),
          handoffTtlMs = HANDOFF_TTL_MS, payments, stranger, hostTools, share, learning, kids } = deps;
  const hostsOn = () => (hostTools?.active() ? hostTools : null);
  /** The end screens of a stranger game at a meetup (no I/O: STATE is synchronous). */
  const meetupEnd = (gameId: string): { handles: boolean; share: boolean; learning: boolean; host?: string } | null => {
    const h = hostsOn();
    const eventId = h ? stranger?.matching?.eventIdOf(gameId) : null;
    return h && eventId ? h.endScreens(eventId) : null;
  };

  /** viewerState plus the per-seat payment step, which lives outside GameState. */
  const view = (state: GameState, slot: Sender, generating: boolean): ViewerState => ({
    ...viewerState(state, slot, generating),
    payment: payments?.view(state.id, slot) ?? null,
    ...(stranger?.matching?.isRun(state.id) ? { strangerRun: true } : {}),
    ...((): { meetupEnd?: { handles: boolean; share: boolean; learning: boolean; host?: string } } => {
      const m = stranger?.matching?.isRun(state.id) ? meetupEnd(state.id) : null;
      return m ? { meetupEnd: m } : {};
    })(),
  });

  // ---- Stranger mode: matching creates games here, where games and seats live ----
  const STRANGER_PRIVATE = "This game is private.";
  if (stranger) {
    stranger.onHandleState = (gameId, slot, st) => io.to(slotRoom(gameId, slot)).emit(E.HANDLE_STATE, st);
    // Host tools unlink: the seat's own sockets go (it can't sit down again). The co-parent sees a disconnect, nothing more.
    stranger.onSeatUnlinked = (gameId, slot) => io.in(slotRoom(gameId, slot)).disconnectSockets(true);
    stranger.onGameEnded = (gameId) => {
      for (const s of ["parent1", "parent2"] as const) io.to(slotRoom(gameId, s)).emit(E.STRANGER_GAME_ENDED, {});
    };
  }
  stranger?.attachMatching({
    createGame: async (host, partner) => {
      const state = createGame(host.childName, STRANGER_RELATIONSHIP);
      games.set(state.id, state);
      await repo.saveGame(state);
      // Both seats RESERVED (a token each, held by the matching), not taken:
      // a seat enters the session — and counts as a human for the paywall —
      // only when its verified adult actually arrives (JOIN_GAME below).
      return { gameId: state.id, tokens: { parent1: randomUUID(), parent2: randomUUID() } };
    },
    discardGame: (gameId) => {
      games.delete(gameId);
      sessions.delete(gameId);
    },
    removeSeat: (gameId, slot) => {
      const s = sessions.get(gameId);
      if (s) sessions.set(gameId, { ...s, players: s.players.filter((p) => p.slot !== slot) });
      broadcastLobby(gameId);
    },
    notifyNoShow: (gameId, slot) => {
      io.to(slotRoom(gameId, slot)).emit(E.STRANGER_NO_SHOW, {});
    },
  });

  const lock = <T>(gameId: string, fn: () => Promise<T>) => withGameLock(gameLocks, gameId, fn);

  // Games whose multiplayer album generation has already been kicked off, so a
  // duplicate REPORT_CARD (either client may emit it) triggers it only once —
  // album moments are a bare INSERT and would otherwise be duplicated.
  const albumGenerated = new Set<string>();

  // Games with a scenario generation in flight right now. This is the SOURCE OF
  // TRUTH behind ViewerState.generating — set before the (long) world-manager
  // await and cleared in the matching `finally`, so every STATE broadcast,
  // reconnect and fresh join reports the truth instead of relying on a client
  // having caught a one-shot GENERATING event. Never inferred from phase.
  const generatingGames = new Set<string>();

  // Games whose first scene has been kicked off (in flight or done). Scene 1 is
  // no longer triggered by a ready gate but by the personality seed landing, and
  // SUBMIT_PERSONALITY is re-emittable by design (a retry, a double-click, a
  // co-parent who reloads and retakes the quiz). Without this a second submit
  // would re-run the world manager on top of a scene the pair may already be
  // playing. Deleted again if the generation fails, so a retry can still work.
  const firstSceneStarted = new Set<string>();

  // Next-event prefetches, keyed by game — the multiplayer twin of the map in
  // routes/game.ts. Kicked off when a scene ends so the world-manager call runs
  // in parallel with the psychologist/identity-document pass and the debrief
  // beat, instead of making the pair sit through the full ~20s wait at the
  // event_intro gate. Promises are pre-caught to null: an orphaned prefetch
  // (game abandoned, provider error) must be inert, never an unhandled
  // rejection, and a null simply falls back to the synchronous loadEvent path.
  const prefetchedEvents = new Map<string, Promise<GameEvent | null>>();

  /**
   * Live device-handoff codes, keyed by the code itself.
   *
   * In memory only, and never written to the database or a log line. That is a
   * deliberate limit as much as a precaution: a code is redeemable only against
   * the process that minted it, and a restart invalidates every outstanding one
   * (the player simply asks for another). Sessions themselves are already
   * process-local — a restart rebuilds them from `repo.loadPlayers` — so this
   * adds no new failure mode, and it keeps a slot-granting credential out of
   * every durable store we operate.
   *
   * Bounded without a sweeper: minting drops the previous code for the same
   * {gameId, slot} and clears anything expired, so a client hammering
   * REQUEST_HANDOFF holds at most one live entry per slot it occupies.
   */
  const handoffCodes = new Map<string, HandoffClaim>();

  function mintHandoffCode(gameId: string, slot: PlayerSlot): HandoffClaim & { code: string } {
    const now = Date.now();
    for (const [existing, claim] of handoffCodes) {
      // Expired, or superseded by the code we're about to mint. Asking again
      // must invalidate the answer you were given before — otherwise every
      // press of the button leaves another live credential behind.
      if (claim.expiresAt <= now || (claim.gameId === gameId && claim.slot === slot)) {
        handoffCodes.delete(existing);
      }
    }
    // 128 bits of CSPRNG entropy, url-safe: 22 characters, no escaping, short
    // enough to text yourself, far too large to guess or enumerate.
    const code = randomBytes(16).toString("base64url");
    const claim: HandoffClaim = { gameId, slot, expiresAt: now + handoffTtlMs };
    handoffCodes.set(code, claim);
    return { ...claim, code };
  }

  /**
   * Validate and burn a handoff code. Returns null for every failure mode; the
   * caller reports them all identically (see HANDOFF_REJECTED).
   *
   * The delete happens before the expiry and game checks on purpose: a code is
   * spent the moment it is presented, whatever the outcome. A rejected attempt
   * that left the code alive would let an interceptor retry it against every
   * game id they know.
   */
  function consumeHandoffCode(code: string, gameId: string): HandoffClaim | null {
    const claim = handoffCodes.get(code);
    if (!claim) return null;
    handoffCodes.delete(code);
    if (claim.expiresAt <= Date.now()) return null;
    if (claim.gameId !== gameId) return null;
    return claim;
  }

  /**
   * Tell the socket that was holding this slot that a different live socket has
   * taken over, so the device the player walked away from says so instead of
   * leaving a ready button that silently does nothing.
   *
   * What this deliberately does NOT do is evict that socket: it stays in the
   * game and slot rooms and keeps receiving STATE, which is a supported and
   * tested state ("STATE reaches every socket a player has open"). The superseded
   * device therefore stays in sync and can take the game back in one press.
   *
   * Gated on the previous socket being live in this process. A page reload or a
   * dropped-and-redialled socket has already gone, so neither produces a
   * takeover notice — only a genuinely concurrent second device (or second tab)
   * does. Re-binding the same socket id (the ordinary auto-rejoin on reconnect)
   * is a no-op.
   */
  function supersedeActiveSocket(player: Player, newConnectionId: string): void {
    if (!player.connectionId || player.connectionId === newConnectionId) return;
    const previous = io.sockets.sockets.get(player.connectionId);
    if (!previous?.connected) return;
    previous.emit(E.SUPERSEDED, { slot: player.slot });
  }

  function startPrefetch(state: GameState): void {
    if (state.currentEventNumber >= state.totalEvents) return;
    prefetchedEvents.set(
      state.id,
      conversationEngine.prefetchNextEvent(state).catch((err) => {
        logger.error("prefetch_next_event_failed", {
          gameId: state.id,
          error: err instanceof Error ? err.message : String(err),
        });
        return null;
      })
    );
  }

  function broadcastState(gameId: string): void {
    const state = games.get(gameId);
    const session = sessions.get(gameId);
    if (!state || !session) return;
    const generating = generatingGames.has(gameId);
    for (const player of session.players) {
      // No `connected` gate: a genuinely departed player's slot room is empty,
      // so this is a no-op for them — whereas gating on the flag meant any
      // player whose entry was momentarily marked disconnected, or superseded
      // by a newer socket, stopped receiving STATE while every other event in
      // the protocol kept arriving. See slotRoom.
      io.to(slotRoom(gameId, player.slot)).emit(
        E.STATE,
        view(state, player.slot, generating)
      );
    }
  }

  function broadcastLobby(gameId: string): void {
    const session = sessions.get(gameId);
    if (!session) return;
    io.to(gameId).emit(E.LOBBY, lobbyState(session));
  }

  /**
   * Build and begin scene 1 — driven by the personality seed, not by a ready
   * gate.
   *
   * The opening used to generate this scene at the lobby gate, which put it
   * *before* the OCEAN quiz: the world manager ran with `personalitySeed: ""`
   * and an empty `parentPersonalities`, so the first thing anyone played was
   * the one scene in the game that knew nothing about them. Calling it here,
   * from SUBMIT_PERSONALITY once the seed exists, is the whole point of the
   * reorder — `seeded` must therefore be the post-seed state, never the state
   * the handler started from.
   *
   * Ready flags deliberately survive the opening gate (they are what holds each
   * player on the guardian screen — see the READY handler) and are cleared here,
   * once there is a scene to clear them into.
   *
   * On failure there is no scene to clear them into, so they are NOT cleared —
   * and that is the whole recovery. Clearing them unconditionally (the old
   * `finally`) made `preGame && !meReady` true on both clients, which is
   * `inLobbyView`, which is evaluated before `showGuardian` — so a failed
   * opening silently evicted both parents from the guardian screen back to the
   * lobby, discarding every quiz answer and confessional they had just typed,
   * with the raw exception text shown to at most one of them. Holding the flags
   * keeps both of them on the screen that has the error surface and the retry.
   */
  async function startFirstScene(gameId: string, seeded: GameState): Promise<void> {
    if (firstSceneStarted.has(gameId)) return;
    firstSceneStarted.add(gameId);

    generatingGames.add(gameId);
    io.to(gameId).emit(E.GENERATING, { generating: true });
    broadcastState(gameId);
    let failed = false;
    try {
      const next = conversationEngine.beginChat(await conversationEngine.loadEvent(seeded));
      // Same crash-safe save order as the READY path: the event row lands
      // before the game row, so a crash in between regenerates cleanly.
      if (next.currentEvent) await repo.saveEvent(next.id, next.currentEvent);
      games.set(next.id, next);
      await repo.saveGame(next);
      generateNextPortrait(gameId).catch(() => {});
    } catch (err) {
      // Let a retry through: the seed is already persisted, so re-submitting the
      // personality from the guardian screen re-enters here and regenerates the
      // scene still personality-informed.
      failed = true;
      firstSceneStarted.delete(gameId);
      throw err;
    } finally {
      generatingGames.delete(gameId);
      // STATE first, then LOBBY. A LOBBY carrying ready=false that arrives
      // before the STATE carrying currentEventNumber === 1 reads, on the
      // client, as "pre-game and not readied" — i.e. a flash of the lobby on
      // top of a scene that already exists. Which is also why the reset stays
      // inside the `finally` rather than moving to the end of the `try`: the
      // `finally` runs after the `try` body, so ordering it any other way
      // inverts exactly the sequence this note is about.
      broadcastState(gameId);
      io.to(gameId).emit(E.GENERATING, { generating: false });
      if (!failed) {
        const session = sessions.get(gameId);
        if (session) sessions.set(gameId, resetReady(session));
        broadcastLobby(gameId);
      }
    }
  }

  /**
   * How many parent seats people hold, from the server's own records: the
   * live session and the saved seat rows, whichever knows more (a restart
   * empties the first). Never from anything the client says the game is —
   * `relationshipType` is client-chosen and plays no part in billing. (The AI
   * co-parent holds no seat row and is never charged for.)
   */
  async function humanSeats(gameId: string): Promise<number> {
    const live = sessions.get(gameId)?.players.length ?? 0;
    if (live >= 2) return live;
    try {
      return Math.max(live, (await repo.loadPlayers(gameId)).length);
    } catch {
      return live;
    }
  }

  /**
   * The partner-payment check for one step that would generate something for
   * the child. Free (true) with the paywall off, or with fewer than two people
   * seated. With two people seated, the child is marked due (once — markDue
   * is insert-if-absent) and nothing proceeds until the host has paid. On a
   * refusal both seats are sent their payment step.
   */
  async function paidOrFree(gameId: string): Promise<boolean> {
    if (!payments?.active()) return true;
    const two = (await humanSeats(gameId)) >= 2;
    const allowed = await payments.openingAllowed(gameId, two);
    if (!allowed) broadcastState(gameId);
    return allowed;
  }

  /**
   * Socket events that make the server generate something for the child.
   * Once the child exists (it has a seed), each one re-checks the payment.
   */
  const GENERATING_EVENTS = new Set<string>([
    E.READY, E.PARENT_MESSAGE, E.THERAPY_MESSAGE, E.START_SIDEBAR, E.END_SIDEBAR,
    E.END_CHAT, E.START_EPILOGUE, E.ADULT_CHAT, E.REPORT_CARD,
  ]);
  // Kid accounts: everything a seated player does that generates, or reaches the other player.
  const KID_GATED = new Set<string>([...GENERATING_EVENTS, E.SUBMIT_PERSONALITY, E.RETRY_OPENING, E.REQUEST_HANDOFF]);
  /** The other seats of a game, as kid-account keys. */
  const otherSeats = (gameId: string, token?: string): string[] =>
    (sessions.get(gameId)?.players ?? []).filter((p) => p.token !== token).map((p) => seatKey(p.token));

  // Everything a stranger seat does that generates, or reaches the other
  // player: re-checked on every event.
  const STRANGER_GATED = new Set<string>([...GENERATING_EVENTS, E.SUBMIT_PERSONALITY, E.RETRY_OPENING, E.TYPING]);

  /**
   * The opening: once every parent's answers are in, generate the personality
   * seed, then scene 1. Caller holds the game lock.
   *
   * Between the two sits the partner-payment gate. A child raised by two
   * humans whose host hasn't paid stops here, before anything is generated for
   * it: the state is saved, STATE shows the payment step, and the opening is
   * re-run when the payment lands (payments.onPaid) or when a client sends
   * RETRY_OPENING. With the paywall off this is exactly the old flow.
   */
  async function runOpening(gameId: string, updatedState: GameState, setStage: (s: "seed" | "scene") => void): Promise<void> {
    // Determine readiness: solo needs only parent1; multiplayer needs both
    const isSolo =
      updatedState.relationshipType === "solo parent" ||
      updatedState.relationshipType === "solo";

    const parent1 = updatedState.parentPersonalities.parent1;
    const parent2 = updatedState.parentPersonalities.parent2;
    // With the paywall on, two people seated means two answers, whatever the
    // label: the partner has "joined" (and the host is charged) only once
    // both have answered, exactly as in an invite game.
    const twoSeated = !!payments?.active() && (await humanSeats(gameId)) >= 2;
    const soloOpening = isSolo && !twoSeated;
    const allPersonalitiesReady = soloOpening ? !!parent1 : !!(parent1 && parent2);

    if (!allPersonalitiesReady || !parent1) {
      await repo.saveGame(updatedState);
      return;
    }

    // Seats, not `isSolo`: a game the client labelled solo that a second
    // person has sat down in is a two-human child.
    if (payments?.active()) {
      games.set(gameId, updatedState);
      if (!(await paidOrFree(gameId))) {
        await repo.saveGame(updatedState);
        return;
      }
    }

    setStage("seed");
    const seed = await generatePersonalitySeed(
      conversationEngine.llm,
      updatedState.childName,
      parent1,
      soloOpening ? undefined : parent2
    );
    const withSeed: GameState = { ...updatedState, personalitySeed: seed };
    games.set(gameId, withSeed);
    await repo.saveGame(withSeed);
    io.to(gameId).emit(E.PERSONALITY_SEED_READY, { personalitySeed: seed });

    // The reorder's whole point: scene 1 is generated HERE, from
    // `withSeed`, so the world manager sees the personality seed and both
    // parents' personalities. Passing `updatedState` (the pre-seed state)
    // or re-reading via currentState() before the games.set above would
    // silently reproduce the exact bug this replaces.
    //
    // Only for the opening — a co-parent submitting late (routes/game.ts
    // allows it) must never regenerate the scene that is already running.
    if (withSeed.phase === "event_intro" && withSeed.currentEventNumber === 0) {
      setStage("scene");
      await startFirstScene(gameId, withSeed);
    }
  }

  /**
   * The opening's failure has to be *said*, to both parents, in words a
   * player can act on — the same requirements the READY catch above
   * is written to, for the same reason.
   *
   * This used to be `failWithError(err, "SUBMIT_PERSONALITY")`, which is
   * wrong the same two ways. It emits to `socket` alone, and the submit
   * that reaches this code is whichever one completed the pair — so the
   * other parent, sitting on the identical screen, was told nothing at
   * all. And what it emitted was `String(err)`: for the failure seen in
   * the wild, "TimeoutError: The operation was aborted due to timeout"
   * (both calls above route through llm/routing-client.ts, whose
   * AbortSignal.timeout(90_000) is the whole budget — withRetry
   * deliberately does not retry timeouts). Nothing rendered it either
   * way.
   *
   * The retry needs no new protocol: SUBMIT_PERSONALITY is re-emittable
   * by design, both personalities are still in `games`, and
   * startFirstScene deletes its own guard on the way out. Either parent
   * pressing "try again" re-runs the whole opening. What made that
   * unreachable was the ready flags being cleared out from under the
   * guardian screen — see startFirstScene's `finally`.
   */
  function reportOpeningFailure(gameId: string, stage: "seed" | "scene", err: unknown, event: string): void {
    captureException(err, { tags: { component: "socket", event } });
    logger.error("opening_generation_failed", {
      gameId,
      stage,
      error: err instanceof Error ? err.stack : String(err),
    });
    io.to(gameId).emit(E.ERROR, {
      error:
        stage === "scene"
          ? "the first scene didn't finish building. try again."
          : "their personality didn't finish forming. try again.",
    });
  }

  // A child's host just paid: run its opening, if the game is live here. (If
  // it isn't — evicted, or a restart — the players' return sends RETRY_OPENING.)
  payments?.onPaid((gameId) => {
    if (!games.has(gameId)) return;
    let stage: "seed" | "scene" = "seed";
    lock(gameId, async () => {
      const state = games.get(gameId);
      if (!state) return;
      broadcastState(gameId);
      if (!(state.phase === "event_intro" && state.currentEventNumber === 0)) return;
      if (firstSceneStarted.has(gameId) || state.personalitySeed) return;
      await runOpening(gameId, state, (next) => { stage = next; });
    }).catch((err) => reportOpeningFailure(gameId, stage, err, "PAYMENT_PAID"));
  });

  /**
   * End-of-chat helper: runs the psychologist / identity-doc flow, saves
   * snapshot + game, resets ready flags, and broadcasts updated state.
   *
   * This function is intentionally lock-free — callers must ensure
   * serialization themselves (either by calling from within an existing
   * `withGameLock` block, or wrapping the call in one).
   */
  async function endChat(gameId: string, ipAddress: string | null): Promise<void> {
    const state = games.get(gameId);
    const session = sessions.get(gameId);
    if (!state || !session) return;
    if (state.phase !== "family_chat") return;

    // Kick the next scene off NOW, so the world manager runs in parallel with
    // the psychologist below and with however long the pair spend in the
    // debrief — rather than serially at the event_intro gate, where two people
    // sat watching "building the next scene…" for the whole call. This mirrors
    // the solo/HTTP path (routes/game.ts end-chat). It reuses the current
    // identity document, one scene behind: guidance queued by *this* scene's
    // trajectory check lands in the following scene's prefetch. A natural
    // one-scene delay, not a bug.
    //
    // Placed after the phase guard above so a duplicate END_CHAT (double-click,
    // reconnect, retry) cannot start a second world-manager call.
    startPrefetch(state);

    const emitChunk = (chunk: string) => {
      io.to(gameId).emit(E.DOC_CHUNK, { text: chunk });
    };

    /**
     * Put the `processing` phase on the wire BEFORE the psychologist call, not
     * after it.
     *
     * `endFamilyChat` runs END_FAMILY_CHAT (→ processing) and IDENTITY_UPDATED
     * (→ debrief) internally and returns only once both are done, so without
     * this every client jumped `family_chat` → `debrief` and `ProcessingScreen`
     * — whose fragments exist precisely to cover this call — never rendered.
     * Live that read as "walk away" doing nothing for ~60 seconds: same screen,
     * same transcript, button still live. The prefetch above widened the hole
     * by moving more waiting here.
     *
     * In-memory only, deliberately: no `repo.saveGame`. `processing` is a
     * transient the game must never be *rehydrated* into — a crash between here
     * and IDENTITY_UPDATED has to come back as `family_chat` so the END_CHAT
     * recovery path (see the message-cap branch) can re-run this whole
     * function. Persisting it would strand the game in a phase nothing can
     * advance. Reconnects inside this process read the live `games` map and so
     * still see `processing`.
     *
     * Free side effect worth naming: with the map holding `processing`, this
     * function's own `phase !== "family_chat"` guard makes a duplicate END_CHAT
     * a no-op for the whole duration of the call, instead of only for the
     * instant before it.
     */
    const onProcessing = (processingState: GameState) => {
      games.set(gameId, processingState);
      broadcastState(gameId);
    };

    const { state: next, sceneSafety } = await conversationEngine.endFamilyChat(
      state,
      emitChunk,
      onProcessing
    );
    const snap = next.identitySnapshots[next.identitySnapshots.length - 1];
    if (snap) await repo.saveSnapshot(next.id, snap);

    if (sceneSafety.tier === "block") {
      const lastParentMessage = [...next.messages].reverse().find((m) => m.sender !== "kid");
      await applyModerationBlock({
        repo,
        games,
        state: next,
        sender: lastParentMessage?.sender ?? "parent1",
        content: buildSceneTranscript(next),
        reason: sceneSafety.reason,
        ipAddress,
        banIp: false, // Scene-level block is an LLM judgment — end session + persist a flag for human review; do NOT auto-ban (only the reliable per-message OpenAI check auto-bans).
      });
      io.to(gameId).emit(E.ERROR, { error: "This session has ended." });
      broadcastState(gameId);
      return;
    }

    if (sceneSafety.tier === "concern") {
      const lastParentMessage = [...next.messages].reverse().find((m) => m.sender !== "kid");
      await recordConcern({
        repo,
        state: next,
        sender: lastParentMessage?.sender ?? "parent1",
        reason: sceneSafety.reason,
        ipAddress,
      });
      // NOTE: session continues. In-fiction consequences are handled by the
      // trajectory system today and the intervention ladder (Plan 3) later.

      // Dark Play Plan 4: only on a Tier A concern outcome (a clean/none
      // scene can't push an IP into all-dark, and a block already returned
      // above) — evaluate the cross-game ratio and, at most, write a
      // reviewable flag. Never allowed to break the scene.
      evaluateEscalation({ repo, ip: ipAddress, gameId: next.id }).catch((err) => {
        logger.error("escalation_evaluation_error", {
          gameId: next.id,
          error: err instanceof Error ? err.stack : String(err),
        });
      });
    }

    // Dark Play Plan 2: net concern accrues once per scene, at scene end.
    // The "block" path already returned above; here the tier is "concern" or
    // "none", so this raises (concern) or decays (clean) the accumulator.
    const accrued = transition(next, {
      type: "CONCERN_ACCRUED",
      delta: concernDeltaForTier(sceneSafety.tier),
    });

    games.set(accrued.id, accrued);
    await repo.saveGame(accrued);
    sessions.set(gameId, resetReady(session));
    io.to(gameId).emit(E.DOC_DONE, { documentType: "identity" });
    broadcastState(gameId);
    broadcastLobby(gameId);
  }

  io.on("connection", (socket: Socket) => {
    const data = socket.data as SocketData;

    // Every event runs as work for its game, so each model call it makes,
    // however deep or deferred, is traced under that game's id (and gets the
    // game's hosted / held tags). Registered first, so the other middleware
    // and the handler itself all run inside it. JOIN_GAME is for the game it
    // names; CREATE_GAME is for no game yet, even on a socket that sat in one.
    socket.use((packet, next) => {
      const event = String(packet[0]);
      const named = (packet[1] as { gameId?: unknown } | undefined)?.gameId;
      const gameId = event === E.CREATE_GAME ? null : event === E.JOIN_GAME ? (typeof named === "string" ? named : null) : data.gameId;
      runInGameContext(gameId, () => next());
    });

    // The partner payment, on every later step: once a child exists, an
    // event that would generate for it waits on paidOrFree. With the paywall
    // off this passes straight through, synchronously, as before.
    // A stranger seat stays bound to a verified adult for the whole game: a
    // later minor result or ban ends it at their next action.
    let strangerSeat: { gameId: string; mxid: string; subject: string } | null = null;
    socket.use((packet, next) => {
      const seat = strangerSeat;
      // Not HANDLE_EXCHANGE (the reveal re-checks both seats itself) or
      // STRANGER_REPORT (always accepted; a report filed by a suspended seat
      // is a counter-report, reviewed only).
      if (!seat || seat.gameId !== data.gameId || !stranger || !STRANGER_GATED.has(String(packet[0]))) return next();
      Promise.all([stranger.age.adultForPool(seat.mxid), stranger.store.isSuspended(seat.subject), stranger.gameStopped(seat.gameId)]).then(
        ([pool, suspended, stopped]) => {
          if (!pool.ok || stranger.off()) {
            // A minor result or a ban: put out of the seat, now.
            logger.warn("stranger_seat_closed", { gameId: seat.gameId });
            socket.emit(E.ERROR, { error: STRANGER_PRIVATE });
            socket.disconnect(true);
            return;
          }
          if (stopped) {
            // A report was filed in this game: nothing more happens in it.
            // Silent until its neutral ending is due, then that ending.
            if (stranger.gameEndedNow(seat.gameId)) socket.emit(E.STRANGER_GAME_ENDED, {});
            return;
          }
          if (suspended) {
            // Suspended (a report elsewhere, or upheld): the game just ends.
            logger.info("stranger_seat_suspended", { gameId: seat.gameId });
            socket.emit(E.STRANGER_GAME_ENDED, {});
            return;
          }
          next();
        },
        (err) => {
          logger.error("stranger_seat_check_failed", { error: err instanceof Error ? err.message : String(err) });
          socket.emit(E.ERROR, { error: "couldn't check this seat. try again." });
        },
      );
    });

    // Kid accounts: a parent can take their yes back at any time, so a seat is
    // checked at each step, not only when it is taken. (Stranger seats are
    // ID-checked adults and never have a kidSeat.)
    socket.use((packet, next) => {
      const { gameId, kidSeat } = data;
      if (!kidSeat || !gameId || !kids?.active() || !KID_GATED.has(String(packet[0]))) return next();
      const token = sessions.get(gameId)?.players.find((p) => seatKey(p.token) === kidSeat)?.token;
      kids.need(gameId, kidSeat, undefined, otherSeats(gameId, token)).then(
        (need) => (need ? void socket.emit(E.KID_NEED, { need }) : next()),
        (err) => {
          logger.error("kid_seat_check_failed", { gameId, error: err instanceof Error ? err.message : String(err) });
          socket.emit(E.ERROR, { error: "couldn't check this seat. try again." });
        },
      );
    });

    socket.use((packet, next) => {
      const gameId = data.gameId;
      if (!payments?.active() || !gameId || !GENERATING_EVENTS.has(String(packet[0]))) return next();
      const state = games.get(gameId);
      // No seed yet: nothing these events do generates (READY waits on the
      // seed); the opening's own gate in runOpening covers the seed itself.
      if (!state?.personalitySeed) return next();
      paidOrFree(gameId).then(
        (ok) => { if (ok) next(); },
        (err) => {
          // Fail closed for a two-human child: say so, generate nothing.
          logger.error("partner_gate_check_failed", { gameId, error: err instanceof Error ? err.message : String(err) });
          socket.emit(E.ERROR, { error: "couldn't check this child's payment. try again." });
        },
      );
    });

    function fail(message: string): void {
      socket.emit(E.ERROR, { error: message });
    }

    const refuse = (need: KidNeed): void => void socket.emit(E.KID_NEED, { need });

    // Report an unexpected socket-handler error to Sentry/GlitchTip (no-op
    // unless SENTRY_DSN is set), then surface it to the client via `fail`.
    // These handlers catch their own exceptions, so the global uncaught/
    // unhandled handlers never see them — capture must happen here.
    function failWithError(err: unknown, event: string): void {
      captureException(err, { tags: { component: "socket", event } });
      fail(String(err));
    }

    function currentState(): GameState | undefined {
      const state = data.gameId ? games.get(data.gameId) : undefined;
      if (!state) return state;
      // Repair-on-read, with write-back so the shared map converges: any
      // transport can seed `games` from the repository (lib/resolve-game.ts),
      // and only this normalisation keeps a rehydrated between-scenes game from
      // handing the READY handler a scene it has already played.
      const repaired = normalizeRehydrated(state);
      if (repaired !== state) games.set(state.id, repaired);
      return repaired;
    }

    // ---- CREATE_GAME ----
    socket.on(E.CREATE_GAME, async (payload: CreateGamePayload) => {
      if (!payload?.childName) return fail("childName is required");
      // A claimed userId that looks like a campus id is dropped: campus ids
      // only ever come from a verified pass (campusIdentity).
      const claimedUserId = sanitizeClaimedUserId(payload.userId);
      if (claimedUserId && (await repo.childSafety.isIdentifierBanned({ kind: "matrix", value: claimedUserId }).catch(() => false))) {
        return fail("Forbidden");
      }
      // Web cabinets: a verified campus id, refused if a confirmed case banned
      // it. Unknown/expired identities are ignored (anonymous play).
      // No await at all when no identity was sent: these handlers are
      // ordering-sensitive (see the handoff note above), and anonymous play
      // must behave exactly as before.
      const campus = payload.campusIdentity ? await campusIdentityForRequest(repo, payload.campusIdentity) : NO_CAMPUS;
      if (campus.sub && (await isCampusSubBanned(repo, campus.sub))) return fail("Forbidden");
      const k = kids?.active() ? kids : null;
      const isAdult = k ? k.classify(payload.birthYear, payload.hadBirthday) : null;
      const admitted = k ? await k.admit({ isAdult, secret: payload.kidAccount, partner: true }) : null;
      if (admitted?.need) return refuse(admitted.need);
      const state = createGame(payload.childName, payload.relationshipType);
      games.set(state.id, state);
      await repo.saveGame(state);
      // Dark Play Plan 4: record the creating IP — the denominator prerequisite
      // for escalation detection (see safety/escalation.ts). Not part of
      // GameState; written directly to the games row.
      await repo.recordGameIp(state.id, getSocketIp(socket));

      let session = createSession(state.id);
      const added = addPlayer(session, socket.id, payload.displayName, claimedUserId, campus.sub ?? undefined);
      session = added.session;
      sessions.set(state.id, session);
      await logIp(repo.childSafety, {
        ip: getSocketIp(socket), gameRef: state.id, event: "socket_create", slot: added.player.slot,
        userAgent: socket.handshake.headers["user-agent"] ?? null, ...seatAccount(added.player, claimedUserId),
      });

      bindSeat(data, state.id, added.player);
      if (k && admitted?.need === null) {
        await k.fileSeat(state.id, seatKey(added.player.token), isAdult === true, admitted.accountId);
        data.kidSeat = isAdult ? undefined : seatKey(added.player.token);
      }
      await socket.join(state.id);
      await socket.join(slotRoom(state.id, added.player.slot));

      await repo.savePlayer(state.id, added.player.slot, added.player.displayName, added.player.token, added.player.userId, added.player.campusSub);
      socket.emit(E.JOINED, { gameId: state.id, slot: added.player.slot, playerToken: added.player.token, ...campusField(campus) });
      broadcastLobby(state.id);
      generateFirstPortrait(state.id).catch(() => {});
    });

    // ---- JOIN_GAME (new join OR reconnect) ----
    socket.on(E.JOIN_GAME, async (payload: JoinGamePayload) => {
      const gameId = payload?.gameId;
      if (!gameId) return fail("gameId is required");
      const claimedUserId = sanitizeClaimedUserId(payload.userId);

      // Redeem a device-handoff code FIRST, and synchronously — before the
      // first await in this handler. Single-use has to mean single-use under
      // concurrency: two sockets presenting the same code (the player's phone
      // and a chat app's link prefetcher, say) must not both get past this
      // point, and anything after an await could interleave. The claim is
      // burned here; the slot is bound below, once the session is resolved.
      let handoff: HandoffClaim | null = null;
      if (typeof payload?.handoffCode === "string" && payload.handoffCode.length > 0) {
        handoff = consumeHandoffCode(payload.handoffCode, gameId);
        // Never echo the code back — not in this message, not anywhere.
        if (!handoff) return fail(HANDOFF_REJECTED);
      }

      // A Matrix ID banned by a confirmed child-safety case cannot join.
      // (Matrix IDs are unverified; the IP ban is the stronger control.)
      if (claimedUserId && (await repo.childSafety.isIdentifierBanned({ kind: "matrix", value: claimedUserId }).catch(() => false))) {
        return fail("Forbidden");
      }
      // A campus id is verified, so its ban is the strong control here.
      // No await at all when no identity was sent: these handlers are
      // ordering-sensitive (see the handoff note above), and anonymous play
      // must behave exactly as before.
      const campus = payload.campusIdentity ? await campusIdentityForRequest(repo, payload.campusIdentity) : NO_CAMPUS;
      if (campus.sub && (await isCampusSubBanned(repo, campus.sub))) return fail("Forbidden");

      // Load game state if not in memory
      let state = games.get(gameId);
      if (!state) {
        // The research lookup runs concurrently with loadGame and never
        // delays registering the game: the state goes into `games` straight
        // after loadGame resolves, and parentContext is filled into that
        // registered object in place once the lookup lands.
        const lookup = loadParentContext(gameId, repo).catch((err) => {
          logger.warn("parent_context_rehydrate_failed", { gameId, error: err instanceof Error ? err.message : String(err) });
          return "";
        });
        const loaded = await repo.loadGame(gameId);
        if (loaded) {
          state = games.get(gameId) ?? loaded;
          games.set(gameId, state);
          const registered = state;
          void lookup.then((ctx) => {
            const live = games.get(gameId) ?? registered;
            // Fail closed: a seated game never takes a late-arriving context.
            const seated = (sessions.get(gameId)?.players.length ?? 0) > 0;
            if (ctx && !seated && isResearchEnabled() && !live.parentContext) live.parentContext = ctx;
          });
        }
      }
      if (!state) return fail("Game not found");
      // The payment step rides on STATE, which is synchronous: load it first.
      if (payments) await payments.hydrate(gameId);

      // Repair the one state the persistence layer cannot represent faithfully
      // (see normalizeRehydrated). Applied to the resolved state, not just to a
      // fresh reload: `lib/resolve-game.ts` seeds the SAME games map from the
      // repo on any REST touch, so the map can already hold an unrepaired
      // reload by the time a player joins.
      const repaired = normalizeRehydrated(state);
      if (repaired !== state) {
        games.set(gameId, repaired);
        state = repaired;
      }

      // Restore session from DB if not in memory
      let session = sessions.get(gameId) ?? createSession(gameId);
      if (session.players.length === 0) {
        const dbPlayers = await repo.loadPlayers(gameId);
        for (const rec of dbPlayers) {
          session = {
            ...session,
            players: [
              ...session.players,
              {
                slot: rec.slot as PlayerSlot,
                connectionId: "",
                displayName: rec.displayName,
                ready: false,
                connected: false,
                token: rec.token,
                userId: rec.userId,
                ...(rec.campusSub ? { campusSub: rec.campusSub } : {}),
              },
            ],
          };
        }
        sessions.set(gameId, session);
      }

      // ---- Stranger mode: only the matched adult may sit in each seat ----
      // No new seats, no reclaim of a dropped seat by anyone else, no handoff
      // code: only this seat's own token, presented with the stranger pass of
      // the verified adult the seat was matched to (re-checked every time).
      // Recognised from state already in hand (or this process's own run
      // table): an ordinary game takes no extra await here.
      const k = kids?.active() ? kids : null;
      let strandedNoShow = false;
      let strangerEnded = false;
      if (stranger?.matching && (state.relationshipType === STRANGER_RELATIONSHIP || stranger.matching.isRun(gameId))) {
        const matching = stranger.matching;
        const seats = await matching.runFor(gameId);
        if (seats) {
          const token = typeof payload.playerToken === "string" ? payload.playerToken : "";
          if (seats.discarded || handoff || !token) return fail(STRANGER_PRIVATE);
          // A seat already taken (by this token), or one still reserved for it.
          const slot = (getPlayerByToken(session, token)?.slot as StrangerSlot | undefined) ?? matching.reservedSlot(gameId, token);
          if (!slot) return fail(STRANGER_PRIVATE);
          const holder = await stranger.seatHolderOk(seats, slot, payload.strangerPass);
          if (!holder) return fail(STRANGER_PRIVATE);
          // Host tools H12: a meetup's host or guest reader never sits in a game at it.
          if (seats.eventId && (await hostsOn()?.refusedSeat(seats.eventId, seats[slot]))) return fail(STRANGER_PRIVATE);
          // A suspended account takes no new seat and returns to no game but
          // the one it was reported in — and nothing it sees may differ from
          // what any other player sees. Back in its own seat of a reported
          // game: an ordinary reconnect (the gate drops every action it
          // sends), with the ending when, and only when, it reaches the
          // reporter too. Anywhere else: that same neutral ending, no seat —
          // never an error.
          if (await stranger.seatSuspended(seats, slot)) {
            const ownSeat = !!getPlayerByToken(sessions.get(gameId) ?? session, token);
            if (!ownSeat || !(await stranger.gameStopped(gameId))) {
              logger.info("stranger_seat_suspended", { gameId });
              socket.emit(E.STRANGER_GAME_ENDED, {});
              return;
            }
          }
          // Re-read after the awaits: never write back a stale session (the
          // window may have lapsed, or the game been discarded, meanwhile).
          session = sessions.get(gameId) ?? session;
          if (!getPlayerByToken(session, token)) {
            if (matching.reservedSlot(gameId, token) !== slot) return fail(STRANGER_PRIVATE);
            const seat: Player = { slot, connectionId: "", displayName: matching.reservedName(gameId, slot), ready: false, connected: false, token };
            session = { ...session, players: [...session.players.filter((p) => p.slot !== slot), seat] };
            sessions.set(gameId, session);
            // Arrived NOW, in the same turn as taking the seat: the join window
            // must not lapse this seat while the save below is in flight.
            matching.markArrived(gameId, slot);
            await repo.savePlayer(gameId, slot, seat.displayName, token);
            session = sessions.get(gameId) ?? session;
          } else if (!matching.isPending(gameId) && session.players.length < 2) {
            // Restarted mid-window: the other reservation died with the process.
            strandedNoShow = true;
          }
          // Whatever happened during the awaits, a stranger join only ever
          // continues as a reconnect to its own seat — never to "new player".
          if (!getPlayerByToken(session, token)) return fail(STRANGER_PRIVATE);
          strangerSeat = { gameId, mxid: holder, subject: seats[slot] };
          strangerEnded = (await stranger.gameStopped(gameId)) && stranger.gameEndedNow(gameId);
          session = sessions.get(gameId) ?? session;
          if (!getPlayerByToken(session, token)) return fail(STRANGER_PRIVATE);
          stranger.noteSeatHolder(gameId, slot, holder);
          matching.markArrived(gameId, slot);
          if (strandedNoShow) {
            const me = getPlayerByToken(session, token);
            if (me) matching.adoptStranded(seats, slot, { mxid: holder, displayName: me.displayName, childName: state.childName, meetupCode: stranger.passes.resolve(payload.strangerPass)?.meetupCode ?? null });
          }
        }
      }

      // ---- Device handoff: this socket takes over the slot the code was
      // minted for. Deliberately routed through the very same reconnect path a
      // returning player uses — the handoff's only job is to establish *which*
      // slot, after which this is an ordinary reconnect and inherits all of its
      // behaviour, including preserving the player's ready flag.
      if (handoff) {
        let player = getPlayerBySlot(session, handoff.slot);
        // The slot has no player record at all: the game was reset or the
        // players row is gone. Nothing to hand off to.
        if (!player) return fail(HANDOFF_REJECTED);
        // A seat whose verified campus id is banned can't move to a new device either.
        if (player.campusSub) {
          if (await isCampusSubBanned(repo, player.campusSub)) return fail("Forbidden");
          // Re-read after the await: never write back a session another
          // handler changed meanwhile (a co-player's join, a reconnect).
          session = sessions.get(gameId) ?? session;
          player = getPlayerBySlot(session, handoff.slot);
          if (!player) return fail(HANDOFF_REJECTED);
        }

        supersedeActiveSocket(player, socket.id);
        const moved = reconnectPlayer(session, player.token, socket.id);
        session = moved.session;
        sessions.set(gameId, session);
        bindSeat(data, gameId, moved.player);
        data.kidSeat = k && (await k.isKidSeat(gameId, seatKey(moved.player.token))) ? seatKey(moved.player.token) : undefined;
        await socket.join(gameId);
        await socket.join(slotRoom(gameId, moved.player.slot));
        // The new device gets the ordinary long-lived credential, which it
        // stores exactly as a first join would. From here it is indistinguishable
        // from the device that started the session.
        socket.emit(E.JOINED, { gameId, slot: moved.player.slot, playerToken: moved.player.token });
        broadcastLobby(gameId);
        socket.emit(
          E.STATE,
          view(state, moved.player.slot, generatingGames.has(gameId))
        );
        return;
      }

      // Token-based reconnect: returning player reclaims their slot
      if (payload.playerToken) {
        let existing = getPlayerByToken(session, payload.playerToken);
        if (existing?.campusSub) {
          // The seat's own verified campus id is banned: no way back in.
          if (await isCampusSubBanned(repo, existing.campusSub)) return fail("Forbidden");
          // Re-read after the await: never write back a stale session.
          session = sessions.get(gameId) ?? session;
          existing = getPlayerByToken(session, payload.playerToken);
        }
        // (A stranger seat's adult was ID-checked just above.)
        if (existing && k && strangerSeat?.gameId !== gameId) {
          // A seat from before kid accounts gives its age now, once.
          const key = seatKey(existing.token);
          const others = otherSeats(gameId, existing.token);
          let need = await k.need(gameId, key, payload.kidAccount, others);
          const isAdult = need === "age" ? k.classify(payload.birthYear, payload.hadBirthday) : null;
          if (isAdult !== null) {
            await k.fileSeat(gameId, key, isAdult, null);
            need = await k.need(gameId, key, payload.kidAccount, others);
          }
          if (need) return refuse(need);
          // Re-read after the awaits: never write back a stale session.
          session = sessions.get(gameId) ?? session;
          existing = getPlayerByToken(session, payload.playerToken);
        }
        if (existing) {
          // Symmetry with the handoff path: if a *live* socket currently holds
          // this slot, it is being taken over and must be told. This is what
          // makes the reverse direction (taking the game back on the device you
          // handed off from) non-silent — without it the phone would keep a
          // ready button that no longer reaches the server.
          supersedeActiveSocket(existing, socket.id);
          let reconnected = reconnectPlayer(session, payload.playerToken, socket.id);
          session = reconnected.session;
          // A seat that started before its cabinet sign-in finished takes the
          // verified campus id on its first rejoin; one it already has stays.
          if (campus.sub && !reconnected.player.campusSub) {
            const player = { ...reconnected.player, campusSub: campus.sub };
            session = { ...session, players: session.players.map((p) => (p.slot === player.slot ? player : p)) };
            reconnected = { session, player };
          }
          sessions.set(gameId, session);
          if (reconnected.player.campusSub && reconnected.player.campusSub === campus.sub) {
            const pl = reconnected.player;
            await repo.savePlayer(gameId, pl.slot, pl.displayName, pl.token, pl.userId, pl.campusSub);
          }
          bindSeat(data, gameId, reconnected.player);
          data.kidSeat = k && (await k.isKidSeat(gameId, seatKey(reconnected.player.token))) ? seatKey(reconnected.player.token) : undefined;
          await socket.join(gameId);
          await socket.join(slotRoom(gameId, reconnected.player.slot));
          await logIp(repo.childSafety, {
            ip: getSocketIp(socket), gameRef: gameId, event: "socket_rejoin", slot: reconnected.player.slot,
            userAgent: socket.handshake.headers["user-agent"] ?? null, ...seatAccount(reconnected.player, reconnected.player.userId),
          });
          socket.emit(E.JOINED, { gameId, slot: reconnected.player.slot, playerToken: reconnected.player.token, ...campusField(campus) });
          broadcastLobby(gameId);
          // Reconnect used to emit STATE but never GENERATING, so a returning
          // client kept whatever stale generating flag it had. The flag now
          // rides on STATE itself, which closes that hole (playtest note 7).
          socket.emit(
            E.STATE,
            view(state, reconnected.player.slot, generatingGames.has(gameId))
          );
          if (strandedNoShow) socket.emit(E.STRANGER_NO_SHOW, {});
          if (strangerEnded) socket.emit(E.STRANGER_GAME_ENDED, {});
          return;
        }
      }

      // Kid accounts: a new player says how old they are before they get a seat.
      const newcomerAdult = k ? k.classify(payload.birthYear, payload.hadBirthday) : null;
      const admitted = k ? await k.admit({ isAdult: newcomerAdult, secret: payload.kidAccount, partner: true, gameId, others: otherSeats(gameId) }) : null;
      if (admitted?.need) return refuse(admitted.need);
      if (k) session = sessions.get(gameId) ?? session;

      // New player: assign to first free slot
      let added;
      try {
        added = addPlayer(session, socket.id, payload.displayName, claimedUserId, campus.sub ?? undefined);
      } catch {
        return fail("This game already has two players");
      }
      session = added.session;
      sessions.set(gameId, session);
      // Research context is solo-only: seating a player drops it, in place.
      // Cleared again once the seat row is saved (below), so an answer that
      // landed in between cannot leave one behind.
      const clearParentContext = () => {
        const live = games.get(gameId);
        if (live) {
          live.parentContext = undefined;
          // Repair is solo/REST only: a seated game carries no pending note.
          live.repairNote = null;
        }
      };
      clearParentContext();

      bindSeat(data, gameId, added.player);
      if (k && admitted?.need === null) {
        await k.fileSeat(gameId, seatKey(added.player.token), newcomerAdult === true, admitted.accountId);
        data.kidSeat = newcomerAdult ? undefined : seatKey(added.player.token);
      }
      await socket.join(gameId);
      await socket.join(slotRoom(gameId, added.player.slot));

      await repo.savePlayer(gameId, added.player.slot, added.player.displayName, added.player.token, added.player.userId, added.player.campusSub);
      await logIp(repo.childSafety, {
        ip: getSocketIp(socket), gameRef: gameId, event: "socket_join", slot: added.player.slot,
        userAgent: socket.handshake.headers["user-agent"] ?? null, ...seatAccount(added.player, added.player.userId),
      });
      clearParentContext();
      socket.emit(E.JOINED, { gameId, slot: added.player.slot, playerToken: added.player.token, ...campusField(campus) });
      broadcastLobby(gameId);
      socket.emit(
        E.STATE,
        view(state, added.player.slot, generatingGames.has(gameId))
      );
      // A second person sitting down in a child that already exists (a game
      // played solo until now) is the partner joining: the child is due now.
      if (games.get(gameId)?.personalitySeed) await paidOrFree(gameId);
    });

    // ---- REQUEST_HANDOFF ----
    // "Can I keep playing from my phone?" Answers with a code, to this socket
    // alone, that another device can exchange for this slot.
    //
    // Authorisation is the socket binding itself: `data.slot` was set by a
    // CREATE/JOIN this connection already completed, so a socket can only ever
    // mint for the slot it is playing. There is deliberately no REST equivalent
    // — see REQUEST_HANDOFF in protocol.ts.
    //
    // The code is emitted and then forgotten. It is never logged (not here, not
    // on redemption, not on failure), never broadcast to the room, and never
    // persisted; the co-parent has no way to observe that it happened.
    socket.on(E.REQUEST_HANDOFF, () => {
      const gameId = data.gameId;
      const slot = data.slot;
      if (!gameId || !slot || slot === "kid") return fail("Not in a game");
      // A stranger game's seat is bound to a verified adult: it can't be
      // passed to another device by code (JOIN refuses the code anyway).
      if (stranger?.matching?.isRun(gameId) || games.get(gameId)?.relationshipType === STRANGER_RELATIONSHIP) {
        return fail("Handoff isn't available in stranger games.");
      }
      const minted = mintHandoffCode(gameId, slot);
      socket.emit(E.HANDOFF_CODE, { code: minted.code, expiresAt: minted.expiresAt });
    });

    // ---- READY ----
    // Serialized through the per-game lock so concurrent or duplicate READY
    // events (e.g. a player clicking "ready" several times while a scenario is
    // still generating) can't each fire their own event generation. Crucially,
    // ready flags are cleared BEFORE the long generation await, so a re-entrant
    // READY sees allReady=false and is a no-op. Previously this handler was
    // lock-free and only reset ready AFTER loadEvent returned, so extra clicks
    // spawned multiple loadEvent() calls whose scenarios clobbered each other
    // (rapidly-swapping / stuck scenarios).
    socket.on(E.READY, async (payload: ReadyPayload) => {
      const gameId = data.gameId;
      if (!gameId) return fail("Not in a game");

      await lock(gameId, async () => {
        const session = sessions.get(gameId);
        const state = currentState();
        if (!session || !state) return fail("Not in a game");

        sessions.set(gameId, setReady(session, socket.id, !!payload?.ready));
        broadcastLobby(gameId);

        // ---- The opening gate does not generate anything ----
        // Scene 1 is built from the personality seed (see startFirstScene), and
        // the seed does not exist until both parents have finished the guardian
        // quiz. Generating here is what made the first scene of every game
        // personality-blind, and it is what put a ~20s "building the next
        // scene…" wait in front of a questionnaire that needs neither the scene
        // nor a second player.
        //
        // The ready flags are deliberately NOT reset and NOT waited on for both
        // players: this one flag, read back off the LOBBY broadcast, is what
        // takes a player into the quiz. It is per-player (the lobby's own button
        // is disabled until both parents are connected, so it still can't fire
        // before the pair exists), it is server-owned, and it survives long
        // enough to be the durable answer to "has this player passed the
        // lobby?" — which nothing in GameState records. resetReady() here would
        // yank both clients back to the lobby mid-quiz. startFirstScene clears
        // them once scene 1 exists.
        const awaitingPersonality =
          state.phase === "event_intro" &&
          state.currentEventNumber === 0 &&
          state.personalitySeed === "";
        if (awaitingPersonality) {
          // The creating player has never received a STATE at this point:
          // CREATE_GAME emits JOINED + LOBBY only, and JOIN_GAME's STATE goes to
          // the joiner alone. Previously the gate's own generation broadcast one
          // as a side effect; now that nothing generates here, without this the
          // creator's client holds `state === null`, can't tell it has passed
          // the lobby, and never enters the quiz — so the second personality
          // never arrives and the game sits there.
          broadcastState(gameId);
          return;
        }

        const updated = sessions.get(gameId)!;
        if (!allReady(updated)) return;

        // Both ready → advance exactly once. Clear ready flags up front so any
        // duplicate READY arriving during the await below is a no-op.
        sessions.set(gameId, resetReady(updated));
        broadcastLobby(gameId);

        try {
          // A fresh scene is needed when no scenario is loaded, and ALSO when
          // the loaded scenario has already been played out. The latter is the
          // "it dropped us back into the same conversation" report: a
          // rehydrated game can arrive at event_intro still holding the last
          // finished scene (see normalizeRehydrated), and the recovery branch
          // below would beginChat() straight back into it — same event, same
          // transcript. Playing a scene twice is never the right answer, so it
          // routes here instead.
          const needsFreshScene =
            state.phase === "event_intro" &&
            (state.currentEvent === null || sceneAlreadyPlayed(state));

          if (needsFreshScene) {
            // One gate takes the pair all the way into the chat: obtain the
            // scenario, then begin the chat inside the same lock.
            //
            // This used to stop after loadEvent and demand a SECOND both-ready
            // round. In production that stranded 9 of 13 fully-joined games in
            // event_intro with zero messages and no exception logged — two
            // people cannot reliably re-synchronise across a ~20s model call
            // while the UI silently clears the ready flags they just set.
            generatingGames.add(gameId);
            io.to(gameId).emit(E.GENERATING, { generating: true });
            // Broadcast immediately so the flag reaches clients on STATE too,
            // not only via the fire-and-forget GENERATING event.
            broadcastState(gameId);
            try {
              // LOAD_EVENT is guarded on `currentEvent === null`, so a stale
              // already-played scenario has to be cleared before we regenerate.
              const base =
                state.currentEvent === null ? state : { ...state, currentEvent: null };

              // Consume the prefetch started at scene end (endChat). When one
              // is available this gate costs nothing; otherwise — first scene
              // of the game, a failed prefetch, or a game rehydrated in another
              // process — fall back to the synchronous world-manager call.
              const pending = prefetchedEvents.get(gameId);
              prefetchedEvents.delete(gameId);
              const prefetched = pending ? await pending : null;

              // applyPrefetchedEvent reduces START_EVENT, which lands directly
              // in family_chat — beginChat() after it would be an illegal
              // transition. Only the loadEvent path needs the second step.
              const next = prefetched
                ? conversationEngine.applyPrefetchedEvent(base, prefetched)
                : conversationEngine.beginChat(await conversationEngine.loadEvent(base));

              // Save order is deliberate and crash-safe: the event row lands
              // BEFORE the game row. Crashing in between leaves the games row
              // one scene back, which regenerates cleanly (saveEvent upserts on
              // (game_id, event_number)). The reverse order would persist
              // "family_chat at scene N+1" with no scene N+1 row — a chat with
              // no scenario, unrecoverable.
              if (next.currentEvent) await repo.saveEvent(next.id, next.currentEvent);
              games.set(next.id, next);
              await repo.saveGame(next);
              generateNextPortrait(gameId).catch(() => {});
            } finally {
              // Order matters. Clearing the flag first means the STATE below
              // already carries `generating: false` alongside the new scene, so
              // the authoritative update lands as one consistent frame. The
              // GENERATING event goes out AFTER it: emitting it first left a
              // window where a client held generating=false against a stale
              // event_intro STATE and briefly rendered a live ready button.
              generatingGames.delete(gameId);
              broadcastState(gameId);
              io.to(gameId).emit(E.GENERATING, { generating: false });
              broadcastLobby(gameId);
            }
          } else if (state.phase === "event_intro" && state.currentEvent !== null) {
            // Recovery path: games left mid-handshake by the old two-round gate
            // still have a scenario and no messages against it. One gate
            // finishes them. Guarded by needsFreshScene above, so this can only
            // begin a scene that has genuinely never been played.
            const next = conversationEngine.beginChat(state);
            games.set(next.id, next);
            await repo.saveGame(next);
            broadcastState(gameId);
            broadcastLobby(gameId);
            generateNextPortrait(gameId).catch(() => {});
          } else if (state.phase === "debrief") {
            // Dark Play Plan 3 — the intervention ladder takes priority over
            // both the epilogue-vs-next-scene branch below: a due rung
            // reroutes the game into consult/therapy/cps_review instead of
            // event_intro. Only when no rung is due does the existing
            // (unchanged) epilogue-vs-next-scene logic run.
            const rung = selectDueRung(state.concernLevel, state.highestRungFired);
            if (rung > 0) {
              const emitChunk = (chunk: string) => {
                io.to(gameId).emit(E.DOC_CHUNK, { text: chunk });
              };
              const result =
                rung === 1
                  ? await conversationEngine.generateConsult(state, emitChunk)
                  : rung === 2
                  ? await conversationEngine.openTherapy(state, emitChunk)
                  : await endgameEngine.runCpsReview(state, emitChunk);
              games.set(result.state.id, result.state);
              await repo.saveGame(result.state);
              // Close the DOC_CHUNK stream so clients clear streamingDocText —
              // the intervention text now lives in state (interventionText /
              // therapyMessages) and the screen reads it from there. Without
              // this the accumulated buffer leaks into the next ProcessingScreen.
              io.to(gameId).emit(E.DOC_DONE, { documentType: "intervention" });
              broadcastState(gameId);
              broadcastLobby(gameId);
            } else if (state.currentEventNumber >= state.totalEvents) {
              const emitChunk = (chunk: string) => {
                io.to(gameId).emit(E.DOC_CHUNK, { text: chunk });
              };
              const result = await endgameEngine.generateEpilogue(state, emitChunk);
              games.set(result.state.id, result.state);
              await repo.saveGame(result.state);
              broadcastState(gameId);
              broadcastLobby(gameId);
              io.to(gameId).emit(E.EPILOGUE, { epilogue: result.epilogue });
            } else {
              const next = conversationEngine.endDebrief(state);
              games.set(next.id, next);
              await repo.saveGame(next);
              broadcastState(gameId);
              broadcastLobby(gameId);
            }
          } else if (state.phase === "consult") {
            let next = transition(state, { type: "CONCERN_ACCRUED", delta: -CONSULT_DECAY });
            next = transition(next, { type: "END_INTERVENTION" });
            games.set(next.id, next);
            await repo.saveGame(next);
            broadcastState(gameId);
            broadcastLobby(gameId);
          } else if (state.phase === "therapy") {
            let next = transition(state, { type: "CONCERN_ACCRUED", delta: -THERAPY_DECAY });
            next = transition(next, { type: "END_INTERVENTION" });
            games.set(next.id, next);
            await repo.saveGame(next);
            broadcastState(gameId);
            broadcastLobby(gameId);
          } else if (state.phase === "cps_review") {
            if (state.cpsOutcome === "removal") {
              const emitChunk = (chunk: string) => {
                io.to(gameId).emit(E.DOC_CHUNK, { text: chunk });
              };
              const result = await endgameEngine.generateRemovalEpilogue(state, emitChunk);
              games.set(result.state.id, result.state);
              await repo.saveGame(result.state);
              broadcastState(gameId);
              broadcastLobby(gameId);
              io.to(gameId).emit(E.EPILOGUE, { epilogue: result.epilogue });
            } else {
              // "stay" | "safety_plan" — never bans, never skips decay.
              let next = transition(state, { type: "CONCERN_ACCRUED", delta: -CPS_STAY_DECAY });
              next = transition(next, { type: "END_INTERVENTION" });
              games.set(next.id, next);
              await repo.saveGame(next);
              broadcastState(gameId);
              broadcastLobby(gameId);
            }
          }
        } catch (err) {
          /**
           * A failed advance has to be *said*, to both players, in words a
           * player can act on.
           *
           * This used to be `failWithError(err, "READY")`, which is wrong twice
           * over. It emits to `socket` alone — but the READY that reaches this
           * code is whichever one completed the pair, so the other parent was
           * told nothing at all. And it sends `String(err)`, which for the
           * failure actually seen in the wild is
           * "TimeoutError: The operation was aborted due to timeout" — the
           * world-manager call gives up at 90s (AbortSignal.timeout(90_000) in
           * llm/routing-client.ts completeResponse; withRetry deliberately
           * does not retry timeouts, so 90s is the whole budget). Nothing
           * rendered it, so both clients just slid back to the ready gate as if
           * they had never pressed it.
           *
           * The retry needs no new protocol. resetReady() ran before the try,
           * and the inner `finally` has already broadcast STATE with
           * generating:false — so both players are sitting at a live gate and
           * pressing ready again regenerates. The copy says so.
           */
          captureException(err, { tags: { component: "socket", event: "READY" } });
          logger.error("ready_advance_failed", {
            gameId,
            phase: games.get(gameId)?.phase,
            error: err instanceof Error ? err.stack : String(err),
          });
          io.to(gameId).emit(E.ERROR, {
            error:
              games.get(gameId)?.phase === "event_intro"
                ? "the next scene didn't finish building. ready up again to retry."
                : "something went wrong moving the story on. try that again.",
          });
        }
      });
    });

    // ---- PARENT_MESSAGE ----
    socket.on(E.PARENT_MESSAGE, (payload: ParentMessagePayload) => {
      const gameId = data.gameId;
      const slot = data.slot;
      if (!gameId || !slot) return fail("Not in a game");
      if (slot === "kid") return fail("Invalid sender");
      if (!payload?.content?.trim()) return;

      lock(gameId, async () => {
        const state = currentState();
        const session = sessions.get(gameId);
        if (!state || !session) { fail("Not in a game"); return; }

        // A terminated session must not accept further input.
        if (state.phase === "ended") {
          fail("This session has ended.");
          return;
        }

        if (state.phase === "sidebar" && state.sidebarActive !== slot) {
          fail("The other parent is in a private conversation");
          return;
        }

        const moderation = await moderateParentMessage({
          repo,
          games,
          state,
          sender: slot,
          content: payload.content.trim(),
          ipAddress: getSocketIp(socket),
          userAgent: socket.handshake.headers["user-agent"] ?? null,
          speaker: { occupant: data.occupant ?? "socket", campusSub: data.campusSub ?? null },
        });
        if (moderation.blocked) {
          fail("This session has ended.");
          broadcastState(gameId);
          return;
        }

        // ---- Debrief chat ----
        // "Later that night. The kids are asleep. It's just you two." The one
        // screen in the game where two humans talk to each other with nothing
        // generating between them: append, persist, broadcast — no kid LLM
        // turn, no scene-end detection, no message cap, no endChat. The
        // reducer stamps chatType "debrief" and visibleTo [parent1, parent2],
        // which keeps it out of every LLM context (they all filter through
        // currentEventMessages(), which admits only shared|private) and out of
        // the per-scene message count (repository.ts reconstructState).
        //
        // Moderation still runs above: this is player-typed free text in a
        // game about a child, so the Tier B bright line applies here too.
        if (state.phase === "debrief") {
          const next = transition(state, {
            type: "PARENT_MESSAGE",
            sender: slot,
            content: payload.content.trim(),
          });
          games.set(next.id, next);
          const appended = next.messages[next.messages.length - 1];
          if (appended) await repo.saveMessage(next.id, appended);
          await repo.saveGame(next);
          broadcastState(gameId);
          // Nothing streams here, but the client clears its in-flight send
          // state on MESSAGE_DONE, so the round trip still has to be closed.
          io.to(gameId).emit(E.MESSAGE_DONE, {});
          return;
        }

        const inSidebar = state.phase === "sidebar";
        const sceneEndFilter = new SceneEndStreamFilter();
        const emitChunk = (chunk: string) => {
          // Streaming-safe scrub: a per-chunk regex replace leaks the token
          // whenever the provider splits "[SCENE_END]" across chunks.
          const filtered = sceneEndFilter.push(chunk);
          if (!filtered) return;
          if (inSidebar) {
            // Slot room, not `socket` — a private sidebar belongs to the
            // PLAYER, so every socket that parent has open should see the
            // stream, and no socket belonging to the other parent should.
            io.to(slotRoom(gameId, slot)).emit(E.KID_CHUNK, { text: filtered });
          } else {
            io.to(gameId).emit(E.KID_CHUNK, { text: filtered });
          }
        };

        // Kid-role turns (family_chat/adult_chat/sidebar all route through
        // handleParentMessage) rotate through the per-game kid model pool, so
        // this call runs on a per-game engine wrapping a ChildSeedClient
        // instead of the shared singleton. Every other conversationEngine
        // method in this file (endFamilyChat, generateConsult, ...) keeps
        // using the singleton — those roles are never in KID_ROLES, so
        // ChildSeedClient would pass them through unchanged anyway.
        const childLlm = llm?.withChildSeed?.(gameId) ?? conversationEngine.llm;
        const gameEngine = new ConversationEngine(childLlm);
        const result = await gameEngine.handleParentMessage(
          state,
          slot,
          payload.content.trim(),
          emitChunk
        );

        // Release anything the scrubber held back at the stream tail (a
        // partial token that never completed — honest text, show it).
        const heldTail = sceneEndFilter.flush();
        if (heldTail) {
          if (inSidebar) {
            io.to(slotRoom(gameId, slot)).emit(E.KID_CHUNK, { text: heldTail });
          } else {
            io.to(gameId).emit(E.KID_CHUNK, { text: heldTail });
          }
        }

        // Mid-scene safety interception: a "block" verdict terminates
        // immediately rather than letting a bad-faith actor keep going until
        // the scene ends; a "concern" verdict records and continues.
        if (result.sceneSafety?.tier === "block") {
          const lastParent = [...result.state.messages].reverse().find((m) => m.sender !== "kid");
          await applyModerationBlock({
            repo,
            games,
            state: result.state,
            sender: lastParent?.sender ?? slot,
            content: buildSceneTranscript(result.state),
            reason: result.sceneSafety.reason,
            ipAddress: getSocketIp(socket),
            userAgent: socket.handshake.headers["user-agent"] ?? null,
            banIp: false, // Scene-level block is an LLM judgment — end session + persist a flag for human review; do NOT auto-ban (only the reliable per-message OpenAI check auto-bans).
          });
          fail("This session has ended.");
          broadcastState(gameId);
          return;
        }

        if (result.sceneSafety?.tier === "concern") {
          const lastParent = [...result.state.messages].reverse().find((m) => m.sender !== "kid");
          await recordConcern({
            repo,
            state: result.state,
            sender: lastParent?.sender ?? slot,
            reason: result.sceneSafety.reason,
            ipAddress: getSocketIp(socket),
          });
          // NOTE: session continues — fall through to the normal message flow below.
        }

        // Detect and strip the [SCENE_END] sentinel before saving/broadcasting.
        // `detectSceneEnd` also carries the no-token heuristic: the rotating
        // free-tier kid models demonstrably ignore the sentinel instruction
        // (9/9 replies, 2026-09-21 prod playtest), so the token alone is not
        // a liveness path for Phase 1.
        const sceneEnd = detectSceneEnd(result.kidResponse, result.state.parentMessageCount);
        if (containsSceneEnd(result.kidResponse)) {
          result.kidResponse = stripSceneEnd(result.kidResponse);
          const msgs = result.state.messages;
          const lastMsg = msgs[msgs.length - 1];
          if (lastMsg) {
            // Rebuild immutably rather than mutating the message object in
            // place — every other state change goes through transition()/a
            // spread update, and this object is already sitting in
            // result.state.messages, about to be persisted.
            result.state = {
              ...result.state,
              messages: [
                ...msgs.slice(0, -1),
                { ...lastMsg, content: stripSceneEnd(lastMsg.content) },
              ],
            };
          }
        }

        games.set(result.state.id, result.state);
        const tail = result.state.messages.slice(-2);
        for (const m of tail) await repo.saveMessage(result.state.id, m);
        await repo.saveGame(result.state);

        broadcastState(gameId);
        io.to(gameId).emit(E.MESSAGE_DONE, {});

        // Auto-end the scene if the kid ended it naturally or the cap is reached.
        // Gated to `family_chat` — the only phase `endChat` will act on.
        //
        // Sidebar: emitting SCENE_ENDED mid-sidebar locks both clients, since
        // the endChat phase guard returns early leaving no recovery path.
        //
        // adult_chat: same trap, worse. `endChat` no-ops on its own
        // `phase !== "family_chat"` guard, but SCENE_ENDED sets the client's
        // `sceneEnding`, and that is what hides the "finish → report card"
        // button (MultiplayerGame.tsx). Firing it here would remove the phase's
        // only exit at exactly the moment the player needs it. The adult
        // conversation ends on the player's own button, or by running out of
        // messages — MessageInput disables itself at 0 remaining and the button
        // stays live.
        if (
          shouldAutoEndScene(
            result.state.phase,
            sceneEnd,
            result.state.parentMessageCount,
            PARENT_MESSAGE_CAP
          )
        ) {
          logger.info("scene_auto_end", {
            gameId,
            reason: sceneEnd ?? "cap",
            eventNumber: result.state.currentEventNumber,
            parentMessageCount: result.state.parentMessageCount,
            transport: "socket",
          });
          io.to(gameId).emit(E.SCENE_ENDED, {});
          await endChat(gameId, getSocketIp(socket));
        }
      }).catch((err) => failWithError(err, "PARENT_MESSAGE"));
    });

    // ---- THERAPY_MESSAGE ----
    // Dark Play Plan 3, Rung 2. Distinct from PARENT_MESSAGE (guarded to
    // family_chat) so the two flows stay unambiguous. Guarded to `therapy`
    // and to THERAPY_TURN_CAP parent turns; streams the therapist's reply via
    // DOC_CHUNK the same way endChat streams the psychologist's document.
    socket.on(E.THERAPY_MESSAGE, (payload: TherapyMessagePayload) => {
      const gameId = data.gameId;
      const slot = data.slot;
      if (!gameId || !slot) return fail("Not in a game");
      if (slot === "kid") return fail("Invalid sender");
      if (!payload?.content?.trim()) return;

      lock(gameId, async () => {
        const state = currentState();
        if (!state) { fail("Not in a game"); return; }

        // Idempotency / stale-client guard, mirroring endChat's phase check —
        // a double-click or a reconnect after the session already concluded
        // must not re-run the LLM or re-append a turn.
        if (state.phase !== "therapy") {
          broadcastState(gameId);
          return;
        }

        const parentTurns = state.therapyMessages.filter((m) => m.speaker === "parent").length;
        if (parentTurns >= THERAPY_TURN_CAP) {
          fail("This therapy session must be concluded.");
          return;
        }

        const trimmedContent = payload.content.trim();
        if (trimmedContent.length > MAX_MESSAGE_LENGTH) {
          fail(`content must be ${MAX_MESSAGE_LENGTH} characters or fewer`);
          return;
        }

        // Same reliable per-message OpenAI check PARENT_MESSAGE runs (see
        // above) — the Rung-2 therapy session is still the player typing
        // free text, so the Tier B bright line (sexual/minors) must apply
        // here too, before the content reaches the therapist-LLM.
        const moderation = await moderateParentMessage({
          repo,
          games,
          state,
          sender: slot,
          content: trimmedContent,
          ipAddress: getSocketIp(socket),
          userAgent: socket.handshake.headers["user-agent"] ?? null,
          speaker: { occupant: data.occupant ?? "socket", campusSub: data.campusSub ?? null },
        });
        if (moderation.blocked) {
          fail("This session has ended.");
          broadcastState(gameId);
          return;
        }

        const emitChunk = (chunk: string) => {
          io.to(gameId).emit(E.DOC_CHUNK, { text: chunk });
        };
        const result = await conversationEngine.therapistReply(state, trimmedContent, emitChunk);
        games.set(result.state.id, result.state);
        await repo.saveGame(result.state);
        // Close the DOC_CHUNK stream so clients clear streamingDocText; the
        // therapist reply is now in state.therapyMessages (rebroadcast below).
        io.to(gameId).emit(E.DOC_DONE, { documentType: "therapy" });
        broadcastState(gameId);
      }).catch((err) => failWithError(err, "THERAPY_MESSAGE"));
    });

    // ---- TYPING ----
    // Co-presence only. Deliberately does nothing else: no lock, no state
    // machine, no persistence, no rate limit beyond what the client's own
    // debounce provides. `socket.to(room)` excludes the sender, so a player
    // never sees their own typing indicator echoed back. Silently ignored when
    // the socket is not in a game — a stray ping is not worth an ERROR frame.
    socket.on(E.TYPING, (payload: TypingPayload) => {
      const gameId = data.gameId;
      const slot = data.slot;
      if (!gameId || !slot) return;
      socket.to(gameId).emit(E.TYPING, { slot, typing: !!payload?.typing });
    });

    socket.on(E.START_SIDEBAR, () => {
      const gameId = data.gameId;
      const slot = data.slot;
      const state = currentState();
      if (!gameId || !slot || slot === "kid" || !state) return fail("Not in a game");
      try {
        const next = conversationEngine.startSidebar(state, slot);
        games.set(next.id, next);
        broadcastState(gameId);
      } catch (err) {
        failWithError(err, "START_SIDEBAR");
      }
    });

    socket.on(E.END_SIDEBAR, () => {
      const gameId = data.gameId;
      const state = currentState();
      if (!gameId || !state) return fail("Not in a game");
      try {
        const next = conversationEngine.endSidebar(state);
        games.set(next.id, next);
        broadcastState(gameId);
      } catch (err) {
        failWithError(err, "END_SIDEBAR");
      }
    });

    socket.on(E.END_CHAT, () => {
      const gameId = data.gameId;
      if (!gameId) return fail("Not in a game");

      lock(gameId, async () => {
        await endChat(gameId, getSocketIp(socket));
      }).catch((err) => failWithError(err, "END_CHAT"));
    });

    socket.on(E.START_EPILOGUE, () => {
      const gameId = data.gameId;
      if (!gameId) return fail("Not in a game");

      // Same treatment as REPORT_CARD, and for the same reason: an expensive
      // model call reachable from a screen both players are looking at, with
      // nothing serializing it. Two presses each generated an epilogue, and
      // the later one landed on top — now that the text lives in GameState
      // (see GameState.epilogue) that overwrite is not just a wasted call, it
      // silently replaces the epilogue a player may already be reading and the
      // one the report card will be built from.
      //
      // No re-entrancy: multiplayer's own route to the epilogue is the READY
      // branch, which calls endgameEngine.generateEpilogue / generateRemoval-
      // Epilogue directly inside the lock it already holds — it does not
      // dispatch this event, and nothing on the server emits START_EPILOGUE.
      // This handler is only ever entered from a client emit, so it takes the
      // lock exactly once.
      lock(gameId, async () => {
        // Read state INSIDE the lock: both guards below have to see what a
        // concurrent press committed, and the phase they read only changes
        // when the (long) model call returns.
        const state = currentState();
        if (!state) { fail("Not in a game"); return; }

        // Already generated. Re-send what exists instead of generating a
        // second one — this is the duplicate-press path, and it also answers
        // a client that reloaded and wants the epilogue back.
        if (state.phase === "epilogue") {
          broadcastState(gameId);
          io.to(gameId).emit(E.EPILOGUE, { epilogue: state.epilogue });
          return;
        }

        // Legality is read from the state machine rather than restated here,
        // so this guard cannot drift from canTransition's list (today:
        // event_intro, debrief, cps_review). Deliberately NOT narrowed to
        // `debrief`: cps_review must stay permitted or the Dark Play removal
        // ending loses its exit. Checking up front means an out-of-phase
        // press (a stale client on report_card/ended, a double-fire that
        // arrives after the game moved on) costs nothing, instead of burning
        // a full epilogue generation and then throwing "Invalid transition"
        // over it.
        if (!canTransition(state, { type: "START_EPILOGUE", epilogue: "" })) {
          broadcastState(gameId);
          return;
        }

        const emitChunk = (chunk: string) => {
          io.to(gameId).emit(E.DOC_CHUNK, { text: chunk });
        };
        const result = await endgameEngine.generateEpilogue(state, emitChunk);
        games.set(result.state.id, result.state);
        await repo.saveGame(result.state);
        broadcastState(gameId);
        io.to(gameId).emit(E.EPILOGUE, { epilogue: result.epilogue });
      }).catch((err) => failWithError(err, "START_EPILOGUE"));
    });

    socket.on(E.ADULT_CHAT, async (payload: AdultChatPayload) => {
      const gameId = data.gameId;
      const state = currentState();
      if (!gameId || !state) return fail("Not in a game");
      if (!payload?.scenario) return fail("scenario is required");
      try {
        const next = await endgameEngine.startAdultConversation(state, payload.scenario);
        games.set(next.id, next);
        // The scenario lives on the event, and `events` is a separate table —
        // saveGame alone persists only `current_event_number`. Without this the
        // adult conversation rehydrates with `currentEvent: null` after any
        // reload or device handoff: the kid context loses the scenario it is
        // answering, and solo's transcript filter (which keys on
        // `currentEvent?.eventNumber`) hides every message. Matches what the
        // childhood scenes already do at :403.
        if (next.currentEvent) await repo.saveEvent(next.id, next.currentEvent);
        await repo.saveGame(next);
        broadcastState(gameId);
      } catch (err) {
        failWithError(err, "ADULT_CHAT");
      }
    });

    // ---- Stranger mode: the handle exchange and reports ----
    socket.on(E.HANDLE_EXCHANGE, async (payload: { answer?: unknown; ack?: unknown } | undefined) => {
      const gameId = data.gameId;
      const slot = data.slot;
      const refuse = (error: string) => socket.emit(E.HANDLE_STATE, { mine: null, closed: true, error });
      try {
        if (!gameId || (slot !== "parent1" && slot !== "parent2") || !stranger?.matching) return refuse("Not available in this game.");
        const seats = await stranger.matching.runFor(gameId);
        if (!seats) return refuse("Not available in this game.");
        // A meetup whose card said "there's no contact swap at this meetup".
        if (seats.eventId && hostsOn() && !hostsOn()!.handleExchangeOn(seats.eventId)) return refuse("Not available in this game.");
        const state = games.get(gameId);
        if (state?.phase !== "report_card") return refuse("This comes after the report card.");
        if ((sessions.get(gameId)?.players.length ?? 0) < 2) return refuse("Not available in this game.");
        const out = await stranger.answerHandle(gameId, slot, payload?.answer, payload?.ack);
        socket.emit(E.HANDLE_STATE, out.self);
        if (out.self.matrixId) io.to(slotRoom(gameId, slot)).except(socket.id).emit(E.HANDLE_STATE, out.self);
        const other = slot === "parent1" ? "parent2" : "parent1";
        if (out.other) io.to(slotRoom(gameId, other)).emit(E.HANDLE_STATE, out.other);
      } catch (err) {
        logger.error("handle_exchange_failed", { gameId, error: err instanceof Error ? err.message : String(err) });
        refuse("Something went wrong. Nothing was shared.");
      }
    });

    socket.on(E.SHARE_DECISION, async (payload: { answer?: unknown } | undefined) => {
      const gameId = data.gameId;
      const slot = data.slot;
      const refuse = (error: string) => socket.emit(E.SHARE_STATE, { error });
      try {
        if (!gameId || (slot !== "parent1" && slot !== "parent2") || !hostsOn() || !share) return refuse("Not available in this game.");
        const state = games.get(gameId);
        if (state?.phase !== "report_card") return refuse("This comes after the report card.");
        const answer = payload?.answer;
        if (answer === "preview") {
          if (!(await share.context(gameId))) return refuse("Not available in this game.");
          return void socket.emit(E.SHARE_STATE, { preview: await share.snapshot(gameId) });
        }
        const view = answer === "status" ? await share.status(gameId, slot) : await share.answer(gameId, slot, answer);
        if (!view) return refuse("Not available in this game.");
        // Only this seat's own view, to this seat's own sockets. Never anything to the co-parent.
        socket.emit(E.SHARE_STATE, { view });
        io.to(slotRoom(gameId, slot)).except(socket.id).emit(E.SHARE_STATE, { view });
      } catch (err) {
        logger.error("share_decision_failed", { gameId, error: err instanceof Error ? err.message : String(err) });
        refuse("Something went wrong. Nothing was recorded.");
      }
    });

    socket.on(E.STUDIO_LEARNING, async (payload: { answer?: unknown } | undefined) => {
      const gameId = data.gameId;
      const slot = data.slot;
      const refuse = (error: string) => socket.emit(E.STUDIO_LEARNING_STATE, { error });
      try {
        if (!gameId || (slot !== "parent1" && slot !== "parent2") || !hostsOn() || !learning) return refuse("Not available in this game.");
        if (games.get(gameId)?.phase !== "report_card") return refuse("This comes after the report card.");
        const view = await learning.answer(gameId, slot, payload?.answer);
        if (!view) return refuse("Not available in this game.");
        // This seat's own sockets only. The co-parent is never told.
        socket.emit(E.STUDIO_LEARNING_STATE, { view });
        io.to(slotRoom(gameId, slot)).except(socket.id).emit(E.STUDIO_LEARNING_STATE, { view });
      } catch (err) {
        logger.error("studio_learning_failed", { gameId, error: err instanceof Error ? err.message : String(err) });
        refuse("Something went wrong. Nothing was recorded.");
      }
    });

    socket.on(E.STRANGER_REPORT, async (payload: { reason?: unknown } | undefined) => {
      const gameId = data.gameId;
      const slot = data.slot;
      try {
        if (!gameId || (slot !== "parent1" && slot !== "parent2") || !stranger?.matching) return fail("Reports are for stranger games.");
        // Free text, read by a person: control characters and angle brackets go.
        const reason = typeof payload?.reason === "string" ? payload.reason.replace(/[\u0000-\u001f\u007f<>]/g, " ").trim().slice(0, 1000) : "";
        const reporter = strangerSeat && strangerSeat.gameId === gameId ? strangerSeat.mxid : null;
        if (!(await stranger.report(gameId, slot, reason || "(no reason given)", reporter)).ok) return fail("Reports are for stranger games.");
        socket.emit(E.STRANGER_REPORTED, { ok: true });
      } catch (err) {
        failWithError(err, "stranger_report");
      }
    });

    socket.on(E.REPORT_CARD, (payload: { epilogue?: string }) => {
      const gameId = data.gameId;
      if (!gameId) return fail("Not in a game");

      // Serialized on the game lock like every other expensive handler
      // (READY, PARENT_MESSAGE, THERAPY_MESSAGE, END_CHAT).
      //
      // The phase guard below is necessary but NOT sufficient on its own: it
      // reads a phase that only changes after the model call returns, so two
      // presses landing inside that window both passed it. This is the one
      // screen where that is the expected case rather than a rare race —
      // `epilogue` and `adult_chat` both render the button to BOTH players,
      // who are looking at it at the same moment. Two calls meant two report
      // cards, two saveEndgame writes, and an "Invalid transition:
      // SHOW_REPORT_CARD from phase report_card" thrown over the finished one.
      //
      // Nothing inside takes the lock again — endgameEngine and repo are
      // lock-free, and the album generation below is fire-and-forget — so
      // there is no re-entrancy here (cf. `endChat`, which is deliberately
      // lock-free because its callers already hold it).
      lock(gameId, async () => {
        // Read state INSIDE the lock: the whole point is that the second
        // press must observe what the first one committed.
        const state = currentState();
        if (!state) { fail("Not in a game"); return; }

        // Idempotency guard, same shape as the end-chat one (RI's #1
        // production error). Re-emit what is already there instead.
        if (state.phase === "report_card") {
          broadcastState(gameId);
          return;
        }

        // The server's own copy wins. The client sends its `epilogue` up, but
        // that value comes from the one-shot E.EPILOGUE event, so any client
        // that joined, reloaded, or took the game over on another device
        // afterwards holds "" — and the report card would be generated from
        // nothing. The payload survives only as the fallback for a game
        // rehydrated from the database, where state.epilogue is "" because
        // there is nowhere to persist it (see GameState.epilogue).
        const epilogue = state.epilogue || payload?.epilogue || "";

        const emitChunk = (chunk: string) => {
          io.to(gameId).emit(E.DOC_CHUNK, { text: chunk });
        };
        const result = await endgameEngine.generateReportCard(state, epilogue, emitChunk);
        games.set(result.state.id, result.state);
        await repo.saveEndgame(result.state.id, epilogue, result.reportCard);
        await repo.saveGame(result.state);
        // Host tools: a stranger game at a meetup is "finished" here, and its share window starts.
        if (stranger?.matching?.isRun(gameId)) {
          await stranger.store.markRunFinished(gameId, Date.now()).catch((err) => {
            logger.error("stranger_run_finish_failed", { gameId, error: err instanceof Error ? err.message : String(err) });
          });
        }
        broadcastState(gameId);
        io.to(gameId).emit(E.REPORT_CARD_READY, { reportCard: result.reportCard });

        // Fire-and-forget: build each signed-in player's Family Album, grouping
        // this game under their co-parent. Guarded so a duplicate REPORT_CARD
        // (either client can emit it) kicks it off only once. Never blocks or
        // throws into the handler; per-player failures are isolated inside.
        const session = sessions.get(gameId);
        if (session && !albumGenerated.has(gameId)) {
          albumGenerated.add(gameId);
          const players = session.players.map((p) => ({ userId: p.userId, displayName: p.displayName }));
          void generateMultiplayerAlbums({
            engine: endgameEngine,
            repo,
            state: result.state,
            epilogue,
            reportCard: result.reportCard,
            players,
          }).catch((e) => {
            logger.error("mp_album_generation_failed", { gameId, error: (e as Error).message });
          });
        }
      }).catch((err) => failWithError(err, "REPORT_CARD"));
    });

    // ---- SUBMIT_PERSONALITY ----
    socket.on(E.SUBMIT_PERSONALITY, (payload: PersonalityPayload) => {
      const gameId = data.gameId;
      const slot = data.slot;
      if (!gameId || !slot || slot === "kid") return fail("Not in a game");

      const { ocean, confessional1, confessional2 } = payload ?? {};

      // Validate ocean
      if (
        !Array.isArray(ocean) ||
        ocean.length !== 5 ||
        !ocean.every((v: unknown) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 4)
      ) {
        return fail("ocean must be an array of 5 integers each between 1 and 4");
      }

      const MAX_CONFESSIONAL_LENGTH = 500;
      if (
        (confessional1 !== undefined && (typeof confessional1 !== "string" || confessional1.length > MAX_CONFESSIONAL_LENGTH)) ||
        (confessional2 !== undefined && (typeof confessional2 !== "string" || confessional2.length > MAX_CONFESSIONAL_LENGTH))
      ) {
        return fail("confessionals must be strings of at most 500 characters");
      }

      const personality: ParentPersonality = {
        ocean: ocean as [number, number, number, number, number],
        confessional1: confessional1 ?? "",
        confessional2: confessional2 ?? "",
      };

      /**
       * Which of the opening's two model calls we are inside, for the catch
       * below. Deliberately a closure variable rather than something inferred
       * from state afterwards: the obvious inference — "a personality seed
       * exists, so the seed call succeeded and this must be the scene" — is
       * wrong on the second attempt, where the seed from the first attempt is
       * already persisted while it is the seed *regeneration* that just failed.
       */
      let stage: "seed" | "scene" = "seed";

      lock(gameId, async () => {
        const state = currentState();
        if (!state) { fail("Not in a game"); return; }

        const updatedState: GameState = {
          ...state,
          parentPersonalities: {
            ...state.parentPersonalities,
            [slot]: personality,
          },
        };
        games.set(gameId, updatedState);

        // Broadcast that this slot has submitted
        io.to(gameId).emit(E.PERSONALITY_SUBMITTED, { slot });
        // …and again on STATE, where it survives a reconnect. The waiting step
        // of the guardian screen reads it to say which of the two waits it is
        // actually in — "still waiting on your co-parent" is not the same thing
        // as "the seed is generating", and only one of them is ever true.
        broadcastState(gameId);

        await runOpening(gameId, updatedState, (next) => { stage = next; });
      }).catch((err) => reportOpeningFailure(gameId, stage, err, "SUBMIT_PERSONALITY"));
    });

    // ---- RETRY_OPENING ----
    // The opening again, for a seat whose answers are already in. Sent by a
    // client after the host's payment lands, or as the "try again" of a
    // guardian screen that opened on its waiting step (and so holds no quiz
    // answers to re-submit). Does nothing once scene 1 exists.
    socket.on(E.RETRY_OPENING, () => {
      const gameId = data.gameId;
      const slot = data.slot;
      if (!gameId || !slot || slot === "kid") return fail("Not in a game");
      let stage: "seed" | "scene" = "seed";
      lock(gameId, async () => {
        const state = currentState();
        if (!state) { fail("Not in a game"); return; }
        if (!(state.phase === "event_intro" && state.currentEventNumber === 0)) return;
        if (firstSceneStarted.has(gameId)) return;
        if (state.personalitySeed) {
          // The seed survived a failed scene 1: build the scene, keep the child.
          // Still nothing for an unpaid two-human child.
          if (!(await paidOrFree(gameId))) return;
          stage = "scene";
          await startFirstScene(gameId, state);
          return;
        }
        await runOpening(gameId, state, (next) => { stage = next; });
      }).catch((err) => reportOpeningFailure(gameId, stage, err, "RETRY_OPENING"));
    });

    // ---- DISCONNECT: mark disconnected, don't remove ----
    socket.on("disconnect", () => {
      const gameId = data.gameId;
      if (!gameId) return;
      const session = sessions.get(gameId);
      if (!session) return;
      if (getPlayer(session, socket.id)) {
        const updated = disconnectPlayer(session, socket.id);
        sessions.set(gameId, updated);
        if (updated.players.some((p) => p.connected)) {
          broadcastLobby(gameId);
        }
      }
    });
  });
}
