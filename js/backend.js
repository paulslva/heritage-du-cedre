// Stockage partagé : Firebase Realtime Database en vrai, localStorage en mode démo (?local=1).
import { FIREBASE_CONFIG } from "./config.js?v=10";

const ROOT = "hdc";
const FB = "https://www.gstatic.com/firebasejs/10.12.2/";

function setPath(obj, parts, val) {
  let o = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (typeof o[parts[i]] !== "object" || o[parts[i]] === null) o[parts[i]] = {};
    o = o[parts[i]];
  }
  const k = parts[parts.length - 1];
  if (val === null || val === undefined) delete o[k];
  else o[k] = val;
}
function getPath(obj, parts) {
  let o = obj;
  for (const p of parts) { if (o == null) return undefined; o = o[p]; }
  return o;
}
const clone = (x) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));

class LocalBackend {
  constructor() {
    this.key = "hdc-local-db";
    this.listeners = [];
    this.mode = "local";
    window.addEventListener("storage", (e) => { if (e.key === this.key) this.emit(); });
  }
  async init() {}
  read() { try { return JSON.parse(localStorage.getItem(this.key)) || {}; } catch { return {}; } }
  write(t) { localStorage.setItem(this.key, JSON.stringify(t)); this.emit(); }
  emit() { const t = this.read(); this.listeners.forEach((cb) => cb(t)); }
  onTree(cb) { this.listeners.push(cb); cb(this.read()); }
  now() { return Date.now(); }
  async update(paths) {
    const t = this.read();
    for (const [p, v] of Object.entries(paths)) setPath(t, p.split("/"), clone(v));
    this.write(t);
  }
  async txn(path, fn) {
    const t = this.read();
    const parts = path.split("/");
    const next = fn(clone(getPath(t, parts)));
    if (next === undefined) return { committed: false };
    setPath(t, parts, next);
    this.write(t);
    return { committed: true, value: next };
  }
  async push(path, val) {
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    await this.update({ [`${path}/${id}`]: val });
  }
  async reset() { this.write({}); }
}

class FirebaseBackend {
  constructor() { this.mode = "firebase"; this.offset = 0; }
  async init() {
    const app = await import(FB + "firebase-app.js");
    const db = await import(FB + "firebase-database.js");
    this.f = db;
    this.db = db.getDatabase(app.initializeApp(FIREBASE_CONFIG));
    db.onValue(db.ref(this.db, ".info/serverTimeOffset"), (s) => { this.offset = s.val() || 0; });
  }
  onTree(cb) { this.f.onValue(this.f.ref(this.db, ROOT), (s) => cb(s.val() || {})); }
  now() { return Date.now() + this.offset; }
  async update(paths) {
    const p = {};
    for (const [k, v] of Object.entries(paths)) p[k] = v === undefined ? null : v;
    await this.f.update(this.f.ref(this.db, ROOT), p);
  }
  async txn(path, fn) {
    const r = await this.f.runTransaction(this.f.ref(this.db, `${ROOT}/${path}`), (cur) => fn(cur === null ? undefined : cur));
    return { committed: r.committed, value: r.snapshot.val() };
  }
  async push(path, val) { await this.f.push(this.f.ref(this.db, `${ROOT}/${path}`), val); }
  async reset() { await this.f.set(this.f.ref(this.db, ROOT), null); }
}

export async function makeBackend() {
  const local = new URLSearchParams(location.search).has("local") || !FIREBASE_CONFIG;
  const b = local ? new LocalBackend() : new FirebaseBackend();
  await b.init();
  return b;
}
