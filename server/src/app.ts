import { randomUUID } from "node:crypto";
import { STRANGER_RELATIONSHIP } from "./stranger/matching.js";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import path from "path";
import rateLimit from "express-rate-limit";
import type { RequestHandler, ErrorRequestHandler } from "express";
import { createServer, type Server as HttpServer } from "http";
import { Server as SocketServer } from "socket.io";
import { createGameRoutes } from "./routes/game.js";
import { createEndgameRoutes } from "./routes/endgame.js";
import { createUserRoutes } from "./routes/user.js";
import { createAdminRoutes } from "./routes/admin.js";
import { createAlbumRoutes } from "./routes/album.js";
import { createResearchRoutes } from "./routes/research.js";
import { createSupportRoutes } from "./routes/support.js";
import { createCampusRoutes } from "./routes/campus.js";
import { createChildSafetyAdminRoutes, createChildSafetyIngestRoutes, INGEST_PATH } from "./routes/child-safety.js";
import { createStrangerRoutes, createStrangerAdminRoutes, createIdentityWebhookRoute, IDENTITY_WEBHOOK_PATH } from "./routes/stranger.js";
import { StrangerService } from "./stranger/service.js";
import { HostTools } from "./hosts/service.js";
import { devMatrixVerifier, readDevHarness } from "./dev/harness.js";
import { createHostToolsRoutes, createHostToolsAdminRoutes } from "./hosts/routes.js";
import { InviteService, createHostInviteAdminRoutes, createHostInviteRoutes } from "./hosts/invites.js";
import { HostPortal, createDeckRoute, createHostPortalRoutes, createHostPortalAdminRoutes } from "./hosts/portal.js";
import { ShareService } from "./hosts/share.js";
import { AccountService, createAccountRoutes } from "./hosts/account.js";
import { LearningService } from "./hosts/learning.js";
import { KidAccounts } from "./kids/service.js";
import { parentMailerFromEnv } from "./kids/mail.js";
import { createKidAccountRoutes } from "./routes/kid-account.js";
import { UnlinkService, createHostToolsReviewRoutes } from "./hosts/unlink.js";
import { readStrangerConfig } from "./stranger/config.js";
import { verifyOpenIdToken } from "./stranger/matrix-identity.js";
import { cachedMatrixVerifier, type MatrixVerifier } from "./security/game-read-access.js";
import { createPartnerPaymentRoutes, createStripeWebhookRoute, STRIPE_WEBHOOK_PATH, safeEqual, createRequirePaid } from "./routes/partner-payment.js";
import { PartnerPayments } from "./payments/partner-payments.js";
import type { AdminQueries } from "./db/admin-queries.js";
import { ConversationEngine } from "./game/conversation-engine.js";
import { runInGameContext } from "./observability/trace-context.js";
import { EndgameEngine } from "./game/endgame-engine.js";
import type { LLMClient } from "./llm/client.js";
import { registerSocketHandlers } from "./socket/handlers.js";
import { PORTRAITS_DIR } from "./portrait-gen.js";
import { logger } from "./logger.js";
import { sentryExpressErrorHandler } from "./observability/sentry.js";
import { getSocketIp } from "./lib/client-ip.js";
import type { GameRepository } from "./db/repository.js";
import type { Session } from "./game/session-manager.js";
import type { GameState } from "./types.js";

const GAME_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours
/** The only other origin allowed to frame the game (web cabinets). */
export const CAMPUS_ORIGIN = "https://campus.themultiverse.school";
const EVICTION_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes

export interface BuildServerOptions {
  /** The (already-wrapped, e.g. traced) LLM client driving every engine call. */
  llm: LLMClient;
  /** Persistence backend (Postgres or in-memory). */
  repo: GameRepository;
  allowedOrigin?: string;
  /** Whether to serve the built client bundle (production only). */
  serveStatic?: boolean;
  /** Whether the in-memory eviction sweep runs. Tests disable it. */
  enableEviction?: boolean;
  /** Reported by /health to describe the persistence backend. */
  dbLabel?: string;
  /** socket.io mount path. In production the client is served under
   * /raising-intelligences/; the Traefik ri-socket-io router forwards
   * /raising-intelligences/socket.io WITHOUT stripping so the backend
   * sees the full path. Dev and tests use the default /socket.io. */
  socketPath?: string;
  /** Custom /health handler (e.g. one that pings Postgres). Defaults to a
   * static `{ status: "ok", db: dbLabel }`. */
  healthHandler?: RequestHandler;
  /** Read-only analytics queries for the admin dashboard. */
  adminQueries?: AdminQueries;
  /** The $20 per-child partner payment. Tests inject one with a fake Stripe;
   * production builds it from the environment over `repo.partnerPayments`. */
  payments?: PartnerPayments;
  /** Stranger mode (Tier 4). Defaults to the env-configured service (off unless RI_STRANGER_MODE says otherwise). */
  stranger?: StrangerService;
  /**
   * Verifies a Matrix OpenID token to the Matrix id it stands for (kids,
   * album, and reading your own game from another device). Defaults to
   * Synapse's userinfo endpoint (RI_MATRIX_USERINFO_URL), cached briefly.
   */
  verifyMatrix?: MatrixVerifier;
  /**
   * Meetup host tools. Default: from the environment (on only when
   * RI_STRANGER_MODE=meetup). Tests inject their own, or null for none.
   */
  hostTools?: HostTools | null;
  /** Kid accounts (off unless RI_KID_ACCOUNTS=on). Tests inject one with a fake mailer. */
  kids?: KidAccounts;
}

/**
 * Everything the integrator (production `index.ts`) and the integration/E2E
 * test harness need to drive the app: the wired express app, the HTTP +
 * socket.io servers, the shared authoritative stores, the engines, and a
 * `close()` that tears down timers and sockets cleanly.
 */
export interface BuiltServer {
  app: express.Express;
  httpServer: HttpServer;
  io: SocketServer;
  games: Map<string, GameState>;
  sessions: Map<string, Session>;
  conversationEngine: ConversationEngine;
  endgameEngine: EndgameEngine;
  repo: GameRepository;
  payments: PartnerPayments;
  stranger: StrangerService;
  hostTools: HostTools | null;
  share: ShareService | null;
  kids: KidAccounts;
  close: () => Promise<void>;
}

/**
 * Wire the full application around an injected LLM client and repository. This
 * is the single source of truth for how routes, sockets, engines, and the
 * shared in-memory stores fit together — production and tests both build the
 * exact same stack, so the integration suite exercises real wiring rather than
 * a reconstruction of it.
 */
export function buildServer(options: BuildServerOptions): BuiltServer {
  const {
    llm,
    repo,
    allowedOrigin = process.env.ALLOWED_ORIGIN ?? "http://localhost:5173",
    serveStatic = process.env.NODE_ENV === "production",
    enableEviction = true,
    dbLabel = "in-memory",
    socketPath = process.env.NODE_ENV === "production"
      ? "/raising-intelligences/socket.io"
      : "/socket.io",
    healthHandler,
    adminQueries,
  } = options;
  const payments = options.payments ?? new PartnerPayments({ store: repo.partnerPayments });
  const stranger = options.stranger ?? StrangerService.fromEnv(repo.stranger, repo.childSafety);
  const hostTools = options.hostTools !== undefined
    ? options.hostTools
    : HostTools.fromEnv({ store: repo.hosts, stranger, payments });
  if (hostTools) {
    stranger.hosts = hostTools;
    payments.exemptWhen((gameId) => (hostTools.active() ? hostTools.frozenFree(gameId) : Promise.resolve(false)));
  }
  const verifyMatrix: MatrixVerifier = options.verifyMatrix
    ?? cachedMatrixVerifier(devMatrixVerifier((t) => verifyOpenIdToken(t, readStrangerConfig().matrixUserinfoUrl), readDevHarness()));

  const kids = options.kids ?? new KidAccounts(repo.kids, repo, parentMailerFromEnv());

  const app = express();
  app.set("trust proxy", 1);
  app.use(cors({ origin: allowedOrigin }));
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          // Both analytics hosts: the client loads whichever matches the domain
          // the user reached (Comcast SNI-blocks .xyz, so .ai users need .ai) —
          // see the domain-aware loader in client/src/main.tsx.
          scriptSrc: ["'self'", "https://analytics.multiversestudios.xyz", "https://analytics.multiversegames.ai"],
          // Inline styles used by React component library; Google Fonts stylesheet
          styleSrc: ["'self'", "'unsafe-inline'"],
          // Portrait images arrive as data URIs and blob: URLs during generation
          imgSrc: ["'self'", "data:", "blob:"],
          // SSE and API calls go back to the same origin; the analytics script
          // POSTs events back to whichever host it loaded from, so allow both.
          // errors.multiversegames.ai is the GlitchTip ingest endpoint — without
          // it the browser silently blocks every crash report, so the client SDK
          // looks correctly configured while reporting nothing.
          connectSrc: [
            "'self'",
            allowedOrigin,
            "https://analytics.multiversestudios.xyz",
            "https://analytics.multiversegames.ai",
            "https://errors.multiversegames.ai",
          ],
          fontSrc: ["'self'"],
          mediaSrc: ["'self'"],
          // Web cabinets: campus.themultiverse.school frames the game in an
          // iframe (see "Campus cabinet" in README.md). Nobody else may.
          frameAncestors: ["'self'", CAMPUS_ORIGIN],
        },
      },
      // X-Frame-Options can't name an allowed origin, and browsers that see
      // DENY refuse the campus frame even when the CSP allows it: off.
      // frame-ancestors above is the framing control.
      frameguard: false,
      // crossOriginEmbedderPolicy blocks EventSource in some browsers when set
      crossOriginEmbedderPolicy: false,
    })
  );
  // The child-safety ingest route parses its own (larger) body, and only
  // after its rate limit and token check (routes/child-safety.ts): the
  // global parser never reads that path, so an unauthenticated caller can't
  // make the server read a large body.
  const jsonParser = express.json();
  // Stripe's webhook signature is over the raw bytes, so that route parses
  // its own body too (routes/partner-payment.ts).
  app.use((req, res, next) => (req.path === INGEST_PATH || req.path === STRIPE_WEBHOOK_PATH || req.path === IDENTITY_WEBHOOK_PATH ? next() : jsonParser(req, res, next)));

  // Security headers — defense-in-depth against common browser-based attacks.
  // (No X-Frame-Options: framing is governed by CSP frame-ancestors above.)
  const securityHeaders: RequestHandler = (_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    next();
  };
  app.use(securityHeaders);

  // Blocks every request from an IP banned by the safety moderation layer
  // (safety/moderation.ts) — checked before rate limiting so a banned IP
  // can't even burn a rate-limit slot.
  const ipBanCheck: RequestHandler = (req, res, next) => {
    repo.isIpBanned(req.ip ?? "").then(
      (banned) => {
        if (banned) {
          res.status(403).json({ error: "Forbidden" });
          return;
        }
        next();
      },
      (err) => {
        // Fail open: a DB hiccup on the ban check must not take the whole
        // game down. The safety layer itself must not become a new outage.
        logger.error("ip_ban_check_failed", { error: err instanceof Error ? err.message : String(err) });
        next();
      }
    );
  };
  app.use(ipBanCheck);

  // Global rate limit: 200 req / min per IP. Catches broad abuse.
  app.use(rateLimit({ windowMs: 60_000, max: 200, standardHeaders: true, legacyHeaders: false }));

  const conversationEngine = new ConversationEngine(llm);
  const endgameEngine = new EndgameEngine(llm);

  // Authoritative in-memory stores, shared by the REST routes and the socket
  // handlers so solo play and multiplayer operate on identical state.
  const games = new Map<string, GameState>();
  const sessions = new Map<string, Session>();

  // Tighter limits on LLM-triggering and game-creation endpoints.
  const llmRateLimit = rateLimit({ windowMs: 60_000, max: 10, standardHeaders: true, legacyHeaders: false });
  const gameCreateLimit = rateLimit({ windowMs: 60_000, max: 5, standardHeaders: true, legacyHeaders: false });
  const followupLimit = rateLimit({ windowMs: 60_000, max: 10, standardHeaders: true, legacyHeaders: false });
  // Answers are cheap writes, but one can start a model call; 60/min per IP is far above normal play
  // (a few per scene) and bounds scripted abuse. Whole-route, not per-branch, so every write is bounded.
  const answerLimit = rateLimit({ windowMs: 60_000, max: 60, standardHeaders: true, legacyHeaders: false });
  const supportCheckoutLimit = rateLimit({ windowMs: 60_000, max: 10, standardHeaders: true, legacyHeaders: false });
  // Campus answers each mg:ready with one pass; a student needs a handful a minute at most.
  const campusPassLimit = rateLimit({ windowMs: 60_000, max: 20, standardHeaders: true, legacyHeaders: false });

  // Each ask can put a mail in someone's inbox: few per IP, and three a day per address (kids/service.ts).
  const kidAskLimit = rateLimit({ windowMs: 10 * 60_000, max: 6, standardHeaders: true, legacyHeaders: false });
  // A kid's browser checks for its parent's answer every five seconds, and a school shares one IP.
  const kidReadLimit = rateLimit({ windowMs: 60_000, max: 600, standardHeaders: true, legacyHeaders: false });

  // Single shared lock map — prevents cross-module races between game.ts,
  // endgame.ts, and socket handlers operating on the same game concurrently.
  const gameLocks = new Map<string, Promise<void>>();

  /**
   * REST can't advance a two-human child its host hasn't paid for. The client
   * never drives a seated game over REST, so this only closes a side door.
   * Seat count falls back to the players table after a restart.
   */
  const partnerGate = async (gameId: string): Promise<boolean> => {
    if (!payments.active()) return false;
    try {
      // The live session and the saved seats, whichever knows more: a seat
      // filled before a restart still counts.
      const live = sessions.get(gameId)?.players.length ?? 0;
      const seats = live >= 2 ? live : Math.max(live, (await repo.loadPlayers(gameId)).length);
      if (seats < 2) return false;
      const row = await repo.partnerPayments.get(gameId);
      return !row || row.status === "due";
    } catch (err) {
      // Fail open, like the IP-ban check: a DB hiccup must not stop solo play.
      logger.error("partner_gate_check_failed", { gameId, error: err instanceof Error ? err.message : String(err) });
      return false;
    }
  };
  const paymentLimit = rateLimit({ windowMs: 60_000, max: 20, standardHeaders: true, legacyHeaders: false });

  // The partner payment on every REST route that generates for (or advances)
  // a child: attached to each route itself (routes/game.ts, routes/endgame.ts),
  // so a path spelled differently can't route around it.
  const requirePaid = createRequirePaid(partnerGate);
  /**
   * The seat a REST caller holds, by its player token. A game with any seat
   * is a multiplayer game: its answers come from a seat, never from an
   * anonymous POST naming a slot.
   */
  const seatOf = async (gameId: string, token: unknown): Promise<{ seated: boolean; slot: string | null }> => {
    const live = sessions.get(gameId)?.players ?? [];
    const saved = live.length >= 2 ? [] : await repo.loadPlayers(gameId);
    const all = [...live.map((p) => ({ slot: p.slot as string, token: p.token })), ...saved.map((p) => ({ slot: p.slot, token: p.token }))];
    if (all.length === 0) return { seated: false, slot: null };
    if (typeof token !== "string" || token.length === 0) return { seated: true, slot: null };
    const mine = all.find((p) => safeEqual(p.token, token));
    return { seated: true, slot: mine?.slot ?? null };
  };
  // Every /api/game/:id request runs as work for that game, so its model
  // calls are traced under the game's id (observability/trace-context.ts).
  app.use("/api/game/:id", (req, _res, next) => runInGameContext(String(req.params.id ?? ""), () => next()));
  // A stranger game is played over the socket only, where every seat is bound
  // to its verified adult. REST writes name no seat holder, so none are
  // accepted for one (reads stay open: the game id reaches only the pair).
  app.use("/api/game/:id", async (req, res, next) => {
    if (req.method === "GET" || !stranger.matching) return next();
    const id = String(req.params.id ?? "");
    const rel = games.get(id)?.relationshipType;
    if (rel !== undefined && rel !== STRANGER_RELATIONSHIP) return next();
    try {
      if (await stranger.matching.runFor(id)) return void res.status(403).json({ error: "Stranger games are played in the app." });
      next();
    } catch (err) {
      next(err);
    }
  });
  app.use("/api", createGameRoutes(conversationEngine, endgameEngine, games, repo, { llmRateLimit, gameCreateLimit, gameLocks, llm, hasSeat: (id) => (sessions.get(id)?.players.length ?? 0) > 0, partnerGate, seatOf, requirePaid, verifyMatrix, kids }));
  app.use("/api", createKidAccountRoutes(kids, { ask: kidAskLimit, read: kidReadLimit }));
  app.use("/api", createEndgameRoutes(endgameEngine, games, repo, { llmRateLimit, gameLocks, requirePaid, seatOf, verifyMatrix, kids }));
  app.use("/api", createResearchRoutes(games, repo, { gameLocks, llm, followupLimit, answerLimit, hasSeat: (id) => (sessions.get(id)?.players.length ?? 0) > 0 }));
  app.use("/api", createCampusRoutes(repo, { limit: campusPassLimit }));
  // Host tools unlink (spec §6): set below when host tools are on and active.
  let mayListKid: ((userId: string, gameId: string) => Promise<boolean>) | null = null;
  app.use("/api", createUserRoutes(repo, { verifyMatrix, seatOf, mayList: async (u, g) => (mayListKid ? mayListKid(u, g) : true) }));
  app.use("/api", createAlbumRoutes(repo, { verifyMatrix }));
  // The limiter is scoped to the /support/checkout route itself, not mounted
  // as blanket middleware at the /api prefix — app.use("/api", mw, router)
  // would have run `mw` for every /api/* request regardless of which router
  // ultimately handled it (Express matches the mount prefix before trying
  // the router's own routes), capping the whole API at the checkout-specific
  // rate instead of just the one endpoint.
  app.use("/api", createSupportRoutes(supportCheckoutLimit));
  // Partner payment + Stripe webhook: before the admin routers, whose
  // router-level requireAdmin answers every /api path that reaches them.
  app.use("/api", createStripeWebhookRoute(payments));
  app.use("/api", createIdentityWebhookRoute(stranger));
  app.use("/api", createDeckRoute(rateLimit({ windowMs: 60_000, max: 60, standardHeaders: true, legacyHeaders: false })));
  app.use("/api", createStrangerRoutes(stranger, rateLimit({ windowMs: 60_000, max: 30, standardHeaders: true, legacyHeaders: false })));
  let share: ShareService | null = null;
  let learning: LearningService | null = null;
  if (hostTools) {
    app.use("/api", createHostToolsRoutes(hostTools, rateLimit({ windowMs: 60_000, max: 30, standardHeaders: true, legacyHeaders: false })));
    app.use("/api", createHostToolsAdminRoutes(hostTools));
    const portal = new HostPortal(hostTools);
    share = new ShareService({
      hosts: hostTools, repo, games,
      names: (id) => Object.fromEntries((sessions.get(id)?.players ?? []).map((p) => [p.slot, p.displayName])),
    });
    learning = new LearningService(hostTools, share);
    // An unlinked seat: the placeholder name everywhere the co-parent sees it (live and saved), and a new token,
    // so the old resume credential reads nothing. The co-parent's seat is untouched.
    const retireSeat = async (gameId: string, slot: "parent1" | "parent2", placeholder: string) => {
      const token = randomUUID();
      const live = sessions.get(gameId);
      if (live) {
        sessions.set(gameId, { ...live, players: live.players.map((p) => (p.slot === slot ? { ...p, displayName: placeholder, token } : p)) });
      }
      const saved = (await repo.loadPlayers(gameId)).some((p) => p.slot === slot);
      if (saved || live?.players.some((p) => p.slot === slot)) await repo.savePlayer(gameId, slot, placeholder, token);
    };
    const unlink = new UnlinkService(hostTools, share, retireSeat);
    stranger.resolveUnlinked = (placeholder) => unlink.originalSubject(placeholder);
    mayListKid = (userId, gameId) => (hostTools.active() ? unlink.mayList(userId, gameId) : Promise.resolve(true));
    const account = new AccountService(hostTools, share, portal, games, repo, learning, unlink);
    const invites = new InviteService(hostTools);
    app.use("/api", createHostInviteRoutes(hostTools, invites, rateLimit({ windowMs: 60_000, max: 30, standardHeaders: true, legacyHeaders: false })));
    app.use("/api", createHostInviteAdminRoutes(hostTools, invites));
    app.use("/api", createHostPortalRoutes(hostTools, portal, rateLimit({ windowMs: 60_000, max: 60, standardHeaders: true, legacyHeaders: false }), share));
    app.use("/api", createAccountRoutes(hostTools, account, share, unlink, learning, rateLimit({ windowMs: 60_000, max: 60, standardHeaders: true, legacyHeaders: false })));
    app.use("/api", createHostPortalAdminRoutes(hostTools, portal));
    app.use("/api", createHostToolsReviewRoutes(hostTools, learning, unlink));
  }
  app.use("/api", createPartnerPaymentRoutes({ payments, repo, sessions, gameLocks, limit: paymentLimit }));
  // Child safety: evidence ingestion (own token) must be mounted before the
  // admin router, whose router-level requireAdmin answers every /api path
  // that reaches it. The review queue is admin-only on its own.
  app.use("/api", createChildSafetyIngestRoutes(repo));
  app.use("/api", createChildSafetyAdminRoutes(repo));
  app.use("/api", createStrangerAdminRoutes(stranger));
  if (adminQueries) {
    app.use("/api", createAdminRoutes(adminQueries, repo));
  }

  app.get(
    "/health",
    healthHandler ?? ((_req, res) => res.json({ status: "ok", db: dbLabel }))
  );

  // Per-game generated portraits (dynamic, not part of the client build). Must
  // be registered before the SPA catch-all below, or Express 5 would let the
  // catch-all answer /portraits/*.png with index.html.
  app.use("/portraits", express.static(PORTRAITS_DIR));

  if (serveStatic) {
    const clientDist = path.join(process.cwd(), "client", "dist");
    app.use(express.static(clientDist));
    app.get("/*path", (_req, res) => {
      res.sendFile(path.join(clientDist, "index.html"));
    });
  }

  // Report the error to Sentry/GlitchTip (no-op unless SENTRY_DSN is set),
  // then fall through to the response-producing handler below via next(err).
  app.use(sentryExpressErrorHandler);

  // Global error handler — must have 4 params so Express recognises it as an
  // error-handling middleware. Never emits err.stack to clients.
  const errorHandler: ErrorRequestHandler = (_err, _req, res, _next) => {
    res.status(500).json({ error: "An internal error occurred" });
  };
  app.use(errorHandler);

  const httpServer = createServer(app);
  const io = new SocketServer(httpServer, {
    cors: { origin: allowedOrigin },
    path: socketPath,
  });

  // Same ban list as the REST ipBanCheck — a banned IP can't open a
  // multiplayer socket connection either. Fails open on a DB hiccup.
  io.use((socket, next) => {
    repo.isIpBanned(getSocketIp(socket)).then(
      (banned) => {
        if (banned) {
          next(new Error("Forbidden"));
          return;
        }
        next();
      },
      (err) => {
        logger.error("ip_ban_check_failed", { error: err instanceof Error ? err.message : String(err) });
        next();
      }
    );
  });

  registerSocketHandlers({
    io,
    games,
    sessions,
    conversationEngine,
    endgameEngine,
    repo,
    llm,
    gameLocks,
    payments, stranger, hostTools, share, learning, kids,
  });

  let evictionTimer: NodeJS.Timeout | undefined;
  if (enableEviction) {
    evictionTimer = setInterval(() => {
      const now = Date.now();
      for (const [id, state] of games) {
        if (state.phase === "ended" || now - state.lastActivityAt > GAME_TTL_MS) {
          games.delete(id);
        }
      }
    }, EVICTION_INTERVAL_MS);
    evictionTimer.unref();
  }

  async function close(): Promise<void> {
    if (evictionTimer) clearInterval(evictionTimer);
    // io.close() disconnects all clients and closes the underlying HTTP server,
    // so there is no need to close httpServer separately.
    await new Promise<void>((resolve) => io.close(() => resolve()));
  }

  return {
    app,
    httpServer,
    io,
    games,
    sessions,
    conversationEngine,
    endgameEngine,
    repo,
    payments,
    stranger,
    hostTools,
    share,
    kids,
    close,
  };
}
