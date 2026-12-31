// "report a bug": who gets the form, and that a report can only name one of our own screens.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { bugFormAllowed, mountBugButton, noteBirthYear, noteUnder18, screenName, setPhase, setScreen } from "../src/bugReport.js";

let stored: Record<string, string> = {};
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: { getItem: (k: string) => stored[k] ?? null, setItem: (k: string, v: string) => { stored[k] = v; } },
});
beforeEach(() => { stored = {}; });

test("the screen is a fixed name, whatever it is given", () => {
  setScreen("solo");
  setPhase("family_chat");
  assert.equal(screenName(), "solo/family_chat");
  setPhase("why did you say that, Ada?");
  assert.equal(screenName(), "solo/other");
  setScreen("?game=abc123");
  assert.equal(screenName(), "other");
});

test("no button in kids or classroom mode", () => {
  for (const search of ["?mode=kids", "?mode=classroom"]) {
    const added: unknown[] = [];
    const doc = {
      defaultView: { location: { search } }, addEventListener() {}, createElement: () => ({ dataset: {}, append() {}, remove() {} }),
      body: { append: (n: unknown) => added.push(n) },
    };
    mountBugButton(doc as unknown as Document);
    assert.equal(added.length, 0, search);
    mountBugButton({ ...doc, defaultView: { location: { search: "" } } } as unknown as Document);
    assert.equal(added.length, 1);
  }
});

// Last: under 18 is never taken back.
test("under 18, or not clearly over, means no form, and the year isn't kept", () => {
  const now = new Date("2026-12-31");
  noteBirthYear(2007, now);
  assert.equal(bugFormAllowed(), true);
  noteBirthYear(2008, now); // 17 or 18
  assert.equal(bugFormAllowed(), false);
  assert.deepEqual(stored, { ri_no_bug_form: "1" });
  noteUnder18();
  noteBirthYear(1980, now);
  assert.equal(bugFormAllowed(), false);
});
