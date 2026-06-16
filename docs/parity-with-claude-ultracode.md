# Parity with Claude Code's ultracode

How this project compares to **Claude Code's ultracode** (its **Workflow tool**) — what's at parity, what's
closable, and what's a genuine account/architecture constraint. Findings here were produced by a
verification-driven analysis (parallel finders → adversarial skeptics → synthesis) and, where noted, confirmed
live against the installed Codex SDK and source.

---

## 1. What Claude ultracode is

Claude Code's "ultracode" is the **Workflow tool**: an **in-session harness primitive** the model invokes. The
model authors a deterministic script (loops / conditionals / fan-out); the **harness holds the concurrency
number in code** and runs the agents within the same authenticated, networked session. Its surface:

- `agent(prompt, opts{schema, label, phase, model, isolation, agentType})` → text, or a validated object with
  `schema` (forced StructuredOutput tool call, model retries on mismatch); `null` on terminal failure.
- `parallel(thunks)` — barrier, all-settled (a throwing thunk → `null`).
- `pipeline(items, ...stages)` — **no** barrier, per-item chains, `stage(prev, originalItem, index)`.
- `log` / `phase`, the `args` global, and `workflow(nameOrRef, args)` inline sub-workflows.
- `budget {total, spent(), remaining()}` — an **output-token** hard ceiling across the run.
- **Resume** (`resumeFromRunId`) — cached-prefix replay; **background** runs returning a `runId` with a live
  `/workflows` progress tree.
- A methodology of **quality patterns** (adversarial verify, judge panel, loop-until-dry, multi-modal sweep,
  completeness critic, perspective-diverse verify).

## 2. The core architectural difference

Claude's determinism **lives inside the session** — the harness, not the model, decides the fan-out. Codex's
in-session `spawn_agent` is the opposite: **model-driven and trained to under-spawn** (2–6; "only spawns when you
explicitly ask"). So this project holds the concurrency number **in code**:

- **externally** — the Python kit and the TS engine drive `codex exec` / the SDK with their own `parallel()` /
  `pipeline()` loops; and
- **back inside the session** — via the **MCP-server front door** (§4), where one model tool call hands off to a
  server that fans out deterministically.

---

## 3. Gap table

### At parity

| Capability | Notes |
|---|---|
| `agent` / `parallel` (barrier, all-settled→null) / `pipeline` (no barrier, `(prev,item,index)`, throw→null) | Semantics matched. Plus a **1000-agent lifetime cap** and **4096-item batch cap** (Workflow backstops). |
| Schema-validated structured output | SDK `outputSchema` + **Zod** validation + retry. Optional fields are kept optional by widening to **nullable** (OpenAI-strict requires every key present). |
| Concurrency cap | `min(16, cores-2)`, single shared gate around the **leaf** SDK call (so nested `pipeline→parallel→agent` can't deadlock or exceed the cap). |
| Quality patterns | Adversarial verify (refute + lens modes, **tie = kill**), judge panel (**synthesize from winner + graft runner-up ideas**), multi-modal sweep, loop-until-{dry,count,budget}, completeness critic, review-then-verify. Ported in both TS and Python. |
| `log` / `phase` / `args` | Present (`args` via `CODEX_WF_ARGS`). |

### At parity or better

| Capability | Claude | This project |
|---|---|---|
| **Token accounting** | `budget.spent()` output tokens | Read from the SDK's structured `turn.usage.output_tokens` (verified live) — **no footer scraping**. A per-agent reservation bounds concurrent overshoot. Still post-hoc, so the ceiling is approximate under concurrency. |
| **Per-agent model / effort** | fixed `agentType` | Each `agent()` can run a different `model` / `modelReasoningEffort` — enables independent-judge-model bias reduction. |

### Closable — and now closed

| Gap | Claude | This project | Mechanism |
|---|---|---|---|
| **In-session deterministic fan-out + spawner keeps network** (A1) | Workflow *is* an in-session primitive holding the fan-out number in code | **Closed** (high confidence) | The **MCP-server front door** (§4). One model tool call; the server holds the number; network retained because Codex doesn't sandbox MCP-server processes. |

### Partial

| Gap | Claude | This project |
|---|---|---|
| **Resume** (A-/REL) | `resumeFromRunId` cached-prefix replay | `resumeThread(id)` (per-thread continuation; `thread.id` IS the resume key, verified) **+** a read-only **content-hash cache** (only side-effect-free agents are cached — replaying a writer would skip its diff). Not full cached-prefix script replay. |
| **Live background progress** (A2) | `runId` + background + live `/workflows` tree | `runStreamed` gives structured progress *data*; `run_id` + `workflow_status` over the ledger. But Codex's MCP client only **logs** `notifications/progress` — no in-client live tree, and a tool call is one request/response item, so true detached background needs a server-owned job + polling. |
| **MCP access for agents** (A4) | workflow agents reach session MCP tools | Default is MCP-clean (`mcp_servers={}`). The SDK `config` can selectively **whitelist** read-only MCP servers per agent — closer to parity, opt-in. |
| **Standing default-on activation** (C1) | a standing toggle; authors+runs a workflow per substantive task by default | Keyword / explicit-ask gated (Codex "only spawns when asked" + a deliberate cost-control guarantee). The MCP tool makes activation one clean call, but it stays opt-in. |

### Architectural / account-blocked

| Gap | Why |
|---|---|
| **Writers run tests/builds in-agent** (A3) | This account's cloud policy forces `approval_policy = OnRequest`, so `codex exec` auto-rejects shell commands. Writers are **edit-only**; verification is the orchestrator's job after collecting diffs. (A spike: an orchestrator-owned MCP `run_tests` tool — a *tool call*, not shell-exec — may bypass this; untested.) |
| **Tool-call-layer schema** (A5) | Codex exposes only `--output-schema` (server-side coercion), not a forced StructuredOutput tool call with in-context retry. Zod-validate + retry achieves the practical effect; the mechanism differs. Low impact. |

---

## 4. The MCP-server front door (the gap-closer)

**The single highest-leverage move.** Wrapping the orchestrator as a stdio MCP server registered in
`~/.codex/config.toml` makes deterministic fan-out an **in-session** primitive.

**Why it works (source-verified, high confidence).** Codex launches a `config.toml` stdio MCP server via
`codex-rs/rmcp-client/src/stdio_server_launcher.rs` with a plain process spawn and **zero** Seatbelt / Landlock /
seccomp wrapping — that crate imports no sandboxing code. Codex applies its OS sandbox **per-command** to
model-generated shell/exec calls, **not** to MCP-server processes or their children. So the orchestrator-as-MCP-server
is a **sibling of the harness**: it keeps network + full filesystem regardless of the session's `sandbox_mode`, and
the codex workers **it** spawns are its children — also outside the per-command sandbox, so they keep network too.

This **inverts** the standing "don't spawn `codex exec` from inside a sandboxed session — the child loses network"
rule (codex issue #15524): that rule is about exec launched through the *shell tool*; an MCP server is not, so it
escapes the inheritance. Net effect: the in-session model makes **one** conservative tool call
(`ultracode(task, n?)`) and the **server** deterministically fans out N — relocating the harness-held concurrency
number **into the session** without asking a conservatism-trained model to fan out.

**Caveats baked into the implementation:**

1. **Headless approval (codex issue #24135).** Under non-interactive `codex exec`, a cloud-forced `OnRequest`
   approval **auto-cancels** the tool call (no stdin to approve). In an **interactive** session you approve once
   and it proceeds. (`npm run mcp:call` drives the same server code path directly, end-to-end.)
2. **Non-interactive tool.** The tool runs its own child codex runs and must never surface an approval, or
   headless callers stall.
3. **Bound the fan-out yourself.** Codex source has no hard recursion/depth cap (`ULTRACODE_MAX_FANOUT`, default 32).
4. **Auth env must be present** for the server *and* its children (the launcher does `env_clear` — provide
   `HOME` / `CODEX_HOME` / `PATH`).
5. **Children run MCP-clean** so they don't recursively boot this same server and so `--output-schema` is honored
   (openai/codex#15451). **Don't** expose the stdio server over a network without auth.

---

## 5. What's verified (the receipts)

| Step | Result |
|---|---|
| `npm install` / ESM import / `tsc --noEmit` / `npm run build` | clean; SDK 0.125.0 + bundled codex |
| Offline `vitest` | **18 / 18** (strict/nullable schema, budget ceiling + propagation, null-return, adversarial tie=kill, judge synthesis, sweep dedupe, loops, single-gate concurrency under nesting, ledger, read-only-only cache, `extractJson` fallback, pipeline no-barrier) |
| Live **preflight** | **4 / 4** — `thread.id` IS the resume key (rollout round-trips), `mcp_servers={}` + `--output-schema` honored, `usage.output_tokens` readable, effort override neutralizes config |
| Live **engine smoke** | parallel schema agents **3/3** (answers 6/8/10); worktree writer → real diff; **no worktree/branch leak** |
| **MCP stdio handshake** | server boots, completes JSON-RPC handshake, advertises all 3 tools |
| **MCP tool fan-out, end-to-end** | one `ultracode(n=2)` call → **2 child codex workers** (each produced distinct content → network retained) → synthesis → ledger (`run.json` / `ledger.md` / `results/workers.json`) |

While iterating against the real SDK types, five bugs were found and fixed: the config mechanism was wrong
(camelCase `ThreadOptions`, not a snake_case `config` object); `Turn` isn't exported (use the `RunResult` alias);
`resumeThread` needed `skipGitRepoCheck` (caught by the live preflight); an offline budget test was wrong (with
`EST=0` there's no overshoot bound); and the atexit cleanup printed a `fatal` in a non-git CWD.

---

## 6. Known limitations / environment constraints

- **Account cloud policy forces `OnRequest`** (it rejects `Never` and overrides `untrusted`). Consequence:
  headless `codex exec` can't auto-approve the in-session MCP tool call, and writer agents can't run shell in
  exec mode. Both are account-level, not code defects.
- **No in-client live tree.** Codex's MCP client logs progress notifications but doesn't render a `/workflows`-style
  tree; progress is via the run ledger.
- **Version drift is real.** Pin `@openai/codex-sdk` to a version whose bundled codex matches your resume target
  (this machine had a 0.125 PATH binary with sessions written by 0.117 → 0.140).
- **Budget is approximate under concurrency** — Codex reports tokens post-hoc, so the reservation bounds overshoot
  but isn't a hard pre-spend guarantee.
