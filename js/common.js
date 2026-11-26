import { C, SALT } from "./content.js?v=6";

export { C };
export const MAX_SHOTS = 5;
export const GAGE_MS = 10 * 60 * 1000;
export const ACTIVITY_MS = 3 * 60 * 1000;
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
export async function applyShot(be, key, reason) {
  const p = PLAYERS[key];
  const r = await be.txn(`players/${key}/shots`, (cur) => {
    const n = cur || 0;
    if (n >= MAX_SHOTS) return undefined;
    return n + 1;
  });
  if (r.committed) {
    await log(be, p.team, `🥃 ${p.name} boit (${reason}) — ${r.value}/${MAX_SHOTS}`, "shot");
    return { shot: true, count: r.value };
  }
  await setGage(be, key, `plafond atteint, ${reason}`);
  return { shot: false, gage: true };
}
export async function setGage(be, key, reason) {
  const p = PLAYERS[key];
  await be.update({ [`players/${key}/gageUntil`]: be.now() + GAGE_MS });
  await log(be, p.team, `⏳ ${p.name} est hors jeu 10 min (${reason})`, "gage");
}
