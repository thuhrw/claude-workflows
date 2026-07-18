export const meta = {
  name: 'math-proof-solver',
  description: 'Solve a hard competition math problem via diverse solvers, adversarial proof-checking, and reconciliation into one confidence-rated proof',
  whenToUse: 'A hard olympiad/Putnam-style problem that needs a rigorous, independently-verified proof and a confidence-rated final answer. Pass the problem as args.problem (optionally args.n for solver count).',
  phases: [
    { title: 'Solution Generation', detail: 'N independent solvers each produce a full solution + proof from a distinct strategy' },
    { title: 'Adversarial Proof-Check', detail: 'A ruthless referee hunts each proof for logical gaps, unjustified steps, arithmetic slips, and boundary errors' },
    { title: 'Reconciliation', detail: 'Synthesize the surviving proofs into one rigorous proof with a final answer and confidence level' },
  ],
};

const problem = args?.problem ?? args;
if (!problem || typeof problem !== 'string') throw new Error('Provide a competition math problem via args.problem');

const N = Number(args?.n) || 6;

// Distinct lenses per index so solvers explore genuinely different routes to the proof
// (independent approaches are what let the reconciler cross-check the answer).
const STRATEGIES = [
  'direct construction / explicit computation',
  'algebraic manipulation and substitution',
  'mathematical induction or strong recursion',
  'a combinatorial / bijective / double-counting argument',
  'the extremal principle, bounding, and classical inequalities (AM-GM, Cauchy-Schwarz, smoothing)',
  'contradiction via an invariant, monovariant, parity, or modular argument',
  'generating functions or an analytic / continuity argument',
  'carefully-justified exhaustive casework with symmetry reduction',
];

const solvers = Array.from({ length: N }, (_, i) => ({ index: i, strategy: STRATEGIES[i % STRATEGIES.length] }));

const SOLUTION_SCHEMA = {
  type: 'object',
  properties: {
    strategy: { type: 'string', description: 'the high-level approach actually taken' },
    finalAnswer: { type: 'string', description: 'the explicit final answer as a value/expression; for a "prove that" problem, precisely restate what was established' },
    proof: { type: 'string', description: 'the complete, self-contained, rigorous step-by-step proof' },
    keyLemmas: { type: 'array', items: { type: 'string' }, description: 'the load-bearing lemmas/claims the proof depends on' },
    leastSureStep: { type: 'string', description: 'the single step the solver is least confident is fully justified' },
  },
  required: ['finalAnswer', 'proof'],
};

// Referee returns exactly { valid, flaws } (plus a one-line reason); each flaw is typed and severity-graded.
const CHECK_SCHEMA = {
  type: 'object',
  properties: {
    valid: { type: 'boolean', description: 'true ONLY if the proof is complete and rigorous with no fatal or major flaws' },
    flaws: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: ['logical-gap', 'unjustified-step', 'arithmetic-slip', 'boundary-case', 'missing-case', 'circular-reasoning', 'invalid-generalization', 'other'] },
          location: { type: 'string', description: 'which step / part of the proof' },
          description: { type: 'string', description: 'the concrete problem and why it breaks the proof' },
          severity: { type: 'string', enum: ['fatal', 'major', 'minor'] },
        },
        required: ['type', 'description', 'severity'],
      },
    },
    verdictReason: { type: 'string', description: 'one-line justification of the valid/invalid verdict' },
  },
  required: ['valid', 'flaws'],
};

const FINAL_SCHEMA = {
  type: 'object',
  properties: {
    finalAnswer: { type: 'string', description: 'the explicit final answer' },
    proof: { type: 'string', description: 'one reconciled, clean, gap-free proof' },
    confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
    confidenceRationale: { type: 'string', description: 'why this confidence: answer agreement across independent approaches, proof rigor, residual caveats' },
    answerAgreement: { type: 'string', description: 'did the surviving solutions agree on the final answer?' },
    remainingCaveats: { type: 'array', items: { type: 'string' } },
  },
  required: ['finalAnswer', 'proof', 'confidence'],
};

// ── Phases 1 + 2: generate each solution, then immediately hand it to the adversarial checker.
// pipeline() means solution B is still being written while solution A is already being refuted — no barrier.
phase('Solution Generation');

const solverPrompt = (s) =>
  `You are an elite competition mathematician (IMO/Putnam medalist). Solve the problem COMPLETELY and RIGOROUSLY.\n\n` +
  `PROBLEM:\n${problem}\n\n` +
  `Attack it primarily through ${s.strategy}. If that lens stalls, switch to whatever works — but deliver a complete proof.\n\n` +
  `Rules:\n` +
  `- Justify every step. Never write "clearly", "obviously", or "it is easy to see" in place of an argument.\n` +
  `- State each lemma you rely on and prove it, or cite a standard named theorem precisely.\n` +
  `- Cover all cases and boundary/edge conditions (n=0,1, empty/degenerate cases, equality cases, division by zero, off-by-one).\n` +
  `- Do the algebra/arithmetic carefully and show intermediate steps.\n` +
  `- End with the explicit final answer; for a "prove that" problem, restate precisely what you established.\n` +
  `- In leastSureStep, honestly name the one step you are least sure is fully justified.`;

const checkerPrompt = (sol, s) => {
  const lemmas = sol.keyLemmas?.length ? sol.keyLemmas.map((l, i) => `  ${i + 1}. ${l}`).join('\n') : '  (none listed)';
  return (
    `You are a ruthless olympiad proof referee. Your job is to REFUTE the proof below, not to be charitable. Assume it is wrong until it forces you to agree.\n\n` +
    `PROBLEM:\n${problem}\n\n` +
    `CANDIDATE SOLUTION (approached via ${s.strategy}):\n` +
    `Final answer: ${sol.finalAnswer}\n\n` +
    `Load-bearing lemmas/claims:\n${lemmas}\n\n` +
    `Solver's self-flagged weakest step: ${sol.leastSureStep || '(none provided)'}\n\n` +
    `Full proof:\n${sol.proof}\n\n` +
    `Hunt specifically for:\n` +
    `- Logical gaps: conclusions that don't follow; missing links between steps.\n` +
    `- Unjustified steps: "clearly/obviously/WLOG" hiding real work; unproven claims; hand-waving.\n` +
    `- Arithmetic/algebra slips: recompute the key steps yourself and compare.\n` +
    `- Boundary/edge-case errors: n=0/1, empty or degenerate cases, equality in inequalities, division by zero, off-by-one.\n` +
    `- Missing cases in casework; circular reasoning; invalid generalization from small examples.\n\n` +
    `For each flaw give type, location (which step), a concrete description, and severity (fatal/major/minor). ` +
    `Set valid=true ONLY if there are no fatal or major flaws AND the proof fully establishes the claimed answer. ` +
    `If you are unsure whether a step is justified, treat it as a flaw and lean valid=false.`
  );
};

const checked = (
  await pipeline(
    solvers,
    (s) => agent(solverPrompt(s), { label: `solve:${s.strategy.slice(0, 22)}`, phase: 'Solution Generation', schema: SOLUTION_SCHEMA }),
    (sol, s, i) =>
      sol
        ? agent(checkerPrompt(sol, s), { label: `check:#${i + 1}`, phase: 'Adversarial Proof-Check', schema: CHECK_SCHEMA })
            .then((check) => ({ index: i, strategy: s.strategy, solution: sol, check }))
        : null,
  )
).filter(Boolean);

if (!checked.length) throw new Error('All solvers/checkers failed — no solutions to reconcile');

// Keep only proofs that survived the referee.
const severity = (c) => (c.check?.flaws ?? []).reduce((n, f) => n + (f.severity === 'fatal' ? 100 : f.severity === 'major' ? 10 : 1), 0);
const survivors = checked.filter((c) => c.check?.valid === true);

let finalists = survivors;
const usedFallback = survivors.length === 0;
if (usedFallback) {
  // Nothing passed clean — reconcile from the least-flawed attempts; the synthesizer caps confidence at "low".
  finalists = checked.slice().sort((a, b) => severity(a) - severity(b)).slice(0, Math.min(3, checked.length));
  log(`⚠ 0/${checked.length} proofs passed the referee clean — reconciling the ${finalists.length} least-flawed attempt(s) at low confidence.`);
} else {
  log(`✓ ${survivors.length}/${checked.length} proof(s) survived adversarial checking.`);
}

// ── Phase 3: reconcile survivors into one authoritative proof.
phase('Reconciliation');

const indent = (t) => String(t ?? '').split('\n').map((l) => '    ' + l).join('\n');
const describe = (f, i) => {
  const flaws = f.check?.flaws ?? [];
  const flawText = flaws.length
    ? flaws.map((x) => `    - [${x.severity}] ${x.type} @ ${x.location || '?'}: ${x.description}`).join('\n')
    : '    - (none noted)';
  return [
    `SOLUTION ${i + 1} — strategy: ${f.strategy}; referee: ${f.check?.valid ? 'PASSED' : 'did not pass clean'}`,
    `  Final answer: ${f.solution.finalAnswer}`,
    `  Proof:`,
    indent(f.solution.proof),
    `  Residual flaws noted by referee:`,
    flawText,
  ].join('\n');
};

const synthesisPrompt =
  `You are the head judge writing the single authoritative solution.\n\n` +
  `PROBLEM:\n${problem}\n\n` +
  `You are given ${finalists.length} solution(s) that ${usedFallback ? 'were the least-flawed (NONE passed the referee clean)' : 'survived adversarial checking'}, each with any residual flaws the referee noted:\n\n` +
  finalists.map(describe).join('\n\n') +
  `\n\nDo the following:\n` +
  `- Cross-check the final answers. Agreement across independent approaches raises confidence; disagreement must be resolved by rigor — pick the answer whose proof is airtight and explain why the others fail.\n` +
  `- Produce ONE clean, self-contained, gap-free proof: the clearest correct path, importing the best ideas from each attempt and repairing any residual flaws listed above.\n` +
  `- State the final answer explicitly.\n` +
  `- Give a confidence level (high/medium/low) with a rationale grounded in answer agreement, proof rigor, and any remaining caveats.` +
  (usedFallback ? ` Because no proof passed the referee clean, cap confidence at "low" and be explicit about the unresolved gaps.` : ``);

const final = await agent(synthesisPrompt, { label: 'reconcile', schema: FINAL_SCHEMA });
if (!final) throw new Error('Reconciliation agent produced no final proof');

// Render a short report.
let report = `# Answer: ${final.finalAnswer}\n\n`;
report += `**Confidence:** ${final.confidence}`;
if (final.answerAgreement) report += ` — ${final.answerAgreement}`;
report += `\n\n`;
report += `**Pipeline:** ${solvers.length} solvers → ${checked.length} checked → ${survivors.length} survived${usedFallback ? ' (fallback: reconciled least-flawed)' : ''}\n\n`;
report += `## Reconciled proof\n\n${final.proof}\n\n`;
if (final.confidenceRationale) report += `## Why this confidence\n\n${final.confidenceRationale}\n\n`;
if (final.remainingCaveats?.length) report += `## Caveats\n\n${final.remainingCaveats.map((c) => `- ${c}`).join('\n')}\n`;

log(report);

return {
  problem,
  finalAnswer: final.finalAnswer,
  confidence: final.confidence,
  proof: final.proof,
  confidenceRationale: final.confidenceRationale,
  answerAgreement: final.answerAgreement,
  remainingCaveats: final.remainingCaveats ?? [],
  survivors: survivors.map((s) => ({ strategy: s.strategy, finalAnswer: s.solution.finalAnswer })),
  stats: { solversRun: solvers.length, produced: checked.length, survived: survivors.length, usedFallback },
  report,
};
