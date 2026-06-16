// live-smoke.ts — exercises the REAL engine against codex (no stubs). Run at low effort:
//   CODEX_WF_EFFORT=low npx tsx test/live-smoke.ts
// Covers what the preflight doesn't: parallel fan-out + the worktree-writer path (Node runs git,
// diff capture, auto-clean / no leak).

import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { z } from "zod";
import * as wf from "../src/codexWorkflow.js";

let fails = 0;
const ck = (n: string, ok: boolean, d = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${n}${d ? ` — ${d}` : ""}`);
  if (!ok) fails++;
};

async function main(): Promise<void> {
  wf.startRun("live-smoke");

  // A — parallel read-only schema agents (engine core: parallel + limiter + schema + usage + ledger)
  const Schema = z.object({ answer: z.number() });
  const tasks = [3, 4, 5];
  const results = await wf.parallel(
    tasks.map((t) => () => wf.agent(`Compute ${t} * 2 and return JSON {"answer": <number>} only.`, { schema: Schema, label: `mul-${t}` }))
  );
  const okCount = results.filter((r) => r && typeof r.answer === "number").length;
  ck("A parallel schema agents return validated objects", okCount === tasks.length, `${okCount}/${tasks.length} ok; answers=${JSON.stringify(results)}`);
  ck("A budget accounted output tokens", wf.budget.spent() > 0, `spent=${wf.budget.spent()}`);

  // B — worktree writer in a temp git repo (Node-runs-git, diff capture, auto-clean)
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "live-repo-"));
  execFileSync("git", ["-C", repo, "init", "-q"]);
  execFileSync("git", ["-C", repo, "config", "user.email", "t@t"]);
  execFileSync("git", ["-C", repo, "config", "user.name", "t"]);
  fs.writeFileSync(path.join(repo, "seed.txt"), "seed\n");
  execFileSync("git", ["-C", repo, "add", "-A"]);
  execFileSync("git", ["-C", repo, "commit", "-qm", "seed"]);

  const before = wf.collectedDiffs().length;
  await wf.agent("Create a new file named hello.txt whose entire contents are the single word WORLD.", {
    isolation: "worktree",
    cwd: repo,
    label: "writer",
  });
  const diffs = wf.collectedDiffs();
  const got = diffs.slice(before).map((d) => d.diff).join("\n");
  ck("B worktree writer produced a diff", diffs.length > before, `diffs=${diffs.length}`);
  ck("B diff contains the intended edit", /hello\.txt/.test(got) && /WORLD/.test(got), got.slice(0, 140).replace(/\n/g, "  "));
  const wtlist = execFileSync("git", ["-C", repo, "worktree", "list"], { encoding: "utf8" });
  ck("B no worktree leak (cxwt-)", !/cxwt-/.test(wtlist));
  const branches = execFileSync("git", ["-C", repo, "branch", "--list", "cxwf/*"], { encoding: "utf8" });
  ck("B no branch leak (cxwf/)", branches.trim() === "");
  fs.rmSync(repo, { recursive: true, force: true });

  console.log(`\n${fails === 0 ? "LIVE SMOKE PASSED" : `LIVE SMOKE FAILED (${fails})`} — total output tokens: ${wf.budget.spent()}`);
  process.exit(fails === 0 ? 0 : 1);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
