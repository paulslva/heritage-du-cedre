import { makeBackend } from "./backend.js?v=8";
import {
  C, $, esc, PLAYERS, TEAM_IDS, MAX_SHOTS, ACTIVITY_MS, AWAY_TOLERANCE_S,
  checkAnswer, gameMs, fmt, log, applyShot, setGage, tryRank, departAt,
} from "./common.js?v=8";

const STEP_LABEL = { bureau: "Bureau du notaire", activity: "Activité", await: "Validation", goto: "En route", enigma: "Énigme", puce: "Puce", minigame: "Mini-jeu" };
const NEW_TEAM = { stationIdx: 0, step: "serment", turn: 0 };
let be, tree = null, T = localStorage.getItem("hdc-team");
let viewKey = "";
const ui = { serment: {}, mg: null, mgFor: "", portrait: null, portraitFor: "", rally: 0, showExact: false, modalQueue: [], busy: false, firstTree: true };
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
const shotsOf = (k) => (tree && tree.players && tree.players[k] && tree.players[k].shots) || 0;
const owedOf = (k) => (tree && tree.players && tree.players[k] && tree.players[k].owed) || 0;
const gageLeft = (k) => { const g = tree && tree.players && tree.players[k] && tree.players[k].gageUntil; return g ? g - now() : 0; };
const curseActive = () => { const c = team() && team().curse; return c && gms() < c.until ? c : null; };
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

// ---------- shots ----------
function askShot(reason, preselect = null) { ui.modalQueue.push({ reason, sel: preselect }); renderModal(); }
function renderModal() {
  const box = $("#modal");
  const m = ui.modalQueue[0];
  if (!m) { box.innerHTML = ""; box.className = ""; return; }
  box.className = "show";
  const players = C.teams[T].players;
  const sel = m.sel;
  const capped = sel && shotsOf(sel) >= MAX_SHOTS;
  box.innerHTML = `<div class="sheet">
    <div class="big">🥃 Shot !</div>
    <p class="reason">${esc(m.reason)}</p>
    <p class="muted">Qui boit ?</p>
    <div class="row">${players.map(([k, n]) => `<button class="pill ${sel === k ? "on" : ""}" data-pick="${k}">${esc(n)}<small>${shotsOf(k)}/${MAX_SHOTS}</small></button>`).join("")}</div>
    ${sel ? (capped
      ? `<p class="warn">${esc(PLAYERS[sel].name)} a atteint ${MAX_SHOTS} shots : le shot devient 10 min hors jeu.</p><button class="btn" data-act="gage">OK, 10 min hors jeu</button>`
      : `<button class="btn" data-act="drink">OK, à boire chez le notaire</button><button class="btn ghost" data-act="refuse">Refus → 10 min hors jeu</button>`) : ""}
    <p class="muted small">Le shot se boit devant le notaire, à l'entrée, au prochain passage au bureau.</p>
  </div>`;
  box.querySelectorAll("[data-pick]").forEach((b) => b.onclick = () => { m.sel = b.dataset.pick; renderModal(); });
  box.querySelectorAll("[data-act]").forEach((b) => b.onclick = async () => {
    if (ui.busy) return; ui.busy = true;
    try {
      if (b.dataset.act === "drink") await applyShot(be, m.sel, m.reason, true);
      else await setGage(be, m.sel, b.dataset.act === "refuse" ? "refus de shot" : `plafond atteint, ${m.reason}`);
    } finally { ui.busy = false; }
    ui.modalQueue.shift(); renderModal();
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
    if (t.step === "final") { await advance("final", (c) => ({ ...c, step: "finalcode" })); await log(be, T, "📜 a trouvé la puce du testament"); toast("La puce du testament !", "good"); }
    else if (t.step === "finalcode" || t.step === "done") toast("Déjà scannée.");
    else { toast("Trop tôt ! Cette puce vous servira plus tard.", "bad"); askShot("puce scannée trop tôt"); }
    return;
  }
  if (info.team !== T) { toast("Puce d'une autre famille !", "bad"); await log(be, T, `a scanné la puce ${C.teams[info.team].color.toLowerCase()} (${C.stations[info.station].name})`, "warn"); askShot("puce d'une autre famille"); return; }
  if (t.fragments && t.fragments[info.station]) return toast("Déjà scannée, pas de pénalité.");
  if (info.station === curStation() && t.step === "puce") {
    const ok = await advance("puce", (c) => ({ ...c, step: "minigame", fragments: { ...(c.fragments || {}), [info.station]: true } }));
    if (ok) { await log(be, T, `🧩 fragment ${C.stations[info.station].name} trouvé`); toast("Fragment trouvé !", "good"); }
    return;
  }
  toast("Trop tôt ! Cette puce vous servira plus tard.", "bad");
  askShot("puce scannée trop tôt");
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
  const gages = t.players.filter(([k]) => gageLeft(k) > 0);
  return `<header style="--tc:${t.hex}">
    <div class="top"><span class="fam">${esc(t.name)}</span><span id="clock" class="clock">${fmt(gms())}</span></div>
    <div class="shots">${t.players.map(([k, n]) => `<span class="chip">${esc(n)} <b id="s-${k}">${shotsOf(k)}</b>/${MAX_SHOTS}${owedOf(k) ? ` · 🥃 ${owedOf(k)} à boire` : ""}</span>`).join("")}</div>
    ${c ? `<div class="banner curse">☠️ ${esc(C.curses[c.type][0])} : ${esc(C.curses[c.type][1])} <b id="curse-left"></b></div>` : ""}
    <div id="gages">${gages.map(([k, n]) => `<div class="banner gage">⏳ ${esc(n)} est hors jeu <b data-gage="${k}"></b></div>`).join("")}</div>
  </header>`;
}

function computeKey() {
  const t = team(), s = st();
  return JSON.stringify([T, !!tree, s.status, s.duel ? s.duel.n : 0, !!s.pausedAt, t && t.stationIdx, t && t.step, t && t.hints, t && t.wrong, t && t.joker,
    t && t.rank, t && !!t.call, t && t.serment && t.serment.score, t && t.actResult, s.serment && s.serment.order.join(""),
    C.teams[T] && C.teams[T].players.map(([k]) => owedOf(k)).join(","), curseActive() && curseActive().type, tree && tree.players && C.teams[T] && C.teams[T].players.map(([k]) => gageLeft(k) > 0)]);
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
  if (t.step === "finalcode") return finalCodeScreen();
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
  if (t.step === "puce") return head + `<section class="card"><h2>La puce</h2><p class="lead">${esc(S.puce)}</p>
    <p>Trouvez la puce <b style="color:${C.teams[T].hex}">${C.teams[T].color.toLowerCase()}</b> et posez ce téléphone dessus.</p>
    <button class="link" id="exact">${ui.showExact ? esc(S.puceExact) : "On ne trouve pas : voir la cachette exacte"}</button></section>`;
  if (t.step === "minigame") return head + minigameScreen(sid);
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
    <p class="muted small">Réussie, elle ne coûte rien. Ratée au bout de 4 minutes, le joueur actif boit 1 shot.</p>
    <button class="btn" id="actStart">Jouer l'activité (4 min max)</button>
    <button class="btn ghost" id="actSkip">Boire pour passer : 1 shot</button></section>`;
}
function awaitScreen(t, final) {
  const owed = C.teams[T].players.filter(([k]) => owedOf(k) > 0);
  const res = { ok: "Activité réussie", ko: "Activité ratée", skip: "Activité passée" }[t.actResult] || "";
  return `<section class="card center"><div class="big">🛎</div>
    <h2>${final ? "Avant la finale" : "Le notaire valide"}</h2>
    ${!final && res ? `<p class="lead">${res}</p>` : ""}
    ${owed.length ? `<p>À boire devant le notaire :</p><p class="lead">${owed.map(([k, n]) => `${esc(n)} × ${owedOf(k)}`).join("<br>")}</p>` : `<p class="muted">Aucun shot à boire.</p>`}
    <p class="muted">Le notaire valide sur son écran, puis l'appli vous envoie ${final ? "à la finale" : "à votre station"}.</p></section>`;
}

function activityScreen(sid, S) {
  const a = S.activity;
  let inner = "";
  if (a.kind === "portrait") {
    if (ui.portraitFor !== sid) { ui.portraitFor = sid; ui.portrait = { list: shuffle(C.drawObjects, T + sid).slice(0, 3), i: 0, ok: 0, shown: false }; }
    const p = ui.portrait;
    inner = p.i < 3 ? `<p>Objet ${p.i + 1}/3 · devinés : ${p.ok}</p>
      <button class="btn ghost" id="reveal">${p.shown ? esc(p.list[p.i]) + " (toucher pour cacher)" : "Montrer l'objet au dessinateur seulement"}</button>
      <div class="row"><button class="btn" data-guess="1">Deviné ✔</button><button class="btn ghost" data-guess="0">Pas deviné ✘</button></div>` : "";
  }
  if (a.kind === "echanges") inner = `<div class="counter" id="rally">${ui.rally}</div>
    <div class="row"><button class="btn" id="rallyPlus">+1 échange</button><button class="btn ghost" id="rallyFault">Faute → 0</button></div>`;
  const manual = a.kind === "gouteur" || a.kind === "somnambule";
  return `<section class="card"><h2>${esc(a.name)}</h2><p>${esc(a.text)}</p>
    <div class="timer" id="actTimer"></div>${inner}
    ${manual ? `<div class="row"><button class="btn" id="actOk">Réussi ✔</button><button class="btn ghost" id="actKo">Raté ✘</button></div>` : ""}</section>`;
}

function enigmaScreen(t, sid, S) {
  const used = (t.hints && t.hints[sid]) || 0, wrong = (t.wrong && t.wrong[sid]) || 0;
  const fige = curseActive() && curseActive().type === "fige";
  const hints = S.hints.map((h, i) => i < used ? `<p class="hint">💡 ${esc(h)}</p>` : "").join("");
  const canHint = used < S.hints.length && !fige;
  return `<section class="card"><p class="muted">${esc(S.envelope)}</p><h2>${esc(S.title)}</h2><p class="lead">${esc(S.prompt)}</p>
    <form id="ans"><input id="answer" autocomplete="off" autocapitalize="off" inputmode="${S.inputmode}" placeholder="Votre réponse"><button class="btn">Valider</button></form>
    <p class="muted small">${wrong === 0 ? "La 1re mauvaise réponse est gratuite." : `Mauvaises réponses : ${wrong}. Chaque erreur coûte un shot.`}</p>
    ${hints}
    ${canHint ? `<button class="btn ghost" id="hint">${t.joker ? "Indice gratuit (joker)" : `Indice ${used + 1}/2 : 1 shot`}</button>` : fige ? `<p class="warn">Malédiction : pas d'indice.</p>` : callBlock(t)}
  </section>`;
}

function callBlock(t) {
  if (curseActive() && curseActive().type === "fige") return "";
  if (t.call) return `<p class="hint">📞 André est prévenu, il arrive.</p>`;
  return `<button class="btn ghost call" id="callAndre">📞 Appel à André (dernier recours) : toute l'équipe boit 1 shot</button>`;
}
function finalScreen(t) {
  const frags = shuffle(route().map((s) => C.stations[s].fragment), T + "final");
  return `<section class="card"><h2>Les 4 fragments</h2><p>${esc(C.final.text)}</p>
    <div class="frags">${frags.map((f) => `<div class="frag"><b>${esc(f.word)}</b><span>${f.digit}</span></div>`).join("")}</div>
    <p class="muted">La puce du testament est blanche. Posez ce téléphone dessus.</p>${callBlock(t)}</section>`;
}
function finalCodeScreen() {
  return `<section class="card"><h2>Le testament</h2><p class="lead">${esc(C.final.codePrompt)}</p>
    <form id="ans"><input id="answer" inputmode="numeric" autocomplete="off" placeholder="Année"><button class="btn">Ouvrir le testament</button></form>${callBlock(team())}</section>`;
}
function doneScreen(t) {
  const medal = ["", "🏆", "🥈", "🥉"][t.rank] || "";
  return `<section class="card center"><div class="big">${medal}</div><h2>${t.rank === 1 ? "Vous héritez !" : `${t.rank}e famille`}</h2>
    ${t.rank === 3 ? `<p>Dernière famille : chacun boit un shot pour oublier.</p>` : ""}
    <p>Rejoignez le notaire au salon pour la lecture du testament.</p></section>`;
}

// ---------- mini-jeux ----------
function minigameScreen(sid) {
  const kind = C.stations[sid].minigame;
  const players = C.teams[T].players;
  if (ui.mgFor !== sid) { ui.mgFor = sid; ui.mg = { kind, i: 0, res: {}, phase: "intro", words: shuffle(C.mimeWords, T + sid), wi: 0 }; }
  const g = ui.mg;
  const titles = { reflexe: "Le réflexe du notaire", ninon: "Ni oui ni non", mime: "Le mime d'Augustin", pingshot: "Le ping-shot" };
  const rules = {
    reflexe: "Chacun son tour : touchez l'écran dès qu'il passe au vert. Trop tôt ou le plus lent : il boit.",
    ninon: "Chacun passe 1 minute sur la sellette. Les deux autres le bombardent de questions. Le premier qui dit oui ou non (ou qui tient le moins) boit.",
    mime: "45 secondes chacun pour faire deviner un maximum de mots en mime. Celui qui en fait deviner le moins boit.",
    pingshot: "Chaque joueur a 3 balles à faire rebondir sur la table pour qu'elles tombent dans le gobelet. Celui qui en met le moins boit.",
  };
  let inner = "";
  if (g.phase === "tie") inner = `<p class="warn">Égalité ! Pierre-feuille-ciseaux, puis touchez le perdant.</p><div class="row">${g.tied.map((k) => `<button class="pill" data-loser="${k}">${esc(PLAYERS[k].name)}</button>`).join("")}</div>`;
  else if (kind === "pingshot") inner = `${players.map(([k, n]) => `<div class="stepper"><span>${esc(n)}</span><button data-dec="${k}">−</button><b>${g.res[k] || 0}</b><button data-inc="${k}">+</button></div>`).join("")}<button class="btn" id="mgDone">Valider</button>`;
  else if (g.i >= players.length) inner = "";
  else {
    const [k, n] = players[g.i];
    if (kind === "reflexe") {
      if (g.phase === "intro") inner = `<p class="lead">Au tour de <b>${esc(n)}</b></p><button class="btn" id="mgGo">Prêt</button>`;
      else inner = `<div id="pad" class="pad ${g.phase}">${g.phase === "wait" ? "Attendez le vert…" : "TAPEZ !"}</div>`;
    }
    if (kind === "ninon") inner = g.phase === "intro" ? `<p class="lead">Sur la sellette : <b>${esc(n)}</b></p><button class="btn" id="mgGo">Lancer la minute</button>`
      : `<div class="timer" id="mgTimer"></div><button class="btn" id="mgStop">${esc(n)} a craqué !</button>`;
    if (kind === "mime") inner = g.phase === "intro" ? `<p class="lead">Au tour de <b>${esc(n)}</b> de mimer. Lui seul regarde l'écran.</p><button class="btn" id="mgGo">Lancer 45 s</button>`
      : `<div class="timer" id="mgTimer"></div><div class="word">${esc(g.words[g.wi % g.words.length])}</div><p>Trouvés : ${g.res[k] || 0}</p>
        <div class="row"><button class="btn" id="mgFound">Trouvé +1</button><button class="btn ghost" id="mgSkip">Passer</button></div>`;
  }
  const done = Object.keys(g.res).length ? `<p class="muted small">${players.filter(([k]) => k in g.res).map(([k, n]) => `${esc(n)} : ${fmtRes(kind, g.res[k])}`).join(" · ")}</p>` : "";
  return `<section class="card"><h2>${titles[kind]}</h2><p>${rules[kind]}</p>${inner}${kind === "pingshot" ? "" : done}</section>`;
}
function fmtRes(kind, v) {
  if (kind === "reflexe") return v === Infinity || v === null ? "trop tôt" : `${v} ms`;
  if (kind === "ninon") return `${Math.round(v / 1000)} s`;
  return `${v}`;
}
function nextPlayer() { ui.mg.i++; ui.mg.phase = "intro"; if (ui.mg.i >= 3) finishMinigame(); else renderMain(); }
function finishMinigame() {
  const g = ui.mg, keys = C.teams[T].players.map((p) => p[0]);
  const score = (k) => { const v = k in g.res ? g.res[k] : 0; return g.kind === "reflexe" ? -(v === null ? Infinity : v) : v; }; // plus petit = perdant
  const min = Math.min(...keys.map(score));
  const losers = keys.filter((k) => score(k) === min);
  if (losers.length > 1) { g.phase = "tie"; g.tied = losers; renderMain(); return; }
  endStation(losers[0]);
}
async function endStation(loser) {
  const sid = curStation();
  const ok = await advance("minigame", (c) => {
    const idx = c.stationIdx + 1;
    return { ...c, stationIdx: idx, step: idx >= 4 ? "bureaufinal" : "bureau", actResult: null };
  });
  if (!ok) return;
  ui.mgFor = ""; ui.showExact = false; ui.rally = 0;
  await log(be, T, `✅ station ${C.stations[sid].name} terminée, ${PLAYERS[loser].name} perd le mini-jeu`);
  askShot("perdant du mini-jeu", loser);
}

// ---------- actions ----------
async function activityDone(success) {
  const sid = curStation();
  const ok = await advance("activity", (c) => ({ ...c, step: "await", actResult: success ? "ok" : "ko" }));
  if (!ok) return;
  ui.portraitFor = ""; ui.rally = 0;
  await log(be, T, `🛎 au bureau : ${success ? "activité réussie" : "activité ratée"} (${C.stations[sid].name}), à valider`, "bureau");
  if (!success) askShot("activité d'ouverture ratée");
  else toast("Réussi ! Le notaire valide votre passage.", "good");
}
async function activitySkip() {
  if (!confirm("Passer l'activité ? Un joueur boit 1 shot.")) return;
  const sid = curStation();
  const ok = await advance("bureau", (c) => ({ ...c, step: "await", actResult: "skip" }));
  if (!ok) return;
  await log(be, T, `🛎 au bureau : activité passée en buvant (${C.stations[sid].name}), à valider`, "bureau");
  askShot("activité passée sans jouer");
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

function bindStep() {
  const t = team(); if (!t) return;
  const on = (sel, fn) => { const el = $(sel); if (el) el.onclick = fn; };
  on("#arrived", () => advance("goto", (c) => ({ ...c, step: "enigma" })));
  on("#actStart", () => advance("bureau", (c) => ({ ...c, step: "activity", activityStart: gms() })));
  on("#actSkip", activitySkip);
  document.querySelectorAll("[data-sq]").forEach((b) => b.onclick = () => { ui.serment[b.dataset.sq] = +b.dataset.so; renderMain(); });
  on("#sermentOk", submitSerment);
  on("#actOk", () => activityDone(true));
  on("#actKo", () => activityDone(false));
  on("#exact", () => { ui.showExact = true; viewKey = ""; renderMain(); });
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
      if (await advance("enigma", (c) => ({ ...c, step: "puce" }))) { await log(be, T, `🔓 énigme ${S.name} résolue`); toast("Bonne réponse !", "good"); }
      return;
    }
    const wrong = ((t.wrong && t.wrong[sid]) || 0) + 1;
    const turn = t.turn || 0;
    const players = C.teams[T].players;
    await be.update({ [`teams/${T}/wrong/${sid}`]: wrong, ...(wrong > 1 ? { [`teams/${T}/turn`]: turn + 1 } : {}) });
    await log(be, T, `✘ mauvaise réponse « ${v.slice(0, 30)} » (${S.name})`);
    if (wrong > 1) { toast("Mauvaise réponse.", "bad"); askShot("mauvaise réponse", players[turn % 3][0]); }
    else toast("Mauvaise réponse. Celle-ci est gratuite.", "bad");
  };
  on("#callAndre", async () => {
    if (!confirm("Appeler André ? Toute l'équipe boit 1 shot.")) return;
    const sid = curStation();
    const where = t.step === "enigma" ? `énigme ${C.stations[sid].name}` : "finale";
    await be.update({ [`teams/${T}/call`]: { at: now(), where } });
    await log(be, T, `📞 ${C.teams[T].name} appelle André (${where})`, "call");
    for (const [k] of C.teams[T].players) askShot("appel à André", k);
  });
  on("#hint", async () => {
    const sid = curStation(), used = (t.hints && t.hints[sid]) || 0;
    const upd = { [`teams/${T}/hints/${sid}`]: used + 1 };
    if (t.joker) upd[`teams/${T}/joker`] = null;
    await be.update(upd);
    await log(be, T, `💡 indice ${used + 1} (${C.stations[sid].name})${t.joker ? " avec le joker" : ""}`);
    if (!t.joker) askShot("indice demandé");
  });
  // mini-jeux
  const g = ui.mg;
  on("#mgGo", () => {
    g.phase = "run"; g.t0 = performance.now(); g.deadline = Date.now() + (g.kind === "mime" ? 45000 : 60000);
    if (g.kind === "reflexe") {
      g.phase = "wait";
      g.timeout = setTimeout(() => { g.phase = "go"; g.t0 = performance.now(); renderMain(); }, 2000 + Math.random() * 4000);
    }
    if (g.kind === "mime") g.res[C.teams[T].players[g.i][0]] = 0;
    renderMain();
  });
  const pad = $("#pad");
  if (pad) pad.onpointerdown = () => {
    const k = C.teams[T].players[g.i][0];
    if (g.phase === "wait") { clearTimeout(g.timeout); g.res[k] = null; toast("Trop tôt !", "bad"); }
    else g.res[k] = Math.round(performance.now() - g.t0);
    nextPlayer();
  };
  on("#mgStop", () => { g.res[C.teams[T].players[g.i][0]] = Math.min(60000, Math.round(performance.now() - g.t0)); nextPlayer(); });
  on("#mgFound", () => { const k = C.teams[T].players[g.i][0]; g.res[k] = (g.res[k] || 0) + 1; g.wi++; renderMain(); });
  on("#mgSkip", () => { g.wi++; renderMain(); });
  document.querySelectorAll("[data-inc],[data-dec]").forEach((b) => b.onclick = () => {
    const k = b.dataset.inc || b.dataset.dec; const v = (g.res[k] || 0) + (b.dataset.inc ? 1 : -1);
    g.res[k] = Math.max(0, Math.min(3, v)); renderMain();
  });
  on("#mgDone", () => { C.teams[T].players.forEach(([k]) => { g.res[k] = g.res[k] || 0; }); finishMinigame(); });
  document.querySelectorAll("[data-loser]").forEach((b) => b.onclick = () => endStation(b.dataset.loser));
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
  const t = team(), turn = t.turn || 0;
  await be.update({ [`teams/${T}/turn`]: turn + 1 });
  await log(be, T, `✘ mauvais code final « ${v.slice(0, 10)} »`);
  toast("Mauvais code.", "bad");
  askShot("mauvais code du testament", C.teams[T].players[turn % 3][0]);
}

// ---------- mise à jour continue ----------
function updateDynamic() {
  if (!T || !tree) return;
  const c = $("#clock"); if (c) c.textContent = fmt(gms());
  for (const [k] of C.teams[T].players) { const e = $("#s-" + k); if (e) e.textContent = shotsOf(k); }
  document.querySelectorAll("[data-gage]").forEach((e) => e.textContent = fmt(gageLeft(e.dataset.gage)));
  const cl = $("#curse-left"); if (cl && curseActive()) cl.textContent = fmt(curseActive().until - gms());
  const t = team();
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
  const mt = $("#mgTimer");
  if (mt && ui.mg && ui.mg.phase === "run") {
    const left = ui.mg.deadline - Date.now();
    if (ui.mg.kind === "ninon") mt.textContent = fmt(Math.min(60000, performance.now() - ui.mg.t0));
    else mt.textContent = fmt(left);
    if (left <= 0) {
      const k = C.teams[T].players[ui.mg.i][0];
      if (ui.mg.kind === "ninon") ui.mg.res[k] = 60000;
      nextPlayer();
    }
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
