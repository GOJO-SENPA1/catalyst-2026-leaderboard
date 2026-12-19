/**
 * Tiny HTTP helpers: cookies, bodies, responses, escaping, security headers.
 */
import fs from "node:fs";
import path from "node:path";

export function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    if (!name) continue;
    let value = part.slice(eq + 1).trim();
    try {
      value = decodeURIComponent(value);
    } catch {
      /* keep raw */
    }
    out[name] = value;
  }
  return out;
}

export function serializeCookie(name, value, { maxAgeSeconds, secure, sameSite = "Lax", httpOnly = true } = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, "Path=/"];
  if (maxAgeSeconds !== undefined) parts.push(`Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`);
  if (httpOnly) parts.push("HttpOnly");
  if (secure) parts.push("Secure");
  parts.push(`SameSite=${sameSite}`);
  return parts.join("; ");
}

export async function readBody(req, maxBytes = 1024 * 64) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) {
      const err = new Error("request body too large");
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function readForm(req, maxBytes = 64 * 1024) {
  const body = await readBody(req, maxBytes);
  const type = String(req.headers["content-type"] || "").toLowerCase();
  if (type.startsWith("application/json")) {
    try {
      const data = JSON.parse(body || "{}");
      if (data && typeof data === "object") {
        const params = new URLSearchParams();
        for (const [k, v] of Object.entries(data)) {
          if (v !== undefined && v !== null) params.set(k, String(v));
        }
        return params;
      }
    } catch {
      /* fall through to form parsing */
    }
  }
  return new URLSearchParams(body);
}

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function securityHeaders(cfg) {
  const headers = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "same-origin",
    "X-Frame-Options": "DENY",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Content-Security-Policy": [
      "default-src 'self'",
      "img-src 'self' data:",
      "style-src 'self'",
      "script-src 'self'",
      "connect-src 'self'",
      "font-src 'self'",
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "form-action 'self'",
    ].join("; "),
  };
  if (cfg && cfg.cookieSecure) {
    headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains";
  }
  return headers;
}

export function sendJson(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

export function sendHtml(res, status, html, headers = {}) {
  const payload = Buffer.from(html, "utf8");
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": payload.length,
    ...headers,
  });
  res.end(payload);
}

export function sendText(res, status, text, headers = {}) {
  const payload = Buffer.from(String(text), "utf8");
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": payload.length,
    ...headers,
  });
  res.end(payload);
}

export function sendRedirect(res, location, status = 302, headers = {}) {
  res.writeHead(status, {
    Location: location,
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end();
}

const MIME = {
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".pdf": "application/pdf",
  ".woff2": "font/woff2",
};

export function serveStatic(res, rootDir, urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return false;
  }
  if (decoded.includes("\0")) return false;
  // Static route is for assets only; pages are rendered explicitly.
  if (decoded.toLowerCase().endsWith(".html")) return false;
  const target = path.resolve(rootDir, "." + decoded);
  const root = path.resolve(rootDir) + path.sep;
  if (!target.startsWith(root)) return false;
  let stat;
  try {
    stat = fs.statSync(target);
  } catch {
    return false;
  }
  if (!stat.isFile()) return false;
  const ext = path.extname(target).toLowerCase();
  const type = MIME[ext];
  if (!type) return false;
  const data = fs.readFileSync(target);
  res.writeHead(200, {
    "Content-Type": type,
    "Content-Length": data.length,
    "Cache-Control": "no-cache",
  });
  res.end(data);
  return true;
}

/**
 * Origin check for state-changing requests. When the browser sends Origin we
 * require an exact match with PUBLIC_ORIGIN; Referer is accepted as fallback.
 * Requests with neither (curl, tests) still need the CSRF token.
 */
export function originAllowed(req, cfg) {
  const origin = req.headers.origin;
  if (origin) return origin === cfg.publicOrigin;
  const referer = req.headers.referer;
  if (referer) {
    try {
      return new URL(referer).origin === new URL(cfg.publicOrigin).origin;
    } catch {
      return false;
    }
  }
  return true;
}

export function clientIp(req) {
  return req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : "unknown";
}
