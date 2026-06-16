# Review of codex-instruction.md (installed as ~/.codex/AGENTS.md)

56 findings confirmed by adversarial verification (77 reviewer/verifier agents across two rounds; 0 findings rejected on the merits). Section numbers refer to the original document.

## 1. The structural problem: wrong audience (~40% of the file)

The document transplants Claude Code's *internal implementation* — the subject of your book — into instructions for a model that cannot execute them. The model reads AGENTS.md at inference time; it has no permission engine, no caches, no API plumbing. Confirmed inert (delete or rescope):

- **§5 Permission waterfall** — Claude Code's settings.json allow/deny evaluation order. Codex approvals are harness-side (approval modes + sandbox). The model never "auto-approves" anything; it only chooses between proceeding and asking. Also inaccurate as a Claude Code description: the default is *ask*, not deny.
- **§4 "Error results are required"** — tool results are constructed by the harness; the model is their consumer. ("tool_use block" is Anthropic API vocabulary — a tell this came from Claude Code's agent loop.)
- **§5 Case normalization / separator normalization** — input-canonicalization stages of a permission pipeline. No "before all security checks" hook exists in a model. Kernel worth keeping: case variants of a protected path count as that path.
- **§4 "Large output to disk"** — describes the harness truncation pipeline. Agent-executable version: redirect likely-huge output at command-construction time.
- **§8 Circuit breaker ("3 failed compactions… 3 failed reconnects"), Promise.allSettled, Stale-OK reads, fail-open/fail-closed** — systems-engineering advice; compaction and reconnects are harness internals the model can't count.
- **§2 Gate ordering ("string comparisons before file reads")** — Claude Code's permission-check ordering, not anything the agent does.
- **§7 Memory management** — Claude Code's four-type memory + MEMORY.md index design (verbatim from your ch15). Codex memories are harness-managed generated state (`~/.codex/memories/`), off by default, not AGENTS.md-controllable. §7 even says "CLAUDE.md" — a file Codex never reads.
- **§3 Migration discipline / Leaf module / Store-only-irreproducible** — coherent design principles for code the agent *writes*, but phrased as unconditional conduct rules. Need explicit "when designing systems you build…" scoping or removal from the global file.

## 2. Budget: 25.8 KB = 79% of Codex's combined AGENTS.md budget

Codex concatenates global `~/.codex/AGENTS.md` + repo root + nested files and silently stops at `project_doc_max_bytes` (32 KiB default). The global file alone left ~6.9 KB for every repo's project instructions — the layer that earns its keep (your repo's actual root AGENTS.md is exactly right: commands, src/-is-archival, generated files). Guidance: keep the global file under ~8 KB. Alternative if you want the full version: raise `project_doc_max_bytes` in config.toml deliberately.

## 3. Duplication: at least nine rules stated 2–3×

§9 is a restatement layer — 9 of its 16 principles duplicate earlier sections (four admit it with "(See §X)"). Triple-stated: minimal scope (§1, §3, §9.15), store-only-irreproducible (§3, §7, §9.8), never-bypass-obstacles (§1, §8, §10). Double-stated: verify-before-claiming (§3, §6), two-stage skepticism (§5, §9.14), fail-open/fail-closed (§8, §9.3), cheapest-gate (§2, §9.1), read-all-before-edit (§4, §9.9), proactive reporting (§6, §9.7), --no-verify (§1, §10). Drift already visible: "three similar lines" vs "copy-paste until the fourth". §9's only novel, agent-actionable content: #10 surface trade-offs, #11 confirm scope. The rest belongs in the book (ch31), not in every context window.

## 4. Rules that would actively degrade behavior

- **§6 "Do not summarize what you just did"** — guts the final message. In Codex the final message is often the only surface the user sees (cloud tasks, CI, mobile review); it also contradicts Codex's built-in structured final-answer guidance and §6's own "report issues proactively". Replaced with a positive final-message contract.
- **§2 "When approaching [context] limits, wrap up… if the last two steps produced little progress, stop"** — models can't reliably estimate remaining context; harnesses compact it. The two-step trigger quits at the first hard stretch of debugging. Replaced with change-strategy-don't-retry-identically.
- **§2 confirm-first + §9.11 ">4–5 files wait for confirmation" + §1 mandatory clarifying question** — dead stops in `codex exec`/CI; "actions visible to others" gates pushing the very branch the task asked for; 4–5 files is below routine renames. Replaced with scoped confirm list + non-interactive fallback.
- **§2 "Do not re-read files you already read"** — institutionalizes stale-read editing (formatters, hooks, your own edits change files); compounds §4's read-everything-first. Inverted: re-read before re-editing.
- **§3 unique-match rule ("ask for clarification")** — multi-match is self-fixable by widening context; zero-match means re-read. Escalation converts a 2-second fix into a blocking round trip.
- **§8 "undo completed steps before reporting failure"** — auto-rollback destroys correct work and diagnostic evidence, and contradicts §8's own "do not discard uncommitted changes". Inverted: leave as-is, report.
- **§5 blanket ban on `..` in any path** — forbids `cd ../sibling`, `cmake ..`, `git -C ..`. The `%2e%2e` item is web-server doctrine (shells never percent-decode); identical code exists in your archived `src/memdir/teamMemPaths.ts:27`, where it belongs. Rescoped to untrusted-input paths.
- **Preamble "complete behavioral contract… follow exactly"** — false in a layered setup; instructs the agent to overrule legitimate user waivers. Replaced with a precedence clause.

## 5. Factual errors

- `.fish_config` doesn't exist → `~/.config/fish/config.fish`
- `.mcp.json` is Claude Code's config; Codex's poisoning targets are `~/.codex/config.toml` and AGENTS.md itself — both were missing
- Blanket `.git/` confirmation collides with normal operation (every git command writes inside `.git/`); the real risk is direct edits to hooks/config
- UNC/NTLM: credentials go point-to-point to the named server, not "broadcast" (broadcast is LLMNR/NBT-NS poisoning)
- Secret list: missing PEM private-key blocks (highest-value pattern) and OpenAI `sk-proj-` keys (in a doc *for* Codex), while listing Anthropic keys; "Azure AD client secrets" has no high-confidence pattern (dropped)

## 6. What was missing (now added)

- Instruction precedence (user > repo AGENTS.md > global)
- Non-interactive/CI fallback (don't block; conservative interpretation + state assumptions)
- Final-message contract (outcome first; changed; verified-how; open items)
- Honest-failure rules (report failing tests verbatim; never game tests; distinguish pre-existing failures)
- Match surrounding code style; never import a library without confirming it's a dependency
- Dependency-adding policy
- File-creation policy (no unsolicited docs; clean up scratch files)
- Long-running/interactive command rules (non-interactive flags, timeouts, background + redirect)

## 7. Deliberate judgment calls in the rewrite

- **Kept some overlap with Codex's built-in prompt** (scope discipline, destructive-git bans, adjacent-bug reporting). One reviewer recommended deleting all built-in restatements; I kept the ones where your phrasing adds specifics (`_param` examples, hook-failure-then-new-commit) or where the rule is safety-critical and cheap. Dropped the pure duplicates: task-tracking/plan rules, "be concise", markdown-link file references (the built-in *forbids* URI-style links — plain `path:line` kept).
- **§9 design principles dropped from the global file.** They live in your book (ch31). If you want them active for repos where you build systems, put a scoped "When designing systems you build…" section in that repo's AGENTS.md.
- **Two-stage skepticism kept** (one compressed line) — it's genuinely agent-executable judgment, just reframed from "auto-approve" to "proceed vs ask".
- **`codex-instruction-essential.md` was assessed too**: ~80% of the right cuts, but it kept the `..` ban, CLAUDE.md/`.claude/` references, Anthropic-but-not-OpenAI keys, the no-summaries rule, and a TOP 5 PRINCIPLES section that re-duplicates fail-open/fail-closed. The new rewrite supersedes it.
