import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { InMemoryGameRepository } from "../src/db/repository.js";
import { InMemoryKidStore, PgKidStore, type KidStore } from "../src/kids/store.js";

/** The same promises from both stores. Postgres runs only with DATABASE_URL set. */
const DAY = 24 * 60 * 60 * 1000;

function contract(name: string, make: () => Promise<{ store: KidStore; game: () => Promise<string>; erase: (gameId: string) => Promise<void> }>) {
  describe(name, () => {
    let store: KidStore, game: () => Promise<string>, erase: (gameId: string) => Promise<void>;
    beforeAll(async () => ({ store, game, erase } = await make()));
    const account = async (at = Date.now()) => {
      const id = randomUUID();
      await store.create({ id, secretHash: `s-${id}`, linkHash: `l-${id}`, parentEmail: `${id}@example.com`, at });
      return id;
    };

    it("finds an account by each credential, and confirms it once", async () => {
      const id = await account();
      expect((await store.bySecret(`s-${id}`))?.id).toBe(id);
      expect((await store.byLink(`l-${id}`))?.confirmedAt).toBeNull();
      expect(await store.confirm(id, false, 5)).toBe(true);
      expect(await store.confirm(id, true, 9)).toBe(true);
      expect(await store.byId(id)).toMatchObject({ confirmedAt: 5, partnerOk: true, lastUsedAt: 9 });
      expect(await store.replacePending(id, { linkHash: "x", parentEmail: "x@x.co" })).toBe(false);
    });

    it("a removed account leaves its seat with nobody behind it", async () => {
      const id = await account(), g = await game();
      await store.saveSeat(g, "solo", { isAdult: false, accountId: id });
      expect(await store.gamesOf(id)).toEqual([g]);
      await store.remove(id);
      expect(await store.byId(id)).toBeNull();
      expect(await store.getSeat(g, "solo")).toEqual({ isAdult: false, accountId: null });
    });

    it("erasing a game erases what its players said about their age", async () => {
      const g = await game();
      await store.saveSeat(g, "solo", { isAdult: false, accountId: null });
      await erase(g);
      expect(await store.getSeat(g, "solo")).toBeNull();
    });

    it("counts mails per day and honours a block", async () => {
      const h = randomUUID(), now = 100 * DAY, lim = { perWindow: 2, windowMs: DAY };
      expect(await store.takeMail(h, now, lim)).toBe(true);
      expect(await store.takeMail(h, now + 1, lim)).toBe(true);
      expect(await store.takeMail(h, now + 2, lim)).toBe(false);
      expect(await store.takeMail(h, now + DAY, lim)).toBe(true);
      await store.blockMail(h, now + DAY, now + 5 * DAY);
      expect(await store.takeMail(h, now + 3 * DAY, lim)).toBe(false);
      await store.purgeMailLimits(now + 3 * DAY, now + 3 * DAY); // still blocked: kept
      expect(await store.takeMail(h, now + 4 * DAY, lim)).toBe(false);
      expect(await store.takeMail(h, now + 6 * DAY, lim)).toBe(true);
    });

    it("finds what has run out", async () => {
      const old = await account(1000), used = await account(1000);
      await store.confirm(used, false, 50 * DAY);
      const ids = (await store.expired({ pendingBefore: 2000, idleBefore: 0 })).map((a) => a.id);
      expect(ids).toContain(old);
      expect(ids).not.toContain(used);
      expect((await store.expired({ pendingBefore: 0, idleBefore: 51 * DAY })).map((a) => a.id)).toContain(used);
    });
  });
}

contract("InMemoryKidStore", async () => {
  const repo = new InMemoryGameRepository();
  return { store: repo.kids as InMemoryKidStore, game: async () => randomUUID(), erase: (g) => repo.deleteGameData(g) };
});

if (process.env.DATABASE_URL) {
  contract("PgKidStore", async () => {
    const { migrate } = await import("../src/db/migrate.js");
    const { pool } = await import("../src/db/pool.js");
    await migrate();
    const { PgGameRepository } = await import("../src/db/repository.js");
    const { createGame } = await import("../src/game/state-machine.js");
    const repo = new PgGameRepository();
    return { store: new PgKidStore(pool), game: async () => { const g = createGame("Robin", "solo parent"); await repo.saveGame(g); return g.id; }, erase: (g) => repo.deleteGameData(g) };
  });
  afterAll(async () => { await (await import("../src/db/pool.js")).pool.end(); });
}
