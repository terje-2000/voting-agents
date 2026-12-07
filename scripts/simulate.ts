// Calibration harness: a simulated voter (played by Claude from a short persona) goes through the
// full interview, then we score the party match. Personas with a known "home" party let us check
// that the interview + matching recovers it, before testing on real people.
//
// Usage: node scripts/simulate.ts [personaId ...] [--turns=12]
import { writeFileSync, mkdirSync } from "node:fs";
import { z } from "zod";
import { config } from "../src/config.ts";
import { OPENING_MESSAGE, runTurn, topicsMessage } from "../src/interview.ts";
import { structured, type ChatMessage } from "../src/llm.ts";
import { scoreParties } from "../src/match.ts";
import { applyPatch, emptyProfile } from "../src/profile.ts";
import { demographicsForPrompt } from "../src/intake.ts";

const personas = [
  { id: "sykepleier", topics: { "Velferd og helse": 5, "Økonomi og skatt": 3, "Klima, miljø og energi": 2 }, demographics: { age: "35–44", gender: "Kvinne", county: "Buskerud", place: "Mellomstor by", work: "Jobber i offentlig sektor", household: "Ja", vote2025: "Arbeiderpartiet", certainty: "Usikker" }, expected: ["ap", "sv"], text: "Kvinne, 41, sykepleier i Drammen, to barn. Opptatt av bemanning i helsevesenet, at private ikke skal tjene penger på velferd, høye strømpriser og at barna skal ha en god skole. Fagorganisert. Skeptisk til EU. Synes klima er viktig, men vil ikke at vanlige folk skal betale mest. Tror (feilaktig) at Norge bruker mer på bistand enn på forsvar." },
  { id: "bonde", topics: { "Samferdsel og distrikt": 5, "Klima, miljø og energi": 3, "Utenriks og forsvar": 2 }, demographics: { age: "55–66", gender: "Mann", county: "Innlandet", place: "Bygd/spredtbygd", work: "Selvstendig/egen bedrift", household: "Nei", vote2025: "Senterpartiet", certainty: "Ganske sikker" }, expected: ["sp"], text: "Mann, 58, sauebonde i Valdres. Rovdyr tar sauene hans, han er sint på sentralisering, nedlagt lensmannskontor og lokalsykehus som legges ned. Imot EU og skeptisk til EØS. Vil ha billig diesel og lavere bompenger. Kristen kulturarv betyr noe for ham, men han er ikke veldig religiøs." },
  { id: "grunder", topics: { "Næring og eierskap": 4, "Økonomi og skatt": 4, "Verdier og samfunn": 2 }, demographics: { age: "25–34", gender: "Kvinne", county: "Oslo", place: "Storby", work: "Selvstendig/egen bedrift", household: "Nei", vote2025: "Høyre", certainty: "Usikker" }, expected: ["h", "v", "frp"], text: "Kvinne, 33, gründer i et teknologiselskap i Oslo. Synes formuesskatten driver gründere ut av landet. Liberal i verdispørsmål (abort, bioteknologi, narkotika). Positiv til EU og NATO. Vil ha kjernekraft. Opptatt av KI og at offentlig sektor er treg." },
  { id: "student", topics: { "Klima, miljø og energi": 6, "Bolig": 2, "Innvandring og integrering": 2 }, demographics: { age: "18–24", gender: "Annet", county: "Vestland", place: "Storby", work: "Student/elev", household: "Nei", vote2025: "SV", certainty: "Usikker" }, expected: ["mdg", "sv", "r"], text: "Ikke-binær, 22, student i Bergen. Klimakrisen er det viktigste av alt, vil stanse oljeletingen. Opptatt av boligpriser og leiemarkedet. Vil ha mer rettferdig fordeling, ta inn flere flyktninger og avkriminalisere narkotika. Imot at Oljefondet investerer i okkupasjon." },
  { id: "pensjonist", topics: { "Innvandring og integrering": 4, "Økonomi og skatt": 3, "Samferdsel og distrikt": 3 }, demographics: { age: "67 eller eldre", gender: "Mann", county: "Rogaland", place: "Mellomstor by", work: "Pensjonist", household: "Nei", vote2025: "Fremskrittspartiet", certainty: "Helt sikker" }, expected: ["frp"], text: "Mann, 70, pensjonert håndverker i Sandnes. Synes det kommer for mange innvandrere, at skatter og avgifter er for høye, og at bompenger er ran. Vil ha mer oljepenger til eldreomsorg og veier. Imot EU. Liker ikke vindmøller." },
];

const turnsArg = process.argv.find((a) => a.startsWith("--turns="));
const TURNS = turnsArg ? Number(turnsArg.split("=")[1]) : 12;
const only = process.argv.slice(2).filter((a) => !a.startsWith("--"));
mkdirSync("data/simulations", { recursive: true });

const VoterReply = z.object({ reply: z.string() });

const SCALE = ["Helt uenig", "Litt uenig", "Nøytral", "Litt enig", "Helt enig", "Vet ikke"];

async function simulate(persona: (typeof personas)[number]) {
  const topics = persona.topics as unknown as Record<string, number>;
  let profile = { ...emptyProfile(), topic_weights: topics };
  const history: ChatMessage[] = [{ role: "assistant", content: OPENING_MESSAGE }, { role: "user", content: topicsMessage(topics) }];
  const demographics = demographicsForPrompt(persona.demographics as Record<string, string>);
  const formats: Record<string, number> = {};
  for (let turn = 0; turn < TURNS; turn++) {
    const minutes = (turn / TURNS) * config.interviewMinutes;
    const t = runTurn({ profile, history, minutesElapsed: minutes, demographics });
    const [output, patch] = await Promise.all([t.reply, t.patch]);
    profile = applyPatch(profile, patch);
    history.push({ role: "assistant", content: output.reply });
    formats[output.answer.type] = (formats[output.answer.type] ?? 0) + 1;
    const offered =
      output.answer.type === "scale" ? `Påstand: «${output.answer.statement}». Knapper: ${SCALE.join(" / ")}`
      : output.answer.type === "free" ? "Fritekst"
      : `${output.answer.type === "multi" ? "Velg flere" : "Velg ett"}: ${output.answer.options.join(" / ")}`;
    console.log(`\n[${persona.id} ${turn + 1}/${TURNS}] AGENT: ${output.reply}\n  (${offered})`);
    if (output.done) break;

    const voter = await structured({
      system: `Du spiller en norsk velger i en valgomat. Hold deg til personaen. Når appen viser knapper, klikker du som regel (svar da med nøyaktig teksten på knappen/knappene, for flere valg skilt med komma). Av og til legger du til en kort setning. Ved fritekst svarer du naturlig og kort (1-3 setninger), som en vanlig person i en chat. Du kan være upresis. Persona: ${persona.text}`,
      messages: [{ role: "user", content: history.map((m) => `${m.role === "assistant" ? "AGENT" : "DEG"}: ${m.content}`).join("\n\n") + `\n\nAppen viser: ${offered}\n\nDitt svar:` }],
      schema: VoterReply,
      effort: "low",
      label: `${persona.id} voter`,
    });
    const answer = output.answer.type === "scale" && SCALE.includes(voter.reply.trim()) ? `${voter.reply.trim()}: «${output.answer.statement}»` : voter.reply;
    history.push({ role: "user", content: answer });
    console.log(`  DEG: ${answer}`);
  }
  const scores = scoreParties(profile);
  const top = scores.slice(0, 3).map((s) => `${s.short} ${s.score}%`).join(", ");
  const hit = persona.expected.includes(scores[0].party_id);
  console.log(`\n== ${persona.id}: ${top} | forventet ${persona.expected.join("/")} | ${hit ? "TREFF" : "BOM"} | ${profile.positions.length} standpunkter | svarformat ${JSON.stringify(formats)}`);
  writeFileSync(`data/simulations/${persona.id}.json`, JSON.stringify({ persona, history, profile, scores: scores.map(({ comparisons, ...s }) => s) }, null, 2));
  return hit;
}

const selected = personas.filter((p) => (only.length ? only.includes(p.id) : true));
const results = await Promise.all(selected.map(simulate));
console.log(`\nTreff: ${results.filter(Boolean).length}/${results.length}`);
