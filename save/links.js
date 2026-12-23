// Shared by save/index.html (phone share target) and private/index.html (Links panel).
// Everything goes through the research-gate worker; see worker/README.md.
const ResearchLinks = (() => {
  const GATE_URL = "https://research-gate.nitish-ranjan.workers.dev";
  const DOC_FOLDERS_URL =
    "https://api.github.com/repos/nitishrsinha/nitishrsinha.github.io/contents/private?ref=main";
  const TIMEOUT_MS = 20000;

  // The first two are also used by StatiCrypt pages and the gate page.
  const PASSPHRASE_KEY = "staticrypt_passphrase";
  const SESSION_KEY = "research_memo_session";
  const PENDING_KEY = "research_pending_links";
  const THEMES_KEY = "research_link_themes";

  const STATUS_LABEL = { to_read: "To read", keep: "Keep" };

  /** kind: "expired" (needs a new code), "network" (no answer) or "server" (refused). */
  class GateError extends Error {
    constructor(kind, message) {
      super(message);
      this.kind = kind;
    }
  }

  async function request(path, options) {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(GATE_URL + path, { ...options, signal: abort.signal });
      const data = await res.json().catch(() => ({}));
      return { res, data };
    } catch {
      throw new GateError("network", "Couldn't reach the service. Check your connection and try again.");
    } finally {
      clearTimeout(timer);
    }
  }

  const session = () => localStorage.getItem(SESSION_KEY) || "";

  async function unlock(code) {
    if (!/^\d{6}$/.test(code)) {
      throw new GateError("server", "Enter the 6-digit code from your authenticator app.");
    }
    const { res, data } = await request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code }),
    });
    if (!res.ok || !data.memo_session) {
      const text = {
        "invalid code": "That code wasn't accepted. Check your authenticator app and try the current one.",
        "code already used, wait for the next one": "That code has already been used. Wait for the next one.",
        "too many attempts, try again later": "Too many wrong codes. Try again in 15 minutes.",
      }[data.error];
      throw new GateError("server", text || data.error || `The code check failed (error ${res.status}).`);
    }
    localStorage.setItem(PASSPHRASE_KEY, data.key);
    localStorage.setItem(SESSION_KEY, data.memo_session);
  }

  async function api(method, path, body) {
    if (method === "POST" && path === "/links") body = { ...body, url: cleanUrl(body.url) };
    const token = session();
    if (!token) throw new GateError("expired", "Enter a code to continue.");
    const { res, data } = await request(path, method === "GET"
      ? { headers: { Authorization: `Bearer ${token}` } }
      : {
          method,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...body, session: token }),
        });
    if (res.status === 401) {
      // another tab may have unlocked again in the meantime; only drop the token that failed
      if (session() === token) localStorage.removeItem(SESSION_KEY);
      throw new GateError("expired", "Your session has expired.");
    }
    if (!res.ok) throw new GateError("server", data.error || `The service returned an error (${res.status}).`);
    return data;
  }

  // ---- Themes: folders that hold documents plus folders that hold only links ----

  const sameTheme = (a, b) => a.toLowerCase() === b.toLowerCase();
  const cleanTheme = (name) => name.replace(/\s+/g, " ").trim().slice(0, 60).trim();

  /** Reuse the existing spelling, so "ai" doesn't become a second "AI". */
  function matchTheme(name, themes) {
    const clean = cleanTheme(name);
    return themes.find((t) => sameTheme(t, clean)) || clean;
  }

  function mergeThemes(...lists) {
    const out = [];
    for (const name of lists.flat()) {
      if (name && !out.some((t) => sameTheme(t, name))) out.push(name);
    }
    return out;
  }

  function cachedThemes() {
    try { return JSON.parse(localStorage.getItem(THEMES_KEY)) || []; } catch { return []; }
  }

  // Asked once per page load: GitHub allows only 60 anonymous API calls an hour.
  let docFolders = null;
  async function loadDocFolders() {
    if (docFolders) return docFolders;
    try {
      const res = await fetch(DOC_FOLDERS_URL);
      if (!res.ok) return [];
      docFolders = (await res.json()).filter((e) => e.type === "dir").map((e) => e.name);
      return docFolders;
    } catch {
      return [];
    }
  }

  /** Returns { names, counts: { folder: {total, to_read} } }. */
  async function loadThemes() {
    const [linkThemes, folders] = await Promise.all([
      api("GET", "/links/themes"),
      loadDocFolders(),
    ]);
    const counts = {};
    for (const t of linkThemes.themes || []) counts[t.folder] = t;
    const names = mergeThemes((linkThemes.themes || []).map((t) => t.folder), folders);
    localStorage.setItem(THEMES_KEY, JSON.stringify(names));
    return { names, counts };
  }

  // ---- Pending links: kept on this device until the service confirms the save ----

  let memoryPending = null; // used only if the browser refuses storage

  function pending() {
    if (memoryPending) return memoryPending;
    try { return JSON.parse(localStorage.getItem(PENDING_KEY)) || []; } catch { return []; }
  }

  function writePending(items) {
    try {
      localStorage.setItem(PENDING_KEY, JSON.stringify(items));
      memoryPending = null;
      return true;
    } catch {
      memoryPending = items;
      return false;
    }
  }

  /** Add or update by id. Returns false if it could not be stored durably. */
  function keepPending(item) {
    const items = pending();
    const i = items.findIndex((p) => p.id === item.id);
    if (i === -1) items.push(item);
    else items[i] = item;
    return writePending(items);
  }

  const dropPending = (id) => writePending(pending().filter((p) => p.id !== id));

  // ---- Reading what the phone shared ----

  /** { user, id } for a post on X, else null. user is "" for x.com/i/status/… links. */
  function xPost(url) {
    try {
      const u = new URL(url);
      if (!/^((www|mobile)\.)?(x|twitter)\.com$/i.test(u.hostname)) return null;
      const m = u.pathname.match(/^\/(?:i\/(?:web\/)?|(\w+)\/)status\/(\d+)/);
      return m && { user: m[1] || "", id: m[2] };
    } catch {
      return null;
    }
  }

  /** X adds different tracking codes on each share; without them the same post is recognised. */
  function cleanUrl(url) {
    const post = xPost(url);
    return post ? `https://x.com/${post.user || "i"}/status/${post.id}` : url;
  }

  /** Many Android apps put the link inside "text", next to the headline. */
  function parseShared(params) {
    const fields = ["url", "text", "title"].map((k) => (params.get(k) || "").trim());
    let url = "";
    for (const field of fields) {
      const m = field.match(/https?:\/\/[^\s<>"]+/i);
      if (m) {
        url = m[0].replace(/[.,;:!?'’”]+$/, "");
        while (url.endsWith(")") && url.split(")").length > url.split("(").length) url = url.slice(0, -1);
        break;
      }
    }
    url = cleanUrl(url);
    if (!url) return fields.some(Boolean) ? { url: "", label: fields[2] || fields[1] } : null;
    const [, text, title] = fields;
    const label = [title, text]
      .map((s) => s.replace(/https?:\/\/[^\s<>"]+/gi, "").replace(/\s+/g, " ").trim())
      .find(Boolean);
    return { url, label: (label || guessLabel(url)).slice(0, 300) };
  }

  /** ".../2026/fed-holds-rates-steady.html" -> "Fed holds rates steady", else the site name. */
  function guessLabel(url) {
    const post = xPost(url);
    if (post) return post.user ? `Post by @${post.user}` : "Post on X";
    try {
      const u = new URL(url);
      const slug = u.pathname.split("/").filter(Boolean).pop() || "";
      const words = decodeURIComponent(slug).replace(/\.\w{2,5}$/, "").split(/[-_]+/)
        .filter((w) => w && !/^\d+$|^[0-9a-f]{8,}$/i.test(w));
      if (words.length >= 3) return words.join(" ").replace(/^./, (c) => c.toUpperCase());
      return u.hostname.replace(/^www\./, "");
    } catch {
      return "";
    }
  }

  function hostOf(url) {
    try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return ""; }
  }

  const themeName = (folder) => folder || "Inbox";

  /** Forget the session and theme names; links waiting to be saved are kept. */
  function lock() {
    localStorage.removeItem(SESSION_KEY);
    localStorage.removeItem(THEMES_KEY);
  }

  return {
    STATUS_LABEL, GateError, session, unlock, api, lock,
    matchTheme, mergeThemes, cachedThemes, loadThemes, themeName,
    pending, keepPending, dropPending, parseShared, guessLabel, hostOf,
  };
})();
