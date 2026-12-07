// One function the rest of the app uses to talk to Claude: `structured()`, which returns
// JSON validated against a zod schema.
//
// Two backends:
//  - "anthropic": the Anthropic API via the official SDK. Used whenever ANTHROPIC_API_KEY
//    (or another SDK credential) is configured. This is what production uses.
//  - "claude-cli": the local `claude` CLI (Claude Code), using whoever is logged in on this
//    machine. Only meant for local development before an API key exists. Slower.
import { spawn } from "node:child_process";
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { config } from "./config.ts";

export type ChatMessage = { role: "user" | "assistant"; content: string };
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export interface StructuredRequest<S extends z.ZodType> {
  system: string;
  messages: ChatMessage[];
  schema: S;
  model?: string;
  effort?: Effort;
  maxTokens?: number;
  /** Short label for logs. */
  label?: string;
}

export class LlmRefusal extends Error {}

let client: Anthropic | null = null;

export async function structured<S extends z.ZodType>(req: StructuredRequest<S>): Promise<z.infer<S>> {
  const t0 = Date.now();
  const out =
    config.llmBackend === "anthropic" ? await viaApi(req) : await viaCli(req);
  if (config.logLlm) console.log(`[llm] ${req.label ?? "call"} ${config.llmBackend} ${Date.now() - t0}ms`);
  return out;
}

async function viaApi<S extends z.ZodType>(req: StructuredRequest<S>): Promise<z.infer<S>> {
  client ??= new Anthropic();
  const response = await client.beta.messages.parse({
    model: req.model ?? config.model,
    max_tokens: req.maxTokens ?? 16000,
    // Server-side fallback: if the model declines for policy reasons, the API retries on
    // the server's default fallback model instead of returning nothing.
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    thinking: { type: "adaptive" },
    output_config: { effort: req.effort ?? "medium", format: betaZodOutputFormat(req.schema) },
    system: req.system,
    messages: req.messages,
  });
  if (response.stop_reason === "refusal") {
    throw new LlmRefusal(`Modellen avslo forespørselen (${response.stop_details?.category ?? "ukjent"})`);
  }
  if (response.parsed_output == null) {
    throw new Error(`Fikk ikke gyldig JSON fra modellen (stop_reason=${response.stop_reason})`);
  }
  return response.parsed_output as z.infer<S>;
}

async function viaCli<S extends z.ZodType>(req: StructuredRequest<S>): Promise<z.infer<S>> {
  // The CLI takes one prompt, so the conversation is rendered as a transcript.
  const prompt =
    req.messages.length === 1
      ? req.messages[0].content
      : req.messages
          .map((m) => `<${m.role === "user" ? "user" : "assistant"}>\n${m.content}\n</${m.role === "user" ? "user" : "assistant"}>`)
          .join("\n\n") + "\n\nSvar nå som assistant på den siste user-meldingen, i det påkrevde JSON-formatet.";
  const { $schema: _ignored, ...jsonSchema } = z.toJSONSchema(req.schema) as Record<string, unknown>;
  const args = [
    "-p",
    "--model", req.model ?? config.model,
    "--tools", "",
    "--no-session-persistence",
    "--output-format", "json",
    "--system-prompt", req.system,
    "--json-schema", JSON.stringify(jsonSchema),
  ];
  if (req.effort) args.push("--effort", req.effort);
  const stdout = await run("claude", args, prompt);
  const result = JSON.parse(stdout);
  if (result.is_error) throw new Error(`claude CLI feilet: ${result.result ?? stdout.slice(0, 500)}`);
  const data = result.structured_output ?? safeJson(result.result);
  return req.schema.parse(data);
}

function safeJson(s: unknown) {
  if (typeof s !== "string") return s;
  const m = s.match(/\{[\s\S]*\}/);
  return m ? JSON.parse(m[0]) : null;
}

function run(cmd: string, args: string[], stdin: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"], cwd: config.cliCwd });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0 || out.trim().startsWith("{")) resolve(out);
      else reject(new Error(`${cmd} avsluttet med ${code}: ${err.slice(0, 500)}`));
    });
    child.stdin.end(stdin);
  });
}
