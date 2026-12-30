import { Router } from "express";
import type { Request, RequestHandler, Response } from "express";
import { KID_ACCOUNT_HEADER, type KidAccounts, type ParentDecision } from "../kids/service.js";

const DECISIONS: readonly ParentDecision[] = ["yes", "no", "stop", "delete"];

/**
 * Kid accounts over REST. The kid's browser proves itself with its secret in
 * `x-kid-account`; the parent's page sends the token from their email in the
 * body, never in a URL that a log would keep.
 */
export function createKidAccountRoutes(kids: KidAccounts, limits: { ask: RequestHandler; read: RequestHandler }): Router {
  const router = Router();
  const wrap = (fn: (req: Request, res: Response) => Promise<void>): RequestHandler => (req, res, next) => { fn(req, res).catch(next); };

  // Always answers: the client asks this before it shows an age question.
  router.get("/kid-account", limits.read, wrap(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(kids.active() ? { on: true, ...(await kids.status(req.header(KID_ACCOUNT_HEADER))) } : { on: false });
  }));

  const on: RequestHandler = (_req, res, next) => (kids.active() ? next() : void res.status(404).json({ error: "Not available" }));

  router.post("/kid-account", on, limits.ask, wrap(async (req, res) => {
    const r = await kids.ask((req.body as { parentEmail?: unknown } | undefined)?.parentEmail, req.header(KID_ACCOUNT_HEADER));
    if (r.ok) return void res.json({ status: r.status, mail: r.mail, ...(r.secret ? { secret: r.secret } : {}) });
    res.status(r.reason === "bad_email" ? 400 : 503).json({ reason: r.reason });
  }));

  router.post("/kid-account/parent", on, limits.read, wrap(async (req, res) => {
    const view = await kids.parentView((req.body as { link?: unknown } | undefined)?.link);
    if (!view) return void res.status(404).json({ error: "This link doesn't work any more." });
    res.json(view);
  }));

  router.post("/kid-account/parent/decide", on, limits.read, wrap(async (req, res) => {
    const b = (req.body ?? {}) as { link?: unknown; decision?: unknown; partnerOk?: unknown };
    if (!DECISIONS.includes(b.decision as ParentDecision)) return void res.status(400).json({ error: "Unknown answer" });
    if (!(await kids.decide(b.link, b.decision as ParentDecision, b.partnerOk === true))) {
      return void res.status(404).json({ error: "This link doesn't work any more." });
    }
    res.json({ ok: true });
  }));

  return router;
}
