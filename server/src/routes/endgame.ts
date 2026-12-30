import { Router } from "express";
import type { Request, Response, RequestHandler } from "express";
import { passThrough } from "./partner-payment.js";
import { EndgameEngine } from "../game/endgame-engine.js";
import type { GameRepository } from "../db/repository.js";
import type { GameState } from "../types.js";
import { logger } from "../logger.js";
import { buildMomentsWithImages } from "../game/album-generator.js";
import { withGameLock } from "../lib/game-lock.js";
import { initSSE, sseChunk, sseDone, sseError } from "../lib/sse.js";
import { resolveGame } from "../lib/resolve-game.js";
import type { KidAccounts } from "../kids/service.js";
import { requireGameWriter, type MatrixVerifier, type SeatOf } from "../security/game-read-access.js";

interface EndgameRouteOptions {
  llmRateLimit?: RequestHandler;
  /** Partner payment gate, attached per route (see routes/game.ts). */
  requirePaid?: RequestHandler;
  /** Shared lock map — pass the same instance used by game routes and socket
   * handlers so all operations on the same game are serialized. */
  gameLocks?: Map<string, Promise<void>>;
  /** Who holds a seat in a game, by token (app.ts). Default: no seats. */
  seatOf?: SeatOf;
  /** Matrix OpenID verifier (app.ts). Default: nobody verifies. */
  verifyMatrix?: MatrixVerifier;
  /** Kid accounts (app.ts). Absent: no check. */
  kids?: KidAccounts;
}

/**
 * Endgame HTTP routes. The factory takes the shared in-memory games Map so it
 * reads and writes the same store the rest of the game routes use — the
 * integrator passes in the Map that backs createGameRoutes.
 */
export function createEndgameRoutes(
  engine: EndgameEngine,
  games: Map<string, GameState>,
  repo: GameRepository,
  options: EndgameRouteOptions = {}
): Router {
  const {
    llmRateLimit,
    gameLocks = new Map<string, Promise<void>>(),
    requirePaid = passThrough,
    seatOf = async () => ({ seated: false, slot: null }),
    verifyMatrix = async () => null,
    kids,
  } = options;
  const router = Router();

  const lock = <T>(gameId: string, fn: () => Promise<T>) => withGameLock(gameLocks, gameId, fn);
  const resolve = (id: string) => resolveGame(id, games, repo);
  // Generating an epilogue or report card costs LLM calls and overwrites what
  // the game had: only the game's own players (same credentials as GET /state).
  const writer = requireGameWriter({ repo, seatOf, verifyMatrix, resolveGame: resolve, kids });

  router.post("/game/:id/epilogue", writer, requirePaid, ...(llmRateLimit ? [llmRateLimit] : []), async (req: Request, res: Response) => {
    if (!(await resolve(req.params.id as string))) {
      res.status(404).json({ error: "Game not found" });
      return;
    }

    initSSE(res);

    try {
      await lock(req.params.id as string, async () => {
        const state = await resolve(req.params.id as string);
        if (!state) { sseError(res, "Game not found"); return; }
        try {
          const result = await engine.generateEpilogue(state, (chunk) => { sseChunk(res, chunk); });
          games.set(result.state.id, result.state);
          await repo.saveGame(result.state);
          sseDone(res, { phase: result.state.phase, epilogue: result.epilogue });
        } catch (err) {
          logger.error("epilogue_error", { gameId: req.params.id, error: err instanceof Error ? err.stack : String(err) });
          sseError(res, "An internal error occurred");
        }
      });
    } catch (err) {
      logger.error("epilogue_lock_error", { gameId: req.params.id, error: err instanceof Error ? err.stack : String(err) });
      sseError(res, "An internal error occurred");
    }
  });

  router.post("/game/:id/adult-chat", writer, requirePaid, async (req: Request, res: Response) => {
    const state = games.get(req.params.id as string);
    if (!state) {
      res.status(404).json({ error: "Game not found" });
      return;
    }
    const { scenario } = req.body as { scenario: string };
    if (!scenario) {
      res.status(400).json({ error: "scenario is required" });
      return;
    }
    try {
      const next = await engine.startAdultConversation(state, scenario);
      games.set(next.id, next);
      // Persist the scenario event itself — `events` is its own table, so
      // saveGame stores only the number. See the socket ADULT_CHAT handler.
      if (next.currentEvent) await repo.saveEvent(next.id, next.currentEvent);
      await repo.saveGame(next);
      res.json({ phase: next.phase, event: next.currentEvent });
    } catch (err) {
      logger.error("adult_chat_error", { gameId: req.params.id, error: err instanceof Error ? err.stack : String(err) });
      res.status(500).json({ error: "An internal error occurred" });
    }
  });

  router.post("/game/:id/report-card", writer, requirePaid, ...(llmRateLimit ? [llmRateLimit] : []), async (req: Request, res: Response) => {
    if (!(await resolve(req.params.id as string))) {
      res.status(404).json({ error: "Game not found" });
      return;
    }
    const { epilogue } = req.body as { epilogue?: string };

    initSSE(res);

    try {
      await lock(req.params.id as string, async () => {
        const state = await resolve(req.params.id as string);
        if (!state) { sseError(res, "Game not found"); return; }
        // Server's own copy wins over the request body, matching the socket
        // REPORT_CARD handler: the client's epilogue can be "" on any client
        // that wasn't present when it was generated. The body survives as the
        // fallback for a game rehydrated from the database, where the epilogue
        // is not restored (see GameState.epilogue).
        const resolvedEpilogue = state.epilogue || epilogue || "";
        try {
          const result = await engine.generateReportCard(state, resolvedEpilogue, (chunk) => {
            sseChunk(res, chunk);
          });
          games.set(result.state.id, result.state);
          await repo.saveEndgame(result.state.id, resolvedEpilogue, result.reportCard);
          await repo.saveGame(result.state);
          sseDone(res, { phase: result.state.phase, reportCard: result.reportCard });

          // Fire-and-forget album generation
          const userId = req.query.userId as string | undefined;
          if (userId) {
            (async () => {
              try {
                let partnerDisplayName: string | undefined;
                const isSoloGame = state.relationshipType === "solo parent" || state.relationshipType === "solo";
                if (!isSoloGame) {
                  const players = await repo.loadPlayers(state.id);
                  const otherPlayer = players.find(p => p.slot === "parent2");
                  partnerDisplayName = otherPlayer?.displayName ?? undefined;
                }

                const albumData = await engine.generateAlbumData(
                  state, resolvedEpilogue, result.reportCard, partnerDisplayName
                );

                const partnerType = isSoloGame ? "generated" : "real";
                const partnerId = await repo.saveAlbumPartner({
                  userId,
                  partnerName: albumData.partnerName,
                  partnerType,
                  relationshipSummary: albumData.relationshipSummary,
                });

                const momentsWithImages = await buildMomentsWithImages(state.id, albumData);

                await repo.saveAlbumMoments(state.id, momentsWithImages);
                await repo.linkGameToPartner(userId, state.id, partnerId);

                logger.info("album_generated", { gameId: state.id, userId, moments: momentsWithImages.length });
              } catch (e) {
                logger.error("album_generation_failed", { gameId: state.id, error: (e as Error).message });
              }
            })();
          }
        } catch (err) {
          logger.error("report_card_error", { gameId: req.params.id, error: err instanceof Error ? err.stack : String(err) });
          sseError(res, "An internal error occurred");
        }
      });
    } catch (err) {
      logger.error("report_card_lock_error", { gameId: req.params.id, error: err instanceof Error ? err.stack : String(err) });
      sseError(res, "An internal error occurred");
    }
  });

  return router;
}
