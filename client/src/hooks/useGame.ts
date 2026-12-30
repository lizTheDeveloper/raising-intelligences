import { useState, useCallback, useRef, useEffect } from "react";
import { saveGameSecret, saveResearchHint, getGameSecret } from "./gameSecret";
import { gameReadHeaders, kidsWithProof, matrixAuthHeaders } from "../gameAuth";
import { kidHeaders, needFrom, type KidNeed, type PlayerAge } from "../kidAccount";
import { sendRepair, type RepairResult } from "../repairClient";
import { readMemorySummary } from "../memorySummary";
import { track, mark, secondsSince, bucketSeconds, bucketHours } from "../analytics";
import { campusIdentity, campusIdentityHeaders, campusIdentityUnknown } from "../campusCabinet";

// Saved-kids storage lives in localStore.ts (guarded: storage can throw).
export { getSavedKids, saveKid, mergeKids } from "../localStore";
export type { SavedKid } from "../localStore";
import { getSavedKids, saveKid } from "../localStore";
import type { SavedKid } from "../localStore";
import { restoredEndgame } from "../endgameRestore";

interface GameEvent {
  eventNumber: number;
  age: number;
  description: string;
  setting: string;
  trigger: string;
}

interface Message {
  sender: string;
  content: string;
  chatType: string;
  /**
   * Which game event this message belongs to, stamped server-side at creation
   * (`server/src/types.ts`'s `Message.eventNumber`). The server has always sent
   * it; this type just never declared it, so callers filtering a transcript per
   * scene had to cast.
   *
   * Optional, and that is not laziness: `sendMessage` below appends the
   * player's own message optimistically with no event number and nothing ever
   * replaces it with the server's copy. An un-stamped message is one this
   * client created, in the current scene, just now.
   */
  eventNumber?: number;
}

export interface TherapyMessage {
  speaker: "therapist" | "parent";
  content: string;
}

// Mirrors server/src/game/state-machine.ts THERAPY_TURN_CAP. Not exposed by
// any REST/SSE response (server-only constant, no shared package between
// client and server) — hardcoded here and must be kept in sync by hand.
export const THERAPY_TURN_CAP = 3;

const API = import.meta.env.BASE_URL + "api";

// Both kids routes are the signed-in user's own (privacy review F1): they send
// a Matrix OpenID token, and each synced kid carries whatever proof of access
// this device holds, so the server knows which games this account may read.
export async function syncKidsToServer(userId: string): Promise<void> {
  const kids = getSavedKids();
  if (!kids.length) return;
  const auth = await matrixAuthHeaders();
  await fetch(`${API}/user/${encodeURIComponent(userId)}/kids`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...auth },
    body: JSON.stringify(kidsWithProof(kids)),
  }).catch(() => {});
}

export async function fetchServerKids(userId: string): Promise<SavedKid[]> {
  try {
    const res = await fetch(`${API}/user/${encodeURIComponent(userId)}/kids`, { headers: await matrixAuthHeaders() });
    if (!res.ok) return [];
    return await res.json();
  } catch {
    return [];
  }
}


/**
 * Consume an SSE response that streams `chunk` events then a `done` event.
 * Returns the final `done` payload once the stream closes.
 */
async function consumeSSE<T>(
  res: Response,
  onChunk: (text: string) => void
): Promise<T> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let lineBuffer = "";
  let donePayload: T | null = null;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    lineBuffer += decoder.decode(value, { stream: true });
    const lines = lineBuffer.split("\n");
    lineBuffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.startsWith("data: ")) continue;
      let parsed: { type: string; text?: string; error?: string } | null = null;
      try {
        parsed = JSON.parse(line.slice(6));
      } catch {
        // Partial or malformed SSE line — skip
        continue;
      }
      if (parsed && parsed.type === "chunk") {
        onChunk(parsed.text ?? "");
      } else if (parsed && parsed.type === "done") {
        donePayload = parsed as unknown as T;
      } else if (parsed && parsed.type === "error") {
        throw new Error(parsed.error ?? "Stream error");
      }
    }
  }

  if (!donePayload) throw new Error("Stream ended without done event");
  return donePayload;
}

export function useGame() {
  const [gameId, setGameId] = useState<string | null>(null);
  const [phase, setPhase] = useState<string>("start");
  const [childName, setChildName] = useState("");
  const [childGender, setChildGender] = useState<"boy" | "girl" | "nonbinary">("nonbinary");
  const [currentEvent, setCurrentEvent] = useState<GameEvent | null>(null);
  /** The server's own scene counter as of the last resume; null until a game is loaded. */
  const [serverEventNumber, setServerEventNumber] = useState<number | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [messagesRemaining, setMessagesRemaining] = useState(12);
  const [streamingMessage, setStreamingMessage] = useState("");
  const [streamingDocText, setStreamingDocText] = useState("");
  const [isStreaming, setIsStreaming] = useState(false);
  const [interventionText, setInterventionText] = useState<string | null>(null);
  const [therapyMessages, setTherapyMessages] = useState<TherapyMessage[]>([]);
  const [epilogue, setEpilogue] = useState("");
  const [reportCard, setReportCard] = useState("");
  const [error, setError] = useState<string | null>(null);
  /** Kid accounts: what this player still has to do before the game goes on. */
  const [kidNeed, setKidNeed] = useState<KidNeed | null>(null);
  /** Every write on a game goes through here: a refusal that names a `need` opens that screen instead of an error. */
  const gameFetch = useCallback(async (input: string, init?: RequestInit): Promise<Response> => {
    const res = await fetch(input, init);
    if (res.status === 403) setKidNeed(needFrom(403, await res.clone().json().catch(() => null)));
    return res;
  }, []);
  /**
   * The child's first-person memory of the scene just played, for the debrief.
   * "" means nothing to show. It is set only on the way into the debrief and
   * cleared the moment the debrief ends, so a later screen can never show it.
   */
  const [memorySummary, setMemorySummary] = useState("");
  /**
   * The summary the server held at the previous debrief. When the Memory Keeper
   * fails for a scene the server keeps the OLD summary (it is also context for
   * the next scene), so an unchanged text means "none for this scene".
   */
  const lastServerSummaryRef = useRef("");

  /**
   * How many scenes this session has actually seen, for the epilogue's
   * `scenesPlayed`. A ref rather than state: nothing renders off it, and it
   * must be readable from inside callbacks without re-creating them.
   *
   * Seeded by loadGame so a resumed game reports the arc's depth, not this
   * sitting's.
   */
  const scenesPlayedRef = useRef(0);

  /**
   * Natural scene resolution — solo half (spec-conversation-flow.md Phase 1).
   *
   * Solo is REST, so the server cannot push `scene_ended` the way the socket
   * path does; instead /message's done frame carries `autoEnd` (kid sent
   * [SCENE_END], or the hard cap was hit) and this hook closes the scene by
   * calling the very same `endChat` the "end conversation" button uses, after
   * a short pause so the player reads the kid's last line. The button stays
   * as the spec's escape hatch; a click within the pause advances `phase`
   * past family_chat and the pending timer then no-ops.
   */
  const SCENE_AUTO_END_DELAY_MS = 2500;
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const autoEndTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const endChatRef = useRef<(() => Promise<void>) | null>(null);

  const setTrackedError = useCallback((msg: string | null, step?: string) => {
    if (msg) {
      // Capture the message + any HTTP status alongside the step so failures are
      // diagnosable from analytics alone, without SSH-ing to server logs. The
      // client-built messages carry no user PII (status + generic server text).
      const statusMatch = msg.match(/\b([45]\d{2})\b/);
      track("error_occurred", {
        step: step ?? "unknown",
        message: msg.slice(0, 120),
        ...(statusMatch ? { status: Number(statusMatch[1]) } : {}),
      });
    }
    setError(msg);
  }, []);

  /**
   * @param source Only the two genuine *resume* entry points pass this — the
   *   `?game=` deep link and the saved-kids picker. Everything else that calls
   *   loadGame is an error reconcile (a failed end-chat, a failed epilogue),
   *   and firing `game_resumed` from those would invent resumes that never
   *   happened. That is why the flag is a caller's argument and not something
   *   this function infers.
   */
  const loadGame = useCallback(
    async (id: string, source?: "url" | "saved_list") => {
      let res = await fetch(`${API}/game/${id}/state`, { headers: await gameReadHeaders(id) });
      // A game from before per-game secrets (privacy review F1) has none to
      // send. Claim it once: the server mints a secret only while none exists.
      if (res.status === 403 && !getGameSecret(id)) {
        const claim = await fetch(`${API}/game/${id}/claim`, { method: "POST" }).catch(() => null);
        const body = claim?.ok ? ((await claim.json().catch(() => null)) as { secret?: unknown } | null) : null;
        if (typeof body?.secret === "string") {
          saveGameSecret(id, body.secret);
          res = await fetch(`${API}/game/${id}/state`, { headers: { "x-game-secret": body.secret } });
        }
      }
      if (!res.ok) return false;
      const data = await res.json();
      setKidNeed(needFrom(403, data));
      setGameId(data.id);
      setChildName(data.childName);
      setChildGender(data.childGender ?? "nonbinary");
      setPhase(data.phase);
      setCurrentEvent(data.currentEvent ?? null);
      setServerEventNumber(typeof data.currentEventNumber === "number" ? data.currentEventNumber : null);
      setMessages(data.messages ?? []);
      setMessagesRemaining(data.messagesRemaining ?? 12 - (data.parentMessageCount ?? 0));
      setInterventionText(data.interventionText ?? null);
      setTherapyMessages(data.therapyMessages ?? []);
      // A finished game reopened (a reload, the saved-kids list): its report
      // card and epilogue come with the state now.
      const restored = restoredEndgame(data);
      if (restored.epilogue) setEpilogue(restored.epilogue);
      if (restored.reportCard) setReportCard(restored.reportCard);
      // Only a debrief screen shows the memory. Resuming into one has no
      // earlier summary to compare against, so the server's is taken as is.
      const resumedSummary = typeof data.memorySummary === "string" ? data.memorySummary : "";
      lastServerSummaryRef.current = resumedSummary;
      setMemorySummary(data.phase === "debrief" ? resumedSummary : "");
      const restoredEventNumber = data.currentEvent?.eventNumber ?? data.currentEventNumber ?? 0;
      if (restoredEventNumber > scenesPlayedRef.current) {
        scenesPlayedRef.current = restoredEventNumber;
      }
      // A resume restores phase/age/eventNumber and, until now, emitted
      // nothing — which is why every funnel denominator in this title was
      // silently contaminated by games picked back up mid-arc.
      if (source && data.phase !== "start") {
        const saved = getSavedKids().find((k) => k.gameId === id);
        track("game_resumed", {
          source,
          phase: data.phase,
          eventNumber: restoredEventNumber,
          age: data.currentEvent?.age ?? 0,
          ...(saved
            ? { hoursSinceCreated: bucketHours((Date.now() - saved.createdAt) / 3_600_000) }
            : {}),
        });
      }
      return true;
    },
    []
  );

  const createGame = useCallback(
    async (name: string, relationshipType = "solo parent", age?: PlayerAge) => {
      const res = await gameFetch(`${API}/game`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...kidHeaders() },
        // birthYear goes in this request only: it is never saved locally and
        // never put in a track() event.
        // campusIdentity only inside a campus web cabinet (undefined → omitted).
        body: JSON.stringify({ childName: name, relationshipType, ...age, campusIdentity: campusIdentity() }),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        setTrackedError(`Failed to create game: ${res.status}${body ? ` — ${body}` : ""}`, "create_game");
        return;
      }
      const data = await res.json();
      if (data.campus === "unknown") campusIdentityUnknown();
      if (typeof data.secret === "string") saveGameSecret(data.gameId, data.secret);
      if (typeof data.research === "boolean") saveResearchHint(data.gameId, data.research);
      setGameId(data.gameId);
      setChildName(name);
      setPhase("event_intro");
      saveKid(data.gameId, name);
      scenesPlayedRef.current = 0;
      // `mode` is the new field to cross-tab on. `relationshipType` is kept
      // because existing reports read it, but it is NOT a mode split: this
      // function is the solo hook and always passes its own default, which is
      // why every row in 30d reads "solo parent".
      track("game_started", { relationshipType, mode: "solo" });
      const url = new URL(window.location.href);
      url.searchParams.set("game", data.gameId);
      url.searchParams.set("mode", relationshipType === "solo parent" ? "solo" : "multi");
      window.history.replaceState({}, "", url.toString());
      return data.gameId;
    },
    []
  );

  // Defined ABOVE nextEvent on purpose: nextEvent auto-advances into the
  // epilogue at the end of the arc, so it names this callback in its own
  // dependency array. A `const` referenced in a dep array is evaluated at
  // render time — declaring this below nextEvent would throw
  // "Cannot access 'generateEpilogue' before initialization" on the first
  // render, which neither `tsc` nor the (nonexistent) client test runner
  // would catch.
  /**
   * @param route WHY this ending is happening. Passed explicitly at both call
   *   sites (never defaulted at one of them) because the two mean completely
   *   different things and collapsing them is exactly the ambiguity that made
   *   "27 sessions reached an epilogue" unreadable against "10 sessions
   *   reached the last scene".
   */
  const generateEpilogue = useCallback(async (id?: string, route: "arc_complete" | "ended_early" = "ended_early") => {
    const gid = id ?? gameId;
    if (!gid) return;
    setMemorySummary("");
    setPhase("processing");
    mark("processing");
    track("processing_started", {
      kind: "ending",
      eventNumber: currentEvent?.eventNumber ?? scenesPlayedRef.current,
      age: currentEvent?.age ?? 0,
    });
    setStreamingDocText("");
    setError(null);
    try {
      const res = await gameFetch(`${API}/game/${gid}/epilogue`, { method: "POST", headers: await gameReadHeaders(gid) });
      if (!res.ok || !res.body) {
        const body = await res.text().catch(() => "");
        setTrackedError(`Failed to generate epilogue: ${res.status}${body ? ` — ${body}` : ""}`, "epilogue");
        setStreamingDocText("");
        // Reconcile with the server rather than assuming `debrief`, exactly as
        // endChat does below and for the same reason. This used to hardcode
        // setPhase("debrief"), which was survivable while the only caller was
        // the manual "end childhood" button on the debrief screen. It is not
        // survivable now: nextEvent auto-advances into the epilogue from
        // `event_intro`, so a failed call would have parked the client on a
        // Debrief screen whose "continue" POSTs /end-debrief, which 409s from
        // event_intro — a second brick behind a different door.
        if (!(await loadGame(gid))) setPhase("debrief");
        return;
      }
      let docText = "";
      const data = await consumeSSE<{ phase: string; epilogue: string }>(res, (text) => {
        docText += text;
        setStreamingDocText(docText);
      });
      setEpilogue(data.epilogue);
      setStreamingDocText("");
      setPhase(data.phase);
      track("epilogue_reached", {
        route,
        eventNumber: currentEvent?.eventNumber ?? scenesPlayedRef.current,
        age: currentEvent?.age ?? 0,
        scenesPlayed: scenesPlayedRef.current,
        mode: "solo",
      });
    } catch (err) {
      setTrackedError(`Failed to generate epilogue: ${err instanceof Error ? err.message : String(err)}`, "epilogue");
      setStreamingDocText("");
      if (!(await loadGame(gid))) setPhase("debrief");
    }
  }, [gameId, loadGame, setTrackedError, currentEvent]);

  const nextEvent = useCallback(async (id?: string) => {
    const gid = id ?? gameId;
    if (!gid) return;
    setError(null);
    const res = await gameFetch(`${API}/game/${gid}/next-event`, {
      method: "POST",
      headers: await gameReadHeaders(gid),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      setTrackedError(`Failed to load next event: ${res.status}${body ? ` — ${body}` : ""}`, "next_event");
      return;
    }
    const data = await res.json();

    // End of the arc. The server refuses to author a scene past `totalEvents`
    // and says so with `storyComplete` (routes/game.ts /next-event) — this is
    // the client half of that contract, and the reason a solo game now ends on
    // its own instead of running until the world manager ages the child past
    // 30 and every call starts throwing.
    //
    // Handled HERE rather than in SoloGame because all six of SoloGame's
    // advance paths (opening seed, event-intro retry, debrief, and the three
    // Dark Play intervention continuations) funnel through this one function.
    // One check covers them all, and the comparison itself stays server-side
    // so there is no client-held copy of the arc length to drift.
    //
    // The manual "end childhood → epilogue" button on the debrief screen is a
    // separate, deliberate early exit and is untouched — it calls
    // generateEpilogue directly.
    //
    // Returns before the setState block below on purpose: falling through
    // would flash `event_intro` with a null event and fire a bogus
    // event_intro_viewed a beat before the epilogue sets `processing`.
    if (data.storyComplete) {
      await generateEpilogue(gid, "arc_complete");
      return;
    }

    setCurrentEvent(data.event);
    setPhase("event_intro");
    setMessages([]);
    setMessagesRemaining(12);
    if (data.event) {
      if (data.event.eventNumber > scenesPlayedRef.current) {
        scenesPlayedRef.current = data.event.eventNumber;
      }
      track("event_intro_viewed", { age: data.event.age, eventNumber: data.event.eventNumber, mode: "solo" });
    }
  }, [gameId, generateEpilogue, setTrackedError]);

  const beginChat = useCallback(() => {
    setPhase("family_chat");
    if (gameId) {
      void gameReadHeaders(gameId).then((headers) => fetch(`${API}/game/${gameId}/portraits/next`, { method: "POST", headers })).catch(() => {});
    }
    track("conversation_started", {
      age: currentEvent?.age ?? 0,
      eventNumber: currentEvent?.eventNumber ?? 0,
      mode: "solo",
    });
  }, [gameId, currentEvent]);

  // Fix for #20: buffer partial SSE lines across network reads and guard
  // JSON.parse with try/catch so a mid-packet TCP split can never lock the UI.
  const sendMessage = useCallback(
    async (content: string) => {
      if (!gameId || isStreaming) return;

      // A fresh send cancels any still-pending auto-end from the previous
      // done frame — the player chose to keep playing the scene.
      if (autoEndTimerRef.current) {
        clearTimeout(autoEndTimerRef.current);
        autoEndTimerRef.current = null;
      }

      setMessages((prev) => [
        ...prev,
        { sender: "parent1", content, chatType: "shared" },
      ]);
      setIsStreaming(true);
      setStreamingMessage("");
      setError(null);

      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      try {
        const res = await gameFetch(`${API}/game/${gameId}/message`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...campusIdentityHeaders(), ...(await gameReadHeaders(gameId)) },
          body: JSON.stringify({ sender: "parent1", content }),
        });

        if (!res.ok || !res.body) {
          const body = await res.text().catch(() => "");
          setTrackedError(`Message failed: ${res.status}${body ? ` — ${body}` : ""}`, "send_message");
          return;
        }

        reader = res.body.getReader();
        const decoder = new TextDecoder();
        let kidMessage = "";
        let lineBuffer = "";

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          lineBuffer += decoder.decode(value, { stream: true });
          const lines = lineBuffer.split("\n");
          // Keep the last (possibly incomplete) fragment in the buffer
          lineBuffer = lines.pop() ?? "";

          for (const line of lines) {
            if (!line.startsWith("data: ")) continue;
            let data: Record<string, unknown>;
            try {
              data = JSON.parse(line.slice(6));
            } catch {
              // Partial or malformed SSE line — skip and continue
              continue;
            }
            if (data.type === "chunk") {
              kidMessage += data.text as string;
              setStreamingMessage(kidMessage);
            } else if (data.type === "done") {
              setMessages((prev) => [
                ...prev,
                { sender: "kid", content: data.kidResponse as string, chatType: "shared" },
              ]);
              setStreamingMessage("");
              setMessagesRemaining(data.messagesRemaining as number);
              // Unlock input immediately — the kid has responded and the user
              // can type again. The stream may not have physically closed yet
              // (finally will also clear this), but there's nothing left to receive.
              setIsStreaming(false);
              if (data.autoEnd) {
                if (autoEndTimerRef.current) clearTimeout(autoEndTimerRef.current);
                autoEndTimerRef.current = setTimeout(() => {
                  autoEndTimerRef.current = null;
                  // Still the same unresolved family_chat scene? Close it. If
                  // the player hit the escape-hatch button first, this no-ops.
                  if (phaseRef.current === "family_chat") void endChatRef.current?.();
                }, SCENE_AUTO_END_DELAY_MS);
              }
            } else if (data.type === "terminated") {
              setPhase("ended");
              setTrackedError("This session has ended.", "moderation");
              setStreamingMessage("");
              setIsStreaming(false);
            } else if (data.type === "error") {
              throw new Error((data.error as string) ?? "Stream error");
            }
          }
        }
      } catch (err) {
        setTrackedError(`Message failed: ${err instanceof Error ? err.message : String(err)}`, "send_message");
      } finally {
        reader?.cancel().catch(() => {});
        setIsStreaming(false);
        setStreamingMessage("");
      }
    },
    [gameId, isStreaming]
  );

  const endChat = useCallback(async () => {
    if (!gameId) return;
    // Any end of the scene — manual button or the auto-end timer — cancels a
    // pending auto-end; the second endChat call would only re-POST a closed
    // scene (harmless server-side, but a processing-screen flicker).
    if (autoEndTimerRef.current) {
      clearTimeout(autoEndTimerRef.current);
      autoEndTimerRef.current = null;
    }
    const messagesSent = 12 - messagesRemaining;
    track("conversation_ended", {
      age: currentEvent?.age ?? 0,
      eventNumber: currentEvent?.eventNumber ?? 0,
      messagesSent,
      hitCap: messagesRemaining === 0,
      mode: "solo",
    });
    setPhase("processing");
    // The gap the whole investigation is about: a median 67.6s of LLM
    // generation between here and the debrief, previously marked by nothing at
    // all — so an abandoned wait, a hung stream and a deliberate quit were the
    // same shape. `mark` is read by SoloGame's debrief_viewed.
    mark("processing");
    track("processing_started", {
      kind: "scene_debrief",
      eventNumber: currentEvent?.eventNumber ?? 0,
      age: currentEvent?.age ?? 0,
    });
    setStreamingDocText("");
    setError(null);
    try {
      const res = await gameFetch(`${API}/game/${gameId}/end-chat`, { method: "POST", headers: await gameReadHeaders(gameId) });
      if (!res.ok || !res.body) {
        const body = await res.text().catch(() => "");
        setTrackedError(`Failed to end chat: ${res.status}${body ? ` — ${body}` : ""}`, "end_chat");
        setStreamingDocText("");
        // Reconcile with the server instead of assuming family_chat — end-chat
        // often succeeded server-side (the phase already advanced), and assuming
        // family_chat is what let users re-click into the "Invalid transition"
        // loop. Fall back to family_chat only if the state fetch also fails.
        if (!(await loadGame(gameId))) setPhase("family_chat");
        return;
      }
      // Psychologist output is internal — fragments show on processing screen instead.
      const data = await consumeSSE<{ phase: string }>(res, () => {});
      // The Memory Keeper runs inside end-chat (alongside the Psychologist) and
      // its result is saved before the response reports "debrief", so one
      // /state read here is this scene's summary, in place before the debrief
      // renders. Best effort: any failure just means no memory section.
      if (data.phase === "debrief") {
        let summary = "";
        const readHeaders = await gameReadHeaders(gameId);
        const fromServer = await readMemorySummary(`${API}/game/${gameId}/state`, (input, init) =>
          fetch(input, { ...init, headers: readHeaders }),
        );
        // Only a successful read advances the "last seen" summary. An identical
        // text is hidden on purpose: when the Memory Keeper fails for a scene
        // the server keeps the previous scene's summary, so an unchanged
        // summary means there is nothing new from this scene.
        if (fromServer !== null) {
          if (fromServer !== lastServerSummaryRef.current) summary = fromServer;
          lastServerSummaryRef.current = fromServer;
        }
        setMemorySummary(summary);
      }
      setPhase(data.phase);
    } catch (err) {
      setTrackedError(`Failed to end chat: ${err instanceof Error ? err.message : String(err)}`, "end_chat");
      setStreamingDocText("");
      if (!(await loadGame(gameId))) setPhase("family_chat");
    }
  }, [gameId, messagesRemaining, currentEvent, loadGame]);

  endChatRef.current = endChat;

  useEffect(
    () => () => {
      if (autoEndTimerRef.current) clearTimeout(autoEndTimerRef.current);
    },
    []
  );

  const endDebrief = useCallback(async () => {
    if (!gameId) return null;
    const res = await gameFetch(`${API}/game/${gameId}/end-debrief`, {
      method: "POST",
      headers: await gameReadHeaders(gameId),
    });
    const data = await res.json();
    setMemorySummary("");
    // Dark Play Plan 3 — end-debrief's response carries only `phase`; when a
    // due rung reroutes into consult/therapy/cps_review, the generated
    // interventionText / therapyMessages live on the game state, not this
    // response, so fetch /state (which sets phase itself, along with the
    // rest) instead of setting phase here directly — avoids a render with
    // phase=consult but interventionText still null/stale. Returns the
    // phase so the caller (SoloGame) can decide whether to advance to the
    // next event (only when no rung fired, i.e. phase is "event_intro") or
    // render the intervention screen instead.
    if (data.phase === "consult" || data.phase === "therapy" || data.phase === "cps_review") {
      await loadGame(gameId);
    } else {
      setPhase(data.phase);
      setCurrentEvent(null);
    }
    return data.phase as string;
  }, [gameId, loadGame]);

  // Optional: say something to the child about the scene just debriefed. Never
  // throws; false means it did not reach the server and the player simply
  // carries on without it.
  const repair = useCallback(async (message: string): Promise<RepairResult> => {
    if (!gameId) return "failed";
    const result = await sendRepair({
      gameId,
      secret: getGameSecret(gameId),
      authHeaders: await gameReadHeaders(gameId),
      campusIdentity: campusIdentity(),
      message,
      base: import.meta.env.BASE_URL,
      fetchFn: (input, init) => gameFetch(input as string, init),
    });
    if (result === "ended") {
      // Same outcome as a moderation block on /message.
      setPhase("ended");
      setTrackedError("This session has ended.", "moderation");
    }
    return result;
  }, [gameId]);

  // Dark Play Plan 3, Rung 1 — conclude a consult beat. Plain JSON (not SSE),
  // mirroring endDebrief. END_INTERVENTION on the server always routes back
  // to event_intro (consult never terminates the game), so there is no
  // branching on the returned phase here.
  const endConsult = useCallback(async () => {
    if (!gameId) return;
    setError(null);
    const res = await gameFetch(`${API}/game/${gameId}/end-consult`, { method: "POST", headers: await gameReadHeaders(gameId) });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      setTrackedError(`Failed to end consult: ${res.status}${body ? ` — ${body}` : ""}`, "end_consult");
      return;
    }
    const data = await res.json();
    // Rung 1 never terminates the game — END_INTERVENTION always routes back to
    // event_intro — so the outcome is fixed rather than derived.
    track("intervention_completed", {
      rung: 1,
      outcome: "returned_to_story",
      turnsTaken: 0,
      eventNumber: currentEvent?.eventNumber ?? scenesPlayedRef.current,
      mode: "solo",
    });
    setPhase(data.phase);
    setCurrentEvent(null);
    setInterventionText(null);
  }, [gameId, setTrackedError, currentEvent]);

  // Dark Play Plan 3, Rung 2 — a parent's turn during a therapy session.
  // SSE, mirroring sendMessage exactly: optimistic parent turn appended
  // immediately, therapist reply streamed chunk-by-chunk into
  // streamingDocText (shared with the other doc-generation flows — safe
  // since therapy can't overlap them), then folded into therapyMessages on
  // "done". "terminated" (moderation block) ends the session like /message.
  const sendTherapyMessage = useCallback(
    async (content: string) => {
      if (!gameId || isStreaming) return;

      setTherapyMessages((prev) => [...prev, { speaker: "parent", content }]);
      setIsStreaming(true);
      setStreamingDocText("");
      setError(null);

      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      try {
        const res = await gameFetch(`${API}/game/${gameId}/therapy-message`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...campusIdentityHeaders(), ...(await gameReadHeaders(gameId)) },
          body: JSON.stringify({ content }),
        });

        if (!res.ok || !res.body) {
          const body = await res.text().catch(() => "");
          setTrackedError(`Message failed: ${res.status}${body ? ` — ${body}` : ""}`, "therapy_message");
          return;
        }

        reader = res.body.getReader();
        const decoder = new TextDecoder();
        let therapistText = "";
        let lineBuffer = "";

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          lineBuffer += decoder.decode(value, { stream: true });
          const lines = lineBuffer.split("\n");
          lineBuffer = lines.pop() ?? "";

          for (const line of lines) {
            if (!line.startsWith("data: ")) continue;
            let data: Record<string, unknown>;
            try {
              data = JSON.parse(line.slice(6));
            } catch {
              continue;
            }
            if (data.type === "chunk") {
              therapistText += data.text as string;
              setStreamingDocText(therapistText);
            } else if (data.type === "done") {
              if (typeof data.therapistResponse === "string") {
                setTherapyMessages((prev) => [
                  ...prev,
                  { speaker: "therapist", content: data.therapistResponse as string },
                ]);
              }
              setPhase(data.phase as string);
              setStreamingDocText("");
              setIsStreaming(false);
            } else if (data.type === "terminated") {
              setPhase("ended");
              setTrackedError("This session has ended.", "moderation");
              setStreamingDocText("");
              setIsStreaming(false);
            } else if (data.type === "error") {
              throw new Error((data.error as string) ?? "Stream error");
            }
          }
        }
      } catch (err) {
        setTrackedError(`Message failed: ${err instanceof Error ? err.message : String(err)}`, "therapy_message");
      } finally {
        reader?.cancel().catch(() => {});
        setIsStreaming(false);
        setStreamingDocText("");
      }
    },
    [gameId, isStreaming, setTrackedError]
  );

  // Dark Play Plan 3, Rung 2 — conclude the therapy session. Plain JSON,
  // mirroring endConsult; always routes back to event_intro.
  const endTherapy = useCallback(async () => {
    if (!gameId) return;
    setError(null);
    const res = await gameFetch(`${API}/game/${gameId}/end-therapy`, { method: "POST", headers: await gameReadHeaders(gameId) });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      setTrackedError(`Failed to end therapy: ${res.status}${body ? ` — ${body}` : ""}`, "end_therapy");
      return;
    }
    const data = await res.json();
    track("intervention_completed", {
      rung: 2,
      outcome: "returned_to_story",
      turnsTaken: therapyMessages.filter((m) => m.speaker === "parent").length,
      eventNumber: currentEvent?.eventNumber ?? scenesPlayedRef.current,
      mode: "solo",
    });
    setPhase(data.phase);
    setCurrentEvent(null);
    setTherapyMessages([]);
  }, [gameId, setTrackedError, therapyMessages, currentEvent]);

  // Dark Play Plan 3, Rung 3 — conclude the CPS review. Plain JSON. Unlike
  // consult/therapy this CAN be terminal: a "removal" determination makes
  // the server generate the removal epilogue inline and return BOTH
  // phase: "epilogue" and the epilogue text in this same response — the
  // exact shape generateEpilogue's SSE "done" payload produces. Reuse the
  // existing epilogue state/display path rather than opening a second one;
  // returns the resulting phase so the caller can decide whether to render
  // Endgame (phase === "epilogue") or advance to the next event.
  const endCps = useCallback(async () => {
    if (!gameId) return null;
    setError(null);
    const res = await gameFetch(`${API}/game/${gameId}/end-cps`, { method: "POST", headers: await gameReadHeaders(gameId) });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      setTrackedError(`Failed to end CPS review: ${res.status}${body ? ` — ${body}` : ""}`, "end_cps");
      return null;
    }
    const data = (await res.json()) as { phase: string; epilogue?: string };
    const terminal = typeof data.epilogue === "string";
    track("intervention_completed", {
      rung: 3,
      outcome: terminal ? "terminal" : "returned_to_story",
      turnsTaken: 0,
      eventNumber: currentEvent?.eventNumber ?? scenesPlayedRef.current,
      mode: "solo",
    });
    if (typeof data.epilogue === "string") {
      setEpilogue(data.epilogue);
      // The third route into an epilogue, and the reason `route` exists: a
      // removal determination is not a completed arc and not an early exit.
      track("epilogue_reached", {
        route: "intervention_terminal",
        eventNumber: currentEvent?.eventNumber ?? scenesPlayedRef.current,
        age: currentEvent?.age ?? 0,
        scenesPlayed: scenesPlayedRef.current,
        mode: "solo",
      });
    }
    setPhase(data.phase);
    setCurrentEvent(null);
    setInterventionText(null);
    return data.phase;
  }, [gameId, setTrackedError, currentEvent]);

  const generateReportCard = useCallback(async (userId?: string) => {
    if (!gameId) return;
    setPhase("processing");
    // The last wait in the game, and the one error_occurred{step:report_card}
    // already clustered in without anything marking its start.
    mark("processing");
    track("processing_started", {
      kind: "report_card",
      eventNumber: scenesPlayedRef.current,
      age: currentEvent?.age ?? 0,
    });
    setStreamingDocText("");
    setError(null);
    try {
      const qp = userId ? `?userId=${encodeURIComponent(userId)}` : "";
      const res = await gameFetch(`${API}/game/${gameId}/report-card${qp}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(await gameReadHeaders(gameId)) },
        body: JSON.stringify({ epilogue }),
      });
      if (!res.ok || !res.body) {
        const body = await res.text().catch(() => "");
        setTrackedError(`Failed to generate report card: ${res.status}${body ? ` — ${body}` : ""}`, "report_card");
        setPhase("epilogue");
        setStreamingDocText("");
        return;
      }
      let docText = "";
      const data = await consumeSSE<{ phase: string; reportCard: string }>(res, (text) => {
        docText += text;
        setStreamingDocText(docText);
      });
      setReportCard(data.reportCard);
      setStreamingDocText("");
      setPhase(data.phase);
      const waited = secondsSince("processing");
      track("game_completed", {
        scenesPlayed: scenesPlayedRef.current,
        mode: "solo",
        ...(waited !== null ? { waitSeconds: bucketSeconds(waited) } : {}),
      });
    } catch (err) {
      setTrackedError(`Failed to generate report card: ${err instanceof Error ? err.message : String(err)}`, "report_card");
      setPhase("epilogue");
      setStreamingDocText("");
    }
  }, [gameId, epilogue, currentEvent]);

  /** Kid accounts: this game's player says how old they are (a game from before it was asked). */
  const answerAge = useCallback(async (age: PlayerAge) => {
    if (!gameId) return;
    const res = await fetch(`${API}/game/${gameId}/age`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(await gameReadHeaders(gameId)) },
      body: JSON.stringify(age),
    });
    if (res.ok) setKidNeed(needFrom(403, await res.json()));
  }, [gameId]);
  /** …or their parent said yes: pick the story up where the server has it. */
  const continueAfterNeed = useCallback(async () => {
    setError(null);
    if (gameId) await loadGame(gameId);
  }, [gameId, loadGame]);

  return {
    kidNeed,
    answerAge,
    continueAfterNeed,
    gameId,
    phase,
    childName,
    childGender,
    currentEvent,
    serverEventNumber,
    messages,
    messagesRemaining,
    streamingMessage,
    streamingDocText,
    isStreaming,
    interventionText,
    therapyMessages,
    epilogue,
    reportCard,
    error,
    memorySummary,
    loadGame,
    createGame,
    nextEvent,
    beginChat,
    sendMessage,
    endChat,
    endDebrief,
    repair,
    endConsult,
    sendTherapyMessage,
    endTherapy,
    endCps,
    generateEpilogue,
    generateReportCard,
  };
}
