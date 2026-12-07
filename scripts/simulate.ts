// Calibration harness: a simulated voter (played by Claude from a short persona) goes through the
// full interview, then we score the party match. Personas with a known "home" party let us check
// that the interview + matching recovers it, before testing on real people.
//
// Usage: node scripts/simulate.ts [personaId ...] [--turns=12]
import { writeFileSync, mkdirSync } from "node:fs";
import { z } from "zod";
import { config } from "../src/config.ts";
import { OPENING_MESSAGE, runTurn } from "../src/interview.ts";
import { structured, type ChatMessage } from "../src/llm.ts";
import { scoreParties } from "../src/match.ts";
import { applyPatch, emptyProfile } from "../src/profile.ts";

const personas = [
  { id: "sykepleier", expected: ["ap", "sv"], text: "Kvinne, 41, sykepleier i Drammen, to barn. Opptatt av bemanning i helsevesenet, at private ikke skal tjene penger på velferd, høye strømpriser og at barna skal ha en god skole. Fagorganisert. Skeptisk til EU. Synes klima er viktig, men vil ikke at vanlige folk skal betale mest. Tror (feilaktig) at Norge bruker mer på bistand enn på forsvar." },
  { id: "bonde", expected: ["sp"], text: "Mann, 58, sauebonde i Valdres. Rovdyr tar sauene hans, han er sint på sentralisering, nedlagt lensmannskontor og lokalsykehus som legges ned. Imot EU og skeptisk til EØS. Vil ha billig diesel og lavere bompenger. Kristen kulturarv betyr noe for ham, men han er ikke veldig religiøs." },
  { id: "grunder", expected: ["h", "v", "frp"], text: "Kvinne, 33, gründer i et teknologiselskap i Oslo. Synes formuesskatten driver gründere ut av landet. Liberal i verdispørsmål (abort, bioteknologi, narkotika). Positiv til EU og NATO. Vil ha kjernekraft. Opptatt av KI og at offentlig sektor er treg." },
  { id: "student", expected: ["mdg", "sv", "r"], text: "Ikke-binær, 22, student i Bergen. Klimakrisen er det viktigste av alt, vil stanse oljeletingen. Opptatt av boligpriser og leiemarkedet. Vil ha mer rettferdig fordeling, ta inn flere flyktninger og avkriminalisere narkotika. Imot at Oljefondet investerer i okkupasjon." },
  { id: "pensjonist", expected: ["frp"], text: "Mann, 70, pensjonert håndverker i Sandnes. Synes det kommer for mange innvandrere, at skatter og avgifter er for høye, og at bompenger er ran. Vil ha mer oljepenger til eldreomsorg og veier. Imot EU. Liker ikke vindmøller." },
];

const turnsArg = process.argv.find((a) => a.startsWith("--turns="));
const TURNS = turnsArg ? Number(turnsArg.split("=")[1]) : 12;
const only = process.argv.slice(2).filter((a) => !a.startsWith("--"));
mkdirSync("data/simulations", { recursive: true });

const VoterReply = z.object({ reply: z.string() });

async function simulate(persona: (typeof personas)[number]) {
  let profile = emptyProfile();
  const history: ChatMessage[] = [{ role: "assistant", content: OPENING_MESSAGE }];
  for (let turn = 0; turn < TURNS; turn++) {
    const voter = await structured({
      system: `Du spiller en norsk velger i en valgomat-samtale. Hold deg til personaen, svar naturlig og kort (1-4 setninger) slik en vanlig person skriver i en chat. Du kan være upresis og ha meninger som ikke henger helt sammen. Persona: ${persona.text}`,
      messages: [{ role: "user", content: history.map((m) => `${m.role === "assistant" ? "AGENT" : "DEG"}: ${m.content}`).join("\n\n") + "\n\nSkriv ditt neste svar til agenten." }],
      schema: VoterReply,
      effort: "low",
      label: `${persona.id} voter`,
    });
    history.push({ role: "user", content: voter.reply });
    const minutes = ((turn + 1) / TURNS) * config.interviewMinutes;
    const turn_ = runTurn({ profile, history, minutesElapsed: minutes });
    const [output, patch] = await Promise.all([turn_.reply, turn_.patch]);
    profile = applyPatch(profile, patch);
    history.push({ role: "assistant", content: output.reply });
    console.log(`\n[${persona.id} ${turn + 1}/${TURNS}] DEG: ${voter.reply}\nAGENT: ${output.reply}`);
    if (output.done) break;
  }
  const scores = scoreParties(profile);
  const top = scores.slice(0, 3).map((s) => `${s.short} ${s.score}%`).join(", ");
  const hit = persona.expected.includes(scores[0].party_id);
  console.log(`\n== ${persona.id}: ${top} | forventet ${persona.expected.join("/")} | ${hit ? "TREFF" : "BOM"} | ${profile.positions.length} standpunkter`);
  writeFileSync(`data/simulations/${persona.id}.json`, JSON.stringify({ persona, history, profile, scores: scores.map(({ comparisons, ...s }) => s) }, null, 2));
  return hit;
}

const selected = personas.filter((p) => (only.length ? only.includes(p.id) : true));
const results = await Promise.all(selected.map(simulate));
console.log(`\nTreff: ${results.filter(Boolean).length}/${results.length}`);
