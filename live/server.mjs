#!/usr/bin/env node
/**
 * Entry point for the Catalyst 2026 live code-time leaderboard.
 */
import { loadConfig } from "./src/config.mjs";
import { createApp } from "./src/app.mjs";

function main() {
  let cfg;
  try {
    cfg = loadConfig();
  } catch (err) {
    console.error("Configuration error:", err.message);
    process.exit(1);
  }

  const logger = console;
  const app = createApp({ cfg, logger });

  app.server.on("error", (err) => {
    console.error(`HTTP server error: ${err.message}`);
    process.exit(1);
  });

  app.server.listen(cfg.port, cfg.host, () => {
    const lines = [
      `Catalyst 2026 live code time listening on http://${cfg.host}:${cfg.port}`,
      `Public origin: ${cfg.publicOrigin}`,
      `Event: ${cfg.event.name} · ${cfg.event.windowStart} → ${cfg.event.windowEnd} (${cfg.event.timezone})`,
      `Database: ${cfg.dbPath}`,
    ];
    if (cfg.mock) {
      lines.push("MOCK MODE: demo data only, OAuth disabled (never enable in production).");
    } else if (!cfg.oauthConfigured) {
      lines.push(
        "WARNING: WakaTime OAuth is not configured (set WAKATIME_CLIENT_ID, WAKATIME_CLIENT_SECRET, TOKEN_ENCRYPTION_KEY). /auth/wakatime will return 503.",
      );
    } else {
      lines.push(`Register this Redirect URI in the WakaTime app: ${cfg.redirectUri}`);
    }
    for (const line of lines) logger.log(line);
  });

  let closing = false;
  const shutdown = (signal) => {
    if (closing) return;
    closing = true;
    logger.log(`Received ${signal}, shutting down...`);
    // End SSE streams first so server.close() can finish.
    try {
      app.sse.close();
    } catch {
      /* ignore */
    }
    const done = () => {
      app.close();
      process.exit(0);
    };
    app.server.close(done);
    if (typeof app.server.closeAllConnections === "function") app.server.closeAllConnections();
    setTimeout(() => {
      try {
        app.close();
      } catch {
        /* ignore */
      }
      process.exit(0);
    }, 5000).unref();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main();
