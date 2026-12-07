// Static reference data: the issue list and the parties' positions extracted from their programmes.
import { readFileSync, readdirSync, existsSync } from "node:fs";

export interface Issue { id: string; category: string; statement: string }
export interface PartyPosition {
  issue_id: string;
  stance: number | null; // -2..2, null = programmet sier ikke noe tydelig
  salience: number; // 0-3: hvor sentralt temaet er i programmet
  summary: string;
  quote: string;
  page: number | null;
  quote_verified?: boolean;
}
export interface Party {
  id: string;
  name: string;
  short: string;
  color: string;
  source: { title: string; url: string; retrieved: string; sha256: string; pages: number };
  extracted_at: string;
  extracted_by: string;
  positions: PartyPosition[];
}

export const issues: Issue[] = JSON.parse(readFileSync("data/issues.json", "utf8")).issues;
export const issueById = new Map(issues.map((i) => [i.id, i]));

export function loadParties(): Party[] {
  if (!existsSync("data/parties")) return [];
  return readdirSync("data/parties")
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(readFileSync(`data/parties/${f}`, "utf8")) as Party)
    .sort((a, b) => a.name.localeCompare(b.name, "nb"));
}
export let parties = loadParties();
export function reloadParties() { parties = loadParties(); }
