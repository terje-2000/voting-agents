// Voter agents: each finished profile can be asked a new policy question and answers on the
// voter's behalf, saying how confident it is that the voter would actually agree. The admin
// polls the whole pool and gets an aggregated picture.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { config } from "./config.ts";
import { db, poolVoters } from "./db.ts";
import { structured } from "./llm.ts";
import { profileForPrompt, type Profile } from "./profile.ts";

export const AgentAnswer = z.object({
  stance: z.number().int().describe("-2 sterkt imot, -1 imot, 0 nøytral/delt, 1 for, 2 sterkt for"),
  importance: z.number().int().describe("0-3: hvor viktig saken trolig er for velgeren"),
  confidence: z.number().describe("0-1: hvor godt profilen faktisk støtter dette svaret. Lav når du ekstrapolerer"),
  reasoning: z.string().describe("1-3 setninger, i jeg-form som velgerens representant, som viser til verdiene/sakene i profilen"),
  conditions: z.string().describe("Hva som ville fått velgeren til å endre syn, eller tom streng"),
});
export type AgentAnswer = z.infer<typeof AgentAnswer>;

const AGENT_SYSTEM = `Du er en stemmeagent som representerer én bestemt norsk velger. Du kjenner velgeren bare gjennom profilen under, som er bygget fra et intervju med velgeren selv.
Svar på politiske spørsmål slik denne velgeren mest sannsynlig ville svart, ikke slik du selv mener.
- Bygg på velgerens uttrykte verdier, prioriteringer, røde linjer og avveininger.
- Når profilen ikke sier noe direkte, resonner fra verdiene, men sett confidence lavt og si at det er en slutning.
- Har velgeren hørt motargumenter (challenges), ta hensyn til hva velgeren endte opp med å mene.
- Vær ærlig om usikkerhet. Ikke gjør velgeren mer ekstrem eller mer moderat enn profilen tilsier.`;

export async function askAgent(profile: Profile, question: string): Promise<AgentAnswer> {
  return structured({
    system: `${AGENT_SYSTEM}\n\n<profil>\n${profileForPrompt(profile)}\n</profil>`,
    messages: [{ role: "user", content: `Politisk spørsmål: ${question}\n\nHvordan ville velgeren stilt seg?` }],
    schema: AgentAnswer,
    model: config.poolModel,
    effort: "low",
    label: "voter agent",
  });
}

const PoolSummary = z.object({
  summary: z.string().describe("3-6 setninger om hva velgerne mener og hvorfor"),
  arguments_for: z.array(z.object({ argument: z.string(), share: z.string().describe("omtrent hvor stor andel som bruker argumentet") })),
  arguments_against: z.array(z.object({ argument: z.string(), share: z.string() })),
  conditions_for_support: z.array(z.string()).describe("Utforminger eller betingelser som kunne gitt bredere støtte"),
  policy_recommendation: z.string().describe("En konkret anbefaling for hvordan politikken bør utformes for å best ivareta velgernes samlede preferanser, med begrunnelse"),
});

export interface PoolResult {
  id: string;
  question: string;
  n: number;
  distribution: Record<string, number>;
  weighted_support: number; // -2..2, weighted by importance and confidence
  mean_confidence: number;
  summary: z.infer<typeof PoolSummary> | null;
}

/** Asks every voter agent in the pool (finished + consented). Runs a few at a time. */
export async function pollPool(question: string, concurrency = 4): Promise<PoolResult> {
  const id = randomUUID();
  db.prepare("INSERT INTO pool_queries (id, question, created_at, status) VALUES (?, ?, ?, 'running')").run(id, question, new Date().toISOString());
  const voters = poolVoters();
  const answers: AgentAnswer[] = [];
  const queue = [...voters];
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (queue.length) {
      const v = queue.shift()!;
      try {
        const a = await askAgent(JSON.parse(v.json), question);
        answers.push(a);
        db.prepare("INSERT INTO pool_answers (query_id, voter_id, json) VALUES (?, ?, ?)").run(id, v.id, JSON.stringify(a));
      } catch (e) { console.error("agent failed", v.id, e); }
    }
  }));

  const distribution: Record<string, number> = { "-2": 0, "-1": 0, "0": 0, "1": 0, "2": 0 };
  let num = 0, den = 0;
  for (const a of answers) {
    const s = Math.max(-2, Math.min(2, a.stance));
    distribution[String(s)]++;
    const w = (a.importance + 1) * a.confidence;
    num += w * s; den += w;
  }
  const result: PoolResult = {
    id, question, n: answers.length, distribution,
    weighted_support: den ? num / den : 0,
    mean_confidence: answers.length ? answers.reduce((s, a) => s + a.confidence, 0) / answers.length : 0,
    summary: null,
  };
  if (answers.length) {
    result.summary = await structured({
      system: "Du er en nøytral policyanalytiker. Du får svarene fra et utvalg stemmeagenter som representerer ekte norske velgere. Oppsummer presist og upartisk, og lag en anbefaling som best ivaretar velgernes samlede preferanser (vekt etter viktighet og sikkerhet, og ta hensyn til minoriteter med sterke preferanser). Si tydelig at utvalget ikke er representativt for befolkningen med mindre det er vektet.",
      messages: [{ role: "user", content: `Spørsmål: ${question}\n\nFordeling (stance -2..2): ${JSON.stringify(distribution)}. Vektet støtte: ${result.weighted_support.toFixed(2)}.\n\nSvar:\n${answers.map((a, i) => `${i + 1}. stance ${a.stance}, viktighet ${a.importance}, sikkerhet ${a.confidence.toFixed(2)}: ${a.reasoning}${a.conditions ? ` (Betingelser: ${a.conditions})` : ""}`).join("\n")}` }],
      schema: PoolSummary,
      effort: "high",
      label: "pool summary",
    });
  }
  db.prepare("UPDATE pool_queries SET status = 'done', summary_json = ? WHERE id = ?").run(JSON.stringify(result), id);
  return result;
}

export function listPoolQueries() {
  return (db.prepare("SELECT id, question, created_at, status, summary_json FROM pool_queries ORDER BY created_at DESC LIMIT 50").all() as any[])
    .map((r) => ({ ...r, result: r.summary_json ? JSON.parse(r.summary_json) : null, summary_json: undefined }));
}
