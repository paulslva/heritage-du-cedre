import { makeBackend } from "./backend.js?v=11";
import {
  C, $, esc, PLAYERS, TEAM_IDS, MAX_SHOTS, ACTIVITY_MS, AWAY_TOLERANCE_S, HINT_GAP_MS, LOCK_EVERY,
  checkAnswer, gameMs, fmt, log, addPenalty, choosePenalty, tryRank, departAt,
} from "./common.js?v=11";

const STEP_LABEL = { bureau: "Bureau du notaire", activity: "Activité", await: "Validation", goto: "En route", enigma: "Énigme", puce: "Puce", fragment: "Fragment" };
const NEW_TEAM = { stationIdx: 0, step: "serment", turn: 0 };
let be, tree = null, T = localStorage.getItem("hdc-team");
let viewKey = "";
const ui = { serment: {}, portrait: null, portraitFor: "", rally: 0, busy: false, firstTree: true, penSel: {} };
const pendingToken = new URLSearchParams(location.search).get("p");

// ---------- helpers ----------
const st = () => (tree && tree.state) || {};
const team = () => (tree && tree.teams && tree.teams[T]) || null;
const now = () => be.now();
const gms = () => gameMs(st(), now());
const paused = () => !!st().pausedAt;
const running = () => st().status === "running";
const route = () => C.teams[T].route;
const curStation = () => { const t = team(); return t && t.stationIdx < 4 ? route()[t.stationIdx] : null; };
const pl = (k) => (tree && tree.players && tree.players[k]) || {};
const shotsOf = (k) => pl(k).shots || 0;
const gageLeft = (k) => (pl(k).gageUntil ? pl(k).gageUntil - now() : 0);
const curseActive = () => { const c = team() && team().curse; return c && gms() < c.until ? c : null; };
const pendings = () => Object.entries((team() && team().pending) || {}).sort((a, b) => a[1].t - b[1].t);
const owedTxt = (k) => [pl(k).owed ? `${pl(k).owed} shot${pl(k).owed > 1 ? "s" : ""}` : "", pl(k).owedMin ? `${4 * pl(k).owedMin} min` : ""].filter(Boolean).join(" + ");
// Prochain indice possible : 5 min après l'ouverture de l'énigme, puis 5 min après chaque indice.
const hintAt = (t) => Math.max(t.enigmaStart || 0, t.hintAt || 0) + HINT_GAP_MS;
function seeded(str) { let h = 2166136261; for (const ch of str) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); } return () => { h ^= h << 13; h ^= h >>> 17; h ^= h << 5; return ((h >>> 0) % 10000) / 10000; }; }
function shuffle(arr, seed) { const r = seeded(seed), a = [...arr]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }

function toast(msg, kind = "") {
  const el = document.createElement("div");
  el.className = "toast " + kind; el.textContent = msg;
  document.body.appendChild(el);
  setTimeout(() => el.classList.add("out"), 2600);
  setTimeout(() => el.remove(), 3200);
}

// Passage d'étape protégé : ne s'applique que si l'équipe est toujours au même endroit.
async function advance(fromStep, mutate) {
  const idx = team().stationIdx;
  const r = await be.txn(`teams/${T}`, (cur) => {
    if (!cur || cur.step !== fromStep || cur.stationIdx !== idx) return undefined;
    return mutate(cur);
  });
  return r.committed;
}
const penalty = (reason, player = null) => addPenalty(be, T, reason, player);

// ---------- pénalités (fenêtre) ----------
function renderModal() {
  const box = $("#modal");
  const first = T && tree ? pendings()[0] : null;
  if (!first) { box.innerHTML = ""; box.className = ""; return; }
  const [pid, m] = first;
  const sel = m.player || ui.penSel[pid] || null;
  const key = JSON.stringify([pid, sel, sel && shotsOf(sel)]);
  if (box.dataset.key === key && box.className === "show") return;
  box.dataset.key = key;
  box.className = "show";
  const capped = sel && shotsOf(sel) >= MAX_SHOTS;
  box.innerHTML = `<div class="sheet">
    <div class="big">⚖️ Pénalité</div>
    <p class="reason">${esc(m.reason)}</p>
    ${m.player ? `<p class="lead center">${esc(PLAYERS[m.player].name)}</p>` : `<p class="muted">Qui prend la pénalité ?</p>
      <div class="row">${C.teams[T].players.map(([k, n]) => `<button class="pill ${sel === k ? "on" : ""}" data-pick="${k}">${esc(n)}<small>${shotsOf(k)}/${MAX_SHOTS}</small></button>`).join("")}</div>`}
    ${sel ? `<p class="muted">Au choix, à faire au bureau du notaire :</p>
      ${capped ? `<p class="warn">${esc(PLAYERS[sel].name)} a déjà bu ${MAX_SHOTS} shots : ce sera 4 minutes.</p>` : `<button class="btn" data-kind="shot">1 shot</button>`}
      <button class="btn ${capped ? "" : "ghost"}" data-kind="min">4 minutes au bureau</button>` : ""}
    <p class="muted small">Le shot se boit, ou les 4 minutes se passent, devant le notaire à l'entrée, au prochain passage au bureau.</p>
  </div>`;
  box.querySelectorAll("[data-pick]").forEach((b) => b.onclick = () => { ui.penSel[pid] = b.dataset.pick; renderModal(); });
  box.querySelectorAll("[data-kind]").forEach((b) => b.onclick = async () => {
    if (ui.busy) return; ui.busy = true;
    try {
      const ok = await choosePenalty(be, T, pid, sel, b.dataset.kind, m.reason);
      if (!ok) toast("Plafond de shots atteint : choisissez 4 minutes.", "bad");
    } finally { ui.busy = false; }
    box.dataset.key = ""; renderModal();
  });
}

// ---------- scan ----------
async function processToken(tok) {
  tok = (tok || "").trim().toLowerCase();
  const info = C.tokens[tok];
  if (!T) return toast("Ce téléphone n'a pas d'équipe. Choisissez-en une.", "bad");
  if (!info) return toast("Code de puce inconnu.", "bad");
  if (!running()) return toast("Le jeu n'a pas commencé.", "bad");
  if (paused()) return toast("Le jeu est en pause.", "bad");
  const t = team(); if (!t) return;
  if (info.final) {
    if (t.step === "final") { await advance("final", (c) => ({ ...c, step: "finalcode", locked: null })); await log(be, T, "📜 a trouvé la puce du testament"); toast("La puce du testament !", "good"); }
    else if (t.step === "finalcode" || t.step === "done") toast("Déjà scannée.");
    else { toast("Trop tôt ! Cette puce vous servira plus tard.", "bad"); await penalty("puce du testament scannée trop tôt"); }
    return;
  }
  if (t.fragments && t.fragments[info.station]) return toast("Déjà scannée, pas de pénalité.");
  if (info.station === curStation() && t.step === "puce") {
    const ok = await advance("puce", (c) => ({ ...c, step: "fragment", puceReq: null, fragments: { ...(c.fragments || {}), [info.station]: true } }));
    if (ok) await log(be, T, `🧩 fragment ${C.stations[info.station].name} trouvé`);
    return;
  }
  toast("Trop tôt ! Cette puce vous servira plus tard.", "bad");
  await penalty("puce scannée trop tôt");
}

// ---------- départ de l'appli (anti-Google) ----------
async function markAway() {
  if (!T || !running() || !team()) return;
  await be.update({ [`teams/${T}/away`]: { since: now() } });
}
async function markBack() {
  if (!T || !team()) return;
  const a = team().away;
  if (!a) return;
  const s = Math.round((now() - a.since) / 1000);
  await be.update({ [`teams/${T}/away`]: null });
  if (s > AWAY_TOLERANCE_S && running()) await log(be, T, `🚨 ${C.teams[T].color} a quitté l'appli ${s} s`, "away");
}
document.addEventListener("visibilitychange", () => { if (document.hidden) markAway(); else markBack(); });

// ---------- rendu ----------
function header() {
  const t = C.teams[T];
  const c = curseActive();
  const held = t.players.filter(([k]) => gageLeft(k) > 0);
  return `<header style="--tc:${t.hex}">
    <div class="top"><span class="fam">${esc(t.name)}</span><span id="clock" class="clock">${fmt(gms())}</span></div>
    <div class="shots">${t.players.map(([k, n]) => `<span class="chip">${esc(n)} <b id="s-${k}">${shotsOf(k)}</b>/${MAX_SHOTS}${owedTxt(k) ? ` · ⚖️ ${owedTxt(k)}` : ""}</span>`).join("")}</div>
    ${c ? `<div class="banner curse">☠️ ${esc(C.curses[c.type][0])} : ${esc(C.curses[c.type][1])} <b id="curse-left"></b></div>` : ""}
    <div id="gages">${held.map(([k, n]) => `<div class="banner gage">⏳ ${esc(n)} reste au bureau du notaire <b data-gage="${k}"></b></div>`).join("")}</div>
  </header>`;
}

function computeKey() {
  const t = team(), s = st();
  const hintReady = t && t.step === "enigma" ? gms() >= hintAt(t) : null;
  return JSON.stringify([T, !!tree, s.status, s.duel ? s.duel.n : 0, !!s.pausedAt, t && t.stationIdx, t && t.step, t && t.hints, t && t.wrong, t && t.joker,
    t && t.rank, t && !!t.call, t && t.serment && t.serment.score, t && t.actResult, s.serment && s.serment.order.join(""),
    t && t.locked, t && t.hintReq, t && t.puceReq, t && t.puceShown, hintReady,
    C.teams[T] && C.teams[T].players.map(([k]) => owedTxt(k)).join(","),
    curseActive() && curseActive().type, tree && tree.players && C.teams[T] && C.teams[T].players.map(([k]) => gageLeft(k) > 0)]);
}

function renderMain() {
  const app = $("#app");
  if (!T) return renderPickTeam();
  if (!tree) { app.innerHTML = `<p class="center muted">Connexion…</p>`; return; }
  const s = st(), t = team();
  if (!t && s.status === "running") { app.innerHTML = `<p class="center muted">Initialisation…</p>`; return; }
  let body = "";
  if (s.status !== "running" && s.status !== "ended") body = lobby();
  else if (s.status === "ended") body = `<section class="card center"><h2>Partie terminée</h2><p>Rendez-vous au salon pour la lecture du testament.</p></section>`;
  else if (s.duel) body = duelScreen(s.duel.n);
  else if (s.pausedAt) body = `<section class="card center"><h2>⏸ Pause</h2><p>Le notaire a suspendu la partie.</p></section>`;
  else body = stepScreen(t);
  app.innerHTML = header() + `<main>${body}</main>` + `<footer><button class="link" id="codeBtn">La puce ne marche pas ? Taper son code</button></footer>`;
  bindStep();
  if ($("#changeTeam")) $("#changeTeam").onclick = () => { if (!confirm("Changer de famille sur ce téléphone ?")) return; localStorage.removeItem("hdc-team"); T = null; viewKey = ""; renderMain(); };
  $("#codeBtn").onclick = () => { const v = prompt("Code écrit sur la puce :"); if (v) processToken(v); };
  updateDynamic();
}

function renderPickTeam() {
  $("#app").innerHTML = `<section class="card center"><h1>L'Héritage du Cèdre</h1>
    <p>Téléphone du capitaine : choisissez votre famille.</p>
    <p class="muted small">Ouvrez toujours l'appli dans le navigateur par défaut du téléphone (Safari sur iPhone, Chrome sur Android) : c'est lui que les puces ouvrent.</p>
    ${TEAM_IDS.map((id) => `<button class="btn team" style="--tc:${C.teams[id].hex}" data-team="${id}">${esc(C.teams[id].name)}<small>${C.teams[id].players.map((p) => esc(p[1])).join(", ")}</small></button>`).join("")}
    ${be.mode === "local" ? `<p class="warn">Mode démo : les données restent sur ce téléphone.</p>` : ""}
  </section>`;
  document.querySelectorAll("[data-team]").forEach((b) => b.onclick = async () => {
    if (!confirm(`Ce téléphone joue pour ${C.teams[b.dataset.team].name} ?`)) return;
    T = b.dataset.team; localStorage.setItem("hdc-team", T);
    if (!team()) await be.update({ [`teams/${T}`]: NEW_TEAM });
    viewKey = ""; renderMain();
    if (ui.heldToken) { const tok = ui.heldToken; ui.heldToken = null; setTimeout(() => processToken(tok), 400); }
  });
}

function lobby() {
  return `<section class="card"><h2>Le testament d'Augustin</h2><p>${esc(C.intro)}</p>
    <p class="muted center">En attente du notaire… Déposez les autres téléphones dans le panier, sur la table du notaire.</p>
    <p class="muted center small">Écoutez bien son discours : dès le lancement, vous prêterez le serment des héritiers.</p>
    <button class="link" id="changeTeam">Changer de famille</button></section>`;
}
function duelScreen(n) {
  return `<section class="card center duel"><div class="big">⚔️</div><h2>Duel ${n}</h2>
    <p>${n === 1 ? "Le blind test d'Augustin" : "Le notaire pressé"}</p><p><b>Tous au salon !</b> Le chrono est en pause.</p></section>`;
}

function stepScreen(t) {
  if (t.step === "serment") return sermentScreen(t);
  if (t.step === "bureaufinal") return awaitScreen(t, true);
  if (t.step === "final") return finalScreen(t);
  if (t.step === "finalcode") return finalCodeScreen(t);
  if (t.step === "done") return doneScreen(t);
  const sid = curStation(), S = C.stations[sid], n = t.stationIdx + 1;
  const atDesk = ["bureau", "activity", "await"].includes(t.step);
  const head = `<div class="stephead"><span>${atDesk ? `Bureau du notaire · passage ${n}/4` : `Station ${n}/4 · ${esc(S.name)}`}</span><span>${STEP_LABEL[t.step] || ""}</span></div>`;
  if (t.step === "bureau") return head + bureauScreen(S);
  if (t.step === "activity") return head + activityScreen(sid, S);
  if (t.step === "await") return head + awaitScreen(t, false);
  if (t.step === "goto") return head + `<section class="card"><h2>${esc(S.title)}</h2><p class="lead">${esc(S.goto)}</p>
    <p class="secret">✉️ ${esc(S.envelope)}</p><button class="btn" id="arrived">Enveloppe trouvée !</button></section>`;
  if (t.step === "enigma") return head + enigmaScreen(t, sid, S);
  if (t.step === "puce") return head + puceScreen(t, sid, S);
  if (t.step === "fragment") return head + fragmentScreen(S, t);
  return head;
}

function sermentScreen(t) {
  const s = st();
  if (t.serment || s.serment) {
    const at = departAt(s, T);
    if (at === null) return `<section class="card center"><h2>Serment prêté</h2><p class="lead">${t.serment.score}/5 bonnes réponses.</p><p class="muted">En attente des autres familles…</p></section>`;
    const pos = s.serment.order.indexOf(T) + 1;
    return `<section class="card center"><h2>Vous partez en ${pos}<sup>${pos === 1 ? "re" : "e"}</sup> position</h2>
      <p class="lead">${s.serment.order.map((id, i) => `${i + 1}. ${esc(C.teams[id].name)}`).join("<br>")}</p>
      <p>Départ dans</p><div class="timer" id="departIn"></div>
      <p class="muted">Restez près du bureau du notaire, à l'entrée.</p></section>`;
  }
  const a = ui.serment;
  const done = C.serment.every((_, i) => i in a);
  return `<section class="card"><h2>Le serment des héritiers</h2>
    <p>Prouvez que vous avez écouté le notaire. L'ordre de départ se joue au nombre de bonnes réponses, puis à la vitesse.</p>
    ${C.serment.map((q, i) => `<div class="qcm"><p><b>${i + 1}.</b> ${esc(q.q)}</p><div class="row">${q.o.map((o, j) => `<button class="pill ${a[i] === j ? "on" : ""}" data-sq="${i}" data-so="${j}">${esc(o)}</button>`).join("")}</div></div>`).join("")}
    <button class="btn" id="sermentOk" ${done ? "" : "disabled"}>Je le jure</button></section>`;
}
function bureauScreen(S) {
  const a = S.activity;
  return `<section class="card"><h2>Au bureau du notaire</h2>
    <p class="lead">Présentez-vous au notaire, à l'entrée.</p>
    <p><b>${esc(a.name)}</b> : ${esc(a.text)}</p>
    <p class="muted small">L'activité est obligatoire. Ratée au bout de 4 minutes : un joueur prend une pénalité, 1 shot ou 4 minutes au bureau.</p>
    <button class="btn" id="actStart">Lancer l'activité (4 min max)</button></section>`;
}
function awaitScreen(t, final) {
  const owed = C.teams[T].players.filter(([k]) => owedTxt(k));
  const res = { ok: "Activité réussie", ko: "Activité ratée" }[t.actResult] || "";
  return `<section class="card center"><div class="big">🛎</div>
    <h2>${final ? "Avant la finale" : "Le notaire valide"}</h2>
    ${!final && res ? `<p class="lead">${res}</p>` : ""}
    ${owed.length ? `<p>Pénalités à faire devant le notaire :</p><p class="lead">${owed.map(([k, n]) => `${esc(n)} : ${owedTxt(k)}`).join("<br>")}</p>` : `<p class="muted">Aucune pénalité à faire.</p>`}
    <p class="muted">Un joueur qui reste 4 minutes au bureau rejoint son équipe ensuite. Le notaire valide sur son écran, puis l'appli vous envoie ${final ? "à la finale" : "à votre station"}.</p></section>`;
}

function activityScreen(sid, S) {
  const a = S.activity;
  let inner = "";
  if (a.kind === "portrait") {
    if (ui.portraitFor !== sid) { ui.portraitFor = sid; ui.portrait = { list: shuffle(C.drawObjects, T + sid).slice(0, 3), i: 0, ok: 0, shown: false }; }
    const p = ui.portrait;
    inner = p.i < 3 ? `<p>Dessin ${p.i + 1}/3 · devinés : ${p.ok}</p>
      <button class="btn ghost" id="reveal">${p.shown ? esc(p.list[p.i]) + " (toucher pour cacher)" : "Montrer au dessinateur seulement"}</button>
      <div class="row"><button class="btn" data-guess="1">Deviné ✔</button><button class="btn ghost" data-guess="0">Pas deviné ✘</button></div>` : "";
  }
  if (a.kind === "echanges") inner = `<div class="counter" id="rally">${ui.rally}</div>
    <div class="row"><button class="btn" id="rallyPlus">+1 échange</button><button class="btn ghost" id="rallyFault">Faute → 0</button></div>`;
  const manual = a.kind === "gouteur" || a.kind === "somnambule";
  return `<section class="card"><h2>${esc(a.name)}</h2><p>${esc(a.text)}</p>
    <div class="timer" id="actTimer"></div>${inner}
    ${manual ? `<div class="row"><button class="btn" id="actOk">Réussi ✔</button><button class="btn ghost" id="actKo">Raté ✘</button></div>` : ""}</section>`;
}

function hintBlock(t, sid, S) {
  const used = (t.hints && t.hints[sid]) || 0;
  const fige = curseActive() && curseActive().type === "fige";
  if (fige) return `<p class="warn">Malédiction : pas d'indice.</p>`;
  if (used >= S.hints.length) return callBlock(t);
  if (t.hintReq) return `<p class="hint">💡 Demande d'indice envoyée au notaire…</p>`;
  if (gms() < hintAt(t)) return `<p class="muted small">Indice ${used + 1}/2 possible dans <b id="hintIn"></b>.</p>`;
  return `<button class="btn ghost" id="hint">Demander l'indice ${used + 1}/2 au notaire${t.joker ? " (joker : sans pénalité)" : " (pénalité)"}</button>`;
}
function enigmaScreen(t, sid, S) {
  const used = (t.hints && t.hints[sid]) || 0, wrong = (t.wrong && t.wrong[sid]) || 0;
  const hints = S.hints.map((h, i) => i < used ? `<p class="hint">💡 ${esc(h)}</p>` : "").join("");
  return `<section class="card"><p class="muted">${esc(S.envelope)}</p><h2>${esc(S.title)}</h2><p class="lead">${esc(S.prompt)}</p>
    ${answerForm(t, wrong, S.inputmode, "Votre réponse", "Valider")}
    ${hints}${hintBlock(t, sid, S)}
  </section>`;
}
function answerForm(t, wrong, mode, ph, label) {
  if (t.locked) return `<p class="warn">🔒 ${LOCK_EVERY} mauvaises réponses : la saisie est bloquée. Le notaire doit la débloquer.</p>`;
  const left = LOCK_EVERY - (wrong % LOCK_EVERY);
  return `<form id="ans"><input id="answer" autocomplete="off" autocapitalize="off" inputmode="${mode}" placeholder="${ph}"><button class="btn">${label}</button></form>
    <p class="muted small">Pas de pénalité pour une mauvaise réponse. Encore ${left} essai${left > 1 ? "s" : ""} avant blocage par le notaire.</p>`;
}
function puceScreen(t, sid, S) {
  const shown = t.puceShown === sid;
  return `<section class="card"><h2>La puce</h2><p class="lead">${esc(S.puce)}</p>
    <p>Trouvez la puce de la pièce et posez ce téléphone dessus. Ne la déplacez pas : les autres familles en ont besoin.</p>
    ${shown ? `<p class="secret">📍 ${esc(S.puceExact)}</p>`
      : t.puceReq ? `<p class="hint">Demande envoyée au notaire…</p>`
      : `<button class="btn ghost" id="puceHelp">On ne trouve pas : demander la cachette au notaire</button>`}</section>`;
}
function fragmentScreen(S, t) {
  const last = t.stationIdx >= 3;
  return `<section class="card center"><h2>Fragment trouvé !</h2>
    <div class="frags"><div class="frag"><b>${esc(S.fragment.word)}</b><span>${S.fragment.digit}</span></div></div>
    <p class="lead">Notez-le sur un papier.</p>
    <p class="muted">${last ? "C'était le dernier. Passez au bureau du notaire avant la finale." : "Retournez ensuite au bureau du notaire, à l'entrée."}</p>
    <button class="btn" id="noted">C'est noté</button></section>`;
}

function callBlock(t) {
  if (curseActive() && curseActive().type === "fige") return "";
  if (t.call) return `<p class="hint">📞 André est prévenu, il arrive.</p>`;
  return `<button class="btn ghost call" id="callAndre">📞 Appel à André (dernier recours) : pénalité pour toute l'équipe</button>`;
}
function finalScreen(t) {
  const frags = shuffle(route().map((s) => C.stations[s].fragment), T + "final");
  return `<section class="card"><h2>Les 4 fragments</h2><p>${esc(C.final.text)}</p>
    <div class="frags">${frags.map((f) => `<div class="frag"><b>${esc(f.word)}</b><span>${f.digit}</span></div>`).join("")}</div>
    <p class="muted">La puce du testament est blanche. Posez ce téléphone dessus.</p>${callBlock(t)}</section>`;
}
function finalCodeScreen(t) {
  const wrong = (t.wrong && t.wrong.final) || 0;
  return `<section class="card"><h2>Le testament</h2><p class="lead">${esc(C.final.codePrompt)}</p>
    ${answerForm(t, wrong, "numeric", "Année", "Ouvrir le testament")}${callBlock(t)}</section>`;
}
function doneScreen(t) {
  const medal = ["", "🏆", "🥈", "🥉"][t.rank] || "";
  return `<section class="card center"><div class="big">${medal}</div><h2>${t.rank === 1 ? "Vous héritez !" : `${t.rank}e famille`}</h2>
    ${t.rank === 3 ? `<p>Dernière famille : chacun prend une pénalité.</p>` : ""}
    <p>Rejoignez le notaire au salon pour la lecture du testament.</p></section>`;
}

// ---------- actions ----------
async function activityDone(success) {
  const sid = curStation();
  const ok = await advance("activity", (c) => ({ ...c, step: "await", actResult: success ? "ok" : "ko" }));
  if (!ok) return;
  ui.portraitFor = ""; ui.rally = 0;
  await log(be, T, `🛎 au bureau : ${success ? "activité réussie" : "activité ratée"} (${C.stations[sid].name}), à valider`, "bureau");
  if (!success) await penalty("activité d'ouverture ratée");
  else toast("Réussi ! Le notaire valide votre passage.", "good");
}
async function submitSerment() {
  const a = ui.serment;
  const score = C.serment.filter((q, i) => a[i] === q.a).length;
  const ms = gms();
  const r = await be.txn(`teams/${T}/serment`, (cur) => (cur ? undefined : { score, ms }));
  if (!r.committed) return;
  await log(be, T, `📜 serment prêté : ${score}/5 en ${fmt(ms)}`);
  await tryRank(be, tree);
}
async function wrongAnswer(key, label, v) {
  const t = team();
  const wrong = ((t.wrong && t.wrong[key]) || 0) + 1;
  const lock = wrong % LOCK_EVERY === 0;
  await be.update({ [`teams/${T}/wrong/${key}`]: wrong, ...(lock ? { [`teams/${T}/locked`]: true } : {}) });
  await log(be, T, `✘ mauvaise réponse « ${v.slice(0, 30)} » (${label})${lock ? " — saisie bloquée, à débloquer" : ""}`, lock ? "bureau" : "info");
  toast(lock ? "Saisie bloquée : appelez le notaire." : "Mauvaise réponse.", "bad");
}

function bindStep() {
  const t = team(); if (!t) return;
  const on = (sel, fn) => { const el = $(sel); if (el) el.onclick = fn; };
  on("#arrived", () => advance("goto", (c) => ({ ...c, step: "enigma", enigmaStart: gms(), hintAt: null })));
  on("#actStart", () => advance("bureau", (c) => ({ ...c, step: "activity", activityStart: gms() })));
  on("#noted", () => advance("fragment", (c) => {
    const idx = c.stationIdx + 1;
    return { ...c, stationIdx: idx, step: idx >= 4 ? "bureaufinal" : "bureau", actResult: null, puceShown: null };
  }));
  document.querySelectorAll("[data-sq]").forEach((b) => b.onclick = () => { ui.serment[b.dataset.sq] = +b.dataset.so; renderMain(); });
  on("#sermentOk", submitSerment);
  on("#actOk", () => activityDone(true));
  on("#actKo", () => activityDone(false));
  on("#reveal", () => { ui.portrait.shown = !ui.portrait.shown; renderMain(); });
  document.querySelectorAll("[data-guess]").forEach((b) => b.onclick = () => {
    const p = ui.portrait; p.ok += +b.dataset.guess; p.i++; p.shown = false;
    if (p.ok >= 2) activityDone(true); else if (p.i - p.ok >= 2) activityDone(false); else renderMain();
  });
  on("#rallyPlus", () => { ui.rally++; if (ui.rally >= 15) activityDone(true); else $("#rally").textContent = ui.rally; });
  on("#rallyFault", () => { ui.rally = 0; $("#rally").textContent = 0; });
  const form = $("#ans");
  if (form) form.onsubmit = async (e) => {
    e.preventDefault();
    const v = $("#answer").value; if (!v.trim()) return;
    if (t.step === "finalcode") return submitFinal(v);
    const sid = curStation(), S = C.stations[sid];
    if (await checkAnswer(v, S.answers)) {
      if (await advance("enigma", (c) => ({ ...c, step: "puce", hintReq: null }))) { await log(be, T, `🔓 énigme ${S.name} résolue`); toast("Bonne réponse !", "good"); }
      return;
    }
    await wrongAnswer(sid, S.name, v);
  };
  on("#callAndre", async () => {
    if (!confirm("Appeler André ? Chaque joueur prend une pénalité (1 shot ou 4 min).")) return;
    const sid = curStation();
    const where = t.step === "enigma" ? `énigme ${C.stations[sid].name}` : "finale";
    await be.update({ [`teams/${T}/call`]: { at: now(), where } });
    await log(be, T, `📞 ${C.teams[T].name} appelle André (${where})`, "call");
    for (const [k] of C.teams[T].players) await penalty("appel à André", k);
  });
  on("#hint", async () => {
    const sid = curStation(), used = (t.hints && t.hints[sid]) || 0;
    await be.update({ [`teams/${T}/hintReq`]: { sid, n: used + 1, at: now() } });
    await log(be, T, `💡 demande l'indice ${used + 1} (${C.stations[sid].name})`, "bureau");
  });
  on("#puceHelp", async () => {
    const sid = curStation();
    await be.update({ [`teams/${T}/puceReq`]: { sid, at: now() } });
    await log(be, T, `📍 demande la cachette de la puce (${C.stations[sid].name})`, "bureau");
  });
}

async function submitFinal(v) {
  if (await checkAnswer(v, C.final.answers)) {
    const r = await be.txn("state/ranking", (cur) => { const a = cur || []; if (a.includes(T)) return undefined; return [...a, T]; });
    const ranking = r.committed ? r.value : (st().ranking || []);
    const rank = ranking.indexOf(T) + 1;
    await be.update({ [`teams/${T}/step`]: "done", [`teams/${T}/rank`]: rank, [`teams/${T}/finishedAt`]: gms() });
    await log(be, T, `🏁 testament ouvert, ${rank}e place`, "final");
    return;
  }
  await wrongAnswer("final", "code du testament", v);
}

// ---------- mise à jour continue ----------
function updateDynamic() {
  if (!T || !tree) return;
  const c = $("#clock"); if (c) c.textContent = fmt(gms());
  for (const [k] of C.teams[T].players) { const e = $("#s-" + k); if (e) e.textContent = shotsOf(k); }
  document.querySelectorAll("[data-gage]").forEach((e) => e.textContent = fmt(gageLeft(e.dataset.gage)));
  const cl = $("#curse-left"); if (cl && curseActive()) cl.textContent = fmt(curseActive().until - gms());
  const t = team();
  const hi = $("#hintIn"); if (hi && t) hi.textContent = fmt(hintAt(t) - gms());
  if (t && t.step === "serment" && running() && !paused()) {
    const dep = departAt(st(), T);
    if (dep !== null) {
      const left = dep - gms();
      const el = $("#departIn"); if (el) el.textContent = fmt(left);
      if (left <= 0 && !ui.departing) {
        ui.departing = true;
        advance("serment", (c) => ({ ...c, step: "bureau" })).finally(() => { ui.departing = false; });
      }
    }
  }
  const at = $("#actTimer");
  if (at && t && t.step === "activity") {
    const left = ACTIVITY_MS - (gms() - (t.activityStart || 0));
    at.textContent = fmt(left);
    at.classList.toggle("hot", left < 30000);
    if (left <= 0 && !paused() && !ui.expiring) { ui.expiring = true; toast("Temps écoulé !", "bad"); activityDone(false).finally(() => { ui.expiring = false; }); }
  }
}

// ---------- démarrage ----------
(async function main() {
  be = await makeBackend();
  be.onTree(async (t) => {
    tree = t;
    if (T && running() && !team()) await be.update({ [`teams/${T}`]: NEW_TEAM });
    if (running()) tryRank(be, tree);
    if (ui.firstTree) {
      ui.firstTree = false;
      if (pendingToken) {
        const url = new URL(location.href); url.searchParams.delete("p"); history.replaceState(null, "", url);
        if (T) await processToken(pendingToken); else ui.heldToken = pendingToken;
      }
      markBack();
    }
    const k = computeKey();
    if (k !== viewKey) { viewKey = k; renderMain(); }
    else updateDynamic();
    renderModal();
  });
  setInterval(() => {
    if (!tree || !T) return;
    const k = computeKey();
    if (k !== viewKey) { viewKey = k; renderMain(); } else updateDynamic();
  }, 250);
})();
