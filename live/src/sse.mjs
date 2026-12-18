/**
 * Server-Sent Events hub. Pushes one `snapshot` event per change (debounced),
 * with keepalives and reconnect guidance. Browser falls back to polling.
 */
export class SseHub {
  constructor({ keepaliveMs = 15_000, debounceMs = 250, logger = console } = {}) {
    this.clients = new Set();
    this.keepaliveMs = keepaliveMs;
    this.debounceMs = debounceMs;
    this.logger = logger;
    this.broadcastTimer = null;
    this.getSnapshot = null;
    this.pendingBroadcast = false;
    this.keepaliveTimer = setInterval(() => this.#keepalive(), this.keepaliveMs);
    if (this.keepaliveTimer.unref) this.keepaliveTimer.unref();
  }

  get clientCount() {
    return this.clients.size;
  }

  add(req, res, getSnapshot) {
    this.getSnapshot = getSnapshot;
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    if (typeof res.flushHeaders === "function") res.flushHeaders();
    res.write("retry: 3000\n\n");
    const client = { res, alive: true };
    this.clients.add(client);
    req.on("close", () => {
      client.alive = false;
      this.clients.delete(client);
    });
    res.on("error", () => {
      client.alive = false;
      this.clients.delete(client);
    });
    this.#send(client, "snapshot", getSnapshot());
  }

  #send(client, event, data) {
    if (!client.alive) return;
    try {
      client.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch (err) {
      client.alive = false;
      this.clients.delete(client);
      try {
        client.res.end();
      } catch {
        /* ignore */
      }
      this.logger.warn?.("sse write failed:", err.message);
    }
  }

  #keepalive() {
    for (const client of this.clients) {
      if (!client.alive) continue;
      try {
        client.res.write(`: keepalive ${Date.now()}\n\n`);
      } catch {
        client.alive = false;
        this.clients.delete(client);
      }
    }
  }

  /** Debounced broadcast used after sync/user changes. */
  scheduleBroadcast(getSnapshot) {
    if (typeof getSnapshot === "function") this.getSnapshot = getSnapshot;
    this.pendingBroadcast = true;
    if (this.broadcastTimer) return;
    this.broadcastTimer = setTimeout(() => {
      this.broadcastTimer = null;
      if (!this.pendingBroadcast) return;
      this.pendingBroadcast = false;
      this.broadcastNow();
    }, this.debounceMs);
    if (this.broadcastTimer.unref) this.broadcastTimer.unref();
  }

  broadcastNow(snapshotOverride) {
    if (this.clients.size === 0) return;
    if (!this.getSnapshot) return;
    const data = snapshotOverride || this.getSnapshot();
    for (const client of this.clients) this.#send(client, "snapshot", data);
  }

  close() {
    clearInterval(this.keepaliveTimer);
    if (this.broadcastTimer) clearTimeout(this.broadcastTimer);
    this.broadcastTimer = null;
    for (const client of this.clients) {
      client.alive = false;
      try {
        client.res.end();
      } catch {
        /* ignore */
      }
    }
    this.clients.clear();
  }
}
