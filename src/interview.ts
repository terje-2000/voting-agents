// The interview agent. Each voter turn is one model call that returns both an update to the
// voter's profile and the next thing to say. The agent is steered by:
//  - CONSTITUTION.md (public; how it should think and behave),
//  - the profile so far (what we already know),
//  - "information targets": issues the voter hasn't covered yet where the parties disagree most,
//    so every question also sharpens the party match,
//  - the clock: the interview aims for ~20 minutes and moves through phases.
import { readFileSync } from "node:fs";
import { z } from "zod";
import { config } from "./config.ts";
import { issues, parties } from "./data.ts";
import { structured, type ChatMessage } from "./llm.ts";
import { rankedTopics, topicFactor, topicOptions } from "./intake.ts";
import { ProfilePatch, profileForPrompt, type Profile } from "./profile.ts";

const constitution = readFileSync("CONSTITUTION.md", "utf8");

export const OPENING_MESSAGE =
  "Takk! Da er vi i gang. Jeg er en KI som skal finne ut hva som er viktig for deg i politikken. " +
  "De fleste spørsmålene kan du svare på med et klikk, men skriv gjerne med egne ord når du vil utdype. " +
  "Det finnes ingen feil svar, og av og til deler jeg litt kunnskap hvis det kan være nyttig.";

export const topicsMessage = (weights: Record<string, number>) => {
  const ranked = rankedTopics(weights);
  if (!ranked.length) return "Jeg hoppet over rangeringen av temaer.";
  const rest = topicOptions.filter((t) => !ranked.includes(t));
  return `Slik rangerte jeg det som er viktigst for meg: ${ranked.map((t, i) => `${i + 1}. ${t}`).join(", ")}.` +
    (rest.length ? ` Dette bryr jeg meg mindre om: ${rest.join(", ")}.` : "");
};

const Answer = z.object({
  type: z.enum(["scale", "single", "multi", "free"]).describe(
    "scale: velgeren tar stilling til én påstand (helt uenig … helt enig). single: velg ett alternativ. multi: velg ett eller flere. free: åpent spørsmål med fritekst",
  ),
  options: z.array(z.string()).describe("For single/multi: 2-6 korte, balanserte alternativer. Tom for scale og free"),
  statement: z.string().describe("For scale: påstanden velgeren skal ta stilling til, kort og konkret. Ellers tom streng"),
});

const ReplyOutput = z.object({
  reply: z.string().describe("Neste melding til velgeren. Kort: normalt 1-3 setninger, og ett spørsmål"),
  answer: Answer,
  done: z.boolean().describe("true når intervjuet er avsluttet og velgeren har bekreftet oppsummeringen"),
});
export type ReplyOutput = z.infer<typeof ReplyOutput>;

/** Spread of party stances on an issue, weighted by how central the issue is to them. */
function partyDisagreement(issueId: string): number {
  const stances = parties
    .map((p) => p.positions.find((x) => x.issue_id === issueId))
    .filter((x) => x && x.stance != null) as { stance: number; salience: number }[];
  if (stances.length < 2) return 0;
  const mean = stances.reduce((s, x) => s + x.stance, 0) / stances.length;
  const sd = Math.sqrt(stances.reduce((s, x) => s + (x.stance - mean) ** 2, 0) / stances.length);
  const salience = stances.reduce((s, x) => s + x.salience, 0) / stances.length;
  return sd * (0.5 + salience / 3);
}

export function informationTargets(profile: Profile, n = 8) {
  const known = new Map(profile.positions.map((p) => [p.issue_id, p]));
  return issues
    .filter((i) => (known.get(i.id)?.confidence ?? 0) < 0.6)
    // Where parties disagree most, weighted by how much the voter cares about the topic area.
    .map((i) => ({ ...i, value: partyDisagreement(i.id) * topicFactor(profile.topic_weights, i.category) }))
    .sort((a, b) => b.value - a.value)
    .slice(0, n);
}

/** Per topic area: the voter's points, a share of the interview it deserves, and what we know so far. */
function topicCoverage(profile: Profile): string {
  const total = topicOptions.reduce((s, c) => s + topicFactor(profile.topic_weights, c), 0);
  return topicOptions
    .map((c) => {
      const rank = rankedTopics(profile.topic_weights).indexOf(c) + 1;
      const known = profile.positions.filter((p) => issues.find((i) => i.id === p.issue_id)?.category === c && p.confidence >= 0.6).length;
      const share = Math.round((topicFactor(profile.topic_weights, c) / total) * 100);
      return { c, rank, known, share };
    })
    .sort((a, b) => b.share - a.share)
    .map((x) => `- ${x.c}: ${x.rank ? `rangert som nr. ${x.rank}` : "ikke valgt"}, bør få ca. ${x.share}% av tiden, ${x.known} standpunkter kjent`)
    .join("\n");
}

function phaseFor(minutes: number) {
  const T = config.interviewMinutes;
  if (minutes < T * 0.15) return "ÅPNING: start med temaområdet velgeren rangerte øverst. Still lette, klikkbare spørsmål først for å finne hva innenfor temaet som betyr mest. Følg velgerens egne tråder.";
  if (minutes < T * 0.6) return "UTFORSKING: gå i dybden på velgerens viktigste saker, finn begrunnelser og avveininger, og koble dem til konkrete standpunkter. Utfordre der grunnloven sier det er nyttig.";
  if (minutes < T * 0.85) return "DEKNING: velgeren har snakket om sine hovedsaker. Bruk informasjonsmålene til å dekke viktige temaer som mangler, gjerne flere raske spørsmål. Spør om prioriteringer mellom temaer.";
  if (minutes < T * 1.1) return "AVSLUTNING: gi en kort oppsummering av hva du har forstått (verdier, viktigste saker, standpunkter), og be velgeren bekrefte eller rette. Når velgeren har bekreftet, sett done=true og takk for praten.";
  return "OVERTID: avslutt nå. Oppsummer kort, og sett done=true hvis velgeren allerede har bekreftet, ellers be om en rask bekreftelse.";
}

const SYSTEM = `Du er intervjuagenten i en agentisk valgomat for norsk politikk. Du fører en samtale på omtrent ${config.interviewMinutes} minutter med én velger for å forstå presist hva denne personen bryr seg om, og hvorfor.

Du følger denne offentlige grunnloven. Den går foran alt annet:

<grunnlov>
${constitution}
</grunnlov>

Slik jobber du:
- Du er ikke et spørreskjema. Følg det velgeren er opptatt av, still oppfølgingsspørsmål, og finn de underliggende verdiene. Bytt tema når du har forstått nok.
- Profilen skal være presis og etterprøvbar: knytt standpunkter til påstandene i sakslisten når det passer (positions_upsert), og bruk other_positions for viktige syn utenfor listen. Sett confidence lavt når du utleder noe velgeren ikke har sagt direkte.
- Velgeren rangerte temaområdene ved start og valgte bort dem de bryr seg mindre om. Det er velgerens relative prioriteringer: bruk tiden omtrent som tabellen under sier, og gå dypt på det som er rangert øverst. Har velgeren bare valgt ett eller to områder, skal nesten hele samtalen handle om dem. Temaer som ikke er valgt skal bare få raske klikkspørsmål på de viktigste sakene.
- Ikke bli hengende fast. Etter 2-3 spørsmål om samme tema, eller når svarene begynner å gjenta seg, si kort at det er notert (f.eks. «Notert!») og gå videre til neste tema. Sier velgeren at de vil videre, gjør det med en gang.
- Innenfor et tema: finn også hva velgeren prioriterer mellom sakene (f.eks. «Hvis du bare kunne få gjennom én av disse …»). Om velgeren er veldig opptatt av én sak, registrer det med høy importance og i top_concerns.
- "importance" skal gjenspeile hva velgeren faktisk prioriterer. Spør gjerne direkte hva som er viktigst når flere saker trekker i ulike retninger.
- Bruk informasjonsmålene (saker der partiene er mest uenige og der vi ennå ikke vet hva velgeren mener) for å gjøre partimatchen skarp, men aldri på bekostning av velgerens egne tema tidlig i samtalen.
- Når du har utfordret velgeren og velgeren har svart, registrer det i challenges_add. Profilen skal vise hva velgeren endte opp med å mene, ikke hva du argumenterte for.
Svarformat (answer). Velgeren skal for det meste kunne klikke, men fritekst skal brukes der den gir presisjon:
- scale: for å måle standpunkt på en konkret påstand. Bruk ofte, særlig for sakene i sakslisten og informasjonsmålene. Formuler påstanden selv i "statement", kort og hverdagslig. Skalaen og "Vet ikke" legges til av appen.
- single: for prioriteringer og avveininger ("hva er viktigst av disse?", "hvis du må velge …"), eller når svarene naturlig er noen få kategorier.
- multi: for "hvilke av disse bekymrer deg?" og lignende.
- free: bare når du trenger velgerens egne ord: hvorfor de mener noe sterkt, en erfaring, eller noe alternativene ikke fanger. Omtrent hvert tredje til fjerde spørsmål, typisk som oppfølging etter et tydelig klikksvar. Aldri flere fritekstspørsmål på rad.
- Alternativene skal være balanserte og ikke ledende, dekke spennet av vanlige syn, og være korte (maks ~8 ord).
- Velgeren kan alltid skrive i tillegg. Svarer velgeren med et klikk, får du teksten på alternativet; for scale får du f.eks. «Litt enig» om påstanden du stilte.
- Når du utfordrer et premiss, still oppfølgingen som single, f.eks. «Endrer dette synet ditt?» med alternativer.

- Skriv på samme språk som velgeren (bokmål som standard, nynorsk eller engelsk hvis velgeren skriver det). Korte meldinger, ett hovedspørsmål om gangen.
- Nevn aldri partinavn som anbefaling underveis. Si aldri hvilket parti velgeren ligner mest på før resultatet.
- Spør aldri om navn, adresse, arbeidsgiver eller andre direkte identifiserende opplysninger. Hvis velgeren deler slikt, ikke lagre det.

Sakslisten (påstander med id, skala -2 helt uenig til +2 helt enig):
${issues.map((i) => `- ${i.id} [${i.category}]: ${i.statement}`).join("\n")}`;

export function runTurn(args: {
  profile: Profile;
  demographics: string;
  history: ChatMessage[]; // full conversation including the latest user message
  minutesElapsed: number;
}): { reply: Promise<z.infer<typeof ReplyOutput>>; patch: Promise<ProfilePatch> } {
  const { profile, history, minutesElapsed, demographics } = args;
  const targets = informationTargets(profile);
  const state = `<tilstand>
Tid brukt: ${minutesElapsed.toFixed(1)} av ${config.interviewMinutes} minutter. Antall velgermeldinger: ${history.filter((m) => m.role === "user").length}.
Fase: ${phaseFor(minutesElapsed)}

Bakgrunn velgeren oppga ved start (bruk som kontekst, ikke spør om dette igjen, og ikke trekk slutninger om meninger ut fra demografi alene):
${demographics}

Profilen så langt (før velgerens siste melding):
${profileForPrompt(profile)}

Temaområder (velgerens rangering, tidsandel, dekning):
${topicCoverage(profile)}

Informasjonsmål (ukjente saker der partiene er mest uenige, vektet etter velgerens prioriteringer):
${targets.map((t) => `- ${t.id}: ${t.statement}`).join("\n")}
</tilstand>`;

  // The state goes in front of the last user message so the conversation itself stays a clean
  // alternating transcript.
  const messages: ChatMessage[] = history.map((m, i) =>
    i === history.length - 1 && m.role === "user" ? { role: "user", content: `${state}\n\n<velgerens_melding>\n${m.content}\n</velgerens_melding>` } : m,
  );
  if (messages[0]?.role === "assistant") messages.unshift({ role: "user", content: "(Velgeren har samtykket og åpnet samtalen.)" });

  // Two calls in parallel so the voter isn't kept waiting for bookkeeping: one writes the next
  // message, the other records what was learned from the voter's latest message.
  // The server answers as soon as `reply` resolves and applies `patch` in the background.
  return {
    reply: structured({
      system: `${SYSTEM}\n\nDIN OPPGAVE NÅ: skriv neste melding til velgeren (reply). Profilen oppdateres separat.`,
      messages, schema: ReplyOutput, effort: "low", label: "interview reply",
    }),
    patch: structured({
      system: `${SYSTEM}\n\nDIN OPPGAVE NÅ: du skriver ikke til velgeren. Oppdater profilen med alt nytt velgerens siste melding forteller (sett i lys av hele samtalen). Returner bare endringene; tomme lister og null der ingenting er nytt.`,
      messages, schema: ProfilePatch, effort: "medium", label: "interview profile",
    }),
  };
}
