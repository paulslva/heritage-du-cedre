import { makeBackend } from "./backend.js";
import { MJ_PIN } from "./config.js";
import { C, $, esc, PLAYERS, TEAM_IDS, MAX_SHOTS, CURSE_MS, AWAY_TOLERANCE_S, gameMs, fmt, log, applyShot, setGage } from "./common.js";

let be, tree = {};
const cSel = {};
const seenLog = new Set();
let firstLog = true;
const st = () => tree.state || {};
const now = () => be.now();
const gms = () => gameMs(st(), now());
const STEP = { goto: "en route", activity: "activité", enigma: "énigme", puce: "cherche la puce", minigame: "mini-jeu", final: "finale : cherche le testament", finalcode: "finale : code", done: "terminé" };

function beep() {
  try {
    const a = new (window.AudioContext || window.webkitAudioContext)();
    const o = a.createOscillator(); o.frequency.value = 880; o.connect(a.destination); o.start(); o.stop(a.currentTime + 0.25);
  } catch {}
  if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
}
function toast(msg) {
  const el = document.createElement("div"); el.className = "toast bad"; el.textContent = msg;
  document.body.appendChild(el); setTimeout(() => el.classList.add("out"), 5000); setTimeout(() => el.remove(), 5600);
}

// ---------- commandes ----------
async function start() {
  const upd = { "state/status": "running", "state/startedAt": now(), "state/pausedTotal": 0, "state/pausedAt": null, "state/ranking": null };
  for (const t of TEAM_IDS) if (!tree.teams || !tree.teams[t]) upd[`teams/${t}`] = { stationIdx: 0, step: "goto", turn: 0 };
  await be.update(upd); await log(be, null, "▶️ partie lancée");
}
async function pause() { if (!st().pausedAt) await be.update({ "state/pausedAt": now() }); }
async function resume() {
  const s = st(); if (!s.pausedAt) return;
  await be.update({ "state/pausedTotal": (s.pausedTotal || 0) + (now() - s.pausedAt), "state/pausedAt": null });
}
async function startDuel(n) { await pause(); await be.update({ "state/duel": { n } }); await log(be, null, `⚔️ duel ${n} lancé`); }
async function endDuel() {
  const n = st().duel.n;
  const win = $("#dWin").value, last = $("#dLast").value;
  if (win && win === last) return alert("Le gagnant et le dernier doivent être différents.");
  if (last) for (const [k] of C.teams[last].players) await applyShot(be, k, `dernier au duel ${n}`);
  if (win && n === 1) { await be.update({ [`teams/${win}/joker`]: true }); await log(be, win, "🃏 gagne le duel 1 et un joker"); }
  if (win && n === 2) {
    const target = $("#dTarget").value, type = $("#dCurse").value;
    await log(be, win, "🏅 gagne le duel 2");
    if (target) await curse(target, type, `envoyée par ${C.teams[win].name}`, true);
  }
  await be.update({ "state/duel": null });
  await resume();
}
async function curse(t, type, why = "envoyée par le notaire", afterPause = false) {
  // La durée court sur le temps de jeu ; si le jeu est en pause, elle démarre à la reprise.
  await be.update({ [`teams/${t}/curse`]: { type, until: gms() + CURSE_MS } });
  await log(be, t, `☠️ malédiction « ${C.curses[type][0]} » ${why}`);
}
async function skip(t) {
  const team = tree.teams[t];
  const order = ["goto", "activity", "enigma", "puce", "minigame"];
  let { stationIdx, step } = team;
  const fr = { ...(team.fragments || {}) };
  if (step === "final") step = "finalcode";
  else if (step === "finalcode" || step === "done") return;
  else {
    const i = order.indexOf(step);
    if (step === "puce") fr[C.teams[t].route[stationIdx]] = true;
    if (i === order.length - 1) { stationIdx++; step = stationIdx >= 4 ? "final" : "goto"; }
    else step = order[i + 1];
  }
  await be.update({ [`teams/${t}/stationIdx`]: stationIdx, [`teams/${t}/step`]: step, [`teams/${t}/fragments`]: fr, ...(step === "activity" ? { [`teams/${t}/activityStart`]: gms() } : {}) });
  await log(be, t, `⏭ le notaire fait passer à l'étape « ${STEP[step]} »`);
}
async function lastTeamDrinks() {
  const ranking = st().ranking || [];
  const last = TEAM_IDS.find((t) => !ranking.includes(t)) || ranking[2];
  if (!last || !confirm(`${C.teams[last].name} boit 1 shot chacun ?`)) return;
  for (const [k] of C.teams[last].players) await applyShot(be, k, "dernière famille");
}

// ---------- rendu ----------
function teamCard(t) {
  const T = tree.teams && tree.teams[t], D = C.teams[t];
  if (!T) return `<div class="card" style="--tc:${D.hex}"><h3>${esc(D.name)}</h3><p class="muted">Pas encore connectée</p></div>`;
  const sid = T.stationIdx < 4 ? D.route[T.stationIdx] : null;
  const awayS = T.away ? Math.round((now() - T.away.since) / 1000) : 0;
  const c = T.curse && gms() < T.curse.until ? T.curse : null;
  const fr = Object.keys(T.fragments || {}).length;
  return `<div class="card tcard" style="--tc:${D.hex}">
    <h3>${esc(D.name)} ${T.rank ? ["", "🏆", "🥈", "🥉"][T.rank] : ""}</h3>
    <p><b>${sid ? `Station ${T.stationIdx + 1}/4 · ${C.stations[sid].name}` : "Finale"}</b> — ${STEP[T.step] || T.step}</p>
    <p class="small">Fragments ${fr}/4 · erreurs ${Object.values(T.wrong || {}).reduce((a, b) => a + b, 0)} · indices ${Object.values(T.hints || {}).reduce((a, b) => a + b, 0)}${T.joker ? " · 🃏 joker" : ""}</p>
    ${c ? `<p class="warn">☠️ ${esc(C.curses[c.type][0])} encore ${fmt(c.until - gms())}</p>` : ""}
    ${awayS > AWAY_TOLERANCE_S ? `<p class="banner curse">🚨 hors appli depuis ${awayS} s</p>` : awayS > 0 ? `<p class="small muted">sorti de l'appli (${awayS} s)</p>` : ""}
    <div class="row"><select data-ctype="${t}">${Object.entries(C.curses).map(([k, v]) => `<option value="${k}" ${cSel[t] === k ? "selected" : ""}>${esc(v[0])}</option>`).join("")}</select>
      <button class="btn small" data-curse="${t}">Maudire</button></div>
    <div class="row"><button class="btn ghost small" data-skip="${t}">Étape suivante</button><button class="btn ghost small" data-joker="${t}">+ joker</button></div>
  </div>`;
}
function playersTable() {
  return `<table class="ptable"><tr><th>Joueur</th><th>Shots</th><th></th></tr>${TEAM_IDS.map((t) => C.teams[t].players.map(([k, n]) => {
    const p = (tree.players && tree.players[k]) || {};
    const g = p.gageUntil && p.gageUntil > now() ? p.gageUntil - now() : 0;
    return `<tr style="--tc:${C.teams[t].hex}"><td class="pn">${esc(n)}</td><td><b>${p.shots || 0}</b>/${MAX_SHOTS}${g ? ` <span class="warn">⏳ ${fmt(g)}</span>` : ""}</td>
      <td class="acts"><button data-shot="${k}">+1</button><button data-unshot="${k}">−1</button><button data-gage="${k}">${g ? "Lever gage" : "Gage"}</button></td></tr>`;
  }).join("")).join("")}</table>`;
}
function duelPanel() {
  const d = st().duel;
  if (!d) return `<div class="row"><button class="btn" id="duel1">Lancer duel 1 · blind test</button><button class="btn" id="duel2">Lancer duel 2 · notaire pressé</button></div>`;
  const opts = `<option value="">—</option>` + TEAM_IDS.map((t) => `<option value="${t}">${esc(C.teams[t].name)}</option>`).join("");
  return `<div class="card duelcard"><h3>⚔️ Duel ${d.n} en cours (chrono en pause)</h3>
    ${d.n === 1 ? `<p>Blind test : 4 à 6 extraits de 10 s. La première équipe qui crie titre + artiste marque 1 point. Gagnant : un joker (indice gratuit).</p>`
      : `<p>Première équipe à 3 ou 4 points. Une mauvaise réponse passe la main. Gagnant : maudit l'équipe de son choix.</p>
         <ol class="qs">${C.duel2.map(([q, a]) => `<li>${esc(q)} <b>${esc(a)}</b></li>`).join("")}</ol>`}
    <label>Gagnant <select id="dWin">${opts}</select></label>
    <label>Dernier (boit 1 shot chacun) <select id="dLast">${opts}</select></label>
    ${d.n === 2 ? `<label>Malédiction <select id="dCurse">${Object.entries(C.curses).map(([k, v]) => `<option value="${k}">${esc(v[0])}</option>`).join("")}</select></label>
      <label>Sur <select id="dTarget">${opts}</select></label>` : ""}
    <button class="btn" id="dEnd">Valider et reprendre la partie</button></div>`;
}
function logPanel() {
  const entries = Object.entries(tree.log || {}).sort((a, b) => b[1].t - a[1].t).slice(0, 60);
  return entries.map(([, e]) => `<li class="${e.kind}" ${e.team ? `style="--tc:${C.teams[e.team].hex}"` : ""}><span>${new Date(e.t).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })}</span> ${e.team ? `<b>${esc(C.teams[e.team].color)}</b> ` : ""}${esc(e.msg)}</li>`).join("");
}

let duelKey = "";
function render() {
  const s = st();
  $("#status").innerHTML = `<span class="clock" id="clock">${fmt(gms())}</span>
    <span>${s.status === "running" ? (s.pausedAt ? "⏸ en pause" : "▶️ en cours") : s.status === "ended" ? "terminée" : "pas lancée"}${be.mode === "local" ? " · mode démo" : ""}</span>
    ${s.status !== "running" ? `<button class="btn" id="start">Lancer la partie</button>` : s.pausedAt && !s.duel ? `<button class="btn" id="resume">Reprendre</button>` : !s.duel ? `<button class="btn ghost" id="pause">Pause</button>` : ""}`;
  $("#teams").innerHTML = TEAM_IDS.map(teamCard).join("");
  $("#players").innerHTML = playersTable();
  $("#log").innerHTML = logPanel();
  const dk = JSON.stringify(s.duel || null);
  if (dk !== duelKey) { duelKey = dk; $("#duel").innerHTML = duelPanel(); bindDuel(); }
  const rk = s.ranking || [];
  $("#final").innerHTML = `<p>${rk.length ? rk.map((t, i) => `${i + 1}. ${esc(C.teams[t].name)}`).join(" · ") : "Aucune famille n'a encore ouvert le testament."}</p>`;
  bind();
}
function bind() {
  const on = (sel, fn) => { const el = $(sel); if (el) el.onclick = fn; };
  on("#start", start); on("#pause", pause); on("#resume", resume);
  document.querySelectorAll("[data-curse]").forEach((b) => b.onclick = () => curse(b.dataset.curse, document.querySelector(`[data-ctype="${b.dataset.curse}"]`).value));
  document.querySelectorAll("[data-ctype]").forEach((s) => s.onchange = () => { cSel[s.dataset.ctype] = s.value; });
  document.querySelectorAll("[data-skip]").forEach((b) => b.onclick = () => confirm("Faire passer cette équipe à l'étape suivante ?") && skip(b.dataset.skip));
  document.querySelectorAll("[data-joker]").forEach((b) => b.onclick = () => be.update({ [`teams/${b.dataset.joker}/joker`]: true }));
  document.querySelectorAll("[data-shot]").forEach((b) => b.onclick = () => applyShot(be, b.dataset.shot, "décision du notaire"));
  document.querySelectorAll("[data-unshot]").forEach((b) => b.onclick = () => be.txn(`players/${b.dataset.unshot}/shots`, (c) => Math.max(0, (c || 0) - 1)));
  document.querySelectorAll("[data-gage]").forEach((b) => b.onclick = () => {
    const k = b.dataset.gage, p = (tree.players && tree.players[k]) || {};
    if (p.gageUntil && p.gageUntil > now()) be.update({ [`players/${k}/gageUntil`]: null });
    else setGage(be, k, "décision du notaire");
  });
}
function bindDuel() {
  const on = (sel, fn) => { const el = $(sel); if (el) el.onclick = fn; };
  on("#duel1", () => startDuel(1)); on("#duel2", () => startDuel(2)); on("#dEnd", endDuel);
}
function checkAlerts() {
  for (const [id, e] of Object.entries(tree.log || {})) {
    if (seenLog.has(id)) continue;
    seenLog.add(id);
    if (!firstLog && e.kind === "away") { toast(e.msg); beep(); }
  }
  firstLog = false;
}

function setupStatic() {
  $("#endBtn").onclick = async () => { if (confirm("Terminer la partie ?")) { await be.update({ "state/status": "ended" }); await log(be, null, "🏁 partie terminée"); } };
  $("#lastBtn").onclick = lastTeamDrinks;
  $("#resetBtn").onclick = async () => { if (confirm("Tout effacer (équipes, shots, journal) ?") && confirm("Vraiment ?")) await be.reset(); };
  $("#testament").textContent = C.testament;
  $("#links").innerHTML = TEAM_IDS.map((t) => `<b style="color:${C.teams[t].hex}">${esc(C.teams[t].name)}</b> : ${C.teams[t].route.map((s) => C.stations[s].name).join(" → ")}`).join("<br>");
}

(async function main() {
  if (localStorage.getItem("hdc-mj") !== MJ_PIN) {
    const p = prompt("Code du maître du jeu :");
    if (p !== MJ_PIN) { document.body.innerHTML = "<p class='center'>Accès refusé.</p>"; return; }
    localStorage.setItem("hdc-mj", p);
  }
  be = await makeBackend();
  setupStatic();
  be.onTree((t) => { tree = t || {}; checkAlerts(); render(); });
  setInterval(() => { const c = $("#clock"); if (c) c.textContent = fmt(gms()); $("#teams").innerHTML = TEAM_IDS.map(teamCard).join(""); bind(); }, 1000);
})();
