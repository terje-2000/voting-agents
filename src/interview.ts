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
import { ProfilePatch, profileForPrompt, type Profile } from "./profile.ts";

const constitution = readFileSync("CONSTITUTION.md", "utf8");

export const OPENING_MESSAGE =
  "Hei, og takk for at du tar deg tid! Jeg er en KI som skal bli kjent med hva du bryr deg om i politikken. " +
  "Vi snakker i omtrent 20 minutter, og til slutt får du se hvilke partier som passer best med det du har sagt, med begrunnelse og kilder fra partiprogrammene.\n\n" +
  "Det finnes ingen feil svar her. Jeg kommer til å spørre hvorfor du mener ting, og av og til dele kunnskap hvis noe kan være nyttig å vite.\n\n" +
  "For å starte: Fortell litt om hverdagen din. Hva er det som opptar deg mest når du tenker på hvordan det går i Norge, eller i livet ditt?";

const ReplyOutput = z.object({
  reply: z.string().describe("Neste melding til velgeren. Kort og samtalepreget, normalt 1-4 setninger, avslutt som regel med ett spørsmål"),
  quick_replies: z.array(z.string()).describe("0-4 korte svarforslag velgeren kan klikke på, bare når spørsmålet har naturlige svaralternativer"),
  done: z.boolean().describe("true når intervjuet er avsluttet og velgeren har bekreftet oppsummeringen"),
});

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
    .map((i) => ({ ...i, disagreement: partyDisagreement(i.id) }))
    .sort((a, b) => b.disagreement - a.disagreement)
    .slice(0, n);
}

function phaseFor(minutes: number) {
  const T = config.interviewMinutes;
  if (minutes < T * 0.15) return "ÅPNING: bli kjent med livssituasjon og hva som opptar velgeren mest. Følg velgerens egne tråder.";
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
- "importance" skal gjenspeile hva velgeren faktisk prioriterer. Spør gjerne direkte hva som er viktigst når flere saker trekker i ulike retninger.
- Bruk informasjonsmålene (saker der partiene er mest uenige og der vi ennå ikke vet hva velgeren mener) for å gjøre partimatchen skarp, men aldri på bekostning av velgerens egne tema tidlig i samtalen.
- Når du har utfordret velgeren og velgeren har svart, registrer det i challenges_add. Profilen skal vise hva velgeren endte opp med å mene, ikke hva du argumenterte for.
- Skriv på samme språk som velgeren (bokmål som standard, nynorsk eller engelsk hvis velgeren skriver det). Korte meldinger, ett hovedspørsmål om gangen.
- Nevn aldri partinavn som anbefaling underveis. Si aldri hvilket parti velgeren ligner mest på før resultatet.
- Spør aldri om navn, adresse, arbeidsgiver eller andre direkte identifiserende opplysninger. Hvis velgeren deler slikt, ikke lagre det.

Sakslisten (påstander med id, skala -2 helt uenig til +2 helt enig):
${issues.map((i) => `- ${i.id} [${i.category}]: ${i.statement}`).join("\n")}`;

export function runTurn(args: {
  profile: Profile;
  history: ChatMessage[]; // full conversation including the latest user message
  minutesElapsed: number;
}): { reply: Promise<z.infer<typeof ReplyOutput>>; patch: Promise<ProfilePatch> } {
  const { profile, history, minutesElapsed } = args;
  const targets = informationTargets(profile);
  const state = `<tilstand>
Tid brukt: ${minutesElapsed.toFixed(1)} av ${config.interviewMinutes} minutter. Antall velgermeldinger: ${history.filter((m) => m.role === "user").length}.
Fase: ${phaseFor(minutesElapsed)}

Profilen så langt (før velgerens siste melding):
${profileForPrompt(profile)}

Informasjonsmål (ukjente saker der partiene er mest uenige):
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
      messages, schema: ReplyOutput, effort: "medium", label: "interview reply",
    }),
    patch: structured({
      system: `${SYSTEM}\n\nDIN OPPGAVE NÅ: du skriver ikke til velgeren. Oppdater profilen med alt nytt velgerens siste melding forteller (sett i lys av hele samtalen). Returner bare endringene; tomme lister og null der ingenting er nytt.`,
      messages, schema: ProfilePatch, effort: "medium", label: "interview profile",
    }),
  };
}
