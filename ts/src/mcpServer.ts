// mcpServer.ts — the in-session front door (plan Step 3). A single-process stdio MCP server over the
// SAME engine. Register it in ~/.codex/config.toml:
//
//   [mcp_servers.ultracode]
//   command = "node"
//   args = ["/abs/path/to/ts/dist/mcpServer.js"]
//   # env = { OPENAI_API_KEY = "..." }   # auth MUST be present (launcher does env_clear)
//
// WHY THIS CLOSES THE GAP (source-verified): codex launches config.toml MCP servers with no sandbox
// wrapping (rmcp-client/src/stdio_server_launcher.rs), so this process keeps network + filesystem and
// the codex workers IT spawns keep network too. The in-session model makes ONE tool call; the SERVER
// holds the concurrency number — deterministic fan-out, in-session.
//
// HARD REQUIREMENTS (do not regress):
//  - Self-contained + NON-INTERACTIVE: never surfaces an approval, or headless `codex exec` callers
//    stall (issue #24135). Children run read-only / edit-only; verification stays orchestrator-side.
//  - Children run MCP-CLEAN (CODEX_WF_MCP_CLEAN=1, the engine default) so they don't recursively boot
//    this same server and so --output-schema is honored (openai/codex#15451).
//  - Fan-out is BOUNDED here (no hard cap exists in codex source).
//  - Do NOT expose this stdio server over a network without auth.
//  - Live progress is APPROXIMATED (codex only logs MCP progress notifications) — use the ledger tools.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import * as wf from "./codexWorkflow.js";
import { reviewThenVerify } from "./codexPatterns.js";

const MAX_FANOUT = wf.finiteOr(process.env.ULTRACODE_MAX_FANOUT, 32); // bound recursion/resource use (NaN-safe)

const server = new McpServer({ name: "ultracode", version: "0.1.0" });

// ultracode(task, n?) — deterministic fan-out of N read-only workers, then synthesis. One tool call,
// the server decides N. This is the in-session deterministic-fan-out primitive.
server.tool(
  "ultracode",
  "Run a deterministic multi-agent fan-out over a task (N independent read-only workers + synthesis). " +
    "Returns the synthesized result and a run_id. Non-interactive; workers cannot run shell.",
  { task: z.string(), n: z.number().int().optional() },
  async ({ task, n }: { task: string; n?: number }) => {
    const fan = Math.max(1, Math.floor(Math.min(MAX_FANOUT, n ?? wf.CONCURRENCY)));
    const { id, path: runDir } = wf.startRun(`ultracode: ${task.slice(0, 60)}`);
    const workers = await wf.parallel(
      Array.from({ length: fan }, (_, i) => () =>
        wf.agent(`${task}\n\n(You are worker ${i + 1} of ${fan}. Work independently; return your findings as raw data.)`, {
          label: `worker-${i + 1}`,
        })
      )
    );
    const ok = workers.filter((w) => w != null);
    wf.saveResult("workers", { requested: fan, succeeded: ok.length, failed: fan - ok.length, outputs: ok }, runDir);
    if (ok.length === 0) {
      // Don't synthesize confident prose over zero coverage — report the failure instead.
      wf.writeLedger({ Task: task, Workers: `0/${fan}`, Error: "all workers failed" }, runDir);
      return { content: [{ type: "text" as const, text: JSON.stringify({ run_id: id, requested: fan, workers: 0, failed: fan, result: null, error: "all workers failed — no coverage" }) }] };
    }
    const synthesis = await wf.agent(
      `Synthesize one best answer from these ${ok.length} independent worker outputs for the task.\n\nTASK:\n${task}\n\n` +
        ok.map((w, i) => `WORKER ${i + 1}:\n${typeof w === "string" ? w : JSON.stringify(w)}`).join("\n\n"),
      { role: "synthesizer" }
    );
    wf.writeLedger({ Task: task, Workers: `${ok.length}/${fan}`, Synthesis: String(synthesis ?? "") }, runDir);
    return { content: [{ type: "text" as const, text: JSON.stringify({ run_id: id, requested: fan, workers: ok.length, failed: fan - ok.length, result: synthesis }) }] };
  }
);

// ultracode_review(dimensions, target?) — one reviewer per dimension, each finding adversarially verified.
server.tool(
  "ultracode_review",
  "Review a target across dimensions; each finding is adversarially verified before it survives. Returns confirmed findings + run_id.",
  { dimensions: z.array(z.string()), target: z.string().optional() },
  async ({ dimensions, target }: { dimensions: string[]; target?: string }) => {
    const { id, path: runDir } = wf.startRun(`review: ${(target ?? "cwd").slice(0, 60)}`);
    const FIND = z.object({ findings: z.array(z.object({ title: z.string(), detail: z.string() })) });
    const { confirmed, failed, reviewed } = await reviewThenVerify(dimensions, FIND, target ?? "the code in this directory");
    wf.saveResult("confirmed", { confirmed, reviewed, failed }, runDir);
    // Surface failed dimensions so an empty `confirmed` from reviewer failures isn't read as "clean".
    return { content: [{ type: "text" as const, text: JSON.stringify({ run_id: id, confirmed, reviewed, failed_dimensions: failed }) }] };
  }
);

// workflow_status(run_id) — read the ledger trail (the approximated-progress path).
server.tool(
  "workflow_status",
  "Read the run ledger (run.json + ledger.md) for a run_id produced by an ultracode tool.",
  { run_id: z.string() },
  async ({ run_id }: { run_id: string }) => {
    if (!wf.isValidRunId(run_id)) {
      // Reject path traversal and typos instead of joining an arbitrary string into the runs path.
      return { content: [{ type: "text" as const, text: JSON.stringify({ run_id, found: false, error: "invalid run_id (expected <unix-seconds>-<6 hex>)" }) }] };
    }
    const dir = path.join(process.env.CODEX_WF_CWD ?? process.cwd(), ".codex", "ultracode", "runs", run_id);
    if (!fs.existsSync(dir)) {
      return { content: [{ type: "text" as const, text: JSON.stringify({ run_id, found: false, error: "run not found" }) }] };
    }
    const read = (f: string) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "");
    const status = { run_id, found: true, run: read(path.join(dir, "run.json")), ledger: read(path.join(dir, "ledger.md")) };
    return { content: [{ type: "text" as const, text: JSON.stringify(status) }] };
  }
);

async function main(): Promise<void> {
  await server.connect(new StdioServerTransport());
  process.stderr.write("[ultracode-mcp] stdio server ready\n");
}
main().catch((e) => {
  process.stderr.write(`[ultracode-mcp] fatal: ${String(e)}\n`);
  process.exit(1);
});
