import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { io as connect, type Socket } from "socket.io-client";
import type { AddressInfo } from "node:net";
import { buildServer, type BuiltServer } from "../src/app.js";
import { InMemoryGameRepository } from "../src/db/repository.js";
import { MockLLMClient } from "../src/llm/mock.js";
import { IDLE_MS, KidAccounts, PENDING_MS, SOLO_SEAT, seatKey } from "../src/kids/service.js";
import { parentMail, PlunkParentMailer, type ParentMail, type ParentMailer } from "../src/kids/mail.js";
import { classifyBirthYear } from "../src/research/age.js";

/**
 * Kid accounts, through the real app: REST, sockets, and the purge. The mailer
 * is a fake, so nobody is ever emailed.
 */

const DAY = 24 * 60 * 60 * 1000;
const YEAR = new Date().getFullYear();
const KID = YEAR - 12;
const ADULT = YEAR - 40;

class FakeMailer implements ParentMailer {
  sent: ParentMail[] = [];
  forgotten: string[] = [];
  fail = false;
  async send(m: ParentMail) { if (this.fail) throw new Error("down"); this.sent.push(m); }
  async forget(a: string) { this.forgotten.push(a); }
  link(i = this.sent.length - 1): string { return /#parent=([\w-]+)/.exec(this.sent[i]!.body)![1]!; }
}

let server: BuiltServer, repo: InMemoryGameRepository, mailer: FakeMailer, kids: KidAccounts, base: string, clock: number;
let sockets: Socket[] = [];
const saved = { ...process.env };

async function start() {
  repo = new InMemoryGameRepository();
  mailer = new FakeMailer();
  clock = Date.now();
  kids = new KidAccounts(repo.kids, repo, mailer, () => clock);
  server = buildServer({ llm: new MockLLMClient(), repo, enableEviction: false, allowedOrigin: "*", socketPath: "/socket.io", serveStatic: false, kids });
  await new Promise<void>((r) => server.httpServer.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.httpServer.address() as AddressInfo).port}`;
}

beforeEach(async () => {
  process.env.DISABLE_PORTRAITS = "1";
  process.env.RI_KID_ACCOUNTS = "on";
  process.env.RI_KID_HASH_KEY = "k".repeat(32);
  await start();
});
afterEach(async () => {
  sockets.forEach((s) => s.close());
  sockets = [];
  await server.close();
  process.env = { ...saved };
});

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(base + "/api" + path, {
    method, headers: { "Content-Type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* SSE or empty */ }
  return { status: res.status, json, text };
}
const kidHeader = (secret: string) => ({ "x-kid-account": secret });
const newGame = (body: Record<string, unknown>, secret?: string) => call("POST", "/game", { childName: "Robin", ...body }, secret ? kidHeader(secret) : {});

/** A kid whose parent said yes. */
async function okKid(partnerOk = false, email = "parent@example.com") {
  const ask = await call("POST", "/kid-account", { parentEmail: email });
  const link = mailer.link();
  await call("POST", "/kid-account/parent/decide", { link, decision: "yes", partnerOk });
  return { secret: ask.json.secret as string, link };
}

describe("kid accounts: starting alone", () => {
  it("lets a grown-up start as before, with no account", async () => {
    const r = await newGame({ birthYear: ADULT });
    expect(r.status).toBe(200);
    expect(mailer.sent).toHaveLength(0);
  });

  it("stops an under-18 until a parent says yes, then lets them start", async () => {
    expect((await newGame({ birthYear: KID })).json.need).toBe("parent");
    const ask = await call("POST", "/kid-account", { parentEmail: "parent@example.com" });
    expect(ask.json).toMatchObject({ status: "pending", mail: "sent" });
    const secret = ask.json.secret as string;
    expect((await newGame({ birthYear: KID }, secret)).json.need).toBe("parent"); // asked is not answered
    expect((await call("POST", "/kid-account/parent", { link: mailer.link() })).json).toEqual({ confirmed: false, partnerOk: false, games: 0 });
    expect((await newGame({ birthYear: KID }, secret)).json.need).toBe("parent"); // opening the link is not a yes
    await call("POST", "/kid-account/parent/decide", { link: mailer.link(), decision: "yes" });
    expect((await call("GET", "/kid-account", undefined, kidHeader(secret))).json).toEqual({ on: true, status: "confirmed", partnerOk: false });
    expect((await newGame({ birthYear: KID }, secret)).status).toBe(200);
  });

  it("asks for an age when none, or an impossible one, is sent", async () => {
    expect((await newGame({})).json.need).toBe("age");
    expect((await newGame({ birthYear: YEAR + 1 })).status).toBe(400);
    expect(await repo.kids.gamesOf("x")).toEqual([]);
  });

  it("keeps no name, age or birth year of the kid, and never the credentials themselves", async () => {
    const { secret, link } = await okKid();
    const { gameId } = (await newGame({ birthYear: KID }, secret)).json;
    const stored = JSON.stringify([...(repo.kids as any).accounts.values(), ...(repo.kids as any).seats.values()]);
    expect(stored).not.toContain(secret);
    expect(stored).not.toContain(link);
    expect(stored).not.toContain(String(KID));
    expect(await repo.kids.getSeat(gameId, SOLO_SEAT)).toMatchObject({ isAdult: false });
  });
});

describe("kid accounts: turning 18 this year", () => {
  it.each([[true, true], [false, false], [undefined, false]])("birthday passed %s → adult %s", (had, adult) => {
    expect(classifyBirthYear(YEAR - 18, new Date(), had)).toMatchObject({ isAdult: adult });
  });
  it("never makes a 17-year-old an adult", () => {
    expect(classifyBirthYear(YEAR - 17, new Date(), true)).toMatchObject({ isAdult: false });
  });
});

describe("kid accounts: the parent's email", () => {
  it("says no more than it needs to, and escapes nothing from the kid because it holds nothing", () => {
    const m = parentMail("a@b.co", "https://x.test/#parent=abc");
    expect(m.body).toContain("https://x.test/#parent=abc");
    expect(m.body + m.subject).not.toMatch(/COPPA|complian/i);
  });

  it("refuses what isn't an address", async () => {
    expect((await call("POST", "/kid-account", { parentEmail: "nope" })).status).toBe(400);
    expect((await call("POST", "/kid-account", { parentEmail: "a@b.co, c@d.co" })).status).toBe(400);
    expect(mailer.sent).toHaveLength(0);
  });

  it("corrects a typo: the old link dies and the old address is dropped", async () => {
    const { secret } = (await call("POST", "/kid-account", { parentEmail: "typo@example.com" })).json;
    const old = mailer.link();
    const again = await call("POST", "/kid-account", { parentEmail: "right@example.com" }, kidHeader(secret));
    expect(again.json).toEqual({ status: "pending", mail: "sent" });
    expect(mailer.forgotten).toEqual(["typo@example.com"]);
    expect((await call("POST", "/kid-account/parent/decide", { link: old, decision: "yes" })).status).toBe(404);
  });

  it("writes to one address three times a day at most, whoever asks", async () => {
    for (let i = 0; i < 3; i++) expect((await kids.ask("p@example.com")).ok).toBe(true);
    expect(await kids.ask("P@example.com")).toMatchObject({ mail: "already_written", status: "none" });
    expect(mailer.sent).toHaveLength(3);
    clock += DAY + 1;
    expect(await kids.ask("p@example.com")).toMatchObject({ mail: "sent" });
  });

  it("keeps no address when the mail can't be sent", async () => {
    mailer.fail = true;
    expect((await call("POST", "/kid-account", { parentEmail: "p@example.com" })).status).toBe(503);
    expect(JSON.stringify([...(repo.kids as any).accounts.values()])).not.toContain("p@example.com");
  });

  it("no: deletes the address and doesn't write to it again for 30 days", async () => {
    const { secret } = (await call("POST", "/kid-account", { parentEmail: "p@example.com" })).json;
    await call("POST", "/kid-account/parent/decide", { link: mailer.link(), decision: "no" });
    expect(mailer.forgotten).toEqual(["p@example.com"]);
    expect((await call("GET", "/kid-account", undefined, kidHeader(secret))).json.status).toBe("none");
    expect(await kids.ask("p@example.com")).toMatchObject({ mail: "already_written" });
    clock += 31 * DAY;
    expect(await kids.ask("p@example.com")).toMatchObject({ mail: "sent" });
  });

  it("deletes an unanswered address after 7 days and an unused one after a year", async () => {
    await kids.ask("silent@example.com");
    const { secret } = await okKid(false, "used@example.com");
    clock += PENDING_MS + 1;
    expect(await kids.purge()).toBe(1);
    expect(mailer.forgotten).toEqual(["silent@example.com"]);
    expect((await kids.status(secret)).status).toBe("confirmed");
    clock += IDLE_MS;
    expect(await kids.purge()).toBe(1);
    expect((await kids.status(secret)).status).toBe("none");
  });
});

describe("kid accounts: a parent changes their mind", () => {
  async function kidGame() {
    const kid = await okKid();
    const g = (await newGame({ birthYear: KID }, kid.secret)).json as { gameId: string; secret: string };
    return { ...kid, ...g, headers: { "x-game-secret": g.secret, ...kidHeader(kid.secret) } };
  }

  it("stop: the next step is refused, the game is kept, and a new yes carries it on", async () => {
    const g = await kidGame();
    expect((await call("POST", `/game/${g.gameId}/next-event`, {}, g.headers)).status).toBe(200);
    await call("POST", "/kid-account/parent/decide", { link: g.link, decision: "stop" });
    const refused = await call("POST", `/game/${g.gameId}/message`, { sender: "parent1", content: "hi" }, g.headers);
    expect(refused).toMatchObject({ status: 403, json: { need: "parent" } });
    expect((await call("GET", `/game/${g.gameId}/state`, undefined, g.headers)).json).toMatchObject({ childName: "Robin", need: "parent" });
    const again = await okKid(false, "other@example.com");
    const h = { "x-game-secret": g.secret, ...kidHeader(again.secret) };
    expect((await call("GET", `/game/${g.gameId}/state`, undefined, h)).json.need).toBeUndefined();
  });

  it("delete: erases the kid's games and the address", async () => {
    const g = await kidGame();
    expect((await call("POST", "/kid-account/parent", { link: g.link })).json.games).toBe(1);
    await call("POST", "/kid-account/parent/decide", { link: g.link, decision: "delete" });
    expect((await call("GET", `/game/${g.gameId}/state`, undefined, g.headers)).status).toBe(404);
    expect((await call("POST", "/kid-account/parent", { link: g.link })).status).toBe(404);
  });

  it("gates every REST write, not just the first", async () => {
    const g = await kidGame();
    await call("POST", "/kid-account/parent/decide", { link: g.link, decision: "stop" });
    for (const p of ["next-event", "message", "end-chat", "end-debrief", "repair", "end-consult", "end-therapy", "end-cps", "therapy-message", "personality", "portraits/next", "epilogue", "adult-chat", "report-card"]) {
      expect((await call("POST", `/game/${g.gameId}/${p}`, {}, g.headers)).json, p).toMatchObject({ need: "parent" });
    }
  });
});

describe("kid accounts: a game already under way", () => {
  async function oldGame(birthYear?: number) {
    process.env.RI_KID_ACCOUNTS = "off";
    const g = (await newGame(birthYear === undefined ? {} : { birthYear })).json as { gameId: string; secret: string };
    process.env.RI_KID_ACCOUNTS = "on";
    return { ...g, headers: { "x-game-secret": g.secret } };
  }

  it("a grown-up's game carries on untouched", async () => {
    const g = await oldGame(ADULT);
    expect((await call("POST", `/game/${g.gameId}/next-event`, {}, g.headers)).status).toBe(200);
  });

  it("a kid's game waits, is kept, and carries on after a parent's yes", async () => {
    const g = await oldGame(KID);
    expect((await call("POST", `/game/${g.gameId}/next-event`, {}, g.headers)).json.need).toBe("parent");
    const { secret, link } = await okKid();
    expect((await call("POST", `/game/${g.gameId}/next-event`, {}, { ...g.headers, ...kidHeader(secret) })).status).toBe(200);
    expect((await call("POST", "/kid-account/parent", { link })).json.games).toBe(1);
  });

  it("a game with no age on record asks once, and the answer sticks", async () => {
    const g = await oldGame();
    expect((await call("POST", `/game/${g.gameId}/next-event`, {}, g.headers)).json.need).toBe("age");
    expect((await call("POST", `/game/${g.gameId}/age`, { birthYear: KID }, {})).status).toBe(403); // not their game
    expect((await call("POST", `/game/${g.gameId}/age`, { birthYear: KID }, g.headers)).json.need).toBe("parent");
    expect((await call("POST", `/game/${g.gameId}/age`, { birthYear: ADULT }, g.headers)).json.need).toBe("parent");
  });
});

describe("kid accounts: two players", () => {
  function socket(): Socket {
    const s = connect(base, { transports: ["websocket"], forceNew: true });
    sockets.push(s);
    return s;
  }
  /** Sends one event and resolves with whichever answer comes first. */
  function ask(s: Socket, event: string, payload: unknown): Promise<{ on: string; d: any }> {
    return new Promise((resolve, reject) => {
      const done = (on: string) => (d: unknown) => { ["joined", "kid_need", "error"].forEach((e) => s.off(e)); clearTimeout(t); resolve({ on, d }); };
      const t = setTimeout(() => reject(new Error(`no answer to ${event}`)), 3000);
      for (const e of ["joined", "kid_need", "error"]) s.on(e, done(e));
      s.emit(event, payload);
    });
  }
  const make = (p: object) => ask(socket(), "create_game", { childName: "Robin", displayName: "Al", ...p });
  const join = (gameId: string, p: object) => ask(socket(), "join_game", { gameId, displayName: "Bo", ...p });

  it("asks both players their age", async () => {
    expect((await make({})).d.need).toBe("age");
    const host = await make({ birthYear: ADULT });
    expect(host.on).toBe("joined");
    expect((await join(host.d.gameId, {})).d.need).toBe("age");
    expect((await join(host.d.gameId, { birthYear: ADULT })).on).toBe("joined");
  });

  it("a kid plays with a grown-up only if their parent allowed partners", async () => {
    const host = await make({ birthYear: ADULT });
    expect((await join(host.d.gameId, { birthYear: KID })).d.need).toBe("parent");
    const alone = await okKid(false, "a@example.com");
    expect((await join(host.d.gameId, { birthYear: KID, kidAccount: alone.secret })).d.need).toBe("partner");
    const both = await okKid(true, "b@example.com");
    expect((await join(host.d.gameId, { birthYear: KID, kidAccount: both.secret })).on).toBe("joined");
  });

  it("never seats two kids together", async () => {
    const a = await okKid(true, "a@example.com"), b = await okKid(true, "b@example.com");
    const host = await make({ birthYear: KID, kidAccount: a.secret });
    expect(host.on).toBe("joined");
    expect((await join(host.d.gameId, { birthYear: KID, kidAccount: b.secret })).d.need).toBe("two_kids");
    expect((await join(host.d.gameId, { birthYear: ADULT })).on).toBe("joined");
  });

  it("a kid already seated is stopped at their next step once their parent says stop", async () => {
    const kid = await okKid(true);
    const s = socket();
    const host = await ask(s, "create_game", { childName: "Robin", displayName: "Al", birthYear: KID, kidAccount: kid.secret });
    await call("POST", "/kid-account/parent/decide", { link: kid.link, decision: "stop" });
    expect((await ask(s, "ready", { ready: true })).d).toEqual({ need: "parent" });
    // …and can't come back into the seat with its token either.
    expect((await ask(socket(), "join_game", { gameId: host.d.gameId, playerToken: host.d.playerToken })).d.need).toBe("parent");
  });

  it("a seat from before kid accounts gives its age when it returns", async () => {
    process.env.RI_KID_ACCOUNTS = "off";
    const host = await make({});
    process.env.RI_KID_ACCOUNTS = "on";
    const back = { gameId: host.d.gameId, playerToken: host.d.playerToken };
    expect((await ask(socket(), "join_game", back)).d.need).toBe("age");
    expect((await ask(socket(), "join_game", { ...back, birthYear: ADULT })).on).toBe("joined");
    expect((await ask(socket(), "join_game", back)).on).toBe("joined");
    expect(await repo.kids.getSeat(host.d.gameId, seatKey(host.d.playerToken))).toEqual({ isAdult: true, accountId: null });
  });

  it("calling a game a stranger game doesn't skip the check", async () => {
    const { STRANGER_RELATIONSHIP } = await import("../src/stranger/matching.js");
    expect((await make({ relationshipType: STRANGER_RELATIONSHIP, birthYear: KID })).d.need).toBe("parent");
  });
});

describe("kid accounts: switched off, or not set up", () => {
  it("off: nothing is asked and the routes aren't there", async () => {
    process.env.RI_KID_ACCOUNTS = "off";
    expect((await call("GET", "/kid-account")).json).toEqual({ on: false });
    expect((await call("POST", "/kid-account", { parentEmail: "p@example.com" })).status).toBe(404);
    expect((await newGame({ birthYear: KID })).status).toBe(200);
    expect((await newGame({})).status).toBe(200);
  });

  it("on without its key: no mail goes out and no kid gets in", async () => {
    delete process.env.RI_KID_HASH_KEY;
    expect((await call("POST", "/kid-account", { parentEmail: "p@example.com" })).status).toBe(503);
    expect((await newGame({ birthYear: KID })).json.need).toBe("parent");
    expect((await newGame({ birthYear: ADULT })).status).toBe(200);
  });
});

describe("Plunk", () => {
  const calls: Array<{ url: string; method: string; body?: any }> = [];
  const mail = (contacts: unknown[]) => {
    calls.length = 0;
    process.env.RI_PARENT_MAIL_KEY = "sk_test";
    return new PlunkParentMailer((async (url: string, init: RequestInit) => {
      calls.push({ url, method: init.method!, body: init.body ? JSON.parse(String(init.body)) : undefined });
      return init.method === "DELETE" ? new Response(null, { status: 204 }) : Response.json({ data: contacts });
    }) as typeof fetch);
  };

  it("sends untracked and never subscribes a parent", async () => {
    await mail([]).send(parentMail("p@example.com", "https://x.test/#parent=t"));
    expect(calls[0]).toMatchObject({ method: "POST", body: { to: "p@example.com", tracking: false } });
    expect(calls[0]!.body).not.toHaveProperty("subscribed");
  });

  it("forgets a contact we made, and leaves a newsletter reader alone", async () => {
    await mail([{ id: "c1", email: "P@example.com", subscribed: false, data: {} }]).forget("p@example.com");
    expect(calls.map((c) => c.method)).toEqual(["GET", "DELETE"]);
    for (const c of [{ subscribed: true, data: {} }, { subscribed: false, data: { general: false } }]) {
      await mail([{ id: "c2", email: "p@example.com", ...c }]).forget("p@example.com");
      expect(calls.map((x) => x.method)).toEqual(["GET"]);
    }
  });
});
