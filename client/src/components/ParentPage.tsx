import { useEffect, useState } from "react";
import { PRIVACY_URL } from "../links";
import { decideAsParent, fetchParentView, type ParentDecision, type ParentView } from "../kidAccount";

/**
 * The page behind the link in a parent's email. COPY: pending Liz review.
 * Opening it changes nothing (mail scanners open links): only a press does.
 */
export function ParentPage({ link }: { link: string }) {
  const [view, setView] = useState<ParentView | null | "loading">("loading");
  const [partnerOk, setPartnerOk] = useState(false);
  const [done, setDone] = useState<ParentDecision | null>(null);
  const [sure, setSure] = useState(false);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    fetchParentView(link)
      .then((v) => { if (live) { setView(v); setPartnerOk(!!v?.partnerOk); } })
      .catch(() => { if (live) { setView(null); setError(true); } });
    return () => { live = false; };
  }, [link]);

  const decide = async (d: ParentDecision) => {
    setBusy(true);
    setError(false);
    try {
      if (!(await decideAsParent(link, d, partnerOk))) return setView(null);
      if (d === "yes") setView((v) => (v && v !== "loading" ? { ...v, confirmed: true, partnerOk } : v));
      setSure(false);
      setDone(d);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  };

  /** Counts the games again first: their kid may have started one since this page opened. */
  const askDelete = async () => {
    setBusy(true);
    setError(false);
    try {
      const v = await fetchParentView(link);
      setView(v);
      setSure(!!v);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  };

  if (view === "loading") return <div className="lobby" aria-busy="true" />;

  if (view === null) {
    return (
      <div className="kid-step">
        <h1>{error ? "something went wrong" : "this link doesn't work any more"}</h1>
        <p>{error ? "Reload the page to try again." : "It was used to say no, it ran out, or a newer email replaced it. If your kid still wants to play, they can ask you again from the game."}</p>
      </div>
    );
  }

  if (done && done !== "yes") {
    return (
      <div className="kid-step" data-testid="parent-done">
        <h1>done</h1>
        <p>
          {done === "delete"
            ? "They can't play any more. Their games and your email are deleted from the game."
            : "They can't play, and your email is deleted from the game."}
        </p>
      </div>
    );
  }

  const partnerBox = (
    <label className="parent-check">
      <input type="checkbox" checked={partnerOk} onChange={(e) => setPartnerOk(e.target.checked)} data-testid="parent-partner-ok" />
      <span>They may also play with a grown-up partner. The two of them can type to each other.</span>
    </label>
  );

  if (view.confirmed) {
    return (
      <div className="kid-step" data-testid="parent-manage">
        <h1>{done === "yes" ? "thank you, they can play" : "your kid can play"}</h1>
        <p>Keep our email. The same link brings you back here to change your answer.</p>
        {partnerBox}
        <button className="btn" disabled={busy || partnerOk === view.partnerOk} onClick={() => void decide("yes")}>save</button>
        <hr />
        <button className="btn btn-secondary" disabled={busy} onClick={() => void decide("stop")}>stop them playing</button>
        {sure ? (
          <button className="btn btn-secondary parent-danger" disabled={busy} onClick={() => void decide("delete")} data-testid="parent-delete">
            yes, delete {view.games === 1 ? "1 game" : `${view.games} games`} for good
          </button>
        ) : (
          <button className="btn btn-secondary" disabled={busy} onClick={() => void askDelete()}>stop them and delete their games</button>
        )}
        {sure && <p className="dim kid-step-small">A game they played with a partner is deleted for both of them. This can't be undone.</p>}
        {error && <p className="error" role="alert">That didn't go through. Try again.</p>}
      </div>
    );
  }

  return (
    <div className="kid-step parent-page" data-testid="parent-ask">
      <h1>can they play?</h1>
      <p>Someone under 18 says you're their parent or guardian, and wants to play Raising Intelligences.</p>
      <h2>what the game is</h2>
      <p>They play a parent, and raise an AI child from small to grown up by typing to it. The child is an AI, not a person. Some scenes are hard: arguments, trouble at school, secrets.</p>
      <h2>what we keep</h2>
      <ul>
        <li>What they type, and the story it makes, on our server until one of you asks us to delete it. It also goes to the AI companies that write the replies, and into our logs of those replies.</li>
        <li>Our safety checks, our staff and our AI agents can read it. We never publish what they wrote.</li>
        <li>About them: only that they're under 18. Not their name, and not their birth year.</li>
        <li>About you: this email address, for as long as they play. It goes on no mailing list.</li>
      </ul>
      {partnerBox}
      <button className="btn" disabled={busy} onClick={() => void decide("yes")} data-testid="parent-yes">I'm their parent or guardian, and yes</button>
      <button className="btn btn-secondary" disabled={busy} onClick={() => void decide("no")} data-testid="parent-no">no</button>
      <p className="dim kid-step-small">If you say no, or do nothing for 7 days, we delete your email. <a href={PRIVACY_URL} target="_blank" rel="noopener noreferrer">privacy</a></p>
      {error && <p className="error" role="alert">That didn't go through. Try again.</p>}
    </div>
  );
}
