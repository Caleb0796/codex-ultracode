// offline.test.ts — runs the engine + patterns with the SDK adapter stubbed (no network).
//   npm install && npm test
// Mirrors the Python offline suite plus the review's new guards.

import { describe, it, expect, beforeEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

// Control the deterministic environment BEFORE importing the engine (consts read env at import).
process.env.CODEX_WF_CONCURRENCY = "2";
process.env.CODEX_WF_EST_TOKENS = "0";
process.env.CODEX_WF_CWD = fs.mkdtempSync(path.join(os.tmpdir(), "uc-test-"));

const ctl = vi.hoisted(() => ({ skeptic: "all_true", cnt: 0, active: 0, max: 0, delay: 0, outTokens: 5 }));

vi.mock("../src/codexClient.js", () => ({
  runAgent: async (o: any) => {
    ctl.active++;
    ctl.max = Math.max(ctl.max, ctl.active);
    if (ctl.delay) await new Promise((r) => setTimeout(r, ctl.delay));
    try {
      const p: string = o.prompt;
      if (/FAILME/.test(p)) throw new Error("boom");
      let text = "ans";
      if (/WRAPJSON/.test(p)) text = 'Sure! Here it is:\n{"answer": 42}\nLet me know if you need more.';
      else if (/EMPTYME/.test(p)) text = "";
      else if (/acting as: skeptic/.test(p)) {
        if (ctl.skeptic === "all_true") text = JSON.stringify({ real: true, why: "x" });
        else if (ctl.skeptic === "all_false") text = JSON.stringify({ real: false, why: "x" });
        else {
          const i = ctl.cnt++;
          text = JSON.stringify({ real: i === 0, why: "x" }); // tie: first affirms, rest refute
        }
      } else if (/acting as: judge/.test(p)) text = JSON.stringify({ best_index: 1, why: "b" });
      else if (/acting as: synthesizer/.test(p)) text = "SYNTH";
      else if (/ searcher\./.test(p)) {
        const m = /BY (\w+)\./.exec(p);
        const table: Record<string, any> = { name: { findings: [{ id: 1 }, { id: 2 }] }, content: { findings: [{ id: 2 }, { id: 3 }] } };
        text = JSON.stringify(table[m?.[1] ?? "name"]);
      }
      return { text, outputTokens: ctl.outTokens, usageRead: true, threadId: "t", raw: {} };
    } finally {
      ctl.active--;
    }
  },
  resumeAgent: async () => ({ text: "", outputTokens: 0, usageRead: true, raw: {} }),
}));

const wf = await import("../src/codexWorkflow.js");
const pat = await import("../src/codexPatterns.js");

beforeEach(() => {
  Object.assign(ctl, { skeptic: "all_true", cnt: 0, active: 0, max: 0, delay: 0, outTokens: 5 });
  wf._setBudget(null);
  wf._resetMeters();
});

describe("schema: strict + nullable widening", () => {
  it("widens caller-optional to nullable, lists all required, keeps required types", () => {
    const s = { type: "object", properties: { a: { type: "string" }, b: { type: "integer" } }, required: ["a"] };
    const out = wf.strict(JSON.parse(JSON.stringify(s)));
    expect(out.properties.b.type).toEqual(["integer", "null"]);
    expect(out.properties.a.type).toBe("string");
    expect(new Set(out.required)).toEqual(new Set(["a", "b"]));
    expect(out.additionalProperties).toBe(false);
  });
});

describe("budget ceiling", () => {
  it("throws BudgetExceeded once the ceiling is reached, and propagates (terminal)", async () => {
    wf._setBudget(8);
    ctl.outTokens = 5;
    expect(await wf.agent("read 1")).toBe("ans"); // tokens 5
    expect(await wf.agent("read 2")).toBe("ans"); // tokens 10
    await expect(wf.agent("read 3")).rejects.toBeInstanceOf(wf.BudgetExceeded); // 10 >= 8
  });
  it("parallel converts a thrown ceiling to null once the budget is exhausted", async () => {
    wf._setBudget(8);
    ctl.outTokens = 5;
    await wf.agent("warm1"); // tokens 5
    await wf.agent("warm2"); // tokens 10 >= 8
    const r = await wf.parallel([() => wf.agent("x"), () => wf.agent("y")]);
    expect(r).toEqual([null, null]); // both reserve() throw BudgetExceeded -> null
  });
});

describe("agent() contract", () => {
  it("returns null on terminal failure after retries", async () => {
    expect(await wf.agent("FAILME", { retries: 1 })).toBeNull();
  });
});

describe("adversarial_verify", () => {
  it("3 affirming refuters -> survives", async () => {
    ctl.skeptic = "all_true";
    expect((await pat.adversarialVerify("c", { nSkeptics: 3 })).survives).toBe(true);
  });
  it("3 refuting -> killed", async () => {
    ctl.skeptic = "all_false";
    expect((await pat.adversarialVerify("c", { nSkeptics: 3 })).survives).toBe(false);
  });
  it("even-split tie -> KILL", async () => {
    ctl.skeptic = "tie";
    expect((await pat.adversarialVerify("c", { nSkeptics: 2 })).survives).toBe(false);
  });
});

describe("judge_panel synthesizes from winner", () => {
  it("returns the synthesized answer and keeps attempts", async () => {
    const r = await pat.judgePanel("t", ["a", "b", "c"]);
    expect(r.winner).toBe("SYNTH");
    expect(r.selected.approach).toBe("b");
    expect(r.attempts.length).toBe(3);
  });
});

describe("multi_modal_sweep dedupe-union", () => {
  it("unions overlapping ids across modalities", async () => {
    const { z } = await import("zod");
    const schema = z.object({ findings: z.array(z.object({ id: z.number() })) });
    const u = await pat.multiModalSweep(["name", "content"], "the repo", { schema, key: (x: any) => String(x.id) });
    expect(u.map((x: any) => x.id).sort()).toEqual([1, 2, 3]);
  });
});

describe("loop terminators", () => {
  it("loop_until_count reaches the target", async () => {
    const found = await pat.loopUntilCount((r) => [{ id: r * 10 + 1 }, { id: r * 10 + 2 }], (x) => String(x.id), 5);
    expect(found.length).toBeGreaterThanOrEqual(5);
  });
  it("loop_until_budget runs a single round when no budget is set", async () => {
    wf._setBudget(null);
    const found = await pat.loopUntilBudget((r) => [{ id: r }], (x) => String(x.id));
    expect(found.length).toBe(1);
  });
});

describe("concurrency: single gate under nesting never exceeds CONCURRENCY", () => {
  it("nested pipeline -> parallel -> agent caps in-flight SDK calls at CONCURRENCY (2)", async () => {
    ctl.delay = 8;
    await wf.pipeline(
      [1, 2, 3, 4, 5],
      (_n: number) => wf.parallel([() => wf.agent("a"), () => wf.agent("b"), () => wf.agent("c")])
    );
    expect(ctl.max).toBeLessThanOrEqual(2);
  });
});

describe("run ledger", () => {
  it("writes run.json, results, and ledger.md", () => {
    const { id, path: p } = wf.startRun("demo");
    wf.saveResult("f", { ok: 1 });
    wf.writeLedger({ S: "b" });
    expect(fs.existsSync(path.join(p, "run.json"))).toBe(true);
    expect(fs.existsSync(path.join(p, "results", "f.json"))).toBe(true);
    expect(fs.readFileSync(path.join(p, "ledger.md"), "utf8")).toContain("## S");
    expect(id).toMatch(/^\d+-[0-9a-f]{6}$/);
  });
});

describe("cache is read-only only", () => {
  it("read-only agents cache within a run; identical re-run hits", async () => {
    wf.startRun("cache-test");
    const a = await wf.agent("cache me");
    const b = await wf.agent("cache me");
    expect(a).toBe(b); // second served from cache (same text)
  });
});

describe("extractJson fallback", () => {
  it("recovers a schema object when the model wraps JSON in prose", async () => {
    const { z } = await import("zod");
    const r = await wf.agent("WRAPJSON please", { schema: z.object({ answer: z.number() }) });
    expect(r).toEqual({ answer: 42 });
  });
});

describe("schema authoring guard", () => {
  it("assertNoOptional rejects .optional() and allows .nullable()", async () => {
    const { z } = await import("zod");
    expect(() => pat.assertNoOptional(z.object({ a: z.string().optional() }))).toThrow();
    expect(() => pat.assertNoOptional(z.object({ a: z.string().nullable() }))).not.toThrow();
  });
});

describe("pipeline no-barrier semantics", () => {
  it("drops a throwing stage's item to null; other items survive", async () => {
    const out = await wf.pipeline(
      [1, 2, 3],
      (n: number) => n,
      (n: number) => {
        if (n === 2) throw new Error("boom");
        return n * 10;
      }
    );
    expect(out).toEqual([10, null, 30]);
  });
});

describe("strict widens nested + array schemas", () => {
  it("nested optionals become nullable; array item objects get all-required + additionalProperties:false", () => {
    const s = {
      type: "object",
      properties: {
        outer: { type: "object", properties: { x: { type: "string" }, y: { type: "number" } }, required: ["x"] },
        list: { type: "array", items: { type: "object", properties: { a: { type: "boolean" } } } },
      },
      required: ["outer"],
    };
    const o = wf.strict(JSON.parse(JSON.stringify(s)));
    expect(o.properties.outer.properties.y.type).toEqual(["number", "null"]); // nested optional widened
    expect(new Set(o.properties.outer.required)).toEqual(new Set(["x", "y"]));
    expect(o.properties.list.type).toEqual(["array", "null"]); // top-level optional widened
    expect(o.properties.list.items.required).toEqual(["a"]); // array item object: all required
    expect(o.properties.list.items.additionalProperties).toBe(false);
    expect(o.properties.list.items.properties.a.type).toEqual(["boolean", "null"]);
  });
});

describe("confirmed-finding fixes (review run 1781597331-21abba)", () => {
  it("#4/#13/#16 finiteOr falls back on non-finite, accepts valid numbers", () => {
    expect(wf.finiteOr("abc", 5)).toBe(5);
    expect(wf.finiteOr("", 5)).toBe(5);
    expect(wf.finiteOr(undefined, 7)).toBe(7);
    expect(wf.finiteOr("12", 5)).toBe(12);
  });

  it("#2 semaphore never exceeds max when a new caller arrives mid-release", async () => {
    const sem = new wf.Semaphore(1);
    let active = 0, peak = 0;
    let releaseA: () => void = () => {};
    const gateA = new Promise<void>((r) => (releaseA = r));
    const run = (gate: Promise<void>) =>
      sem.run(async () => { active++; peak = Math.max(peak, active); await gate; active--; });
    const a = run(gateA);
    await Promise.resolve();
    const b = run(Promise.resolve());
    releaseA();
    const c = run(Promise.resolve()); // arrives synchronously right after A releases
    await Promise.all([a, b, c]);
    expect(peak).toBeLessThanOrEqual(1);
  });

  it("#1 saveResult/writeLedger honor an explicit run dir (run isolation)", () => {
    const r1 = wf.startRun("iso-a");
    const r2 = wf.startRun("iso-b"); // overwrites the module-global current run
    wf.saveResult("x", { v: 1 }, r1.path);
    wf.writeLedger({ S: "for-r1" }, r1.path);
    expect(fs.existsSync(path.join(r1.path, "results", "x.json"))).toBe(true);
    expect(fs.existsSync(path.join(r2.path, "results", "x.json"))).toBe(false);
    expect(fs.readFileSync(path.join(r1.path, "ledger.md"), "utf8")).toContain("for-r1");
  });

  it("#5 agent() rejects a Zod schema using .optional() with a clear error", async () => {
    const { z } = await import("zod");
    await expect(wf.agent("x", { schema: z.object({ a: z.string().optional() }) })).rejects.toThrow(/nullable/i);
  });

  it("#6 agent() rejects a non-object root schema (array/union)", async () => {
    const { z } = await import("zod");
    await expect(wf.agent("x", { schema: z.array(z.number()) })).rejects.toThrow(/object/i);
  });

  it("#7 strict() applies required + additionalProperties to a non-required nested object", () => {
    const s = { type: "object", properties: { outer: { type: "object", properties: { a: { type: "string" } } } }, required: [] };
    const o = wf.strict(JSON.parse(JSON.stringify(s)));
    expect(o.properties.outer.type).toEqual(["object", "null"]); // widened (non-required)
    expect(o.properties.outer.required).toEqual(["a"]); // still strictified
    expect(o.properties.outer.additionalProperties).toBe(false);
  });

  it("#9/#17 isValidRunId accepts startRun format and rejects traversal", () => {
    expect(wf.isValidRunId("1781597331-21abba")).toBe(true);
    expect(wf.isValidRunId("../../etc/passwd")).toBe(false);
    expect(wf.isValidRunId("nope")).toBe(false);
    expect(wf.isValidRunId("")).toBe(false);
  });

  it("#18 agent() treats an empty response as a failure (returns null)", async () => {
    expect(await wf.agent("EMPTYME please")).toBeNull();
  });

  it("#14 reviewThenVerify reports failed dimensions instead of false-clean", async () => {
    const { z } = await import("zod");
    const FIND = z.object({ findings: z.array(z.object({ title: z.string(), detail: z.string() })) });
    const r = await pat.reviewThenVerify(["FAILME", "clean"], FIND);
    expect(r.failed).toContain("FAILME");
    expect(Array.isArray(r.confirmed)).toBe(true);
  });
});
