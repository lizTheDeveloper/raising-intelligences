import { useState, useEffect, useRef, useCallback } from "react";
import { useMultiplayer, clearResume, loadResume, takeHandoffCodeFromUrl } from "../hooks/useMultiplayer";
import { getSavedKids, saveKid, syncKidsToServer, fetchServerKids, mergeKids, THERAPY_TURN_CAP } from "../hooks/useGame";
import type { SavedKid } from "../hooks/useGame";
import { track } from "../analytics";
import { AgeFields, finishedAge, type AgeInput } from "./AgeFields";
import { KidAccountStep, KidNeedScreen } from "./KidAccountStep";
import { ageBand, fetchKidState, settleAge, type PlayerAge } from "../kidAccount";
import { Lobby } from "./Lobby";
import { GuardianScreen } from "./GuardianScreen";
import { MessageList } from "./MessageList";
import { MessageInput } from "./MessageInput";
import { ConsultScreen } from "./ConsultScreen";
import { TherapyScreen } from "./TherapyScreen";
import { CpsScreen } from "./CpsScreen";
import { Endgame } from "./Endgame";
import { ReportCard } from "./ReportCard";
import { ProcessingScreen } from "./ProcessingScreen";
import { ChildPortrait } from "./ChildPortrait";
import { FamilyAlbum } from "./FamilyAlbum";
import { PartnerPaymentGate } from "./PartnerPaymentGate";
import { StrangerNoShow } from "./StrangerQueue";
import { HandleExchange, StrangerGameEnded, StrangerReport } from "./StrangerExchange";
import { AccountLink, ShareStep } from "./ShareStep";
import { StudioLearning } from "./StudioLearning";
import { endSteps } from "../shareCodes";

const API = import.meta.env.BASE_URL + "api";

/**
 * Read (and erase) the `partner_paid` Checkout Session id Stripe puts on the
 * return URL, so it is confirmed once and never re-sent on a later reload.
 */
function takePaidSessionFromUrl(): string | null {
  try {
    const url = new URL(window.location.href);
    const id = url.searchParams.get("partner_paid");
    if (!id) return null;
    url.searchParams.delete("partner_paid");
    window.history.replaceState(null, "", url.toString());
    return /^cs_(test|live)_[A-Za-z0-9]+$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

const RELATIONSHIP_OPTIONS = [
  "romantic partners",
  "friends",
  "siblings",
  "ex-partners",
  "co-parents who were never together",
];

interface Props {
  /** Present when the page was opened from an invite link (?game=...). */
  joinGameId?: string;
  /** Display name from Matrix login, pre-fills the name field. */
  matrixDisplayName?: string;
}

export function MultiplayerGame({ joinGameId, matrixDisplayName }: Props) {
  const mp = useMultiplayer();
  const [nameInput, setNameInput] = useState(matrixDisplayName ?? "");
  const [childInput, setChildInput] = useState("");
  const [relationship, setRelationship] = useState(RELATIONSHIP_OPTIONS[0]);
  // Kid accounts: null until the server says whether they're on. Off, no age is asked here.
  const [kidsOn, setKidsOn] = useState<boolean | null>(null);
  useEffect(() => { void fetchKidState().then((s) => setKidsOn(s.on)); }, []);
  const [ageInput, setAgeInput] = useState<AgeInput>({ year: "" });
  const [askingParent, setAskingParent] = useState<PlayerAge | null>(null);
  const age = finishedAge(ageInput);
  const formReady = kidsOn !== null && (!kidsOn || !!age);
  /** Create or join, once a parent has been asked if this player is under 18. */
  const takeSeat = (ready?: PlayerAge) => {
    const player = ready ?? (kidsOn && age ? settleAge(age) : undefined);
    if (player && !ready && ageBand(player) === "kid") return setAskingParent(player);
    setAskingParent(null);
    if (joinGameId) mp.joinGame(joinGameId, nameInput.trim(), player);
    else mp.createGame(childInput.trim(), relationship, nameInput.trim(), player);
  };
  const [guardianDismissed, setGuardianDismissed] = useState(false);
  const autoResumeAttempted = useRef(false);
  /**
   * A handoff redemption is in flight.
   *
   * Not cosmetic: without it the join form flashes on screen between mount and
   * JOINED, and submitting it would emit a *new* join for a game that already
   * has two players — which, if the co-parent happened to be disconnected, the
   * server would satisfy by reclaiming their slot. The player who followed a
   * link to their own seat must never be able to land in the other one.
   */
  const [redeemingHandoff, setRedeemingHandoff] = useState(false);

  // "Previous kids" — mirror the solo flow so a two-parent player can see and
  // reopen the children they've raised, both in this browser and (when logged
  // in) across devices via the family album.
  const [matrixUser, setMatrixUser] = useState<string | null>(
    () => window.matrixAuth?.getUserId() ?? null
  );
  const [cloudKids, setCloudKids] = useState<SavedKid[]>([]);
  const [showAlbum, setShowAlbum] = useState(false);
  const savedKidRef = useRef<string | null>(null);

  // On mount: redeem a device-handoff link if we arrived on one, otherwise
  // resume from localStorage (the connect handler in useMultiplayer does the rest).
  const { ensureSocket, redeemHandoff } = mp;
  useEffect(() => {
    if (autoResumeAttempted.current) return;
    autoResumeAttempted.current = true;

    // Reads the code and erases it from the address bar in one step. A handoff
    // link outranks whatever this device had stored: on a phone that's usually
    // nothing, but on a laptop it may be a *different* game, and the code is
    // single-use so it has to be spent on the intent the player just expressed.
    const code = takeHandoffCodeFromUrl();
    if (code && joinGameId) {
      setRedeemingHandoff(true);
      redeemHandoff(joinGameId, code);
      return;
    }

    // Resume from localStorage (the connect handler in useMultiplayer does the
    // rest) — but only when this device isn't being pointed somewhere else. An
    // invite to a *different* game outranks the stored credential; opening the
    // socket here would have the connect handler rejoin the old game and rewrite
    // the address bar to it, which is exactly how a co-parent's link got
    // swallowed. The connect handler enforces the same rule, so this is belt and
    // braces — but not opening the socket at all is the cheaper half.
    const resume = loadResume();
    if (resume && (!joinGameId || joinGameId === resume.gameId)) {
      ensureSocket();
    }

    /**
     * Release the once-guard when this effect is torn down, or StrictMode
     * leaves the component with no socket at all.
     *
     * React double-invokes effects in development: mount, cleanup, mount. The
     * cleanup in useMultiplayer closes the socket and nulls its ref, so pass
     * one's socket dies before it ever fires `connect` — and a ref guard that
     * survives the cleanup makes pass two an early `return`, so nothing
     * reopens it. The player sits on the name form forever, holding a resume
     * credential nobody is spending.
     *
     * Production never double-invokes, which is exactly why this hid: local
     * multiplayer resume was broken while the deployed game was fine.
     *
     * Safe to re-run. `takeHandoffCodeFromUrl` erased the code from the URL on
     * the first pass, so pass two reads null and cannot double-redeem; the
     * claim itself is already parked in `pendingHandoffRef`, which outlives the
     * socket and is spent by whichever connection comes up next. And
     * `ensureSocket` returns the existing socket when there is one, so a re-run
     * with a live socket is a no-op.
     */
    return () => {
      autoResumeAttempted.current = false;
    };
    // The two socket entry points rather than `mp` itself: useMultiplayer
    // returns a fresh object literal every render, so depending on it would
    // re-run this effect — now that it has a cleanup, on EVERY render, reading
    // localStorage and reparsing the URL once per streamed token. Both of these
    // are useCallback-stable, so the effect fires once per mount, which is what
    // it is for.
  }, [ensureSocket, redeemHandoff, joinGameId]);

  const syncOnLogin = useCallback(async (userId: string) => {
    setMatrixUser(userId);
    await syncKidsToServer(userId);
    const remote = await fetchServerKids(userId);
    setCloudKids(mergeKids(getSavedKids(), remote));
  }, []);

  // Pick up Matrix login the same way SoloGame does, so the album/kids follow
  // the signed-in user.
  useEffect(() => {
    const onReady = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail?.loggedIn && detail?.userId) syncOnLogin(detail.userId);
    };
    const onLogin = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail?.userId) syncOnLogin(detail.userId);
    };
    window.addEventListener("matrixAuthReady", onReady);
    window.addEventListener("matrixAuthLogin", onLogin);
    return () => {
      window.removeEventListener("matrixAuthReady", onReady);
      window.removeEventListener("matrixAuthLogin", onLogin);
    };
  }, [syncOnLogin]);

  // Record the child once we know both the gameId and its name — for both the
  // creator and the joining partner. Solo does this in useGame.createGame; the
  // multiplayer flow never did, which is why previous kids weren't showing.
  useEffect(() => {
    const gid = mp.gameId;
    const childName = mp.state?.childName;
    if (!gid || !childName || savedKidRef.current === gid) return;
    savedKidRef.current = gid;
    saveKid(gid, childName);
    if (matrixUser) syncKidsToServer(matrixUser).catch(() => {});
  }, [mp.gameId, mp.state?.childName, matrixUser]);

  // Back from Stripe Checkout: confirm the session once we're seated again.
  // The server reads the session from Stripe itself; the webhook settles it
  // too, so this is only the fast path.
  const paidSessionRef = useRef<string | null | undefined>(undefined);
  if (paidSessionRef.current === undefined) paidSessionRef.current = takePaidSessionFromUrl();
  const { retryOpening } = mp;
  useEffect(() => {
    const sessionId = paidSessionRef.current;
    if (!sessionId || !mp.gameId) return;
    paidSessionRef.current = null;
    fetch(`${API}/partner-payment/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ gameId: mp.gameId, sessionId }),
    })
      .catch(() => {})
      .finally(() => retryOpening());
  }, [mp.gameId, retryOpening]);

  // A paid child whose opening hasn't run here yet (the server restarted, or
  // the game was rehydrated): nudge it once. The server ignores it otherwise.
  const openingNudgedRef = useRef<string | null>(null);
  useEffect(() => {
    const s = mp.state;
    if (!s || !mp.gameId || openingNudgedRef.current === mp.gameId) return;
    const preGameNow = s.phase === "event_intro" && s.currentEventNumber === 0;
    if (preGameNow && s.payment?.status === "paid" && s.yourPersonalitySubmitted && s.partnerPersonalitySubmitted && !s.generating) {
      openingNudgedRef.current = mp.gameId;
      retryOpening();
    }
  }, [mp.state, mp.gameId, retryOpening]);

  const state = mp.state;
  // Stranger games: a report control on every screen of the game itself.
  const strangerControls = state?.strangerRun ? <StrangerReport reported={mp.strangerReported} onReport={mp.reportStranger} /> : null;
  const mySlot = mp.slot;
  const sidebarActive = state?.sidebarActive ?? null;
  const inMySidebar = sidebarActive !== null && sidebarActive === mySlot;
  const inOtherSidebar = sidebarActive !== null && sidebarActive !== mySlot;

  /**
   * Am *I* readied — according to the server.
   *
   * See the long note below for why this is derived and never stored. Hoisted
   * above the view predicates because the opening now keys off it: readying in
   * the lobby is what takes *this* player into the guardian quiz.
   */
  const meReady = mp.players.find((p) => p.slot === mySlot)?.ready ?? false;

  // Before scene 1 exists. The server no longer generates at the lobby gate, so
  // this state now spans the whole guardian quiz, not just the pre-ready wait.
  const preGame = !!state && state.phase === "event_intro" && state.currentEventNumber === 0;

  // A seat whose answers are already on the server has passed the lobby by
  // definition — even if a reload (the host's Stripe redirect) cleared its
  // ready flag on the way out.
  const pastLobby = meReady || !!state?.yourPersonalitySubmitted;
  const inLobbyView = !state || (preGame && !pastLobby);

  /**
   * The lobby wait — the one genuinely new multiplayer event, as opposed to the
   * canonical names now emitted from useMultiplayer's STATE chokepoint.
   *
   * This is where a two-parent game either becomes a game or quietly doesn't:
   * one person sits here holding an invite link. Ref-guarded per gameId so a
   * re-render, a presence update or a reconnect cannot re-fire it, and gated on
   * a live gameId so the pre-join name form isn't counted as waiting.
   */
  const lobbyTrackedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!inLobbyView || !mp.gameId || lobbyTrackedRef.current === mp.gameId) return;
    lobbyTrackedRef.current = mp.gameId;
    track("partner_wait_started", {
      role: mySlot === "parent2" ? "guest" : "host",
      hasHandoffCode: redeemingHandoff,
      mode: "multiplayer",
    });
  }, [inLobbyView, mp.gameId, mySlot, redeemingHandoff]);

  /**
   * The guardian quiz — the OCEAN questions, the confessionals, the portrait
   * reveal.
   *
   * Two windows, and the `currentEvent !== null` condition that used to gate it
   * is gone from both. That condition was the bug: it held the quiz behind a
   * finished scene 1, which meant the seed it produces could not possibly have
   * informed that scene.
   *
   * 1. `preGame && meReady` — you have passed the lobby and scene 1 has not been
   *    built yet. This is the new opening: quiz first, generation after.
   * 2. `family_chat` at scene 1 with nothing said yet — scene 1 finished
   *    generating underneath you (or you reloaded straight back into it) and you
   *    haven't dismissed the screen. `messages.length === 0` is what keeps it
   *    from reappearing over a scene already in progress.
   *
   * Deliberately NOT `event_intro && currentEventNumber === 1`: END_DEBRIEF
   * leaves the game in exactly that state at every *later* chapter gate, so
   * matching it would re-open the quiz mid-game.
   *
   * Deliberately NOT also conditioned on `!mp.seedReady`. The seed arrives the
   * instant both parents submit and scene-1 generation starts right behind it,
   * so window 1 is still open — and closing it there would dump the player onto
   * a bare "building the next scene…" spinner for the whole call, which is the
   * exact thing this reorder exists to delete.
   *
   * If the opening fails — the personality seed or scene 1, both 90s model
   * calls — this window STAYS OPEN, and that is deliberate. The server used to
   * clear the ready flags on failure, which made `preGame && !meReady` true and
   * therefore `inLobbyView` true, and `inLobbyView` is checked before this: both
   * parents were silently returned to the lobby with every quiz answer and
   * confessional they had typed thrown away, one of them reading raw exception
   * text and the other reading nothing. The flags now survive a failed opening,
   * so both stay here and GuardianScreen's own error surface offers the retry.
   *
   * It's a local, per-player overlay — dismissing it doesn't touch shared state.
   */
  const showGuardian =
    !guardianDismissed &&
    !!state &&
    ((preGame && pastLobby) ||
      (state.phase === "family_chat" &&
        state.currentEventNumber === 1 &&
        state.messages.length === 0));

  /**
   * Am *I* readied — according to the server.
   *
   * This is the only ready flag in this component, and it is derived, not
   * stored. It used to be two pieces of local React state (`gateReady` and
   * `ladderReady`) resynced by effects keyed on `currentEventNumber` /
   * `phase`, and that is what deadlocked live games: the server clears every
   * player's ready flag via `resetReady()` on *each* successful advance, but
   * `END_DEBRIEF` moves debrief → event_intro without touching
   * `currentEventNumber`, so the reset effect never fired. The client kept
   * rendering "you're ready" on a gate the server had already reset, the
   * player never sent `ready(true)` again, and the pair sat on "1 of 2
   * ready" forever.
   *
   * `mp.players` is refreshed by the LOBBY broadcast that follows every
   * `setReady` *and* every `resetReady` — including on reconnect and join —
   * so reading from it can't drift by construction. Lobby.tsx has always
   * done exactly this. There is deliberately no optimistic local override:
   * re-introducing one re-introduces the deadlock.
   *
   * (Declared above, next to the view predicates that consume it.)
   */
  const partnerName =
    mp.players.find((p) => p.slot !== mySlot)?.displayName?.trim() || "your partner";

  /**
   * The unobtrusive "continue on another device" affordance, mounted on the
   * in-play screens. Deliberately a plain utility control rather than a story
   * beat — it should be findable when you need it and invisible when you don't.
   *
   * Not offered in the lobby: before the game starts, a second device following
   * the ?game= link would be assigned the *other* parent's slot, which is a
   * different problem (and there the invite link is what you want anyway).
   */
  const handoffUi = (
    <HandoffControl
      handoff={mp.handoff}
      onRequest={mp.requestHandoff}
      onDismiss={mp.dismissHandoff}
    />
  );

  // ---- Superseded: this game is being played on another device now ----
  // Never a frozen screen. STATE keeps arriving here, so the view behind this
  // notice stays current — but ready is bound to the slot's live connection, so
  // this device genuinely cannot advance the game, and saying so is the whole
  // point. One press takes it back, which hands the same notice to the device
  // that has it now.
  if (mp.superseded) {
    return (
      <div className="app fade-in">
        <div className="superseded-screen" role="status" aria-live="polite">
          <p className="superseded-title">you picked this up somewhere else</p>
          <p className="dim superseded-body">
            {state?.childName ? `${state.childName}'s story` : "this story"} is being played
            on another device. nothing was lost — it's still exactly where you left it.
          </p>
          <button className="btn" onClick={mp.reclaimHere}>
            play here instead
          </button>
        </div>
      </div>
    );
  }

  // ---- Family album (logged-in): browse previously-raised children ----
  if (showAlbum && matrixUser) {
    return (
      <div className="app">
        <FamilyAlbum userId={matrixUser} onBack={() => setShowAlbum(false)} />
      </div>
    );
  }

  // Previous kids to offer on the setup screen: server-backed when signed in,
  // otherwise this browser's local history.
  const galleryKids = cloudKids.length > 0 ? cloudKids : getSavedKids();

  // ---- Picking up a handoff link, before the slot comes back ----
  // Held until JOINED (which sets mp.gameId and moves us on) or until the
  // server refuses the code, at which point mp.error explains why on the
  // ordinary setup screen below.
  if (!mp.gameId && redeemingHandoff && !mp.error && !mp.kidNeed) {
    return (
      <div className="app fade-in">
        <div className="start-screen">
          <div className="start-glow" aria-hidden="true" />
          <h1>raising intelligences</h1>
          <p className="dim" role="status" aria-live="polite">
            picking up where you left off…
          </p>
        </div>
      </div>
    );
  }

  // ---- Stranger mode: a seat the server ended before letting us in ----
  // (the same neutral ending as below; it arrives with no JOINED, so no state)
  if (!mp.gameId && mp.strangerEnded) {
    return (
      <div className="app fade-in">
        <StrangerGameEnded
          reported={false}
          onLeave={() => {
            mp.leaveGame();
            window.location.assign(import.meta.env.BASE_URL);
          }}
        />
      </div>
    );
  }

  // ---- Kid accounts: an age this seat never gave, or a parent's yes it needs ----
  if (mp.kidNeed) {
    return (
      <div className="app fade-in">
        <KidNeedScreen
          need={mp.kidNeed}
          partner
          onAge={mp.retrySeat}
          onReady={() => mp.retrySeat()}
          onBack={() => window.location.assign(import.meta.env.BASE_URL)}
        />
      </div>
    );
  }
  if (askingParent) {
    return (
      <div className="app fade-in">
        <KidAccountStep partner onReady={() => takeSeat(askingParent)} onBack={() => setAskingParent(null)} />
      </div>
    );
  }

  // ---- Setup: create or join ----
  if (!mp.gameId) {
    return (
      <div className="app">
        <div className="start-screen">
          <div className="start-glow" aria-hidden="true" />
          <h1>raising intelligences</h1>
          {mp.error && <p className="error">{mp.error}</p>}
          {joinGameId ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (nameInput.trim() && formReady) takeSeat();
              }}
            >
              <p className="dim">your name</p>
              <input
                className="name-input"
                value={nameInput}
                onChange={(e) => setNameInput(e.target.value)}
                autoFocus
              />
              {kidsOn && <div className="two-player-age"><AgeFields value={ageInput} onChange={setAgeInput} askBirthday /></div>}
              <button className="btn" type="submit" disabled={!nameInput.trim() || !formReady}>
                join
              </button>
            </form>
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (childInput.trim() && nameInput.trim() && formReady) takeSeat();
              }}
            >
              <p className="dim">name your child</p>
              <input
                className="name-input"
                value={childInput}
                onChange={(e) => setChildInput(e.target.value)}
                autoFocus
              />
              <p className="dim" style={{ marginTop: 24 }}>your name</p>
              <input
                className="name-input"
                value={nameInput}
                onChange={(e) => setNameInput(e.target.value)}
              />
              {kidsOn && <div className="two-player-age"><AgeFields value={ageInput} onChange={setAgeInput} askBirthday /></div>}
              <p className="dim" style={{ marginTop: 24 }}>your child-rearing partner</p>
              <select
                className="relationship-select"
                value={relationship}
                onChange={(e) => setRelationship(e.target.value)}
              >
                {RELATIONSHIP_OPTIONS.map((o) => (
                  <option key={o} value={o}>{o}</option>
                ))}
              </select>
              <button
                className="btn"
                type="submit"
                disabled={!childInput.trim() || !nameInput.trim() || !formReady}
              >
                create game
              </button>
            </form>
          )}

          {!joinGameId && galleryKids.length > 0 && (
            <div className="saved-kids">
              <p className="dim">or return to...</p>
              {galleryKids.map((kid) => (
                <button
                  key={kid.gameId}
                  className="btn btn-secondary saved-kid-btn"
                  onClick={() => {
                    const url = new URL(window.location.href);
                    url.searchParams.set("game", kid.gameId);
                    window.location.href = url.toString();
                  }}
                >
                  {kid.childName}
                </button>
              ))}
            </div>
          )}

          {!joinGameId && matrixUser && (
            <button
              className="btn btn-secondary"
              style={{ marginTop: "1rem" }}
              onClick={() => setShowAlbum(true)}
            >
              family album
            </button>
          )}
        </div>
      </div>
    );
  }

  // ---- Stranger mode: the game has ended (neutral, whatever the cause) ----
  if (state?.strangerRun && (mp.strangerEnded || mp.strangerReported)) {
    return (
      <div className="app fade-in">
        <StrangerGameEnded
          reported={mp.strangerReported}
          onLeave={() => {
            mp.leaveGame();
            window.location.assign(import.meta.env.BASE_URL);
          }}
        />
      </div>
    );
  }

  // ---- Stranger mode: the match didn't arrive in time ----
  if (mp.strangerNoShow && mp.gameId) {
    return (
      <div className="app fade-in">
        <StrangerNoShow gameId={mp.gameId} onLeave={mp.leaveGame} />
      </div>
    );
  }

  // ---- The $20 per-child step: the partner has joined (at the opening, or
  // mid-story in a game played solo until now) and nothing more is generated
  // until the host pays. ----
  if (state?.payment?.status === "due") {
    const hostName = mp.players.find((p) => p.slot === "parent1")?.displayName?.trim() || "your partner";
    return (
      <div className="app fade-in">
        {strangerControls}
        <PartnerPaymentGate
          gameId={mp.gameId!}
          childName={state.childName}
          youPay={state.payment.youPay}
          amountCents={state.payment.amountCents}
          hostName={hostName}
          partnerName={partnerName}
          playerToken={mp.playerToken}
          onLeave={mp.leaveGame}
        />
      </div>
    );
  }

  // ---- Lobby: first event_intro, before the story begins ----
  if (inLobbyView) {
    return (
      <div className="app fade-in">
        {strangerControls}
        <Lobby
          gameId={mp.gameId}
          slot={mySlot}
          players={mp.players}
          childName={state?.childName ?? childInput}
          error={mp.error}
          generating={mp.generating}
          strangerRun={!!state?.strangerRun}
          onReady={mp.ready}
          onLeave={mp.leaveGame}
        />
      </div>
    );
  }

  // ---- Guardian: personality quiz, now genuinely BEFORE the first event ----
  // `eventReady` is load-bearing here rather than advisory: submitting the
  // confessionals is what starts scene-1 generation, so the closing beat of this
  // screen ("I'm ready" / "most people aren't") is the cover for that call.
  if (showGuardian) {
    return (
      <div className="app fade-in">
        {strangerControls}
        <GuardianScreen
          childName={state.childName}
          gameId={mp.gameId}
          eventReady={state.currentEvent !== null}
          onReady={() => setGuardianDismissed(true)}
          onSubmitPersonality={mp.submitPersonality}
          seedReadyProp={mp.seedReady}
          partnerSubmitted={state.partnerPersonalitySubmitted}
          partnerName={partnerName}
          // Broadcast room-wide by the SUBMIT_PERSONALITY catch, so this is the
          // same string on both parents' screens — including the one whose
          // submit did not happen to be the second of the pair, who under
          // `failWithError` was told nothing at all.
          error={mp.error}
          onClearError={mp.clearError}
          alreadySubmitted={!!state.yourPersonalitySubmitted}
          onRetryOpening={mp.retryOpening}
        />
        {/* The quiz is long, typed and confessional — the likeliest moment in
            the whole game for someone to get up and walk outside. It had no
            handoff control at all, because GuardianScreen's narrative steps
            mount a full-screen `.guardian-skip-overlay` (fixed, inset 0,
            z-index 2) that swallows anything rendered under it. Floated above
            that overlay, and anchored top-right so it never lands on the
            bottom-centre "click to skip" hint the overlay exists to serve. */}
        <div className="handoff-floating">{handoffUi}</div>
      </div>
    );
  }

  // ---- Ended: a safety system stopped the session ----
  //
  // This phase had no screen at all. The server sets `phase: "ended"`
  // (safety/moderation.ts, applyModerationBlock) and emits an E.ERROR carrying
  // the explanation, but that error is only ever rendered in the lobby and in
  // Chat — so both players fell through to the debug fallback at the bottom of
  // this component and read the bare word "ended". The one moment a player most
  // needs to be told something, and the game said nothing.
  //
  // Rendered from `state.phase`, deliberately NOT from `mp.error`. The phase is
  // persisted, so a reload or a reconnect rehydrates straight into `ended` with
  // no E.ERROR ever arriving — a screen that printed the error text would be
  // blank for exactly those players, which is the same bug wearing a new hat.
  //
  // On the copy: it says nothing about IP bans in either direction, because
  // both are true depending on the trigger — the per-message check bans, the
  // scene-level check deliberately does not (see the `banIp` doc on
  // applyModerationBlock) — and this screen cannot tell which fired. That cuts
  // both ways, and the button says only where it goes rather than promising a
  // new game: on the banning trigger, `io.use`'s isIpBanned check (app.ts)
  // refuses the next socket outright, so "you can start another whenever you
  // like" would be a promise the game knows it may not keep. It also offers no
  // appeal, because there is no appeal flow to offer.
  if (state.phase === "ended") {
    return (
      <div className="app fade-in">
        {strangerControls}
        <div className="ended-screen" role="status" aria-live="polite">
          <p className="ended-title">this session ended here</p>
          <p className="dim ended-body">
            a safety system reads each scene as it closes. something in this one
            crossed a line it holds, and it stopped the story rather than carry
            it further.
          </p>
          <p className="dim ended-body">
            that's the whole of it. {state.childName ? `${state.childName}'s` : "this"} story
            doesn't continue from here, and nothing on this screen will move it.
          </p>
          <button
            className="btn"
            onClick={() => {
              clearResume();
              const url = new URL(window.location.href);
              url.searchParams.delete("game");
              url.hash = "";
              window.location.href = url.toString();
            }}
          >
            back to the start
          </button>
        </div>
      </div>
    );
  }

  // ---- Between chapters: one ready gate straight into the next chapter ----
  if (state.phase === "event_intro") {
    return (
      <div className="app fade-in">
        {strangerControls}
        {/* One chain, not two independent ternaries. The scene description
            and the progress line used to be rendered by separate conditions,
            so a non-null `currentEvent` put the PREVIOUS scene's setup
            underneath "building the next scene…". While we're generating,
            there is no scene to show. */}
        <div className="event-intro">
          {/* A scene that failed to build said nothing at all: the server
              emitted E.ERROR to one socket, this screen never rendered
              mp.error, and both clients simply reappeared at the gate they had
              just passed. The gate below is genuinely live — the server clears
              ready flags before it generates — so this is a message next to a
              working retry, not a dead end. It sits above the ternary because
              it is true of the failed state regardless of which branch renders.
              Cleared the moment a generation starts (see E.GENERATING). */}
          {mp.error && !mp.generating && (
            <p className="error intro-error" role="alert">
              {mp.error}
            </p>
          )}
          {mp.generating ? (
            <p className="dim" role="status" aria-live="polite">
              building the next scene…
            </p>
          ) : state.currentEvent ? (
            <>
              <p className="age-marker">— age {state.currentEvent.age} —</p>
              <p className="event-description">{state.currentEvent.description}</p>
              <ReadyToggle
                ready={meReady}
                onToggle={mp.ready}
                label="ready to begin"
                players={mp.players}
              />
            </>
          ) : (
            <>
              <p className="dim">the story continues…</p>
              <ReadyToggle
                ready={meReady}
                onToggle={mp.ready}
                label="ready for the next chapter"
                players={mp.players}
              />
            </>
          )}
        </div>
        {handoffUi}
      </div>
    );
  }

  // ---- Family chat / sidebar / adult chat ----
  if (state.phase === "family_chat" || state.phase === "sidebar" || state.phase === "adult_chat") {
    const inputDisabled = mp.isStreaming || inOtherSidebar || mp.sceneEnding;
    // Per-scene transcript. `state.messages` is cumulative for the whole game,
    // so without this the previous scene's conversation renders underneath the
    // new scene's header. Every message is stamped with the event it belongs
    // to server-side; the play screen just never read it. Debrief messages are
    // the parents alone at night — they belong to the debrief screen, not
    // here, and (unlike the family chat) they don't consume the scene cap.
    //
    // This now applies to adult_chat too. It used to be exempted because
    // START_ADULT_CHAT left `currentEventNumber` pinned to the final childhood
    // scene, so the two shared a number and filtering would have hidden the
    // adult conversation. START_ADULT_CHAT advances the number now (it appends
    // to `events` exactly like START_EVENT), so the adult conversation is its
    // own scene and the unfiltered stopgap would render the last childhood
    // conversation above it — the very bug this filter exists to fix.
    const sceneMessages = state.messages.filter(
      (m) => m.eventNumber === state.currentEventNumber && m.chatType !== "debrief"
    );
    return (
      <div className="app fade-in">
        {strangerControls}
        <div className="chat-portrait-header">
          <ChildPortrait
            age={state.phase === "adult_chat" ? 22 : (state.currentEvent?.age ?? 3)}
            size={64}
            gameId={mp.gameId}
            gender={state.childGender}
          />
          <p className="age-marker">
            {state.phase === "adult_chat" ? "— adulthood —" : `— age ${state.currentEvent?.age} —`}
            {state.currentEventNumber > 0 && state.phase !== "adult_chat" && (
              <span className="event-count"> · {state.currentEventNumber} of {state.totalEvents}</span>
            )}
          </p>
        </div>

        {state.currentEvent?.description && state.phase !== "adult_chat" && (
          <p className="event-context">{state.currentEvent.description}</p>
        )}

        {inMySidebar && <p className="sidebar-banner">private conversation</p>}
        {inOtherSidebar && (
          <p className="sidebar-banner dim">the other parent is talking privately…</p>
        )}

        <div className="chat">
          <MessageList
            messages={sceneMessages}
            streamingMessage={mp.streamingMessage}
            childName={state.childName}
            players={mp.players}
            mySlot={mySlot}
          />
          <MessageInput
            onSend={mp.sendMessage}
            disabled={inputDisabled}
            messagesRemaining={state.messagesRemaining}
            onTyping={mp.setTyping}
            partnerTyping={mp.partnerTyping}
            partnerName={partnerName}
          />
          {mp.sceneEnding && (
            <p className="dim scene-ending">
              {/* One flag, two exits. "the moment passes..." is scene-end copy
                  and reads wrong for the endgame, where what is actually
                  happening is the report card being written. */}
              {state.phase === "adult_chat"
                ? "writing the report card..."
                : "the moment passes..."}
            </p>
          )}
          <div className="chat-controls">
            {inMySidebar && (
              <button className="btn btn-secondary" onClick={mp.endSidebar} disabled={mp.isStreaming}>
                rejoin family
              </button>
            )}
            {!sidebarActive && !mp.sceneEnding && (
              // Two different exits behind one button. "walk away" ends a
              // childhood scene (psychologist → debrief). "finish → report
              // card" ends the game, and must call generateReportCard: the
              // server's endChat returns silently on its
              // `phase !== "family_chat"` guard, which is what made this
              // control dead — it looked live, did nothing, and said nothing.
              <button
                className="btn btn-secondary"
                onClick={state.phase === "adult_chat" ? mp.generateReportCard : mp.endChat}
                disabled={mp.isStreaming}
              >
                {state.phase === "adult_chat" ? "finish → report card" : "walk away"}
              </button>
            )}
          </div>
        </div>
        {handoffUi}
      </div>
    );
  }

  if (state.phase === "processing") {
    return (
      <div className="app">
        {strangerControls}
        {/* No `streamingText`. The only thing streaming during `processing` is
            the psychologist's identity document, and `ProcessingScreen` renders
            `streamingText` INSTEAD of its fragments — so passing it would put
            raw internal analysis of the child on screen in place of the writing
            that exists to cover this wait.

            Solo already decided this ("Psychologist output is internal —
            fragments show on processing screen instead", useGame.endChat, which
            is why it never populates streamingDocText during end-chat).
            Multiplayer diverged silently and nobody could tell, because this
            screen never rendered here at all until the `processing` phase
            started being broadcast. It renders now; it has to match. */}
        <ProcessingScreen childName={state.childName} age={state.currentEvent?.age} gameId={mp.gameId} />
        {handoffUi}
      </div>
    );
  }

  // ---- Dark Play Plan 3: consult / therapy / cps_review ----
  // Reuse the same shared screens SoloGame (Task 5) renders. Solo advances
  // immediately on its single onContinue; here both parents must ready up
  // before the server's READY-in-<phase> branch applies the decay +
  // END_INTERVENTION and moves everyone on. The gate itself is a genuine
  // two-player barrier (see server/tests/ready-race.test.ts) and stays.
  //
  // What changed: the screen used to be REPLACED by a ReadyToggle the moment
  // you pressed its own "continue"/"conclude" — two screens, two buttons, and
  // the intervention text yanked away while you waited for your partner to
  // finish reading it. Now the screen stays mounted, its own button IS the
  // ready action (one interaction), and a thin strip below reports the count
  // and offers "not yet". `.gate-readied` dims the screen's own button once
  // you've readied so it doesn't read as unpressed — a second press would be
  // a harmless no-op anyway, since setReady(true) is idempotent server-side.
  const ladderWrapper = `app fade-in${meReady ? " gate-readied" : ""}`;

  if (state.phase === "consult") {
    return (
      <div className={ladderWrapper}>
        <ConsultScreen
          text={state.interventionText ?? ""}
          onContinue={() => mp.ready(true)}
        />
        <ReadyStrip ready={meReady} onCancel={() => mp.ready(false)} players={mp.players} />
        {handoffUi}
      </div>
    );
  }

  if (state.phase === "cps_review") {
    return (
      <div className={ladderWrapper}>
        <CpsScreen
          text={state.interventionText ?? ""}
          onContinue={() => mp.ready(true)}
        />
        <ReadyStrip ready={meReady} onCancel={() => mp.ready(false)} players={mp.players} />
        {handoffUi}
      </div>
    );
  }

  if (state.phase === "therapy") {
    const parentTurns = (state.therapyMessages ?? []).filter((m) => m.speaker === "parent").length;
    return (
      <div className={ladderWrapper}>
        <TherapyScreen
          messages={state.therapyMessages ?? []}
          // The server streams the therapist's reply via the same
          // DOC_CHUNK event other doc-generation flows use, but (unlike
          // endChat's identity doc) never follows it with DOC_DONE, so
          // mp.streamingDocText is never cleared back to "" here — wiring
          // it up would leave TherapyScreen's `canSend` permanently
          // false after the first reply. The transcript still updates
          // normally via the STATE rebroadcast once the reply finishes.
          streamingReply={undefined}
          canSend={parentTurns < THERAPY_TURN_CAP}
          onSend={mp.sendTherapyMessage}
          onConclude={() => mp.ready(true)}
        />
        <ReadyStrip ready={meReady} onCancel={() => mp.ready(false)} players={mp.players} />
        {handoffUi}
      </div>
    );
  }

  // ---- Debrief ----
  // The screen sets up a private conversation between the two parents and,
  // until now, offered no way to have it. The kid is asleep: no kid presence,
  // no LLM turn, nothing generating between them — the one screen in the game
  // where two humans just talk. The conversation is optional; the "next
  // chapter" gate below it is unchanged and is still what advances the game.
  if (state.phase === "debrief") {
    // Both clauses matter. chatType keeps the family chat out; eventNumber
    // keeps chapter 1's debrief out of chapter 3's, since END_DEBRIEF never
    // resets `currentEventNumber`.
    const debriefMessages = state.messages.filter(
      (m) => m.chatType === "debrief" && m.eventNumber === state.currentEventNumber
    );
    return (
      <div className="app fade-in">
        {strangerControls}
        <div className="debrief-enhanced">
          <div className="debrief-text-block">
            <p className="debrief-line-1">later that night</p>
            <p className="debrief-line-2">the kids are asleep. it's just you two.</p>
          </div>
          <div className="chat debrief-chat">
            {debriefMessages.length > 0 && (
              <MessageList
                messages={debriefMessages}
                // Nothing streams here — there is no kid to answer.
                streamingMessage=""
                childName={state.childName}
                players={mp.players}
                mySlot={mySlot}
              />
            )}
            <MessageInput
              onSend={mp.sendDebriefMessage}
              // No LLM waiting state: never disabled, never latched on
              // isStreaming (which the kid's reply owns and which nothing
              // would ever clear here).
              disabled={false}
              // No messagesRemaining: the debrief doesn't consume the
              // per-scene cap, so it must not show the cap's dots.
              onTyping={mp.setTyping}
              partnerTyping={mp.partnerTyping}
              partnerName={partnerName}
              placeholder="say something to your co-parent…"
              // Let the prose beat land before the keyboard covers it.
              autoFocus={false}
            />
          </div>
          {/* Same surface as event_intro, and required for the same reason.
              The READY catch broadcasts room-wide for EVERY branch, and the
              debrief gate is the one that runs the intervention rungs, the
              epilogue and the removal epilogue — all model calls, all able to
              fail. Without this the failure would be broadcast and still
              unrendered here, which is the bug wearing a new hat. */}
          {mp.error && (
            <p className="error intro-error" role="alert">
              {mp.error}
            </p>
          )}
          <ReadyToggle
            ready={meReady}
            onToggle={mp.ready}
            label="next chapter"
            players={mp.players}
          />
        </div>
        {handoffUi}
      </div>
    );
  }

  if (state.phase === "epilogue") {
    return (
      <div className="app fade-in">
        {strangerControls}
        <Endgame epilogue={mp.epilogue} onContinue={mp.generateReportCard} />
      </div>
    );
  }

  if (state.phase === "report_card") {
    // Host tools end screens, in order: report card → share step → studio
    // learning → handle exchange (if on). Each waits for the one before it.
    const shareOn = !!(state.strangerRun && state.meetupEnd?.share);
    const learningOn = !!(state.strangerRun && state.meetupEnd?.learning);
    const handlesOn = state.meetupEnd ? state.meetupEnd.handles : true;
    const steps = endSteps(shareOn, mp.shareLatest, learningOn, mp.learningLatest);
    return (
      <div className="app fade-in">
        {strangerControls}
        <ReportCard reportCard={mp.reportCard} childName={state.childName} />
        {shareOn && (
          <ShareStep
            host={state.meetupEnd?.host ?? "your host"}
            view={mp.shareView}
            preview={mp.sharePreview}
            error={mp.shareError}
            onDecide={mp.shareDecision}
          />
        )}
        {steps.learning && (
          <StudioLearning view={mp.learningView} error={mp.learningError} onAnswer={mp.studioLearning} />
        )}
        {state.strangerRun && handlesOn && steps.handles && (
          <HandleExchange state={mp.handleState} onAnswer={mp.answerHandle} onStatus={mp.handleStatus} />
        )}
        {/* Host tools only: a stranger game at a meetup (never the public site). */}
        {state.strangerRun && state.meetupEnd && <AccountLink />}
        {/* The report card screen had no way off it. Same two ways out as solo's. */}
        <div className="report-card-actions" style={{ textAlign: "center", marginTop: "1.5rem", display: "flex", gap: "0.75rem", justifyContent: "center", flexWrap: "wrap" }}>
          {matrixUser && (
            <button className="btn" onClick={() => setShowAlbum(true)}>
              view your family
            </button>
          )}
          <button
            className="btn btn-secondary"
            onClick={() => {
              const url = new URL(window.location.href);
              url.searchParams.delete("game");
              url.hash = "";
              window.location.href = url.toString();
            }}
          >
            back to the start
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="app">
      {strangerControls}
      <p>{state.phase}</p>
    </div>
  );
}

/**
 * "continue on another device" — request a single-use link and show it.
 *
 * The link is shown, copied, and forgotten: nothing here stores it, and the
 * panel closes rather than lingering on screen with a live credential in it.
 * The code inside is bound to this game and this parent's slot, dies on first
 * use, and expires on its own regardless.
 */
function HandoffControl({
  handoff,
  onRequest,
  onDismiss,
}: {
  handoff: { url: string; expiresAt: number } | null;
  onRequest: () => void;
  onDismiss: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  const close = () => {
    setOpen(false);
    setCopied(false);
    onDismiss();
  };

  const copy = async () => {
    if (!handoff) return;
    try {
      await navigator.clipboard.writeText(handoff.url);
      setCopied(true);
    } catch {
      // Clipboard blocked (insecure origin, permissions, older mobile Safari).
      // The field below is selectable, so there is always a manual path.
      setCopied(false);
    }
  };

  if (!open) {
    return (
      <button
        className="btn-plain handoff-open"
        onClick={() => {
          setOpen(true);
          onRequest();
        }}
      >
        continue on another device
      </button>
    );
  }

  const minutesLeft = handoff
    ? Math.max(1, Math.round((handoff.expiresAt - Date.now()) / 60000))
    : 0;

  return (
    <div className="handoff-panel">
      {handoff ? (
        <>
          <p className="dim handoff-hint">
            open this on your phone. it works once, and stops working in about{" "}
            {minutesLeft} minute{minutesLeft === 1 ? "" : "s"}.
          </p>
          <div className="handoff-row">
            <input
              className="handoff-url"
              value={handoff.url}
              readOnly
              onFocus={(e) => e.currentTarget.select()}
              aria-label="one-time link to continue on another device"
            />
            <button className="btn btn-secondary handoff-copy" onClick={copy}>
              {copied ? "copied" : "copy"}
            </button>
          </div>
        </>
      ) : (
        // Never a spinner on its own. The hook re-requests automatically when
        // the socket rejoins (that reconnect is what nulled the link in the
        // first place), but if the re-request is itself lost this is the way
        // out — the alternative is a live-looking panel that can never resolve.
        <div className="handoff-pending">
          <p className="dim handoff-hint" role="status" aria-live="polite">
            making you a link…
          </p>
          <button className="btn-plain handoff-retry" onClick={onRequest}>
            try again
          </button>
        </div>
      )}
      <button className="btn-plain handoff-close" onClick={close}>
        done
      </button>
    </div>
  );
}

/**
 * The waiting half of a ready gate, without a button that arms it — for
 * screens that already have their own "continue"/"conclude" action (the
 * consult/therapy/CPS ladder). Keeps the gate visible and cancellable
 * without demanding a second press to enter it.
 */
function ReadyStrip({
  ready,
  onCancel,
  players,
}: {
  ready: boolean;
  onCancel: () => void;
  players: { ready: boolean }[];
}) {
  const readyCount = players.filter((p) => p.ready).length;
  return (
    <div className="ready-toggle ready-strip">
      {ready && (
        <div className="ready-waiting" role="status" aria-live="polite">
          <div className="guardian-spinner" aria-hidden="true">
            <span></span><span></span><span></span>
          </div>
          <p className="ready-waiting-label">you're ready</p>
          <button className="btn dim ready-cancel" onClick={onCancel}>
            not yet
          </button>
        </div>
      )}
      <p className="dim ready-count">{readyCount} of {players.length} ready</p>
    </div>
  );
}

function ReadyToggle({
  ready,
  onToggle,
  label,
  players,
}: {
  ready: boolean;
  onToggle: (v: boolean) => void;
  label: string;
  players: { ready: boolean }[];
}) {
  const readyCount = players.filter((p) => p.ready).length;
  return (
    <div className="ready-toggle">
      {ready ? (
        <div className="ready-waiting" role="status" aria-live="polite">
          <div className="guardian-spinner" aria-hidden="true">
            <span></span><span></span><span></span>
          </div>
          <p className="ready-waiting-label">you're ready</p>
          <button className="btn dim ready-cancel" onClick={() => onToggle(false)}>
            not yet
          </button>
        </div>
      ) : (
        <button className="btn" onClick={() => onToggle(true)}>
          {label}
        </button>
      )}
      <p className="dim ready-count">{readyCount} of {players.length} ready</p>
    </div>
  );
}
