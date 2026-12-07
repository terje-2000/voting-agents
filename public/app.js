const $ = (id) => document.getElementById(id);
const STANCE = { "-2": "Helt uenig", "-1": "Uenig", "0": "Nøytral", "1": "Enig", "2": "Helt enig" };
let voterId = localStorage.getItem("voter_id");
let startedMinutes = 0, startedAt = Date.now(), minutesTotal = 20, timerHandle;

function show(view) {
  for (const v of ["consent", "intake", "topics", "chat", "result"]) $(`view-${v}`).hidden = v !== view;
  $("timer").hidden = view !== "chat";
}
function esc(s) { return String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]); }
function btn(label, onclick, cls = "") {
  const b = document.createElement("button"); b.type = "button"; b.textContent = label; b.className = cls; b.onclick = onclick; return b;
}

async function api(path, opts = {}) {
  const res = await fetch(path, { headers: { "content-type": "application/json" }, ...opts, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `Feil ${res.status}`);
  return data;
}

// ---------- consent ----------
let intake, demographics = {}, step = 0;
$("consent").addEventListener("change", (e) => ($("start").disabled = !e.target.checked));
$("start").addEventListener("click", async () => {
  intake ??= await api("/api/intake");
  step = 0; show("intake"); renderIntake();
});

// ---------- warm-up: one click per question ----------
function renderIntake() {
  const qs = intake.questions;
  if (step >= qs.length) return showTopics();
  const q = qs[step];
  $("intake-progress").style.width = `${(step / qs.length) * 100}%`;
  $("intake-step").textContent = `Litt om deg (${step + 1} av ${qs.length}). Brukes til å se hvem som har svart, aldri til å identifisere deg.`;
  $("intake-label").textContent = q.label;
  $("intake-options").className = `choices ${q.options.length > 6 ? "compact" : ""}`;
  $("intake-options").replaceChildren(...q.options.map((o) =>
    btn(o, () => { demographics[q.id] = o; step++; renderIntake(); }, demographics[q.id] === o ? "selected" : "")));
  $("intake-back").style.visibility = step ? "visible" : "hidden";
}
$("intake-skip").onclick = () => { demographics[intake.questions[step].id] = intake.skip; step++; renderIntake(); };
$("intake-back").onclick = () => { step = Math.max(0, step - 1); renderIntake(); };

// ---------- topic ranking ----------
const ranking = [];
function showTopics() { show("topics"); renderTopics(); }
function renderTopics() {
  const move = (i, d) => { const j = i + d; if (j < 0 || j >= ranking.length) return; [ranking[i], ranking[j]] = [ranking[j], ranking[i]]; renderTopics(); };
  $("topic-ranked").replaceChildren(...ranking.map((t, i) => {
    const li = document.createElement("li");
    const name = document.createElement("span"); name.textContent = t;
    const ctrl = document.createElement("div"); ctrl.className = "ctrl";
    const up = btn("↑", () => move(i, -1)); up.disabled = i === 0; up.ariaLabel = `Flytt ${t} opp`;
    const down = btn("↓", () => move(i, 1)); down.disabled = i === ranking.length - 1; down.ariaLabel = `Flytt ${t} ned`;
    const out = btn("✕", () => { ranking.splice(i, 1); renderTopics(); }); out.ariaLabel = `Fjern ${t}`;
    ctrl.append(up, down, out); li.append(name, ctrl); return li;
  }));
  $("topic-empty").hidden = ranking.length > 0;
  $("topic-pool").replaceChildren(...intake.topics.filter((t) => !ranking.includes(t)).map((t) =>
    btn(`+ ${t}`, () => { ranking.push(t); renderTopics(); })));
  $("topics-go").textContent = ranking.length ? "Start samtalen" : "Hopp over og start";
}
$("topics-go").addEventListener("click", async () => {
  $("topics-go").disabled = true;
  show("chat");
  const typing = addMsg("assistant", "Gjør klar første spørsmål…", "typing");
  try {
    const r = await api("/api/voters", { method: "POST", body: { consent: true, consent_pool: $("consent-pool").checked, demographics, topics: ranking } });
    voterId = r.voter_id; localStorage.setItem("voter_id", voterId);
    minutesTotal = r.minutes_total; startedMinutes = 0; startedAt = Date.now();
    typing.remove();
    for (const m of r.messages) addMsg(m.role, m.content);
    setAnswer(r.answer); startTimer();
  } catch (e) { typing.remove(); addMsg("assistant", e.message, "error"); $("topics-go").disabled = false; show("topics"); }
});

// ---------- chat ----------
function addMsg(role, text, cls = "") {
  const el = document.createElement("div");
  el.className = `msg ${role} ${cls}`; el.textContent = text;
  $("messages").append(el); el.scrollIntoView({ behavior: "smooth", block: "end" });
  return el;
}
const SCALE = ["Helt uenig", "Litt uenig", "Nøytral", "Litt enig", "Helt enig"];
/** Renders the click options the agent asked for. Free text is always available below. */
function setAnswer(answer) {
  const box = $("answer"); box.replaceChildren();
  if (!answer || answer.type === "free") { $("input").placeholder = "Skriv svaret ditt…"; $("input").focus(); return; }
  $("input").placeholder = "Eller skriv med egne ord…";
  if (answer.type === "scale") {
    if (answer.statement) { const st = document.createElement("div"); st.className = "statement"; st.textContent = `«${answer.statement}»`; box.append(st); }
    const scale = document.createElement("div"); scale.className = "scale";
    scale.append(...SCALE.map((l) => btn(l, () => send(`${l}: «${answer.statement}»`, l))));
    const row = document.createElement("div"); row.className = "row";
    row.append(btn("Vet ikke", () => send(`Vet ikke: «${answer.statement}»`, "Vet ikke")));
    box.append(scale, row);
  } else if (answer.type === "single") {
    const opts = document.createElement("div"); opts.className = "opts";
    opts.append(...answer.options.map((o) => btn(o, () => send(o))));
    box.append(opts);
  } else if (answer.type === "multi") {
    const chosen = new Set();
    const opts = document.createElement("div"); opts.className = "opts";
    const go = btn("Send valgte", () => chosen.size && send([...chosen].join(", ")), "primary send-multi"); go.disabled = true;
    opts.append(...answer.options.map((o) => {
      const b = btn(o, () => { chosen.has(o) ? chosen.delete(o) : chosen.add(o); b.classList.toggle("selected"); go.disabled = !chosen.size; });
      return b;
    }));
    box.append(opts, go);
  }
}
function startTimer() {
  clearInterval(timerHandle);
  const tick = () => {
    const m = startedMinutes + (Date.now() - startedAt) / 60000;
    const mm = Math.floor(m), ss = Math.floor((m - mm) * 60);
    $("timer").textContent = `${mm}:${String(ss).padStart(2, "0")} av ca. ${minutesTotal} min`;
  };
  tick(); timerHandle = setInterval(tick, 1000);
}

let sending = false;
// `shown` is what the chat bubble displays when it differs from what's sent (scale clicks).
async function send(text, shown) {
  text = text.trim();
  if (!text || sending) return;
  sending = true; $("send").disabled = true; $("answer").replaceChildren();
  addMsg("user", shown ?? text); $("input").value = "";
  const typing = addMsg("assistant", "Tenker…", "typing");
  try {
    const r = await api(`/api/voters/${voterId}/messages`, { method: "POST", body: { content: text } });
    typing.remove(); addMsg("assistant", r.reply); setAnswer(r.answer);
    if (r.done) await finish();
  } catch (e) {
    typing.remove(); addMsg("assistant", `${e.message} Meldingen din ble ikke sendt.`, "error");
    $("input").value = text;
  } finally { sending = false; $("send").disabled = false; }
}
$("composer").addEventListener("submit", (e) => { e.preventDefault(); send($("input").value); });
$("input").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send($("input").value); } });
$("finish").addEventListener("click", () => finish());
$("next-topic").addEventListener("click", () => send("Notert, la oss gå videre til et annet tema."));

async function finish() {
  $("finish").disabled = true;
  const wait = addMsg("assistant", "Beregner resultatet ditt…", "typing");
  try { renderResult(await api(`/api/voters/${voterId}/finish`, { method: "POST" })); }
  catch (e) { wait.remove(); addMsg("assistant", e.message, "error"); $("finish").disabled = false; }
}

// ---------- result ----------
async function renderResult(result) {
  clearInterval(timerHandle); show("result"); window.scrollTo(0, 0);
  const { scores, explanation } = result;
  $("headline").textContent = explanation.headline;
  $("bars").innerHTML = scores.map((s) => `
    <div class="bar"><span>${esc(s.name)}</span>
      <div class="track"><div class="fill" style="width:${s.score}%;background:${s.color}"></div></div>
      <span class="pct">${s.score}%</span></div>`).join("");

  renderMaps(result);
  const byId = Object.fromEntries(scores.map((s) => [s.party_id, s]));
  $("explanations").innerHTML = explanation.parties.map((p) => {
    const s = byId[p.party_id]; if (!s) return "";
    return `<div class="card party-card">
      <span class="score">${s.score}%</span><h2>${esc(s.name)}</h2>
      <p>${esc(p.explanation)}</p>
      <div class="tags">${p.best_match_on.map((t) => `<span class="tag">${esc(t)}</span>`).join("")}${p.biggest_differences.map((t) => `<span class="tag diff">${esc(t)}</span>`).join("")}</div>
      <details><summary>Se sak for sak, med sitater fra programmet</summary>
        <table><tr><th>Påstand</th><th>Du</th><th>${esc(s.short)}</th></tr>
        ${s.comparisons.map((c) => `<tr><td>${esc(c.statement)}<div class="quote">«${esc(c.quote)}» (s. ${c.page ?? "?"})</div></td><td>${STANCE[c.voter_stance]}</td><td>${STANCE[c.party_stance]}</td></tr>`).join("")}
        </table></details></div>`;
  }).join("");

  const notes = [...explanation.red_line_notes, ...explanation.caveats];
  $("caveats").hidden = !notes.length;
  $("caveats").innerHTML = `<h2>Verdt å vite</h2><ul>${notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>`;

  const [profile, voter] = await Promise.all([api(`/api/voters/${voterId}/profile`), api(`/api/voters/${voterId}`)]);
  $("pool-toggle").checked = voter.consent_pool;
  const list = (title, items) => items.length ? `<div class="profile-section"><h3>${title}</h3><ul>${items.map((i) => `<li>${i}</li>`).join("")}</ul></div>` : "";
  $("profile").innerHTML =
    `<p>${esc(profile.summary)}</p>` +
    list("Verdier", profile.core_values.map((v) => esc(v.value))) +
    list("Viktigste saker", profile.top_concerns.map((c) => `${esc(c.topic)}: ${esc(c.why)}`)) +
    list("Røde linjer", profile.red_lines.map(esc)) +
    list("Avveininger", profile.tradeoffs.map((t) => `${esc(t.dilemma)}: ${esc(t.choice)}`)) +
    list("Der agenten utfordret deg", (profile.challenges ?? []).map((c) => `${esc(c.topic)}: ${esc(c.voter_reaction)}${c.changed_view ? " (du endret syn)" : ""}`));
}
// ---------- political maps ----------
function renderMaps({ maps, maps_method }) {
  $("maps-card").hidden = !maps?.length;
  if (!maps?.length) return;
  const S = 360, P = 40, inner = S - 2 * P;
  const px = (v) => P + ((v + 1) / 2) * inner;      // -1..1 → left..right
  const py = (v) => S - P - ((v + 1) / 2) * inner;  // -1..1 → bottom..top
  const mark = (p) => {
    const x = px(p.x), y = py(p.y);
    if (p.kind === "party") return `<circle cx="${x}" cy="${y}" r="6" fill="${p.color}" stroke="#fff" stroke-width="1.5"/><text x="${x + 8}" y="${y + 4}" font-size="13" fill="#333">${esc(p.label)}</text>`;
    if (p.kind === "median_2025") return `<rect x="${x - 6}" y="${y - 6}" width="12" height="12" transform="rotate(45 ${x} ${y})" fill="#fff" stroke="#222" stroke-width="2"/>`;
    if (p.kind === "median_users") return `<rect x="${x - 6}" y="${y - 6}" width="12" height="12" fill="#fff" stroke="#7a5" stroke-width="2.5"/>`;
    return `<circle cx="${x}" cy="${y}" r="11" fill="#b8321f" stroke="#222" stroke-width="2"/><text x="${x}" y="${y + 4}" font-size="9" font-weight="700" fill="#fff" text-anchor="middle">DEG</text>`;
  };
  const order = { party: 0, median_users: 1, median_2025: 2, you: 3 };
  $("maps").innerHTML = maps.map((m) => `
    <figure class="map">
      <h3>${esc(m.title)}</h3>
      <svg viewBox="0 0 ${S} ${S}" role="img" aria-label="${esc(m.title)}: ${m.points.map((p) => esc(p.label)).join(", ")}">
        <rect x="${P}" y="${P}" width="${inner}" height="${inner}" fill="#faf8f2" stroke="#ccc"/>
        <line x1="${S / 2}" y1="${P}" x2="${S / 2}" y2="${S - P}" stroke="#ddd"/><line x1="${P}" y1="${S / 2}" x2="${S - P}" y2="${S / 2}" stroke="#ddd"/>
        <text x="${P}" y="${S - P + 14}" font-size="12" fill="#666">← ${esc(m.x.low)}</text>
        <text x="${S - P}" y="${S - P + 14}" font-size="12" fill="#666" text-anchor="end">${esc(m.x.high)} →</text>
        <text x="${S / 2}" y="${S - 6}" font-size="13" font-weight="600" fill="#333" text-anchor="middle">${esc(m.x.label)}</text>
        <text x="${P - 6}" y="${S - P}" font-size="12" fill="#666" transform="rotate(-90 ${P - 6} ${S - P})">← ${esc(m.y.low)}</text>
        <text x="${P - 6}" y="${P}" font-size="12" fill="#666" text-anchor="end" transform="rotate(-90 ${P - 6} ${P})">${esc(m.y.high)} →</text>
        <text x="12" y="${S / 2}" font-size="13" font-weight="600" fill="#333" text-anchor="middle" transform="rotate(-90 12 ${S / 2})">${esc(m.y.label)}</text>
        ${[...m.points].sort((a, b) => order[a.kind] - order[b.kind]).map(mark).join("")}
      </svg>
      ${m.notes.map((n) => `<p class="note">${esc(n)}</p>`).join("")}
    </figure>`).join("");
  const hasUsers = maps.some((m) => m.points.some((p) => p.kind === "median_users"));
  const legend = `<div class="legend">
    <span><svg width="16" height="16"><circle cx="8" cy="8" r="7" fill="#b8321f" stroke="#222" stroke-width="1.5"/></svg> Deg</span>
    <span><svg width="16" height="16"><rect x="3" y="3" width="10" height="10" transform="rotate(45 8 8)" fill="#fff" stroke="#222" stroke-width="2"/></svg> Median-velger etter valget 2025</span>
    ${hasUsers ? `<span><svg width="16" height="16"><rect x="3" y="3" width="10" height="10" fill="#fff" stroke="#7a5" stroke-width="2.5"/></svg> Median av brukerne her</span>` : ""}
    <span><svg width="16" height="16"><circle cx="8" cy="8" r="5" fill="#888"/></svg> Partiene</span></div>`;
  document.querySelector("#maps-card .legend")?.remove();
  $("maps").insertAdjacentHTML("beforebegin", legend);
  $("maps-method").innerHTML = [maps_method.axes, maps_method.median_2025, maps_method.median_users].map((t) => `<li>${esc(t)}</li>`).join("");
}

$("pool-toggle").addEventListener("change", (e) => api(`/api/voters/${voterId}/pool-consent`, { method: "POST", body: { consent_pool: e.target.checked } }));
$("delete").addEventListener("click", async () => {
  if (!confirm("Slette samtalen, profilen og resultatet ditt for godt?")) return;
  await api(`/api/voters/${voterId}`, { method: "DELETE" });
  localStorage.removeItem("voter_id"); location.reload();
});

// ---------- resume ----------
(async () => {
  if (!voterId) return show("consent");
  try {
    const v = await api(`/api/voters/${voterId}`);
    if (v.has_result) return renderResult(await api(`/api/voters/${voterId}/result`));
    show("chat"); minutesTotal = v.minutes_total; startedMinutes = v.minutes; startedAt = Date.now(); startTimer();
    for (const m of v.messages) addMsg(m.role, m.content);
    const last = v.messages.at(-1);
    if (last?.role === "assistant") setAnswer(last.answer);
  } catch { localStorage.removeItem("voter_id"); voterId = null; show("consent"); }
})();
