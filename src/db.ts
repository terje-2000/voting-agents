// SQLite storage (node:sqlite, built into Node). One row per voter, their messages, their
// profile (the voting agent) and their result. Voters are pseudonymous: a random id, no name.
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { config } from "./config.ts";
import { emptyProfile, type Profile } from "./profile.ts";

mkdirSync(dirname(config.dbPath), { recursive: true });
export const db = new DatabaseSync(config.dbPath);
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS voters (
    id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    consent_at TEXT,
    consent_pool INTEGER NOT NULL DEFAULT 0,  -- may the anonymised agent be used in policy queries
    started_at TEXT,
    finished_at TEXT,
    status TEXT NOT NULL DEFAULT 'new'        -- new | interviewing | finished
  );
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    voter_id TEXT NOT NULL REFERENCES voters(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS profiles (
    voter_id TEXT PRIMARY KEY REFERENCES voters(id) ON DELETE CASCADE,
    json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS results (
    voter_id TEXT PRIMARY KEY REFERENCES voters(id) ON DELETE CASCADE,
    json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS pool_queries (
    id TEXT PRIMARY KEY,
    question TEXT NOT NULL,
    created_at TEXT NOT NULL,
    status TEXT NOT NULL,
    summary_json TEXT
  );
  CREATE TABLE IF NOT EXISTS pool_answers (
    query_id TEXT NOT NULL REFERENCES pool_queries(id) ON DELETE CASCADE,
    voter_id TEXT NOT NULL REFERENCES voters(id) ON DELETE CASCADE,
    json TEXT NOT NULL,
    PRIMARY KEY (query_id, voter_id)
  );
`);
db.exec("PRAGMA foreign_keys = ON;");
// Columns added after the first version.
for (const sql of [
  "ALTER TABLE voters ADD COLUMN demographics TEXT NOT NULL DEFAULT '{}'",
  "ALTER TABLE voters ADD COLUMN topics TEXT NOT NULL DEFAULT '{}'",
  "ALTER TABLE messages ADD COLUMN meta TEXT",
]) {
  try { db.exec(sql); } catch { /* already there */ }
}

const now = () => new Date().toISOString();

export interface Voter {
  id: string; created_at: string; consent_at: string | null; consent_pool: number;
  started_at: string | null; finished_at: string | null; status: string;
  demographics: string; topics: string;
}

export function createVoter(consentPool: boolean, demographics: object = {}, topics: Record<string, number> = {}): Voter {
  const id = randomUUID();
  db.prepare("INSERT INTO voters (id, created_at, consent_at, consent_pool, started_at, status, demographics, topics) VALUES (?, ?, ?, ?, ?, 'interviewing', ?, ?)")
    .run(id, now(), now(), consentPool ? 1 : 0, now(), JSON.stringify(demographics), JSON.stringify(topics));
  db.prepare("INSERT INTO profiles (voter_id, json, updated_at) VALUES (?, ?, ?)").run(id, JSON.stringify({ ...emptyProfile(), topic_weights: topics }), now());
  return getVoter(id)!;
}
export const getVoter = (id: string) => db.prepare("SELECT * FROM voters WHERE id = ?").get(id) as Voter | undefined;
export const deleteVoter = (id: string) => db.prepare("DELETE FROM voters WHERE id = ?").run(id);
export const finishVoter = (id: string) => db.prepare("UPDATE voters SET status = 'finished', finished_at = ? WHERE id = ?").run(now(), id);
export const setPoolConsent = (id: string, ok: boolean) => db.prepare("UPDATE voters SET consent_pool = ? WHERE id = ?").run(ok ? 1 : 0, id);

export function addMessage(voterId: string, role: "user" | "assistant", content: string, meta?: unknown) {
  db.prepare("INSERT INTO messages (voter_id, role, content, created_at, meta) VALUES (?, ?, ?, ?, ?)").run(voterId, role, content, now(), meta ? JSON.stringify(meta) : null);
}
export function getMessages(voterId: string) {
  return (db.prepare("SELECT role, content, created_at, meta FROM messages WHERE voter_id = ? ORDER BY id").all(voterId) as {
    role: "user" | "assistant"; content: string; created_at: string; meta: string | null;
  }[]).map((m) => ({ ...m, meta: m.meta ? JSON.parse(m.meta) : null }));
}

export function getProfile(voterId: string): Profile {
  const row = db.prepare("SELECT json FROM profiles WHERE voter_id = ?").get(voterId) as { json: string } | undefined;
  return row ? { ...emptyProfile(), ...JSON.parse(row.json) } : emptyProfile();
}
export function saveProfile(voterId: string, p: Profile) {
  db.prepare("INSERT INTO profiles (voter_id, json, updated_at) VALUES (?, ?, ?) ON CONFLICT(voter_id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at")
    .run(voterId, JSON.stringify(p), now());
}

export function saveResult(voterId: string, result: unknown) {
  db.prepare("INSERT INTO results (voter_id, json, created_at) VALUES (?, ?, ?) ON CONFLICT(voter_id) DO UPDATE SET json = excluded.json, created_at = excluded.created_at")
    .run(voterId, JSON.stringify(result), now());
}
export function getResult(voterId: string) {
  const row = db.prepare("SELECT json FROM results WHERE voter_id = ?").get(voterId) as { json: string } | undefined;
  return row ? JSON.parse(row.json) : null;
}

/** Voters whose finished agents may be polled. */
export function poolVoters() {
  return db.prepare("SELECT v.id, v.demographics, p.json FROM voters v JOIN profiles p ON p.voter_id = v.id WHERE v.status = 'finished' AND v.consent_pool = 1").all() as { id: string; demographics: string; json: string }[];
}
export function stats() {
  return db.prepare(`SELECT
      (SELECT COUNT(*) FROM voters) AS voters,
      (SELECT COUNT(*) FROM voters WHERE status = 'finished') AS finished,
      (SELECT COUNT(*) FROM voters WHERE status = 'finished' AND consent_pool = 1) AS pool`).get();
}
