import { once } from "node:events";
import { createServer } from "node:http";

import { ATTR_SERVER_PORT } from "@opentelemetry/semantic-conventions";
import { errorCode, handleClientError } from "../http/observation.mjs";
import observability from "../observability/index.mjs";
import { openModerationStore } from "../persistence/moderation_store.mjs";
import { check_output_directory } from "./check_output_directory.mjs";

const { logger } = observability;
const MODERATION_PRUNE_INTERVAL_MS = 60 * 60 * 1000;

/** @import { HttpRequestHandler, ServerApp, ServerConfig, ServerRuntime, SocketServerModule } from "../../types/server-runtime.d.ts" */

/**
 * @param {() => Promise<void>} close
 * @returns {void}
 */
function installShutdownHandlers(close) {
  let shutdownRequested = false;

  /**
   * @param {NodeJS.Signals} signal
   * @returns {Promise<void>}
   */
  async function shutdown(signal) {
    if (shutdownRequested) return;
    shutdownRequested = true;
    logger.info("server.shutdown_started", { signal });
    try {
      await close();
      logger.info("server.shutdown_completed", { signal });
      process.exit(0);
    } catch (error) {
      logger.error("server.shutdown_failed", {
        signal,
        error,
      });
      process.exit(1);
    }
  }

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
}

/**
 * @param {import("http").Server} server
 * @returns {Promise<void>}
 */
function closeHttpServer(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (!error || errorCode(error) === "ERR_SERVER_NOT_RUNNING") {
        resolve();
        return;
      }
      reject(error);
    });
    server.closeAllConnections?.();
  });
}

/**
 * Starts the HTTP server, attaches sockets, and owns process-level lifecycle.
 *
 * @param {ServerConfig} config
 * @param {{
 *   runtime: (config: ServerConfig, moderation: import("../../types/server-runtime.d.ts").ModerationStore) => ServerRuntime,
 *   http: HttpRequestHandler,
 *   sockets: SocketServerModule,
 *   installShutdownHandlers?: boolean,
 *   logStarted?: boolean,
 * }} options
 * @returns {Promise<ServerApp>}
 */
async function startWhiteboardServer(config, options) {
  await check_output_directory(config.HISTORY_DIR);
  const moderation = openModerationStore(config.HISTORY_DIR);
  let close = async () => moderation.close();
  /** @type {ServerApp} */
  let app;
  try {
    moderation.pruneExpiredGrants(Date.now());
    const runtime = options.runtime(config, moderation);
    app = createServer((request, response) => {
      options.http({ request, response, runtime });
    });
    app.on("clientError", handleClientError);
    /** @type {Promise<void> | undefined} */
    let shutdownPromise;
    /** @type {ReturnType<typeof setInterval> | undefined} */
    let pruneTimer;
    close = app.shutdown = () => (shutdownPromise ??= stop());
    async function stop() {
      clearInterval(pruneTimer);
      try {
        const results = await Promise.allSettled([
          options.sockets.shutdown?.(),
          closeHttpServer(app),
        ]);
        for (const result of results) {
          if (result.status === "rejected") throw result.reason;
        }
      } finally {
        moderation.close();
      }
    }

    await options.sockets.start(app, config, moderation);
    const listening = once(app, "listening");
    app.listen(config.PORT, config.HOST);
    await listening;
    pruneTimer = setInterval(() => {
      try {
        moderation.pruneExpiredGrants(Date.now());
      } catch (error) {
        logger.error("moderation.prune_failed", { error });
      }
    }, MODERATION_PRUNE_INTERVAL_MS).unref();
  } catch (error) {
    await close().catch((cleanupError) => {
      logger.error("server.start_cleanup_failed", { error: cleanupError });
    });
    throw error;
  }

  if (options.installShutdownHandlers === true) {
    installShutdownHandlers(close);
  }
  if (options.logStarted !== false) {
    const address = app.address();
    const actualPort =
      address && typeof address !== "string" ? address.port : undefined;
    logger.info("server.started", {
      [ATTR_SERVER_PORT]: actualPort,
      "log.level": config.LOG_LEVEL,
    });
    if (process.send) {
      process.send({ type: "server-started", port: actualPort });
    }
  }
  return app;
}

export { startWhiteboardServer };
