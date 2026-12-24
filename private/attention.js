// Draws "A Weekly Measure of Attention" from the gate's GET /attention.
function drawAttention(root, data) {
  const NS = "http://www.w3.org/2000/svg";
  const { weeks, topics } = data;
  const el = (tag, attrs = {}, text) => {
    const n = document.createElementNS(NS, tag);
    for (const k in attrs) n.setAttribute(k, attrs[k]);
    if (text != null) n.textContent = text;
    return n;
  };
  const h = (tag, text, cls) => { const n = document.createElement(tag); if (text != null) n.textContent = text; if (cls) n.className = cls; return n; };
  const fmt = (iso, o) => new Date(iso + "T00:00:00Z").toLocaleDateString("en-US", { timeZone: "UTC", ...o });
  const day = (iso) => fmt(iso, { month: "short", day: "numeric", year: "numeric" });
  const num = (v) => (v === null ? "–" : v.toLocaleString("en-US"));
  const key = (i) => { const k = h("i"); k.style.borderColor = `var(--s${i})`; return k; };

  // The scaled view: 100 = the topic's average week over a fixed year, so past values never shift.
  const BASE = { from: "2025-12-22", to: "2026-12-20" };
  for (const t of topics) {
    const year = t.posts.filter((v, i) => v !== null && weeks[i] <= BASE.to);
    const mean = year.reduce((sum, v) => sum + v, 0) / year.length;
    t.index = t.posts.map((v) => (v === null ? null : Math.round((100 * v) / mean)));
  }
  let view = "posts";

  const lastDay = new Date(Date.parse(weeks[weeks.length - 1]) + 6 * 864e5).toISOString().slice(0, 10);
  const note = () => {
    root.querySelector(".att-note").textContent = (view === "index"
      ? `100 = each topic's average week, ${day(BASE.from)} to ${day(BASE.to)}. 200 means twice as many posts as average. `
      : "Weekly count of posts. Each topic's level depends on its search terms, so compare changes, not levels. ") +
      `Based on English-language posts matching a fixed keyword search, excluding reposts. Weeks run Monday to Sunday (UTC). Measures attention, not opinion. Not affiliated with X. Data through ${day(lastDay)}.`;
  };
  const legend = root.querySelector(".att-legend");
  legend.replaceChildren();
  topics.forEach((t, i) => { const s = h("span"); s.append(key(i), t.name); legend.append(s); });

  const fillTable = () => {
    const table = h("table"), head = h("tr"), body = h("tbody"), thead = h("thead");
    ["Week of", ...topics.map((t) => t.name)].forEach((c) => { const th = h("th", c); th.scope = "col"; head.append(th); });
    thead.append(head);
    for (let w = weeks.length - 1; w >= 0; w--) { const tr = h("tr"); tr.append(h("td", day(weeks[w])), ...topics.map((t) => h("td", num(t[view][w])))); body.append(tr); }
    table.append(thead, body);
    root.querySelector(".att-table").replaceChildren(table);
  };

  const plot = root.querySelector(".att-plot");
  let sel = null;
  function draw() {
    const W = plot.clientWidth, H = W < 480 ? 230 : 270, L = 40, R = 12, T = 12, B = 24;
    const top = Math.max(view === "index" ? 100 : 1000, ...topics.flatMap((t) => t[view]));
    const pow = 10 ** Math.floor(Math.log10(top / 4)), step = [1, 2, 5, 10].map((m) => m * pow).find((s) => top / s <= 5);
    const max = Math.ceil(top / step) * step;
    const x = (i) => L + (i / (weeks.length - 1)) * (W - L - R), y = (v) => T + (1 - v / max) * (H - T - B);
    const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, height: H, tabindex: 0, role: "img",
      "aria-label": `Line chart of weekly posts on X about ${topics.map((t) => t.name).join(", ")}${view === "index" ? ", where 100 is each topic's average week" : ""}. Use the left and right arrow keys to read values, or open the table below.` });
    for (let v = 0; v <= max; v += step) {
      svg.append(el("line", { x1: L, x2: W - R, y1: y(v), y2: y(v), stroke: "#e8e8e8" }));
      svg.append(el("text", { x: L - 8, y: y(v) + 4, "text-anchor": "end" }, view === "index" ? v : v && `${v / 1000}k`));
    }
    if (view === "index") svg.append(el("line", { x1: L, x2: W - R, y1: y(100), y2: y(100), stroke: "#666", "stroke-width": 1.5, "stroke-dasharray": "6 4" }));
    // Label month starts, thinned so they never collide.
    const starts = weeks.map((d, i) => i).filter((i) => i && weeks[i].slice(0, 7) !== weeks[i - 1].slice(0, 7));
    const every = Math.ceil(starts.length / Math.floor((W - L - R) / 62));
    starts.filter((_, n) => n % every === 0).forEach((i) => {
      const jan = weeks[i].slice(5, 7) === "01";
      svg.append(el("text", { x: Math.min(x(i), W - R - 12), y: H - 6, "text-anchor": "middle" }, fmt(weeks[i], jan ? { month: "short", year: "numeric" } : { month: "short" })));
    });
    topics.forEach((t, s) => svg.append(el("path", { d: t[view].map((v, i) => (v === null ? "" : `${i && t[view][i - 1] !== null ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`)).join(""), fill: "none", style: `stroke:var(--s${s})`, "stroke-width": 2, "stroke-linejoin": "round", "stroke-linecap": "round" })));
    const marks = el("g"); svg.append(marks);
    const tip = h("div", null, "att-tip"); tip.hidden = true;
    const show = (i) => {
      sel = i; marks.replaceChildren(); tip.replaceChildren();
      const at = i ?? weeks.length - 1;
      if (i != null) marks.append(el("line", { x1: x(i), x2: x(i), y1: T, y2: H - B, stroke: "#999" }));
      topics.forEach((t, s) => t[view][at] !== null && marks.append(el("circle", { cx: x(at), cy: y(t[view][at]), r: 4, style: `fill:var(--s${s})`, stroke: "#fff", "stroke-width": 2 })));
      tip.hidden = i == null;
      if (i == null) return;
      tip.append(h("div", `Week of ${day(weeks[i])}`));
      topics.forEach((t, s) => { const r = h("div"); r.append(key(s), h("b", num(t[view][i])), t.name); tip.append(r); });
      const w = tip.offsetWidth;
      tip.style.left = `${Math.max(0, Math.min(W - w, x(i) > W / 2 ? x(i) - w - 12 : x(i) + 12))}px`;
    };
    const near = (e) => { const b = svg.getBoundingClientRect(); return Math.max(0, Math.min(weeks.length - 1, Math.round(((e.clientX - b.left - L) / (W - L - R)) * (weeks.length - 1)))); };
    svg.addEventListener("pointermove", (e) => show(near(e)));
    svg.addEventListener("pointerdown", (e) => show(near(e)));
    svg.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse") show(null); });
    svg.addEventListener("blur", () => show(null));
    svg.addEventListener("keydown", (e) => {
      const d = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
      if (e.key === "Escape") show(null);
      if (d) { e.preventDefault(); show(Math.max(0, Math.min(weeks.length - 1, (sel ?? weeks.length - (d < 0 ? 0 : 1)) + d))); }
    });
    plot.replaceChildren(svg, tip);
    show(sel);
  }
  const buttons = root.querySelectorAll("[data-view]");
  const setView = (v) => {
    view = v;
    buttons.forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.view === v)));
    note(); fillTable(); draw();
  };
  buttons.forEach((b) => { b.onclick = () => setView(b.dataset.view); });
  setView("posts");
  let width = plot.clientWidth;
  root.attentionResize?.disconnect();
  root.attentionResize = new ResizeObserver(() => { if (plot.clientWidth !== width) { width = plot.clientWidth; draw(); } });
  root.attentionResize.observe(plot);
}
