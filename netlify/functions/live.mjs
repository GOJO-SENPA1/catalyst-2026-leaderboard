// Netlify Function v2: GET /live -> 302 to the Catalyst 2026 live code-time board.
//
// The site's footer links to /live. This function reads LIVE_URL from the
// Netlify site environment (Site configuration -> Environment variables), for
// example https://catalyst-live.onrender.com (origin only) or a full
// https://<node-host>/live URL. Set it with:
//   node live/scripts/link-site.mjs https://<node-host>
// or in the Netlify UI. Without LIVE_URL it serves a friendly holding page
// (HTTP 503) instead of a broken link.

const HOLDING_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Live code time — Catalyst 2026</title>
<meta name="color-scheme" content="dark">
<style>
  html,body{margin:0;min-height:100vh;background:#0b1230;color:#f3efe2;
    font-family:'Noto Sans','Segoe UI',system-ui,-apple-system,sans-serif;display:flex;align-items:center;justify-content:center}
  .card{max-width:560px;margin:24px;padding:34px 30px;background:#111a44;border:1px solid rgba(243,239,226,.14);border-radius:8px}
  .eyebrow{font-size:12px;letter-spacing:.22em;text-transform:uppercase;color:#ffc928;font-weight:700}
  h1{font-size:clamp(28px,5vw,40px);line-height:1.05;margin:10px 0 12px;font-weight:800}
  p{color:#8f9ac2;font-size:16px;line-height:1.5;margin:0 0 22px}
  a{display:inline-block;padding:11px 16px;border:1.5px solid #ffc928;color:#ffc928;
    text-decoration:none;font-weight:800;font-size:14px;letter-spacing:.04em;border-radius:4px}
  a:hover{background:#ffc928;color:#0b1230}
</style>
</head>
<body>
<main class="card">
  <div class="eyebrow">Catalyst 2026</div>
  <h1>Live code time is not open yet</h1>
  <p>The live WakaTime board opens here once the event host is connected. The main board and join page are live now.</p>
  <a href="/">Back to the main board</a>
</main>
</body>
</html>`;

/** Normalize LIVE_URL to the redirect target. Returns null if unset/invalid. */
export function resolveLiveTarget(raw) {
  const s = String(raw || "").trim();
  if (!s || /[<>\s]/.test(s)) return null;
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password) return null;
  url.hash = "";
  url.search = "";
  if (url.pathname && url.pathname !== "/") {
    url.pathname = url.pathname.replace(/\/+$/, "");
  } else {
    if (url.protocol === "http:" && !/^http:\/\/(localhost|127\.0\.0\.1)(?::\d+)?$/i.test(url.origin)) {
      // Plain HTTP is allowed only for local testing with Netlify dev.
      return null;
    }
    url.pathname = "/live";
  }
  return url.toString();
}

export default async function handler(request) {
  const method = String(request.method || "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { Allow: "GET, HEAD", "Cache-Control": "no-store" },
    });
  }
  const target = resolveLiveTarget(process.env.LIVE_URL);
  if (!target) {
    return new Response(HOLDING_PAGE, {
      status: 503,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  }
  return new Response(null, {
    status: 302,
    headers: { Location: target, "Cache-Control": "no-store" },
  });
}

export const config = { path: "/live" };
