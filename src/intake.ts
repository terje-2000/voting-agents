// The click-only warm-up before the chat: coarse demographics (for weighting the pool later and
// as context for the interview) and the voter's top topics. Every question can be skipped.
// Kept deliberately coarse: no birth date, no postcode, no municipality, nothing that identifies.
import { issues } from "./data.ts";

export const SKIP = "Vil ikke svare";

export const demographicQuestions = [
  { id: "age", label: "Hvor gammel er du?", options: ["Under 18", "18–24", "25–34", "35–44", "45–54", "55–66", "67 eller eldre"] },
  { id: "gender", label: "Kjønn", options: ["Kvinne", "Mann", "Annet"] },
  {
    id: "county", label: "Hvilket fylke bor du i?",
    options: ["Oslo", "Akershus", "Østfold", "Buskerud", "Vestfold", "Telemark", "Innlandet", "Agder", "Rogaland", "Vestland", "Møre og Romsdal", "Trøndelag", "Nordland", "Troms", "Finnmark", "Bor i utlandet"],
  },
  { id: "place", label: "Hva slags sted bor du på?", options: ["Storby", "Mellomstor by", "Tettsted", "Bygd/spredtbygd"] },
  { id: "education", label: "Høyeste fullførte utdanning", options: ["Grunnskole", "Videregående/fagbrev", "Høyskole/universitet, inntil 4 år", "Høyskole/universitet, mer enn 4 år"] },
  { id: "work", label: "Hva gjør du til daglig?", options: ["Jobber i offentlig sektor", "Jobber i privat sektor", "Selvstendig/egen bedrift", "Student/elev", "Pensjonist", "Uføretrygdet/sykmeldt", "Arbeidssøker", "Hjemmeværende/annet"] },
  { id: "household", label: "Har du barn under 18 år i husholdningen?", options: ["Ja", "Nei"] },
  { id: "income", label: "Husholdningens samlede inntekt før skatt", options: ["Under 400 000 kr", "400 000–700 000 kr", "700 000–1 000 000 kr", "1–1,5 millioner kr", "Over 1,5 millioner kr"] },
  { id: "vote2025", label: "Hva stemte du ved stortingsvalget i 2025?", options: ["Arbeiderpartiet", "Fremskrittspartiet", "Høyre", "Senterpartiet", "SV", "Rødt", "MDG", "KrF", "Venstre", "Annet parti", "Stemte blankt", "Stemte ikke", "Hadde ikke stemmerett"] },
  { id: "certainty", label: "Hvor sikker er du på hva du ville stemt i dag?", options: ["Helt sikker", "Ganske sikker", "Usikker", "Aner ikke"] },
] as const;

/** Topic areas the voter ranks: the categories of the issue list. */
export const topicOptions = [...new Set(issues.map((i) => i.category))];

/** Each step down the ranking keeps this share of the weight above it. Steep enough that the top
 * one or two areas dominate, so ranking still says something about how much, not only the order. */
const RANK_DECAY = 0.7;
/** The weights always add up to this, so topicFactor treats every ranking on the same scale. */
const WEIGHT_TOTAL = 10;

export type Demographics = Record<string, string>;

export function cleanDemographics(input: unknown): Demographics {
  const out: Demographics = {};
  if (!input || typeof input !== "object") return out;
  for (const q of demographicQuestions) {
    const v = (input as Record<string, unknown>)[q.id];
    if (typeof v === "string" && ((q.options as readonly string[]).includes(v) || v === SKIP)) out[q.id] = v;
  }
  return out;
}

export type TopicWeights = Record<string, number>;

/** The voter's ranking: the areas they picked, most important first. Areas they left out count as
 * "matters little". Someone who picks only one area gets all the weight there. */
export function cleanTopicRanking(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  return [...new Set(input.filter((t): t is string => typeof t === "string" && topicOptions.includes(t)))];
}

export function rankingWeights(ranking: string[]): TopicWeights {
  const raw = ranking.map((_, i) => RANK_DECAY ** i);
  const sum = raw.reduce((a, b) => a + b, 0);
  return Object.fromEntries(ranking.map((t, i) => [t, Math.round((raw[i] / sum) * WEIGHT_TOTAL * 100) / 100]));
}

/** Topic areas in the order the voter ranked them (highest weight first). */
export const rankedTopics = (weights: TopicWeights | undefined) =>
  Object.entries(weights ?? {}).filter(([, w]) => w > 0).sort((a, b) => b[1] - a[1]).map(([t]) => t);

/** Relative weight of a topic area for scoring: 1 = average. Areas the voter left out still count a little. */
export function topicFactor(weights: TopicWeights | undefined, category: string): number {
  if (!weights || !Object.keys(weights).length) return 1;
  const raw = (c: string) => (weights[c] ?? 0) + 0.5;
  const mean = topicOptions.reduce((s, c) => s + raw(c), 0) / topicOptions.length;
  return raw(category) / mean;
}

export function demographicsForPrompt(d: Demographics): string {
  const lines = demographicQuestions
    .filter((q) => d[q.id] && d[q.id] !== SKIP)
    .map((q) => `- ${q.label} ${d[q.id]}`);
  return lines.length ? lines.join("\n") : "(velgeren har ikke oppgitt bakgrunnsinformasjon)";
}
