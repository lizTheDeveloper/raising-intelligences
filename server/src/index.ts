import { devMockLlm, readDevHarness } from "./dev/harness.js";
import { RoutingLLMClient } from "./llm/routing-client.js";
import type { LLMUsage } from "./llm/client.js";
import type { ModelTier } from "./llm/model-config.js";
import { traceAppLlm, flushLangfuse, isLangfuseEnabled } from "./observability/langfuse.js";
import {
  type GameRepository,
  InMemoryGameRepository,
  PgGameRepository,
} from "./db/repository.js";
import type { AdminQueries } from "./db/admin-queries.js";
import { PgAdminQueries } from "./db/admin-queries.js";
import { buildServer } from "./app.js";
import { initSentry, isSentryEnabled, flushSentry } from "./observability/sentry.js";
import { logger } from "./logger.js";
import { logPaywallState, readPaymentConfig } from "./payments/config.js";

const REQUIRED_ENV_VARS = ["OPENROUTER_API_KEY"];

function validateConfig(): void {
  // The local harness's canned model (never in production) makes no model calls.
  const missing = readDevHarness().mockLlm ? [] : REQUIRED_ENV_VARS.filter((k) => !process.env[k]);
  if (missing.length) {
    logger.error("missing_env_vars", { missing });
    process.exit(1);
  }
  if (process.env.NODE_ENV === "production" && !process.env.ALLOWED_ORIGIN) {
    logger.error("ALLOWED_ORIGIN must be set in production to avoid CORS defaulting to localhost");
    process.exit(1);
  }
}

async function main() {
  // Initialize error reporting as early as possible so startup errors are
  // captured too. A complete no-op unless SENTRY_DSN is set — its default
  // integrations also install the uncaughtException / unhandledRejection
  // handlers, so no manual process.on wiring is needed here.
  initSentry();

  validateConfig();

  // OpenRouter (OpenAI-compatible) drives all LLM calls, selecting a model per
  // role and tier (see docs/monetization-strategy.md §3.1). Per-call token +
  // cost accounting is logged so per-game cost can be tracked (§3.2). The
  // Langfuse tracer wraps it transparently — a pass-through when no keys are set.
  // MODEL_TIER picks the tier (default "standard"). The Cerebras tier was
  // removed on 2026-11-21: OpenRouter is the only provider, so an old
  // MODEL_TIER=cerebras falls back to standard, loudly.
  const rawTier = process.env.MODEL_TIER ?? "standard";
  if (rawTier === "cerebras") logger.warn("model_tier_removed", { requested: rawTier, using: "standard" });
  const tier: ModelTier = rawTier === "premium" ? "premium" : "standard";
  const onUsage = (u: LLMUsage) => {
    logger.info("llm_usage", {
      role: u.role,
      model: u.model,
      inputTokens: u.inputTokens,
      outputTokens: u.outputTokens,
      costUsd: Number(u.costUsd.toFixed(5)),
    });
  };
  const seed = process.env.LLM_SEED ? Number(process.env.LLM_SEED) : undefined;
  // The canned model (dev harness) goes through the same tracer, so its
  // traces carry the same game ids and tags; with no Langfuse configured the
  // tracer is a pass-through, or writes to RI_DEV_TRACE_FILE when set.
  const llm = traceAppLlm(
    readDevHarness().mockLlm ? devMockLlm() : new RoutingLLMClient(tier, onUsage, "kid_family_chat", seed),
    tier
  );

  // Use Postgres when DATABASE_URL is configured; otherwise an in-memory
  // repository so the server runs with no external dependencies.
  let repo: GameRepository;
  let adminQueries: AdminQueries | undefined;
  const usingPostgres = !!process.env.DATABASE_URL;
  if (usingPostgres) {
    const { migrate } = await import("./db/migrate.js");
    await migrate();
    repo = new PgGameRepository();
    adminQueries = new PgAdminQueries();
    logger.info("persistence_mode", { mode: "postgres" });
    // Child-safety vault: copy any pre-vault flags in, then keep retention.
    const { pool } = await import("./db/pool.js");
    const { backfillLegacyFlags } = await import("./safety/child-safety/maintenance.js");
    await backfillLegacyFlags(repo, pool).catch((err) => {
      logger.error("child_safety_backfill_error", { error: err instanceof Error ? err.message : String(err) });
    });
  } else {
    repo = new InMemoryGameRepository();
    logger.info("persistence_mode", { mode: "in-memory", hint: "set DATABASE_URL to enable Postgres" });
  }

  logger.info("observability", { langfuse: isLangfuseEnabled(), sentry: isSentryEnabled() });
  logPaywallState(readPaymentConfig());

  // Retention sweep for the child-safety vault: dismissed cases after 90
  // days, IP-log rows after 90 days. Never open, confirmed or reported cases.
  const { startPurgeSweep } = await import("./safety/child-safety/maintenance.js");
  const { evidenceKeyConfigured } = await import("./safety/child-safety/crypto.js");
  startPurgeSweep(repo.childSafety);
  if (!evidenceKeyConfigured()) {
    logger.error("child_safety_key_missing", { hint: "set CHILD_SAFETY_EVIDENCE_KEY; evidence is stored unencrypted until then" });
  }

  // In production the app is deployed under the /raising-intelligences subpath.
  // Traefik has a dedicated router (ri-socket-io) that forwards
  // /raising-intelligences/socket.io WITHOUT stripping so the backend sees
  // the full path. Dev and tests use /socket.io.
  const socketPath =
    process.env.NODE_ENV === "production"
      ? "/raising-intelligences/socket.io"
      : "/socket.io";

  const { httpServer, close, stranger, kids } = buildServer({
    llm,
    repo,
    adminQueries,
    serveStatic: process.env.NODE_ENV === "production",
    dbLabel: usingPostgres ? "postgres" : "in-memory",
    socketPath,
    // When on Postgres, /health pings the DB to report real reachability.
    healthHandler: usingPostgres
      ? async (_req, res) => {
          try {
            const { pool } = await import("./db/pool.js");
            await pool.query("SELECT 1");
            res.json({ status: "ok", db: "postgres" });
          } catch {
            res.status(503).json({ status: "error", db: "unreachable" });
          }
        }
      : undefined,
  });
  stranger.logState();
  kids.logState();
  kids.startPurge();

  const PORT = process.env.PORT || 3000;
  httpServer.listen(PORT, () => {
    logger.info("server_started", { port: Number(PORT) });
  });

  const shutdown = async (signal: string) => {
    logger.info("shutdown_initiated", { signal });
    // Close all active connections (including in-flight SSE streams) before
    // tearing down socket.io. This lets tsx watch restart cleanly without
    // having to send SIGKILL, which would otherwise produce "socket hang-up"
    // 500 errors on the client during long LLM calls.
    httpServer.closeAllConnections();
    await close();
    await flushLangfuse();
    await flushSentry();
    process.exit(0);
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((err) => {
  logger.error("fatal_startup_error", { error: String(err) });
  process.exit(1);
});
