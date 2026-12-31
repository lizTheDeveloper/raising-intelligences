/**
 * Kid accounts, client side: a player under 18 needs a parent's confirmed
 * email (server/src/kids/). "Parent" is always the player's real parent or
 * guardian, never the parent they play in the game.
 *
 * DOM-free apart from guarded storage, so it runs under `node --test`. The
 * server decides everything; this only picks which screen to show first.
 * No age, birth year or email here is ever stored or tracked.
 */

export type KidNeed = "age" | "parent" | "partner" | "two_kids";
export type KidStatus = "none" | "pending" | "confirmed";
export interface PlayerAge { birthYear: number; hadBirthday?: boolean }
export interface KidState { on: boolean; status: KidStatus; partnerOk: boolean }

export const KID_ACCOUNT_HEADER = "x-kid-account";
const SECRET_KEY = "ri_kid_account";
const KID_ANSWER_KEY = "ri_age_answer";
/** After someone here says they're under 18, a second try at the question today doesn't change it. */
const ANSWER_HOLDS_MS = 24 * 60 * 60 * 1000;

const OFF: KidState = { on: false, status: "none", partnerOk: false };

function read(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
function write(key: string, value: string | null): void {
  try { if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value); } catch { /* not remembered */ }
}

export const kidSecret = (): string | null => read(SECRET_KEY);
export function kidHeaders(): Record<string, string> {
  const s = kidSecret();
  return s ? { [KID_ACCOUNT_HEADER]: s } : {};
}

/** "ask_birthday": they turn 18 this year, so the year alone can't say. */
export type AgeBand = "adult" | "kid" | "ask_birthday";
export function ageBand(age: PlayerAge, now: Date = new Date()): AgeBand {
  const gap = now.getFullYear() - age.birthYear;
  if (gap >= 19) return "adult";
  if (gap === 18) return age.hadBirthday === undefined ? "ask_birthday" : age.hadBirthday ? "adult" : "kid";
  return "kid";
}

/** The answer to act on: today's first "under 18" on this device stands. Pass the finished age. */
export function settleAge(age: PlayerAge, now: Date = new Date()): PlayerAge {
  const at = Number(read(KID_ANSWER_KEY) ?? 0);
  if (at && now.getTime() - at < ANSWER_HOLDS_MS) return { birthYear: now.getFullYear() - 17 };
  if (ageBand(age, now) === "kid") write(KID_ANSWER_KEY, String(now.getTime()));
  return age;
}

const api = () => `${import.meta.env.BASE_URL}api/kid-account`;

export async function fetchKidState(): Promise<KidState> {
  try {
    const res = await fetch(api(), { headers: kidHeaders() });
    if (!res.ok) return OFF;
    const b = (await res.json()) as Partial<KidState>;
    if (!b.on) return OFF;
    // The account is gone (a parent took it back, or it ran out): ask afresh.
    if (b.status === "none") write(SECRET_KEY, null);
    return { on: true, status: b.status ?? "none", partnerOk: !!b.partnerOk };
  } catch {
    return OFF;
  }
}

export type AskOutcome = "sent" | "already_written" | "confirmed" | "bad_email" | "too_many" | "failed";

export async function askParent(parentEmail: string): Promise<AskOutcome> {
  try {
    const res = await fetch(api(), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...kidHeaders() },
      body: JSON.stringify({ parentEmail }),
    });
    if (res.status === 400) return "bad_email";
    if (res.status === 429) return "too_many";
    if (!res.ok) return "failed";
    const b = (await res.json()) as { secret?: string; status: KidStatus; mail: "sent" | "already_written" };
    if (b.secret) write(SECRET_KEY, b.secret);
    return b.status === "confirmed" ? "confirmed" : b.mail;
  } catch {
    return "failed";
  }
}

/** The `need` in a 403's body, or null. */
export function needFrom(status: number, body: unknown): KidNeed | null {
  const need = status === 403 && body && typeof body === "object" ? (body as { need?: unknown }).need : null;
  return need === "age" || need === "parent" || need === "partner" || need === "two_kids" ? need : null;
}

// ---- The parent's page (#parent=<link>, from their email) ----

const PARENT_RE = /^#parent=([A-Za-z0-9_-]{20,100})$/;
export const parentLinkIn = (hash: string): string | null => PARENT_RE.exec(hash)?.[1] ?? null;

/** Reads the parent's link and takes it out of the address bar and history. */
export function takeParentLink(): string | null {
  const link = parentLinkIn(window.location.hash);
  if (link) window.history.replaceState(null, "", window.location.pathname + window.location.search);
  return link;
}

export interface ParentView { confirmed: boolean; partnerOk: boolean; games: number }
export type ParentDecision = "yes" | "no" | "stop" | "delete";

async function post(path: string, body: unknown): Promise<Response> {
  return fetch(`${api()}/parent${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

/** null: the link doesn't work any more. Throws when the server can't be reached. */
export async function fetchParentView(link: string): Promise<ParentView | null> {
  const res = await post("", { link });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(String(res.status));
  return (await res.json()) as ParentView;
}

export async function decideAsParent(link: string, decision: ParentDecision, partnerOk = false): Promise<boolean> {
  const res = await post("/decide", { link, decision, partnerOk });
  if (res.status === 404) return false;
  if (!res.ok) throw new Error(String(res.status));
  return true;
}
