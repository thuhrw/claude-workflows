export const meta = {
  name: 'swe-bench-test-driven',
  description: 'Test-driven SWE-bench fix: run tests → diagnose failures → merge root causes → fix → re-test loop until all pass',
  whenToUse: 'Given a GitHub issue, repo path, and test command, produce a patch that makes all tests pass. Pass args.issue, args.repo_path, args.test_cmd, and optionally args.maxRetries.',
  phases: [
    { title: 'Test Run', detail: 'Run the test suite and capture failure output' },
    { title: 'Failure Parse', detail: 'Parse each failure: assertion, expected vs actual, traceback' },
    { title: 'Per-Failure Diagnose', detail: 'One agent per failing test reads the test + exercised code and diagnoses the root cause' },
    { title: 'Root-Cause Merge', detail: 'Group failures by shared root cause, pick the core fix targets' },
    { title: 'Fix', detail: 'Generate a patch targeting the root cause(s)' },
    { title: 'Test & Repair Loop', detail: 'Re-run tests; if failures remain, repair and loop until all pass or max retries' },
  ],
};

const issue = args?.issue || '';
const repoPath = args?.repo_path || '.';
const testCmd = args?.test_cmd;
const MAX_RETRIES = Math.max(0, Math.min(4, Number(args?.maxRetries ?? 2)));

if (!testCmd) throw new Error('Provide a test command via args.test_cmd (e.g., "pytest tests/ -x -v" or "npm test")');
if (!issue) throw new Error('Provide issue text via args.issue');

// ── Schemas ──────────────────────────────────────────────────────────────────
const FAILURE_SCHEMA = {
  type: 'object',
  properties: {
    failures: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          testName: { type: 'string' },
          testFile: { type: 'string', description: 'file path of the test' },
          assertionError: { type: 'string', description: 'the assertion failure message' },
          expectedVsActual: { type: 'string', description: 'what was expected vs what actually happened' },
          traceback: {
            type: 'array',
            items: { type: 'object', properties: { file: { type: 'string' }, line: { type: 'number' }, function: { type: 'string' } }, required: ['file'] },
          },
        },
        required: ['testName'],
      },
    },
    failureCount: { type: 'number' },
  },
  required: ['failures'],
};

const DIAGNOSIS_SCHEMA = {
  type: 'object',
  properties: {
    testName: { type: 'string' },
    rootCause: { type: 'string', description: 'what the code does wrong and why (the Z in "test expects X, code does Y because of Z")' },
    culpritFile: { type: 'string', description: 'file where the fix is needed' },
    culpritLine: { type: 'number' },
    fixSuggestion: { type: 'string', description: 'concrete fix: what to change and how' },
    confidence: { type: 'number', description: '0-100' },
  },
  required: ['testName', 'rootCause', 'fixSuggestion', 'confidence'],
};

const PATCH_SCHEMA = {
  type: 'object',
  properties: {
    diagnosis: { type: 'string', description: 'root cause summary' },
    diff: { type: 'string', description: 'unified diff' },
    reasoning: { type: 'string' },
  },
  required: ['diagnosis', 'diff'],
};

// ── Phase 1: Run tests & capture failures ────────────────────────────────────
phase('Test Run');

const testOutput = await agent(
  `Run the test suite and capture ALL output.\n\n` +
  `COMMAND: cd "${repoPath}" && ${testCmd}\n\n` +
  `Execute the command via Bash. Capture stdout + stderr in full. Return the COMPLETE raw output — do not truncate. If the command succeeds (exit 0), report that all tests pass. If it fails (non-zero exit), return every line of the failure output verbatim.`,
  { label: 'test-runner' }
);

const allPassed = testOutput && !/FAIL|ERROR|failure|assert|Traceback|Error:|error:|failed/i.test(testOutput);
if (allPassed) {
  log('All tests pass — nothing to fix.');
  return { allPassed: true, patch: null, report: '# All tests pass — no fix needed.' };
}

// ── Phase 2: Parse failures ──────────────────────────────────────────────────
phase('Failure Parse');

const parsed = await agent(
  `Parse the test failure output below. For each DISTINCT failure, extract structured info.\n\n` +
  `TEST OUTPUT:\n${testOutput.slice(0, 15000)}\n` +
  `ISSUE CONTEXT: ${issue.slice(0, 2000)}\n\n` +
  `For each failure, extract:\n` +
  `- testName: the full test identifier\n` +
  `- testFile: the file path of the test\n` +
  `- assertionError: the exact assertion failure message\n` +
  `- expectedVsActual: what was expected vs what actually happened\n` +
  `- traceback: every frame with file, line, function — the bottom frames (closest to the assert) are the test code, the upper frames pointing to source (not test) code are the bug location\n\n` +
  `Group duplicate failures (same assertion error from parametrized tests). Max 12 failures.`,
  { label: 'failure-parser', phase: 'Failure Parse', schema: FAILURE_SCHEMA }
);

if (!parsed?.failures?.length) {
  log('Could not parse failures from test output — treating as single failure for diagnosis.');
  parsed.failures = [{ testName: 'unknown', assertionError: testOutput.slice(0, 1000), traceback: [] }];
}

const failures = parsed.failures.slice(0, 8);
log(`${failures.length} distinct failure(s)`);

// ── Phase 3: Diagnose each failure ───────────────────────────────────────────
phase('Per-Failure Diagnose');

const diagnoses = (await parallel(
  failures.map(f => () => {
    const traceStr = (f.traceback || []).slice(0, 5).map(t => `  ${t.file}:${t.line || '?'} in ${t.function || '?'}`).join('\n');
    return agent(
      `Diagnose ONE failing test to find the root cause in the SOURCE code (not the test).\n\n` +
      `ISSUE: ${issue.slice(0, 1500)}\n` +
      `TEST: ${f.testName}\n` +
      `TEST FILE: ${f.testFile || 'unknown'}\n` +
      `ASSERTION ERROR: ${f.assertionError?.slice(0, 500) || 'N/A'}\n` +
      `EXPECTED vs ACTUAL: ${f.expectedVsActual?.slice(0, 500) || 'N/A'}\n` +
      `TRACEBACK:\n${traceStr || 'N/A'}\n` +
      `REPO: ${repoPath}\n\n` +
      `Steps:\n` +
      `1. Read the test file to understand what the test expects\n` +
      `2. Read the source code the test exercises (follow the traceback to non-test files, or grep for the function being tested)\n` +
      `3. Identify WHY the code produces wrong output — be specific: "line X checks for A but should check for B" not "the logic is wrong"\n` +
      `4. Propose a concrete fix — what line(s) to change, and how\n\n` +
      `Return rootCause, culpritFile, culpritLine, fixSuggestion, and confidence (0-100). If the failure looks like a test issue (test expectations are wrong, not the code), say so with lower confidence.`,
      { label: `diagnose:${f.testName.split('.').pop()?.slice(0, 30) || f.testName.slice(0, 30)}`, phase: 'Per-Failure Diagnose', schema: DIAGNOSIS_SCHEMA }
    );
  })
)).filter(Boolean);

log(`${diagnoses.length} diagnoses completed`);

// ── Phase 4: Merge root causes ──────────────────────────────────────────────
phase('Root-Cause Merge');

// Group by culprit file + similar rootCause
const groups = [];
for (const d of diagnoses) {
  const key = (d.culpritFile || 'unknown').replace(/^\.\//, '');
  let group = groups.find(g => g.key === key);
  if (!group) { group = { key, diagnoses: [] }; groups.push(group); }
  group.diagnoses.push(d);
}

// Sort groups by total confidence
groups.sort((a, b) => {
  const sumA = a.diagnoses.reduce((s, d) => s + (d.confidence || 0), 0);
  const sumB = b.diagnoses.reduce((s, d) => s + (d.confidence || 0), 0);
  return sumB - sumA;
});

const primaryGroup = groups[0];
log(`Root cause in "${primaryGroup.key}" — ${primaryGroup.diagnoses.length} failure(s) point here`);

// ── Phase 5: Generate fix ────────────────────────────────────────────────────
phase('Fix');

const fixPrompt = `Write a patch that fixes the root cause identified by test failure analysis.\n\n` +
  `ISSUE: ${issue.slice(0, 2000)}\n` +
  `PRIMARY CULPRIT: ${primaryGroup.key}\n\n` +
  `DIAGNOSES:\n` +
  primaryGroup.diagnoses.map(d =>
    `- [${d.testName}] ${d.rootCause}\n  Fix: ${d.fixSuggestion}\n  Confidence: ${d.confidence}%`
  ).join('\n') +
  (groups.length > 1 ? `\n\nSECONDARY TARGETS:\n` + groups.slice(1).flatMap(g => g.diagnoses).map(d =>
    `- [${d.culpritFile}] ${d.rootCause}\n  Fix: ${d.fixSuggestion}`
  ).join('\n') : '') +
  `\n\nREPO: ${repoPath}\n\n` +
  `Write a unified diff. Fix the root cause, not the symptom. Keep the diff minimal — no refactoring or reformatting. Use absolute logic: "change the condition to X" not "add a check."`;

const patchResult = await agent(fixPrompt, { label: 'fix-generator', phase: 'Fix', schema: PATCH_SCHEMA });

if (!patchResult?.diff) throw new Error('Fix generation produced no diff');
log(`Patch generated: ${patchResult.diagnosis}`);

// ── Phase 6: Test & Repair Loop ──────────────────────────────────────────────
phase('Test & Repair Loop');

let currentDiff = patchResult.diff;
let currentDiagnosis = patchResult.diagnosis;
const evolution = [{ iteration: 0, passed: false, diagnosis: currentDiagnosis }];

for (let i = 0; i <= MAX_RETRIES; i++) {
  const retestOutput = await agent(
    `Apply this patch and run the tests. Return the COMPLETE test output.\n\n` +
    `PATCH (apply with: git apply or patch -p1 from repo root "${repoPath}"):\n${currentDiff}\n\n` +
    `COMMAND: cd "${repoPath}" && ${testCmd}\n\n` +
    `Steps:\n` +
    `1. Write the patch to a temp file\n` +
    `2. Apply it: cd "${repoPath}" && git apply <tempfile>  (or use patch -p1)\n` +
    `3. Run: ${testCmd}\n` +
    `4. Return the FULL output of the test command (stdout+stderr). Do NOT truncate.`,
    { label: `retest:${i}` }
  );

  const retestPassed = retestOutput && !/FAIL|ERROR|failure|assert|Traceback|Error:|error:|failed/i.test(retestOutput);

  evolution.push({ iteration: i + 1, passed: !!retestPassed, outputSnippet: retestOutput?.slice(0, 500) });

  if (retestPassed) {
    log(`All tests pass after ${i + 1} retest(s)!`);
    break;
  }

  if (i < MAX_RETRIES) {
    log(`Retest ${i + 1}: still failing — repairing...`);
    const repair = await agent(
      `Repair a patch that still has test failures. Fix ONLY what the new failures indicate.\n\n` +
      `CURRENT PATCH:\n${currentDiff}\n` +
      `TEST FAILURE OUTPUT:\n${retestOutput?.slice(0, 8000)}\n` +
      `ORIGINAL DIAGNOSIS: ${currentDiagnosis}\n\n` +
      `Analyze the NEW failures. Is the current fix incomplete, incorrect, or did it introduce a regression?\n` +
      `Return the REPAIRED complete diff (all changes including the original fix, corrected). Keep it minimal.`,
      { label: `repair:${i + 1}`, phase: 'Test & Repair Loop', schema: PATCH_SCHEMA }
    );
    if (!repair?.diff) break;
    currentDiff = repair.diff;
    currentDiagnosis = repair.diagnosis || currentDiagnosis;
  }
}

// ── Report ───────────────────────────────────────────────────────────────────
const finalPassed = evolution[evolution.length - 1]?.passed || false;
const fence = '```';

let report = `# Test-Driven Fix Report\n\n`;
report += `**Status:** ${finalPassed ? '✅ ALL TESTS PASS' : '⚠ SOME TESTS STILL FAILING'}\n\n`;
report += `**Diagnosis:** ${currentDiagnosis}\n\n`;
report += `## Failures Diagnosed\n\n`;
for (const d of diagnoses) {
  report += `- **${d.testName}** — ${d.rootCause?.slice(0, 200)}\n`;
  report += `  - Fix: ${d.fixSuggestion?.slice(0, 200)} (confidence: ${d.confidence}%)\n`;
}
report += `\n## Patch\n\n${fence}diff\n${currentDiff}\n${fence}\n\n`;
report += `## Evolution\n\n`;
for (const e of evolution) {
  report += `- Iter ${e.iteration}: ${e.passed ? '✅ PASS' : '❌ FAIL'} — ${e.diagnosis?.slice(0, 120) || e.outputSnippet?.slice(0, 120) || ''}\n`;
}

log(report);

return {
  allPassed: finalPassed,
  failuresFound: failures.length,
  diagnoses: diagnoses.map(d => ({
    testName: d.testName,
    rootCause: d.rootCause,
    culpritFile: d.culpritFile,
    culpritLine: d.culpritLine,
    fixSuggestion: d.fixSuggestion,
    confidence: d.confidence,
  })),
  rootCauseGroups: groups.map(g => ({
    file: g.key,
    failureCount: g.diagnoses.length,
    totalConfidence: g.diagnoses.reduce((s, d) => s + (d.confidence || 0), 0),
  })),
  patch: { diagnosis: currentDiagnosis, diff: currentDiff },
  evolution,
  report,
};
