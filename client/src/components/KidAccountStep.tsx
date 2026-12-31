import { useEffect, useState } from "react";
import { PRIVACY_URL } from "../links";
import { askParent, fetchKidState, settleAge, type AskOutcome, type KidNeed, type PlayerAge } from "../kidAccount";
import { AgeFields, finishedAge, type AgeInput } from "./AgeFields";

const POLL_MS = 5000;

/**
 * COPY on this page: pending Liz review.
 * "your real parent": in this game the player is a parent too, so every
 * screen here says which one it means.
 */

const PROBLEM: Partial<Record<AskOutcome, string>> = {
  bad_email: "that doesn't look like an email address. check it and try again.",
  too_many: "too many tries from here. wait ten minutes, then try again.",
  failed: "we couldn't send the email. try again in a minute.",
};

/** Asks a player under 18 for a parent's email, then waits for the parent's yes. */
export function KidAccountStep({ partner, onReady, onBack }: { partner: boolean; onReady: () => void; onBack: () => void }) {
  const [view, setView] = useState<"loading" | "form" | "waiting" | "solo_only">("loading");
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    const ready = () => { live = false; onReady(); };
    const check = async () => {
      const s = await fetchKidState();
      if (!live) return;
      if (s.status === "confirmed") return partner && !s.partnerOk ? setView("solo_only") : ready();
      setView((v) => (s.status === "pending" ? (v === "form" ? v : "waiting") : v === "waiting" ? v : "form"));
    };
    void check();
    const t = setInterval(() => { if (document.visibilityState === "visible") void check(); }, POLL_MS);
    return () => { live = false; clearInterval(t); };
    // onReady is an inline closure in both callers; the poll only needs the first one.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [partner]);

  const ask = async () => {
    if (!email.trim() || busy) return;
    setBusy(true);
    setNote(null);
    const r = await askParent(email.trim());
    setBusy(false);
    if (r === "confirmed") return; // the next check moves on
    if (PROBLEM[r]) return setNote(PROBLEM[r]!);
    setNote(r === "already_written" ? "we've already written to that address today. ask them to look for our email." : null);
    setView("waiting");
  };

  if (view === "loading") return <div className="lobby" aria-busy="true" />;

  if (view === "solo_only") {
    return (
      <div className="kid-step" data-testid="kid-solo-only">
        <h1>on your own, for now</h1>
        <p>your real parent said yes to playing by yourself, not with a partner.</p>
        <p className="dim">if they change their mind, the link in our email still works for them. this page will notice.</p>
        <button className="btn" onClick={onBack}>back</button>
      </div>
    );
  }

  if (view === "waiting") {
    return (
      <div className="kid-step" data-testid="kid-waiting">
        <h1>waiting for your real parent</h1>
        <p role="status">{note ?? "we wrote to them. ask them to open our email and press yes."}</p>
        <p className="dim">leave this page open and it'll move on by itself, or come back later on this same device.</p>
        <button className="btn btn-secondary" onClick={() => { setNote(null); setView("form"); }}>wrong address, or send again</button>
        <button className="btn-link" onClick={onBack}>back</button>
      </div>
    );
  }

  return (
    <div className="kid-step" data-testid="kid-ask">
      <h1>first, ask your real parent</h1>
      <p>not the parent you play in the game. we need a yes from your own parent or guardian before you can play.</p>
      <form onSubmit={(e) => { e.preventDefault(); void ask(); }}>
        <label className="dim" htmlFor="parent-email">your parent or guardian's email</label>
        <input id="parent-email" className="name-input" type="email" autoComplete="off" autoFocus value={email} onChange={(e) => setEmail(e.target.value)} data-testid="parent-email" />
        {note && <p className="error" role="alert">{note}</p>}
        <button className="btn" type="submit" disabled={!email.trim() || busy} data-testid="btn-ask-parent">{busy ? "sending…" : "ask them"}</button>
      </form>
      <p className="dim kid-step-small">
        we use it to ask them and nothing else. if they say no, or don't answer in 7 days, we delete it. don't put your own email here.{" "}
        <a href={PRIVACY_URL} target="_blank" rel="noopener noreferrer">privacy</a>
      </p>
      <button className="btn-link" onClick={onBack}>back</button>
    </div>
  );
}

/** Whatever stops a game that's already under way: an age it never had, a parent's yes, or a pairing we don't allow. */
export function KidNeedScreen({ need, partner, onAge, onReady, onBack }: {
  need: KidNeed; partner: boolean; onAge: (age: PlayerAge) => void; onReady: () => void; onBack: () => void;
}) {
  const [age, setAge] = useState<AgeInput>({ year: "" });
  if (need === "parent" || need === "partner") return <KidAccountStep partner={partner} onReady={onReady} onBack={onBack} />;
  if (need === "two_kids") {
    return (
      <div className="kid-step" data-testid="kid-two-kids">
        <h1>one of you has to be a grown-up</h1>
        <p>two players under 18 can't share a game. you can each raise a child on your own.</p>
        <button className="btn" onClick={onBack}>back</button>
      </div>
    );
  }
  const done = finishedAge(age);
  return (
    <div className="kid-step" data-testid="kid-age">
      <h1>one question first</h1>
      <p className="dim">your story is saved. we just need this before you go on.</p>
      <form className="start-form" onSubmit={(e) => { e.preventDefault(); if (done) onAge(settleAge(done)); }}>
        <AgeFields value={age} onChange={setAge} askBirthday />
        <button className="btn" type="submit" disabled={!done}>continue</button>
      </form>
    </div>
  );
}
