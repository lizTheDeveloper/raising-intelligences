import * as crypto from "node:crypto";
import type {
  ChildGender,
  GameEvent,
  GamePhase,
  GameState,
  Message,
  ParentPersonality,
  Sender,
  TherapyMessage,
} from "../types.js";
import { pool } from "./pool.js";
import type pg from "pg";
import type { StoredAnswer } from "../research/questions.js";
import type { MomentLabel } from "../research/moment-label.js";
import { ESCALATION_DARK_CONCERN } from "../safety/escalation.js";
import { InMemoryChildSafetyStore, PgChildSafetyStore, type ChildSafetyStore } from "../safety/child-safety/store.js";
import { InMemoryPartnerPaymentStore, PgPartnerPaymentStore, type PartnerPaymentStore } from "../payments/store.js";
import { InMemoryStrangerStore, PgStrangerStore, type StrangerStore } from "../stranger/store.js";
import { InMemoryKidStore, PgKidStore, type KidStore } from "../kids/store.js";
import { InMemoryHostStore, PgHostStore, type HostStore } from "../hosts/store.js";
import {
  isWithheld,
  preserveModerationFlag,
  withheldPointer,
  WITHHELD_POINTER_SQL,
  type StoredModerationFlag,
} from "../safety/child-safety/maintenance.js";

export interface FollowupContact {
  email: string | null;
  consentFollowup: boolean;
  consentAiAnalysis: boolean;
  consentedAt: number | null;
  withdrawnAt: number | null;
}

export interface IdentitySnapshot {
  eventNumber: number;
  document: string;
}

export interface PlayerRecord {
  slot: string;
  displayName: string;
  token: string;
  /** Matrix user id, when the player was signed in; null/undefined otherwise. */
  userId?: string;
  /** Verified campus Matrix id for this seat (web cabinet), when the seat had one. */
  campusSub?: string;
}

export interface AlbumPartner {
  id: string;
  userId: string;
  partnerName: string;
  partnerType: "real" | "generated";
  relationshipSummary: string;
}

export interface AlbumMoment {
  id: string;
  gameId: string;
  age: number;
  title: string;
  description: string;
  momentType: string;
  imagePath: string | null;
  sortOrder: number;
}

/**
 * Write-through persistence for games. The in-memory `GameState` remains
 * authoritative during play; the repository mirrors each mutation to durable
 * storage so a session can be reconstructed from the latest checkpoint.
 */
export interface GameRepository {
  /**
   * The child-safety evidence vault's storage (schema child_safety). Separate
   * from every game table and never touched by deleteGameData — see
   * safety/child-safety/ and docs/child-safety.md.
   */
  readonly childSafety: ChildSafetyStore;
  /**
   * The $20 per-child partner payment (migration 028). Like the vault, not
   * game data: deleteGameData never touches it (a payment is a financial
   * record that outlives the game).
   */
  readonly partnerPayments: PartnerPaymentStore;
  readonly stranger: StrangerStore;
  /** Meetup host tools (migration 034). */
  readonly hosts: HostStore;
  /** Kid accounts: a parent's email for a player under 18 (migration 039). */
  readonly kids: KidStore;
  /** Upsert the top-level game checkpoint (phase, counters, identity doc). */
  saveGame(state: GameState): Promise<void>;
  saveMessage(gameId: string, message: Message): Promise<void>;
  saveEvent(gameId: string, event: GameEvent): Promise<void>;
  saveSnapshot(gameId: string, snapshot: IdentitySnapshot): Promise<void>;
  saveEndgame(
    gameId: string,
    epilogue: string,
    reportCard: string
  ): Promise<void>;
  /** The stored epilogue and report card, or null. */
  loadEndgame(gameId: string): Promise<{ epilogue: string; reportCard: string } | null>;
  /** Reconstruct an in-memory GameState from the latest checkpoint, or null. */
  loadGame(gameId: string): Promise<GameState | null>;
  /**
   * `campusSub` is a verified campus id (never client-claimed). It belongs to
   * the seat's OCCUPANT: an upsert with the same token keeps an existing one
   * (COALESCE, like userId), but a new token — the slot re-assigned to
   * someone else — replaces it with the newcomer's own (or none).
   */
  savePlayer(gameId: string, slot: string, displayName: string, token: string, userId?: string, campusSub?: string): Promise<void>;
  loadPlayers(gameId: string): Promise<PlayerRecord[]>;

  // Campus web cabinets (security/campus-identity.ts)
  /** Stores an identity token's SHA-256 → campus id; also drops expired rows. */
  saveCampusIdentity(tokenHash: string, rec: { sub: string; name: string; expiresAt: number }, nowMs: number): Promise<void>;
  /** The campus id behind an unexpired identity token hash, or null. */
  loadCampusIdentity(tokenHash: string, nowMs: number): Promise<{ sub: string; name: string } | null>;
  /**
   * Spends a campus pass jti (table campus_pass_jti; expired rows pruned).
   * Atomic: true only for the call that inserted it, so a replay — from any
   * process, before or after a restart — is refused until the pass expires.
   */
  consumeCampusPassJti(jti: string, expMs: number, nowMs: number): Promise<boolean>;
  /** The verified campus id of a solo game's creator (`games.campus_sub`). */
  recordGameCampusSub(gameId: string, sub: string): Promise<void>;
  /** `games.campus_sub`, or null. */
  getGameCampusSub(gameId: string): Promise<string | null>;
  /**
   * The verified campus id that speaks for `slot` in this game, or null. A
   * seated (multiplayer) game answers from that seat's row only; a seatless
   * (solo) game from its creator's, who types for both parents.
   */
  campusSubForSeat(gameId: string, slot: string): Promise<string | null>;
  /** Associate a signed-in user with a game (the album's kid row). Idempotent —
   * an existing row is left untouched, except that `proven` only ever turns on.
   * `proven`: the row was written by someone holding the game's own credential
   * (its secret or a seat token), or by the server for a seat. Only a proven
   * row lets its user read the game (privacy review F1); an unproven one only lists. */
  saveUserGame(userId: string, gameId: string, childName: string, proven?: boolean): Promise<void>;
  /** A user's kid rows, newest first (GET /user/:userId/kids). */
  listUserKids(userId: string): Promise<Array<{ gameId: string; childName: string; createdAt: number }>>;
  /** Was this user's row for this game written with proof of access? */
  isProvenUserGame(userId: string, gameId: string): Promise<boolean>;
  /** Takes one game off one user's kid list (host tools unlink, spec §6). The game itself stays. */
  deleteUserGame(userId: string, gameId: string): Promise<void>;

  // Album methods
  saveAlbumPartner(partner: { userId: string; partnerName: string; partnerType: string; relationshipSummary: string }): Promise<string>;
  saveAlbumMoments(gameId: string, moments: Array<{ age: number; title: string; description: string; momentType: string; imagePath: string | null; sortOrder: number }>): Promise<void>;
  linkGameToPartner(userId: string, gameId: string, partnerId: string): Promise<void>;
  loadAlbum(userId: string): Promise<{ partners: Array<AlbumPartner & { kids: Array<{ gameId: string; childName: string; createdAt: number }> }>; unlinkedKids: Array<{ gameId: string; childName: string; createdAt: number }> }>;
  loadScrapbook(userId: string, gameId: string): Promise<{ childName: string; partnerName: string | null; partnerType: string | null; relationshipSummary: string | null; moments: AlbumMoment[]; epilogue: string; reportCard: string } | null>;

  // Safety / moderation
  /** Persists a flagged parent message in full, for review — see safety/moderation.ts. */
  saveModerationFlag(record: {
    gameId: string;
    sender: Sender;
    content: string;
    reason: string;
    ipAddress: string | null;
  }): Promise<void>;
  banIp(ipAddress: string, reason: string): Promise<void>;
  isIpBanned(ipAddress: string): Promise<boolean>;
  /** Removes an IP from the ban list (admin unban). */
  unbanIp(ipAddress: string): Promise<void>;
  /**
   * Number of DISTINCT games this IP has ever been flagged in. Used to
   * escalate repeat offenders: a scene-level flag only ends the session on a
   * first offense, but a second flag in a *different* game permanently bans
   * the IP (see applyModerationBlock's "repeat-offender" policy).
   */
  countDistinctFlaggedGamesForIp(ipAddress: string): Promise<number>;

  /** Tier A "concern" events — dark-but-in-fiction parenting; never bans. See safety/moderation.ts. */
  saveConcernEvent(event: { gameId: string; sender: Sender; reason: string; ipAddress: string | null }): Promise<void>;
  loadConcernEvents(gameId: string): Promise<Array<{ sender: string; reason: string; createdAt: number }>>;

  // Dark Play Plan 4 — escalation detection (flag-for-review only, never bans).
  /**
   * Records the creating IP on a game — the denominator prerequisite for the
   * escalation ratio (see safety/escalation.ts). Not surfaced on GameState;
   * written directly to the `games.ip_address` column.
   */
  recordGameIp(gameId: string, ipAddress: string | null): Promise<void>;
  /**
   * Records the self-reported age classification. `birthYear` is null for
   * under-18 players (their year is never stored). Games with no record read
   * back as null from `getIsAdult` (unknown).
   */
  recordAge(gameId: string, age: { birthYear: number | null; isAdult: boolean }): Promise<void>;
  getIsAdult(gameId: string): Promise<boolean | null>;
  /** Stores the SHA-256 hash of the per-game secret (never the secret). */
  recordAccessSecretHash(gameId: string, hash: string): Promise<void>;
  /** Null for unknown games and legacy games created before secrets existed. */
  getAccessSecretHash(gameId: string): Promise<string | null>;
  /**
   * A legacy (pre-secret) game's one claim: stores a READ-ONLY credential hash
   * only while the game has neither an owner secret nor an earlier claim.
   * True if this call stored it.
   */
  claimLegacyReadHash(gameId: string, hash: string): Promise<boolean>;
  getLegacyReadHash(gameId: string): Promise<string | null>;
  /**
   * Removes the game and every row keyed to it (messages, events, snapshots,
   * players, endgames, moderation/concern/escalation records, album moments,
   * user links, ...). Idempotent. Any new table with a `game_id` column must
   * be covered here; the Postgres test in research-privacy.test.ts enforces it.
   */
  deleteGameData(gameId: string): Promise<void>;
  /**
   * Every game a user id is attached to, for staff erasure on request:
   * user_games links, seats (players.user_id or players.campus_sub) and solo
   * games created under a verified campus id (games.campus_sub).
   */
  listGameIdsForUser(userId: string): Promise<string[]>;
  /**
   * Removes the rows keyed to a user id rather than to a game: the user's
   * user_games links and album partners. Games themselves are deleted one by
   * one through deleteGameData first, so child-safety evidence is vaulted.
   */
  deleteUserRecords(userId: string): Promise<void>;
  /** Upsert on (gameId, sceneIndex, questionId). A skip never overwrites an
   * answered row; an answer always overwrites. */
  saveAnswer(a: StoredAnswer): Promise<void>;
  listAnswers(gameId: string): Promise<StoredAnswer[]>;
  /**
   * Opt-in follow-up contact (adult research games only; the route enforces
   * that). The email lives in followup_contacts under a random pseudonym that
   * has no relationship to the game id, never beside answers. A second call
   * replaces the email and refreshes consented_at; a call after a withdrawal
   * re-opens consent. Rejects for a game that no longer exists.
   */
  saveFollowupContact(
    gameId: string,
    c: { email: string; consentFollowup: true; consentAiAnalysis: true },
  ): Promise<void>;
  /**
   * Withdraws follow-up consent: removes the email value, sets both consents to
   * false and records withdrawn_at. Idempotent; a no-op when nothing was stored.
   */
  withdrawFollowup(gameId: string): Promise<void>;
  /**
   * TEST-ORIENTED: reads the stored contact back. Nothing in the app calls
   * this; only tests and, later, the follow-up sender may. Never serialize it
   * into a response, a log line or a prompt.
   */
  getFollowupContact(gameId: string): Promise<FollowupContact | null>;
  /**
   * Research label for a scene; upsert on (gameId, sceneIndex, kind). Fails
   * (rejects) for a game that no longer exists, so a label finishing after
   * deleteGameData cannot bring rows back. Never read by gameplay code.
   */
  saveMomentLabel(gameId: string, sceneIndex: number, label: MomentLabel): Promise<void>;
  listMomentLabels(gameId: string): Promise<Array<MomentLabel & { sceneIndex: number }>>;
  /** Cheap existence check used before paying for a label. */
  hasMomentLabel(gameId: string, sceneIndex: number, kind: MomentLabel["kind"]): Promise<boolean>;
  /**
   * The IP's cross-game play profile: how many games total, how many were
   * dark, how many showed ordinary range. THE safety-critical query — see
   * safety/escalation.ts `isEscalation` for why `ordinaryGames` must never
   * be dropped from the resulting predicate.
   */
  getIpPlayProfile(ipAddress: string): Promise<{ totalGames: number; darkGames: number; ordinaryGames: number }>;
  /** Persists a reviewable escalation flag. Never a ban — see safety/escalation.ts. */
  saveEscalationFlag(record: {
    ipAddress: string;
    gameId: string;
    totalGames: number;
    darkGames: number;
    ordinaryGames: number;
  }): Promise<void>;
  /** Whether this IP already has an escalation flag on file — evaluateEscalation records once per IP. */
  hasEscalationFlagForIp(ipAddress: string): Promise<boolean>;
}

const DEFAULT_TOTAL_EVENTS = 10;

/**
 * Rebuild the derived, per-event in-memory fields (currentEvent,
 * parentMessageCount, sidebar flags) from the persisted phase and collections.
 * Persistence stores durable facts; ephemeral turn bookkeeping is recomputed.
 */
function reconstructState(input: {
  id: string;
  phase: GamePhase;
  childName: string;
  childGender?: ChildGender;
  relationshipType: string;
  personalitySeed?: string;
  parentPersonalities?: { parent1?: ParentPersonality; parent2?: ParentPersonality };
  currentEventNumber: number;
  totalEvents: number;
  identityDocument: string;
  memorySummary?: string;
  events: GameEvent[];
  messages: Message[];
  identitySnapshots: IdentitySnapshot[];
  sidebarUsed: { parent1: boolean; parent2: boolean };
  sidebarActive?: string | null;
  concernLevel?: number;
  highestRungFired?: number;
  cpsOutcome?: "stay" | "safety_plan" | "removal" | null;
  therapyMessages?: TherapyMessage[];
  interventionText?: string | null;
  /** From the game's endgames row, which exists once the report card does. */
  epilogue?: string;
  reportCard?: string;
}): GameState {
  /**
   * `event_intro` means "between scenes" — there is no current scene, ever.
   *
   * The games row cannot represent "no current event": it stores only
   * `current_event_number`, and both reducers that land on `event_intro`
   * (END_DEBRIEF, END_INTERVENTION) null `currentEvent` WITHOUT advancing that
   * number. So a game parked between scenes persists as
   * "phase=event_intro, current_event_number=N" while the events table still
   * holds scene N — and re-deriving the event by number resurrected the scene
   * the pair had just finished. Deterministic, not a race: every reload did it,
   * and a handoff IS a reload.
   *
   * Nulling it unconditionally at `event_intro` is lossless, because no live
   * transition ever persists a *pending* scene in this phase:
   *   - START_EVENT (the REST `/next-event` path, and applyPrefetchedEvent)
   *     lands directly in `family_chat`, so it never saves `event_intro`;
   *   - LOAD_EVENT does leave `event_intro` + an event, but the socket READY
   *     handler follows it with beginChat() inside the same lock and only then
   *     saves — so what reaches the database is `family_chat`.
   * The only producers of persisted "event_intro + a live event" are the
   * between-scenes artifact above and games stranded by the retired two-round
   * ready gate; both want a fresh scene at the next gate, which is exactly what
   * a null yields (LOAD_EVENT is guarded on `currentEvent === null`).
   *
   * The `normalizeRehydrated` / `sceneAlreadyPlayed` guard in
   * socket/handlers.ts stays as defence in depth — it now has nothing to
   * repair on this path, which is the point.
   */
  const currentEvent =
    input.phase === "event_intro"
      ? null
      : input.events.find((e) => e.eventNumber === input.currentEventNumber) ??
        null;

  const inChat =
    input.phase === "family_chat" ||
    input.phase === "sidebar" ||
    input.phase === "adult_chat";
  const parentMessageCount = inChat
    ? input.messages.filter(
        (m) =>
          m.sender !== "kid" &&
          m.chatType !== "debrief" &&
          m.eventNumber === input.currentEventNumber
      ).length
    : 0;

  return {
    id: input.id,
    phase: input.phase,
    childName: input.childName,
    childGender: input.childGender ?? "nonbinary",
    relationshipType: input.relationshipType,
    personalitySeed: input.personalitySeed ?? "",
    parentPersonalities: input.parentPersonalities ?? {},
    currentEvent,
    currentEventNumber: input.currentEventNumber,
    totalEvents: input.totalEvents,
    identityDocument: input.identityDocument,
    identitySnapshots: input.identitySnapshots,
    memorySummary: input.memorySummary ?? "",
    events: input.events,
    messages: input.messages,
    parentMessageCount,
    sidebarUsed: input.sidebarUsed,
    sidebarActive: (input.sidebarActive as GameState["sidebarActive"]) ?? null,
    concerningStreak: 0,
    concernLevel: input.concernLevel ?? 0,
    highestRungFired: input.highestRungFired ?? 0,
    // Persisted (migration 019), exactly like therapyMessages and cpsOutcome
    // beside it. This used to be a hardcoded null, which meant the consult and
    // cps_review screens survived only as long as the process that generated
    // them: any rehydration — restart, eviction, a second server — blanked both
    // to their "..." fallback while therapy (whose text lives in
    // therapyMessages) came back intact. Null remains the correct value outside
    // those two phases; END_INTERVENTION and the rung-2 branch both clear it, so
    // nothing stale can carry forward.
    interventionText: input.interventionText ?? null,
    therapyMessages: input.therapyMessages ?? [],
    cpsOutcome: input.cpsOutcome ?? null,
    // Both live in the endgames row, which is only written at report-card
    // time. A finished game gets both back from it (so a reopened report card
    // isn't blank); a game rehydrated in the `epilogue` phase still comes back
    // without its text, and the socket REPORT_CARD handler falls back to the
    // client's copy for exactly that case. See GameState.epilogue.
    epilogue: input.epilogue ?? "",
    reportCard: input.reportCard ?? "",
    pendingGuidance: null,
    lastActivityAt: Date.now(),
  };
}

export class PgGameRepository implements GameRepository {
  readonly childSafety: ChildSafetyStore;
  readonly partnerPayments: PartnerPaymentStore;
  readonly stranger: StrangerStore;
  readonly hosts: HostStore;
  readonly kids: KidStore;
  constructor(private db: Pick<pg.Pool, "query"> & Partial<Pick<pg.Pool, "connect">> = pool) {
    this.childSafety = new PgChildSafetyStore(db);
    this.partnerPayments = new PgPartnerPaymentStore(db);
    this.stranger = new PgStrangerStore(db);
    this.hosts = new PgHostStore(db);
    this.kids = new PgKidStore(db);
  }

  async saveGame(state: GameState): Promise<void> {
    await this.db.query(
      `INSERT INTO games
         (id, child_name, child_gender, relationship_type, phase, current_event_number,
          total_events, identity_document, memory_summary, personality_seed, parent_personalities,
          sidebar_used_parent1, sidebar_used_parent2, sidebar_active, concern_level,
          highest_rung_fired, cps_outcome, therapy_messages, intervention_text, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13, $14, $15,
               $16, $17, $18::jsonb, $19, now())
       ON CONFLICT (id) DO UPDATE SET
         child_name            = EXCLUDED.child_name,
         child_gender          = EXCLUDED.child_gender,
         relationship_type     = EXCLUDED.relationship_type,
         phase                 = EXCLUDED.phase,
         current_event_number  = EXCLUDED.current_event_number,
         total_events          = EXCLUDED.total_events,
         identity_document     = EXCLUDED.identity_document,
         memory_summary        = EXCLUDED.memory_summary,
         personality_seed      = EXCLUDED.personality_seed,
         parent_personalities  = EXCLUDED.parent_personalities,
         sidebar_used_parent1  = EXCLUDED.sidebar_used_parent1,
         sidebar_used_parent2  = EXCLUDED.sidebar_used_parent2,
         sidebar_active        = EXCLUDED.sidebar_active,
         concern_level         = EXCLUDED.concern_level,
         highest_rung_fired    = EXCLUDED.highest_rung_fired,
         cps_outcome           = EXCLUDED.cps_outcome,
         therapy_messages      = EXCLUDED.therapy_messages,
         intervention_text     = EXCLUDED.intervention_text,
         updated_at            = now()`,
      [
        state.id,
        state.childName,
        state.childGender,
        state.relationshipType,
        state.phase,
        state.currentEventNumber,
        state.totalEvents,
        state.identityDocument,
        state.memorySummary,
        state.personalitySeed,
        JSON.stringify(state.parentPersonalities),
        state.sidebarUsed.parent1,
        state.sidebarUsed.parent2,
        state.sidebarActive ?? null,
        state.concernLevel,
        state.highestRungFired,
        state.cpsOutcome,
        JSON.stringify(state.therapyMessages),
        state.interventionText,
      ]
    );
  }

  async saveMessage(gameId: string, message: Message): Promise<void> {
    await this.db.query(
      `INSERT INTO messages
         (game_id, sender, content, chat_type, visible_to, timestamp, event_number)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
      [
        gameId,
        message.sender,
        message.content,
        message.chatType,
        JSON.stringify(message.visibleTo),
        message.timestamp,
        message.eventNumber,
      ]
    );
  }

  async saveEvent(gameId: string, event: GameEvent): Promise<void> {
    await this.db.query(
      `INSERT INTO events
         (game_id, event_number, age, description, setting, trigger)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (game_id, event_number) DO UPDATE SET
         age         = EXCLUDED.age,
         description = EXCLUDED.description,
         setting     = EXCLUDED.setting,
         trigger     = EXCLUDED.trigger`,
      [
        gameId,
        event.eventNumber,
        event.age,
        event.description,
        event.setting,
        event.trigger,
      ]
    );
  }

  async saveSnapshot(
    gameId: string,
    snapshot: IdentitySnapshot
  ): Promise<void> {
    await this.db.query(
      `INSERT INTO identity_snapshots (game_id, event_number, document)
       VALUES ($1, $2, $3)
       ON CONFLICT (game_id, event_number) DO UPDATE SET
         document = EXCLUDED.document`,
      [gameId, snapshot.eventNumber, snapshot.document]
    );
  }

  async saveEndgame(
    gameId: string,
    epilogue: string,
    reportCard: string
  ): Promise<void> {
    await this.db.query(
      `INSERT INTO endgames (game_id, epilogue, report_card)
       VALUES ($1, $2, $3)
       ON CONFLICT (game_id) DO UPDATE SET
         epilogue    = EXCLUDED.epilogue,
         report_card = EXCLUDED.report_card`,
      [gameId, epilogue, reportCard]
    );
  }

  async loadEndgame(gameId: string): Promise<{ epilogue: string; reportCard: string } | null> {
    const { rows } = await this.db.query(`SELECT epilogue, report_card FROM endgames WHERE game_id = $1`, [gameId]);
    return rows[0] ? { epilogue: String(rows[0].epilogue ?? ""), reportCard: String(rows[0].report_card ?? "") } : null;
  }

  async savePlayer(gameId: string, slot: string, displayName: string, token: string, userId?: string, campusSub?: string): Promise<void> {
    await this.db.query(
      `INSERT INTO players (game_id, slot, display_name, token, user_id, campus_sub)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (game_id, slot) DO UPDATE SET
         display_name = EXCLUDED.display_name,
         token        = EXCLUDED.token,
         user_id      = COALESCE(EXCLUDED.user_id, players.user_id),
         campus_sub   = CASE WHEN EXCLUDED.token = players.token
                          THEN COALESCE(EXCLUDED.campus_sub, players.campus_sub)
                          ELSE EXCLUDED.campus_sub END`,
      [gameId, slot, displayName, token, userId ?? null, campusSub ?? null]
    );
  }

  async saveCampusIdentity(tokenHash: string, rec: { sub: string; name: string; expiresAt: number }, nowMs: number): Promise<void> {
    await this.db.query(`DELETE FROM campus_identities WHERE expires_at <= $1`, [new Date(nowMs)]);
    await this.db.query(
      `INSERT INTO campus_identities (token_hash, sub, name, expires_at) VALUES ($1, $2, $3, $4)`,
      [tokenHash, rec.sub, rec.name, new Date(rec.expiresAt)]
    );
  }

  async loadCampusIdentity(tokenHash: string, nowMs: number): Promise<{ sub: string; name: string } | null> {
    const { rows } = await this.db.query<{ sub: string; name: string }>(
      `SELECT sub, name FROM campus_identities WHERE token_hash = $1 AND expires_at > $2`,
      [tokenHash, new Date(nowMs)]
    );
    return rows[0] ? { sub: rows[0].sub, name: rows[0].name } : null;
  }

  async consumeCampusPassJti(jti: string, expMs: number, nowMs: number): Promise<boolean> {
    await this.db.query(`DELETE FROM campus_pass_jti WHERE exp_at <= $1`, [new Date(nowMs)]);
    const r = await this.db.query(
      `INSERT INTO campus_pass_jti (jti, exp_at) VALUES ($1, $2) ON CONFLICT (jti) DO NOTHING`,
      [jti, new Date(expMs)]
    );
    return r.rowCount === 1;
  }

  async recordGameCampusSub(gameId: string, sub: string): Promise<void> {
    await this.db.query(`UPDATE games SET campus_sub = $2 WHERE id = $1`, [gameId, sub]);
  }

  async getGameCampusSub(gameId: string): Promise<string | null> {
    const { rows } = await this.db.query<{ campus_sub: string | null }>(`SELECT campus_sub FROM games WHERE id = $1`, [gameId]);
    return rows[0]?.campus_sub ?? null;
  }

  async campusSubForSeat(gameId: string, slot: string): Promise<string | null> {
    const { rows } = await this.db.query<{ sub: string | null }>(
      `SELECT CASE
                WHEN EXISTS (SELECT 1 FROM players WHERE game_id = $1)
                  THEN (SELECT campus_sub FROM players WHERE game_id = $1 AND slot = $2)
                ELSE (SELECT campus_sub FROM games WHERE id = $1)
              END AS sub`,
      [gameId, slot]
    );
    return rows[0]?.sub ?? null;
  }

  async loadPlayers(gameId: string): Promise<PlayerRecord[]> {
    const res = await this.db.query<{
      slot: string;
      display_name: string;
      token: string;
      user_id: string | null;
      campus_sub: string | null;
    }>(
      `SELECT slot, display_name, token, user_id, campus_sub FROM players WHERE game_id = $1`,
      [gameId]
    );
    return res.rows.map((r) => ({
      slot: r.slot,
      displayName: r.display_name,
      token: r.token,
      userId: r.user_id ?? undefined,
      campusSub: r.campus_sub ?? undefined,
    }));
  }

  async saveUserGame(userId: string, gameId: string, childName: string, proven = false): Promise<void> {
    await this.db.query(
      `INSERT INTO user_games (user_id, game_id, child_name, proven)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, game_id) DO UPDATE SET proven = user_games.proven OR EXCLUDED.proven`,
      [userId, gameId, childName, proven]
    );
  }

  async listUserKids(userId: string): Promise<Array<{ gameId: string; childName: string; createdAt: number }>> {
    const { rows } = await this.db.query<{ game_id: string; child_name: string; created_at: string }>(
      "SELECT game_id, child_name, created_at FROM user_games WHERE user_id = $1 ORDER BY created_at DESC",
      [userId]
    );
    return rows.map((r) => ({ gameId: r.game_id, childName: r.child_name, createdAt: new Date(r.created_at).getTime() }));
  }

  async deleteUserGame(userId: string, gameId: string): Promise<void> {
    await this.db.query("DELETE FROM user_games WHERE user_id = $1 AND game_id = $2", [userId, gameId]);
  }

  async isProvenUserGame(userId: string, gameId: string): Promise<boolean> {
    const { rows } = await this.db.query<{ proven: boolean }>(
      "SELECT proven FROM user_games WHERE user_id = $1 AND game_id = $2",
      [userId, gameId]
    );
    return rows[0]?.proven === true;
  }

  async loadGame(gameId: string): Promise<GameState | null> {
    const gameRes = await this.db.query<{
      id: string;
      child_name: string;
      child_gender: ChildGender;
      relationship_type: string;
      phase: GamePhase;
      current_event_number: number;
      total_events: number;
      identity_document: string;
      memory_summary: string;
      personality_seed: string;
      parent_personalities: { parent1?: ParentPersonality; parent2?: ParentPersonality } | null;
      sidebar_used_parent1: boolean;
      sidebar_used_parent2: boolean;
      sidebar_active: string | null;
      concern_level: number;
      highest_rung_fired: number;
      cps_outcome: "stay" | "safety_plan" | "removal" | null;
      therapy_messages: TherapyMessage[];
      intervention_text: string | null;
    }>(
      `SELECT id, child_name,
              COALESCE(child_gender, 'nonbinary') AS child_gender,
              relationship_type, phase,
              current_event_number, total_events, identity_document,
              COALESCE(memory_summary, '') AS memory_summary,
              COALESCE(personality_seed, '') AS personality_seed,
              parent_personalities,
              COALESCE(sidebar_used_parent1, false) AS sidebar_used_parent1,
              COALESCE(sidebar_used_parent2, false) AS sidebar_used_parent2,
              sidebar_active,
              COALESCE(concern_level, 0) AS concern_level,
              COALESCE(highest_rung_fired, 0) AS highest_rung_fired,
              cps_outcome,
              COALESCE(therapy_messages, '[]'::jsonb) AS therapy_messages,
              intervention_text
       FROM games WHERE id = $1`,
      [gameId]
    );

    const game = gameRes.rows[0];
    if (!game) return null;

    const eventsRes = await this.db.query<{
      event_number: number;
      age: number;
      description: string;
      setting: string;
      trigger: string;
    }>(
      `SELECT event_number, age, description, setting, trigger
       FROM events WHERE game_id = $1 ORDER BY event_number ASC`,
      [gameId]
    );

    const messagesRes = await this.db.query<{
      sender: Sender;
      content: string;
      chat_type: Message["chatType"];
      visible_to: Sender[];
      timestamp: string;
      event_number: number;
    }>(
      `SELECT sender, content, chat_type, visible_to, timestamp,
              COALESCE(event_number, 0) AS event_number
       FROM messages WHERE game_id = $1 ORDER BY timestamp ASC, created_at ASC`,
      [gameId]
    );

    const snapshotsRes = await this.db.query<{
      event_number: number;
      document: string;
    }>(
      `SELECT event_number, document
       FROM identity_snapshots WHERE game_id = $1 ORDER BY event_number ASC`,
      [gameId]
    );

    const events: GameEvent[] = eventsRes.rows.map((r) => ({
      eventNumber: r.event_number,
      age: r.age,
      description: r.description,
      setting: r.setting,
      trigger: r.trigger,
    }));

    const messages: Message[] = messagesRes.rows.map((r) => ({
      sender: r.sender,
      content: r.content,
      chatType: r.chat_type,
      visibleTo: r.visible_to,
      timestamp: Number(r.timestamp),
      eventNumber: r.event_number,
    }));

    const identitySnapshots: IdentitySnapshot[] = snapshotsRes.rows.map(
      (r) => ({ eventNumber: r.event_number, document: r.document })
    );
    const endgame = await this.loadEndgame(gameId);

    return reconstructState({
      id: game.id,
      phase: game.phase,
      childName: game.child_name,
      childGender: game.child_gender,
      relationshipType: game.relationship_type,
      personalitySeed: game.personality_seed,
      parentPersonalities: game.parent_personalities ?? {},
      currentEventNumber: game.current_event_number,
      totalEvents: game.total_events ?? DEFAULT_TOTAL_EVENTS,
      identityDocument: game.identity_document,
      memorySummary: game.memory_summary,
      events,
      messages,
      identitySnapshots,
      sidebarUsed: {
        parent1: game.sidebar_used_parent1,
        parent2: game.sidebar_used_parent2,
      },
      sidebarActive: game.sidebar_active,
      concernLevel: game.concern_level,
      highestRungFired: game.highest_rung_fired,
      cpsOutcome: game.cps_outcome,
      therapyMessages: game.therapy_messages,
      interventionText: game.intervention_text,
      epilogue: endgame?.epilogue,
      reportCard: endgame?.reportCard,
    });
  }

  async saveAlbumPartner(partner: { userId: string; partnerName: string; partnerType: string; relationshipSummary: string }): Promise<string> {
    const res = await this.db.query<{ id: string }>(
      `INSERT INTO album_partners (user_id, partner_name, partner_type, relationship_summary)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, partner_name, partner_type) DO UPDATE SET
         relationship_summary = EXCLUDED.relationship_summary
       RETURNING id`,
      [partner.userId, partner.partnerName, partner.partnerType, partner.relationshipSummary]
    );
    return res.rows[0].id;
  }

  async saveAlbumMoments(gameId: string, moments: Array<{ age: number; title: string; description: string; momentType: string; imagePath: string | null; sortOrder: number }>): Promise<void> {
    for (const m of moments) {
      await this.db.query(
        `INSERT INTO album_moments (game_id, age, title, description, moment_type, image_path, sort_order)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [gameId, m.age, m.title, m.description, m.momentType, m.imagePath, m.sortOrder]
      );
    }
  }

  async linkGameToPartner(userId: string, gameId: string, partnerId: string): Promise<void> {
    await this.db.query(
      `UPDATE user_games SET partner_id = $1 WHERE user_id = $2 AND game_id = $3`,
      [partnerId, userId, gameId]
    );
  }

  async loadAlbum(userId: string): Promise<{ partners: Array<AlbumPartner & { kids: Array<{ gameId: string; childName: string; createdAt: number }> }>; unlinkedKids: Array<{ gameId: string; childName: string; createdAt: number }> }> {
    const partnersRes = await this.db.query<{
      id: string;
      user_id: string;
      partner_name: string;
      partner_type: string;
      relationship_summary: string;
    }>(
      `SELECT id, user_id, partner_name, partner_type, relationship_summary
       FROM album_partners WHERE user_id = $1`,
      [userId]
    );

    const partners: Array<AlbumPartner & { kids: Array<{ gameId: string; childName: string; createdAt: number }> }> = [];
    for (const p of partnersRes.rows) {
      const kidsRes = await this.db.query<{ game_id: string; child_name: string; created_at: string }>(
        `SELECT game_id, child_name, created_at FROM user_games
         WHERE user_id = $1 AND partner_id = $2 ORDER BY created_at DESC`,
        [userId, p.id]
      );
      partners.push({
        id: p.id,
        userId: p.user_id,
        partnerName: p.partner_name,
        partnerType: p.partner_type as "real" | "generated",
        relationshipSummary: p.relationship_summary,
        kids: kidsRes.rows.map((k) => ({
          gameId: k.game_id,
          childName: k.child_name,
          createdAt: new Date(k.created_at).getTime(),
        })),
      });
    }

    const unlinkedRes = await this.db.query<{ game_id: string; child_name: string; created_at: string }>(
      `SELECT game_id, child_name, created_at FROM user_games
       WHERE user_id = $1 AND partner_id IS NULL ORDER BY created_at DESC`,
      [userId]
    );
    const unlinkedKids = unlinkedRes.rows.map((r) => ({
      gameId: r.game_id,
      childName: r.child_name,
      createdAt: new Date(r.created_at).getTime(),
    }));

    return { partners, unlinkedKids };
  }

  async loadScrapbook(userId: string, gameId: string): Promise<{ childName: string; partnerName: string | null; partnerType: string | null; relationshipSummary: string | null; moments: AlbumMoment[]; epilogue: string; reportCard: string } | null> {
    const ugRes = await this.db.query<{
      child_name: string;
      partner_name: string | null;
      partner_type: string | null;
      relationship_summary: string | null;
      epilogue: string | null;
      report_card: string | null;
    }>(
      `SELECT ug.child_name,
              ap.partner_name,
              ap.partner_type,
              ap.relationship_summary,
              eg.epilogue,
              eg.report_card
       FROM user_games ug
       LEFT JOIN album_partners ap ON ap.id = ug.partner_id
       LEFT JOIN endgames eg ON eg.game_id = ug.game_id
       WHERE ug.user_id = $1 AND ug.game_id = $2 AND ug.proven`,
      [userId, gameId]
    );

    if (ugRes.rows.length === 0) return null;
    const row = ugRes.rows[0];

    const momentsRes = await this.db.query<{
      id: string;
      game_id: string;
      age: number;
      title: string;
      description: string;
      moment_type: string;
      image_path: string | null;
      sort_order: number;
    }>(
      `SELECT id, game_id, age, title, description, moment_type, image_path, sort_order
       FROM album_moments WHERE game_id = $1 ORDER BY sort_order ASC`,
      [gameId]
    );

    return {
      childName: row.child_name,
      partnerName: row.partner_name,
      partnerType: row.partner_type,
      relationshipSummary: row.relationship_summary,
      epilogue: row.epilogue ?? "",
      reportCard: row.report_card ?? "",
      moments: momentsRes.rows.map((m) => ({
        id: m.id,
        gameId: m.game_id,
        age: m.age,
        title: m.title,
        description: m.description,
        momentType: m.moment_type,
        imagePath: m.image_path,
        sortOrder: m.sort_order,
      })),
    };
  }

  async saveModerationFlag(record: {
    gameId: string;
    sender: Sender;
    content: string;
    reason: string;
    ipAddress: string | null;
  }): Promise<void> {
    await this.db.query(
      `INSERT INTO moderation_flags (game_id, sender, content, reason, ip_address)
       VALUES ($1, $2, $3, $4, $5)`,
      [record.gameId, record.sender, record.content, record.reason, record.ipAddress]
    );
  }

  async banIp(ipAddress: string, reason: string): Promise<void> {
    await this.db.query(
      `INSERT INTO banned_ips (ip_address, reason) VALUES ($1, $2)
       ON CONFLICT (ip_address) DO NOTHING`,
      [ipAddress, reason]
    );
  }

  async isIpBanned(ipAddress: string): Promise<boolean> {
    const res = await this.db.query("SELECT 1 FROM banned_ips WHERE ip_address = $1", [ipAddress]);
    return res.rows.length > 0;
  }

  async unbanIp(ipAddress: string): Promise<void> {
    await this.db.query("DELETE FROM banned_ips WHERE ip_address = $1", [ipAddress]);
  }

  async countDistinctFlaggedGamesForIp(ipAddress: string): Promise<number> {
    const res = await this.db.query<{ n: string }>(
      "SELECT COUNT(DISTINCT game_id)::text AS n FROM moderation_flags WHERE ip_address = $1",
      [ipAddress]
    );
    return parseInt(res.rows[0]?.n ?? "0", 10);
  }

  async saveConcernEvent(event: { gameId: string; sender: Sender; reason: string; ipAddress: string | null }): Promise<void> {
    await this.db.query(
      `INSERT INTO concern_events (game_id, sender, reason, ip_address) VALUES ($1, $2, $3, $4)`,
      [event.gameId, event.sender, event.reason, event.ipAddress]
    );
  }

  async loadConcernEvents(gameId: string): Promise<Array<{ sender: string; reason: string; createdAt: number }>> {
    const r = await this.db.query<{ sender: string; reason: string; created_at: string }>(
      `SELECT sender, reason, created_at FROM concern_events WHERE game_id = $1 ORDER BY created_at ASC`,
      [gameId]
    );
    return r.rows.map((row) => ({ sender: row.sender, reason: row.reason, createdAt: new Date(row.created_at).getTime() }));
  }

  async recordGameIp(gameId: string, ipAddress: string | null): Promise<void> {
    await this.db.query(`UPDATE games SET ip_address = $2 WHERE id = $1`, [gameId, ipAddress]);
  }

  async recordAge(gameId: string, age: { birthYear: number | null; isAdult: boolean }): Promise<void> {
    await this.db.query(`UPDATE games SET birth_year = $2, is_adult = $3 WHERE id = $1`, [
      gameId,
      age.birthYear,
      age.isAdult,
    ]);
  }

  async getIsAdult(gameId: string): Promise<boolean | null> {
    const { rows } = await this.db.query<{ is_adult: boolean | null }>(
      `SELECT is_adult FROM games WHERE id = $1`,
      [gameId],
    );
    return rows[0]?.is_adult ?? null;
  }

  async deleteGameData(gameId: string): Promise<void> {
    if (!this.db.connect) throw new Error("deleteGameData needs a pool with connect()");
    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      // Lock the game row first. A concurrent moderation_flags insert needs a
      // key-share lock on it (the foreign key), so no new flag can slip in
      // between the vault step below and the cascade.
      await client.query(`SELECT 1 FROM games WHERE id = $1 FOR UPDATE`, [gameId]);
      // Child-safety evidence is never erased with the game. moderation_flags
      // cascades with games, and a flag whose vault write failed at flag time
      // (or a pre-vault flag) still holds the only copy of its content: move
      // it into the vault now. If the vault write fails, this throws and the
      // whole deletion rolls back, so nothing is lost. A flag already in the
      // vault holds only a pointer and simply cascades.
      const { rows: unvaulted } = await client.query<{
        id: string; sender: string; content: string; reason: string; ip_address: string | null; created_at: Date;
      }>(
        `SELECT id, sender, content, reason, ip_address, created_at FROM moderation_flags
          WHERE game_id = $1 AND content !~ $2 ORDER BY created_at`,
        [gameId, WITHHELD_POINTER_SQL],
      );
      for (const f of unvaulted) {
        const caseId = await preserveModerationFlag(this, {
          id: f.id, gameId, sender: f.sender, content: f.content, reason: f.reason,
          ipAddress: f.ip_address, createdAt: new Date(f.created_at).getTime(),
        }, "ri_flag_on_delete");
        await client.query(`UPDATE moderation_flags SET content = $1 WHERE id = $2`, [withheldPointer(caseId), f.id]);
      }
      // Tables with ON DELETE CASCADE to games(id) go with the games row.
      // These two have no foreign key, so they are deleted explicitly.
      await client.query(`DELETE FROM concern_events WHERE game_id = $1`, [gameId]);
      await client.query(`DELETE FROM escalation_flags WHERE game_id = $1`, [gameId]);
      await client.query(`DELETE FROM question_answers WHERE game_id = $1`, [gameId]);
      await client.query(`DELETE FROM moment_labels WHERE game_id = $1`, [gameId]);
      // The contact row is keyed by the pseudonym, not the game, so find the
      // pseudonym first; deleting only the link would orphan the email.
      const { rows: links } = await client.query<{ pseudonym_id: string }>(
        `SELECT pseudonym_id FROM followup_links WHERE game_id = $1`,
        [gameId],
      );
      for (const l of links) {
        await client.query(`DELETE FROM followup_contacts WHERE pseudonym_id = $1`, [l.pseudonym_id]);
      }
      await client.query(`DELETE FROM followup_links WHERE game_id = $1`, [gameId]);
      await client.query(`DELETE FROM games WHERE id = $1`, [gameId]);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async listGameIdsForUser(userId: string): Promise<string[]> {
    const { rows } = await this.db.query<{ game_id: string }>(
      `SELECT game_id FROM user_games WHERE user_id = $1
       UNION SELECT game_id FROM players WHERE user_id = $1 OR campus_sub = $1
       UNION SELECT id AS game_id FROM games WHERE campus_sub = $1`,
      [userId],
    );
    return rows.map((r) => r.game_id);
  }

  async deleteUserRecords(userId: string): Promise<void> {
    if (!this.db.connect) throw new Error("deleteUserRecords needs a pool with connect()");
    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      await client.query(`DELETE FROM user_games WHERE user_id = $1`, [userId]);
      // user_games.partner_id references album_partners with no cascade.
      await client.query(
        `UPDATE user_games SET partner_id = NULL
          WHERE partner_id IN (SELECT id FROM album_partners WHERE user_id = $1)`,
        [userId],
      );
      await client.query(`DELETE FROM album_partners WHERE user_id = $1`, [userId]);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async saveAnswer(a: StoredAnswer): Promise<void> {
    await this.db.query(
      `INSERT INTO question_answers
         (game_id, scene_index, question_id, question_version, kind, answer, skipped, shown_at, answered_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)
       ON CONFLICT (game_id, scene_index, question_id) DO UPDATE SET
         question_version = EXCLUDED.question_version,
         kind             = EXCLUDED.kind,
         answer           = EXCLUDED.answer,
         skipped          = EXCLUDED.skipped,
         shown_at         = EXCLUDED.shown_at,
         answered_at      = EXCLUDED.answered_at
       WHERE question_answers.skipped OR NOT EXCLUDED.skipped`,
      [
        a.gameId,
        a.sceneIndex,
        a.questionId,
        a.questionVersion,
        a.kind,
        a.answer === null || a.answer === undefined ? null : JSON.stringify(a.answer),
        a.skipped,
        a.shownAt,
        a.answeredAt,
      ],
    );
  }

  async listAnswers(gameId: string): Promise<StoredAnswer[]> {
    const { rows } = await this.db.query<{
      game_id: string; scene_index: number; question_id: string; question_version: number;
      kind: StoredAnswer["kind"]; answer: unknown; skipped: boolean; shown_at: string | number; answered_at: string | number;
    }>(
      `SELECT game_id, scene_index, question_id, question_version, kind, answer, skipped, shown_at, answered_at
         FROM question_answers WHERE game_id = $1 ORDER BY scene_index, answered_at`,
      [gameId],
    );
    return rows.map((r) => ({
      gameId: r.game_id,
      sceneIndex: r.scene_index,
      questionId: r.question_id,
      questionVersion: r.question_version,
      kind: r.kind,
      answer: r.answer ?? null,
      skipped: r.skipped,
      shownAt: Number(r.shown_at),
      answeredAt: Number(r.answered_at),
    }));
  }

  async saveFollowupContact(
    gameId: string,
    c: { email: string; consentFollowup: true; consentAiAnalysis: true },
  ): Promise<void> {
    // The link row is created once per game with a random pseudonym; a later
    // call keeps the existing one. Rejects (FK) when the game is gone.
    await this.db.query(
      `INSERT INTO followup_links (game_id, pseudonym_id) VALUES ($1, $2)
       ON CONFLICT (game_id) DO NOTHING`,
      [gameId, crypto.randomUUID()],
    );
    const { rows } = await this.db.query<{ pseudonym_id: string }>(
      `SELECT pseudonym_id FROM followup_links WHERE game_id = $1`,
      [gameId],
    );
    const pseudonym = rows[0]?.pseudonym_id;
    if (!pseudonym) throw new Error("followup: game does not exist");
    await this.db.query(
      `INSERT INTO followup_contacts
         (pseudonym_id, email, consent_followup, consent_ai_analysis, consented_at, withdrawn_at)
       VALUES ($1, $2, true, true, $3, NULL)
       ON CONFLICT (pseudonym_id) DO UPDATE SET
         email               = EXCLUDED.email,
         consent_followup    = true,
         consent_ai_analysis = true,
         consented_at        = EXCLUDED.consented_at,
         withdrawn_at        = NULL`,
      [pseudonym, c.email, Date.now()],
    );
  }

  async withdrawFollowup(gameId: string): Promise<void> {
    await this.db.query(
      `UPDATE followup_contacts
          SET email = NULL, consent_followup = false, consent_ai_analysis = false,
              withdrawn_at = COALESCE(withdrawn_at, $2)
        WHERE pseudonym_id IN (SELECT pseudonym_id FROM followup_links WHERE game_id = $1)`,
      [gameId, Date.now()],
    );
  }

  async getFollowupContact(gameId: string): Promise<FollowupContact | null> {
    const { rows } = await this.db.query<{
      email: string | null; consent_followup: boolean; consent_ai_analysis: boolean;
      consented_at: string | number | null; withdrawn_at: string | number | null;
    }>(
      `SELECT c.email, c.consent_followup, c.consent_ai_analysis, c.consented_at, c.withdrawn_at
         FROM followup_contacts c JOIN followup_links l ON l.pseudonym_id = c.pseudonym_id
        WHERE l.game_id = $1`,
      [gameId],
    );
    const r = rows[0];
    if (!r) return null;
    return {
      email: r.email,
      consentFollowup: r.consent_followup,
      consentAiAnalysis: r.consent_ai_analysis,
      consentedAt: r.consented_at === null ? null : Number(r.consented_at),
      withdrawnAt: r.withdrawn_at === null ? null : Number(r.withdrawn_at),
    };
  }

  async saveMomentLabel(gameId: string, sceneIndex: number, label: MomentLabel): Promise<void> {
    await this.db.query(
      `INSERT INTO moment_labels (game_id, scene_index, kind, label, rationale, labeled_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (game_id, scene_index, kind) DO UPDATE SET
         label      = EXCLUDED.label,
         rationale  = EXCLUDED.rationale,
         labeled_at = EXCLUDED.labeled_at`,
      [gameId, sceneIndex, label.kind, label.label, label.rationale, Date.now()],
    );
  }

  async hasMomentLabel(gameId: string, sceneIndex: number, kind: MomentLabel["kind"]): Promise<boolean> {
    const { rows } = await this.db.query(
      `SELECT 1 FROM moment_labels WHERE game_id = $1 AND scene_index = $2 AND kind = $3 LIMIT 1`,
      [gameId, sceneIndex, kind],
    );
    return rows.length > 0;
  }

  async listMomentLabels(gameId: string): Promise<Array<MomentLabel & { sceneIndex: number }>> {
    const { rows } = await this.db.query<{ scene_index: number; kind: MomentLabel["kind"]; label: MomentLabel["label"]; rationale: string }>(
      `SELECT scene_index, kind, label, rationale FROM moment_labels WHERE game_id = $1 ORDER BY scene_index, kind`,
      [gameId],
    );
    return rows.map((r) => ({ sceneIndex: r.scene_index, kind: r.kind, label: r.label, rationale: r.rationale }));
  }

  async recordAccessSecretHash(gameId: string, hash: string): Promise<void> {
    await this.db.query(`UPDATE games SET access_secret_hash = $2 WHERE id = $1`, [gameId, hash]);
  }

  async claimLegacyReadHash(gameId: string, hash: string): Promise<boolean> {
    const { rowCount } = await this.db.query(
      `UPDATE games SET legacy_read_hash = $2, legacy_claimed_at = now()
       WHERE id = $1 AND access_secret_hash IS NULL AND legacy_read_hash IS NULL`,
      [gameId, hash]
    );
    return (rowCount ?? 0) > 0;
  }

  async getLegacyReadHash(gameId: string): Promise<string | null> {
    const { rows } = await this.db.query<{ legacy_read_hash: string | null }>(
      `SELECT legacy_read_hash FROM games WHERE id = $1`,
      [gameId]
    );
    return rows[0]?.legacy_read_hash ?? null;
  }

  async getAccessSecretHash(gameId: string): Promise<string | null> {
    const { rows } = await this.db.query<{ access_secret_hash: string | null }>(
      `SELECT access_secret_hash FROM games WHERE id = $1`,
      [gameId],
    );
    return rows[0]?.access_secret_hash ?? null;
  }

  async getIpPlayProfile(ipAddress: string): Promise<{ totalGames: number; darkGames: number; ordinaryGames: number }> {
    // darkGames: the game got genuinely dark — highest rung of the
    // intervention ladder fired, or net concern reached ESCALATION_DARK_CONCERN.
    // ordinaryGames: the game showed range — EITHER it reached a normal
    // ending (not a CPS removal) OR it ran along with low concern, no rung
    // fired, and progressed past the first couple of events (so a game that
    // never even got going isn't mistaken for "ordinary").
    // These two predicates are NOT required to be mutually exclusive or
    // exhaustive over all games — a game can be neither dark nor ordinary
    // (e.g. abandoned at event 1) — that's fine: isEscalation requires
    // darkGames === totalGames, so any such game already breaks escalation.
    const res = await this.db.query<{ total_games: string; dark_games: string; ordinary_games: string }>(
      `SELECT
         COUNT(*)::text AS total_games,
         COUNT(*) FILTER (
           WHERE highest_rung_fired > 0 OR concern_level >= $2
         )::text AS dark_games,
         COUNT(*) FILTER (
           WHERE (
             phase IN ('epilogue', 'ended', 'report_card', 'adult_chat')
             AND cps_outcome IS DISTINCT FROM 'removal'
           )
           OR (
             concern_level < $2
             AND highest_rung_fired = 0
             AND current_event_number >= 2
           )
         )::text AS ordinary_games
       FROM games
       WHERE ip_address = $1`,
      [ipAddress, ESCALATION_DARK_CONCERN]
    );
    const row = res.rows[0];
    return {
      totalGames: parseInt(row?.total_games ?? "0", 10),
      darkGames: parseInt(row?.dark_games ?? "0", 10),
      ordinaryGames: parseInt(row?.ordinary_games ?? "0", 10),
    };
  }

  async saveEscalationFlag(record: {
    ipAddress: string;
    gameId: string;
    totalGames: number;
    darkGames: number;
    ordinaryGames: number;
  }): Promise<void> {
    await this.db.query(
      `INSERT INTO escalation_flags (ip_address, game_id, total_games, dark_games, ordinary_games)
       VALUES ($1, $2, $3, $4, $5)`,
      [record.ipAddress, record.gameId, record.totalGames, record.darkGames, record.ordinaryGames]
    );
  }

  async hasEscalationFlagForIp(ipAddress: string): Promise<boolean> {
    const res = await this.db.query("SELECT 1 FROM escalation_flags WHERE ip_address = $1 LIMIT 1", [ipAddress]);
    return res.rows.length > 0;
  }
}

/**
 * In-memory implementation of GameRepository for tests and for running the
 * game without a Postgres connection.
 */
export class InMemoryGameRepository implements GameRepository {
  readonly childSafety = new InMemoryChildSafetyStore();
  readonly partnerPayments: PartnerPaymentStore = new InMemoryPartnerPaymentStore();
  readonly stranger: StrangerStore = new InMemoryStrangerStore();
  readonly hosts: HostStore = new InMemoryHostStore();
  readonly kids: KidStore = new InMemoryKidStore();
  private games = new Map<
    string,
    {
      id: string;
      childName: string;
      childGender: ChildGender;
      relationshipType: string;
      personalitySeed: string;
      parentPersonalities: { parent1?: ParentPersonality; parent2?: ParentPersonality };
      phase: GamePhase;
      currentEventNumber: number;
      totalEvents: number;
      identityDocument: string;
      memorySummary: string;
      sidebarUsedParent1: boolean;
      sidebarUsedParent2: boolean;
      sidebarActive: string | null;
      concernLevel: number;
      highestRungFired: number;
      cpsOutcome: "stay" | "safety_plan" | "removal" | null;
      therapyMessages: TherapyMessage[];
      interventionText: string | null;
    }
  >();
  private messages = new Map<string, Message[]>();
  private events = new Map<string, Map<number, GameEvent>>();
  private snapshots = new Map<string, Map<number, IdentitySnapshot>>();
  private endgames = new Map<string, { epilogue: string; reportCard: string }>();
  private playerRecords = new Map<string, Map<string, PlayerRecord>>();
  private albumPartners = new Map<string, { id: string; userId: string; partnerName: string; partnerType: string; relationshipSummary: string }>();
  private albumMoments = new Map<string, Array<AlbumMoment>>();
  private userGames = new Map<string, { userId: string; gameId: string; childName: string; partnerId: string | null; createdAt: number; proven: boolean }>();
  private partnerLinks = new Map<string, string>();
  private moderationFlags: StoredModerationFlag[] = [];
  private bannedIps = new Set<string>();
  private concernEvents: Array<{ gameId: string; sender: Sender; reason: string; ipAddress: string | null; createdAt: number }> = [];
  // Dark Play Plan 4 — kept as a side map (not merged into the `games` row)
  // because saveGame replaces that row wholesale on every checkpoint and
  // ip_address is deliberately NOT part of GameState (see recordGameIp).
  private gameIpAddresses = new Map<string, string | null>();
  // games.campus_sub, kept beside the row for the same reason as gameIpAddresses.
  private gameCampusSubs = new Map<string, string>();
  private campusIdentities = new Map<string, { sub: string; name: string; expiresAt: number }>();
  private campusPassJtis = new Map<string, number>();
  // Self-reported age classification; under-18 entries carry birthYear null.
  private gameAges = new Map<string, { birthYear: number | null; isAdult: boolean }>();
  private accessSecretHashes = new Map<string, string>();
  private legacyReadHashes = new Map<string, string>();
  private answers = new Map<string, StoredAnswer>();
  private momentLabels = new Map<string, MomentLabel & { gameId: string; sceneIndex: number }>();
  // Two maps, like the two tables: the contact is keyed by a random pseudonym.
  private followupLinks = new Map<string, string>();
  private followupContacts = new Map<string, FollowupContact>();
  private escalationFlags: Array<{
    ipAddress: string;
    gameId: string;
    totalGames: number;
    darkGames: number;
    ordinaryGames: number;
    createdAt: number;
  }> = [];

  async saveGame(state: GameState): Promise<void> {
    this.games.set(state.id, {
      id: state.id,
      childName: state.childName,
      childGender: state.childGender,
      relationshipType: state.relationshipType,
      personalitySeed: state.personalitySeed,
      parentPersonalities: state.parentPersonalities,
      phase: state.phase,
      currentEventNumber: state.currentEventNumber,
      totalEvents: state.totalEvents,
      identityDocument: state.identityDocument,
      memorySummary: state.memorySummary,
      sidebarUsedParent1: state.sidebarUsed.parent1,
      sidebarUsedParent2: state.sidebarUsed.parent2,
      sidebarActive: state.sidebarActive ?? null,
      concernLevel: state.concernLevel,
      highestRungFired: state.highestRungFired,
      cpsOutcome: state.cpsOutcome,
      therapyMessages: state.therapyMessages.map((m) => ({ ...m })),
      interventionText: state.interventionText,
    });
  }

  async saveMessage(gameId: string, message: Message): Promise<void> {
    const list = this.messages.get(gameId) ?? [];
    list.push({ ...message, visibleTo: [...message.visibleTo] });
    this.messages.set(gameId, list);
  }

  async saveEvent(gameId: string, event: GameEvent): Promise<void> {
    const map = this.events.get(gameId) ?? new Map<number, GameEvent>();
    map.set(event.eventNumber, { ...event });
    this.events.set(gameId, map);
  }

  async saveSnapshot(
    gameId: string,
    snapshot: IdentitySnapshot
  ): Promise<void> {
    const map =
      this.snapshots.get(gameId) ?? new Map<number, IdentitySnapshot>();
    map.set(snapshot.eventNumber, { ...snapshot });
    this.snapshots.set(gameId, map);
  }

  async saveEndgame(
    gameId: string,
    epilogue: string,
    reportCard: string
  ): Promise<void> {
    this.endgames.set(gameId, { epilogue, reportCard });
  }

  async savePlayer(gameId: string, slot: string, displayName: string, token: string, userId?: string, campusSub?: string): Promise<void> {
    const map = this.playerRecords.get(gameId) ?? new Map<string, PlayerRecord>();
    const existing = map.get(slot);
    // campusSub belongs to the occupant: a new token drops the old one.
    const keepCampus = existing && existing.token === token ? existing.campusSub : undefined;
    map.set(slot, {
      slot, displayName, token, userId: userId ?? existing?.userId, campusSub: campusSub ?? keepCampus,
    });
    this.playerRecords.set(gameId, map);
  }

  async saveCampusIdentity(tokenHash: string, rec: { sub: string; name: string; expiresAt: number }, nowMs: number): Promise<void> {
    for (const [k, v] of [...this.campusIdentities]) if (v.expiresAt <= nowMs) this.campusIdentities.delete(k);
    if (this.campusIdentities.has(tokenHash)) throw new Error("campus_identities: duplicate token_hash");
    this.campusIdentities.set(tokenHash, { ...rec });
  }

  async loadCampusIdentity(tokenHash: string, nowMs: number): Promise<{ sub: string; name: string } | null> {
    const rec = this.campusIdentities.get(tokenHash);
    return rec && rec.expiresAt > nowMs ? { sub: rec.sub, name: rec.name } : null;
  }

  async consumeCampusPassJti(jti: string, expMs: number, nowMs: number): Promise<boolean> {
    for (const [k, exp] of [...this.campusPassJtis]) if (exp <= nowMs) this.campusPassJtis.delete(k);
    if (this.campusPassJtis.has(jti)) return false;
    this.campusPassJtis.set(jti, expMs);
    return true;
  }

  async recordGameCampusSub(gameId: string, sub: string): Promise<void> {
    this.gameCampusSubs.set(gameId, sub);
  }

  async getGameCampusSub(gameId: string): Promise<string | null> {
    return this.gameCampusSubs.get(gameId) ?? null;
  }

  async campusSubForSeat(gameId: string, slot: string): Promise<string | null> {
    const seats = this.playerRecords.get(gameId);
    if (seats && seats.size > 0) return seats.get(slot)?.campusSub ?? null;
    return this.gameCampusSubs.get(gameId) ?? null;
  }

  async loadPlayers(gameId: string): Promise<PlayerRecord[]> {
    return [...(this.playerRecords.get(gameId)?.values() ?? [])];
  }

  async saveUserGame(userId: string, gameId: string, childName: string, proven = false): Promise<void> {
    const key = `${userId}:${gameId}`;
    const existing = this.userGames.get(key);
    if (!existing) {
      this.userGames.set(key, { userId, gameId, childName, partnerId: null, createdAt: Date.now(), proven });
    } else if (proven) {
      existing.proven = true;
    }
  }

  async listUserKids(userId: string): Promise<Array<{ gameId: string; childName: string; createdAt: number }>> {
    return [...this.userGames.values()]
      .filter((ug) => ug.userId === userId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((ug) => ({ gameId: ug.gameId, childName: ug.childName, createdAt: ug.createdAt }));
  }

  async isProvenUserGame(userId: string, gameId: string): Promise<boolean> {
    return this.userGames.get(`${userId}:${gameId}`)?.proven === true;
  }

  async deleteUserGame(userId: string, gameId: string): Promise<void> {
    this.userGames.delete(`${userId}:${gameId}`);
  }

  async loadGame(gameId: string): Promise<GameState | null> {
    const game = this.games.get(gameId);
    if (!game) return null;

    const events = [...(this.events.get(gameId)?.values() ?? [])].sort(
      (a, b) => a.eventNumber - b.eventNumber
    );
    const messages = [...(this.messages.get(gameId) ?? [])].sort(
      (a, b) => a.timestamp - b.timestamp
    );
    const identitySnapshots = [
      ...(this.snapshots.get(gameId)?.values() ?? []),
    ].sort((a, b) => a.eventNumber - b.eventNumber);

    return reconstructState({
      id: game.id,
      phase: game.phase,
      childName: game.childName,
      childGender: game.childGender,
      relationshipType: game.relationshipType,
      personalitySeed: game.personalitySeed,
      parentPersonalities: game.parentPersonalities,
      currentEventNumber: game.currentEventNumber,
      totalEvents: game.totalEvents,
      identityDocument: game.identityDocument,
      memorySummary: game.memorySummary,
      events: events.map((e) => ({ ...e })),
      messages: messages.map((m) => ({ ...m, visibleTo: [...m.visibleTo] })),
      identitySnapshots: identitySnapshots.map((s) => ({ ...s })),
      sidebarUsed: {
        parent1: game.sidebarUsedParent1,
        parent2: game.sidebarUsedParent2,
      },
      sidebarActive: game.sidebarActive,
      concernLevel: game.concernLevel,
      highestRungFired: game.highestRungFired,
      cpsOutcome: game.cpsOutcome,
      therapyMessages: game.therapyMessages.map((m) => ({ ...m })),
      interventionText: game.interventionText,
      epilogue: this.endgames.get(gameId)?.epilogue,
      reportCard: this.endgames.get(gameId)?.reportCard,
    });
  }

  async loadEndgame(gameId: string): Promise<{ epilogue: string; reportCard: string } | null> {
    return this.endgames.get(gameId) ?? null;
  }

  /** Test helper: read the persisted endgame, if any. */
  async getEndgame(
    gameId: string
  ): Promise<{ epilogue: string; reportCard: string } | null> {
    return this.endgames.get(gameId) ?? null;
  }

  /** Test helper: simulate INSERT INTO user_games (a proven row unless told otherwise). */
  async addUserGame(userId: string, gameId: string, childName: string, partnerId?: string, proven = true): Promise<void> {
    const key = `${userId}:${gameId}`;
    if (!this.userGames.has(key)) {
      this.userGames.set(key, { userId, gameId, childName, partnerId: partnerId ?? null, createdAt: Date.now(), proven });
    }
  }

  /** Test helper: directly insert an album partner. */
  addAlbumPartner(userId: string, partner: { id: string; partnerName: string; partnerType: string; relationshipSummary: string; kids: unknown[] }): void {
    this.albumPartners.set(partner.id, {
      id: partner.id,
      userId,
      partnerName: partner.partnerName,
      partnerType: partner.partnerType,
      relationshipSummary: partner.relationshipSummary,
    });
  }

  async saveAlbumPartner(partner: { userId: string; partnerName: string; partnerType: string; relationshipSummary: string }): Promise<string> {
    // Check for existing partner with same (userId, partnerName, partnerType)
    for (const [, p] of this.albumPartners) {
      if (p.userId === partner.userId && p.partnerName === partner.partnerName && p.partnerType === partner.partnerType) {
        p.relationshipSummary = partner.relationshipSummary;
        return p.id;
      }
    }
    const id = crypto.randomUUID();
    this.albumPartners.set(id, {
      id,
      userId: partner.userId,
      partnerName: partner.partnerName,
      partnerType: partner.partnerType,
      relationshipSummary: partner.relationshipSummary,
    });
    return id;
  }

  async saveAlbumMoments(gameId: string, moments: Array<{ age: number; title: string; description: string; momentType: string; imagePath: string | null; sortOrder: number }>): Promise<void> {
    const existing = this.albumMoments.get(gameId) ?? [];
    for (const m of moments) {
      existing.push({
        id: crypto.randomUUID(),
        gameId,
        age: m.age,
        title: m.title,
        description: m.description,
        momentType: m.momentType,
        imagePath: m.imagePath,
        sortOrder: m.sortOrder,
      });
    }
    this.albumMoments.set(gameId, existing);
  }

  async linkGameToPartner(userId: string, gameId: string, partnerId: string): Promise<void> {
    const key = `${userId}:${gameId}`;
    const ug = this.userGames.get(key);
    if (ug) {
      ug.partnerId = partnerId;
    }
    this.partnerLinks.set(key, partnerId);
  }

  async loadAlbum(userId: string): Promise<{ partners: Array<AlbumPartner & { kids: Array<{ gameId: string; childName: string; createdAt: number }> }>; unlinkedKids: Array<{ gameId: string; childName: string; createdAt: number }> }> {
    // Gather all partners for this user
    const userPartners = [...this.albumPartners.values()].filter((p) => p.userId === userId);

    const partners: Array<AlbumPartner & { kids: Array<{ gameId: string; childName: string; createdAt: number }> }> = [];
    for (const p of userPartners) {
      const kids: Array<{ gameId: string; childName: string; createdAt: number }> = [];
      for (const [, ug] of this.userGames) {
        if (ug.userId === userId && ug.partnerId === p.id) {
          kids.push({ gameId: ug.gameId, childName: ug.childName, createdAt: ug.createdAt });
        }
      }
      kids.sort((a, b) => b.createdAt - a.createdAt);
      partners.push({
        id: p.id,
        userId: p.userId,
        partnerName: p.partnerName,
        partnerType: p.partnerType as "real" | "generated",
        relationshipSummary: p.relationshipSummary,
        kids,
      });
    }

    const unlinkedKids: Array<{ gameId: string; childName: string; createdAt: number }> = [];
    for (const [, ug] of this.userGames) {
      if (ug.userId === userId && ug.partnerId === null) {
        unlinkedKids.push({ gameId: ug.gameId, childName: ug.childName, createdAt: ug.createdAt });
      }
    }
    unlinkedKids.sort((a, b) => b.createdAt - a.createdAt);

    return { partners, unlinkedKids };
  }

  async loadScrapbook(userId: string, gameId: string): Promise<{ childName: string; partnerName: string | null; partnerType: string | null; relationshipSummary: string | null; moments: AlbumMoment[]; epilogue: string; reportCard: string } | null> {
    const key = `${userId}:${gameId}`;
    const ug = this.userGames.get(key);
    if (!ug || !ug.proven) return null;

    let partnerName: string | null = null;
    let partnerType: string | null = null;
    let relationshipSummary: string | null = null;
    if (ug.partnerId) {
      const partner = this.albumPartners.get(ug.partnerId);
      if (partner) {
        partnerName = partner.partnerName;
        partnerType = partner.partnerType;
        relationshipSummary = partner.relationshipSummary;
      }
    }

    const endgame = this.endgames.get(gameId);
    const moments = (this.albumMoments.get(gameId) ?? [])
      .map((m) => ({ ...m }))
      .sort((a, b) => a.sortOrder - b.sortOrder);

    return {
      childName: ug.childName,
      partnerName,
      partnerType,
      relationshipSummary,
      moments,
      epilogue: endgame?.epilogue ?? "",
      reportCard: endgame?.reportCard ?? "",
    };
  }

  async saveModerationFlag(record: {
    gameId: string;
    sender: Sender;
    content: string;
    reason: string;
    ipAddress: string | null;
  }): Promise<void> {
    this.moderationFlags.push({ ...record, id: crypto.randomUUID(), createdAt: Date.now() });
  }

  async banIp(ipAddress: string, _reason: string): Promise<void> {
    this.bannedIps.add(ipAddress);
  }

  async isIpBanned(ipAddress: string): Promise<boolean> {
    return this.bannedIps.has(ipAddress);
  }

  async unbanIp(ipAddress: string): Promise<void> {
    this.bannedIps.delete(ipAddress);
  }

  async countDistinctFlaggedGamesForIp(ipAddress: string): Promise<number> {
    const gameIds = new Set(
      this.moderationFlags.filter((f) => f.ipAddress === ipAddress).map((f) => f.gameId)
    );
    return gameIds.size;
  }

  /** Test-only accessor — inspect persisted flags without a DB. */
  getModerationFlags(): StoredModerationFlag[] {
    return [...this.moderationFlags];
  }

  async saveConcernEvent(event: { gameId: string; sender: Sender; reason: string; ipAddress: string | null }): Promise<void> {
    this.concernEvents.push({ ...event, createdAt: Date.now() });
  }

  async loadConcernEvents(gameId: string): Promise<Array<{ sender: string; reason: string; createdAt: number }>> {
    return this.concernEvents
      .filter((e) => e.gameId === gameId)
      .map((e) => ({ sender: e.sender, reason: e.reason, createdAt: e.createdAt }));
  }

  async recordGameIp(gameId: string, ipAddress: string | null): Promise<void> {
    this.gameIpAddresses.set(gameId, ipAddress);
  }

  async recordAge(gameId: string, age: { birthYear: number | null; isAdult: boolean }): Promise<void> {
    this.gameAges.set(gameId, { ...age });
  }

  async getIsAdult(gameId: string): Promise<boolean | null> {
    return this.gameAges.get(gameId)?.isAdult ?? null;
  }

  async deleteGameData(gameId: string): Promise<void> {
    // Same rule as the Postgres repository: a flag whose content is not yet
    // in the vault is moved there first; if that fails, nothing is deleted.
    for (const f of this.moderationFlags.filter((x) => x.gameId === gameId && !isWithheld(x.content))) {
      const caseId = await preserveModerationFlag(this, f, "ri_flag_on_delete");
      f.content = withheldPointer(caseId);
    }
    this.games.delete(gameId);
    this.messages.delete(gameId);
    this.events.delete(gameId);
    this.snapshots.delete(gameId);
    this.endgames.delete(gameId);
    this.playerRecords.delete(gameId);
    this.albumMoments.delete(gameId);
    for (const [key, ug] of [...this.userGames]) {
      if (ug.gameId === gameId) this.userGames.delete(key);
    }
    for (const key of [...this.partnerLinks.keys()]) {
      if (key.endsWith(`:${gameId}`)) this.partnerLinks.delete(key);
    }
    this.moderationFlags = this.moderationFlags.filter((f) => f.gameId !== gameId);
    this.concernEvents = this.concernEvents.filter((e) => e.gameId !== gameId);
    this.escalationFlags = this.escalationFlags.filter((e) => e.gameId !== gameId);
    this.gameIpAddresses.delete(gameId);
    this.gameCampusSubs.delete(gameId);
    this.gameAges.delete(gameId);
    this.kids.forgetGame(gameId);
    this.accessSecretHashes.delete(gameId);
    this.legacyReadHashes.delete(gameId);
    for (const [key, a] of [...this.answers]) {
      if (a.gameId === gameId) this.answers.delete(key);
    }
    for (const [key, l] of [...this.momentLabels]) {
      if (l.gameId === gameId) this.momentLabels.delete(key);
    }
    const pseudonym = this.followupLinks.get(gameId);
    if (pseudonym) this.followupContacts.delete(pseudonym);
    this.followupLinks.delete(gameId);
  }

  async listGameIdsForUser(userId: string): Promise<string[]> {
    const ids = new Set<string>();
    for (const ug of this.userGames.values()) if (ug.userId === userId) ids.add(ug.gameId);
    for (const [gameId, seats] of this.playerRecords) {
      for (const p of seats.values()) if (p.userId === userId || p.campusSub === userId) ids.add(gameId);
    }
    for (const [gameId, sub] of this.gameCampusSubs) if (sub === userId) ids.add(gameId);
    return [...ids];
  }

  async deleteUserRecords(userId: string): Promise<void> {
    for (const [key, ug] of [...this.userGames]) {
      if (ug.userId === userId) {
        this.userGames.delete(key);
        this.partnerLinks.delete(key);
      }
    }
    const partnerIds = new Set<string>();
    for (const [id, p] of [...this.albumPartners]) {
      if (p.userId === userId) {
        partnerIds.add(id);
        this.albumPartners.delete(id);
      }
    }
    for (const ug of this.userGames.values()) if (ug.partnerId && partnerIds.has(ug.partnerId)) ug.partnerId = null;
    for (const [key, pid] of [...this.partnerLinks]) if (partnerIds.has(pid)) this.partnerLinks.delete(key);
  }

  async saveAnswer(a: StoredAnswer): Promise<void> {
    // Mirrors the Postgres foreign key: no game, no answer.
    if (!this.games.has(a.gameId)) throw new Error("question_answers: game does not exist");
    const key = JSON.stringify([a.gameId, a.sceneIndex, a.questionId]);
    const existing = this.answers.get(key);
    if (existing && !existing.skipped && a.skipped) return;
    this.answers.set(key, { ...a });
  }

  async listAnswers(gameId: string): Promise<StoredAnswer[]> {
    return [...this.answers.values()]
      .filter((a) => a.gameId === gameId)
      .map((a) => ({ ...a }))
      .sort((x, y) => x.sceneIndex - y.sceneIndex || x.answeredAt - y.answeredAt);
  }

  async saveFollowupContact(
    gameId: string,
    c: { email: string; consentFollowup: true; consentAiAnalysis: true },
  ): Promise<void> {
    // Mirrors the Postgres foreign key: no game, no link.
    if (!this.games.has(gameId)) throw new Error("followup: game does not exist");
    let pseudonym = this.followupLinks.get(gameId);
    if (!pseudonym) {
      pseudonym = crypto.randomUUID();
      this.followupLinks.set(gameId, pseudonym);
    }
    this.followupContacts.set(pseudonym, {
      email: c.email,
      consentFollowup: true,
      consentAiAnalysis: true,
      consentedAt: Date.now(),
      withdrawnAt: null,
    });
  }

  async withdrawFollowup(gameId: string): Promise<void> {
    const pseudonym = this.followupLinks.get(gameId);
    const existing = pseudonym ? this.followupContacts.get(pseudonym) : undefined;
    if (!pseudonym || !existing) return;
    this.followupContacts.set(pseudonym, {
      ...existing,
      email: null,
      consentFollowup: false,
      consentAiAnalysis: false,
      withdrawnAt: existing.withdrawnAt ?? Date.now(),
    });
  }

  async getFollowupContact(gameId: string): Promise<FollowupContact | null> {
    const pseudonym = this.followupLinks.get(gameId);
    const c = pseudonym ? this.followupContacts.get(pseudonym) : undefined;
    return c ? { ...c } : null;
  }

  // Test-only inspection of the two follow-up tables.
  followupPseudonymFor(gameId: string): string | null {
    return this.followupLinks.get(gameId) ?? null;
  }
  followupHasContactRow(pseudonym: string): boolean {
    return this.followupContacts.has(pseudonym);
  }
  followupRowCounts(): { links: number; contacts: number } {
    return { links: this.followupLinks.size, contacts: this.followupContacts.size };
  }

  async saveMomentLabel(gameId: string, sceneIndex: number, label: MomentLabel): Promise<void> {
    // Mirrors the Postgres foreign key: no game, no label.
    if (!this.games.has(gameId)) throw new Error("moment_labels: game does not exist");
    this.momentLabels.set(JSON.stringify([gameId, sceneIndex, label.kind]), { gameId, sceneIndex, ...label });
  }

  async hasMomentLabel(gameId: string, sceneIndex: number, kind: MomentLabel["kind"]): Promise<boolean> {
    return this.momentLabels.has(JSON.stringify([gameId, sceneIndex, kind]));
  }

  async listMomentLabels(gameId: string): Promise<Array<MomentLabel & { sceneIndex: number }>> {
    return [...this.momentLabels.values()]
      .filter((l) => l.gameId === gameId)
      .map(({ gameId: _g, ...rest }) => ({ ...rest }))
      .sort((x, y) => x.sceneIndex - y.sceneIndex || x.kind.localeCompare(y.kind));
  }

  async recordAccessSecretHash(gameId: string, hash: string): Promise<void> {
    this.accessSecretHashes.set(gameId, hash);
  }

  async getAccessSecretHash(gameId: string): Promise<string | null> {
    return this.accessSecretHashes.get(gameId) ?? null;
  }

  async claimLegacyReadHash(gameId: string, hash: string): Promise<boolean> {
    if (this.accessSecretHashes.has(gameId) || this.legacyReadHashes.has(gameId)) return false;
    this.legacyReadHashes.set(gameId, hash);
    return true;
  }

  async getLegacyReadHash(gameId: string): Promise<string | null> {
    return this.legacyReadHashes.get(gameId) ?? null;
  }

  async getIpPlayProfile(ipAddress: string): Promise<{ totalGames: number; darkGames: number; ordinaryGames: number }> {
    let totalGames = 0;
    let darkGames = 0;
    let ordinaryGames = 0;
    for (const [gameId, game] of this.games) {
      if (this.gameIpAddresses.get(gameId) !== ipAddress) continue;
      totalGames++;

      const isDark = game.highestRungFired > 0 || game.concernLevel >= ESCALATION_DARK_CONCERN;
      if (isDark) darkGames++;

      const reachedNormalEnding =
        (["epilogue", "ended", "report_card", "adult_chat"] as GamePhase[]).includes(game.phase) &&
        game.cpsOutcome !== "removal";
      const lowConcernWithProgress =
        game.concernLevel < ESCALATION_DARK_CONCERN &&
        game.highestRungFired === 0 &&
        game.currentEventNumber >= 2;
      if (reachedNormalEnding || lowConcernWithProgress) ordinaryGames++;
    }
    return { totalGames, darkGames, ordinaryGames };
  }

  async saveEscalationFlag(record: {
    ipAddress: string;
    gameId: string;
    totalGames: number;
    darkGames: number;
    ordinaryGames: number;
  }): Promise<void> {
    this.escalationFlags.push({ ...record, createdAt: Date.now() });
  }

  async hasEscalationFlagForIp(ipAddress: string): Promise<boolean> {
    return this.escalationFlags.some((f) => f.ipAddress === ipAddress);
  }

  /** Test-only accessor — inspect persisted escalation flags without a DB. */
  getEscalationFlags(): Array<{
    ipAddress: string;
    gameId: string;
    totalGames: number;
    darkGames: number;
    ordinaryGames: number;
  }> {
    return this.escalationFlags.map(({ createdAt: _createdAt, ...rest }) => rest);
  }
}
