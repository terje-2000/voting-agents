// Party match. The score is computed transparently in code from the voter's positions and the
// parties' programme positions; the model only writes the explanation on top of those numbers.
import { z } from "zod";
import { issueById, parties, type Party } from "./data.ts";
import { topicFactor } from "./intake.ts";
import { structured } from "./llm.ts";
import { profileForPrompt, type Profile } from "./profile.ts";

const IMPORTANCE_WEIGHT = [0.25, 1, 2, 4]; // importance 0..3

export interface IssueComparison {
  issue_id: string;
  statement: string;
  voter_stance: number;
  importance: number;
  party_stance: number;
  agreement: number; // 0..1
  weight: number;
  party_summary: string;
  quote: string;
  page: number | null;
}
export interface PartyScore {
  party_id: string;
  name: string;
  short: string;
  color: string;
  score: number; // 0..100
  coverage: number; // share of the voter's weight where the party has a position
  comparisons: IssueComparison[];
}

export function scoreParties(profile: Profile): PartyScore[] {
  return parties
    .map((party) => scoreParty(profile, party))
    .sort((a, b) => b.score - a.score);
}

function scoreParty(profile: Profile, party: Party): PartyScore {
  let num = 0, den = 0, totalWeight = 0;
  const comparisons: IssueComparison[] = [];
  for (const v of profile.positions) {
    // Importance from the conversation × the voter's own points for the topic area.
    const category = issueById.get(v.issue_id)?.category ?? "";
    const w = IMPORTANCE_WEIGHT[v.importance] * v.confidence * topicFactor(profile.topic_weights, category);
    totalWeight += w;
    const p = party.positions.find((x) => x.issue_id === v.issue_id);
    if (!p || p.stance == null) continue;
    // A party that barely mentions an issue counts a bit less than one that makes it a priority.
    const weight = w * (0.6 + 0.4 * (p.salience / 3));
    const agreement = 1 - Math.abs(v.stance - p.stance) / 4;
    num += weight * agreement;
    den += weight;
    comparisons.push({
      issue_id: v.issue_id, statement: issueById.get(v.issue_id)?.statement ?? v.issue_id,
      voter_stance: v.stance, importance: v.importance, party_stance: p.stance, agreement, weight,
      party_summary: p.summary, quote: p.quote, page: p.page,
    });
  }
  comparisons.sort((a, b) => b.weight - a.weight);
  return {
    party_id: party.id, name: party.name, short: party.short, color: party.color,
    score: den ? Math.round((num / den) * 100) : 0,
    coverage: totalWeight ? den / totalWeight : 0,
    comparisons,
  };
}

const Explanation = z.object({
  headline: z.string().describe("Én eller to setninger om resultatet, i andre person (du)"),
  parties: z.array(
    z.object({
      party_id: z.string(),
      explanation: z.string().describe("2-4 setninger om hvorfor partiet passer eller ikke passer, med konkrete saker velgeren bryr seg om"),
      best_match_on: z.array(z.string()).describe("Saker (korte navn) der partiet passer best"),
      biggest_differences: z.array(z.string()).describe("Saker (korte navn) der partiet avviker mest fra velgeren"),
    }),
  ),
  red_line_notes: z.array(z.string()).describe("Steder der et parti bryter med en av velgerens røde linjer. Tom liste hvis ingen"),
  caveats: z.array(z.string()).describe("Viktige forbehold, f.eks. saker velgeren bryr seg om som ikke fanges av programmene, eller lav sikkerhet"),
});
export type Explanation = z.infer<typeof Explanation>;

export async function explainMatch(profile: Profile, scores: PartyScore[]): Promise<Explanation> {
  const top = scores.slice(0, 4);
  const table = scores
    .map((s) => `${s.short} (${s.party_id}): ${s.score}%`)
    .join(", ");
  const details = top
    .map((s) => `## ${s.name} (${s.party_id}) ${s.score}%\n` +
      s.comparisons.slice(0, 12).map((c) => `- ${c.issue_id}: velger ${c.voter_stance} (viktighet ${c.importance}), parti ${c.party_stance}. Programmet: ${c.party_summary}`).join("\n"))
    .join("\n\n");
  return structured({
    system: "Du forklarer resultatet fra en norsk valgomat til en velger. Vær upartisk, konkret og varm. Ikke anbefal noe parti; forklar hvorfor treffet ble som det ble. Poengene er beregnet i kode; ikke endre dem. Skriv på samme språk som profilen (bokmål som standard).",
    messages: [{ role: "user", content: `Velgerens profil:\n${profileForPrompt(profile)}\n\nPoeng for alle partier: ${table}\n\nDetaljer for de beste:\n${details}\n\nForklar resultatet for disse partiene: ${top.map((s) => s.party_id).join(", ")}. Ta med velgerens synspunkter utenfor sakslisten (other_positions) og røde linjer der de er relevante for partiene.` }],
    schema: Explanation,
    effort: "medium",
    label: "explain match",
  });
}
