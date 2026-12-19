// Netlify Function (v2): POST /api/join
// Invites a participant's GitHub username into the event org.
// Env: GITHUB_TOKEN (admin:org or Organization members: R/W), GITHUB_ORG (default catalyst-2026).

const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function normalizeLogin(value) {
  const login = String(value || "").trim().replace(/^@+/, "").trim();
  if (!LOGIN_RE.test(login) || login.endsWith("-") || login.includes("--")) return null;
  return login;
}

async function gh(path, init = {}) {
  const token = process.env.GITHUB_TOKEN || "";
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "catalyst-2026-leaderboard",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(init.headers || {}),
  };
  return fetch("https://api.github.com" + path, { ...init, headers });
}

async function saveEnrollment(row) {
  // Best effort: Netlify Blobs is optional; inviting still works without it.
  try {
    const { getStore } = await import("@netlify/blobs");
    const store = getStore({ name: "enrollments", consistency: "strong" });
    await store.setJSON(row.login, row);
  } catch (_) {
    /* ignore storage errors */
  }
}

export default async (request) => {
  if (request.method !== "POST") return json({ error: "POST only" }, 405);

  let payload = {};
  try {
    const ct = request.headers.get("content-type") || "";
    if (ct.includes("application/json")) payload = await request.json();
    else {
      const fd = await request.formData();
      payload = { login: fd.get("login"), name: fd.get("name"), team: fd.get("team") };
    }
  } catch (_) {
    return json({ error: "Could not read the form." }, 400);
  }

  const login = normalizeLogin(payload.login);
  if (!login) {
    return json({ error: "Enter a GitHub username (letters, numbers and single hyphens, up to 39 chars)." }, 400);
  }
  const org = (process.env.GITHUB_ORG || "catafork").trim();
  const fallbackOrg = (process.env.GITHUB_ORG_FALLBACK || "PROJECT-MEDUSA").trim();
  const displayName = String(payload.name || "").trim().slice(0, 120) || null;
  const team = String(payload.team || "").trim().slice(0, 120) || null;
  const token = process.env.GITHUB_TOKEN || "";
  const now = new Date().toISOString();

  let status, detail, usedOrg = null;

  if (!token) {
    status = "pending";
    detail = "No GITHUB_TOKEN on the server: the invite is queued for an organiser.";
  } else {
    try {
      // 1. The account must exist. GitHub's PUT membership does not reject unknown names.
      const ures = await gh(`/users/${encodeURIComponent(login)}`);
      if (ures.status === 404) {
        status = "failed";
        detail = `No GitHub account named "${login}". Check the spelling, then try again.`;
      } else if (ures.status === 403 || ures.status === 429) {
        status = "failed";
        detail = "GitHub rate limit or token permission problem. Try again in a few minutes.";
      } else if (!ures.ok) {
        status = "failed";
        detail = `GitHub said ${ures.status} while looking up that account.`;
      } else {
        async function tryOrg(orgName) {
          const mres = await gh(`/orgs/${encodeURIComponent(orgName)}/memberships/${encodeURIComponent(login)}`);
          if (mres.status === 200) {
            const m = await mres.json().catch(() => ({}));
            if (m.state === "active") {
              return { status: "already_member", detail: `Already a member of ${orgName}.`, rateLimited: false, org: orgName };
            }
            return { status: "invited", detail: `Invitation to ${orgName} already sent. Check GitHub notifications or email to accept.`, rateLimited: false, org: orgName };
          }
          if (mres.status === 404) {
            const put = await gh(`/orgs/${encodeURIComponent(orgName)}/memberships/${encodeURIComponent(login)}`, {
              method: "PUT",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ role: "member" }),
            });
            const pj = await put.json().catch(() => ({}));
            if (put.ok && (pj.state === "pending" || pj.state === "active")) {
              return { status: "invited", detail: `Invitation sent to ${orgName}. Accept it at github.com/orgs/${orgName}/invitation. Your team repo invite comes separately.`, rateLimited: false, org: orgName };
            }
            if (put.status === 422) {
              return { status: "invited", detail: `GitHub already has a pending invitation to ${orgName} for this username.`, rateLimited: false, org: orgName };
            }
            if (put.status === 403) {
              const msg = String(pj.message || "");
              if (/invitation rate limit|secondary rate limit|rate limit/i.test(msg)) {
                return { status: "pending", detail: `GitHub's ${orgName} invitation limit is full right now.`, rateLimited: true, org: orgName };
              }
              return { status: "failed", detail: "The org could not send the invite (check the token's admin:org scope and org name).", rateLimited: false, org: orgName };
            }
            if (put.status === 404) {
              return { status: "failed", detail: "GitHub could not find that username. Check the spelling.", rateLimited: false, org: orgName };
            }
            if (put.ok) {
              return { status: "failed", detail: "GitHub did not confirm the invitation. Try again in a minute.", rateLimited: false, org: orgName };
            }
            return { status: "failed", detail: `GitHub said ${put.status}.`, rateLimited: false, org: orgName };
          }
          if (mres.status === 403 || mres.status === 429) {
            return { status: "failed", detail: "GitHub rate limit or token permission problem. Try again in a few minutes.", rateLimited: false, org: orgName };
          }
          return { status: "failed", detail: `GitHub said ${mres.status}.`, rateLimited: false, org: orgName };
        }

        let chosen = await tryOrg(org);
        if (chosen.rateLimited && fallbackOrg && fallbackOrg.toLowerCase() !== org.toLowerCase()) {
          const backup = await tryOrg(fallbackOrg);
          if (!backup.rateLimited) {
            chosen = backup;
          } else {
            chosen = {
              status: "pending",
              rateLimited: true,
              org: null,
              detail: "GitHub's org invitation limits are full right now. Your request is saved — an organiser will add you to the org manually. You do not need to resubmit.",
            };
          }
        } else if (chosen.rateLimited) {
          chosen = {
            status: "pending",
            rateLimited: true,
            org: null,
            detail: "GitHub's org invitation limit (50 per 24 hours) is full right now. Your request is saved — an organiser will add you to the org manually. You do not need to resubmit.",
          };
        }
        status = chosen.status;
        detail = chosen.detail;
        if (chosen.org) usedOrg = chosen.org;
      }
    } catch (_) {
      status = "failed";
      detail = "Could not reach GitHub. Try again in a minute.";
    }
  }

  console.log("join-attempt", login.toLowerCase(), status, usedOrg || "-");
  const row = { login: login.toLowerCase(), display_name: displayName, team, status, detail, at: now, org: usedOrg || null };
  // Only real outcomes are stored; failed attempts (typos, missing accounts) stay out of the roster.
  if (status !== "failed") await saveEnrollment(row);
  return json({ login, status, detail, org: usedOrg });
};

export const config = { path: "/api/join" };
