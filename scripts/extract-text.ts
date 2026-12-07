// Extracts plain text (with page markers) from the party programme PDFs in data/sources/pdf.
// Output: data/sources/text/<party>.txt with "=== side N ===" markers so positions can cite pages.
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { extractText, getDocumentProxy } from "unpdf";

const dir = "data/sources/pdf";
for (const file of readdirSync(dir).filter((f) => f.endsWith(".pdf"))) {
  if (readFileSync(`${dir}/${file}`).subarray(0, 4).toString() !== "%PDF") { console.warn(`${file}: ikke en PDF, hopper over`); continue; }
  const pdf = await getDocumentProxy(new Uint8Array(readFileSync(`${dir}/${file}`)));
  const { text } = await extractText(pdf, { mergePages: false });
  const pages = (text as string[]).map((t, i) => `=== side ${i + 1} ===\n${t.replace(/[ \t]+/g, " ").trim()}`);
  const out = pages.join("\n\n");
  writeFileSync(`data/sources/text/${file.replace(".pdf", ".txt")}`, out);
  console.log(`${file}: ${pages.length} sider, ${out.length} tegn`);
}
