/**
 * nrs-notes: private pages behind a password, with live feed sections.
 *
 * GET  /<id>  with a valid session cookie -> the HTML page stored at page:<id>
 *             (uploaded from notes/<id>.html by ./upload.sh <id>); otherwise a login form.
 * POST /<id>  password + 6-digit authenticator code -> 12-hour session cookie.
 * GET  /logout clears the cookie.
 * GET  /podcast.mp3 or /podcast/<YYYY-MM-DD>.mp3 (session) episode audio;
 * GET  /feed/<listener token>.xml and /feed/<token>/<date>.mp3: private podcast feed; GET /api/feeds, GET /api/memory and POST /api/podcast
 *      (Authorization: Bearer PODCAST_TOKEN) for the scheduled podcast run.
 * <!--LIVE:feeds--> in a page is replaced by the newest items from FEED_GROUPS,
 * cached in KV as feeds:latest.
 *
 * Cron: refreshes feeds:latest every three hours (wrangler.toml).
 *
 * Secrets: PAGE_PASSWORD, TOTP_SECRET (base32), SESSION_KEY (random hex), PODCAST_TOKEN
 * Optional secret: GOOGLE_TTS_KEY (Google Cloud Text-to-Speech; otherwise Workers AI)
 * Bindings: AI (Workers AI, fallback text-to-speech)
 * Binding: NOTES - KV namespace: page:<id>, feeds:latest, fails:<ip>, used:<totp step>
 */

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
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
      if (await env.NOTES.get(`used:${c}`)) return false;
      await env.NOTES.put(`used:${c}`, "1", { expirationTtl: 180 });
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
<title>Notes</title><style>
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
  const fails = parseInt((await env.NOTES.get(failKey)) || "0", 10);
  if (fails >= MAX_FAILS_PER_IP) return html(loginPage("Too many attempts. Try again in 15 minutes."), 429);

  const form = await request.formData().catch(() => null);
  const password = String((form && form.get("password")) || "");
  const code = String((form && form.get("code")) || "").trim();
  const passwordOk = Boolean(env.PAGE_PASSWORD) && password.length > 0 && timingSafeEqual(password, env.PAGE_PASSWORD);
  const codeOk = passwordOk && (await checkTotp(env, code)); // only spend a code once the password is right
  if (!passwordOk || !codeOk) {
    await env.NOTES.put(failKey, String(fails + 1), { expirationTtl: FAIL_TTL_SECONDS });
    return html(loginPage("Wrong password or code."), 401);
  }
  return new Response(null, {
    status: 303,
    headers: { Location: `/${id}`, "Set-Cookie": cookieHeader(await makeSession(env), SESSION_SECONDS), "Cache-Control": "no-store" },
  });
}

// ---- Live "Staying current" feeds for private pages -------------------------
// The cron trigger refreshes these into KV (feeds:latest); GET /<id> replaces
// <!--LIVE:feeds--> in the stored page with the newest items per source.

const FR = "https://www.federalregister.gov/api/v1/documents.rss?conditions%5Bagencies%5D%5B%5D=";
const FEED_GROUPS = [
  { name: "CRS", use: "Neutral primers on IEEPA, ECRA, CFIUS, Fed structure and digital assets",
    home: "https://www.everycrsreport.com/",
    feeds: [{ label: "CRS reports", url: "https://www.everycrsreport.com/rss.xml", filter: true }] },
  { name: "GAO and CBO", use: "Agency oversight findings; cost estimates for bills",
    home: "https://www.gao.gov/",
    feeds: [{ label: "GAO", url: "https://www.gao.gov/rss/reports.xml", filter: true },
            { label: "CBO", url: "https://www.cbo.gov/publications/all/rss.xml", filter: true }] },
  { name: "Treasury/OFAC and Commerce/BIS", use: "Sanctions designations, Entity List changes, export-control rules",
    home: "https://ofac.treasury.gov/recent-actions",
    feeds: [{ label: "OFAC (Federal Register)", url: FR + "foreign-assets-control-office" },
            { label: "BIS (Federal Register)", url: FR + "industry-and-security-bureau" }] },
  { name: "Federal Reserve", use: "FOMC statements and minutes, Board speeches and testimony, banking-regulation releases",
    home: "https://www.federalreserve.gov/",
    feeds: [{ label: "Monetary policy", url: "https://www.federalreserve.gov/feeds/press_monetary.xml" },
            { label: "Speeches and testimony", url: "https://www.federalreserve.gov/feeds/speeches_and_testimony.xml" },
            { label: "Banking regulation", url: "https://www.federalreserve.gov/feeds/press_bcreg.xml" }] },
  { name: "FDIC, OCC", use: "Proposed rules, receiverships, enforcement and supervisory releases",
    home: "https://www.fdic.gov/news/press-releases",
    feeds: [{ label: "FDIC (Federal Register)", url: FR + "federal-deposit-insurance-corporation" },
            { label: "OCC", url: "https://www.occ.gov/rss/occ_news.xml" }] },
  { name: "Senate Banking hearings", use: "Witness testimony and memos from both sides",
    home: "https://www.banking.senate.gov/hearings",
    feeds: [{ label: "Hearings", url: "https://www.banking.senate.gov/rss/feeds/?type=hearings" }] },
  { name: "The Wall Street Journal (headlines)", use: "Headlines only (paywalled); the briefing covers these from public and primary sources",
    home: "https://www.wsj.com/economy",
    feeds: [{ label: "WSJ Economy", url: "https://feeds.content.dowjones.io/public/rss/socialeconomyfeed" },
            { label: "WSJ Markets", url: "https://feeds.content.dowjones.io/public/rss/RSSMarketsMain", filter: true },
            { label: "WSJ World", url: "https://feeds.content.dowjones.io/public/rss/RSSWorldNews", filter: true },
            { label: "WSJ Business", url: "https://feeds.content.dowjones.io/public/rss/WSJcomUSBusiness", filter: true },
            { label: "WSJ Tech", url: "https://feeds.content.dowjones.io/public/rss/RSSWSJD", filter: true }] },
  { name: "ABA Banking Journal; Politico Morning Money", use: "Daily regulatory and Hill news",
    home: "https://bankingjournal.aba.com/",
    feeds: [{ label: "ABA Banking Journal", url: "https://bankingjournal.aba.com/feed/" },
            { label: "Morning Money", url: "https://rss.politico.com/morningmoney.xml" }] },
];
const LINK_ONLY = [
  { name: "FSOC annual report; OFR", use: "System-wide risk assessment",
    links: [["FSOC", "https://home.treasury.gov/policy-issues/financial-markets-financial-institutions-and-fiscal-service/fsoc/studies-and-reports/annual-reports"],
            ["OFR", "https://www.financialresearch.gov/"]] },
  { name: "PIIE", use: "Chad Bown's tariff and export-control timelines; Trade Talks podcast",
    links: [["PIIE", "https://www.piie.com/research/latest"], ["Trade Talks", "https://www.piie.com/experts/senior-research-staff/chad-p-bown"]] },
  { name: "CSIS; CNAS", use: "Export-control and sanctions analysis",
    links: [["CSIS Economic Security", "https://www.csis.org/programs/economic-security-and-technology-department"],
            ["CNAS Energy, Economics & Security", "https://www.cnas.org/research/energy-economics-and-security"]] },
  { name: "CFR, Follow the Money (Setser)", use: "Dollar, reserves, capital flows",
    links: [["Follow the Money", "https://www.cfr.org/blog/follow-the-money"]] },
];
const ITEMS_PER_FEED = 3;
// Broad feeds (CRS, GAO, CBO) keep only items on the committee's beat. Matches
// accumulate across refreshes, so a quiet day still shows the last relevant items.
const TOPIC_PATTERN = /\b(banks?|banking|financ(e|ial)|federal reserve|monetary|inflation|interest rates?|treasury|debt limit|national debt|dollar|currenc(y|ies)|sanctions?|ofac|export controls?|entity list|cfius|ieepa|tariffs?|trade (policy|agreements?|deficits?|war)|semiconductors?|chips?|crypto\w*|digital assets?|stablecoins?|payments? (system|stablecoin)s?|deposit insurance|deposits|mortgages?|housing finance|credit|securities|capital markets?|fdic|occ|cfpb|fsoc|artificial intelligence|ai)\b/i;

// Federal Register API links (raw JSON) -> the readable document page, for page and podcast notes.
function readableLink(u) {
  const m = String(u).match(/^https?:\/\/(?:www\.)?federalregister\.gov\/api\/v1\/documents\/([0-9A-Za-z-]+)(?:\.json)?(?:[?#].*)?$/);
  return m ? `https://www.federalregister.gov/d/${m[1]}` : u;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function decodeXml(s) {
  return String(s)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
    // Second pass for double-escaped entities such as &amp;#x2019;
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/\s+/g, " ").trim();
}

function tag(block, name) {
  const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i"));
  return m ? decodeXml(m[1]) : "";
}

function parseFeed(xml, filter) {
  const blocks = xml.match(/<(item|entry)[\s>][\s\S]*?<\/\1>/gi) || [];
  return blocks.map((b) => {
    let link = tag(b, "link");
    if (!link) {
      const m = b.match(/<link[^>]*href="([^"]+)"/i);
      link = m ? m[1].replace(/&amp;/g, "&") : "";
    }
    const raw = tag(b, "pubDate") || tag(b, "dc:date") || tag(b, "published") || tag(b, "updated");
    const t = Date.parse(raw);
    return { title: tag(b, "title"), link, date: Number.isNaN(t) ? null : new Date(t).toISOString() };
  }).filter((x) => x.title && /^https?:\/\//.test(x.link) && (!filter || TOPIC_PATTERN.test(x.title)));
}

function newest(list) {
  const seen = new Set();
  return list
    .filter((x) => (seen.has(x.link) ? false : seen.add(x.link)))
    .sort((a, b) => (b.date || "").localeCompare(a.date || ""))
    .slice(0, ITEMS_PER_FEED);
}

async function refreshFeeds(env) {
  const old = JSON.parse((await env.NOTES.get("feeds:latest")) || "{}");
  const items = old.items || {};
  const feeds = FEED_GROUPS.flatMap((g) => g.feeds);
  await Promise.all(feeds.map(async ({ url, filter }) => {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": "Mozilla/5.0 (compatible; feed-reader)", Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml" },
        cf: { cacheTtl: 0 },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const xml = await res.text();
      if (!/<(item|entry)[\s>]/i.test(xml)) throw new Error("no items");
      const parsed = parseFeed(xml, filter);
      const merged = filter ? newest([...parsed, ...((items[url] && items[url].items) || [])]) : newest(parsed);
      items[url] = { ok: true, items: merged, checked: new Date().toISOString() };
    } catch (e) {
      // Keep the last good items; just mark the failure.
      items[url] = { ...(items[url] || { items: [] }), ok: false, error: String(e.message || e) };
    }
  }));
  await env.NOTES.put("feeds:latest", JSON.stringify({ updated: new Date().toISOString(), items }));
}

function fmtDate(iso) {
  return iso ? new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/New_York" }) : "";
}

async function renderFeeds(env) {
  if ((await env.NOTES.get("feeds:latest")) === null) await refreshFeeds(env); // first view before any cron run
  const data = JSON.parse((await env.NOTES.get("feeds:latest")) || "{}");
  const items = data.items || {};
  let html = `<p class="live-stamp">Live feeds, refreshed every three hours. Last refresh: ${
    data.updated ? escapeHtml(new Date(data.updated).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "America/New_York" })) + " ET" : "not yet"
  }.</p>`;
  for (const g of FEED_GROUPS) {
    html += `<section class="live-group"><h3><a href="${escapeHtml(g.home)}">${escapeHtml(g.name)}</a></h3><p class="live-use">${escapeHtml(g.use)}</p>`;
    for (const f of g.feeds) {
      const entry = items[f.url];
      html += `<div class="live-feed"><div class="live-label">${escapeHtml(f.label)}${entry && !entry.ok ? ' <span class="live-warn">(feed unavailable; showing last items)</span>' : ""}</div><ul>`;
      const list = (entry && entry.items) || [];
      if (!list.length) html += `<li class="live-empty">Nothing fetched yet.</li>`;
      for (const it of list) {
        html += `<li><span class="live-date">${escapeHtml(fmtDate(it.date))}</span> <a href="${escapeHtml(it.link)}">${escapeHtml(it.title)}</a></li>`;
      }
      html += `</ul></div>`;
    }
    html += `</section>`;
  }
  html += `<section class="live-group"><h3>No feed: check by hand</h3><ul>`;
  for (const g of LINK_ONLY) {
    html += `<li><strong>${escapeHtml(g.name)}</strong>: ${escapeHtml(g.use)}. ${g.links.map(([t, u]) => `<a href="${escapeHtml(u)}">${escapeHtml(t)}</a>`).join(" · ")}</li>`;
  }
  return html + `</ul></section>`;
}


// ---- Daily podcast -------------------------------------------------------------
// A scheduled Claude run reads GET /api/feeds, writes a script and POSTs it to
// /api/podcast. The worker voices it with Workers AI (Deepgram Aura-2) and keeps
// the last 30 episodes in KV (see the archive section). <!--LIVE:podcast--> in a
// page becomes a player; audio is served at /podcast/<date>.mp3 behind login.

// Google Cloud Text-to-Speech (Chirp 3 HD) when GOOGLE_TTS_KEY is set; otherwise
// Workers AI Deepgram Aura-1 (cheap fallback).
const GOOGLE_VOICE = "en-US-Chirp3-HD-Charon";
const CF_TTS_MODEL = "@cf/deepgram/aura-1";
const CF_TTS_SPEAKER = "orion";
const TTS_CHUNK = 1800; // characters per TTS call (Aura caps at 2000; Google at 5000 bytes)
// Hard monthly cap on characters sent to Google. Chirp 3 HD is free for the first 1M
// characters a month ($30/1M after), so 900k keeps the bill at $0. Past the cap, episodes
// use Aura-1 until the next UTC month. Usage is counted in KV tts:google:<YYYY-MM>.
const GOOGLE_MONTHLY_CHARS = 900000;

function googleUsageKey() {
  return `tts:google:${new Date().toISOString().slice(0, 7)}`;
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function synthesize(env, chunk, provider) {
  if (provider === "google") {
    const res = await fetch("https://texttospeech.googleapis.com/v1/text:synthesize", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Goog-Api-Key": env.GOOGLE_TTS_KEY },
      body: JSON.stringify({
        input: { text: chunk },
        voice: { languageCode: "en-US", name: GOOGLE_VOICE },
        audioConfig: { audioEncoding: "MP3" },
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.audioContent) {
      throw new Error(`Google TTS ${res.status}: ${(data.error && data.error.message) || "no audio"}`);
    }
    return base64ToBytes(data.audioContent);
  }
  const out = await env.AI.run(CF_TTS_MODEL, { text: chunk, speaker: CF_TTS_SPEAKER, encoding: "mp3" });
  return new Uint8Array(await new Response(out).arrayBuffer());
}
const MAX_SCRIPT = 16000;

async function checkApiToken(env, request) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const failKey = `fails:${ip}`;
  const fails = parseInt((await env.NOTES.get(failKey)) || "0", 10);
  if (fails >= MAX_FAILS_PER_IP) return false;
  const auth = String(request.headers.get("Authorization") || "");
  const given = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (env.PODCAST_TOKEN && given && timingSafeEqual(given, env.PODCAST_TOKEN)) return true;
  await env.NOTES.put(failKey, String(fails + 1), { expirationTtl: FAIL_TTL_SECONDS });
  return false;
}

// Key-in-path routes for agents whose shell asks before sending an Authorization header
// (the Gemini app): GET /r/<READ_KEY>/memory|feeds can be opened with a web-fetch tool,
// POST /u/<UPLOAD_KEY>/audio adds a new edition (never replaces one). Each key does one job.
const KEY_ROUTE = /^\/(r|u)\/([A-Za-z0-9_-]{20,64})\/(memory|feeds|audio)$/;

async function checkPathKey(env, request, given, secret) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const failKey = `fails:${ip}`;
  const fails = parseInt((await env.NOTES.get(failKey)) || "0", 10);
  if (fails >= MAX_FAILS_PER_IP) return false;
  if (secret && timingSafeEqual(given, secret)) return true;
  await env.NOTES.put(failKey, String(fails + 1), { expirationTtl: FAIL_TTL_SECONDS });
  return false;
}

async function handleKeyRoute(env, request, url, m) {
  const [, kind, key, what] = m;
  const notFound = () => jsonResponse({ error: "not found" }, 404);
  if (kind === "r" && what !== "audio" && request.method === "GET") {
    if (!(await checkPathKey(env, request, key, env.READ_KEY))) return notFound();
    const res = what === "memory" ? await apiMemory(env, url) : await apiFeeds(env);
    res.headers.set("X-Robots-Tag", "noindex, nofollow");
    return res;
  }
  if (kind === "u" && what === "audio" && request.method === "POST") {
    if (!(await checkPathKey(env, request, key, env.UPLOAD_KEY))) return notFound();
    return apiPodcastAudio(env, request, { allowOverwrite: false });
  }
  return notFound();
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body, null, 1), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

async function feedsData(env) {
  const data = JSON.parse((await env.NOTES.get("feeds:latest")) || "{}");
  const items = data.items || {};
  return {
    updated: data.updated || null,
    groups: FEED_GROUPS.map((g) => ({
      name: g.name,
      use: g.use,
      feeds: g.feeds.map((f) => ({ label: f.label, items: ((items[f.url] && items[f.url].items) || []) })),
    })),
  };
}

async function apiFeeds(env) {
  return jsonResponse(await feedsData(env));
}

// Split on paragraph, then sentence boundaries so each piece stays under TTS_CHUNK.
function chunkScript(script) {
  const pieces = [];
  for (const para of script.split(/\n\s*\n/).map((p) => p.replace(/\s+/g, " ").trim()).filter(Boolean)) {
    if (para.length <= TTS_CHUNK) { pieces.push(para); continue; }
    let cur = "";
    for (const sentence of para.match(/[^.!?]+[.!?]+["')\]]*\s*|[^.!?]+$/g) || [para]) {
      if ((cur + sentence).length > TTS_CHUNK && cur) { pieces.push(cur.trim()); cur = ""; }
      cur += sentence;
    }
    if (cur.trim()) pieces.push(cur.trim());
  }
  // Merge short neighbours to cut the number of calls.
  const merged = [];
  for (const p of pieces) {
    if (merged.length && merged[merged.length - 1].length + p.length + 2 <= TTS_CHUNK) merged[merged.length - 1] += "\n\n" + p;
    else merged.push(p);
  }
  return merged;
}

async function apiPodcast(env, request) {
  const body = await request.json().catch(() => null);
  const script = body && typeof body.script === "string" ? body.script.trim() : "";
  if (!script || script.length > MAX_SCRIPT) return jsonResponse({ error: `script must be 1-${MAX_SCRIPT} characters` }, 400);
  const title = String((body && body.title) || "Morning briefing").slice(0, 200);
  const stories = Array.isArray(body && body.stories)
    ? body.stories.slice(0, 30).map((s) => ({ title: String(s.title || "").slice(0, 300), link: String(s.link || "") }))
        .filter((s) => s.title && /^https?:\/\//.test(s.link))
    : [];
  // Notes for the next run (continuing stories, what to check). Kept in meta, never shown or voiced.
  // "afternoon" files the episode as <date>-pm so it sits beside that morning's edition.
  const edition = body && body.edition === "afternoon" ? "afternoon" : "morning";
  const handoff = typeof (body && body.handoff) === "string" ? body.handoff.trim().slice(0, MAX_HANDOFF) : "";

  const parts = [];
  const chunks = chunkScript(script);
  const sentChars = chunks.reduce((n, c) => n + c.length, 0);
  const usageKey = googleUsageKey();
  const usedBefore = parseInt((await env.NOTES.get(usageKey)) || "0", 10);
  let provider = env.GOOGLE_TTS_KEY && usedBefore + sentChars <= GOOGLE_MONTHLY_CHARS ? "google" : "aura";
  let fallbackReason = provider === "aura" && env.GOOGLE_TTS_KEY ? "monthly Google cap reached" : "";
  try {
    for (const chunk of chunks) parts.push(await synthesize(env, chunk, provider));
  } catch (e) {
    if (provider !== "google") return jsonResponse({ error: String(e.message || e) }, 502);
    // Google failed: redo the whole episode with Aura-1 so the voice stays consistent.
    provider = "aura";
    fallbackReason = `Google error: ${String(e.message || e).slice(0, 200)}`;
    parts.length = 0;
    try {
      for (const chunk of chunks) parts.push(await synthesize(env, chunk, provider));
    } catch (e2) {
      return jsonResponse({ error: String(e2.message || e2) }, 502);
    }
  }
  // Count characters only once Google has produced the whole episode.
  if (provider === "google") {
    await env.NOTES.put(usageKey, String(usedBefore + sentChars), { expirationTtl: 60 * 60 * 24 * 70 });
  }
  const total = parts.reduce((n, p) => n + p.length, 0);
  const audio = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { audio.set(p, off); off += p.length; }

  const voice = provider === "google" ? GOOGLE_VOICE : `${CF_TTS_MODEL} ${CF_TTS_SPEAKER}`;
  const googleUsed = provider === "google" ? usedBefore + sentChars : usedBefore;
  const meta = { title, edition, created: new Date().toISOString(), stories, chars: script.length, bytes: total, chunks: parts.length, voice,
    fallback: fallbackReason || null, handoff: handoff || null, google_chars_this_month: googleUsed, google_monthly_cap: GOOGLE_MONTHLY_CHARS };
  await saveEpisode(env, episodeId(meta.created) + (edition === "afternoon" ? "-pm" : ""), audio.buffer, script, meta);
  return jsonResponse({ ok: true, ...meta });
}

// Memory for the scheduled run: recent editions (stories + handoff, full script for
// the latest) and the staffer feedback kept in KV briefing:feedback (./feedback.sh).
const MAX_HANDOFF = 6000;
async function apiMemory(env, url) {
  return jsonResponse(await memoryData(env, parseInt(url.searchParams.get("n") || "5", 10)));
}

async function memoryData(env, wanted = 5) {
  const n = Math.min(Math.max(wanted || 5, 1), KEEP_EPISODES);
  const ids = (await loadIndex(env)).slice(0, n);
  const editions = (await Promise.all(ids.map(async (id, i) => {
    const meta = JSON.parse((await env.NOTES.get(`ep:${id}:meta`)) || "null");
    if (!meta) return null;
    const e = { date: id, edition: meta.edition || "morning", title: meta.title, created: meta.created, stories: meta.stories || [], handoff: meta.handoff || null };
    if (i === 0) e.script = (await env.NOTES.get(`ep:${id}:script`)) || "";
    return e;
  }))).filter(Boolean);
  return { today: episodeId(new Date().toISOString()), feedback: (await env.NOTES.get("briefing:feedback")) || null, editions };
}

// ---- Pre-rendered episodes (e.g. two-host audio made by the Gemini app) ----
// POST /api/podcast/audio: multipart with audio (MP3), script, title, stories (JSON array),
// voice, seconds, handoff, edition; or JSON with audio_base64 and the same fields.
const MAX_AUDIO_BYTES = 24 * 1024 * 1024;

async function apiPodcastAudio(env, request, { allowOverwrite = true } = {}) {
  let form, audio;
  if ((request.headers.get("Content-Type") || "").includes("application/json")) {
    const body = await request.json().catch(() => null);
    if (!body || typeof body.audio_base64 !== "string") return jsonResponse({ error: "JSON field 'audio_base64' (MP3 as base64) is required" }, 400);
    try {
      audio = base64ToBytes(body.audio_base64.replace(/^data:[^,]*,/, "").replace(/\s/g, "")).buffer;
    } catch {
      return jsonResponse({ error: "audio_base64 is not valid base64" }, 400);
    }
    form = jsonFields(body);
  } else {
    form = await request.formData().catch(() => null);
    const file = form && form.get("audio");
    if (!file || typeof file === "string") return jsonResponse({ error: "multipart field 'audio' (MP3 file) or JSON field 'audio_base64' is required" }, 400);
    audio = await file.arrayBuffer();
  }
  const { status, body } = await storeEpisode(env, audio, form, { allowOverwrite });
  return jsonResponse(body, status);
}

// Shared by the upload routes and the Drive outbox import. form.get(name) returns a field.
async function storeEpisode(env, audio, form, { allowOverwrite = true } = {}) {
  const fail = (error, status = 400) => ({ status, body: { error } });
  if (!audio.byteLength || audio.byteLength > MAX_AUDIO_BYTES) return fail(`audio must be 1-${MAX_AUDIO_BYTES} bytes`);
  const head = new Uint8Array(audio, 0, Math.min(3, audio.byteLength));
  const isMp3 = (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0);
  if (!isMp3) return fail("audio does not look like an MP3");

  const script = String(form.get("script") || "").trim().slice(0, MAX_SCRIPT);
  const title = String(form.get("title") || "Morning briefing").slice(0, 200);
  let stories = [];
  try { stories = JSON.parse(String(form.get("stories") || "[]")); } catch { stories = []; }
  stories = (Array.isArray(stories) ? stories : []).slice(0, 30)
    .map((s) => ({ title: String((s && s.title) || "").slice(0, 300), link: String((s && s.link) || "") }))
    .filter((s) => s.title && /^https?:\/\//.test(s.link));
  const edition = form.get("edition") === "afternoon" ? "afternoon" : "morning";
  const handoff = String(form.get("handoff") || "").trim().slice(0, MAX_HANDOFF);
  const seconds = Math.round(parseFloat(form.get("seconds")));
  const created = new Date().toISOString();
  const id = episodeId(created) + (edition === "afternoon" ? "-pm" : "");
  // The upload-key route adds a new edition; it replaces an existing one only when asked
  // (replace=true), so a scheduled rerun cannot silently clobber the morning episode.
  const replace = String(form.get("replace") || "").toLowerCase() === "true";
  if (!allowOverwrite && !replace && (await env.NOTES.get(`ep:${id}:meta`))) {
    return fail(`edition ${id} already exists; send replace=true to overwrite it`, 409);
  }
  const meta = {
    title, edition, created, stories,
    chars: script.length,
    bytes: audio.byteLength,
    voice: String(form.get("voice") || "uploaded").slice(0, 100),
    fallback: null,
    handoff: handoff || null,
    ...(seconds > 0 && seconds < 6 * 3600 ? { seconds } : {}),
  };
  await saveEpisode(env, id, audio, script, meta);
  return { status: 200, body: { ok: true, date: id, ...meta } };
}

// A JSON body as a form: stories may be an array or a JSON string.
function jsonFields(body) {
  return { get: (k) => (k === "stories" && body.stories !== undefined && typeof body.stories !== "string" ? JSON.stringify(body.stories) : body[k]) };
}

// ---- Google Drive exchange for the Gemini app (no shell calls, so no approval prompts) ----
// The folder "Notes podcast" is shared with the service account in GDRIVE_SA_KEY (Editor).
// The worker overwrites briefing-memory.json and briefing-feeds.json (files the user owns:
// a service account has no storage quota, so it can update files but not create them).
// Gemini saves <name>.mp3 and <name>.json (title, script, stories, voice, seconds, handoff,
// edition, replace) in outbox/; the worker imports each new pair and records the result in
// briefing-memory.json under last_import.
const FEEDS_CRON = "17 */3 * * *"; // must match wrangler.toml
const DRIVE_API = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD = "https://www.googleapis.com/upload/drive/v3";
const DRIVE_DONE_TTL = 3 * 24 * 3600;
let driveToken = null; // { token, exp } cached per isolate

function b64url(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function googleAccessToken(env) {
  const now = Math.floor(Date.now() / 1000);
  if (driveToken && driveToken.exp > now + 60) return driveToken.token;
  const sa = JSON.parse(env.GDRIVE_SA_KEY);
  const enc = (o) => b64url(new TextEncoder().encode(JSON.stringify(o)));
  const unsigned = `${enc({ alg: "RS256", typ: "JWT" })}.${enc({
    iss: sa.client_email, scope: "https://www.googleapis.com/auth/drive",
    aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600,
  })}`;
  const der = base64ToBytes(sa.private_key.replace(/-----[^-]+-----/g, "").replace(/\s/g, ""));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned)));
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `grant_type=${encodeURIComponent("urn:ietf:params:oauth:grant-type:jwt-bearer")}&assertion=${unsigned}.${b64url(sig)}`,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) throw new Error(`Google token: ${res.status} ${JSON.stringify(data).slice(0, 200)}`);
  driveToken = { token: data.access_token, exp: now + (data.expires_in || 3600) };
  return driveToken.token;
}

async function drive(env, url, init = {}) {
  const res = await fetch(url, { ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${await googleAccessToken(env)}` } });
  if (!res.ok) throw new Error(`Drive ${init.method || "GET"} ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res;
}

async function driveWriteJson(env, fileId, obj) {
  await drive(env, `${DRIVE_UPLOAD}/files/${fileId}?uploadType=media&supportsAllDrives=true`, {
    method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(obj, null, 1),
  });
}

async function driveWriteMemory(env) {
  const last = JSON.parse((await env.NOTES.get("drive:lastImport")) || "null");
  await driveWriteJson(env, env.DRIVE_MEMORY_ID, { written: new Date().toISOString(), ...(await memoryData(env)), last_import: last });
}

async function driveWriteFeeds(env) {
  await driveWriteJson(env, env.DRIVE_FEEDS_ID, { written: new Date().toISOString(), ...(await feedsData(env)) });
}

// Import every <name>.json in the outbox that has a matching <name>.mp3 and has not been
// imported in this version (file id + modifiedTime), so saving the pair again re-imports it.
async function driveImportOutbox(env) {
  const q = encodeURIComponent(`'${env.DRIVE_OUTBOX_ID}' in parents and trashed = false`);
  const list = await (await drive(env, `${DRIVE_API}/files?q=${q}&fields=files(id,name,mimeType,modifiedTime,size)&pageSize=200&orderBy=modifiedTime&supportsAllDrives=true&includeItemsFromAllDrives=true`)).json();
  const files = list.files || [];
  const byName = new Map(files.map((f) => [f.name.toLowerCase(), f]));
  const results = [];
  for (const meta of files.filter((f) => /\.json$/i.test(f.name))) {
    const base = meta.name.replace(/\.json$/i, "").toLowerCase();
    const mp3 = byName.get(`${base}.mp3`);
    if (!mp3) continue; // audio not uploaded yet; try next tick
    const doneKey = `drive:done:${meta.id}:${meta.modifiedTime}:${mp3.id}:${mp3.modifiedTime}`;
    if (await env.NOTES.get(doneKey)) continue;
    let result;
    // Only <today>.json / <today>-pm.json publish, so test files and leftovers never become an edition.
    const today = episodeId(new Date().toISOString());
    if (base !== today && base !== `${today}-pm`) {
      result = { status: 400, error: `skipped: files must be named ${today} or ${today}-pm (.mp3 and .json)` };
    } else try {
      const body = JSON.parse(await (await drive(env, `${DRIVE_API}/files/${meta.id}?alt=media`)).text());
      const audio = await (await drive(env, `${DRIVE_API}/files/${mp3.id}?alt=media`)).arrayBuffer();
      const fields = jsonFields({ ...(body || {}), edition: base.endsWith("-pm") ? "afternoon" : "morning" });
      const { status, body: out } = await storeEpisode(env, audio, fields, { allowOverwrite: false });
      result = { status, ...out };
    } catch (e) {
      result = { status: 500, error: String(e.message || e).slice(0, 300) };
    }
    const record = { files: [meta.name, mp3.name], at: new Date().toISOString(), ...result };
    if (record.script !== undefined) delete record.script;
    delete record.handoff;
    await env.NOTES.put(doneKey, "1", { expirationTtl: DRIVE_DONE_TTL });
    await env.NOTES.put("drive:lastImport", JSON.stringify(record));
    results.push(record);
  }
  if (results.length) await driveWriteMemory(env);
  return results;
}

async function driveSync(env, { feeds = false } = {}) {
  if (!env.GDRIVE_SA_KEY || !env.DRIVE_OUTBOX_ID) return { skipped: "Drive not configured" };
  const out = { imports: await driveImportOutbox(env) };
  if (feeds) {
    await driveWriteFeeds(env);
    await driveWriteMemory(env);
    out.wrote = ["briefing-feeds.json", "briefing-memory.json"];
  }
  return out;
}

// ---- Episode archive: ep:<YYYY-MM-DD>:{audio,script,meta}, index in podcast:index ----
const KEEP_EPISODES = 30;
const EPISODE_ID = /^\d{4}-\d{2}-\d{2}(?:-pm)?$/;

function episodeId(iso) {
  // Date in New York, so a 6 AM run and a late-night rerun of the same morning share an id.
  return new Date(iso).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
}

async function loadIndex(env) {
  return JSON.parse((await env.NOTES.get("podcast:index")) || "[]");
}

async function saveEpisode(env, id, audioBuffer, script, meta) {
  const ttl = { expirationTtl: 60 * 60 * 24 * (KEEP_EPISODES + 5) }; // safety net; index trimming is primary
  await env.NOTES.put(`ep:${id}:audio`, audioBuffer, ttl);
  await env.NOTES.put(`ep:${id}:script`, script, ttl);
  await env.NOTES.put(`ep:${id}:meta`, JSON.stringify(meta), ttl);
  const index = [id, ...(await loadIndex(env)).filter((x) => x !== id)].sort().reverse();
  const keep = index.slice(0, KEEP_EPISODES);
  for (const old of index.slice(KEEP_EPISODES)) {
    await Promise.all(["audio", "script", "meta"].map((k) => env.NOTES.delete(`ep:${old}:${k}`)));
  }
  await env.NOTES.put("podcast:index", JSON.stringify(keep));
}

async function serveAudio(env, request, id) {
  if (!id) id = (await loadIndex(env))[0];
  if (!id || !EPISODE_ID.test(id)) return text("No episode", 404);
  const audio = await env.NOTES.get(`ep:${id}:audio`, { type: "arrayBuffer" });
  if (!audio) return text("No episode", 404);
  const size = audio.byteLength;
  const headers = { "Content-Type": "audio/mpeg", "Accept-Ranges": "bytes", "Cache-Control": "private, no-store" };
  const m = String(request.headers.get("Range") || "").match(/^bytes=(\d*)-(\d*)$/);
  if (m && (m[1] || m[2])) {
    let start = m[1] ? +m[1] : size - +m[2];
    let end = m[1] && m[2] ? Math.min(+m[2], size - 1) : size - 1;
    if (start < 0) start = 0;
    if (start > end || start >= size) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
    return new Response(audio.slice(start, end + 1), { status: 206, headers: { ...headers, "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": String(end - start + 1) } });
  }
  return new Response(audio, { status: 200, headers: { ...headers, "Content-Length": String(size) } });
}

async function episodeHtml(env, id, { latest }) {
  const meta = JSON.parse((await env.NOTES.get(`ep:${id}:meta`)) || "null");
  if (!meta) return "";
  const when = new Date(meta.created).toLocaleString("en-US", { weekday: "long", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "America/New_York" });
  const list = (meta.stories || []).map((s) => `<li><a href="${escapeHtml(readableLink(s.link))}">${escapeHtml(s.title)}</a></li>`).join("");
  const script = (await env.NOTES.get(`ep:${id}:script`)) || "";
  const paras = script.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const textBlock = paras.length
    ? `<details class="podcast-text"><summary>Text</summary>${paras.map((p) => `<p>${escapeHtml(p)}</p>`).join("")}</details>`
    : "";
  const note = meta.fallback ? ` · backup voice (${escapeHtml(meta.fallback)})` : "";
  const audio = `<audio controls preload="${latest ? "metadata" : "none"}" src="/podcast/${id}.mp3?v=${encodeURIComponent(meta.created)}" style="width:100%"></audio>`;
  const stories = list ? `<details><summary>Stories in this episode</summary><ul>${list}</ul></details>` : "";
  if (latest) {
    return `<h2>${escapeHtml(meta.title)}</h2><p class="live-stamp">${escapeHtml(when)} ET${note}</p>\n${audio}\n${stories}${textBlock}`;
  }
  return `<details class="past-episode"><summary>${escapeHtml(meta.title)}</summary><p class="live-stamp">${escapeHtml(when)} ET${note}</p>${audio}${stories}${textBlock}</details>`;
}


// ---- Private podcast feed --------------------------------------------------------
// Each listener has a secret token stored as listener:<token> = {"name": ...}
// (managed with ./listeners.sh). Podcast apps subscribe to /feed/<token>.xml and
// fetch audio from /feed/<token>/<date>.mp3. Unknown tokens get a plain 404.

const FEED_TITLE = "Morning Briefing";
const FEED_DESCRIPTION = "A daily ten-minute briefing on banking regulation, sanctions and export controls, the Federal Reserve, digital assets, and AI in finance. Produced automatically from public sources.";
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{20,64}$/;

async function listenerFor(env, token) {
  if (!TOKEN_PATTERN.test(token)) return null;
  return JSON.parse((await env.NOTES.get(`listener:${token}`)) || "null");
}

function rfc822(iso) {
  return new Date(iso).toUTCString();
}

function cdata(s) {
  return `<![CDATA[${String(s).replace(/]]>/g, "]]]]><![CDATA[>")}]]>`;
}

async function renderFeed(env, origin, token) {
  const index = await loadIndex(env);
  const items = [];
  for (const id of index) {
    const meta = JSON.parse((await env.NOTES.get(`ep:${id}:meta`)) || "null");
    if (!meta) continue;
    const script = (await env.NOTES.get(`ep:${id}:script`)) || "";
    const stories = (meta.stories || []).map((s) => `<li><a href="${escapeHtml(readableLink(s.link))}">${escapeHtml(s.title)}</a></li>`).join("");
    const paras = script.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean).map((p) => `<p>${escapeHtml(p)}</p>`).join("");
    const notes = `${stories ? `<p><strong>Stories</strong></p><ul>${stories}</ul>` : ""}${paras ? `<p><strong>Text</strong></p>${paras}` : ""}`;
    const summary = (meta.stories || []).map((s) => s.title).join(" · ");
    const seconds = meta.seconds || Math.round((meta.bytes * 8) / 32000); // Google MP3 is 32 kbps mono
    items.push(`<item>
<title>${escapeHtml(meta.title)}</title>
<guid isPermaLink="false">${escapeHtml(id)}</guid>
<pubDate>${rfc822(meta.created)}</pubDate>
<enclosure url="${origin}/feed/${token}/${id}.mp3" length="${meta.bytes}" type="audio/mpeg"/>
<itunes:duration>${seconds}</itunes:duration>
<itunes:summary>${cdata(summary)}</itunes:summary>
<description>${cdata(notes)}</description>
<content:encoded>${cdata(notes)}</content:encoded>
</item>`);
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:content="http://purl.org/rss/1.0/modules/content/">
<channel>
<title>${escapeHtml(FEED_TITLE)}</title>
<link>${origin}/</link>
<description>${escapeHtml(FEED_DESCRIPTION)}</description>
<language>en-us</language>
<itunes:author>${escapeHtml(FEED_TITLE)}</itunes:author>
<itunes:image href="${origin}/artwork.jpg"/>
<image><url>${origin}/artwork.jpg</url><title>${escapeHtml(FEED_TITLE)}</title><link>${origin}/</link></image>
<itunes:explicit>false</itunes:explicit>
<itunes:type>episodic</itunes:type>
<itunes:block>Yes</itunes:block>
<itunes:category text="News"><itunes:category text="Business News"/></itunes:category>
${items.join("\n")}
</channel>
</rss>`;
}


// ---- Per-link listen tracking --------------------------------------------------
// Daily summary per listener in stats:<token>:<YYYY-MM-DD> (New York date), kept 40 days.
// Feed checks are counted at most once an hour (podcast services poll often, usually
// from their own servers). Episode downloads come from the listener's device, so they
// record the network (provider) and country; a link used from many networks is flagged.

const FEED_CHECK_GAP_MS = 60 * 60 * 1000;
const FLAG_NETWORKS_7D = 3;   // more distinct download networks than this in 7 days
const FLAG_COUNTRIES_7D = 1;  // or more countries than this

function nyDate(d = new Date()) {
  return d.toLocaleDateString("en-CA", { timeZone: "America/New_York" });
}

function appName(ua) {
  ua = String(ua || "");
  const known = [["Overcast", /Overcast/i], ["Pocket Casts", /Pocket ?Casts/i], ["Castro", /Castro/i], ["Spotify", /Spotify/i],
    ["Apple Podcasts", /Podcasts\/|AppleCoreMedia|iTMS|Apple ?Podcasts/i], ["Google Podcasts", /GooglePodcasts/i], ["Browser", /Mozilla/i]];
  for (const [name, re] of known) if (re.test(ua)) return name;
  return ua.split(/[\s/]/)[0].slice(0, 30) || "unknown";
}

async function recordListen(env, request, token, kind, episode) {
  const key = `stats:${token}:${nyDate()}`;
  const s = JSON.parse((await env.NOTES.get(key)) || "null") ||
    { feed: 0, last_feed: null, downloads: 0, episodes: {}, nets: {}, countries: {}, apps: {}, last_download: null };
  const now = Date.now();
  if (kind === "feed") {
    if (s.last_feed && now - Date.parse(s.last_feed) < FEED_CHECK_GAP_MS) return;
    s.feed += 1;
    s.last_feed = new Date(now).toISOString();
  } else {
    const cf = request.cf || {};
    const net = `${cf.asOrganization || `AS${cf.asn || "?"}`} (${cf.country || "?"})`;
    s.downloads += 1;
    s.last_download = new Date(now).toISOString();
    s.episodes[episode] = (s.episodes[episode] || 0) + 1;
    s.nets[net] = (s.nets[net] || 0) + 1;
    s.countries[cf.country || "?"] = (s.countries[cf.country || "?"] || 0) + 1;
    const app = appName(request.headers.get("User-Agent"));
    s.apps[app] = (s.apps[app] || 0) + 1;
  }
  await env.NOTES.put(key, JSON.stringify(s), { expirationTtl: 60 * 60 * 24 * 40 });
}

// Count a download only for the first byte range (a play makes many range requests).
function isDownloadStart(request) {
  if (request.method !== "GET") return false;
  const range = request.headers.get("Range");
  return !range || /^bytes=0-/.test(range);
}

async function renderListeners(env) {
  const keys = (await env.NOTES.list({ prefix: "listener:" })).keys;
  if (!keys.length) return "";
  const today = new Date();
  const days = [...Array(30)].map((_, i) => nyDate(new Date(today.getTime() - i * 86400000)));
  const rows = [];
  for (const { name: lkey } of keys) {
    const token = lkey.slice("listener:".length);
    const info = JSON.parse((await env.NOTES.get(lkey)) || "{}");
    const stats = await Promise.all(days.map((d) => env.NOTES.get(`stats:${token}:${d}`).then((v) => JSON.parse(v || "null"))));
    const sum = (arr) => {
      const out = { downloads: 0, feed: 0, nets: {}, countries: {}, apps: {}, last_feed: null, last_download: null };
      for (const s of arr) {
        if (!s) continue;
        out.downloads += s.downloads; out.feed += s.feed;
        for (const k of ["nets", "countries", "apps"]) for (const [n, c] of Object.entries(s[k] || {})) out[k][n] = (out[k][n] || 0) + c;
        for (const k of ["last_feed", "last_download"]) if (s[k] && (!out[k] || s[k] > out[k])) out[k] = s[k];
      }
      return out;
    };
    const d7 = sum(stats.slice(0, 7)), d30 = sum(stats);
    const nets7 = Object.keys(d7.nets).length, countries7 = Object.keys(d7.countries).length;
    const flagged = nets7 > FLAG_NETWORKS_7D || countries7 > FLAG_COUNTRIES_7D;
    const fmt = (iso) => (iso ? new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "America/New_York" }) : "never");
    const top = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]).map(([n, c]) => `${escapeHtml(n)} ×${c}`).join(", ") || "none";
    rows.push(`<tr${flagged ? ' class="flag"' : ""}>
<td><strong>${escapeHtml(info.name || "?")}</strong>${flagged ? `<br><span class="live-warn">⚠ ${nets7} networks / ${countries7} countries in 7 days: possibly shared</span>` : ""}</td>
<td>${d7.downloads} / ${d30.downloads}</td>
<td>${fmt(d30.last_download)}<br><span class="live-stamp">feed: ${fmt(d30.last_feed)}</span></td>
<td>${top(d30.nets)}</td>
<td>${top(d30.apps)}</td>
</tr>`);
  }
  return `<details class="listeners"><summary>Listeners (${keys.length})</summary>
<p class="live-stamp">Downloads = episodes started, last 7 / 30 days. Networks are where downloads came from. A link is flagged when it is used from more than ${FLAG_NETWORKS_7D} networks or ${FLAG_COUNTRIES_7D} country in a week.</p>
<div class="table-wrap"><table><thead><tr><th>Listener</th><th>Downloads</th><th>Last download</th><th>Networks (30 days)</th><th>Apps</th></tr></thead><tbody>${rows.join("")}</tbody></table></div></details>`;
}

async function handleFeed(env, request, url, ctx) {
  const m = url.pathname.match(/^\/feed\/([A-Za-z0-9_-]+)(?:\.xml|\/(\d{4}-\d{2}-\d{2}(?:-pm)?)\.mp3)$/);
  if (!m || !(await listenerFor(env, m[1]))) return text("Not found", 404);
  if (m[2]) {
    const res = await serveAudio(env, request, m[2]);
    if (res.status < 300 && isDownloadStart(request)) ctx.waitUntil(recordListen(env, request, m[1], "audio", m[2]).catch(() => {}));
    return request.method === "HEAD" ? new Response(null, { status: res.status, headers: res.headers }) : res;
  }
  if (request.method === "GET") ctx.waitUntil(recordListen(env, request, m[1], "feed").catch(() => {}));
  const xml = await renderFeed(env, url.origin, m[1]);
  const headers = { "Content-Type": "application/rss+xml; charset=utf-8", "Cache-Control": "private, max-age=300", "X-Robots-Tag": "noindex, nofollow" };
  return new Response(request.method === "HEAD" ? null : xml, { status: 200, headers });
}

async function renderPodcast(env) {
  const index = await loadIndex(env);
  if (!index.length) return `<section class="podcast"><p class="live-stamp">No episode yet.</p></section>`;
  const latest = await episodeHtml(env, index[0], { latest: true });
  const past = (await Promise.all(index.slice(1).map((id) => episodeHtml(env, id, { latest: false })))).filter(Boolean);
  const archive = past.length
    ? `<details class="past-episodes"><summary>Past episodes (${past.length})</summary>${past.join("")}</details>`
    : "";
  return `<section class="podcast">${latest}${archive}</section>`;
}

export default {
  async scheduled(event, env, ctx) {
    // Every three hours: refresh feeds, then copy feeds and memory to Drive.
    // Every ten minutes in the morning window: import any new episode from the Drive outbox.
    const full = event.cron === FEEDS_CRON;
    ctx.waitUntil((async () => {
      if (full) await refreshFeeds(env);
      try {
        await driveSync(env, { feeds: full });
      } catch (e) {
        await env.NOTES.put("drive:lastError", JSON.stringify({ at: new Date().toISOString(), error: String(e.message || e).slice(0, 300) }));
      }
    })());
  },

  async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname;
    if (path === "/api/feeds" || path === "/api/podcast" || path === "/api/memory" || path === "/api/podcast/audio" || path === "/api/drive/sync") {
      if (!(await checkApiToken(env, request))) return jsonResponse({ error: "unauthorized" }, 401);
      if (path === "/api/feeds" && request.method === "GET") return apiFeeds(env);
      if (path === "/api/memory" && request.method === "GET") return apiMemory(env, new URL(request.url));
      if (path === "/api/podcast" && request.method === "POST") return apiPodcast(env, request);
      if (path === "/api/podcast/audio" && request.method === "POST") return apiPodcastAudio(env, request);
      if (path === "/api/drive/sync" && request.method === "POST") {
        try {
          return jsonResponse(await driveSync(env, { feeds: true }));
        } catch (e) {
          return jsonResponse({ error: String(e.message || e) }, 502);
        }
      }
      return jsonResponse({ error: "method not allowed" }, 405);
    }
    const keyRoute = path.match(KEY_ROUTE);
    if (keyRoute) return handleKeyRoute(env, request, new URL(request.url), keyRoute);
    if (path === "/artwork.jpg" && (request.method === "GET" || request.method === "HEAD")) {
      // Podcast cover art; public so podcast apps can fetch it.
      const img = await env.NOTES.get("asset:artwork.jpg", { type: "arrayBuffer" });
      if (!img) return text("Not found", 404);
      return new Response(request.method === "HEAD" ? null : img, {
        headers: { "Content-Type": "image/jpeg", "Content-Length": String(img.byteLength), "Cache-Control": "public, max-age=86400" },
      });
    }
    if (path.startsWith("/feed/") && (request.method === "GET" || request.method === "HEAD")) {
      return handleFeed(env, request, new URL(request.url), ctx);
    }
    const ep = path.match(/^\/podcast(?:\/(\d{4}-\d{2}-\d{2}(?:-pm)?))?\.mp3$/);
    if (ep) {
      if (!(await hasSession(env, request))) return text("Login required", 401);
      return serveAudio(env, request, ep[1]);
    }

    const id = path.slice(1);
    if (id === "logout") {
      return new Response("Locked.", { status: 200, headers: { ...PAGE_HEADERS, "Content-Type": "text/plain; charset=utf-8", "Set-Cookie": cookieHeader("", 0) } });
    }
    if (!ID_PATTERN.test(id)) return text("Not found", 404);
    if (request.method === "POST") return handleLogin(env, request, id);
    if (request.method !== "GET") return text("method not allowed", 405);

    if (!(await hasSession(env, request))) return html(loginPage(), 200);
    const page = await env.NOTES.get(`page:${id}`);
    if (page === null) return text("Not found", 404);
    let body = page;
    if (body.includes("<!--LIVE:podcast-->")) body = body.replace("<!--LIVE:podcast-->", await renderPodcast(env));
    if (body.includes("<!--LIVE:listeners-->")) body = body.replace("<!--LIVE:listeners-->", await renderListeners(env));
    if (body.includes("<!--LIVE:feeds-->")) body = body.replace("<!--LIVE:feeds-->", await renderFeeds(env));
    return html(body, 200);
  },
};
