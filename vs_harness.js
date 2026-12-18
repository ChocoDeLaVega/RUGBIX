// Banc d'essai « deux joueurs » : plusieurs navigateurs partagent un faux Firestore (écoute en temps réel comprise).
const fs = require("fs");
const dir = "/home/claude/rugbix5/";

// ---------- Faux Firestore côté Node ----------
const clone = o => JSON.parse(JSON.stringify(o));
function deepMerge(t, s) {
  Object.keys(s).forEach(k => {
    if (s[k] && typeof s[k] === "object" && !Array.isArray(s[k]) && t[k] && typeof t[k] === "object" && !Array.isArray(t[k])) deepMerge(t[k], s[k]);
    else t[k] = s[k];
  });
  return t;
}
function stamp(v) {
  if (Array.isArray(v)) return v.map(stamp);
  if (v && typeof v === "object") { if (v.__sentinel === "ts") return { __ts: Date.now() }; const o = {}; Object.keys(v).forEach(k => { o[k] = stamp(v[k]); }); return o; }
  return v;
}

class Backend {
  constructor() { this.docs = new Map(); this.listeners = []; this.writes = 0; this.deny = new Set(); }
  match(spec, path) {
    const parent = path.split("/").slice(0, -1).join("/");
    if (parent !== spec.path) return false;
    const d = this.docs.get(path);
    return (spec.filters || []).every(([f, op, v]) => op === "==" ? d[f] === v : (op === "array-contains" ? Array.isArray(d[f]) && d[f].includes(v) : true));
  }
  queryDocs(spec) { return [...this.docs.keys()].filter(p => this.match(spec, p)).map(p => ({ id: p.split("/").pop(), data: clone(this.docs.get(p)) })); }
  snapshotFor(spec) {
    if (spec.type === "doc") return this.docs.has(spec.path) ? { exists: true, id: spec.path.split("/").pop(), data: clone(this.docs.get(spec.path)) } : { exists: false, id: spec.path.split("/").pop() };
    return { docs: this.queryDocs(spec) };
  }
  async push(l) {
    try { await l.page.evaluate((id, snap) => window.__fsPush(id, snap), l.id, this.snapshotFor(l.spec)); }
    catch (e) { this.listeners = this.listeners.filter(x => x !== l); }
  }
  notify(path) {
    const parent = path.split("/").slice(0, -1).join("/");
    this.listeners.slice().forEach(l => {
      if ((l.spec.type === "doc" && l.spec.path === path) || (l.spec.type === "query" && l.spec.path === parent)) this.push(l);
    });
  }
  async handle(page, op, p) {
    switch (op) {
      case "get": return this.snapshotFor({ type: "doc", path: p.path });
      case "set": {
        if (this.deny.has(p.path.split("/")[0] + ":write")) return { __error: "permission-denied" };
        const data = stamp(p.data);
        if (p.merge && this.docs.has(p.path)) deepMerge(this.docs.get(p.path), data); else this.docs.set(p.path, data);
        this.writes++; this.notify(p.path); return true;
      }
      case "update": {
        if (!this.docs.has(p.path)) throw new Error("NOT_FOUND: " + p.path);
        Object.assign(this.docs.get(p.path), stamp(p.data));
        this.writes++; this.notify(p.path); return true;
      }
      case "delete": this.docs.delete(p.path); this.notify(p.path); return true;
      case "add": { const id = "auto" + (++this.writes); this.docs.set(p.path + "/" + id, stamp(p.data)); this.notify(p.path + "/" + id); return id; }
      case "queryGet": return this.snapshotFor({ type: "query", path: p.path, filters: p.filters });
      case "listen": {
        if (this.deny.has(p.spec.path.split("/")[0] + ":read")) { setTimeout(() => page.evaluate(id => window.__fsErr(id, { code: "permission-denied", message: "Missing or insufficient permissions." }), p.id).catch(() => {}), 0); return true; }
        const l = { page, id: p.id, spec: p.spec }; this.listeners.push(l); setTimeout(() => this.push(l), 0); return true;
      }
      case "unlisten": this.listeners = this.listeners.filter(l => !(l.page === page && l.id === p.id)); return true;
      default: throw new Error("op inconnue " + op);
    }
  }
}

// ---------- Faux Firestore côté page ----------
const pageStub = `
(function () {
  const cbs = {}; let seq = 0;
  const dec = v => { if (Array.isArray(v)) return v.map(dec); if (v && typeof v === "object") { if ("__ts" in v) { const ms = v.__ts; return { toMillis: () => ms, seconds: Math.floor(ms / 1000) }; } const o = {}; Object.keys(v).forEach(k => { o[k] = dec(v[k]); }); return o; } return v; };
  const enc = v => JSON.parse(JSON.stringify(v));
  const docSnap = (s) => ({ exists: s.exists, id: s.id, data: () => (s.exists ? dec(s.data) : undefined) });
  const querySnap = (s) => { const docs = s.docs.map(d => ({ id: d.id, data: () => dec(d.data) })); return { docs, size: docs.length, empty: !docs.length, forEach: fn => docs.forEach(fn), docChanges: () => docs.map(d => ({ type: "added", doc: d })) }; };
  window.__fsErr = (id, e) => { const x = cbs[id]; if (x && x.err) x.err(e); };
  window.__fsPush = (id, s) => { const e = cbs[id]; if (e) e.cb(e.type === "doc" ? docSnap(s) : querySnap(s)); };
  function listen(spec, cb, err) { const id = "l" + (++seq); cbs[id] = { cb, err, type: spec.type }; window.__fs("listen", { id, spec }); return () => { delete cbs[id]; window.__fs("unlisten", { id }); }; }
  const mkDoc = path => ({ id: path.split("/").pop(), path,
    get: async () => docSnap(await window.__fs("get", { path })),
    set: async (data, o) => { const r = await window.__fs("set", { path, data: enc(data), merge: !!(o && o.merge) }); if (r && r.__error) throw Object.assign(new Error("Missing or insufficient permissions."), { code: r.__error }); },
    update: async data => { await window.__fs("update", { path, data: enc(data) }); },
    delete: async () => { await window.__fs("delete", { path }); },
    onSnapshot: (cb, err) => listen({ type: "doc", path }, cb, err),
    collection: n => mkCol(path + "/" + n) });
  const mkCol = (path, filters = []) => { const c = { path,
    doc: id => mkDoc(path + "/" + id),
    add: async data => { const id = await window.__fs("add", { path, data: enc(data) }); return mkDoc(path + "/" + id); },
    where: (f, op, v) => mkCol(path, [...filters, [f, op, v]]), orderBy: () => c, limit: () => c,
    get: async () => querySnap(await window.__fs("queryGet", { path, filters })),
    onSnapshot: (cb, err) => listen({ type: "query", path, filters }, cb, err) }; return c; };
  window.__authCb = null;
  window.firebase = { initializeApp() {}, auth: Object.assign(() => ({ onAuthStateChanged: cb => { window.__authCb = cb; }, setPersistence: async () => {}, signOut: async () => {} }), { Auth: { Persistence: { SESSION: "session" } } }),
    firestore: Object.assign(() => ({ collection: n => mkCol(n) }), { FieldValue: { serverTimestamp: () => ({ __sentinel: "ts" }) } }) };
})();`;

function buildPage() {
  let html = fs.readFileSync(dir + "index.html", "utf8");
  const inlineInit = html.match(/<script>\s*(const firebaseConfig[\s\S]*?)<\/script>/)[1];
  html = html.replace(/<script[\s\S]*?<\/script>/g, "");
  fs.writeFileSync(dir + "index_vs.html", html.replace("</body>", `<script>${pageStub}</script><script>${inlineInit}</script><script src="data.js"></script><script src="photos.js"></script><script src="script.js"></script></body>`));
}

const FAST = { HB_MS: 300, STALE_MS: 1500, EXPIRE_MS: 6000, START_DELAY_MS: 500, DELAY_SCALE: 0.02, PRESENCE_FRESH_MS: 60000 };

async function launch() {
  buildPage();
  const pw = require("module").createRequire("/tmp/pw/package.json");
  const chromium = pw("@sparticuz/chromium").default || pw("@sparticuz/chromium");
  const puppeteer = pw("puppeteer-core");
  const browser = await puppeteer.launch({ executablePath: await chromium.executablePath(), args: [...chromium.args, "--allow-file-access-from-files"], headless: "shell" });
  const backend = new Backend();
  const errors = [];
  const wait = ms => new Promise(r => setTimeout(r, ms));
  async function waitFor(page, fn, timeout = 8000, arg) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) { try { if (await page.evaluate(fn, arg)) return true; } catch (e) { /* page en cours de chargement */ } await wait(120); }
    return false;
  }
  // Ouvre un joueur : page + connexion + composition complète (Compo Type)
  async function client(name, uid, cfg = {}, opts = {}) {
    if (!backend.docs.has("users/" + uid)) backend.docs.set("users/" + uid, { coins: 500, collection: {}, equipe: {}, banc: "5-3" });
    const page = await browser.newPage();
    await page.exposeFunction("__fs", (op, p) => backend.handle(page, op, p));
    await page.evaluateOnNewDocument((c, n, skew) => { window.__VERSUS_CFG = c; window.__who = n; if (skew) { const R = Date.now.bind(Date); Date.now = () => R() + skew; } }, { ...FAST, ...cfg }, name, opts.clockSkewMs || 0);
    page.on("pageerror", e => errors.push(`${name}: ${e.message}`));
    await page.setViewport({ width: 1280, height: 1000 });
    await page.goto("file://" + dir + "index_vs.html");
    await page.evaluate(u => window.__authCb(u), { uid, email: opts.email || (name.toLowerCase() + "@test.fr"), displayName: name });
    await waitFor(page, () => typeof coins === "number" && document.getElementById("coins-display") && document.getElementById("coins-display").textContent !== "", 6000);
    await wait(300);
    if (opts.compose !== false) {
      await page.evaluate(() => { collection = {}; PLAYERS.forEach(p => { collection[getCardKey(p)] = { count: 1, lockedCount: 0, obtainedAt: 1 }; }); doCompoType(); saveToFirebase(); });
      await wait(200);
    }
    return page;
  }
  const openVersus = async page => { await page.click('[data-tab="match"]'); await wait(150); await page.click('.match-subtab[data-sub="versus"]'); await wait(300); };
  return { browser, backend, errors, wait, waitFor, client, openVersus, FAST };
}
module.exports = { launch };
