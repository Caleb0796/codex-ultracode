// codexPatterns.ts — the ultracode methodology on top of codexWorkflow (1:1 port of codex_patterns.py).
//
// SCHEMA CONVENTION (enforced): any caller-OPTIONAL field MUST be z.T().nullable(), NEVER .optional().
// .optional() means "key may be ABSENT" which contradicts OpenAI strict (every key present); the engine
// widens non-required props to nullable, so .nullable() is the faithful encoding. assertNoOptional()
// below is a runtime guard against the foot-gun.

import { z, type ZodTypeAny } from "zod";
import * as wf from "./codexWorkflow.js";

const VERDICT = z.object({ real: z.boolean(), why: z.string() });
const JUDGE = z.object({ best_index: z.number().int(), why: z.string() });
const COMPLETENESS = z.object({ gaps: z.array(z.string()), complete: z.boolean() });

export const LENS_VOCABULARY = ["correctness", "security", "perf", "reproduce"] as const;

function defaultKey(x: unknown): string {
  return typeof x === "object" ? JSON.stringify(x) : String(x);
}

/** Guard: reject z.optional() in a workflow schema (use .nullable() instead). Best-effort shape check. */
export function assertNoOptional(schema: ZodTypeAny, where = "schema"): void {
  const seen = new Set<any>();
  const walk = (s: any) => {
    if (!s || typeof s !== "object" || seen.has(s)) return;
    seen.add(s);
    const def = s._def;
    if (def?.typeName === "ZodOptional")
      throw new Error(`${where}: use .nullable() not .optional() for caller-optional fields`);
    for (const v of Object.values(s)) walk(v);
    if (def) for (const v of Object.values(def)) walk(v);
    if (def?.shape) {
      const shape = typeof def.shape === "function" ? def.shape() : def.shape;
      for (const v of Object.values(shape)) walk(v);
    }
  };
  walk(schema);
}

/** Independent skeptics try to REFUTE `claim`; survives only by majority affirmation (tie = KILL). */
export async function adversarialVerify(
  claim: string,
  opts: { lenses?: readonly string[]; nSkeptics?: number; threshold?: number } = {}
): Promise<{ survives: boolean; votes: Array<{ real: boolean; why: string } | null> }> {
  const framings = opts.lenses?.length
    ? opts.lenses.map((l) => `the ${l} lens`)
    : Array.from({ length: opts.nSkeptics ?? 3 }, (_, i) => `an independent review (#${i + 1})`);
  const threshold = opts.threshold ?? Math.floor(framings.length / 2) + 1;
  const votes = await wf.parallel(
    framings.map((framing) => () =>
      wf.agent(
        `Adversarially verify this claim through ${framing}. Try to REFUTE it; default to real=false if the ` +
          `evidence does not clearly hold.\n\nClaim: ${claim}`,
        { schema: VERDICT, role: "skeptic" }
      )
    )
  );
  const real = votes.filter((v) => v && v.real);
  const survives = real.length >= threshold;
  wf.log(`adversarial_verify: ${real.length}/${framings.length} affirm (need ${threshold}) -> ${survives ? "survives" : "killed"}`);
  return { survives, votes };
}

/** N attempts from different angles; a judge scores; a synthesizer builds the answer FROM the winner
 *  WHILE GRAFTING the best runner-up ideas (the defining step — a combiner, not a selector). */
export async function judgePanel(
  task: string,
  approaches: string[],
  schema?: ZodTypeAny
): Promise<{ winner: any; selected: any; why: string | null; attempts: any[] }> {
  let attempts = await wf.parallel(
    approaches.map((a) => async () => ({ approach: a, answer: await wf.agent(`${task}\n\nApproach: ${a}.`, { schema }) }))
  );
  attempts = attempts.filter((a) => a && a.answer != null);
  if (attempts.length === 0) return { winner: null, selected: null, why: null, attempts: [] };
  wf.log(`judge_panel: scoring ${attempts.length} attempts`);
  const judged = await wf.agent(
    "Score these attempts 0-10 for correctness and completeness; return the index of the best.\n\n" +
      attempts.map((a, i) => `[${i}] (${a!.approach}): ${JSON.stringify(a!.answer)}`).join("\n\n"),
    { schema: JUDGE, role: "judge" }
  );
  let bestIdx = judged ? judged.best_index : 0;
  if (!(bestIdx >= 0 && bestIdx < attempts.length)) bestIdx = 0;
  const best = attempts[bestIdx]!;
  const runners = attempts.filter((_, i) => i !== bestIdx);
  if (runners.length === 0) return { winner: best.answer, selected: best, why: judged?.why ?? null, attempts };
  const synthesized = await wf.agent(
    "Produce the best possible final answer: START from the winning attempt and GRAFT the strongest ideas " +
      "from the runners-up. Return only the synthesized answer.\n\n" +
      `TASK:\n${task}\n\nWINNER (${best.approach}):\n${JSON.stringify(best.answer)}\n\n` +
      runners.map((r) => `RUNNER-UP (${r!.approach}):\n${JSON.stringify(r!.answer)}`).join("\n\n"),
    { schema, role: "synthesizer" }
  );
  return { winner: synthesized ?? best.answer, selected: best, why: judged?.why ?? null, attempts };
}

/** One finder per DISTINCT search modality, then dedupe-union — one modality's blind spot covered by others. */
export async function multiModalSweep(
  modalities: string[],
  target: string,
  opts: { schema?: ZodTypeAny; key?: (x: unknown) => string } = {}
): Promise<any[]> {
  const key = opts.key ?? defaultKey;
  const batches = await wf.parallel(
    modalities.map((m) => () =>
      wf.agent(`Search ${target} BY ${m}. Return only what THIS search surfaces, as a findings list.`, {
        schema: opts.schema,
        role: `${m} searcher`,
      })
    )
  );
  const seen = new Set<string>();
  const union: any[] = [];
  for (const b of batches) {
    const items = Array.isArray(b) ? b : b && typeof b === "object" ? b.findings ?? [] : [];
    for (const x of items) {
      const k = key(x);
      if (!seen.has(k)) {
        seen.add(k);
        union.push(x);
      }
    }
  }
  wf.log(`multi_modal_sweep: ${modalities.length} modalities -> ${union.length} unique items`);
  return union;
}

type Finder = (round: number) => Promise<any[]> | any[];

export async function loopUntilDry(finder: Finder, key: (x: any) => string, maxDry = 2, maxRounds = 10): Promise<any[]> {
  const seen = new Set<string>();
  const found: any[] = [];
  let dry = 0,
    rnd = 0;
  while (dry < maxDry && rnd < maxRounds) {
    rnd++;
    const batch = (await finder(rnd)) ?? [];
    const fresh = batch.filter((x) => !seen.has(key(x)));
    for (const x of fresh) seen.add(key(x));
    found.push(...fresh);
    dry = fresh.length ? 0 : dry + 1;
    wf.log(`round ${rnd}: +${fresh.length} new (${found.length} total), dry=${dry}`);
  }
  if (dry < maxDry) wf.log(`loop_until_dry: hit max_rounds=${maxRounds} before going dry (${found.length} found) — coverage may be incomplete`);
  return found;
}

export async function loopUntilCount(finder: Finder, key: (x: any) => string, target: number, maxRounds = 20): Promise<any[]> {
  const seen = new Set<string>();
  const found: any[] = [];
  let rnd = 0;
  while (found.length < target && rnd < maxRounds) {
    rnd++;
    const batch = (await finder(rnd)) ?? [];
    const fresh = batch.filter((x) => !seen.has(key(x)));
    for (const x of fresh) seen.add(key(x));
    found.push(...fresh);
    wf.log(`round ${rnd}: +${fresh.length} new (${found.length}/${target})`);
  }
  if (found.length < target) wf.log(`loop_until_count: hit max_rounds=${maxRounds} with ${found.length}/${target} found`);
  return found;
}

export async function loopUntilBudget(finder: Finder, key: (x: any) => string, reserve = 0): Promise<any[]> {
  const seen = new Set<string>();
  const found: any[] = [];
  let rnd = 0;
  for (;;) {
    rnd++;
    const batch = (await finder(rnd)) ?? [];
    const fresh = batch.filter((x) => !seen.has(key(x)));
    for (const x of fresh) seen.add(key(x));
    found.push(...fresh);
    const rem = wf.budget.remaining();
    wf.log(`round ${rnd}: +${fresh.length} new (${found.length} total), ${rem} tokens left`);
    if (wf.budget.total == null) {
      wf.log("loop_until_budget: no CODEX_WF_BUDGET set — stopping after one round");
      break;
    }
    if (rem <= reserve) break;
  }
  return found;
}

export async function completenessCritic(originalRequest: string, workSummary: string): Promise<{ gaps: string[]; complete: boolean } | null> {
  return wf.agent(
    "Re-read this original request and the work done. List each explicit requirement and whether the work " +
      "satisfies it. Anything unsatisfied is NOT DONE.\n\n" +
      `REQUEST:\n${originalRequest}\n\nWORK:\n${workSummary}`,
    { schema: COMPLETENESS, role: "completeness critic" }
  );
}

/** Canonical ultracode review: one reviewer per dimension, each finding adversarially verified
 *  (pipeline = no barrier, each verifies as soon as its review lands). */
export async function reviewThenVerify(dimensions: string[], findSchema: ZodTypeAny, target = "the code in this directory"): Promise<any[]> {
  const review = (dim: string) => wf.agent(`Review ${target} for ${dim}. Return your findings.`, { schema: findSchema, role: `${dim} reviewer` });
  const verify = (rev: any, dim: string) => {
    const items: any[] = (rev && rev.findings) || [];
    return wf.parallel(
      items.map((f) => async () => ({
        ...f,
        dim,
        verdict: await adversarialVerify(JSON.stringify(f), { lenses: ["correctness", "security", "reproduce"] }),
      }))
    );
  };
  const out = await wf.pipeline(
    dimensions,
    (dim: string) => review(dim),
    (rev: any, dim: string) => verify(rev, dim)
  );
  const flat: any[] = [];
  for (const sub of out) if (Array.isArray(sub)) for (const f of sub) if (f && f.verdict?.survives) flat.push(f);
  return flat;
}
