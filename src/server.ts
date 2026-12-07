import { readFileSync } from "node:fs";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { config } from "./config.ts";
import { issues, parties } from "./data.ts";
import * as store from "./db.ts";
import { buildMaps, mapsMethod } from "./maps.ts";
import { OPENING_MESSAGE, runTurn, topicsMessage } from "./interview.ts";
import { cleanDemographics, cleanTopicRanking, demographicQuestions, demographicsForPrompt, rankingWeights, SKIP, topicOptions } from "./intake.ts";
import { applyPatch, type ProfilePatch } from "./profile.ts";
import { explainMatch, scoreParties } from "./match.ts";
import { listPoolQueries, pollPool } from "./agent.ts";

const app = new Hono();
const busy = new Set<string>(); // one model call per voter at a time
// Profile updates run in the background after the reply is sent, chained per voter so they apply
// in order. Patches are upserts, so each is applied to the latest saved profile.
const profileUpdates = new Map<string, Promise<void>>();
function queueProfileUpdate(id: string, patch: Promise<ProfilePatch>) {
  const prev = profileUpdates.get(id) ?? Promise.resolve();
  const next = prev
    .then(() => patch)
    .then((p) => { if (store.getVoter(id)) store.saveProfile(id, applyPatch(store.getProfile(id), p)); })
    .catch((e) => console.error("profile update failed", id, e));
  profileUpdates.set(id, next);
  return next;
}

const minutesSince = (iso: string | null) => (iso ? (Date.now() - Date.parse(iso)) / 60000 : 0);

app.onError((err, c) => {
  console.error(err);
  return c.json({ error: "Noe gikk galt hos oss. Prøv igjen om litt." }, 500);
});

// ---------- Voter API ----------

app.get("/api/intake", (c) => c.json({ questions: demographicQuestions, skip: SKIP, topics: topicOptions }));

/** Runs one interview turn on the voter's stored conversation and stores the agent's reply. */
async function agentTurn(id: string) {
  const voter = store.getVoter(id)!;
  const history = store.getMessages(id).map(({ role, content }) => ({ role, content }));
  const minutes = minutesSince(voter.started_at);
  const turn = runTurn({
    profile: store.getProfile(id), history, minutesElapsed: minutes,
    demographics: demographicsForPrompt(JSON.parse(voter.demographics || "{}")),
  });
  queueProfileUpdate(id, turn.patch);
  const output = await turn.reply;
  store.addMessage(id, "assistant", output.reply, { answer: output.answer });
  return { reply: output.reply, answer: output.answer, done: output.done, minutes };
}

app.post("/api/voters", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  if (body.consent !== true) return c.json({ error: "Samtykke kreves for å starte." }, 400);
  const topics = rankingWeights(cleanTopicRanking(body.topics));
  const voter = store.createVoter(Boolean(body.consent_pool), cleanDemographics(body.demographics), topics);
  store.addMessage(voter.id, "assistant", OPENING_MESSAGE);
  store.addMessage(voter.id, "user", topicsMessage(topics));
  busy.add(voter.id);
  try {
    const turn = await agentTurn(voter.id);
    return c.json({ voter_id: voter.id, minutes_total: config.interviewMinutes, messages: publicMessages(voter.id), ...turn });
  } finally { busy.delete(voter.id); }
});

const publicMessages = (id: string) => store.getMessages(id).map(({ role, content, meta }) => ({ role, content, answer: meta?.answer ?? null }));

app.get("/api/voters/:id", (c) => {
  const voter = store.getVoter(c.req.param("id"));
  if (!voter) return c.json({ error: "Fant ikke samtalen." }, 404);
  return c.json({
    status: voter.status,
    consent_pool: Boolean(voter.consent_pool),
    minutes: minutesSince(voter.started_at),
    minutes_total: config.interviewMinutes,
    messages: publicMessages(voter.id),
    has_result: Boolean(store.getResult(voter.id)),
  });
});

app.post("/api/voters/:id/messages", async (c) => {
  const id = c.req.param("id");
  const voter = store.getVoter(id);
  if (!voter) return c.json({ error: "Fant ikke samtalen." }, 404);
  if (voter.status === "finished") return c.json({ error: "Samtalen er avsluttet." }, 409);
  const { content } = await c.req.json();
  if (typeof content !== "string" || !content.trim()) return c.json({ error: "Tom melding." }, 400);
  if (content.length > 4000) return c.json({ error: "Meldingen er for lang." }, 400);
  if (busy.has(id)) return c.json({ error: "Vent på forrige svar." }, 429);
  busy.add(id);
  try {
    store.addMessage(id, "user", content.trim());
    return c.json(await agentTurn(id));
  } catch (e) {
    // Remove the unanswered user message so the voter can resend it.
    store.db.prepare("DELETE FROM messages WHERE id = (SELECT MAX(id) FROM messages WHERE voter_id = ? AND role = 'user')").run(id);
    throw e;
  } finally {
    busy.delete(id);
  }
});

/** The maps are computed on every view so the users' median stays current; they are not stored. */
function withMaps(id: string, result: object) {
  const others = store.poolVoters().filter((v) => v.id !== id).map((v) => JSON.parse(v.json));
  return { ...result, maps: buildMaps(store.getProfile(id), others), maps_method: mapsMethod };
}

app.post("/api/voters/:id/finish", async (c) => {
  const id = c.req.param("id");
  const voter = store.getVoter(id);
  if (!voter) return c.json({ error: "Fant ikke samtalen." }, 404);
  const existing = store.getResult(id);
  if (existing) return c.json(withMaps(id, existing));
  if (busy.has(id)) return c.json({ error: "Vent litt." }, 429);
  busy.add(id);
  try {
    await profileUpdates.get(id);
    const profile = store.getProfile(id);
    if (profile.positions.length < 3) return c.json({ error: "Vi vet for lite om hva du mener ennå. Svar på noen flere spørsmål først." }, 400);
    const scores = scoreParties(profile);
    const explanation = await explainMatch(profile, scores);
    const result = { scores, explanation, created_at: new Date().toISOString() };
    store.saveResult(id, result);
    store.finishVoter(id);
    return c.json(withMaps(id, result));
  } finally {
    busy.delete(id);
  }
});

app.get("/api/voters/:id/result", (c) => {
  const r = store.getResult(c.req.param("id"));
  return r ? c.json(withMaps(c.req.param("id"), r)) : c.json({ error: "Ingen resultat ennå." }, 404);
});

app.get("/api/voters/:id/profile", (c) => {
  if (!store.getVoter(c.req.param("id"))) return c.json({ error: "Fant ikke profilen." }, 404);
  return c.json(store.getProfile(c.req.param("id")));
});

app.post("/api/voters/:id/pool-consent", async (c) => {
  const { consent_pool } = await c.req.json();
  store.setPoolConsent(c.req.param("id"), Boolean(consent_pool));
  return c.json({ ok: true });
});

app.delete("/api/voters/:id", (c) => {
  store.deleteVoter(c.req.param("id"));
  return c.json({ ok: true });
});

// ---------- Public reference data ----------

app.get("/api/parties", (c) =>
  c.json({
    issues,
    parties: parties.map(({ id, name, short, color, source, extracted_at, extracted_by, positions }) => ({ id, name, short, color, source, extracted_at, extracted_by, positions })),
  }),
);
app.get("/api/constitution", (c) => c.text(readFileSync("CONSTITUTION.md", "utf8")));
app.get("/constitution.md", (c) => c.text(readFileSync("CONSTITUTION.md", "utf8")));

// ---------- Admin ----------

app.use("/api/admin/*", async (c, next) => {
  if (!config.adminToken) return c.json({ error: "ADMIN_TOKEN er ikke satt på serveren." }, 503);
  if (c.req.header("authorization") !== `Bearer ${config.adminToken}`) return c.json({ error: "Ikke tilgang." }, 401);
  await next();
});
app.get("/api/admin/stats", (c) => c.json({ ...store.stats(), backend: config.llmBackend, model: config.model, pool_model: config.poolModel }));
app.get("/api/admin/pool", (c) => c.json(listPoolQueries()));
app.post("/api/admin/pool", async (c) => {
  const { question } = await c.req.json();
  if (typeof question !== "string" || question.trim().length < 5) return c.json({ error: "Skriv et spørsmål." }, 400);
  return c.json(await pollPool(question.trim()));
});

// ---------- Static frontend ----------

app.use("/*", serveStatic({ root: "./public" }));

serve({ fetch: app.fetch, port: config.port }, () => {
  console.log(`Valgomat kjører på http://localhost:${config.port} (LLM: ${config.llmBackend}, modell: ${config.model}, ${parties.length} partier)`);
});
