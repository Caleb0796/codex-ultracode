// preflight.ts — the CodexEnv probe (plan Step 0). Run ONCE before any real orchestration:
//   npx tsx src/preflight.ts
// Converts the four unverified SDK<->CLI contract points into one fail-fast preflight. Exits non-zero
// on any violation so a drifted/misconfigured environment fails loudly instead of mid-run.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { Codex } from "@openai/codex-sdk";
import { runAgent } from "./codexClient.js";

let failures = 0;
function check(name: string, ok: boolean, detail = ""): void {
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}\n`);
  if (!ok) failures++;
}

function cliVersion(): string {
  try {
    return execFileSync("codex", ["--version"], { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

function findRollout(threadId: string): string | null {
  // sessions live at ~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl
  const root = path.join(os.homedir(), ".codex", "sessions");
  const hits: string[] = [];
  const walk = (d: string, depth: number) => {
    if (depth > 4 || !fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.isFile() && e.name.includes(threadId)) hits.push(p);
    }
  };
  walk(root, 0);
  return hits[0] ?? null;
}

async function main(): Promise<void> {
  process.stdout.write(`CodexEnv preflight — codex CLI: ${cliVersion()}\n\n`);

  // 1) Resume identity: thread.id -> a real on-disk rollout, and resumeThread round-trips.
  let threadId: string | undefined;
  try {
    const codex = new Codex();
    const thread = codex.startThread({ skipGitRepoCheck: true, modelReasoningEffort: "low" });
    await thread.run("Reply with the single word OK.");
    threadId = thread.id ?? undefined;
    check("1a resume: thread.id present", !!threadId, threadId ?? "");
    const rollout = threadId ? findRollout(threadId) : null;
    check("1b resume: a rollout file matches thread.id", !!rollout, rollout ?? "no rollout-*-<id>.jsonl matched — id is NOT the resume key");
    if (threadId) {
      const resumed = codex.resumeThread(threadId, { skipGitRepoCheck: true });
      const t2 = await resumed.run("Reply with the single word AGAIN.");
      check("1c resume: resumeThread(thread.id) round-trips", !!t2);
    }
  } catch (e) {
    check("1 resume identity", false, String(e));
  }

  // 2) Version pin: warn loudly on drift between PATH codex and recorded rollouts.
  try {
    const sessions = path.join(os.homedir(), ".codex", "sessions");
    let drift = "none detected";
    if (fs.existsSync(sessions)) {
      // sample one recent rollout's cli_version header
      // (informational — drift can fail/silently-fork a resume across rollout schema versions)
      drift = "inspect rollout headers' cli_version vs PATH codex if resume misbehaves";
    }
    check("2 version pin recorded (informational)", true, `PATH=${cliVersion()}; ${drift}`);
  } catch (e) {
    check("2 version pin", false, String(e));
  }

  // 3) MCP override honored + --output-schema works (i.e. openai/codex#15451 isn't biting).
  try {
    const Probe = z.object({ ok: z.boolean() });
    const r = await runAgent({
      prompt: "Return JSON {\"ok\": true} and nothing else.",
      cwd: process.cwd(),
      sandbox: "read-only",
      model: process.env.CODEX_WF_MODEL ?? "gpt-5.5",
      effort: "low",
      outputSchema: (await import("zod-to-json-schema")).zodToJsonSchema(Probe, { target: "openAi" } as any),
      mcpClean: true,
    });
    let parsed: any = null;
    try {
      parsed = JSON.parse(r.text);
    } catch {
      /* leave null */
    }
    check("3 mcp_servers={} + --output-schema honored", parsed?.ok === true, `got: ${r.text.slice(0, 80)}`);
  } catch (e) {
    check("3 mcp override / output-schema", false, String(e));
  }

  // 4) Usage fields present (output_tokens) so the budget meter is structured, not scraped.
  try {
    const r = await runAgent({
      prompt: "Reply with one short sentence.",
      cwd: process.cwd(),
      sandbox: "read-only",
      model: process.env.CODEX_WF_MODEL ?? "gpt-5.5",
      effort: "low",
    });
    check("4 turn.usage output_tokens readable", r.usageRead && r.outputTokens > 0, `outputTokens=${r.outputTokens}, usageRead=${r.usageRead}`);
  } catch (e) {
    check("4 usage fields", false, String(e));
  }

  process.stdout.write(`\n${failures === 0 ? "PREFLIGHT PASSED" : `PREFLIGHT FAILED (${failures})`}\n`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
