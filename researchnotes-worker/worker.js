// nrs-researchnotes: a private podcast feed. Separate from nrs-notes.
// KV keys:
//   listener:<token>     {"name","created"}  (./listeners.sh)
//   ep:<id>:audio        MP3 bytes           (./upload.sh)
//   ep:<id>:meta         {"title","description","created","bytes","seconds"}
//   index                JSON array of episode ids, newest first
//   artwork              JPEG
// Routes: / (login: password + 6-digit code, then the player page), /audio/<id>.mp3 (session),
//   /logout, /feed/<token>.xml, /feed/<token>/<id>.mp3, /artwork.jpg. Everything else is 404.
// Secrets: PAGE_PASSWORD, TOTP_SECRET (base32), SESSION_KEY. Also fails:<ip>, used:<step> in KV.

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

async function feed(env, origin, token) {
  const index = (await env.RN.get("index", { type: "json" })) || [];
  const items = [];
  for (const id of index) {
    const m = await env.RN.get(`ep:${id}:meta`, { type: "json" });
    if (!m) continue;
    const desc = m.description || m.title;
    items.push(`<item>
<title>${esc(m.title)}</title>
<guid isPermaLink="false">researchnotes-${esc(id)}</guid>
<pubDate>${new Date(m.created).toUTCString()}</pubDate>
<enclosure url="${origin}/feed/${token}/${id}.mp3" length="${m.bytes}" type="audio/mpeg"/>
<itunes:duration>${m.seconds}</itunes:duration>
<itunes:summary>${cdata(desc)}</itunes:summary>
<description>${cdata(desc)}</description>
</item>`);
  }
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

async function audio(env, request, id) {
  if (!EP.test(id)) return notFound();
  const buf = await env.RN.get(`ep:${id}:audio`, { type: "arrayBuffer" });
  if (!buf) return notFound();
  const size = buf.byteLength;
  const headers = { "Content-Type": "audio/mpeg", "Accept-Ranges": "bytes", "Cache-Control": "private, no-store" };
  const r = String(request.headers.get("Range") || "").match(/^bytes=(\d*)-(\d*)$/);
  if (r && (r[1] || r[2])) {
    let start = r[1] ? +r[1] : size - +r[2];
    const end = r[1] && r[2] ? Math.min(+r[2], size - 1) : size - 1;
    if (start < 0) start = 0;
    if (start > end || start >= size) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
    return new Response(request.method === "HEAD" ? null : buf.slice(start, end + 1), { status: 206, headers: { ...headers, "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": String(end - start + 1) } });
  }
  return new Response(request.method === "HEAD" ? null : buf, { headers: { ...headers, "Content-Length": String(size) } });
}


async function playerPage(env) {
  const index = (await env.RN.get("index", { type: "json" })) || [];
  const eps = [];
  for (const id of index) {
    const m = await env.RN.get(`ep:${id}:meta`, { type: "json" });
    if (!m) continue;
    const when = new Date(m.created).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "America/New_York" });
    const mins = Math.round(m.seconds / 60);
    const desc = m.description && m.description !== m.title ? `<p>${esc(m.description)}</p>` : "";
    eps.push(`<section><h2>${esc(m.title)}</h2><p class="meta">${when} · ${mins} min</p>${desc}
<audio controls preload="${eps.length ? "none" : "metadata"}" src="/audio/${id}.mp3?v=${encodeURIComponent(m.created)}"></audio></section>`);
  }
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow">
<title>Research Notes</title><link rel="icon" href="/artwork.jpg"><style>
:root{--bg:#fbfaf7;--fg:#1f2328;--muted:#5d6670;--line:#d8d3c9;--accent:#14302a}
@media (prefers-color-scheme:dark){:root{--bg:#16181b;--fg:#e6e3dd;--muted:#a0a7ae;--line:#3a3f46;--accent:#e8b04a}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.55 system-ui,sans-serif}
main{max-width:680px;margin:0 auto;padding:32px 16px 64px}
header{display:flex;align-items:center;gap:16px;margin-bottom:24px}header img{width:72px;height:72px;border-radius:8px}
h1{margin:0;font:700 1.7rem Georgia,serif;color:var(--accent)}header a{margin-left:auto;color:var(--muted);font-size:.9rem}
section{border-top:1px solid var(--line);padding:20px 0}h2{margin:0 0 4px;font-size:1.1rem}
.meta{margin:0 0 12px;color:var(--muted);font-size:.9rem}audio{width:100%}
</style></head><body><main><header><img src="/artwork.jpg" alt=""><h1>Research Notes</h1><a href="/logout">Log out</a></header>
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
};
