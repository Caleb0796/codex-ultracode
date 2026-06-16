// mcp-call.ts — drive the ultracode MCP tool END-TO-END over the MCP protocol (the exact code path
// codex hits after approving the in-session tool call). Proves the server's fan-out actually runs:
// real child codex workers (outside any sandbox, so they keep network) + synthesis + ledger.
//   CODEX_WF_EFFORT=low npx tsx test/mcp-call.ts
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import path from "node:path";
import fs from "node:fs";

let fails = 0;
const ck = (n: string, ok: boolean, d = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${n}${d ? ` — ${d}` : ""}`);
  if (!ok) fails++;
};

async function main(): Promise<void> {
  const repo = process.cwd(); // run from ts/
  const env = Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined)) as Record<string, string>;
  const transport = new StdioClientTransport({
    command: "node",
    args: [path.join(repo, "dist", "mcpServer.js")],
    cwd: repo,
    env,
    stderr: "inherit", // surface the server's [wf] fan-out logs as evidence
  });
  const client = new Client({ name: "ultracode-smoke", version: "0.1.0" });
  await client.connect(transport);

  const tools = await client.listTools();
  ck("server advertises ultracode", tools.tools.some((t) => t.name === "ultracode"), tools.tools.map((t) => t.name).join(", "));

  console.log("\n--- calling ultracode(task, n=2) — real fan-out, this spawns 2 child codex workers + synthesis ---");
  const res: any = await client.callTool(
    { name: "ultracode", arguments: { task: "List two concrete benefits of unit testing.", n: 2 } },
    undefined,
    { timeout: 300000 }
  );
  const text: string = res?.content?.[0]?.text ?? "";
  console.log("\ntool result:", text.slice(0, 600));
  let parsed: any = {};
  try {
    parsed = JSON.parse(text);
  } catch {
    /* leave empty */
  }
  ck("tool returned a run_id", typeof parsed.run_id === "string" && parsed.run_id.length > 0, parsed.run_id ?? "");
  ck("child workers ran (proves children kept network)", parsed.workers >= 1, `workers=${parsed.workers}`);
  ck("synthesis produced", typeof parsed.result === "string" && parsed.result.length > 0, (parsed.result ?? "").slice(0, 80));

  if (parsed.run_id) {
    const dir = path.join(repo, ".codex", "ultracode", "runs", parsed.run_id);
    ck("ledger.md written", fs.existsSync(path.join(dir, "ledger.md")));
    ck("results/workers.json written", fs.existsSync(path.join(dir, "results", "workers.json")));
  }

  await client.close();
  console.log(`\n${fails === 0 ? "MCP TOOL FAN-OUT PASSED end-to-end" : `FAILED (${fails})`}`);
  process.exit(fails === 0 ? 0 : 1);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
