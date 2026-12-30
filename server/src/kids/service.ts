import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import type { GameRepository } from "../db/repository.js";
import { logger } from "../logger.js";
import { classifyBirthYear } from "../research/age.js";
import { normalizeEmail } from "../research/email.js";
import { readKidConfig } from "./config.js";
import { parentMail, type ParentMailer } from "./mail.js";
import type { KidAccount, KidStore } from "./store.js";

/**
 * Kid accounts: anyone who says they're under 18 plays once a parent has
 * confirmed from their own email. README, "Kid accounts".
 *
 * "Parent" here is always the player's REAL parent or guardian, never the
 * parent they play in the game.
 *
 * What this can't do: know that the address is a parent's, or that a birth
 * year is true. It makes no claim to meet any children's privacy law.
 */

const DAY = 24 * 60 * 60 * 1000;
export const PENDING_MS = 7 * DAY;
export const IDLE_MS = 365 * DAY;
export const NO_MEANS_NO_MS = 30 * DAY;
const MAILS = { perWindow: 3, windowMs: DAY };

export const KID_ACCOUNT_HEADER = "x-kid-account";

/**
 * What stands between a player and playing on.
 *   age       they haven't said how old they are
 *   parent    under 18, and no parent has confirmed
 *   partner   their parent said yes to playing alone only
 *   two_kids  the other player is under 18 too
 */
export type KidNeed = "age" | "parent" | "partner" | "two_kids";

export const NEED_TEXT: Record<KidNeed, string> = {
  age: "Tell us the year you were born first.",
  parent: "You're under 18, so a parent has to say yes first. Reload the page to ask them.",
  partner: "Your parent said yes to playing on your own, not with a partner.",
  two_kids: "Two players under 18 can't share a game. One of you has to be a grown-up.",
};

export type KidStatus = "none" | "pending" | "confirmed";
export type AskResult =
  | { ok: true; secret?: string; status: KidStatus; mail: "sent" | "already_written" }
  | { ok: false; reason: "bad_email" | "mail_failed" };
export type ParentDecision = "yes" | "no" | "stop" | "delete";

const sha256 = (v: string) => createHash("sha256").update(v).digest("hex");
const validToken = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{20,100}$/.test(v);

/** The seat of a player who plays alone. */
export const SOLO_SEAT = "solo";
/** A two-player seat, named by its token's hash (never the token). */
export const seatKey = (playerToken: string): string => sha256(playerToken);

export class KidAccounts {
  /** Set by routes/game.ts: erases a game exactly as a player's own delete does. */
  deleteGame: ((gameId: string) => Promise<void>) | null = null;

  constructor(
    private readonly store: KidStore,
    private readonly repo: Pick<GameRepository, "getIsAdult">,
    private readonly mailer: ParentMailer,
    private readonly now: () => number = Date.now,
  ) {}

  active(): boolean {
    return readKidConfig().on;
  }

  logState(): void {
    const c = readKidConfig();
    if (!c.on) return logger.info("kid_accounts", { on: false });
    logger.info("kid_accounts", { on: true, mail: !!c.mailKey, hashKey: !!c.hashKey });
    if (!c.hashKey) logger.error("kid_accounts_unconfigured", { hint: "RI_KID_HASH_KEY (32+ bytes) is missing: no parent can be written to, so nobody under 18 can start" });
  }

  // ---- The kid's side ----

  private async accountOf(secret: unknown): Promise<KidAccount | null> {
    return validToken(secret) ? this.store.bySecret(sha256(secret)) : null;
  }

  async status(secret: unknown): Promise<{ status: KidStatus; partnerOk: boolean }> {
    const a = await this.accountOf(secret);
    return { status: !a ? "none" : a.confirmedAt === null ? "pending" : "confirmed", partnerOk: !!a?.partnerOk };
  }

  /**
   * Writes to a parent. With the secret of an account still waiting, it
   * corrects the address or sends again; the older link stops working.
   */
  async ask(rawEmail: unknown, secret?: unknown): Promise<AskResult> {
    const email = normalizeEmail(rawEmail);
    if (!email) return { ok: false, reason: "bad_email" };
    const config = readKidConfig();
    if (!config.hashKey) return { ok: false, reason: "mail_failed" };
    const existing = await this.accountOf(secret);
    if (existing?.confirmedAt) return { ok: true, status: "confirmed", mail: "already_written" };

    if (!(await this.store.takeMail(this.addressHash(email, config.hashKey), this.now(), MAILS))) {
      // Said the same way for "three today" and "they told us no", so a kid can't read a parent's answer here.
      return { ok: true, status: existing ? "pending" : "none", mail: "already_written" };
    }
    const link = randomBytes(32).toString("base64url");
    try {
      await this.mailer.send(parentMail(email, `${config.publicBaseUrl}/#parent=${link}`));
    } catch (err) {
      logger.error("parent_mail_failed", { error: err instanceof Error ? err.message : String(err) });
      return { ok: false, reason: "mail_failed" };
    }
    if (existing && (await this.store.replacePending(existing.id, { linkHash: sha256(link), parentEmail: email }))) {
      if (existing.parentEmail !== email) await this.forgetAddress(existing.parentEmail);
      return { ok: true, status: "pending", mail: "sent" };
    }
    const fresh = randomBytes(32).toString("base64url");
    await this.store.create({ id: randomUUID(), secretHash: sha256(fresh), linkHash: sha256(link), parentEmail: email, at: this.now() });
    return { ok: true, secret: fresh, status: "pending", mail: "sent" };
  }

  // ---- The parent's side ----

  async parentView(link: unknown): Promise<{ confirmed: boolean; partnerOk: boolean; games: number } | null> {
    const a = validToken(link) ? await this.store.byLink(sha256(link)) : null;
    return a && { confirmed: a.confirmedAt !== null, partnerOk: a.partnerOk, games: (await this.store.gamesOf(a.id)).length };
  }

  /** False when the link leads nowhere (never existed, replaced, or already used to say no). */
  async decide(link: unknown, decision: ParentDecision, partnerOk: boolean): Promise<boolean> {
    const a = validToken(link) ? await this.store.byLink(sha256(link)) : null;
    if (!a) return false;
    if (decision === "yes") return this.store.confirm(a.id, partnerOk, this.now());
    if (decision === "delete") {
      // Games first: if one can't be erased, the link still works for another try.
      for (const gameId of await this.store.gamesOf(a.id)) await this.deleteGame!(gameId);
    }
    if (decision === "no") {
      const key = readKidConfig().hashKey;
      if (key) await this.store.blockMail(this.addressHash(a.parentEmail, key), this.now(), this.now() + NO_MEANS_NO_MS);
    }
    await this.removeAccount(a);
    logger.info("kid_account_removed", { why: decision });
    return true;
  }

  // ---- The game's side ----

  /** What a new player says about their age. `null` is a missing or impossible answer. */
  classify(birthYear: unknown, hadBirthday: unknown): boolean | null {
    const r = classifyBirthYear(birthYear, new Date(this.now()), hadBirthday === true);
    return r.ok ? r.isAdult : null;
  }

  /** May this player take a new seat? Returns the account to file the seat under. */
  async admit(p: { isAdult: boolean | null; secret: unknown; partner: boolean; gameId?: string; others?: string[] }): Promise<{ need: KidNeed } | { need: null; accountId: string | null }> {
    if (p.isAdult === null) return { need: "age" };
    if (p.isAdult) return { need: null, accountId: null };
    const a = await this.accountOf(p.secret);
    if (!a || a.confirmedAt === null) return { need: "parent" };
    if (p.partner && !a.partnerOk) return { need: "partner" };
    if (p.gameId && (await this.otherKid(p.gameId, p.others ?? [], a.id))) return { need: "two_kids" };
    return { need: null, accountId: a.id };
  }

  fileSeat(gameId: string, seat: string, isAdult: boolean, accountId: string | null): Promise<void> {
    return this.store.saveSeat(gameId, seat, { isAdult, accountId });
  }

  async isKidSeat(gameId: string, seat: string): Promise<boolean> {
    return (await this.store.getSeat(gameId, seat))?.isAdult === false;
  }

  /** What this seat still needs before it plays on, or null. A game from before kid accounts asks its player's age once. */
  async need(gameId: string, seat: string, secret?: unknown, others: string[] = []): Promise<KidNeed | null> {
    const row = await this.store.getSeat(gameId, seat);
    const isAdult = row?.isAdult ?? (seat === SOLO_SEAT ? await this.repo.getIsAdult(gameId) : null);
    if (isAdult === null) return "age";
    if (isAdult) return null;
    let a = row?.accountId ? await this.store.byId(row.accountId) : null;
    if (!a || a.confirmedAt === null) {
      a = await this.accountOf(secret);
      if (!a || a.confirmedAt === null) return "parent";
      await this.store.saveSeat(gameId, seat, { isAdult: false, accountId: a.id });
    }
    if (seat !== SOLO_SEAT) {
      if (!a.partnerOk) return "partner";
      if (await this.otherKid(gameId, others, a.id)) return "two_kids";
    }
    if (this.now() - a.lastUsedAt > DAY) await this.store.touch(a.id, this.now());
    return null;
  }

  private async otherKid(gameId: string, seats: string[], accountId: string): Promise<boolean> {
    for (const s of seats) {
      const row = await this.store.getSeat(gameId, s);
      if (row && !row.isAdult && row.accountId !== accountId) return true;
    }
    return false;
  }

  // ---- Keeping as little as possible ----

  async purge(): Promise<number> {
    const now = this.now();
    const old = await this.store.expired({ pendingBefore: now - PENDING_MS, idleBefore: now - IDLE_MS });
    for (const a of old) await this.removeAccount(a);
    await this.store.purgeMailLimits(now - MAILS.windowMs, now);
    if (old.length) logger.info("kid_accounts_purged", { count: old.length });
    return old.length;
  }

  /** Purges now and every six hours. Runs even with the feature off, so switching it off strands no email. */
  startPurge(intervalMs = 6 * 60 * 60 * 1000): () => void {
    const run = () => void this.purge().catch((err) => logger.error("kid_accounts_purge_failed", { error: err instanceof Error ? err.message : String(err) }));
    run();
    const t = setInterval(run, intervalMs);
    t.unref();
    return () => clearInterval(t);
  }

  private async removeAccount(a: KidAccount): Promise<void> {
    await this.store.remove(a.id);
    await this.forgetAddress(a.parentEmail);
  }

  private async forgetAddress(email: string): Promise<void> {
    await this.mailer.forget(email).catch((err) => logger.error("parent_mail_forget_failed", { error: err instanceof Error ? err.message : String(err) }));
  }

  private addressHash(email: string, key: string): string {
    return createHmac("sha256", key).update(email.toLowerCase()).digest("hex");
  }
}
