// codexWorkflow.ts — deterministic multi-agent orchestrator for OpenAI Codex (TS port of
// codex_workflow.py) on @openai/codex-sdk. The model never decides how many agents to spawn —
// THIS code does. agent()/parallel()/pipeline() mirror Claude Code's Workflow tool.
//
// All @openai/codex-sdk contact is in codexClient.ts; this module is pure orchestration.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { zodToJsonSchema } from "zod-to-json-schema";
import { runAgent as sdkRunAgent, resumeAgent as sdkResumeAgent, type RunResult } from "./codexClient.js";

// ---- config (env knobs mirror the Python kit) ----
export const MODEL = process.env.CODEX_WF_MODEL ?? "gpt-5.5";
export const EFFORT = process.env.CODEX_WF_EFFORT ?? "medium";
export const CONCURRENCY = Math.max(
  1,
  Number(process.env.CODEX_WF_CONCURRENCY ?? Math.min(16, (os.cpus()?.length ?? 4) - 2))
);
export const CWD = process.env.CODEX_WF_CWD ?? process.cwd();
export const EST_TOKENS = Number(process.env.CODEX_WF_EST_TOKENS ?? 8000);
const _b = process.env.CODEX_WF_BUDGET;
export let BUDGET: number | null = _b ? Number(_b) : null; // null = unlimited (NOT 0)
export const AGENT_CAP = 1000; // lifetime spawn backstop
export const MAX_BATCH = 4096; // max items in one parallel()/pipeline()

export let args: unknown = null;
try {
  args = process.env.CODEX_WF_ARGS ? JSON.parse(process.env.CODEX_WF_ARGS) : null;
} catch {
  args = null;
}

export class BudgetExceeded extends Error {}
export class AgentCapExceeded extends Error {}

// ---- progress ----
let _phase: string | null = null;
export function phase(title: string): void {
  _phase = title;
}
export function log(msg: string): void {
  const prefix = _phase ? `[${_phase}] ` : "";
  process.stderr.write(`[wf] ${prefix}${msg}\n`);
}

// ---- concurrency: ONE shared semaphore, acquired around the LEAF SDK call only ----
// (not around orchestration) so nested pipeline->parallel->agent can never deadlock or exceed cap.
class Semaphore {
  private active = 0;
  private queue: Array<() => void> = [];
  constructor(private readonly max: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) await new Promise<void>((res) => this.queue.push(res));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.queue.shift()?.();
    }
  }
}
const limiter = new Semaphore(CONCURRENCY);

// ---- budget + lifetime gate (synchronous critical sections — JS is single-threaded) ----
let _tokens = 0;
let _reserved = 0;
let _spawned = 0;
let _warnedNoZod = false;

function reserve(): void {
  if (_spawned >= AGENT_CAP) throw new AgentCapExceeded(`lifetime agent cap ${AGENT_CAP} reached`);
  if (BUDGET != null && _tokens + _reserved >= BUDGET)
    throw new BudgetExceeded(`output-token budget ${BUDGET} reached (${_tokens} used)`);
  _spawned++;
  _reserved += EST_TOKENS;
}
function settle(actual: number): void {
  _reserved -= EST_TOKENS;
  _tokens += Math.max(0, actual);
}
export function tokensUsed(): number {
  return _tokens;
}
export const budget = {
  get total(): number | null {
    return BUDGET;
  },
  spent(): number {
    return _tokens;
  },
  remaining(): number {
    return BUDGET == null ? Infinity : Math.max(0, BUDGET - _tokens);
  },
};

// ---- schema: strict + nullable-widening (port of _strict/_make_nullable) ----
function isZod(s: any): boolean {
  return !!s && typeof s.safeParse === "function" && typeof s.parse === "function";
}
function makeNullable(sub: any): void {
  if (!sub || typeof sub !== "object") return;
  const t = sub.type;
  if (Array.isArray(t)) {
    if (!t.includes("null")) t.push("null");
  } else if (typeof t === "string") {
    sub.type = [t, "null"];
  }
}
/** OpenAI strict: every object lists ALL props in required + additionalProperties:false; caller-
 *  optional props (not in the original `required`) are widened to nullable so the model may emit null. */
export function strict(node: any): any {
  if (node && typeof node === "object" && !Array.isArray(node)) {
    if (node.type === "object" && node.properties && typeof node.properties === "object") {
      const required = new Set<string>(Array.isArray(node.required) ? node.required : []);
      for (const [k, sub] of Object.entries(node.properties)) {
        if (!required.has(k)) makeNullable(sub);
      }
      node.required = Object.keys(node.properties);
      if (!("additionalProperties" in node)) node.additionalProperties = false;
    }
    for (const v of Object.values(node)) strict(v);
  } else if (Array.isArray(node)) {
    for (const v of node) strict(v);
  }
  return node;
}
function toStrictJsonSchema(schema: any): any {
  let js: any;
  if (isZod(schema)) js = zodToJsonSchema(schema, { target: "openAi" } as any);
  else js = JSON.parse(JSON.stringify(schema));
  return strict(js);
}
function validate(schema: any, obj: unknown): { ok: boolean; error?: string } {
  if (isZod(schema)) {
    const r = schema.safeParse(obj);
    return r.success ? { ok: true } : { ok: false, error: String(r.error?.message ?? "schema mismatch") };
  }
  if (!_warnedNoZod) {
    _warnedNoZod = true;
    log("WARNING: a non-Zod JSON Schema was used — result returned with codex-side coercion only, no client validation");
  }
  return { ok: true };
}

// balanced-brace JSON extraction (port of _extract_json) — robust to prose around the JSON
function extractJson(text: string): string {
  const start = [...text].findIndex((c) => c === "{" || c === "[");
  if (start < 0) return text;
  const open = text[start];
  const close = open === "{" ? "}" : "]";
  let depth = 0,
    inStr = false,
    esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      esc = c === "\\" && !esc;
      if (c === '"' && !esc) inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === open) depth++;
    else if (c === close) {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return text.slice(start);
}

// ---- the writer rule + return framing (port) ----
const WRITER_RULE =
  "Make your changes by editing files only. Do NOT run shell commands (tests, builds, installers) — " +
  "they are rejected in this mode; the orchestrator runs verification after collecting your diff.\n\n";
const RETURN_RULE =
  "Your final message IS the return value of this task. Output only the requested result as raw data — " +
  "no preamble, explanation, or sign-off.\n\n";

// ---- agent ----
export interface AgentOpts {
  schema?: unknown; // Zod schema (preferred) or a plain JSON Schema object
  role?: string;
  model?: string;
  effort?: string;
  cwd?: string;
  sandbox?: "read-only" | "workspace-write";
  isolation?: "worktree";
  retries?: number;
  label?: string;
}

function composePrompt(prompt: string, o: AgentOpts): string {
  const parts: string[] = [];
  if (o.role) parts.push(`You are acting as: ${o.role}.`);
  if (!o.schema && o.isolation !== "worktree") parts.push(RETURN_RULE.trim());
  parts.push(prompt);
  return parts.join("\n\n");
}

async function runOnce(
  composed: string,
  o: AgentOpts,
  cwd: string,
  sandbox: "read-only" | "workspace-write"
): Promise<unknown> {
  reserve();
  const strictSchema = o.schema != null ? toStrictJsonSchema(o.schema) : undefined;
  let res: RunResult | undefined;
  try {
    res = await limiter.run(() =>
      sdkRunAgent({
        prompt: composed,
        cwd,
        sandbox,
        model: o.model ?? MODEL,
        effort: o.effort ?? EFFORT,
        outputSchema: strictSchema,
        mcpClean: process.env.CODEX_WF_MCP_CLEAN !== "0",
      })
    );
  } finally {
    settle(res?.outputTokens ?? 0);
    if (BUDGET != null && (!res || !res.usageRead)) {
      log("WARNING: token usage unreadable for an agent; budget undercounts this run");
    }
  }
  if (o.schema == null) return res.text;
  let obj: unknown;
  try {
    obj = JSON.parse(res.text);
  } catch {
    obj = JSON.parse(extractJson(res.text));
  }
  const v = validate(o.schema, obj);
  if (!v.ok) throw new Error(`schema validation failed: ${v.error}`);
  return obj;
}

export async function agent(prompt: string, opts: AgentOpts = {}): Promise<any> {
  const o = opts;
  const composed = composePrompt(prompt, o);
  const sandbox = o.sandbox ?? "read-only";

  // Resume cache: ONLY side-effect-free calls (read-only, no isolation). Writers are never cached
  // by text (replaying a writer skips its worktree/diff side effect — the original bug).
  const cacheable = o.isolation == null && sandbox === "read-only";
  const key = cacheable ? cacheKey(composed, o, sandbox) : null;
  if (key) {
    const hit = cacheGet(key);
    if (hit !== undefined) {
      log(`cache hit ${o.label ? `[${o.label}] ` : ""}${key.slice(0, 12)}`);
      return hit;
    }
  }

  const retries = o.retries ?? 1;
  let last: unknown = null;
  for (let i = 0; i <= retries; i++) {
    try {
      const result =
        o.isolation === "worktree"
          ? await agentWorktree(composed, o)
          : await runOnce(composed, o, o.cwd ?? CWD, sandbox);
      if (key) cacheSet(key, result);
      return result;
    } catch (e) {
      if (e instanceof BudgetExceeded || e instanceof AgentCapExceeded) throw e; // terminal: don't swallow
      last = e;
    }
  }
  log(`agent failed after ${retries + 1} attempts${o.label ? ` [${o.label}]` : ""}: ${String(last)}`);
  return null;
}

// ---- worktree isolation: Node (out of sandbox) runs git; the agent only edits files ----
const _collected: Array<{ branch: string; diff: string }> = [];
const _liveWorktrees = new Set<string>();

function git(repo: string, args: string[]): string {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
}

async function agentWorktree(composed: string, o: AgentOpts): Promise<unknown> {
  const base = o.cwd ?? CWD;
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), "cxwt-"));
  const branch = "cxwf/" + path.basename(wt);
  execFileSync("git", ["-C", base, "worktree", "add", "-q", "-b", branch, wt, "HEAD"], { stdio: "ignore" });
  _liveWorktrees.add(wt);
  let result: unknown;
  let diff = "";
  try {
    result = await runOnce(WRITER_RULE + composed, o, wt, "workspace-write");
    // Node — NOT the sandboxed agent — stages and diffs (agent git is rejected under OnRequest,
    // and the worktree .git points back into the main repo, outside the writable root).
    git(wt, ["add", "-A"]); // NOTE: sweeps incidental untracked files — scope on apply
    diff = git(wt, ["diff", "--cached"]);
  } catch (e) {
    removeWorktree(base, wt, branch);
    throw e;
  }
  removeWorktree(base, wt, branch); // auto-clean after capture (incl. the unchanged/empty-diff case)
  if (diff.trim()) _collected.push({ branch, diff });
  return result;
}

function removeWorktree(base: string, wt: string, branch: string): void {
  try {
    execFileSync("git", ["-C", base, "worktree", "remove", "--force", wt], { stdio: "ignore" });
  } catch {
    /* ignore */
  }
  try {
    execFileSync("git", ["-C", base, "branch", "-D", branch], { stdio: "ignore" });
  } catch {
    /* ignore */
  }
  _liveWorktrees.delete(wt);
}

export function collectedDiffs(): Array<{ branch: string; diff: string }> {
  return [..._collected];
}

// Sync cleanup on interrupts (an async exit handler is a no-op on SIGINT/SIGTERM). Scan-and-prune
// `git worktree list --porcelain` for cxwt-* so leaks from prior crashes are also reaped.
function cleanupLeakedWorktrees(): void {
  try {
    const out = execFileSync("git", ["-C", CWD, "worktree", "list", "--porcelain"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    for (const line of out.split("\n")) {
      if (line.startsWith("worktree ")) {
        const wt = line.slice("worktree ".length).trim();
        if (path.basename(wt).startsWith("cxwt-")) removeWorktree(CWD, wt, "cxwf/" + path.basename(wt));
      }
    }
  } catch {
    /* not a git repo / no worktrees */
  }
}
let _cleanupRegistered = false;
function registerCleanup(): void {
  if (_cleanupRegistered) return;
  _cleanupRegistered = true;
  const handler = () => cleanupLeakedWorktrees();
  process.on("exit", handler);
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      cleanupLeakedWorktrees();
      process.exit(130);
    });
  }
  process.on("uncaughtException", (e) => {
    cleanupLeakedWorktrees();
    throw e;
  });
}
registerCleanup();

// ---- parallel / pipeline ----
// parallel: BARRIER, allSettled — a rejected thunk resolves to null (the call never rejects).
export async function parallel<T = any>(thunks: Array<() => Promise<T>>): Promise<Array<T | null>> {
  if (thunks.length > MAX_BATCH) throw new Error(`parallel() accepts at most ${MAX_BATCH} items, got ${thunks.length}`);
  const settled = await Promise.allSettled(thunks.map((t) => t()));
  return settled.map((s) => {
    if (s.status === "fulfilled") return s.value;
    log(`agent failed: ${String(s.reason)}`);
    return null;
  });
}

// pipeline: NO barrier — each item flows through all stages independently.
// stage(prev, originalItem, index); a throwing stage drops that item to null.
export type Stage<A = any, B = any> = (prev: A, item: any, index: number) => Promise<B> | B;
export async function pipeline(items: any[], ...stages: Stage[]): Promise<Array<any | null>> {
  if (items.length > MAX_BATCH) throw new Error(`pipeline() accepts at most ${MAX_BATCH} items, got ${items.length}`);
  const runChain = async (item: any, idx: number): Promise<any | null> => {
    let val: any = item;
    for (const stage of stages) {
      try {
        val = await stage(val, item, idx);
      } catch (e) {
        log(`item ${idx} dropped: ${String(e)}`);
        return null;
      }
    }
    return val;
  };
  return Promise.all(items.map((it, i) => runChain(it, i)));
}

// ---- resume (explicit thread continuation; the cache above is the prefix-replay mechanism) ----
export async function resumeThreadRun(threadId: string, prompt: string): Promise<string> {
  return (await sdkResumeAgent(threadId, prompt)).text;
}

// ---- content-hash cache (read-only agents only) ----
function cacheKey(composed: string, o: AgentOpts, sandbox: string): string {
  const strictSchema = o.schema != null ? JSON.stringify(toStrictJsonSchema(o.schema)) : "";
  const canon = JSON.stringify([composed, strictSchema, o.model ?? MODEL, o.effort ?? EFFORT, o.cwd ?? CWD, sandbox]);
  return crypto.createHash("sha256").update(canon).digest("hex");
}
function cacheDir(): string | null {
  if (_currentRun == null) return null;
  const d = path.join(_currentRun, "cache");
  fs.mkdirSync(d, { recursive: true });
  return d;
}
function cacheGet(key: string): unknown | undefined {
  const d = cacheDir();
  if (!d) return undefined;
  const f = path.join(d, `${key}.json`);
  if (!fs.existsSync(f)) return undefined;
  try {
    return JSON.parse(fs.readFileSync(f, "utf8")).value;
  } catch {
    return undefined;
  }
}
function cacheSet(key: string, value: unknown): void {
  const d = cacheDir();
  if (!d) return;
  fs.writeFileSync(path.join(d, `${key}.json`), JSON.stringify({ value }));
}

// ---- run ledger (start_run/save_result/write_ledger) ----
const RUNS_ROOT = path.join(CWD, ".codex", "ultracode", "runs");
let _currentRun: string | null = null;

export function startRun(label?: string): { id: string; path: string } {
  const id = `${Math.floor(Date.now() / 1000)}-${crypto.randomUUID().slice(0, 6)}`;
  const p = path.join(RUNS_ROOT, id);
  fs.mkdirSync(path.join(p, "results"), { recursive: true });
  fs.writeFileSync(path.join(p, "run.json"), JSON.stringify({ id, label: label ?? null, started: Math.floor(Date.now() / 1000) }, null, 2));
  _currentRun = p;
  return { id, path: p };
}
export function saveResult(name: string, obj: unknown): void {
  if (_currentRun == null) startRun();
  fs.writeFileSync(path.join(_currentRun!, "results", `${name}.json`), JSON.stringify(obj, null, 2));
}
export function writeLedger(sections: Record<string, string> | string): void {
  if (_currentRun == null) startRun();
  const body =
    typeof sections === "string"
      ? sections
      : Object.entries(sections)
          .map(([h, b]) => `## ${h}\n\n${b}`)
          .join("\n\n");
  fs.writeFileSync(path.join(_currentRun!, "ledger.md"), body + "\n");
}

// test seam: let offline tests set the budget without re-importing
export function _setBudget(n: number | null): void {
  BUDGET = n;
}
export function _resetMeters(): void {
  _tokens = 0;
  _reserved = 0;
  _spawned = 0;
}
