// nrs-researchnotes: a private podcast feed. Separate from nrs-notes.
// Episodes are the MP3s in one Google Drive folder (DRIVE_FOLDER_ID), read with a service account
// that has read-only access to that folder. The worker never writes to Drive.
// KV keys:
//   listener:<token>     {"name","created"}  (./listeners.sh)
//   episodes             JSON list built from the folder by sync(): newest first
//   gtoken               Google access token (expires on its own)
//   artwork              JPEG
// Routes: / (login: password + 6-digit code, then the player page), /audio/<id>.mp3 (session),
//   /refresh (session: re-read the folder now), /logout, /feed/<token>.xml, /feed/<token>/<id>.mp3,
//   /artwork.jpg. Everything else is 404. Cron re-reads the folder every 15 minutes.
// Secrets: PAGE_PASSWORD, TOTP_SECRET (base32), SESSION_KEY, GOOGLE_SA_KEY (service account JSON).
// Also fails:<ip>, used:<step> in KV.

const FEED_TITLE = "Research Notes";
const FEED_DESCRIPTION = "Private audio notes on research in progress.";
const TOKEN = /^[A-Za-z0-9_-]{20,64}$/;
const EP = /^[a-z0-9][a-z0-9-]{0,79}$/;

const MAX_FAILS_PER_IP = 10; // per FAIL_TTL_SECONDS
const FAIL_TTL_SECONDS = 900;
const SESSION_SECONDS = 12 * 60 * 60;
const COOKIE = "s";
const PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Robots-Tag": "noindex, nofollow",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
};

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function text(body, status) {
  return new Response(body, { status, headers: { ...PAGE_HEADERS, "Content-Type": "text/plain; charset=utf-8" } });
}

// ---- TOTP (RFC 6238: SHA-1, 6 digits, 30 s) ----------------------------------

function base32Decode(str) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0, value = 0;
  const out = [];
  for (const ch of str.replace(/=+$/, "").toUpperCase()) {
    const idx = alphabet.indexOf(ch);
    if (idx < 0) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

async function totpAt(secret, counter) {
  const key = await crypto.subtle.importKey("raw", base32Decode(secret), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const msg = new ArrayBuffer(8);
  new DataView(msg).setBigUint64(0, BigInt(counter));
  const h = new Uint8Array(await crypto.subtle.sign("HMAC", key, msg));
  const o = h[19] & 15;
  const n = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1e6).padStart(6, "0");
}

// Accepts the current code or one step either side; each step's code works once.
async function checkTotp(env, code) {
  if (!/^\d{6}$/.test(code) || !env.TOTP_SECRET) return false;
  const now = Math.floor(Date.now() / 30000);
  for (const c of [now, now - 1, now + 1]) {
    if (timingSafeEqual(await totpAt(env.TOTP_SECRET, c), code)) {
      if (await env.RN.get(`used:${c}`)) return false;
      await env.RN.put(`used:${c}`, "1", { expirationTtl: 180 });
      return true;
    }
  }
  return false;
}

// ---- Session cookie: "<expiry>.<HMAC(SESSION_KEY, expiry)>" ------------------

async function sign(env, data) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.SESSION_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)));
  return btoa(String.fromCharCode(...sig)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function makeSession(env) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  return `${exp}.${await sign(env, `v1.${exp}`)}`;
}

async function hasSession(env, request) {
  if (!env.SESSION_KEY) return false;
  const m = String(request.headers.get("Cookie") || "").match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  if (!m) return false;
  const [exp, sig] = m[1].split(".");
  if (!/^\d+$/.test(exp || "") || +exp < Date.now() / 1000) return false;
  return timingSafeEqual(sig || "", await sign(env, `v1.${exp}`));
}

function cookieHeader(value, maxAge) {
  return `${COOKIE}=${value}; Max-Age=${maxAge}; Path=/; HttpOnly; Secure; SameSite=Lax`;
}

// ---- Login ----------------------------------------------------------------------

function loginPage(message = "") {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow">
<title>Research Notes</title><style>
:root{--bg:#fbfaf7;--fg:#1f2328;--muted:#5d6670;--line:#d8d3c9;--btn:#1f2328;--btnfg:#fff;--err:#b42318}
@media (prefers-color-scheme:dark){:root{--bg:#16181b;--fg:#e6e3dd;--muted:#a0a7ae;--line:#3a3f46;--btn:#e6e3dd;--btnfg:#16181b;--err:#f97066}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,sans-serif;padding:16px}
form{width:100%;max-width:300px;display:grid;gap:12px}label{display:grid;gap:4px;font-size:.9rem;color:var(--muted)}
input{font:inherit;padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:transparent;color:var(--fg)}
button{font:inherit;padding:10px;border:0;border-radius:8px;background:var(--btn);color:var(--btnfg);cursor:pointer}
.err{color:var(--err);font-size:.9rem;margin:0}
</style></head><body><form method="post">
<label>Password<input type="password" name="password" autocomplete="current-password" required autofocus></label>
<label>Code<input name="code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="one-time-code" required></label>
${message ? `<p class="err">${message}</p>` : ""}<button type="submit">Open</button></form></body></html>`;
}

function html(body, status, extra = {}) {
  return new Response(body, { status, headers: { ...PAGE_HEADERS, ...extra } });
}

async function handleLogin(env, request, id) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const failKey = `fails:${ip}`;
  const fails = parseInt((await env.RN.get(failKey)) || "0", 10);
  if (fails >= MAX_FAILS_PER_IP) return html(loginPage("Too many attempts. Try again in 15 minutes."), 429);

  const form = await request.formData().catch(() => null);
  const password = String((form && form.get("password")) || "");
  const code = String((form && form.get("code")) || "").trim();
  const passwordOk = Boolean(env.PAGE_PASSWORD) && password.length > 0 && timingSafeEqual(password, env.PAGE_PASSWORD);
  const codeOk = passwordOk && (await checkTotp(env, code)); // only spend a code once the password is right
  if (!passwordOk || !codeOk) {
    await env.RN.put(failKey, String(fails + 1), { expirationTtl: FAIL_TTL_SECONDS });
    return html(loginPage("Wrong password or code."), 401);
  }
  return new Response(null, {
    status: 303,
    headers: { Location: "/", "Set-Cookie": cookieHeader(await makeSession(env), SESSION_SECONDS), "Cache-Control": "no-store" },
  });
}


const notFound = () => new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain" } });
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[c]));
const cdata = (s) => `<![CDATA[${String(s).replace(/]]>/g, "]]]]><![CDATA[>")}]]>`;

async function listener(env, token) {
  if (!TOKEN.test(token)) return null;
  return env.RN.get(`listener:${token}`, { type: "json" });
}

// ---- Google Drive ----------------------------------------------------------------

const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const utf8 = (s) => new TextEncoder().encode(s);

// Service-account access token (JWT bearer grant), cached in KV until shortly before it expires.
async function googleToken(env, fresh) {
  if (!fresh) {
    const cached = await env.RN.get("gtoken");
    if (cached) return cached;
  }
  if (!env.GOOGLE_SA_KEY) throw new Error("GOOGLE_SA_KEY is not set");
  const sa = JSON.parse(env.GOOGLE_SA_KEY);
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(utf8(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const claim = b64url(utf8(JSON.stringify({
    iss: sa.client_email, scope: "https://www.googleapis.com/auth/drive.readonly",
    aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600,
  })));
  const der = Uint8Array.from(atob(sa.private_key.replace(/-----[^-]+-----/g, "").replace(/\s/g, "")), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, utf8(`${head}.${claim}`)));
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${head}.${claim}.${b64url(sig)}` }),
  });
  if (!r.ok) throw new Error(`Google token ${r.status}: ${await r.text()}`);
  const { access_token, expires_in } = await r.json();
  await env.RN.put("gtoken", access_token, { expirationTtl: Math.max(60, (expires_in || 3600) - 300) });
  return access_token;
}

async function drive(env, url, headers = {}) {
  let r = await fetch(url, { headers: { ...headers, Authorization: `Bearer ${await googleToken(env, false)}` } });
  if (r.status === 401) r = await fetch(url, { headers: { ...headers, Authorization: `Bearer ${await googleToken(env, true)}` } });
  return r;
}

const fileUrl = (fileId) => `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`;

async function bytesAt(env, fileId, start, end) {
  const r = await drive(env, fileUrl(fileId), { Range: `bytes=${start}-${end}` });
  if (!r.ok) throw new Error(`Drive read ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
}

// ---- MP3 title tag and duration -----------------------------------------------------

const syncsafe = (b, p) => ((b[p] & 127) << 21) | ((b[p + 1] & 127) << 14) | ((b[p + 2] & 127) << 7) | (b[p + 3] & 127);
const be32 = (b, p) => ((b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]) >>> 0;

function id3Text(b) {
  const enc = ["windows-1252", "utf-16", "utf-16be", "utf-8"][b[0]] || "utf-8";
  return new TextDecoder(enc).decode(b.subarray(1)).replace(/\0+$/, "").split("\0")[0].trim();
}

// ID3v2.3/2.4 TIT2 frame, and where the audio starts.
function readId3(b) {
  if (!(b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33)) return { title: "", audioStart: 0 };
  const ver = b[3], flags = b[5], size = syncsafe(b, 6);
  const end = Math.min(10 + size, b.length);
  let p = 10, title = "";
  if (flags & 0x40) p += ver === 4 ? syncsafe(b, p) : be32(b, p) + 4;
  while (ver >= 3 && p + 10 <= end) {
    const id = String.fromCharCode(b[p], b[p + 1], b[p + 2], b[p + 3]);
    if (!/^[A-Z0-9]{4}$/.test(id)) break;
    const fs = ver === 4 ? syncsafe(b, p + 4) : be32(b, p + 4);
    if (id === "TIT2" && p + 10 + fs <= b.length) title = id3Text(b.subarray(p + 10, p + 10 + fs));
    p += 10 + fs;
  }
  return { title, audioStart: 10 + size + (flags & 0x10 ? 10 : 0) };
}

const L3_KBPS = { 1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320], 2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160] };

// Seconds from the first Layer III frame: Xing/Info or VBRI frame count, else constant bitrate.
function mp3Seconds(b, audioBytes) {
  for (let p = 0; p + 4 <= b.length; p++) {
    if (b[p] !== 0xff || (b[p + 1] & 0xe0) !== 0xe0) continue;
    const v = (b[p + 1] >> 3) & 3, layer = (b[p + 1] >> 1) & 3, bi = b[p + 2] >> 4, si = (b[p + 2] >> 2) & 3;
    if (v === 1 || layer !== 1 || bi === 0 || bi === 15 || si === 3) continue;
    const mpeg1 = v === 3, mono = (b[p + 3] >> 6) === 3;
    const rate = [44100, 48000, 32000][si] / (mpeg1 ? 1 : v === 2 ? 2 : 4);
    const spf = mpeg1 ? 1152 : 576;
    const x = p + (mpeg1 ? (mono ? 21 : 36) : (mono ? 13 : 21));
    const tag = String.fromCharCode(...b.subarray(x, x + 4));
    if ((tag === "Xing" || tag === "Info") && b.length >= x + 12 && (be32(b, x + 4) & 1)) return Math.round((be32(b, x + 8) * spf) / rate);
    if (String.fromCharCode(...b.subarray(p + 36, p + 40)) === "VBRI" && b.length >= p + 54) return Math.round((be32(b, p + 50) * spf) / rate);
    return Math.round((audioBytes * 8) / (L3_KBPS[mpeg1 ? 1 : 2][bi] * 1000));
  }
  return 0;
}

async function mp3Info(env, fileId, size) {
  let b = await bytesAt(env, fileId, 0, Math.min(size, 65536) - 1);
  const { title, audioStart } = readId3(b);
  if (audioStart > 0) b = audioStart + 4096 <= b.length ? b.subarray(audioStart) : await bytesAt(env, fileId, audioStart, Math.min(size, audioStart + 8192) - 1);
  return { title, seconds: mp3Seconds(b, size - audioStart) };
}

// ---- Episode list from the Drive folder ---------------------------------------------

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);

// A description whose first line is YYYY-MM-DD sets the episode date; the rest is the description.
function splitDescription(d) {
  const m = String(d || "").match(/^\s*(\d{4}-\d{2}-\d{2})[ \t]*(?:\r?\n|$)([\s\S]*)$/);
  return m ? { date: `${m[1]}T12:00:00.000Z`, text: m[2].trim() } : { date: "", text: String(d || "").trim() };
}

async function sync(env) {
  if (!env.DRIVE_FOLDER_ID) throw new Error("DRIVE_FOLDER_ID is not set");
  const files = [];
  let pageToken = "";
  do {
    const u = new URL("https://www.googleapis.com/drive/v3/files");
    u.search = new URLSearchParams({
      q: `'${env.DRIVE_FOLDER_ID}' in parents and trashed = false`,
      fields: "nextPageToken,files(id,name,description,size,createdTime,modifiedTime,mimeType)",
      pageSize: "200", ...(pageToken ? { pageToken } : {}),
    });
    const r = await drive(env, u.toString());
    if (!r.ok) throw new Error(`Drive list ${r.status}: ${await r.text()}`);
    const j = await r.json();
    files.push(...(j.files || []));
    pageToken = j.nextPageToken || "";
  } while (pageToken);

  const old = (await env.RN.get("episodes", { type: "json" })) || [];
  const prevByFile = new Map(old.map((e) => [e.fileId, e]));
  const used = new Set();
  const eps = [];
  const mp3s = files.filter((f) => /\.mp3$/i.test(f.name) || f.mimeType === "audio/mpeg")
    .sort((a, b) => a.createdTime.localeCompare(b.createdTime));
  for (const f of mp3s) {
    const size = +f.size || 0;
    if (!size) continue;
    const prev = prevByFile.get(f.id);
    let info = prev && prev.modified === f.modifiedTime && prev.probed ? { title: prev.tagTitle, seconds: prev.seconds } : null;
    const probed = Boolean(info) || (info = await mp3Info(env, f.id, size).catch(() => null)) !== null;
    info = info || { title: "", seconds: 0 };
    // A name starting with YYYY-MM-DD dates the episode; the date is not part of its id or title.
    let base = f.name.replace(/\.mp3$/i, "").trim();
    const named = base.match(/^(\d{4}-\d{2}-\d{2})[\s_-]+(.+)$/);
    if (named) base = named[2];
    let id = slug(base) || "episode";
    if (used.has(id)) id = `${id.slice(0, 70)}-${slug(f.id).slice(-8)}`;
    used.add(id);
    const { date, text } = splitDescription(f.description);
    const title = info.title || base.replace(/_/g, " ");
    eps.push({
      id, fileId: f.id, title, tagTitle: info.title, description: text || title, bytes: size,
      seconds: info.seconds, created: date || (named ? `${named[1]}T12:00:00.000Z` : f.createdTime), modified: f.modifiedTime, probed,
    });
  }
  eps.sort((a, b) => b.created.localeCompare(a.created));
  const json = JSON.stringify(eps);
  if (json !== JSON.stringify(old)) await env.RN.put("episodes", json);
  return eps;
}

async function episodes(env) {
  const eps = await env.RN.get("episodes", { type: "json" });
  if (eps) return eps;
  return sync(env).catch(() => []);
}

// ---- Feed, audio, player page ----------------------------------------------------------

async function feed(env, origin, token) {
  const items = (await episodes(env)).map((m) => `<item>
<title>${esc(m.title)}</title>
<guid isPermaLink="false">researchnotes-${esc(m.id)}</guid>
<pubDate>${new Date(m.created).toUTCString()}</pubDate>
<enclosure url="${origin}/feed/${token}/${m.id}.mp3" length="${m.bytes}" type="audio/mpeg"/>
${m.seconds ? `<itunes:duration>${m.seconds}</itunes:duration>\n` : ""}<itunes:summary>${cdata(m.description)}</itunes:summary>
<description>${cdata(m.description)}</description>
</item>`);
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
<channel>
<title>${FEED_TITLE}</title>
<link>${origin}/</link>
<description>${FEED_DESCRIPTION}</description>
<language>en-us</language>
<itunes:author>${FEED_TITLE}</itunes:author>
<itunes:image href="${origin}/artwork.jpg"/>
<image><url>${origin}/artwork.jpg</url><title>${FEED_TITLE}</title><link>${origin}/</link></image>
<itunes:explicit>false</itunes:explicit>
<itunes:type>episodic</itunes:type>
<itunes:block>Yes</itunes:block>
<itunes:category text="Science"/>
${items.join("\n")}
</channel>
</rss>`;
}

// Streams the file from Drive, passing the player's Range request through.
async function audio(env, request, id) {
  if (!EP.test(id)) return notFound();
  const ep = (await episodes(env)).find((e) => e.id === id);
  if (!ep) return notFound();
  const headers = { "Content-Type": "audio/mpeg", "Accept-Ranges": "bytes", "Cache-Control": "private, no-store" };
  if (request.method === "HEAD") return new Response(null, { headers: { ...headers, "Content-Length": String(ep.bytes) } });
  const range = String(request.headers.get("Range") || "");
  const r = await drive(env, fileUrl(ep.fileId), /^bytes=\d*-\d*$/.test(range) && range !== "bytes=-" ? { Range: range } : {}).catch(() => null);
  if (r && r.status === 416) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${ep.bytes}` } });
  if (!r || !r.ok) return text("Audio unavailable", 502);
  for (const h of ["Content-Length", "Content-Range"]) {
    const v = r.headers.get(h);
    if (v) headers[h] = v;
  }
  return new Response(r.body, { status: r.status, headers });
}

async function playerPage(env) {
  const eps = (await episodes(env)).map((m) => {
    const when = new Date(m.created).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "America/New_York" });
    const mins = m.seconds ? ` · ${Math.round(m.seconds / 60)} min` : "";
    const desc = m.description && m.description !== m.title ? `<p>${esc(m.description)}</p>` : "";
    return `<section><h2>${esc(m.title)}</h2><p class="meta">${when}${mins}</p>${desc}
<audio controls preload="none" src="/audio/${m.id}.mp3?v=${encodeURIComponent(m.modified)}"></audio></section>`;
  });
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow">
<title>Research Notes</title><link rel="icon" href="/artwork.jpg"><style>
:root{--bg:#fbfaf7;--fg:#1f2328;--muted:#5d6670;--line:#d8d3c9;--accent:#14302a}
@media (prefers-color-scheme:dark){:root{--bg:#16181b;--fg:#e6e3dd;--muted:#a0a7ae;--line:#3a3f46;--accent:#e8b04a}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.55 system-ui,sans-serif}
main{max-width:680px;margin:0 auto;padding:32px 16px 64px}
header{display:flex;align-items:center;gap:16px;margin-bottom:24px}header img{width:72px;height:72px;border-radius:8px}
h1{margin:0;font:700 1.7rem Georgia,serif;color:var(--accent)}header nav{margin-left:auto;display:flex;gap:14px}
header a{color:var(--muted);font-size:.9rem}
section{border-top:1px solid var(--line);padding:20px 0}h2{margin:0 0 4px;font-size:1.1rem}
.meta{margin:0 0 12px;color:var(--muted);font-size:.9rem}audio{width:100%}
</style></head><body><main><header><img src="/artwork.jpg" alt=""><h1>Research Notes</h1><nav><a href="/refresh">Refresh</a><a href="/logout">Log out</a></nav></header>
${eps.join("\n") || "<p>No episodes yet.</p>"}
</main></body></html>`;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/" && request.method === "POST") return handleLogin(env, request, "");
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
    if (url.pathname === "/") {
      if (!(await hasSession(env, request))) return html(loginPage(), 200);
      return html(await playerPage(env), 200);
    }
    if (url.pathname === "/refresh") {
      if (!(await hasSession(env, request))) return new Response(null, { status: 303, headers: { Location: "/" } });
      const err = await sync(env).then(() => "", (e) => String(e.message || e));
      if (err) return text(`Could not read the Drive folder: ${err}`, 502);
      return new Response(null, { status: 303, headers: { Location: "/", "Cache-Control": "no-store" } });
    }
    if (url.pathname === "/logout") {
      return new Response(null, { status: 303, headers: { Location: "/", "Set-Cookie": cookieHeader("", 0), "Cache-Control": "no-store" } });
    }
    const a = url.pathname.match(/^\/audio\/([^/]+)\.mp3$/);
    if (a) {
      if (!(await hasSession(env, request))) return text("Login required", 401);
      return audio(env, request, a[1]);
    }
    if (url.pathname === "/artwork.jpg") {
      const img = await env.RN.get("artwork", { type: "arrayBuffer" });
      return img ? new Response(img, { headers: { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=86400" } }) : notFound();
    }
    let m = url.pathname.match(/^\/feed\/([^/]+)\.xml$/);
    if (m) {
      if (!(await listener(env, m[1]))) return notFound();
      return new Response(await feed(env, url.origin, m[1]), { headers: { "Content-Type": "application/rss+xml; charset=utf-8", "Cache-Control": "private, no-store" } });
    }
    m = url.pathname.match(/^\/feed\/([^/]+)\/([^/]+)\.mp3$/);
    if (m) {
      if (!(await listener(env, m[1]))) return notFound();
      return audio(env, request, m[2]);
    }
    return notFound();
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(sync(env));
  },
};
