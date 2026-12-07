// Reads each party's programme text (data/sources/text/<id>.txt) and asks Claude to place the
// party on every issue in data/issues.json, with a verbatim quote and page number as evidence.
// Each quote is then checked against the programme text, so every position stays traceable.
//
// Usage: node scripts/extract-positions.ts [partyId ...]
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { issues } from "../src/data.ts";
import { structured } from "../src/llm.ts";
import { config } from "../src/config.ts";

const sources = JSON.parse(readFileSync("data/sources/sources.json", "utf8")).parties as Array<{
  id: string; name: string; short: string; color: string; file: string; title: string; url: string;
}>;
const issueIds = issues.map((i) => i.id) as [string, ...string[]];

const Schema = z.object({
  positions: z.array(
    z.object({
      issue_id: z.enum(issueIds),
      stance: z.number().int().nullable().describe("-2 helt uenig ... +2 helt enig med påstanden; null hvis programmet ikke tar stilling"),
      salience: z.number().int().describe("0-3: hvor sentralt temaet er i programmet (0 = nevnes ikke, 3 = hovedsak)"),
      summary: z.string().describe("Én setning på norsk om partiets standpunkt, slik programmet formulerer det"),
      quote: z.string().describe("Ordrett sitat fra programmet (maks ~40 ord) som begrunner plasseringen. Tom streng hvis ingen"),
      page: z.number().int().nullable().describe("Sidetallet fra markøren '=== side N ===' der sitatet står"),
    }),
  ),
});

const SYSTEM = `Du er en nøytral, nøyaktig statsviter som koder norske partiprogrammer.
Du får hele partiprogrammet med sidemarkører ("=== side N ===") og en liste påstander.
For HVER påstand skal du plassere partiet på skalaen -2 (helt uenig) til +2 (helt enig), basert kun på hva programmet faktisk sier.
Regler:
- Bruk bare programteksten, ikke egen kunnskap om partiet. Står det ingenting relevant: stance null, salience 0.
- Når påstanden har flere ledd og partiet støtter bare deler, bruk en mellomverdi og forklar i summary.
- quote må være ordrett kopiert fra teksten (samme ord og rekkefølge), og page må være siden sitatet står på.
- Vær konservativ: +2/-2 bare når programmet er tydelig og eksplisitt.
- Returner nøyaktig én oppføring per påstand.`;

const norm = (s: string) => s.toLowerCase().replace(/-\s+/g, "").replace(/[\s"«»“”'’]+/g, " ").trim();
// Some PDFs (FrP) have line numbers glued to the end of each line: "økonomi. Vårt mål er3".
const stripLineNumbers = (t: string) => t.replace(/(\D)\d{1,3}(?=\n)/g, "$1");

const verifyOnly = process.argv.includes("--verify-only");
const only = process.argv.slice(2).filter((a) => !a.startsWith("--"));
if (verifyOnly) {
  for (const src of sources.filter((s) => (only.length ? only.includes(s.id) : true))) {
    const path = `data/parties/${src.id}.json`;
    if (!existsSync(path)) continue;
    const party = JSON.parse(readFileSync(path, "utf8"));
    const normText = norm(stripLineNumbers(readFileSync(`data/sources/text/${src.id}.txt`, "utf8")));
    for (const p of party.positions) p.quote_verified = p.quote ? normText.includes(norm(p.quote)) : false;
    writeFileSync(path, JSON.stringify(party, null, 2) + "\n");
    console.log(`${src.id}: ${party.positions.filter((p: any) => p.quote_verified).length}/${party.positions.length} sitater verifisert`);
  }
  process.exit(0);
}
const todo = sources.filter((s) => (only.length ? only.includes(s.id) : true));

async function extract(src: (typeof sources)[number]) {
  const textPath = `data/sources/text/${src.id}.txt`;
  const pdfPath = `data/sources/pdf/${src.file}`;
  if (!existsSync(textPath) || !existsSync(pdfPath)) {
    console.warn(`${src.id}: mangler programtekst, hopper over`);
    return;
  }
  const text = readFileSync(textPath, "utf8");
  const pages = (text.match(/=== side \d+ ===/g) ?? []).length;
  const statementList = issues.map((i) => `- ${i.id}: ${i.statement}`).join("\n");
  const prompt = `PARTI: ${src.name}\nDOKUMENT: ${src.title}\n\n<program>\n${text}\n</program>\n\nPÅSTANDER:\n${statementList}\n\nKod partiets standpunkt på hver påstand.`;

  console.log(`${src.id}: sender ${Math.round(text.length / 1000)}k tegn til ${config.llmBackend}...`);
  const result = await structured({ system: SYSTEM, messages: [{ role: "user", content: prompt }], schema: Schema, effort: "high", maxTokens: 64000, label: `extract ${src.id}` });

  const normText = norm(stripLineNumbers(text));
  const byId = new Map(result.positions.map((p) => [p.issue_id, p]));
  const positions = issues.map((i) => {
    const p = byId.get(i.id) ?? { issue_id: i.id, stance: null, salience: 0, summary: "", quote: "", page: null };
    const stance = p.stance == null ? null : Math.max(-2, Math.min(2, p.stance));
    return { ...p, stance, salience: Math.max(0, Math.min(3, p.salience)), quote_verified: p.quote ? normText.includes(norm(p.quote)) : false };
  });
  const verified = positions.filter((p) => p.quote_verified).length;
  const out = {
    id: src.id, name: src.name, short: src.short, color: src.color,
    source: {
      title: src.title, url: src.url, retrieved: "2026-12-07", pages,
      sha256: createHash("sha256").update(readFileSync(pdfPath)).digest("hex"),
    },
    extracted_at: new Date().toISOString(),
    extracted_by: `${config.model} via ${config.llmBackend}`,
    positions,
  };
  writeFileSync(`data/parties/${src.id}.json`, JSON.stringify(out, null, 2) + "\n");
  console.log(`${src.id}: ferdig, ${positions.filter((p) => p.stance != null).length}/${issues.length} plassert, ${verified} sitater verifisert`);
}

// A few at a time, to stay within rate limits.
const queue = [...todo];
await Promise.all(
  Array.from({ length: 3 }, async () => {
    while (queue.length) {
      const src = queue.shift()!;
      try { await extract(src); } catch (e) { console.error(`${src.id}: FEIL`, e); }
    }
  }),
);
