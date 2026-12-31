import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { ageBand, needFrom, parentLinkIn, settleAge } from "../src/kidAccount";

const NOW = new Date("2026-12-30T12:00:00");
const store = new Map<string, string>();
beforeEach(() => {
  store.clear();
  (globalThis as Record<string, unknown>).localStorage = {
    getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k),
  };
});

test("bands: 19+ years is a grown-up, the 18th year asks about the birthday", () => {
  assert.equal(ageBand({ birthYear: 2007 }, NOW), "adult");
  assert.equal(ageBand({ birthYear: 2008 }, NOW), "ask_birthday");
  assert.equal(ageBand({ birthYear: 2008, hadBirthday: true }, NOW), "adult");
  assert.equal(ageBand({ birthYear: 2008, hadBirthday: false }, NOW), "kid");
  assert.equal(ageBand({ birthYear: 2009, hadBirthday: true }, NOW), "kid");
});

test("an under-18 answer holds for a day on this device, and never stores a year", () => {
  assert.equal(ageBand(settleAge({ birthYear: 2014 }, NOW), NOW), "kid");
  assert.ok(![...store.values()].join().includes("2014"));
  assert.equal(ageBand(settleAge({ birthYear: 1980 }, NOW), NOW), "kid");
  const tomorrow = new Date(NOW.getTime() + 25 * 3600_000);
  assert.equal(ageBand(settleAge({ birthYear: 1980 }, tomorrow), tomorrow), "adult");
});

test("a grown-up's answer leaves nothing behind", () => {
  settleAge({ birthYear: 1980 }, NOW);
  assert.equal(store.size, 0);
});

test("the parent's link is read only from the fragment", () => {
  assert.equal(parentLinkIn("#parent=" + "a".repeat(43)), "a".repeat(43));
  assert.equal(parentLinkIn("#parent=short"), null);
  assert.equal(parentLinkIn("?parent=" + "a".repeat(43)), null);
});

test("needFrom reads only a 403 that names a known need", () => {
  assert.equal(needFrom(403, { need: "parent" }), "parent");
  assert.equal(needFrom(403, { error: "Forbidden" }), null);
  assert.equal(needFrom(200, { need: "parent" }), null);
  assert.equal(needFrom(403, null), null);
});
