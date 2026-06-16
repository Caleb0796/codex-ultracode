#!/usr/bin/env python3
"""codex_patterns.py — the ultracode *methodology* on top of codex_workflow.

The Workflow tool is just an engine; "ultracode" is the set of quality patterns
you run on it (adversarial verification, judge panels, multi-modal sweep,
loop-until-{dry,count,budget}, completeness critic). These are the same patterns
Claude Code's ultracode uses, ported to Codex.
"""
import json

import codex_workflow as wf

# Schemas declare their required fields explicitly: codex_workflow._strict() keeps non-required
# properties OPTIONAL (nullable), so anything the pattern depends on must be listed in `required`.
_VERDICT = {
    "type": "object",
    "properties": {"real": {"type": "boolean"}, "why": {"type": "string"}},
    "required": ["real", "why"],
}

# Named failure modes for lens-diverse verification (each lens probes a DIFFERENT way to be wrong).
LENS_VOCABULARY = ("correctness", "security", "perf", "reproduce")


def _default_key(x):
    return x if isinstance(x, (str, int, float, bool)) else json.dumps(x, sort_keys=True, default=str)


def adversarial_verify(claim, lenses=None, n_skeptics=3, threshold=None):
    """Independent skeptics try to REFUTE `claim`; it survives only by majority affirmation —
    an even-split tie is a KILL (the bias is toward refuted). Two modes:
      lens-diverse:  pass `lenses` (e.g. from LENS_VOCABULARY) — one skeptic per DISTINCT failure mode.
      refutation:    leave `lenses` None — `n_skeptics` identical, independent refuters.
    Independence is the point — a finder grading its own work is theater. Returns {'survives','votes'}."""
    if lenses:
        framings = [f"the {lens} lens" for lens in lenses]
    else:
        framings = [f"an independent review (#{i + 1})" for i in range(n_skeptics)]
    threshold = threshold or (len(framings) // 2 + 1)
    votes = wf.parallel([
        (lambda framing=framing: wf.agent(
            f"Adversarially verify this claim through {framing}. Try to REFUTE it; "
            f"default to real=false if the evidence does not clearly hold.\n\nClaim: {claim}",
            schema=_VERDICT, role="skeptic"))
        for framing in framings
    ])
    real = [v for v in votes if v and v.get("real")]
    survives = len(real) >= threshold
    wf.log(f"adversarial_verify: {len(real)}/{len(framings)} affirm (need {threshold}) -> "
           f"{'survives' if survives else 'killed'}")
    return {"survives": survives, "votes": votes}


def judge_panel(task, approaches, schema=None):
    """N independent attempts from different angles; a judge scores them, then a synthesizer
    builds the final answer FROM the winner WHILE GRAFTING the best runner-up ideas. The
    synthesis/graft step is the defining feature — the panel is a combiner, not a selector."""
    attempts = wf.parallel([
        (lambda a=a: {"approach": a, "answer": wf.agent(f"{task}\n\nApproach: {a}.", schema=schema)})
        for a in approaches
    ])
    attempts = [a for a in attempts if a and a["answer"] is not None]
    if not attempts:
        return {"winner": None, "selected": None, "why": None, "attempts": []}
    wf.log(f"judge_panel: scoring {len(attempts)} attempts")
    judged = wf.agent(
        "Score these attempts 0-10 for correctness and completeness; return the index of the best.\n\n"
        + "\n\n".join(f"[{i}] ({a['approach']}): {a['answer']}" for i, a in enumerate(attempts)),
        schema={"type": "object",
                "properties": {"best_index": {"type": "integer"}, "why": {"type": "string"}},
                "required": ["best_index", "why"]}, role="judge")
    best_idx = judged["best_index"] if judged else 0
    best_idx = best_idx if 0 <= best_idx < len(attempts) else 0
    best = attempts[best_idx]
    runners = [a for i, a in enumerate(attempts) if i != best_idx]
    if not runners:
        return {"winner": best["answer"], "selected": best,
                "why": judged.get("why") if judged else None, "attempts": attempts}
    synthesized = wf.agent(
        "Produce the best possible final answer: START from the winning attempt and GRAFT the "
        "strongest ideas from the runners-up. Return only the synthesized answer.\n\n"
        f"TASK:\n{task}\n\nWINNER ({best['approach']}):\n{best['answer']}\n\n"
        + "\n\n".join(f"RUNNER-UP ({r['approach']}):\n{r['answer']}" for r in runners),
        schema=schema, role="synthesizer")
    return {"winner": synthesized if synthesized is not None else best["answer"],
            "selected": best, "why": judged.get("why") if judged else None, "attempts": attempts}


def multi_modal_sweep(modalities, target, schema=None, key=_default_key):
    """One finder per DISTINCT search modality (e.g. by name / by content / by caller / by commit
    history), then dedupe-union — so one modality's blind spot is covered by the others. Each
    finder is blind to what the others surface. Returns the unioned list of unique items."""
    batches = wf.parallel([
        (lambda m=m: wf.agent(
            f"Search {target} BY {m}. Return only what THIS search surfaces, as a findings list.",
            schema=schema, role=f"{m} searcher"))
        for m in modalities
    ])
    seen, union = set(), []
    for b in batches:
        if isinstance(b, list):
            items = b
        elif isinstance(b, dict):
            items = b.get("findings", [])
        else:
            items = []
        for x in items:
            k = key(x)
            if k not in seen:
                seen.add(k)
                union.append(x)
    wf.log(f"multi_modal_sweep: {len(modalities)} modalities -> {len(union)} unique items")
    return union


def loop_until_dry(finder, key, max_dry=2, max_rounds=10):
    """Run finder() in rounds until `max_dry` consecutive rounds surface nothing new.
    finder() returns a list of items; `key(item)` dedupes across rounds. For unknown-size
    discovery (bugs, edge cases) where a fixed count misses the tail."""
    seen, found, dry, rnd = set(), [], 0, 0
    while dry < max_dry and rnd < max_rounds:
        rnd += 1
        batch = finder(rnd) or []
        fresh = [x for x in batch if key(x) not in seen]
        for x in fresh:
            seen.add(key(x))
        found += fresh
        dry = dry + 1 if not fresh else 0
        wf.log(f"round {rnd}: +{len(fresh)} new ({len(found)} total), dry={dry}")
    if dry < max_dry:
        wf.log(f"loop_until_dry: hit max_rounds={max_rounds} before going dry "
               f"({len(found)} found) — coverage may be incomplete")
    return found


def loop_until_count(finder, key, target, max_rounds=20):
    """Run finder() until at least `target` distinct items accumulate (target-driven discovery,
    complementary to loop_until_dry's tail-driven one). Logs if it hits the round cap short."""
    seen, found, rnd = set(), [], 0
    while len(found) < target and rnd < max_rounds:
        rnd += 1
        batch = finder(rnd) or []
        fresh = [x for x in batch if key(x) not in seen]
        for x in fresh:
            seen.add(key(x))
        found += fresh
        wf.log(f"round {rnd}: +{len(fresh)} new ({len(found)}/{target})")
    if len(found) < target:
        wf.log(f"loop_until_count: hit max_rounds={max_rounds} with {len(found)}/{target} found")
    return found


def loop_until_budget(finder, key, reserve=0):
    """Run finder() in rounds until the output-token budget is (nearly) exhausted — coverage scales
    to the budget rather than a fixed count. Needs CODEX_WF_BUDGET; otherwise runs a single round."""
    seen, found, rnd = set(), [], 0
    while True:
        rnd += 1
        batch = finder(rnd) or []
        fresh = [x for x in batch if key(x) not in seen]
        for x in fresh:
            seen.add(key(x))
        found += fresh
        rem = wf.budget.remaining()
        wf.log(f"round {rnd}: +{len(fresh)} new ({len(found)} total), {rem} tokens left")
        if wf.budget.total is None:
            wf.log("loop_until_budget: no CODEX_WF_BUDGET set — stopping after one round")
            break
        if rem <= reserve:
            break
    return found


def completeness_critic(original_request, work_summary):
    """A final pass that maps each explicit requirement to whether it was satisfied —
    a retrieval fix for the 'lost in the middle' problem, not a self-grade. Returns the gaps."""
    return wf.agent(
        "Re-read this original request and the work done. List each explicit requirement and "
        "whether the work satisfies it. Anything unsatisfied is NOT DONE.\n\n"
        f"REQUEST:\n{original_request}\n\nWORK:\n{work_summary}",
        schema={"type": "object",
                "properties": {"gaps": {"type": "array", "items": {"type": "string"}},
                               "complete": {"type": "boolean"}},
                "required": ["gaps", "complete"]}, role="completeness critic")


def review_then_verify(dimensions, find_schema, target="the code in this directory"):
    """Canonical ultracode review: one reviewer per dimension, each finding then
    adversarially verified (pipeline = no barrier, each verifies as soon as its review lands)."""
    def review(dim, _o, _i):
        return wf.agent(f"Review {target} for {dim}. Return your findings.",
                        schema=find_schema, role=f"{dim} reviewer")

    def verify(rev, dim, _i):
        items = (rev or {}).get("findings", [])
        return wf.parallel([
            (lambda f=f: {**f, "dim": dim, "verdict": adversarial_verify(
                json.dumps(f), lenses=("correctness", "security", "reproduce"))})
            for f in items])

    out = wf.pipeline(dimensions, review, verify)
    return [f for sub in out if sub for f in sub if f and f["verdict"]["survives"]]
