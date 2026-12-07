// The voter profile is the persistent "voting agent": a structured, evidence-backed picture of
// what this voter believes and cares about. The interview fills it in turn by turn; the voter
// agent later answers new policy questions from it.
import { z } from "zod";
import { issues } from "./data.ts";

const issueIds = issues.map((i) => i.id) as [string, ...string[]];

export interface IssuePosition {
  issue_id: string;
  stance: number; // -2..2
  importance: number; // 0-3
  confidence: number; // 0-1: hvor sikre vi er på at dette er velgerens syn
  evidence: string; // velgerens egne ord / parafrase
  nuance: string;
}
export interface Profile {
  /** Weight of each topic area from the voter's ranking at the start (sums to 10): their relative priorities. */
  topic_weights: Record<string, number>;
  summary: string;
  life_context: string[];
  core_values: { value: string; weight: number; evidence: string }[];
  top_concerns: { topic: string; why: string; intensity: number }[];
  positions: IssuePosition[];
  other_positions: { topic: string; stance: string; importance: number; evidence: string }[];
  red_lines: string[];
  tradeoffs: { dilemma: string; choice: string; evidence: string }[];
  /** Times the agent challenged a factual premise or likely consequence (CONSTITUTION.md §5-6). */
  challenges: { topic: string; voter_claim: string; information_given: string; voter_reaction: string; changed_view: boolean }[];
  open_questions: string[];
}

export const emptyProfile = (): Profile => ({
  topic_weights: {},
  summary: "",
  life_context: [],
  core_values: [],
  top_concerns: [],
  positions: [],
  other_positions: [],
  red_lines: [],
  tradeoffs: [],
  challenges: [],
  open_questions: [],
});

/** What the interviewer may change in one turn. Upserts are keyed by issue_id / value / topic. */
export const ProfilePatch = z.object({
  summary: z.string().nullable().describe("Ny samlet beskrivelse av velgeren (3-6 setninger), eller null hvis uendret"),
  life_context_add: z.array(z.string()).describe("Nye livssituasjon-fakta som påvirker politiske syn. Aldri navn, adresse eller andre direkte identifikatorer"),
  core_values_upsert: z.array(z.object({ value: z.string(), weight: z.number().int().describe("1-5"), evidence: z.string() })),
  top_concerns_upsert: z.array(z.object({ topic: z.string(), why: z.string(), intensity: z.number().int().describe("1-5") })),
  positions_upsert: z.array(
    z.object({
      issue_id: z.enum(issueIds),
      stance: z.number().int().describe("-2 helt uenig ... +2 helt enig med påstanden"),
      importance: z.number().int().describe("0 likegyldig, 1 litt, 2 viktig, 3 svært viktig"),
      confidence: z.number().describe("0-1: hvor tydelig velgeren har uttrykt dette (direkte svar ~0.8-1, utledet ~0.3-0.6)"),
      evidence: z.string().describe("Kort sitat eller parafrase av hva velgeren sa"),
      nuance: z.string().describe("Forbehold, betingelser eller begrunnelse. Tom streng hvis ingen"),
    }),
  ),
  other_positions_upsert: z.array(z.object({ topic: z.string(), stance: z.string(), importance: z.number().int().describe("0-3"), evidence: z.string() })),
  red_lines_add: z.array(z.string()),
  tradeoffs_add: z.array(z.object({ dilemma: z.string(), choice: z.string(), evidence: z.string() })),
  challenges_add: z
    .array(z.object({ topic: z.string(), voter_claim: z.string(), information_given: z.string(), voter_reaction: z.string(), changed_view: z.boolean() }))
    .describe("Legg til en oppføring når velgeren har reagert på en utfordring du ga i forrige tur"),
  open_questions: z.array(z.string()).nullable().describe("Erstatter listen over ting som fortsatt er uklart, eller null hvis uendret"),
});
export type ProfilePatch = z.infer<typeof ProfilePatch>;

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
const key = (s: string) => s.trim().toLowerCase();

function upsert<T>(list: T[], items: T[], k: (t: T) => string): T[] {
  const out = [...list];
  for (const item of items) {
    const i = out.findIndex((x) => k(x) === k(item));
    if (i >= 0) out[i] = item;
    else out.push(item);
  }
  return out;
}

export function applyPatch(p: Profile, patch: ProfilePatch): Profile {
  return {
    topic_weights: p.topic_weights ?? {},
    summary: patch.summary ?? p.summary,
    life_context: [...new Set([...p.life_context, ...patch.life_context_add])],
    core_values: upsert(p.core_values, patch.core_values_upsert.map((v) => ({ ...v, weight: clamp(v.weight, 1, 5) })), (v) => key(v.value)),
    top_concerns: upsert(p.top_concerns, patch.top_concerns_upsert.map((c) => ({ ...c, intensity: clamp(c.intensity, 1, 5) })), (c) => key(c.topic)),
    positions: upsert(
      p.positions,
      patch.positions_upsert.map((x) => ({
        ...x,
        stance: clamp(x.stance, -2, 2),
        importance: clamp(x.importance, 0, 3),
        confidence: clamp(x.confidence, 0, 1),
      })),
      (x) => x.issue_id,
    ),
    other_positions: upsert(p.other_positions, patch.other_positions_upsert, (x) => key(x.topic)),
    red_lines: [...new Set([...p.red_lines, ...patch.red_lines_add])],
    tradeoffs: [...p.tradeoffs, ...patch.tradeoffs_add],
    challenges: [...(p.challenges ?? []), ...patch.challenges_add],
    open_questions: patch.open_questions ?? p.open_questions,
  };
}

/** Compact text rendering used in prompts. */
export function profileForPrompt(p: Profile): string {
  return JSON.stringify(p, null, 1);
}
