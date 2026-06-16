// codexClient.ts — the ONLY module that touches @openai/codex-sdk.
//
// Now typed against the REAL SDK contract (node_modules/@openai/codex-sdk/dist/index.d.ts):
//   Codex(options?: CodexOptions)            options.config = arbitrary --config overrides (mcp_servers)
//   codex.startThread(opts?: ThreadOptions)  { model, sandboxMode, modelReasoningEffort, workingDirectory, skipGitRepoCheck }
//   thread.run(input, { outputSchema })      -> Turn { items, finalResponse: string, usage: Usage | null }
//   Usage = { input_tokens, cached_input_tokens, output_tokens, reasoning_output_tokens }
//   thread.id                                -> string | null  (the resume key; resumeThread(id))
// preflight.ts still round-trips these at runtime against the installed CLI/SDK build.

import { Codex, type ModelReasoningEffort, type ThreadOptions, type RunResult as SdkTurn } from "@openai/codex-sdk";

export interface RunOpts {
  prompt: string;
  cwd: string;
  sandbox: "read-only" | "workspace-write" | "danger-full-access";
  model: string;
  effort: string;
  /** Pass true to run MCP-clean (children of an MCP-server run MUST do this — see plan Step 3). */
  mcpClean?: boolean;
  /** Extra Codex `--config` overrides (e.g. a per-agent mcp_servers whitelist). */
  config?: Record<string, unknown>;
  /** JSON Schema handed to codex via outputSchema (already strictened by the engine). */
  outputSchema?: unknown;
}

export interface RunResult {
  /** turn.finalResponse — natural-language text, or JSON when an outputSchema was given. */
  text: string;
  /** turn.usage.output_tokens (0 if the SDK returned usage: null). */
  outputTokens: number;
  /** false when turn.usage was null => engine logs a loud budget-undercount warning. */
  usageRead: boolean;
  /** thread.id — the resume key (durability re-asserted by preflight). */
  threadId?: string;
  raw: SdkTurn;
}

const EFFORTS = new Set<ModelReasoningEffort>(["minimal", "low", "medium", "high", "xhigh"]);

function codexFor(o: RunOpts): Codex {
  const config: Record<string, any> = { ...(o.config ?? {}) };
  if (o.mcpClean) config.mcp_servers = {}; // flattened to `--config mcp_servers={}` by the SDK
  return new Codex(Object.keys(config).length ? { config } : {});
}

function threadOpts(o: RunOpts): ThreadOptions {
  const opt: ThreadOptions = {
    model: o.model,
    sandboxMode: o.sandbox,
    workingDirectory: o.cwd,
    skipGitRepoCheck: true,
  };
  // ALWAYS send the effort override so the kit is hermetic vs the user's config.toml.
  if (EFFORTS.has(o.effort as ModelReasoningEffort)) opt.modelReasoningEffort = o.effort as ModelReasoningEffort;
  return opt;
}

function toResult(turn: SdkTurn, threadId?: string): RunResult {
  return {
    text: turn.finalResponse?.trim() ?? "",
    outputTokens: turn.usage?.output_tokens ?? 0,
    usageRead: turn.usage != null,
    threadId,
    raw: turn,
  };
}

export async function runAgent(o: RunOpts): Promise<RunResult> {
  const codex = codexFor(o);
  const thread = codex.startThread(threadOpts(o));
  const turn = await thread.run(o.prompt, o.outputSchema ? { outputSchema: o.outputSchema } : undefined);
  return toResult(turn, thread.id ?? undefined);
}

/** Resume a previously persisted thread by id. preflight.ts verifies id durability + version pin. */
export async function resumeAgent(threadId: string, prompt: string): Promise<RunResult> {
  const codex = new Codex();
  const thread = codex.resumeThread(threadId, { skipGitRepoCheck: true });
  const turn = await thread.run(prompt);
  return toResult(turn, threadId);
}
