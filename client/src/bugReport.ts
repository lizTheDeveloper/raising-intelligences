import { version } from "../../package.json";
import { track } from "./analytics";
import { mountBugReport } from "./folkfork-bug-report.js";

/**
 * "report a bug", under every screen. The form is the studio's (the
 * folkfork-bug-report files are copies: don't edit them here). A report is what
 * the player types into it, the kind of bug, one of the screen names below and
 * the version. Nothing of the game goes with it: no message, name or game id.
 */

/** App's modes (the first is "choose" there) and the game's phases. Anything else is reported as "other". */
const NAMES = new Set([
  "title", "solo", "multiplayer", "stranger", "card", "notforme", "host", "deck", "account", "hostinvite",
  "start", "lobby", "event_intro", "family_chat", "sidebar", "processing", "debrief", "consult", "therapy",
  "cps_review", "epilogue", "adult_chat", "report_card", "ended",
]);
let screen = "title";
let phase = "";

export function setScreen(mode: string): void {
  const name = mode === "choose" ? "title" : mode;
  screen = NAMES.has(name) ? name : "other";
  phase = "";
}
export function setPhase(name: string | undefined): void {
  phase = name === undefined ? "" : NAMES.has(name) ? name : "other";
}
export const screenName = (): string => (phase ? `${screen}/${phase}` : screen);

/**
 * No form for anyone who told the game they are, or may be, under 18 (the
 * server's rule: a birth year less than 19 years back isn't an adult), nor
 * later on the same device. Only that yes is kept here: never the year.
 */
const KEY = "ri_no_bug_form";
let young = false;
let footer: HTMLElement | null = null;

export function noteUnder18(): void {
  young = true;
  try {
    localStorage.setItem(KEY, "1");
  } catch { /* storage blocked: known for this page only */ }
  footer?.remove();
}
export function noteBirthYear(year: number, now = new Date()): void {
  if (now.getFullYear() - year < 19) noteUnder18();
}

export function bugFormAllowed(): boolean {
  try {
    return !young && localStorage.getItem(KEY) === null;
  } catch {
    return !young;
  }
}

export function mountBugButton(doc: Document = document): void {
  const bug = mountBugReport({
    doc,
    game: "raising-intelligences",
    version,
    screen: screenName,
    allowed: bugFormAllowed,
    note: "Leave out what you and your child said to each other.",
    onSent: (kind) => track("bug_reported", { kind }),
  });
  if (!bug.available()) return;
  footer = doc.createElement("footer");
  footer.className = "bug-foot";
  const button = doc.createElement("button");
  button.type = "button";
  button.dataset.bugReport = "";
  button.textContent = "report a bug";
  footer.append(button);
  doc.body.append(footer);
}
