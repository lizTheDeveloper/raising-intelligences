import type { Pool } from "pg";

/** Storage for kid accounts (migration 039). Holds a parent's email and nothing about the kid. */

export interface KidAccount {
  id: string;
  parentEmail: string;
  /** The parent also said yes to playing with a partner. */
  partnerOk: boolean;
  createdAt: number;
  confirmedAt: number | null;
  lastUsedAt: number;
}

export interface KidSeat {
  isAdult: boolean;
  accountId: string | null;
}

export interface KidStore {
  create(a: { id: string; secretHash: string; linkHash: string; parentEmail: string; at: number }): Promise<void>;
  bySecret(secretHash: string): Promise<KidAccount | null>;
  byLink(linkHash: string): Promise<KidAccount | null>;
  byId(id: string): Promise<KidAccount | null>;
  /** A new address and link for an account nobody has confirmed yet. False once confirmed or gone. */
  replacePending(id: string, r: { linkHash: string; parentEmail: string }): Promise<boolean>;
  /** The parent's yes, or a later change to what it covers. False if the account is gone. */
  confirm(id: string, partnerOk: boolean, at: number): Promise<boolean>;
  touch(id: string, at: number): Promise<void>;
  /** Removes the account and its email. Its seats stay, with no account behind them. */
  remove(id: string): Promise<void>;
  gamesOf(id: string): Promise<string[]>;
  /** Accounts past their time: unconfirmed since `pendingBefore`, or unused since `idleBefore`. */
  expired(t: { pendingBefore: number; idleBefore: number }): Promise<KidAccount[]>;
  getSeat(gameId: string, seat: string): Promise<KidSeat | null>;
  saveSeat(gameId: string, seat: string, s: KidSeat): Promise<void>;
  /**
   * Takes one of today's mails to an address, atomically. False when the day's
   * mails are spent or the address asked not to be written to.
   */
  takeMail(addressHash: string, now: number, limits: { perWindow: number; windowMs: number }): Promise<boolean>;
  blockMail(addressHash: string, now: number, until: number): Promise<void>;
  purgeMailLimits(before: number, now: number): Promise<void>;
  /** In-memory only: the Postgres rows cascade with the game. */
  forgetGame(gameId: string): void;
}

interface Row {
  id: string;
  parent_email: string;
  partner_ok: boolean;
  created_at: string;
  confirmed_at: string | null;
  last_used_at: string;
}

const COLS = "id, parent_email, partner_ok, created_at, confirmed_at, last_used_at";

const toAccount = (r: Row): KidAccount => ({
  id: r.id,
  parentEmail: r.parent_email,
  partnerOk: r.partner_ok,
  createdAt: Number(r.created_at),
  confirmedAt: r.confirmed_at === null ? null : Number(r.confirmed_at),
  lastUsedAt: Number(r.last_used_at),
});

export class PgKidStore implements KidStore {
  constructor(private readonly db: Pick<Pool, "query">) {}

  private async one(where: string, value: string): Promise<KidAccount | null> {
    const { rows } = await this.db.query<Row>(`SELECT ${COLS} FROM kid_accounts WHERE ${where} = $1`, [value]);
    return rows[0] ? toAccount(rows[0]) : null;
  }

  async create(a: { id: string; secretHash: string; linkHash: string; parentEmail: string; at: number }): Promise<void> {
    await this.db.query(
      `INSERT INTO kid_accounts (id, secret_hash, link_hash, parent_email, created_at, last_used_at) VALUES ($1, $2, $3, $4, $5, $5)`,
      [a.id, a.secretHash, a.linkHash, a.parentEmail, a.at],
    );
  }

  bySecret(secretHash: string) { return this.one("secret_hash", secretHash); }
  byLink(linkHash: string) { return this.one("link_hash", linkHash); }
  byId(id: string) { return this.one("id", id); }

  async replacePending(id: string, r: { linkHash: string; parentEmail: string }): Promise<boolean> {
    const res = await this.db.query(
      `UPDATE kid_accounts SET link_hash = $2, parent_email = $3 WHERE id = $1 AND confirmed_at IS NULL`,
      [id, r.linkHash, r.parentEmail],
    );
    return res.rowCount === 1;
  }

  async confirm(id: string, partnerOk: boolean, at: number): Promise<boolean> {
    const res = await this.db.query(
      `UPDATE kid_accounts SET confirmed_at = COALESCE(confirmed_at, $3), partner_ok = $2, last_used_at = $3 WHERE id = $1`,
      [id, partnerOk, at],
    );
    return res.rowCount === 1;
  }

  async touch(id: string, at: number): Promise<void> {
    await this.db.query(`UPDATE kid_accounts SET last_used_at = $2 WHERE id = $1`, [id, at]);
  }

  async remove(id: string): Promise<void> {
    await this.db.query(`DELETE FROM kid_accounts WHERE id = $1`, [id]);
  }

  async gamesOf(id: string): Promise<string[]> {
    const { rows } = await this.db.query<{ game_id: string }>(`SELECT DISTINCT game_id FROM kid_seats WHERE kid_account_id = $1`, [id]);
    return rows.map((r) => r.game_id);
  }

  async expired(t: { pendingBefore: number; idleBefore: number }): Promise<KidAccount[]> {
    const { rows } = await this.db.query<Row>(
      `SELECT ${COLS} FROM kid_accounts WHERE (confirmed_at IS NULL AND created_at < $1) OR last_used_at < $2`,
      [t.pendingBefore, t.idleBefore],
    );
    return rows.map(toAccount);
  }

  async getSeat(gameId: string, seat: string): Promise<KidSeat | null> {
    const { rows } = await this.db.query<{ is_adult: boolean; kid_account_id: string | null }>(
      `SELECT is_adult, kid_account_id FROM kid_seats WHERE game_id = $1 AND seat = $2`, [gameId, seat]);
    return rows[0] ? { isAdult: rows[0].is_adult, accountId: rows[0].kid_account_id } : null;
  }

  async saveSeat(gameId: string, seat: string, s: KidSeat): Promise<void> {
    await this.db.query(
      `INSERT INTO kid_seats (game_id, seat, is_adult, kid_account_id) VALUES ($1, $2, $3, $4)
       ON CONFLICT (game_id, seat) DO UPDATE SET is_adult = EXCLUDED.is_adult, kid_account_id = EXCLUDED.kid_account_id`,
      [gameId, seat, s.isAdult, s.accountId],
    );
  }

  async takeMail(addressHash: string, now: number, limits: { perWindow: number; windowMs: number }): Promise<boolean> {
    const res = await this.db.query(
      `INSERT INTO kid_mail_limits (address_hash, window_start, sent) VALUES ($1, $2::bigint, 1)
       ON CONFLICT (address_hash) DO UPDATE SET
         window_start = CASE WHEN kid_mail_limits.window_start <= $3::bigint THEN EXCLUDED.window_start ELSE kid_mail_limits.window_start END,
         sent         = CASE WHEN kid_mail_limits.window_start <= $3::bigint THEN 1 ELSE kid_mail_limits.sent + 1 END
       WHERE kid_mail_limits.blocked_until <= $2::bigint
         AND (kid_mail_limits.window_start <= $3::bigint OR kid_mail_limits.sent < $4)`,
      [addressHash, now, now - limits.windowMs, limits.perWindow],
    );
    return res.rowCount === 1;
  }

  async blockMail(addressHash: string, now: number, until: number): Promise<void> {
    await this.db.query(
      `INSERT INTO kid_mail_limits (address_hash, window_start, sent, blocked_until) VALUES ($1, $2, 0, $3)
       ON CONFLICT (address_hash) DO UPDATE SET blocked_until = EXCLUDED.blocked_until`,
      [addressHash, now, until],
    );
  }

  async purgeMailLimits(before: number, now: number): Promise<void> {
    await this.db.query(`DELETE FROM kid_mail_limits WHERE window_start < $1 AND blocked_until <= $2`, [before, now]);
  }

  forgetGame(): void { /* ON DELETE CASCADE */ }
}

interface MemAccount extends KidAccount { secretHash: string; linkHash: string }

export class InMemoryKidStore implements KidStore {
  private accounts = new Map<string, MemAccount>();
  private seats = new Map<string, KidSeat & { gameId: string }>();
  private mail = new Map<string, { windowStart: number; sent: number; blockedUntil: number }>();

  private find(ok: (a: MemAccount) => boolean): KidAccount | null {
    for (const a of this.accounts.values()) {
      if (!ok(a)) continue;
      const { secretHash: _s, linkHash: _l, ...pub } = a;
      return pub;
    }
    return null;
  }

  async create(a: { id: string; secretHash: string; linkHash: string; parentEmail: string; at: number }): Promise<void> {
    this.accounts.set(a.id, {
      id: a.id, secretHash: a.secretHash, linkHash: a.linkHash, parentEmail: a.parentEmail,
      partnerOk: false, createdAt: a.at, confirmedAt: null, lastUsedAt: a.at,
    });
  }
  async bySecret(h: string) { return this.find((a) => a.secretHash === h); }
  async byLink(h: string) { return this.find((a) => a.linkHash === h); }
  async byId(id: string) { return this.find((a) => a.id === id); }

  async replacePending(id: string, r: { linkHash: string; parentEmail: string }): Promise<boolean> {
    const a = this.accounts.get(id);
    if (!a || a.confirmedAt !== null) return false;
    Object.assign(a, r);
    return true;
  }
  async confirm(id: string, partnerOk: boolean, at: number): Promise<boolean> {
    const a = this.accounts.get(id);
    if (!a) return false;
    Object.assign(a, { confirmedAt: a.confirmedAt ?? at, partnerOk, lastUsedAt: at });
    return true;
  }
  async touch(id: string, at: number): Promise<void> {
    const a = this.accounts.get(id);
    if (a) a.lastUsedAt = at;
  }
  async remove(id: string): Promise<void> {
    this.accounts.delete(id);
    for (const s of this.seats.values()) if (s.accountId === id) s.accountId = null;
  }
  async gamesOf(id: string): Promise<string[]> {
    return [...new Set([...this.seats.values()].filter((s) => s.accountId === id).map((s) => s.gameId))];
  }
  async expired(t: { pendingBefore: number; idleBefore: number }): Promise<KidAccount[]> {
    return [...this.accounts.values()].filter((a) => (a.confirmedAt === null && a.createdAt < t.pendingBefore) || a.lastUsedAt < t.idleBefore);
  }
  async getSeat(gameId: string, seat: string): Promise<KidSeat | null> {
    const s = this.seats.get(`${gameId}:${seat}`);
    return s ? { isAdult: s.isAdult, accountId: s.accountId } : null;
  }
  async saveSeat(gameId: string, seat: string, s: KidSeat): Promise<void> {
    this.seats.set(`${gameId}:${seat}`, { ...s, gameId });
  }
  async takeMail(h: string, now: number, limits: { perWindow: number; windowMs: number }): Promise<boolean> {
    const m = this.mail.get(h) ?? { windowStart: now, sent: 0, blockedUntil: 0 };
    if (m.blockedUntil > now) return false;
    if (m.windowStart <= now - limits.windowMs) Object.assign(m, { windowStart: now, sent: 0 });
    if (m.sent >= limits.perWindow) return false;
    m.sent++;
    this.mail.set(h, m);
    return true;
  }
  async blockMail(h: string, now: number, until: number): Promise<void> {
    this.mail.set(h, { ...(this.mail.get(h) ?? { windowStart: now, sent: 0 }), blockedUntil: until });
  }
  async purgeMailLimits(before: number, now: number): Promise<void> {
    for (const [h, m] of [...this.mail]) if (m.windowStart < before && m.blockedUntil <= now) this.mail.delete(h);
  }
  forgetGame(gameId: string): void {
    for (const [k, s] of [...this.seats]) if (s.gameId === gameId) this.seats.delete(k);
  }
}
