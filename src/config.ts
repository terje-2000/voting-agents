import { existsSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Minimal .env loader (no dependency): KEY=value lines.
if (existsSync(".env")) {
  for (const line of readFileSync(".env", "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

const env = process.env;
const hasApiCredentials = Boolean(env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_PROFILE);

// The CLI backend runs in an empty scratch folder so it never picks up this repo's files.
const cliCwd = join(tmpdir(), "valgomat-cli");
mkdirSync(cliCwd, { recursive: true });

export const config = {
  port: Number(env.PORT ?? 3000),
  dbPath: env.DB_PATH ?? "data/valgomat.db",
  llmBackend: (env.LLM_BACKEND ?? (hasApiCredentials ? "anthropic" : "claude-cli")) as "anthropic" | "claude-cli",
  model: env.MODEL ?? "claude-opus-5-5",
  // Model used when the admin polls many voter agents at once. Same as the main model unless set.
  poolModel: env.POOL_MODEL ?? env.MODEL ?? "claude-opus-5-5",
  interviewMinutes: Number(env.INTERVIEW_MINUTES ?? 20),
  adminToken: env.ADMIN_TOKEN ?? "",
  logLlm: env.LOG_LLM !== "0",
  cliCwd,
};
