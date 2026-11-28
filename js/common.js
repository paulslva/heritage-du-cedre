import { C, SALT } from "./content.js?v=11";

export { C };
export const MAX_SHOTS = 5;
export const GAGE_MS = 4 * 60 * 1000; // pénalité « 4 minutes au bureau du notaire »
export const HINT_GAP_MS = 5 * 60 * 1000;
export const LOCK_EVERY = 5;
export const ACTIVITY_MS = 4 * 60 * 1000;
export const DEPART_GAP_MS = 2 * 60 * 1000;
export const CURSE_MS = 5 * 60 * 1000;
export const AWAY_TOLERANCE_S = 20;
export const TEAM_IDS = ["R", "B", "V"];

export const PLAYERS = {};
for (const t of TEAM_IDS) for (const [k, n] of C.teams[t].players) PLAYERS[k] = { name: n, team: t };

export const $ = (s, el = document) => el.querySelector(s);
export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

export function norm(s) {
  return s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]/g, "");
}
export async function checkAnswer(input, hashes) {
  const data = new TextEncoder().encode(SALT + norm(input));
  const buf = await crypto.subtle.digest("SHA-256", data);
  const hex = [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return hashes.includes(hex);
}

export function gameMs(state, now) {
  if (!state || !state.startedAt) return 0;
  const end = state.pausedAt || now;
  return Math.max(0, end - state.startedAt - (state.pausedTotal || 0));
}
export function fmt(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(r).padStart(2, "0");
}

export async function log(be, team, msg, kind = "info") {
  await be.push("log", { t: be.now(), team: team || null, msg, kind });
}

// Donne un shot ; au-delà du plafond, le shot devient un gage de 10 min.
// owed = true : le shot se boit plus tard, devant le notaire, au bureau.
export async function applyShot(be, key, reason, owed = false) {
  const p = PLAYERS[key];
  const r = await be.txn(`players/${key}/shots`, (cur) => {
    const n = cur || 0;
    if (n >= MAX_SHOTS) return undefined;
    return n + 1;
  });
  if (r.committed) {
    if (owed) await be.txn(`players/${key}/owed`, (c) => (c || 0) + 1);
    await log(be, p.team, `🥃 ${p.name} ${owed ? "doit boire" : "boit"} (${reason}) — ${r.value}/${MAX_SHOTS}`, "shot");
    return { shot: true, count: r.value };
  }
  await setGage(be, key, `plafond atteint, ${reason}`);
  return { shot: false, gage: true };
}
export async function setGage(be, key, reason, n = 1) {
  const p = PLAYERS[key];
  await be.update({ [`players/${key}/gageUntil`]: be.now() + n * GAGE_MS });
  await log(be, p.team, `⏳ ${p.name} reste ${4 * n} min au bureau du notaire (${reason})`, "gage");
}

// ---------- pénalités : le joueur choisit 1 shot ou 4 min, à faire au bureau du notaire ----------
export async function addPenalty(be, team, reason, player = null) {
  await be.push(`teams/${team}/pending`, { reason, player: player || null, t: be.now() });
}
// kind = "shot" | "min". Renvoie false si le shot est impossible (plafond atteint).
export async function choosePenalty(be, team, pid, key, kind, reason) {
  const p = PLAYERS[key];
  if (kind === "shot") {
    const r = await be.txn(`players/${key}/shots`, (cur) => ((cur || 0) >= MAX_SHOTS ? undefined : (cur || 0) + 1));
    if (!r.committed) return false;
    await be.txn(`players/${key}/owed`, (c) => (c || 0) + 1);
  } else {
    await be.txn(`players/${key}/owedMin`, (c) => (c || 0) + 1);
  }
  await be.update({ [`teams/${team}/pending/${pid}`]: null });
  await log(be, team, `⚖️ ${p.name} : ${kind === "shot" ? "1 shot" : "4 min"} au bureau (${reason})`, "shot");
  return true;
}
// Au bureau : le notaire constate que les pénalités de l'équipe sont faites.
export async function settlePenalties(be, tree, team) {
  const upd = {}, done = [];
  for (const [k, n] of C.teams[team].players) {
    const pl = (tree.players && tree.players[k]) || {};
    if (pl.owed) done.push(`${n} ${pl.owed} shot${pl.owed > 1 ? "s" : ""}`);
    if (pl.owedMin) { done.push(`${n} ${4 * pl.owedMin} min`); upd[`players/${k}/gageUntil`] = Math.max(be.now(), pl.gageUntil || 0) + pl.owedMin * GAGE_MS; }
    upd[`players/${k}/owed`] = null; upd[`players/${k}/owedMin`] = null;
  }
  await be.update(upd);
  return done;
}

// ---------- serment des héritiers (ordre de départ) ----------
export function sermentOrder(teams) {
  const res = (t) => (teams && teams[t] && teams[t].serment) || { score: -1, ms: Infinity };
  return [...TEAM_IDS].sort((a, b) => res(b).score - res(a).score || res(a).ms - res(b).ms);
}
// Fixe l'ordre de départ une fois les 3 familles passées (ou tout de suite si force).
export async function tryRank(be, tree, force = false) {
  const s = (tree && tree.state) || {};
  if (s.serment || s.status !== "running") return;
  const teams = (tree && tree.teams) || {};
  if (!force && !TEAM_IDS.every((t) => teams[t] && teams[t].serment)) return;
  const order = sermentOrder(teams);
  const base = gameMs(s, be.now());
  const r = await be.txn("state/serment", (cur) => (cur ? undefined : { order, base }));
  if (r.committed) await log(be, null, `📜 ordre de départ : ${order.map((t, i) => `${i + 1}. ${C.teams[t].name}`).join(", ")}`);
}
export function departAt(state, t) {
  const sm = state && state.serment;
  if (!sm) return null;
  return sm.base + sm.order.indexOf(t) * DEPART_GAP_MS;
}
