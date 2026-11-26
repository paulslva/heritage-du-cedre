import { makeBackend } from "./backend.js?v=8";
import { MJ_PIN_HASH, MJ_GUIDE } from "./content.js?v=8";
import { C, $, esc, PLAYERS, TEAM_IDS, MAX_SHOTS, CURSE_MS, AWAY_TOLERANCE_S, gameMs, fmt, log, applyShot, setGage, tryRank, departAt } from "./common.js?v=8";

let be, tree = {};
const cSel = {};
const seenLog = new Set();
let firstLog = true;
const st = () => tree.state || {};
const now = () => be.now();
const gms = () => gameMs(st(), now());
const STEP = { serment: "serment / attend son départ", bureau: "au bureau, choisit", activity: "activité au bureau", await: "au bureau, à valider", goto: "va chercher l'enveloppe", enigma: "énigme", puce: "cherche la puce", minigame: "mini-jeu", bureaufinal: "au bureau avant la finale, à valider", final: "finale : cherche le testament", finalcode: "finale : code", done: "terminé" };
const NEW_TEAM = { stationIdx: 0, step: "serment", turn: 0 };
const KIT = { gouteur: "9 petits pots (3 par couleur) et le foulard.", portrait: "Feuilles et feutre.", somnambule: "Le foulard et 1 objet à poser dans l'entrée ou la pièce voisine.", echanges: "1 balle de ping-pong, rebond sur ta table." };
const owedOf = (k) => (tree.players && tree.players[k] && tree.players[k].owed) || 0;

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
  for (const t of TEAM_IDS) upd[`teams/${t}`] = NEW_TEAM;
  upd["state/serment"] = null;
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
  const order = ["bureau", "activity", "await", "goto", "enigma", "puce", "minigame"];
  let { stationIdx, step } = team;
  const fr = { ...(team.fragments || {}) };
  if (step === "serment") step = "bureau";
  else if (step === "bureaufinal") step = "final";
  else if (step === "final") step = "finalcode";
  else if (step === "finalcode" || step === "done") return;
  else {
    const i = order.indexOf(step);
    if (step === "puce") fr[C.teams[t].route[stationIdx]] = true;
    if (i === order.length - 1) { stationIdx++; step = stationIdx >= 4 ? "bureaufinal" : "bureau"; }
    else step = order[i + 1];
  }
  await be.update({ [`teams/${t}/stationIdx`]: stationIdx, [`teams/${t}/step`]: step, [`teams/${t}/fragments`]: fr, ...(step === "activity" ? { [`teams/${t}/activityStart`]: gms() } : {}) });
  await log(be, t, `⏭ le notaire fait passer à l'étape « ${STEP[step]} »`);
}
async function validatePassage(t) {
  const T = tree.teams[t]; if (!T) return;
  const upd = {};
  const drunk = C.teams[t].players.filter(([k]) => owedOf(k) > 0).map(([k, n]) => `${n} ×${owedOf(k)}`);
  for (const [k] of C.teams[t].players) upd[`players/${k}/owed`] = null;
  if (T.step === "await") upd[`teams/${t}/step`] = "goto";
  if (T.step === "bureaufinal") upd[`teams/${t}/step`] = "final";
  await be.update(upd);
  await log(be, t, `✅ passage validé par le notaire${drunk.length ? ` (bu : ${drunk.join(", ")})` : ""}`);
}
async function clearOwed(t) {
  const upd = {};
  for (const [k] of C.teams[t].players) upd[`players/${k}/owed`] = null;
  await be.update(upd);
  await log(be, t, "🥃 shots bus devant le notaire");
}
// Lance les équipes dont l'heure de départ est passée (au cas où le téléphone du capitaine dort).
async function autoDepart() {
  const s = st(); if (s.status !== "running" || s.pausedAt || !s.serment) return;
  for (const t of TEAM_IDS) {
    const T = tree.teams && tree.teams[t];
    if (!T || T.step !== "serment") continue;
    const at = departAt(s, t);
    if (at !== null && gms() >= at) await be.txn(`teams/${t}`, (c) => (c && c.step === "serment" ? { ...c, step: "bureau" } : undefined));
  }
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
  const owed = D.players.filter(([k]) => owedOf(k) > 0);
  const owedTxt = owed.map(([k, n]) => `${esc(n)} ×${owedOf(k)}`).join(", ");
  const res = { ok: "activité réussie", ko: "activité ratée", skip: "activité passée en buvant" }[T.actResult] || "";
  const dep = T.step === "serment" ? departAt(st(), t) : null;
  const desk = T.step === "await" || T.step === "bureaufinal"
    ? `<div class="banner call"><span>🛎 Au bureau${T.step === "await" && res ? ` : ${res}` : " avant la finale"}. ${owed.length ? `À boire : <b>${owedTxt}</b>` : "Rien à boire."}</span>
        <button class="btn small" data-validate="${t}">${owed.length ? "Shots bus, valider le passage" : "Valider le passage"}</button></div>`
    : owed.length ? `<p class="small">🥃 à boire au prochain passage : ${owedTxt} <button class="btn ghost small" data-drunk="${t}">Bus maintenant</button></p>` : "";
  return `<div class="card tcard" style="--tc:${D.hex}">
    <h3>${esc(D.name)} ${T.rank ? ["", "🏆", "🥈", "🥉"][T.rank] : ""}</h3>
    <p><b>${sid ? `Station ${T.stationIdx + 1}/4 · ${C.stations[sid].name}` : "Finale"}</b> — ${STEP[T.step] || T.step}</p>
    ${T.serment ? `<p class="small">Serment : ${T.serment.score}/5 en ${fmt(T.serment.ms)}${dep !== null ? ` · départ dans <b class="cd" data-to="${dep}"></b>` : ""}</p>` : T.step === "serment" ? `<p class="small muted">Serment pas encore prêté${dep !== null ? ` · départ dans <b class="cd" data-to="${dep}"></b>` : ""}</p>` : ""}
    ${desk}
    <p class="small">Fragments ${fr}/4 · erreurs ${Object.values(T.wrong || {}).reduce((a, b) => a + b, 0)} · indices ${Object.values(T.hints || {}).reduce((a, b) => a + b, 0)}${T.joker ? " · 🃏 joker" : ""}</p>
    ${c ? `<p class="warn">☠️ ${esc(C.curses[c.type][0])} encore <b class="cd" data-to="${c.until}"></b></p>` : ""}
    ${T.call ? `<div class="banner call">📞 Appelle André (${esc(T.call.where)}) <button class="btn small" data-callok="${t}">C'est réglé</button></div>` : ""}
    ${awayS > AWAY_TOLERANCE_S ? `<p class="banner curse">🚨 hors appli depuis <b class="cdup" data-from="${T.away.since}"></b> s</p>` : awayS > 0 ? `<p class="small muted">sorti de l'appli (<span class="cdup" data-from="${T.away.since}"></span> s)</p>` : ""}
    <div class="row"><select data-ctype="${t}">${Object.entries(C.curses).map(([k, v]) => `<option value="${k}" ${cSel[t] === k ? "selected" : ""}>${esc(v[0])}</option>`).join("")}</select>
      <button class="btn small" data-curse="${t}">Maudire</button></div>
    <div class="row"><button class="btn ghost small" data-skip="${t}">Étape suivante</button><button class="btn ghost small" data-joker="${t}">+ joker</button></div>
  </div>`;
}
function playersTable() {
  return `<table class="ptable"><tr><th>Joueur</th><th>Shots</th><th>À boire</th><th></th></tr>${TEAM_IDS.map((t) => C.teams[t].players.map(([k, n]) => {
    const p = (tree.players && tree.players[k]) || {};
    const g = p.gageUntil && p.gageUntil > now() ? p.gageUntil - now() : 0;
    return `<tr style="--tc:${C.teams[t].hex}"><td class="pn">${esc(n)}</td><td><b>${p.shots || 0}</b>/${MAX_SHOTS}${g ? ` <span class="warn">⏳ ${fmt(g)}</span>` : ""}</td><td>${p.owed ? `<b>${p.owed}</b>` : ""}</td>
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

// Ne redessine les cartes que si elles ont changé, pour ne pas « voler » un appui sur un bouton.
let teamsHtml = "";
function renderTeams(rebind) {
  const h = TEAM_IDS.map(teamCard).join("");
  if (h !== teamsHtml) { teamsHtml = h; $("#teams").innerHTML = h; if (rebind) bind(); }
  tick();
}
// Les comptes à rebours s'écrivent dans leurs cases sans redessiner les cartes.
function tick() {
  document.querySelectorAll(".cd").forEach((e) => { e.textContent = fmt(+e.dataset.to - gms()); });
  document.querySelectorAll(".cdup").forEach((e) => { e.textContent = Math.round((now() - +e.dataset.from) / 1000); });
}
let duelKey = "";
function render() {
  const s = st();
  $("#status").innerHTML = `<span class="clock" id="clock">${fmt(gms())}</span>
    <span>${s.status === "running" ? (s.pausedAt ? "⏸ en pause" : "▶️ en cours") : s.status === "ended" ? "terminée" : "pas lancée"}${be.mode === "local" ? " · mode démo" : ""}</span>
    ${s.status !== "running" ? `<button class="btn" id="start">Lancer la partie</button>` : s.pausedAt && !s.duel ? `<button class="btn" id="resume">Reprendre</button>` : !s.duel ? `<button class="btn ghost" id="pause">Pause</button>` : ""}`;
  renderTeams(false);
  $("#players").innerHTML = playersTable();
  $("#log").innerHTML = logPanel();
  const dk = JSON.stringify(s.duel || null);
  if (dk !== duelKey) { duelKey = dk; $("#duel").innerHTML = duelPanel(); bindDuel(); }
  const sm = s.serment;
  $("#serment").innerHTML = s.status !== "running" ? `<p class="muted">Le serment démarre au lancement de la partie.</p>`
    : sm ? `<p>Ordre de départ : ${sm.order.map((t, i) => `<b style="color:${C.teams[t].hex}">${i + 1}. ${esc(C.teams[t].name)}</b> (${fmt(departAt(s, t))})`).join(" · ")}</p>`
    : `<p>${TEAM_IDS.map((t) => { const T = tree.teams && tree.teams[t]; return `${esc(C.teams[t].name)} : ${T && T.serment ? `${T.serment.score}/5` : "en cours"}`; }).join(" · ")}</p>
       <button class="btn ghost small" id="forceRank">Classer maintenant</button>`;
  const rk = s.ranking || [];
  $("#final").innerHTML = `<p>${rk.length ? rk.map((t, i) => `${i + 1}. ${esc(C.teams[t].name)}`).join(" · ") : "Aucune famille n'a encore ouvert le testament."}</p>`;
  bind();
}
function bind() {
  const on = (sel, fn) => { const el = $(sel); if (el) el.onclick = fn; };
  on("#start", start); on("#pause", pause); on("#resume", resume);
  on("#forceRank", () => confirm("Fixer l'ordre de départ maintenant ? Les familles qui n'ont pas fini partent en dernier.") && tryRank(be, tree, true));
  document.querySelectorAll("[data-validate]").forEach((b) => b.onclick = () => validatePassage(b.dataset.validate));
  document.querySelectorAll("[data-drunk]").forEach((b) => b.onclick = () => clearOwed(b.dataset.drunk));
  document.querySelectorAll("[data-curse]").forEach((b) => b.onclick = () => curse(b.dataset.curse, document.querySelector(`[data-ctype="${b.dataset.curse}"]`).value));
  document.querySelectorAll("[data-ctype]").forEach((s) => s.onchange = () => { cSel[s.dataset.ctype] = s.value; });
  document.querySelectorAll("[data-skip]").forEach((b) => b.onclick = () => confirm("Faire passer cette équipe à l'étape suivante ?") && skip(b.dataset.skip));
  document.querySelectorAll("[data-callok]").forEach((b) => b.onclick = () => be.update({ [`teams/${b.dataset.callok}/call`]: null }));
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
    if (!firstLog && (e.kind === "away" || e.kind === "call" || e.kind === "bureau")) { toast(e.msg); beep(); }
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

async function sha(txt) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(txt));
  return new Uint8Array(b);
}
const hex = (u) => [...u].map((x) => x.toString(16).padStart(2, "0")).join("");
async function decryptGuide(pin) {
  const data = Uint8Array.from(atob(MJ_GUIDE), (c) => c.charCodeAt(0));
  const blocks = await Promise.all(Array.from({ length: Math.ceil(data.length / 32) }, (_, i) => sha(`${pin}:${i}`)));
  const out = data.map((b, i) => b ^ blocks[i >> 5][i & 31]);
  return JSON.parse(new TextDecoder().decode(out));
}

// ---------- déroulé des stations (onglets) ----------
let guideTab = "cuisine";
function rowsHtml(pairs) { return `<dl class="dl">${pairs.filter((p) => p[1]).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join("")}</dl>`; }
function orderOf(sid) {
  return TEAM_IDS.map((t) => `<span class="dot" style="background:${C.teams[t].hex}"></span>${esc(C.teams[t].name)} : ${C.teams[t].route.indexOf(sid) + 1}<sup>e</sup>`).join(" · ");
}
function codesOf(sid) {
  return TEAM_IDS.map((t) => {
    const tok = Object.keys(C.tokens).find((k) => C.tokens[k].team === t && C.tokens[k].station === sid);
    return `<span class="code"><span class="dot" style="background:${C.teams[t].hex}"></span>${esc(C.teams[t].color)} <b>${tok}</b></span>`;
  }).join(" ");
}
function guideBody(G) {
  if (guideTab === "finale") {
    const f = G.final, tok = Object.keys(C.tokens).find((k) => C.tokens[k].final);
    return rowsHtml([
      ["Fragments", Object.values(C.stations).map((s) => `${esc(s.fragment.word)} · ${s.fragment.digit}`).join(" — ")],
      ["Phrase", `<b>${esc(f.phrase)}</b>`],
      ["Cachette", esc(f.where)],
      ["Code puce", `<span class="code">Blanc <b>${tok}</b></span>`],
      ["Question", esc(C.final.codePrompt)],
      ["Solution", `<b class="sol">${esc(f.solution)}</b>`],
      ["Explication", esc(f.why)],
      ["Fin", "Le 1er hérite. Bouton « La dernière famille boit » pour la 3e. Puis lecture du testament."],
    ]) + `<blockquote>${esc(C.testament)}</blockquote>`;
  }
  if (guideTab === "puces") {
    const sids = ["cuisine", "salon", "etage", "parc"];
    const fin = Object.keys(C.tokens).find((k) => C.tokens[k].final);
    return `<p class="small">Si une puce ne répond pas : le capitaine touche « La puce ne marche pas ? Taper son code » en bas de son appli et tape le code. Sinon, quand l'équipe est à l'étape « cherche la puce », touche « Étape suivante » sur sa carte.</p>
      <table class="ptable codes"><tr><th></th>${sids.map((s) => `<th>${esc(C.stations[s].name)}</th>`).join("")}</tr>
      ${TEAM_IDS.map((t) => `<tr style="--tc:${C.teams[t].hex}"><td class="pn">${esc(C.teams[t].color)}</td>${sids.map((s) => `<td><b>${Object.keys(C.tokens).find((k) => C.tokens[k].team === t && C.tokens[k].station === s)}</b></td>`).join("")}</tr>`).join("")}
      <tr><td class="pn">Testament</td><td colspan="4"><b>${fin}</b> (puce blanche)</td></tr></table>
      <p class="small">Cachettes : ${sids.map((s) => `${esc(C.stations[s].name)} : ${esc(C.stations[s].puceExact)}`).join(" · ")}</p>`;
  }
  if (guideTab === "regles") return `<ul>${[
    "Serment des héritiers : au lancement, chaque famille répond à 5 questions sur le discours. Classement au score puis à la vitesse, départs à 2 minutes d'écart.",
    "Bureau du notaire : avant chaque station et avant la finale, l'équipe passe à ta table. Elle joue l'activité (4 min max, ratée = 1 shot) ou boit 1 shot pour passer. Tu valides le passage sur sa carte.",
    "Les shots gagnés ailleurs sont notés « à boire » : ils se boivent devant toi au passage suivant. Ceux des duels se boivent juste après le duel.",
    ...G.rules.filter((r) => !/3 min/i.test(r)),
  ].map((r) => `<li>${esc(r)}</li>`).join("")}</ul>`;
  const S = C.stations[guideTab], g = G.stations[guideTab];
  return `<h3>${esc(S.title)}</h3>` + rowsHtml([
    ["Ordre", orderOf(guideTab)],
    ["1 · Bureau", `<b>${esc(S.activity.name)}</b>, à ta table, à l'entrée — ${esc(S.activity.text)} 4 min max, raté = 1 shot pour le joueur actif. Ou 1 shot pour passer sans jouer. Tu valides le passage, l'appli envoie l'équipe à la station.`],
    ["Matériel", esc(KIT[S.activity.kind] || "")],
    ["2 · Station", esc(S.goto)],
    ["3 · Enveloppe", `<b>${esc(g.envelope.where)}</b>`],
    ["Contenu", esc(g.envelope.contents)],
    ["4 · Question", esc(g.question)],
    ["Solution", `<b class="sol">${esc(g.solution)}</b>`],
    ["Explication", esc(g.why)],
    ["Indice 1", esc(S.hints[0])],
    ["Indice 2", esc(S.hints[1])],
    ["5 · Puce", `${esc(S.puce)} → <b>${esc(S.puceExact)}</b>`],
    ["Codes puce", codesOf(guideTab)],
    ["Fragment", `<b>${esc(S.fragment.word)} · ${S.fragment.digit}</b>`],
    ["6 · Mini-jeu", `<b>${esc(g.minigame.name)}</b> — ${esc(g.minigame.rules)}${g.minigame.kit ? ` Matériel : ${esc(g.minigame.kit)}.` : ""}`],
  ]);
}
function renderGuide(G) {
  const tabs = [["cuisine", "Cuisine"], ["salon", "Salon"], ["etage", "Étage"], ["parc", "Parc"], ["finale", "Finale"], ["puces", "Codes puces"], ["regles", "Règles"]];
  $("#guide").innerHTML = `<div class="tabs">${tabs.map(([k, n]) => `<button class="tab ${k === guideTab ? "on" : ""}" data-gtab="${k}">${n}</button>`).join("")}</div>
    <div class="card guidecard">${guideBody(G)}</div>`;
  document.querySelectorAll("[data-gtab]").forEach((b) => b.onclick = () => { guideTab = b.dataset.gtab; renderGuide(G); });
}

(async function main() {
  let pin = localStorage.getItem("hdc-mj");
  if (!pin || hex(await sha("hdc-mj:" + pin)) !== MJ_PIN_HASH) {
    pin = prompt("Code du maître du jeu :") || "";
    if (hex(await sha("hdc-mj:" + pin)) !== MJ_PIN_HASH) { document.body.innerHTML = "<p class='center'>Code incorrect. Rechargez la page.</p>"; return; }
    localStorage.setItem("hdc-mj", pin);
  }
  renderGuide(await decryptGuide(pin));
  be = await makeBackend();
  setupStatic();
  be.onTree((t) => { tree = t || {}; checkAlerts(); render(); });
  setInterval(() => { autoDepart(); const c = $("#clock"); if (c) c.textContent = fmt(gms()); renderTeams(true); }, 1000);
})();
