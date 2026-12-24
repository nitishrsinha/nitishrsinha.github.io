/**
 * research-gate: TOTP-gated key release and publishing for StatiCrypt-protected pages.
 *
 * POST /        {"code": "123456"}
 *                 -> {"key": "<staticrypt hashed password>", "memo_session": "<uuid>"} on success.
 * POST /upload  {"code": "123456", "filename": "paper.html", "content": "<html>..."}
 *                 -> encrypts content in StatiCrypt format with STATICRYPT_KEY and
 *                    commits it to private/<filename> on GitHub. {"ok": true, ...}
 * POST /delete  {"code": "123456", "filename": "paper.html"}
 *                 -> removes private/<filename> from the repo. {"ok": true, ...}
 * GET  /fci-g   -> the Fed's FCI-G monthly CSV, proxied with CORS headers and
 *                  edge-cached for a day (the Fed doesn't serve CORS, and the
 *                  public CORS proxies the calculator used have all died).
 * GET  /memos   -> proxies to voicememos worker (requires Authorization: Bearer <memo_session>)
 *                  query params: q, from, to, mode, folder (for today: add ?today=1)
 * POST /memos   {"session": "<uuid>", "transcript": "...", "tags": "...", "mode": "free"}
 *                 -> creates a text memo in the voicememos DB.
 * GET  /links   -> proxies links for a folder (requires Authorization: Bearer <memo_session>)
 *                  query params: folder, or all=1 for every folder; status=to_read|keep
 * GET  /links/themes -> folders in use, with total and to-read counts (same auth)
 * POST /links   {"session": "<uuid>", "url": "...", "label": "...", "folder": "...", "status": "to_read"}
 *                 -> creates a link in the voicememos DB; a URL already saved comes back
 *                    unchanged with "duplicate": true.
 * PATCH /links  {"session": "<uuid>", "id": "<link-id>", "status": "keep", "folder": "..."}
 *                 -> changes a link's status and/or folder.
 * GET  /attention -> weekly attention index per topic, from the X monitor database
 *                  (requires Authorization: Bearer <memo_session>)
 * DELETE /links {"session": "<uuid>", "id": "<link-id>"}
 *                 -> deletes a link.
 *
 * Secrets (set via `wrangler secret put`):
 *   TOTP_SECRET       - base32 TOTP secret (the one behind the authenticator QR code)
 *   STATICRYPT_KEY    - StatiCrypt derived key (output of derive-key.mjs / staticrypt --share)
 *   GITHUB_TOKEN      - fine-grained PAT, contents read/write on the site repo only
 *   VOICE_EXTERNAL_KEY - shared secret for voicememos /api/external/* routes
 *
 * Bindings:
 *   XMONITOR       - D1 database of the X economic monitor; only read here (optional)
 *   RATE_LIMIT     - KV namespace for rate limiting, replay protection, and memo sessions (required)
 *
 * Vars:
 *   ALLOWED_ORIGIN  - origin allowed to call this worker from a browser
 *   GITHUB_REPO     - owner/repo to publish into
 *   GITHUB_BRANCH   - branch to commit to
 *   VOICE_MEMO_URL  - base URL of the voicememos worker (no trailing slash)
 */

import template from "./template.html";
import { staticryptEncrypt, buildProtectedPage } from "./staticrypt-format.js";

const TOTP_STEP_SECONDS = 30;
const TOTP_WINDOW = 1; // accept previous/current/next step (clock drift)
const MAX_FAILS_PER_IP = 5; // per FAIL_TTL_SECONDS
const MAX_FAILS_GLOBAL = 10; // per FAIL_TTL_SECONDS, across all IPs
const FAIL_TTL_SECONDS = 900;
const MAX_CONTENT_BYTES = 25 * 1024 * 1024;
const MEMO_SESSION_TTL_SECONDS = 4 * 3600;

const FCI_G_CSV_URL =
  "https://www.federalreserve.gov/econres/notes/feds-notes/fci_g_public_monthly_3yr.csv";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Decode(s) {
  const clean = s.toUpperCase().replace(/[\s=-]/g, "");
  let bits = 0;
  let value = 0;
  const out = [];
  for (const c of clean) {
    const idx = BASE32_ALPHABET.indexOf(c);
    if (idx === -1) throw new Error("invalid base32 character");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

export async function totpCode(secretBytes, counter) {
  const key = await crypto.subtle.importKey(
    "raw",
    secretBytes,
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"]
  );
  const msg = new Uint8Array(8);
  let c = counter;
  for (let i = 7; i >= 0; i--) {
    msg[i] = c & 0xff;
    c = Math.floor(c / 256);
  }
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, msg));
  const offset = mac[mac.length - 1] & 0x0f;
  const bin =
    ((mac[offset] & 0x7f) << 24) |
    (mac[offset + 1] << 16) |
    (mac[offset + 2] << 8) |
    mac[offset + 3];
  return String(bin % 1_000_000).padStart(6, "0");
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Returns the matched time-step counter, or null if the code is invalid. */
export async function verifyTotp(secret, code, nowMs = Date.now()) {
  const secretBytes = base32Decode(secret);
  const counter = Math.floor(nowMs / 1000 / TOTP_STEP_SECONDS);
  let matched = null;
  for (let i = -TOTP_WINDOW; i <= TOTP_WINDOW; i++) {
    const expected = await totpCode(secretBytes, counter + i);
    // no early exit: check every step so timing doesn't reveal which matched
    if (timingSafeEqual(expected, code) && matched === null) {
      matched = counter + i;
    }
  }
  return matched;
}

function bytesToBase64(bytes) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function json(body, status, corsHeaders) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders },
  });
}

async function bumpFailCounter(kv, key) {
  const current = parseInt((await kv.get(key)) || "0", 10);
  await kv.put(key, String(current + 1), { expirationTtl: FAIL_TTL_SECONDS });
}

/**
 * Rate-limited, replay-protected TOTP check shared by all routes.
 * Returns { ok: true } or { ok: false, status, error }.
 */
async function authenticate(env, request, code) {
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) {
    return { ok: false, status: 400, error: "code must be 6 digits" };
  }

  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const ipKey = `fails:${ip}`;
  const [ipFails, globalFails] = await Promise.all([
    env.RATE_LIMIT.get(ipKey),
    env.RATE_LIMIT.get("fails:global"),
  ]);
  if (
    parseInt(ipFails || "0", 10) >= MAX_FAILS_PER_IP ||
    parseInt(globalFails || "0", 10) >= MAX_FAILS_GLOBAL
  ) {
    return { ok: false, status: 429, error: "too many attempts, try again later" };
  }

  const matchedCounter = await verifyTotp(env.TOTP_SECRET, code);

  if (matchedCounter === null) {
    await Promise.all([
      bumpFailCounter(env.RATE_LIMIT, ipKey),
      bumpFailCounter(env.RATE_LIMIT, "fails:global"),
    ]);
    return { ok: false, status: 401, error: "invalid code" };
  }

  // replay protection: each code (time step) can only be used once
  const lastCounter = parseInt((await env.RATE_LIMIT.get("last_counter")) || "0", 10);
  if (matchedCounter <= lastCounter) {
    return { ok: false, status: 401, error: "code already used, wait for the next one" };
  }
  await env.RATE_LIMIT.put("last_counter", String(matchedCounter));

  return { ok: true };
}

async function githubRequest(env, method, path, body) {
  return fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "research-gate-worker",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

function isValidFilename(filename) {
  return (
    typeof filename === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}\.html$/.test(filename) &&
    filename !== "index.html"
  );
}

/** Optional single-level folder under private/. */
function isValidFolder(folder) {
  return (
    folder === undefined ||
    folder === "" ||
    (typeof folder === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$/.test(folder))
  );
}

function contentApiPath(env, folder, filename) {
  const repo = env.GITHUB_REPO || "nitishrsinha/nitishrsinha.github.io";
  const dir = folder ? `private/${folder}` : "private";
  return { apiPath: `/repos/${repo}/contents/${dir}/${filename}`, relPath: `${dir}/${filename}` };
}

/** Look up the blob sha of private/<filename>; undefined if it doesn't exist. */
async function getFileSha(env, apiPath, branch) {
  const res = await githubRequest(env, "GET", `${apiPath}?ref=${branch}`);
  if (res.status === 200) return (await res.json()).sha;
  if (res.status === 404) return undefined;
  throw new Error(`GitHub lookup failed (${res.status})`);
}

async function handleUpload(env, request, corsHeaders) {
  if (!env.GITHUB_TOKEN) {
    return json({ error: "GITHUB_TOKEN secret not configured" }, 500, corsHeaders);
  }

  let code, filename, content, folder;
  try {
    ({ code, filename, content, folder } = await request.json());
  } catch {
    return json({ error: "invalid JSON body" }, 400, corsHeaders);
  }

  const auth = await authenticate(env, request, code);
  if (!auth.ok) {
    return json({ error: auth.error }, auth.status, corsHeaders);
  }

  if (!isValidFilename(filename)) {
    return json(
      { error: "filename must be a simple .html name (and not index.html)" },
      400,
      corsHeaders
    );
  }
  if (!isValidFolder(folder)) {
    return json({ error: "folder must be a simple name (letters, digits, ._-)" }, 400, corsHeaders);
  }
  if (typeof content !== "string" || content.length === 0) {
    return json({ error: "content must be a non-empty string" }, 400, corsHeaders);
  }
  if (content.length > MAX_CONTENT_BYTES) {
    return json({ error: "content too large (25MB max)" }, 413, corsHeaders);
  }

  const payload = await staticryptEncrypt(content, env.STATICRYPT_KEY);
  const page = buildProtectedPage(payload, template);
  const pageBase64 = bytesToBase64(new TextEncoder().encode(page));

  const branch = env.GITHUB_BRANCH || "main";
  const { apiPath, relPath } = contentApiPath(env, folder, filename);

  // existing file? need its sha to update
  let sha;
  try {
    sha = await getFileSha(env, apiPath, branch);
  } catch (err) {
    return json({ error: err.message }, 502, corsHeaders);
  }

  const putRes = await githubRequest(env, "PUT", apiPath, {
    message: `Publish protected document: ${filename}`,
    content: pageBase64,
    branch,
    ...(sha ? { sha } : {}),
  });
  if (!putRes.ok) {
    const detail = await putRes.text();
    return json(
      { error: `GitHub commit failed (${putRes.status}): ${detail.slice(0, 200)}` },
      502,
      corsHeaders
    );
  }

  const result = await putRes.json();
  return json(
    {
      ok: true,
      path: relPath,
      updated: Boolean(sha),
      commit: result.commit && result.commit.sha,
      note: "GitHub Pages usually publishes within a minute or two",
    },
    200,
    corsHeaders
  );
}

async function handleDelete(env, request, corsHeaders) {
  if (!env.GITHUB_TOKEN) {
    return json({ error: "GITHUB_TOKEN secret not configured" }, 500, corsHeaders);
  }

  let code, filename, folder;
  try {
    ({ code, filename, folder } = await request.json());
  } catch {
    return json({ error: "invalid JSON body" }, 400, corsHeaders);
  }

  const auth = await authenticate(env, request, code);
  if (!auth.ok) {
    return json({ error: auth.error }, auth.status, corsHeaders);
  }

  if (!isValidFilename(filename)) {
    return json(
      { error: "filename must be a simple .html name (and not index.html)" },
      400,
      corsHeaders
    );
  }
  if (!isValidFolder(folder)) {
    return json({ error: "folder must be a simple name (letters, digits, ._-)" }, 400, corsHeaders);
  }

  const branch = env.GITHUB_BRANCH || "main";
  const { apiPath, relPath } = contentApiPath(env, folder, filename);

  let sha;
  try {
    sha = await getFileSha(env, apiPath, branch);
  } catch (err) {
    return json({ error: err.message }, 502, corsHeaders);
  }
  if (!sha) {
    return json({ error: "file not found" }, 404, corsHeaders);
  }

  const delRes = await githubRequest(env, "DELETE", apiPath, {
    message: `Remove protected document: ${filename}`,
    sha,
    branch,
  });
  if (!delRes.ok) {
    const detail = await delRes.text();
    return json(
      { error: `GitHub delete failed (${delRes.status}): ${detail.slice(0, 200)}` },
      502,
      corsHeaders
    );
  }

  const result = await delRes.json();
  return json(
    {
      ok: true,
      path: relPath,
      commit: result.commit && result.commit.sha,
    },
    200,
    corsHeaders
  );
}

async function verifyMemoSession(env, token) {
  if (!token || typeof token !== "string" || token.length > 100) return false;
  const val = await env.RATE_LIMIT.get(`memo_session:${token}`);
  return val !== null;
}

async function handleMemoOrLink(env, request, url, corsHeaders) {
  if (!env.VOICE || !env.VOICE_EXTERNAL_KEY) {
    return json({ error: "voice memo service not configured" }, 503, corsHeaders);
  }
  // Service binding: the hostname is ignored, requests go to the bound worker.
  const voiceFetch = (u, init) => env.VOICE.fetch(u, init);

  // Session token comes from Authorization header for GET, from body otherwise
  let sessionToken = null;
  let bodyForForward = null;

  if (request.method === "GET") {
    const auth = String(request.headers.get("Authorization") || "");
    sessionToken = auth.startsWith("Bearer ") ? auth.slice(7).trim() : null;
  } else if (["POST", "PATCH", "DELETE"].includes(request.method)) {
    let body = {};
    try { body = await request.json(); } catch { return json({ error: "invalid JSON body" }, 400, corsHeaders); }
    sessionToken = String(body.session || "").trim();
    bodyForForward = body;
  } else {
    return json({ error: "method not allowed" }, 405, corsHeaders);
  }

  const sessionOk = await verifyMemoSession(env, sessionToken);
  if (!sessionOk) {
    return json({ error: "invalid or expired session" }, 401, corsHeaders);
  }

  const base = String(env.VOICE_MEMO_URL || "https://voicememos.internal").replace(/\/$/, "");

  if (url.pathname === "/memos" && request.method === "GET") {
    const params = new URLSearchParams();
    for (const key of ["q", "from", "to", "mode", "folder"]) {
      const v = url.searchParams.get(key);
      if (v) params.set(key, v);
    }
    const today = url.searchParams.get("today");
    const voiceUrl = today
      ? `${base}/api/external/memos/today`
      : `${base}/api/external/memos${params.toString() ? "?" + params.toString() : ""}`;
    const res = await voiceFetch(voiceUrl, {
      headers: { Authorization: `Bearer ${env.VOICE_EXTERNAL_KEY}` },
    });
    const data = await res.json().catch(() => ({}));
    return json(data, res.status, corsHeaders);
  }

  if (url.pathname === "/memos" && request.method === "POST") {
    const { transcript, mode, tags } = bodyForForward;
    const res = await voiceFetch(`${base}/api/external/memos`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.VOICE_EXTERNAL_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ transcript, mode, tags }),
    });
    const data = await res.json().catch(() => ({}));
    return json(data, res.status, corsHeaders);
  }

  if ((url.pathname === "/links" || url.pathname === "/links/themes") && request.method === "GET") {
    const params = new URLSearchParams();
    for (const key of ["folder", "status", "all"]) {
      const v = url.searchParams.get(key);
      if (v) params.set(key, v);
    }
    const res = await voiceFetch(`${base}/api/external${url.pathname}?${params}`, {
      headers: { Authorization: `Bearer ${env.VOICE_EXTERNAL_KEY}` },
    });
    const data = await res.json().catch(() => ({}));
    return json(data, res.status, corsHeaders);
  }

  if (url.pathname === "/links" && (request.method === "POST" || request.method === "PATCH")) {
    const { id, url: linkUrl, label, folder, status } = bodyForForward;
    const isPatch = request.method === "PATCH";
    if (isPatch && !id) return json({ error: "id is required" }, 400, corsHeaders);
    const res = await voiceFetch(
      `${base}/api/external/links${isPatch ? "/" + encodeURIComponent(id) : ""}`,
      {
        method: request.method,
        headers: {
          Authorization: `Bearer ${env.VOICE_EXTERNAL_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(isPatch ? { folder, status } : { url: linkUrl, label, folder: folder ?? "", status }),
      }
    );
    const data = await res.json().catch(() => ({}));
    return json(data, res.status, corsHeaders);
  }

  if (url.pathname === "/links" && request.method === "DELETE") {
    const { id } = bodyForForward;
    if (!id) return json({ error: "id is required" }, 400, corsHeaders);
    const res = await voiceFetch(`${base}/api/external/links/${encodeURIComponent(id)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${env.VOICE_EXTERNAL_KEY}` },
    });
    const data = await res.json().catch(() => ({}));
    return json(data, res.status, corsHeaders);
  }

  return json({ error: "not found" }, 404, corsHeaders);
}

const ATTENTION_BASE = { from: "2025-12-22", to: "2026-12-20" }; // 52 Monday-to-Sunday weeks
const ATTENTION_TOPICS = [
  ["semiconductors", "Semiconductors & AI"],
  ["macro", "Macro & monetary policy"],
  ["banking", "Banking & stability"],
];
const plusDays = (date, n) => new Date(Date.parse(date) + n * 86400000).toISOString().slice(0, 10);

/** Each topic's weekly posts as an index: 100 = its average week in the base period. */
export async function attentionIndex(db, today) {
  // Updated monthly: only weeks that ended before this month began. The base period always shows.
  const monthStart = today.slice(0, 7) + "-01";
  const weeks = [];
  for (let w = ATTENTION_BASE.from; plusDays(w, 6) <= ATTENTION_BASE.to || plusDays(w, 6) < monthStart; w = plusDays(w, 7)) {
    weeks.push(w);
  }
  // Days counted with a different search are left out: a gap is honest, a false jump is not.
  const { results } = await db.prepare(
    `SELECT d.topic, d.date_utc, d.post_count FROM topic_daily d
     JOIN topic_daily b ON b.topic = d.topic AND b.date_utc = ?1 AND b.query_hash = d.query_hash
     WHERE d.date_utc BETWEEN ?2 AND ?3`
  ).bind(ATTENTION_BASE.to, ATTENTION_BASE.from, plusDays(weeks[weeks.length - 1], 6)).all();
  const counts = new Map(results.map((r) => [`${r.topic} ${r.date_utc}`, r.post_count]));
  const topics = ATTENTION_TOPICS.map(([key, name]) => {
    const totals = weeks.map((w) => {
      let sum = 0;
      for (let i = 0; i < 7; i++) {
        const n = counts.get(`${key} ${plusDays(w, i)}`);
        if (n === undefined) return null;
        sum += n;
      }
      return sum;
    });
    const base = totals.filter((t, i) => t !== null && weeks[i] <= ATTENTION_BASE.to);
    const mean = base.reduce((s, t) => s + t, 0) / base.length;
    if (!mean) throw new Error(`no base data for ${key}`);
    return { name, index: totals.map((t) => (t === null ? null : Math.round((100 * t) / mean))) };
  });
  return { base: ATTENTION_BASE, weeks, topics };
}

async function handleAttention(env, request, corsHeaders) {
  if (request.method !== "GET") return json({ error: "method not allowed" }, 405, corsHeaders);
  const auth = String(request.headers.get("Authorization") || "");
  if (!(await verifyMemoSession(env, auth.startsWith("Bearer ") ? auth.slice(7).trim() : null))) {
    return json({ error: "invalid or expired session" }, 401, corsHeaders);
  }
  if (!env.XMONITOR) return json({ error: "attention data not configured" }, 503, corsHeaders);
  try {
    return json(await attentionIndex(env.XMONITOR, new Date().toISOString().slice(0, 10)), 200, corsHeaders);
  } catch (e) {
    console.error("attention", e.message);
    return json({ error: "attention data unavailable" }, 502, corsHeaders);
  }
}

export default {
  async fetch(request, env) {
    const corsHeaders = {
      "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN || "https://nitishrsinha.github.io",
      "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/fci-g") {
      const res = await fetch(FCI_G_CSV_URL, {
        cf: { cacheTtl: 86400, cacheEverything: true },
      });
      if (!res.ok) {
        return json({ error: `Fed source returned ${res.status}` }, 502, corsHeaders);
      }
      return new Response(res.body, {
        status: 200,
        headers: {
          "Content-Type": "text/csv",
          "Cache-Control": "public, max-age=21600",
          ...corsHeaders,
        },
      });
    }

    // Memo and link routes use session token auth (no TOTP per-request)
    if (url.pathname === "/memos" || url.pathname === "/links" || url.pathname === "/links/themes") {
      return handleMemoOrLink(env, request, url, corsHeaders);
    }

    if (url.pathname === "/attention") {
      return handleAttention(env, request, corsHeaders);
    }

    if (request.method === "GET") {
      // status endpoint for setup debugging; reveals configuration state only
      return json(
        {
          service: "research-gate",
          configured: {
            totp_secret: Boolean(env.TOTP_SECRET),
            staticrypt_key: Boolean(env.STATICRYPT_KEY),
            rate_limit_kv: Boolean(env.RATE_LIMIT),
            github_token: Boolean(env.GITHUB_TOKEN),
            voice_memo_url: Boolean(env.VOICE_MEMO_URL),
            voice_external_key: Boolean(env.VOICE_EXTERNAL_KEY),
          },
        },
        200,
        corsHeaders
      );
    }

    if (request.method !== "POST") {
      return json({ error: "method not allowed" }, 405, corsHeaders);
    }

    if (!env.TOTP_SECRET || !env.STATICRYPT_KEY) {
      return json({ error: "worker secrets not configured" }, 500, corsHeaders);
    }
    // fail closed: without the KV binding there is no brute-force protection
    if (!env.RATE_LIMIT) {
      return json({ error: "RATE_LIMIT KV namespace not bound" }, 500, corsHeaders);
    }

    if (url.pathname === "/upload") {
      return handleUpload(env, request, corsHeaders);
    }
    if (url.pathname === "/delete") {
      return handleDelete(env, request, corsHeaders);
    }

    let code;
    try {
      ({ code } = await request.json());
    } catch {
      return json({ error: "invalid JSON body" }, 400, corsHeaders);
    }

    const auth = await authenticate(env, request, code);
    if (!auth.ok) {
      return json({ error: auth.error }, auth.status, corsHeaders);
    }

    const memoSession = crypto.randomUUID();
    await env.RATE_LIMIT.put(`memo_session:${memoSession}`, "1", {
      expirationTtl: MEMO_SESSION_TTL_SECONDS,
    });

    return json({ key: env.STATICRYPT_KEY, memo_session: memoSession }, 200, corsHeaders);
  },
};
