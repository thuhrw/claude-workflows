export const meta = {
  name: 'spec-to-function',
  description: 'Generate a correct function from a spec: fan out candidates + an adversarial test suite, test-and-repair each candidate in a loop, and return the best',
  whenToUse: 'You have a written spec for a single function and want a verified implementation. Pass the spec as args.spec (optionally args.language, args.functionName, args.n, args.maxRetries).',
  phases: [
    { title: 'Candidate + Test Generation', detail: 'N candidate implementations (different angles) + an adversarial test suite built from the spec alone' },
    { title: 'Test & Repair', detail: 'Run each candidate against the suite; a repair agent fixes failures and re-tests, looping until it passes or hits the retry cap' },
    { title: 'Select Best', detail: 'Pick the implementation that passes the most tests; emit its results and the test suite' },
  ],
};

const spec = args?.spec ?? args;
if (!spec || typeof spec !== 'string') throw new Error('Provide a function spec via args.spec');

// Fixed up front so candidates and tests agree on language + entry point (override via args).
const language = args?.language || 'javascript';
const functionName = args?.functionName || 'solution';
const N = Math.max(1, Math.min(8, Number(args?.n ?? 5)));
const MAX_RETRIES = Math.max(0, Math.min(6, Number(args?.maxRetries ?? 3)));

const BT = '`';
const fence = BT + BT + BT;

// ── Schemas ────────────────────────────────────────────────────────────────
const CANDIDATE_SCHEMA = {
  type: 'object',
  properties: {
    language: { type: 'string' },
    functionName: { type: 'string', description: 'the callable entry-point name (must equal the required entry point)' },
    approach: { type: 'string', description: 'one-line description of the angle taken' },
    code: { type: 'string', description: 'complete, self-contained, runnable code defining the function(s); nothing printed at load time' },
  },
  required: ['code', 'functionName'],
};

const TESTS_SCHEMA = {
  type: 'object',
  properties: {
    tests: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          kind: { type: 'string', enum: ['edge', 'boundary', 'type-error', 'core', 'adversarial'] },
          description: { type: 'string' },
          assertion: { type: 'string', description: 'self-contained snippet that calls the entry function and THROWS on wrong behavior, succeeds silently when correct' },
        },
        required: ['name', 'assertion'],
      },
    },
  },
  required: ['tests'],
};

const RUN_SCHEMA = {
  type: 'object',
  properties: {
    results: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          passed: { type: 'boolean' },
          error: { type: 'string', description: 'one-line failure reason, empty if passed' },
        },
        required: ['id', 'passed'],
      },
    },
    passedCount: { type: 'number' },
    failedCount: { type: 'number' },
    executionNotes: { type: 'string', description: 'runtime used and any execution problems' },
  },
  required: ['results'],
};

const REPAIR_SCHEMA = {
  type: 'object',
  properties: {
    code: { type: 'string', description: 'the complete fixed implementation' },
    changeSummary: { type: 'string', description: 'one-line description of the root-cause fix' },
  },
  required: ['code'],
};

// ── Diversity lenses ─────────────────────────────────────────────────────────
const ANGLE_POOL = [
  { key: 'reference', focus: 'a clear, correct, straightforward reference implementation' },
  { key: 'defensive', focus: 'robustness — validate inputs and handle malformed/edge inputs exactly as the spec requires' },
  { key: 'performance', focus: 'efficiency — the best reasonable time/space complexity while staying fully correct' },
  { key: 'functional', focus: 'a clean functional/declarative style that minimizes mutable state' },
  { key: 'edge-first', focus: 'enumerate the tricky edge and boundary cases first, then handle each explicitly' },
  { key: 'spec-literal', focus: 'follow the spec line by line, implementing every stated rule and error condition verbatim' },
];
const angles = Array.from({ length: N }, (_, i) => {
  const base = ANGLE_POOL[i % ANGLE_POOL.length];
  return { key: i >= ANGLE_POOL.length ? `${base.key}-${i}` : base.key, focus: base.focus };
});

// Test suite is written FROM THE SPEC ALONE (never sees an implementation), fanned out by category.
const TEST_CATEGORIES = [
  { key: 'edge', focus: 'degenerate & edge inputs: empty/null/undefined, zero, single element, all-equal, very large/small values, duplicates' },
  { key: 'boundary', focus: 'boundary conditions: off-by-one, first/last element, exactly at a limit, just over/under a limit, numeric overflow' },
  { key: 'type-error', focus: 'invalid/mismatched types & malformed input the spec must reject or handle: wrong types, NaN, negatives where positives are expected, extra/missing args' },
  { key: 'core', focus: 'core correctness on representative and non-obvious normal inputs, including at least one realistic worked scenario' },
];

// ── Prompts ──────────────────────────────────────────────────────────────────
const candidatePrompt = (angle) =>
  `You are an expert ${language} engineer. Implement a function that satisfies this spec.\n\n` +
  `SPEC:\n${spec}\n\n` +
  `Expose the entry point as a function named "${functionName}". If the spec names a different function, implement it AND make "${functionName}" call it, so tests can invoke "${functionName}".\n` +
  `Emphasis for THIS implementation: ${angle.focus}.\n\n` +
  `Return complete, self-contained, runnable ${language} code — all imports/helpers included, no placeholders, no TODOs. Define the function(s) only; do not print anything at module load.`;

const testGenPrompt = (cat) =>
  `You are a ruthless test engineer writing an ADVERSARIAL test suite from the SPEC ALONE. You do NOT get to see any implementation — your tests must not assume implementation details, only the spec's contract.\n\n` +
  `SPEC:\n${spec}\n\n` +
  `The function under test is named "${functionName}" (${language}).\n\n` +
  `Focus this batch on: ${cat.focus}.\n\n` +
  `For each test provide: name (short, unique), kind (edge|boundary|type-error|core|adversarial), description (what it checks and why a naive impl breaks), and assertion — a self-contained ${language} snippet that calls "${functionName}(...)" and THROWS an Error with a helpful message when the behavior is wrong, and succeeds silently when correct. Derive every expected result ONLY from the spec.\n\n` +
  `Prefer many small precise assertions over a few broad ones. Be adversarial: probe exactly the failure modes the spec implies.`;

const runnerPrompt = (code, fn, tests) =>
  `You are a test runner and you HAVE Bash/Write/Read tools. ACTUALLY EXECUTE the code — do NOT simulate, guess, or reason about outcomes.\n\n` +
  `Language: ${language}. Entry function: "${fn}".\n\n` +
  `CANDIDATE IMPLEMENTATION:\n${code}\n\n` +
  `TESTS (each has an id and an assertion snippet that throws on failure / succeeds silently on pass):\n` +
  `${JSON.stringify(tests.map((t) => ({ id: t.id, name: t.name, assertion: t.assertion })), null, 2)}\n\n` +
  `Steps:\n` +
  `1. Write ONE ${language} program to a temp file: include the candidate implementation, then run EACH assertion in isolation inside try/catch, printing exactly one line per test — "RESULT <id> PASS" on success or "RESULT <id> FAIL <one-line error>" on failure. If a syntax error or crash prevents the whole file from running, that counts as FAIL for every test (report the crash message).\n` +
  `2. Execute it with the correct runtime (node for javascript, python3 for python, etc.).\n` +
  `3. Parse the RESULT lines and return one structured result per provided test id — no more, no fewer. Fill executionNotes with the runtime used and any problems.`;

const repairPrompt = (code, fn, failures) =>
  `You are a debugging expert. A ${language} implementation is FAILING tests. Fix it.\n\n` +
  `SPEC:\n${spec}\n\n` +
  `CURRENT IMPLEMENTATION (entry point "${fn}"):\n${code}\n\n` +
  `FAILING TESTS (name, the assertion that failed, and the error):\n${JSON.stringify(failures, null, 2)}\n\n` +
  `Fix the ROOT CAUSE in the general logic so the code satisfies the SPEC. Do NOT hardcode outputs to pass specific tests, and do NOT break behavior that currently passes. Keep the entry point named "${fn}". Return complete, self-contained, runnable ${language} code.`;

// ── Helpers ──────────────────────────────────────────────────────────────────
const idify = (list) => {
  const seen = new Set();
  const out = [];
  for (const t of list) {
    if (!t || !t.assertion) continue;
    const key = `${t.name ?? ''}|${t.assertion.trim()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: `t${out.length + 1}`,
      name: t.name || `test-${out.length + 1}`,
      kind: t.kind || t.category || 'core',
      description: t.description || '',
      assertion: t.assertion,
    });
  }
  return out;
};

// Recompute pass/fail from per-test results mapped onto the suite — the runner's own counts are not trusted.
const normalizeRun = (r, suite) => {
  const byId = new Map((r?.results ?? []).map((x) => [x.id, x]));
  const results = suite.map((t) => {
    const x = byId.get(t.id);
    return { id: t.id, name: t.name, kind: t.kind, passed: !!(x && x.passed), error: (x && x.error) || (x ? '' : 'no result reported') };
  });
  const passedCount = results.filter((x) => x.passed).length;
  return { results, passedCount, failedCount: results.length - passedCount, notes: r?.executionNotes || '' };
};

const runTests = (code, fn, suite, label) =>
  agent(runnerPrompt(code, fn, suite), { label, phase: 'Test & Repair', schema: RUN_SCHEMA }).then((r) => normalizeRun(r, suite));

// Test a candidate, then loop repair→retest until it passes or the retry cap is hit.
const testAndRepair = async (candidate, angle, suite) => {
  const fn = candidate.functionName || functionName;
  let code = candidate.code;
  let run = await runTests(code, fn, suite, `test:${angle.key}#0`);
  const history = [{ attempt: 0, passed: run.passedCount, failed: run.failedCount }];
  let attempts = 0;
  while (run.failedCount > 0 && attempts < MAX_RETRIES) {
    attempts++;
    const failures = run.results.filter((x) => !x.passed).map((x) => ({
      name: x.name,
      assertion: suite.find((s) => s.id === x.id)?.assertion,
      error: x.error,
    }));
    const fixed = await agent(repairPrompt(code, fn, failures), { label: `repair:${angle.key}#${attempts}`, phase: 'Test & Repair', schema: REPAIR_SCHEMA });
    if (!fixed?.code) break; // repair agent skipped/empty — stop repairing, keep best code so far
    code = fixed.code;
    run = await runTests(code, fn, suite, `test:${angle.key}#${attempts}`);
    history.push({ attempt: attempts, passed: run.passedCount, failed: run.failedCount, change: fixed.changeSummary });
  }
  return {
    angle: angle.key,
    approach: candidate.approach || angle.key,
    functionName: fn,
    language: candidate.language || language,
    code,
    run,
    attempts,
    passed: run.failedCount === 0,
    history,
  };
};

// ── Phase 1 + 2: build the suite while candidates generate; then test+repair each ──
phase('Candidate + Test Generation');

// Kick off the adversarial suite now (barrier: every candidate needs it) — it overlaps candidate generation below.
const suitePromise = (async () => {
  const groups = await parallel(
    TEST_CATEGORIES.map((c) => () =>
      agent(testGenPrompt(c), { label: `tests:${c.key}`, phase: 'Candidate + Test Generation', schema: TESTS_SCHEMA }).then((r) => ({ cat: c.key, tests: r?.tests ?? [] }))
    )
  );
  return idify(groups.filter(Boolean).flatMap((g) => g.tests.map((t) => ({ ...t, category: g.cat }))));
})();

const results = (
  await pipeline(
    angles,
    (angle) => agent(candidatePrompt(angle), { label: `gen:${angle.key}`, phase: 'Candidate + Test Generation', schema: CANDIDATE_SCHEMA }),
    async (candidate, angle) => {
      if (!candidate) return null;
      const suite = await suitePromise; // resolves once; shared by all candidates
      if (!suite.length) return null; // no tests to run against — post-pipeline guard reports it
      return testAndRepair(candidate, angle, suite);
    }
  )
).filter(Boolean);

const suite = await suitePromise;
if (!suite.length) throw new Error('Adversarial test generation produced no tests — cannot evaluate candidates. Check the spec.');
if (!results.length) throw new Error('No candidate implementations survived generation/testing.');

log(`Generated ${suite.length} tests; ${results.length}/${angles.length} candidates tested.`);

// ── Phase 3: pick the implementation that passes the most tests ───────────────
phase('Select Best');

const ranked = results.slice().sort((a, b) =>
  b.run.passedCount - a.run.passedCount || // most tests passed
  a.attempts - b.attempts ||               // fewer repairs needed
  a.code.length - b.code.length            // simpler
);
const best = ranked[0];
const total = suite.length;

let report = `# Best implementation — passes ${best.run.passedCount}/${total} tests${best.passed ? ' (ALL PASS)' : ''}\n\n`;
report += `- **Language:** ${best.language}  •  **Entry:** ${BT}${best.functionName}${BT}  •  **Angle:** ${best.approach}  •  **Repairs:** ${best.attempts}\n\n`;
report += `## Standings\n\n`;
for (const r of ranked) report += `- ${r.passed ? '✓' : '·'} ${r.angle}: ${r.run.passedCount}/${total} (${r.attempts} repair${r.attempts === 1 ? '' : 's'})\n`;
report += `\n## Implementation\n\n${fence}${best.language}\n${best.code}\n${fence}\n\n`;
const remaining = best.run.results.filter((r) => !r.passed);
if (remaining.length) {
  report += `## Remaining failures (${remaining.length})\n\n`;
  for (const f of remaining) report += `- **${f.name}** (${f.kind}): ${f.error}\n`;
  report += `\n`;
}
report += `## Adversarial test suite (${total} tests)\n\n`;
for (const t of suite) report += `- [${t.kind}] **${t.name}** — ${t.description}\n`;

log(report);

return {
  spec,
  language,
  functionName: best.functionName,
  best: { code: best.code, angle: best.angle, approach: best.approach, repairs: best.attempts, allPass: best.passed, repairHistory: best.history },
  testResults: { passed: best.run.passedCount, failed: best.run.failedCount, total, results: best.run.results },
  testSuite: suite.map((t) => ({ id: t.id, name: t.name, kind: t.kind, description: t.description, assertion: t.assertion })),
  standings: ranked.map((r) => ({ angle: r.angle, passed: r.run.passedCount, total, repairs: r.attempts, allPass: r.passed })),
  report,
};
