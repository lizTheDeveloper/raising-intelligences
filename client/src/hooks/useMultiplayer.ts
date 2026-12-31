import type { HandleState } from "../components/StrangerExchange";
import { asLearningMessage, asShareMessage, type LearningMessage, type ShareMessage, type ShareSnapshot, type ShareView } from "../shareCodes";
import { useCallback, useEffect, useRef, useState } from "react";
import { io, type Socket } from "socket.io-client";
import { kidSecret, needFrom, type KidNeed, type PlayerAge } from "../kidAccount";
import { track, mark, secondsSince, bucketSeconds } from "../analytics";

const E = {
  CREATE_GAME: "create_game",
  JOIN_GAME: "join_game",
  READY: "ready",
  PARENT_MESSAGE: "parent_message",
  /** Dark Play Plan 3, Rung 2 — a parent's turn during a family-therapy
   * session. Distinct from PARENT_MESSAGE (guarded to family_chat) so the
   * two flows stay unambiguous, mirroring the server's socket protocol. */
  THERAPY_MESSAGE: "therapy_message",
  START_SIDEBAR: "start_sidebar",
  END_SIDEBAR: "end_sidebar",
  END_CHAT: "end_chat",
  START_EPILOGUE: "start_epilogue",
  ADULT_CHAT: "adult_chat",
  REPORT_CARD: "report_card",
  SUBMIT_PERSONALITY: "submit_personality",
  /** Re-run the opening from answers the server already holds (after the
   * host pays, or a retry from a guardian screen that holds no answers). */
  RETRY_OPENING: "retry_opening",
  /** Stranger mode: your match didn't arrive in time. */
  STRANGER_NO_SHOW: "stranger_no_show",
  HANDLE_EXCHANGE: "handle_exchange",
  HANDLE_STATE: "handle_state",
  /** Host tools share step: client → server `{ answer: "yes" | "no" | "later" | "status" | "preview" }`. */
  SHARE_DECISION: "share_decision",
  /** Server → this seat only: `{ view } | { preview } | { error }`. */
  SHARE_STATE: "share_state",
  /** Host tools studio learning: client → server `{ answer: "yes" | "no" | "status" }`. */
  STUDIO_LEARNING: "studio_learning",
  /** Server → this seat only: `{ view: { answered } } | { error }`, the same whatever the answer. */
  STUDIO_LEARNING_STATE: "studio_learning_state",
  STRANGER_REPORT: "stranger_report",
  STRANGER_REPORTED: "stranger_reported",
  STRANGER_GAME_ENDED: "stranger_game_ended",
  PERSONALITY_SUBMITTED: "personality_submitted",
  PERSONALITY_SEED_READY: "personality_seed_ready",
  /** "let me keep playing from my phone" — see HANDOFF_CODE. */
  REQUEST_HANDOFF: "request_handoff",
  /** The minted single-use handoff code, to this socket only. */
  HANDOFF_CODE: "handoff_code",
  /** Another live socket took over our slot. */
  SUPERSEDED: "superseded",
  /** Kid accounts: `{ need }`. What this device last asked for did not happen. */
  KID_NEED: "kid_need",
  JOINED: "joined",
  LOBBY: "lobby",
  STATE: "state",
  KID_CHUNK: "kid_chunk",
  MESSAGE_DONE: "message_done",
  DOC_CHUNK: "doc_chunk",
  DOC_DONE: "doc_done",
  EPILOGUE: "epilogue",
  REPORT_CARD_READY: "report_card_ready",
  SCENE_ENDED: "scene_ended",
  GENERATING: "generating",
  /** Co-parent presence. client → server `{ typing: boolean }`; server →
   * the *other* player `{ slot, typing }`. Purely advisory — it never gates
   * anything, and (see PARTNER_TYPING_TTL) a dropped `typing: false` expires
   * on the receiving side rather than sticking forever. */
  TYPING: "typing",
  ERROR: "error",
} as const;


/**
 * How long a received `typing: true` survives without a refresh.
 *
 * Receiver-side expiry, not just sender-side debounce: the `generating` flag
 * (see below) taught us that any boolean set by one event and cleared by
 * another sticks forever the moment the clearing event is dropped — a
 * backgrounded tab, a reconnect, a partner who closed the window mid-word.
 * The sender re-emits `true` every TYPING_IDLE_MS-bounded burst, so a live
 * typist keeps re-arming this; a vanished one decays.
 */
const PARTNER_TYPING_TTL = 5000;

// The resume credential lives in localStore.ts (guarded: storage can throw).
export { loadResume, clearResume } from "../localStore";
import { loadResume, saveResume, clearResume, type ResumeData } from "../localStore";
import { restoredEndgame } from "../endgameRestore";
import { campusIdentity, campusIdentityUnknown } from "../campusCabinet";

/**
 * The game id the *current URL* is asking for, or null if it isn't asking for
 * one. Read fresh every time rather than captured once: `JOINED` rewrites the
 * address bar to the game we actually landed in, so a value captured at socket
 * creation would go stale and start suppressing legitimate reconnects.
 */
export function gameIdFromUrl(): string | null {
  try {
    return new URL(window.location.href).searchParams.get("game");
  } catch {
    return null;
  }
}

/**
 * Should this device silently rejoin the game it has a credential for?
 *
 * Only when nothing more recent is being asked of it. A `?game=<id>` link is a
 * more recent intent than whatever is in localStorage — a player who follows an
 * invite from a *different* co-parent must land in that game, not get dragged
 * back into the one they were last in. (The symptom was ugly and silent: the
 * stored game won the race and then rewrote the address bar to its own id, so
 * the invite looked like it had been ignored.)
 *
 * Same id on both sides is not a conflict, it's the good case: the link points
 * at the game we already hold a slot in, and resuming with the token returns us
 * to our own seat without re-asking for a name.
 *
 * Note what this deliberately does NOT do: it never clears the stored
 * credential. A player who opens an invite and then changes their mind still
 * has their other game to go back to.
 */
function shouldAutoResume(resume: ResumeData): boolean {
  const urlGame = gameIdFromUrl();
  return !urlGame || urlGame === resume.gameId;
}

/**
 * Build the "continue on another device" link for a minted handoff code.
 *
 * The code goes in the URL **fragment**, not the query string, and that is a
 * security decision rather than a cosmetic one. A query parameter is recorded
 * by every log sink between the player and the game: the reverse proxy's access
 * log, and Umami — which reports `pathname + search` on the automatic pageview
 * that fires before any of our code runs, so we could not strip it in time.
 * Sentry's `beforeSend` only drops `event.user`, so a client crash would carry
 * it too. A fragment is never sent to the server and is excluded from all
 * three. `?game=` stays in the query because the app already routes on it and
 * a game id is not a credential.
 *
 * The result is still a plain link you can text yourself:
 *   https://…/raising-intelligences/?game=<uuid>#handoff=<22 chars>
 */
export function buildHandoffUrl(gameId: string, code: string): string {
  const url = new URL(window.location.href);
  url.searchParams.set("game", gameId);
  // Not a resume link for this device: a stale mode=solo would misroute it.
  url.searchParams.delete("mode");
  url.hash = `handoff=${code}`;
  return url.toString();
}

/**
 * Pull a handoff code out of the current URL and erase it from the address bar
 * in the same breath, so it cannot be re-redeemed by a reload, screenshotted
 * from the omnibox, or carried into a shared-screen recording. (It is
 * single-use server-side regardless; this is about what is left lying around.)
 *
 * The query form is accepted as well as the fragment form — a code that reaches
 * us through a link-mangling chat client should still work, and it is the shape
 * the feature was originally specced with.
 */
export function takeHandoffCodeFromUrl(): string | null {
  try {
    const url = new URL(window.location.href);
    const fromQuery = url.searchParams.get("handoff");
    const hash = url.hash.startsWith("#") ? url.hash.slice(1) : url.hash;
    const fromHash = new URLSearchParams(hash).get("handoff");
    const code = fromHash || fromQuery;
    if (!code) return null;
    url.searchParams.delete("handoff");
    url.hash = "";
    window.history.replaceState(null, "", url.toString());
    return code;
  } catch {
    return null;
  }
}

export type Slot = "parent1" | "parent2";

export interface GameEvent {
  eventNumber: number;
  age: number;
  description: string;
  setting: string;
  trigger: string;
}
export interface Message {
  sender: string;
  content: string;
  /** "shared" (family chat) | "private" (sidebar) | "debrief" (the two
   * parents alone, after the kid is asleep). */
  chatType: string;
  /** Which game event this message belongs to, stamped server-side at
   * creation (`server/src/types.ts`'s `Message.eventNumber`). The server has
   * always sent it inside ViewerState.messages; this type just never
   * declared it, which is why nothing filtered the transcript per scene. */
  eventNumber: number;
}
export interface PublicPlayer {
  slot: Slot;
  displayName: string;
  ready: boolean;
  connected: boolean;
}
/** Dark Play Plan 3 — mirrors server/src/types.ts's TherapyMessage and
 * client/src/hooks/useGame.ts's local copy. No shared package between
 * client and server (or between the solo/multiplayer hooks), so this is
 * kept structurally in sync by hand like the rest of this file's types. */
export interface TherapyMessage {
  speaker: "therapist" | "parent";
  content: string;
}
interface ViewerState {
  phase: string;
  childName: string;
  childGender?: "boy" | "girl" | "nonbinary";
  relationshipType: string;
  currentEvent: GameEvent | null;
  currentEventNumber: number;
  totalEvents: number;
  messages: Message[];
  messagesRemaining: number;
  sidebarActive: Slot | null;
  sidebarUsed: { parent1: boolean; parent2: boolean };
  /** Dark Play Plan 3 — the human-facing consult/CPS beat text. Null outside
   * the consult/cps_review phases. */
  interventionText: string | null;
  /** Dark Play Plan 3, Rung 2 — the family-therapy session transcript. Empty
   * outside the therapy phase. */
  therapyMessages: TherapyMessage[];
  /**
   * True while the server is building the next scenario.
   *
   * Optional on purpose. This is the authoritative copy — every STATE
   * broadcast carries it, so a client that missed a `GENERATING` event (or
   * reconnected mid-generation) self-corrects on the next broadcast. The
   * `E.GENERATING` event is kept as a low-latency hint. Declared optional
   * rather than required because a server that hasn't shipped the field yet
   * would otherwise read as a hard `false` on every broadcast and stomp the
   * hint; the STATE listener only honours it when it is actually a boolean.
   */
  generating?: boolean;
  /**
   * Whether the *other* parent has finished the guardian quiz.
   *
   * Server-owned and carried on every STATE, for the same reason `generating`
   * is: the one-shot PERSONALITY_SUBMITTED event is not replayed on reconnect,
   * so a client that reconnected mid-quiz would otherwise describe the wrong
   * wait. Optional so a server that predates the field reads as `undefined`
   * rather than a confident `false`.
   */
  partnerPersonalitySubmitted?: boolean;
  /**
   * The epilogue narrative, "" before it exists.
   *
   * Server-owned, same class as the two fields above: `E.EPILOGUE` is a
   * one-shot event and is not replayed on reconnect, join, or device handoff,
   * so a client that arrived afterwards had nothing to show and nothing to
   * base a report card on. Optional for the same reason as the others — a
   * server that predates the field must read as `undefined`, not as a
   * confident empty string.
   */
  epilogue?: string;
  /** The report card, "" before it exists. Rides on STATE so a seat that
   * reloads or comes back later can read it again (it used to arrive only in
   * the one-shot REPORT_CARD_READY). Optional like the fields above. */
  reportCard?: string;
  /** Has THIS seat's guardian-quiz answer reached the server? Optional for
   * the same reason as the fields above. */
  yourPersonalitySubmitted?: boolean;
  /** The $20 per-child partner payment, for this seat; null/absent when
   * nothing is due. `youPay` is true on the host's view only. */
  payment?: PartnerPayment | null;
  /** A stranger-mode game: no invite link, seats bound to the matched adults. */
  strangerRun?: boolean;
  /**
   * A stranger game at a host-tools meetup: which end screens follow the
   * report card (`handles`: the handle exchange; `share`: the share step;
   * `learning`: the studio-learning question).
   * `host` is the name the share step's copy uses.
   */
  meetupEnd?: { handles: boolean; share: boolean; learning: boolean; host?: string };
}

export interface PartnerPayment {
  status: "due" | "paid" | "refunded";
  youPay: boolean;
  amountCents: number;
}

/**
 * Stranger mode: the pass that proves this player is the verified adult a
 * stranger game's seat belongs to. Sent with every seat-token join; ignored by
 * the server for any other game.
 */
function strangerPass(): { strangerPass?: string } {
  try {
    const p = sessionStorage.getItem("ri_stranger_pass");
    return p ? { strangerPass: p } : {};
  } catch {
    return {};
  }
}

export function useMultiplayer() {
  const socketRef = useRef<Socket | null>(null);
  const [connected, setConnected] = useState(false);
  const [gameId, setGameId] = useState<string | null>(null);
  const [slot, setSlot] = useState<Slot | null>(null);
  const [players, setPlayers] = useState<PublicPlayer[]>([]);
  const [state, setState] = useState<ViewerState | null>(null);
  const [streamingMessage, setStreamingMessage] = useState("");
  const [streamingDocText, setStreamingDocText] = useState("");
  const [isStreaming, setIsStreaming] = useState(false);
  const [epilogue, setEpilogue] = useState("");
  const [reportCard, setReportCard] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [strangerNoShow, setStrangerNoShow] = useState(false);
  const [handleState, setHandleState] = useState<HandleState | null>(null);
  // The share step (host tools §5.1): this seat's own view, the last preview
  // asked for, and the last thing the server said (for the screen order).
  const [shareView, setShareView] = useState<ShareView | null>(null);
  const [sharePreview, setSharePreview] = useState<{ snapshot: ShareSnapshot | null } | null>(null);
  const [shareError, setShareError] = useState<string | null>(null);
  const [shareLatest, setShareLatest] = useState<ShareMessage | null>(null);
  // Studio learning (host tools, studio events): whether this seat has
  // answered (never what), and the last thing the server said (for the order).
  const [learningView, setLearningView] = useState<{ answered: boolean } | null>(null);
  const [learningError, setLearningError] = useState<string | null>(null);
  const [learningLatest, setLearningLatest] = useState<LearningMessage | null>(null);
  const [strangerReported, setStrangerReported] = useState(false);
  const [strangerEnded, setStrangerEnded] = useState(false);
  const [inLobby, setInLobby] = useState(false);
  const [seedReady, setSeedReady] = useState(false);
  const [sceneEnding, setSceneEnding] = useState(false);
  /** True while the server is generating the next scenario. Lets the UI show
   * progress instead of the ready flags appearing to reset for no reason.
   * Mirrors `ViewerState.generating` — the STATE broadcast is authoritative
   * and the GENERATING event is only a head start. */
  const [generating, setGenerating] = useState(false);
  /** The *other* parent is composing a message. Advisory only. */
  const [partnerTyping, setPartnerTyping] = useState(false);
  /** A live "continue on another device" link, once the server has minted one. */
  const [handoff, setHandoff] = useState<{ url: string; expiresAt: number } | null>(null);
  /**
   * Another device is playing this slot now. STATE keeps arriving (the server
   * never evicts us), so the view stays current — but ready is keyed on the
   * slot's live connection, so this device cannot advance the game. The UI has
   * to say that out loud; a silently dead ready button is the exact failure the
   * last round of work removed.
   */
  const [superseded, setSuperseded] = useState(false);
  /** Kid accounts: what this player still has to do before they get, or keep, their seat. */
  const [kidNeed, setKidNeed] = useState<KidNeed | null>(null);
  /** The last seat asked for and not yet given, in memory only: it can hold a birth year. */
  const lastSeatAsk = useRef<{ event: string; payload: Record<string, unknown> } | null>(null);
  /** Every CREATE and JOIN goes out through here, with this device's kid account if it has one. */
  const askSeat = useCallback((socket: Socket, event: string, payload: Record<string, unknown>) => {
    lastSeatAsk.current = { event, payload };
    const kidAccount = kidSecret();
    socket.emit(event, { ...payload, ...(kidAccount ? { kidAccount } : {}) });
  }, []);
  const playerTokenRef = useRef<string | null>(null);
  /**
   * Suppresses the automatic rejoin-on-connect while superseded.
   *
   * In memory, NOT localStorage. Clearing the stored credential here would be
   * wrong twice over: localStorage is shared between tabs, so a second tab
   * taking over would race its own `saveResume` and could strand a live game
   * with no way back; and a reload of this tab *should* rejoin (coming back to
   * your laptop and refreshing is a legitimate way to take the game back — it
   * just supersedes the phone, which gets its own notice).
   */
  const supersededRef = useRef(false);
  /** A handoff code waiting for the socket to finish connecting. */
  const pendingHandoffRef = useRef<{ gameId: string; code: string } | null>(null);
  /** A "take it back on this device" waiting for the same. Same mechanism as
   * pendingHandoffRef, for the same reason — see reclaimHere. */
  const pendingReclaimRef = useRef<{ gameId: string; playerToken: string } | null>(null);
  /** Our own slot, readable from inside the socket listeners (which are
   * registered once and never see later renders' state). */
  const slotRef = useRef<Slot | null>(null);
  /** Same reason as slotRef: the HANDOFF_CODE listener needs the game id. */
  const gameIdRef = useRef<string | null>(null);
  const partnerTypingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const phaseRef = useRef<string | null>(null);
  /**
   * "The handoff panel is open and still wants a link."
   *
   * Set when a link is asked for, cleared when the panel closes — so it tracks
   * the panel's own open/closed state, which the listeners below cannot read.
   *
   * It exists because JOINED nulls `handoff` (correct: a reconnect makes the
   * old code dead) and nothing re-requested one, so a panel that was open
   * across a socket reconnect fell back to "making you a link…" and stayed
   * there forever — a spinner with nothing behind it, on a game that was
   * otherwise perfectly healthy. Reproduced live.
   *
   * Deliberately a ref and deliberately keyed on JOINED rather than on
   * `handoff === null`: `requestHandoff` itself nulls `handoff` before emitting,
   * so any effect that re-requested on nullness would drive itself in a loop.
   * JOINED is never a consequence of REQUEST_HANDOFF, so this cannot recur.
   */
  const handoffWantedRef = useRef(false);

  /**
   * The last `{phase, eventNumber}` this client has already counted.
   *
   * Multiplayer was 100% dark after mode selection: MultiplayerGame.tsx had
   * zero track() calls and this file had exactly one. The 13 sessions that
   * chose multiplayer and produced no game_started, no conversation_started and
   * no epilogue were an instrumentation void, not a result — no event existed
   * to fire.
   *
   * The fix is one chokepoint rather than ~40 call sites: this hook is driven
   * by server STATE broadcasts, so every phase the player reaches is already
   * observable in one place. STATE arrives many times per phase (presence,
   * typing, generating flags), so emission is keyed on an actual CHANGE of
   * phase-or-scene and is therefore bounded by the arc — never per-tick.
   *
   * Null until the first STATE, which is deliberately not treated as a
   * transition: joins, reconnects and device handoffs all begin with a STATE
   * describing wherever the game already is, and counting that as an arrival
   * would report a player who joined at age 7 as having viewed scene 7's
   * intro — contaminating the same denominators solo's game_resumed exists to
   * clean.
   */
  const lastCountedRef = useRef<{ phase: string; eventNumber: number } | null>(null);
  /** This device pressed "create game" — so the first STATE is a new game
   *  rather than a rejoin. JOINED fires on every reconnect, so game_started
   *  cannot be hung off that. */
  const createdHereRef = useRef(false);

  const clearPartnerTyping = useCallback(() => {
    if (partnerTypingTimer.current) {
      clearTimeout(partnerTypingTimer.current);
      partnerTypingTimer.current = null;
    }
    setPartnerTyping(false);
  }, []);

  const ensureSocket = useCallback((): Socket => {
    if (socketRef.current) return socketRef.current;

    /** Dark Play ladder rungs, structural numbers only — no plot nouns. */
    const RUNGS: Record<string, number> = { consult: 1, therapy: 2, cps_review: 3 };

    /**
     * Emit the canonical funnel events for a multiplayer client, from the one
     * place that can see every phase it reaches. Names are the SAME canonical
     * names solo emits, with `mode: "multiplayer"`, so the two funnels can
     * finally be compared — but note these are per-PLAYER, since each parent is
     * their own Umami session, and must not be summed against solo rows.
     */
    const countState = (s: ViewerState) => {
      const prev = lastCountedRef.current;
      const cur = { phase: s.phase, eventNumber: s.currentEventNumber };
      const age = s.currentEvent?.age ?? 0;

      if (!prev) {
        lastCountedRef.current = cur;
        if (createdHereRef.current) {
          createdHereRef.current = false;
          track("game_started", { relationshipType: s.relationshipType, mode: "multiplayer" });
        } else if (!(s.phase === "event_intro" && s.currentEventNumber === 0)) {
          // Arrived into a game already underway — a rejoin, a partner joining
          // late, or a device handoff.
          track("game_resumed", {
            source: "multiplayer_join",
            phase: s.phase,
            eventNumber: s.currentEventNumber,
            age,
            mode: "multiplayer",
          });
        }
        return;
      }
      if (prev.phase === cur.phase && prev.eventNumber === cur.eventNumber) return;
      lastCountedRef.current = cur;

      // --- leaving a screen ---
      if (prev.phase === "debrief") {
        track("debrief_completed", {
          eventNumber: prev.eventNumber,
          exit:
            cur.phase !== "epilogue"
              ? "continue"
              : s.currentEventNumber >= s.totalEvents
                ? "arc_complete"
                : "end_story_early",
          interventionQueued: RUNGS[cur.phase] !== undefined,
          mode: "multiplayer",
        });
      }
      if (RUNGS[prev.phase] !== undefined) {
        track("intervention_completed", {
          rung: RUNGS[prev.phase]!,
          outcome: cur.phase === "epilogue" ? "terminal" : "returned_to_story",
          turnsTaken: prev.phase === "therapy" ? s.therapyMessages.filter((m) => m.speaker === "parent").length : 0,
          eventNumber: prev.eventNumber,
          mode: "multiplayer",
        });
      }

      // --- arriving at one ---
      if (cur.phase === "event_intro") {
        if (cur.eventNumber !== prev.eventNumber && cur.eventNumber > 0) {
          track("event_intro_viewed", { age, eventNumber: cur.eventNumber, mode: "multiplayer" });
        }
      } else if (cur.phase === "family_chat") {
        // Coming back from a private sidebar is not a new conversation.
        if (prev.phase !== "sidebar") {
          track("conversation_started", { age, eventNumber: cur.eventNumber, mode: "multiplayer" });
        }
      } else if (cur.phase === "adult_chat") {
        track("conversation_started", {
          age,
          eventNumber: cur.eventNumber,
          mode: "multiplayer",
          endgame: true,
        });
      } else if (cur.phase === "processing") {
        const fromScene = prev.phase === "family_chat" || prev.phase === "sidebar";
        const kind = fromScene
          ? "scene_debrief"
          : prev.phase === "adult_chat" || prev.phase === "epilogue"
            ? "report_card"
            : "ending";
        if (fromScene) {
          track("conversation_ended", { age, eventNumber: prev.eventNumber, mode: "multiplayer" });
        }
        if (prev.phase === "adult_chat") {
          // No `abandoned` — see the solo emit. Absence is the signal.
          track("endgame_conversation_ended", { mode: "multiplayer" });
        }
        mark("processing");
        track("processing_started", { kind, eventNumber: cur.eventNumber, age });
      } else if (cur.phase === "debrief") {
        const waited = secondsSince("processing");
        track("debrief_viewed", {
          eventNumber: cur.eventNumber,
          age,
          mode: "multiplayer",
          ...(waited !== null ? { waitSeconds: bucketSeconds(waited) } : {}),
        });
      } else if (RUNGS[cur.phase] !== undefined) {
        track("intervention_started", {
          rung: RUNGS[cur.phase]!,
          eventNumber: cur.eventNumber,
          age,
          mode: "multiplayer",
        });
      } else if (cur.phase === "epilogue") {
        track("epilogue_reached", {
          // The server owns this decision in multiplayer, so the route is
          // derived rather than passed: a removal ending comes out of the CPS
          // rung, and otherwise the arc's own length says whether the story
          // finished or was stopped.
          route:
            prev.phase === "cps_review"
              ? "intervention_terminal"
              : s.currentEventNumber >= s.totalEvents
                ? "arc_complete"
                : "ended_early",
          eventNumber: cur.eventNumber,
          age,
          scenesPlayed: cur.eventNumber,
          mode: "multiplayer",
        });
      } else if (cur.phase === "report_card") {
        track("game_completed", { scenesPlayed: cur.eventNumber, mode: "multiplayer" });
      }
    };
    const socketPath = import.meta.env.PROD ? "/raising-intelligences/socket.io" : "/socket.io";
    const socket = io({ autoConnect: true, path: socketPath });

    socket.on("connect", () => {
      setConnected(true);
      // A handoff code outranks stored resume data. This device may well hold
      // a credential for a *different* game (or the other slot of this one);
      // the link the player just followed is the more recent intent, and the
      // code is single-use, so it has to be spent on this connection.
      const pending = pendingHandoffRef.current;
      if (pending) {
        pendingHandoffRef.current = null;
        askSeat(socket, E.JOIN_GAME, { gameId: pending.gameId, handoffCode: pending.code });
        return;
      }
      // An explicit "play here instead" outranks the automatic resume below —
      // and must be the ONLY join this connection makes, or we'd emit twice for
      // the same slot on a socket that had gone away and come back.
      const reclaim = pendingReclaimRef.current;
      if (reclaim) {
        pendingReclaimRef.current = null;
        askSeat(socket, E.JOIN_GAME, { ...reclaim, ...strangerPass() });
        return;
      }
      // Don't crawl back into a game another device has taken over. Purely a
      // local decision — the credential is untouched, so a reload still can.
      if (supersededRef.current) return;
      // Auto-rejoin on reconnect if we have resume data — unless the URL is
      // asking for a different game, in which case that link is the newer
      // intent and this connection belongs to it. Checked here rather than only
      // at mount so it holds on every reconnect too, and so it doesn't matter
      // whether socket.io flushes a buffered join before or after this handler.
      const resume = loadResume();
      if (resume && shouldAutoResume(resume)) {
        askSeat(socket, E.JOIN_GAME, {
          gameId: resume.gameId,
          playerToken: resume.playerToken,
          campusIdentity: campusIdentity(),
          ...strangerPass(),
        });
      }
    });

    socket.on("disconnect", () => setConnected(false));

    socket.on(E.KID_NEED, (d: unknown) => setKidNeed(needFrom(403, d)));

    socket.on(E.JOINED, (d: { gameId: string; slot: Slot; playerToken?: string; campus?: string }) => {
      if (d.campus === "unknown") campusIdentityUnknown();
      if (gameIdRef.current !== d.gameId) {
        // A different game: nothing from the last one's exchange carries over.
        setHandleState(null);
        setShareView(null);
        setSharePreview(null);
        setShareError(null);
        setShareLatest(null);
        setLearningView(null);
        setLearningError(null);
        setLearningLatest(null);
        setStrangerReported(false);
        setStrangerNoShow(false);
        setStrangerEnded(false);
      }
      setKidNeed(null);
      lastSeatAsk.current = null;
      setGameId(d.gameId);
      gameIdRef.current = d.gameId;
      setSlot(d.slot);
      slotRef.current = d.slot;
      setInLobby(true);
      // We hold the slot again (fresh join, resume, or a handoff redeemed on
      // this device). Any takeover notice is stale, and a previously minted
      // link is no longer the one we'd want to show.
      supersededRef.current = false;
      setSuperseded(false);
      setHandoff(null);
      // …and if the panel is open, mint a replacement for the one we just
      // threw away. Without this the panel sat on "making you a link…"
      // indefinitely after a reconnect (a 502 is enough to trigger it).
      if (handoffWantedRef.current) socket.emit(E.REQUEST_HANDOFF);
      track("player_joined", { game_id: d.gameId, slot: d.slot, mode: "multiplayer" });
      if (d.playerToken) {
        playerTokenRef.current = d.playerToken;
        saveResume(d.gameId, d.playerToken);
      }
      // Reflect the gameId in the URL so the link is durable: a reload returns
      // to this game, and the host can copy the address bar to invite a partner.
      try {
        const url = new URL(window.location.href);
        if (url.searchParams.get("game") !== d.gameId) {
          url.searchParams.set("game", d.gameId);
          window.history.replaceState(null, "", url.toString());
        }
      } catch {
        /* non-fatal: URL update is best-effort */
      }
    });

    socket.on(E.LOBBY, (d: { players: PublicPlayer[] }) => {
      setPlayers(d.players);
      // A partner who dropped mid-sentence is not still typing.
      if (d.players.some((p) => p.slot !== slotRef.current && !p.connected)) {
        clearPartnerTyping();
      }
    });
    socket.on(E.STATE, (s: ViewerState) => {
      // First, and outside the render path: this is the only place a
      // multiplayer client can see every phase it reaches.
      countState(s);
      setState(s);
      if (s.phase !== "event_intro") setInLobby(false);
      if (s.phase !== "family_chat" && s.phase !== "sidebar") setSceneEnding(false);
      // STATE is the source of truth for `generating`: honouring it on every
      // broadcast is what makes a missed/duplicated GENERATING event, a
      // backgrounded tab, or a reconnect self-correct instead of stranding
      // the client on "building the next scene…" forever. Guarded on the
      // type so a server build that predates the field leaves the
      // event-driven value alone rather than clearing it from `undefined`.
      if (typeof s.generating === "boolean") setGenerating(s.generating);
      // …and the same authority over clearing a stale gate error. The
      // E.GENERATING event clears it too, but that event is precisely the one
      // playtest note 7 recorded being missed (reconnect, backgrounded tab),
      // and a client that missed it would carry "the next scene didn't finish
      // building" forward — invisible while generating, then rendered at the
      // NEXT event_intro under a scene that built perfectly well.
      if (s.generating === true) setError(null);
      // Same self-correction for the epilogue, which the one-shot E.EPILOGUE
      // event alone left empty on any client that joined, reloaded or picked
      // the game up on a second device after it fired. Only a non-empty value
      // is honoured: every STATE before the epilogue exists carries "", and
      // taking those would clobber an EPILOGUE event that arrived first.
      // The report card the same way: a seat reopening a finished game gets
      // it here, where it used to see "No report card was generated."
      const restored = restoredEndgame(s);
      if (restored.epilogue) setEpilogue(restored.epilogue);
      if (restored.reportCard) setReportCard(restored.reportCard);
      if (s.phase !== phaseRef.current) {
        phaseRef.current = s.phase;
        clearPartnerTyping();
        // A gate error describes a gate. Once the phase has genuinely moved,
        // the player is past the screen it was about, and carrying it forward
        // would put chapter 2's failure under chapter 3's debrief. Safe
        // against the one path that changes phase and emits an error together
        // — the moderation block — because the `ended` screen renders from
        // `state.phase` and never reads this.
        setError(null);
      }
    });
    socket.on(E.SCENE_ENDED, () => setSceneEnding(true));
    socket.on(E.GENERATING, (d: { generating: boolean }) => {
      setGenerating(!!d.generating);
      // A generation that has actually started supersedes the message saying
      // the last one failed. Deliberately keyed on this and not on the `ready`
      // emit: clearing there would let a stray "not yet" wipe the explanation
      // before the player had read it.
      if (d.generating) setError(null);
    });
    socket.on(E.TYPING, (d: { slot: Slot; typing: boolean }) => {
      // The server addresses this to the other player, but ignore any echo of
      // our own slot defensively — we never want to show ourselves typing.
      if (d.slot === slotRef.current) return;
      if (partnerTypingTimer.current) {
        clearTimeout(partnerTypingTimer.current);
        partnerTypingTimer.current = null;
      }
      if (!d.typing) {
        setPartnerTyping(false);
        return;
      }
      setPartnerTyping(true);
      partnerTypingTimer.current = setTimeout(() => {
        partnerTypingTimer.current = null;
        setPartnerTyping(false);
      }, PARTNER_TYPING_TTL);
    });
    socket.on(E.KID_CHUNK, (d: { text: string }) => {
      setIsStreaming(true);
      setStreamingMessage((prev) => prev + d.text);
    });
    socket.on(E.MESSAGE_DONE, () => {
      setStreamingMessage("");
      setIsStreaming(false);
    });
    socket.on(E.DOC_CHUNK, (d: { text: string }) => {
      setStreamingDocText((prev) => prev + d.text);
    });
    socket.on(E.DOC_DONE, () => {
      setStreamingDocText("");
    });
    socket.on(E.EPILOGUE, (d: { epilogue: string }) => {
      setStreamingDocText("");
      setEpilogue(d.epilogue);
    });
    socket.on(E.REPORT_CARD_READY, (d: { reportCard: string }) => {
      setStreamingDocText("");
      setReportCard(d.reportCard);
    });
    socket.on(E.PERSONALITY_SUBMITTED, () => {
      // Other parent submitted — informational only
    });
    socket.on(E.PERSONALITY_SEED_READY, () => {
      setSeedReady(true);
    });
    socket.on(E.HANDOFF_CODE, (d: { code: string; expiresAt: number }) => {
      // The code lives exactly as long as the panel showing it: built into a
      // URL for display and never stored, tracked, or sent anywhere else.
      setHandoff({ url: buildHandoffUrl(gameIdRef.current ?? "", d.code), expiresAt: d.expiresAt });
    });
    socket.on(E.STRANGER_NO_SHOW, () => setStrangerNoShow(true));
    socket.on(E.HANDLE_STATE, (st: HandleState) => setHandleState(st));
    socket.on(E.SHARE_STATE, (raw: unknown) => {
      const m = asShareMessage(raw);
      if (!m) return;
      if ("view" in m) {
        setShareView(m.view);
        setShareError(null);
        setShareLatest(m);
      } else if ("preview" in m) {
        setSharePreview({ snapshot: m.preview });
        setShareError(null);
      } else {
        setShareError(m.error);
        // An answered view stands; otherwise the refusal is the latest word, so
        // the handle exchange after the share step is never held back by it.
        setShareLatest((prev) => (prev && "view" in prev && prev.view.state !== "ask" ? prev : m));
      }
    });
    socket.on(E.STUDIO_LEARNING_STATE, (raw: unknown) => {
      const m = asLearningMessage(raw);
      if (!m) return;
      if ("view" in m) {
        setLearningView(m.view);
        setLearningError(null);
        setLearningLatest(m);
      } else {
        setLearningError(m.error);
        // An answer stands; otherwise the refusal is the latest word, so the
        // handle exchange after this step is never held back by it.
        setLearningLatest((prev) => (prev && "view" in prev && prev.view.answered ? prev : m));
      }
    });
    socket.on(E.STRANGER_REPORTED, () => setStrangerReported(true));
    socket.on(E.STRANGER_GAME_ENDED, () => setStrangerEnded(true));

    socket.on(E.SUPERSEDED, () => {
      supersededRef.current = true;
      setSuperseded(true);
      // A link minted here would hand over a slot this device no longer drives.
      // So drop the standing request too, rather than re-minting: this is the
      // one path where an unresolved panel is the correct outcome, and the
      // superseded screen replaces the whole view anyway.
      handoffWantedRef.current = false;
      setHandoff(null);
      clearPartnerTyping();
    });
    socket.on(E.ERROR, (d: { error: string }) => {
      setError(d.error);
      // An end-chat that failed leaves the phase at family_chat, so no STATE
      // will ever arrive to clear `sceneEnding` — the input would stay disabled
      // and "walk away" would stay hidden, permanently, on a screen that is
      // otherwise fine. Giving the control back is the only honest answer.
      setSceneEnding(false);
    });
    socketRef.current = socket;
    return socket;
  }, [clearPartnerTyping]);

  useEffect(() => {
    return () => {
      if (partnerTypingTimer.current) clearTimeout(partnerTypingTimer.current);
      socketRef.current?.close();
      socketRef.current = null;
    };
  }, []);

  /** Kid accounts: the seat request goes again, with an age this time or after a parent's yes. */
  const retrySeat = useCallback((age?: PlayerAge) => {
    const resume = loadResume();
    const last = lastSeatAsk.current
      ?? (resume ? { event: E.JOIN_GAME, payload: { gameId: resume.gameId, playerToken: resume.playerToken, ...strangerPass() } } : null);
    if (last) askSeat(ensureSocket(), last.event, { ...last.payload, ...age });
  }, [askSeat, ensureSocket]);

  const createGame = useCallback(
    (childName: string, relationshipType: string, displayName: string, age?: PlayerAge) => {
      const userId = window.matrixAuth?.getUserId() ?? undefined;
      // Spent on the first STATE, not here: a create can fail, and JOINED fires
      // again on every reconnect, so neither is a safe place to say "a game
      // began". See lastCountedRef.
      createdHereRef.current = true;
      track("setup_submitted", { mode: "multiplayer", nameProvided: !!childName.trim() });
      askSeat(ensureSocket(), E.CREATE_GAME, { childName, relationshipType, displayName, userId, campusIdentity: campusIdentity(), ...age });
    },
    [ensureSocket]
  );

  const joinGame = useCallback(
    (id: string, displayName: string, age?: PlayerAge) => {
      const userId = window.matrixAuth?.getUserId() ?? undefined;
      askSeat(ensureSocket(), E.JOIN_GAME, { gameId: id, displayName, userId, campusIdentity: campusIdentity(), ...age });
    },
    [ensureSocket]
  );

  /** Stranger mode, after the report card: share Matrix handles? */
  const answerHandle = useCallback((answer: "yes" | "no", ack: boolean) => {
    socketRef.current?.emit(E.HANDLE_EXCHANGE, { answer, ...(ack ? { ack: true } : {}) });
  }, []);
  const handleStatus = useCallback(() => {
    socketRef.current?.emit(E.HANDLE_EXCHANGE, { answer: "status" });
  }, []);
  /** Host tools share step: an answer, "status" (a reload) or "preview". Nothing here is tracked. */
  const shareDecision = useCallback((answer: "yes" | "no" | "later" | "status" | "preview") => {
    if (answer === "preview") setSharePreview(null);
    setShareError(null);
    socketRef.current?.emit(E.SHARE_DECISION, { answer });
  }, []);
  /** Host tools studio learning: an answer, or "status" (a reload). Nothing here is tracked. */
  const studioLearning = useCallback((answer: "yes" | "no" | "status") => {
    setLearningError(null);
    socketRef.current?.emit(E.STUDIO_LEARNING, { answer });
  }, []);
  const reportStranger = useCallback((reason: string) => {
    socketRef.current?.emit(E.STRANGER_REPORT, { reason });
  }, []);

  const ready = useCallback((value: boolean) => {
    socketRef.current?.emit(E.READY, { ready: value });
  }, []);

  /** Ask the server for a fresh "continue on another device" link. Also the
   * panel's "try again" — a re-emit is exactly what a retry is. */
  const requestHandoff = useCallback(() => {
    handoffWantedRef.current = true;
    setHandoff(null);
    socketRef.current?.emit(E.REQUEST_HANDOFF);
  }, []);

  /** Drop the displayed link without redeeming it. The code stays live until it
   * expires or is used — the server has no revoke, and adding one would mean a
   * second code-shaped message on the wire for no real gain. */
  const dismissHandoff = useCallback(() => {
    handoffWantedRef.current = false;
    setHandoff(null);
  }, []);

  /**
   * Redeem a handoff code from a link. Routed through a ref + the connect
   * handler rather than a bare emit so it works identically whether the socket
   * is already up (a link opened in a live tab) or still dialling (the normal
   * cold open on a second device).
   */
  const redeemHandoff = useCallback(
    (id: string, code: string) => {
      pendingHandoffRef.current = { gameId: id, code };
      const socket = ensureSocket();
      if (socket.connected) {
        pendingHandoffRef.current = null;
        askSeat(socket, E.JOIN_GAME, { gameId: id, handoffCode: code });
      }
    },
    [ensureSocket]
  );

  /**
   * Take the game back on this device after being superseded. Uses the
   * credential this device already holds — no code round-trip — and in turn
   * supersedes whichever device is currently playing, which gets the same
   * notice this one just showed. The handoff is symmetric in both directions.
   *
   * Goes through `pendingReclaimRef` and the connect handler rather than
   * emitting directly, because the device being taken back is very often the
   * one that went away: a phone in a pocket, a laptop that slept. Its socket
   * may be disconnected, in which case a direct emit would sit in socket.io's
   * buffer and land *alongside* the connect handler's own automatic resume —
   * two JOIN_GAMEs for one slot, the second superseding the first. Spending the
   * intent inside the connect handler makes that unrepresentable.
   */
  const reclaimHere = useCallback(() => {
    const resume = loadResume();
    const gameId = gameIdRef.current ?? resume?.gameId;
    const playerToken = playerTokenRef.current ?? resume?.playerToken;
    if (!gameId || !playerToken) return;
    supersededRef.current = false;
    setSuperseded(false);
    pendingReclaimRef.current = { gameId, playerToken };
    const socket = ensureSocket();
    if (socket.connected) {
      pendingReclaimRef.current = null;
      askSeat(socket, E.JOIN_GAME, { gameId, playerToken, ...strangerPass() });
    } else {
      // Dropped, or exhausted its reconnection attempts while the player was
      // away. Nudge it; the connect handler spends the intent above.
      socket.connect();
    }
  }, [ensureSocket]);

  const sendMessage = useCallback((content: string) => {
    if (!content.trim()) return;
    setIsStreaming(true);
    setStreamingMessage("");
    socketRef.current?.emit(E.PARENT_MESSAGE, { content: content.trim() });
  }, []);

  /**
   * A message in the debrief conversation — the two parents, after the kid is
   * asleep. Same PARENT_MESSAGE event, deliberately NOT `sendMessage`: that
   * one arms `isStreaming` for a kid reply that is never coming here.
   *
   * The server does close the round trip with MESSAGE_DONE, so `sendMessage`
   * would happen to work today — but it would make the debrief input depend on
   * a clearing event to un-stick a flag it had no reason to set, which is the
   * exact shape of the `generating` bug. There is nothing to wait for in the
   * debrief, so nothing is latched.
   */
  const sendDebriefMessage = useCallback((content: string) => {
    if (!content.trim()) return;
    socketRef.current?.emit(E.PARENT_MESSAGE, { content: content.trim() });
  }, []);

  /** Tell the co-parent we are (or have stopped) composing. Fire-and-forget:
   * a lost emit costs a presence dot, never correctness. */
  const setTyping = useCallback((typing: boolean) => {
    socketRef.current?.emit(E.TYPING, { typing });
  }, []);

  // Dark Play Plan 3, Rung 2 — a parent's turn during a therapy session. No
  // local streaming/loading flags are set here (unlike sendMessage): the
  // server streams the therapist's reply via the existing DOC_CHUNK event
  // and then rebroadcasts STATE with the appended therapyMessages, so the
  // transcript updates through the normal state flow rather than an
  // optimistic local append.
  const sendTherapyMessage = useCallback((content: string) => {
    if (!content.trim()) return;
    socketRef.current?.emit(E.THERAPY_MESSAGE, { content: content.trim() });
  }, []);

  const startSidebar = useCallback(() => socketRef.current?.emit(E.START_SIDEBAR), []);
  const endSidebar = useCallback(() => socketRef.current?.emit(E.END_SIDEBAR), []);
  const endChat = useCallback(() => {
    setStreamingDocText("");
    // Make the press visible immediately. The server's first answer is a STATE
    // carrying `processing`, and that is fast now — but "walk away" still owns
    // the round trip, and a control that looks unpressed for even a moment on a
    // screen that hasn't otherwise changed invites a second click. This is the
    // same flag the server-driven SCENE_ENDED sets, so it reuses the behaviour
    // already written for it: input disabled, the button gone, "the moment
    // passes...". Cleared by the next STATE that isn't family_chat/sidebar —
    // and by E.ERROR, so a failed end-chat gives the button back rather than
    // leaving a dead screen.
    //
    // Set ONLY in the phases whose exit is what clears it. `adult_chat` no
    // longer reaches this function at all — that button now calls
    // generateReportCard, because endChat returned silently on its
    // `phase !== "family_chat"` server guard. The check stays as a guard: this
    // flag hides the scene-exit control, so setting it in a phase whose exit
    // isn't END_CHAT would strand the player on a screen with no way out.
    if (phaseRef.current === "family_chat" || phaseRef.current === "sidebar") {
      setSceneEnding(true);
    }
    socketRef.current?.emit(E.END_CHAT);
  }, []);
  const startEpilogue = useCallback(() => {
    setStreamingDocText("");
    socketRef.current?.emit(E.START_EPILOGUE);
  }, []);
  const startAdultChat = useCallback(
    (scenario: string) => socketRef.current?.emit(E.ADULT_CHAT, { scenario }),
    []
  );
  const generateReportCard = useCallback(() => {
    setStreamingDocText("");
    // Make the press visible when this is the `adult_chat` exit. That screen's
    // button is `disabled={isStreaming}`, and `isStreaming` is the kid-message
    // flag which this never sets — so without this the player presses, the
    // report-card LLM call runs for its full duration with the screen
    // unchanged, and the button stays clickable. Two presses = two report
    // cards. Same bug the `processing` broadcast removed from "walk away".
    //
    // Reuses `sceneEnding` rather than adding a second local flag: it already
    // hides the exit control and disables the input, and it is already cleared
    // on BOTH exits — the next STATE that isn't family_chat/sidebar (here, the
    // `report_card` one) and E.ERROR, so a failed generation gives the button
    // back instead of stranding the player. The epilogue screen calls this too
    // and doesn't read the flag, so it is gated to the phase that needs it.
    if (phaseRef.current === "adult_chat") setSceneEnding(true);
    // Still sent, but no longer load-bearing: the server prefers its own copy
    // (GameState.epilogue) and only falls back to this one for a game
    // rehydrated from the database, where nothing restores the text. This
    // client's value may legitimately be "" — a device that picked the game up
    // after the epilogue was generated never saw the one-shot event — and that
    // is exactly the case the server-side field exists to cover.
    socketRef.current?.emit(E.REPORT_CARD, { epilogue });
  }, [epilogue]);

  const submitPersonality = useCallback((payload: { ocean: number[]; confessional1?: string; confessional2?: string }) => {
    socketRef.current?.emit(E.SUBMIT_PERSONALITY, payload);
  }, []);

  /**
   * Drop the current error.
   *
   * The listeners above clear it on their own for every case they can see —
   * a real phase change, a generation starting — but a screen that *offers a
   * retry* knows something they don't: that the failure being described is
   * about to be attempted again. Without this the guardian screen would leave
   * its own error standing over the spinner for the retry's full 90s, and a
   * second failure with the identical message would produce no visible change
   * at all.
   */
  const clearError = useCallback(() => setError(null), []);

  const retryOpening = useCallback(() => {
    socketRef.current?.emit(E.RETRY_OPENING);
  }, []);

  /** This seat's long-lived credential — the host proves they are the host with it. */
  const playerToken = useCallback((): string | null => {
    return playerTokenRef.current ?? loadResume()?.playerToken ?? null;
  }, []);

  const leaveGame = useCallback(() => {
    clearResume();
    setGameId(null);
    gameIdRef.current = null;
    setSlot(null);
    slotRef.current = null;
    setHandoff(null);
    handoffWantedRef.current = false;
    setSuperseded(false);
    supersededRef.current = false;
    pendingHandoffRef.current = null;
    setPlayers([]);
    setState(null);
    setInLobby(false);
    setError(null);
    clearPartnerTyping();
    phaseRef.current = null;
    // A different game started from the same page is a different funnel.
    lastCountedRef.current = null;
    createdHereRef.current = false;
    socketRef.current?.close();
    socketRef.current = null;
  }, [clearPartnerTyping]);

  return {
    connected,
    gameId,
    slot,
    players,
    state,
    inLobby,
    seedReady,
    sceneEnding,
    generating,
    partnerTyping,
    handoff,
    superseded,
    streamingMessage,
    streamingDocText,
    isStreaming,
    epilogue,
    reportCard,
    error,
    kidNeed,
    retrySeat,
    createGame,
    joinGame,
    ready,
    requestHandoff,
    dismissHandoff,
    redeemHandoff,
    reclaimHere,
    sendMessage,
    sendDebriefMessage,
    sendTherapyMessage,
    setTyping,
    submitPersonality,
    retryOpening,
    playerToken,
    strangerNoShow,
    handleState,
    answerHandle,
    handleStatus,
    shareView,
    sharePreview,
    shareError,
    shareLatest,
    shareDecision,
    learningView,
    learningError,
    learningLatest,
    studioLearning,
    strangerReported,
    reportStranger,
    strangerEnded,
    clearError,
    startSidebar,
    endSidebar,
    endChat,
    startEpilogue,
    startAdultChat,
    generateReportCard,
    leaveGame,
    ensureSocket,
  };
}
