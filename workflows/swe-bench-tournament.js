export const meta = {
  name: 'swe-bench-tournament',
  description: 'Generate N candidate patches from different philosophies + M adversarial tests, run a tournament, pick the winner, repair if needed',
  whenToUse: 'Given a GitHub issue, repo, and test command, produce the best patch via tournament selection. Pass args.issue, args.repo_path, args.test_cmd, optionally args.n and args.m.',
  phases: [
    { title: 'Candidate Generation', detail: 'N agents generate patches from different fix philosophies' },
    { title: 'Adversarial Test Gen', detail: 'M agents generate tests designed to expose patch flaws' },
    { title: 'Tournament Run', detail: 'Every candidate runs against existing tests + adversarial tests' },
    { title: 'Score & Select', detail: 'Score on pass rate, diff size, style — pick winner' },
    { title: 'Final Repair', detail: 'If no candidate passes all tests, repair the best one' },
  ],
};

const issue = args?.issue || '';
const repoPath = args?.repo_path || '.';
const testCmd = args?.test_cmd;
const N = Math.max(2, Math.min(6, Number(args?.n ?? 4)));
const M = Math.max(1, Math.min(4, Number(args?.m ?? 2)));

if (!issue) throw new Error('Provide args.issue');
if (!testCmd) throw new Error('Provide args.test_cmd');

// ── Schemas ──────────────────────────────────────────────────────────────────
const PATCH_SCHEMA = {
  type: 'object',
  properties: { philosophy: { type: 'string' }, diagnosis: { type: 'string' }, diff: { type: 'string' }, reasoning: { type: 'string' } },
  required: ['philosophy', 'diagnosis', 'diff'],
};

const TEST_SCHEMA = {
  type: 'object',
  properties: {
    tests: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, description: { type: 'string' }, code: { type: 'string', description: 'executable test code snippet' } }, required: ['name', 'code'] } },
  },
  required: ['tests'],
};

const RUN_SCHEMA = {
  type: 'object',
  properties: { passed: { type: 'number' }, failed: { type: 'number' }, total: { type: 'number' }, failures: { type: 'array', items: { type: 'string' } } },
  required: ['passed', 'failed', 'total'],
};

// ── Fix philosophies ─────────────────────────────────────────────────────────
const PHILOSOPHIES = [
  { key: 'minimal', focus: 'smallest possible diff — change only what is strictly necessary to fix the bug' },
  { key: 'defensive', focus: 'add guards, null checks, and input validation everywhere the bug could recur' },
  { key: 'rewrite', focus: 'clean up the whole affected function/method with correct logic' },
  { key: 'pattern', focus: 'search git log for similar past fixes in this repo and copy their approach' },
  { key: 'test-first', focus: 'study the failing test(s), write the minimal code to make them pass' },
].slice(0, N);

// ── Phase 1: Generate candidates ─────────────────────────────────────────────
phase('Candidate Generation');

const candidates = (await parallel(
  PHILOSOPHIES.map(p => () =>
    agent(
      `Write a patch to fix this bug using the "${p.key}" philosophy: ${p.focus}\n\n` +
      `ISSUE:\n${issue.slice(0, 4000)}\n\nREPO: ${repoPath}\n\n` +
      `Read the relevant source files first (use grep with issue keywords to find them, then Read).\n` +
      `Return a unified diff from repo root. Include philosophy="${p.key}", a one-line diagnosis, the diff, and reasoning.`,
      { label: `gen:${p.key}`, phase: 'Candidate Generation', schema: PATCH_SCHEMA }
    )
  )
)).filter(Boolean);

log(`${candidates.length}/${N} candidates generated`);
if (!candidates.length) throw new Error('No candidates generated');

// ── Phase 2: Generate adversarial tests ──────────────────────────────────────
phase('Adversarial Test Gen');

const advTestResults = (await parallel(
  Array.from({ length: M }, (_, i) => () =>
    agent(
      `Generate adversarial test cases designed to catch bugs in patches for this issue.\n\n` +
      `ISSUE:\n${issue.slice(0, 3000)}\n\nREPO: ${repoPath}\n\n` +
      `Read the relevant source and existing tests to understand the codebase's test style. Then write ${i === 0 ? 'edge-case tests (null/empty/boundary inputs)' : 'behavioral tests (verify expected behavior from the issue description)'}.\n` +
      `Each test must be a self-contained, executable code snippet in the repo's test framework that WILL throw/fail if the behavior is wrong. Target the functions/signatures mentioned in the issue.`,
      { label: `adv-test:${i + 1}`, phase: 'Adversarial Test Gen', schema: TEST_SCHEMA }
    )
  )
)).filter(Boolean);

const advTests = advTestResults.flatMap(r => r.tests || []);
log(`${advTests.length} adversarial tests generated`);

// ── Phase 3: Tournament — run every candidate against tests ──────────────────
phase('Tournament Run');

const testBlock = (diff) =>
  `Apply the patch and run tests:\n\nPATCH:\n${diff.slice(0, 6000)}\n\n` +
  `Steps:\n` +
  `1. Write patch to a temp file, apply: cd "${repoPath}" && git apply --check <patchfile> && git apply <patchfile>\n` +
  `2. Run existing tests: ${testCmd} 2>&1 | tail -80\n` +
  `3. ${advTests.length ? `For each adversarial test below, write it to a temp test file and run it in the repo's test framework. Each test should PASS if the fix is correct, FAIL if it exposes a bug.\n\n` +
  `ADVERSARIAL TESTS:\n${advTests.map((t, j) => `[t${j + 1}] ${t.name}\n${t.code?.slice(0, 600)}`).join('\n\n')}` : ''}` +
  `\n\nReturn: passed (count), failed (count), total, failures (list of failed test names + one-line error each).`;

const results = (
  await pipeline(
    candidates,
    (c) => agent(testBlock(c.diff), { label: `run:${c.philosophy}`, phase: 'Tournament Run', schema: RUN_SCHEMA }).then(r => ({ candidate: c, run: r }))
  )
).filter(Boolean);

log(`${results.length} candidates tested`);

// ── Phase 4: Score & select winner ───────────────────────────────────────────
phase('Score & Select');

const scored = results.map(r => {
  const run = r.run || { passed: 0, failed: 0, total: 0 };
  const total = run.total || (run.passed + run.failed) || 1;
  const passRate = run.passed / Math.max(1, total);
  const diffSize = (r.candidate.diff || '').split('\n').filter(l => l.startsWith('+') || l.startsWith('-')).length;
  // Score: 60% pass rate, 25% diff size (smaller = better), 15% patch completeness (has reasoning)
  const sizeScore = Math.max(0, 1 - diffSize / 200); // smaller diff = higher score
  const qualityScore = (r.candidate.reasoning?.length || 0) > 50 ? 1 : 0.5;
  const score = passRate * 0.6 + sizeScore * 0.25 + qualityScore * 0.15;
  return { candidate: r.candidate, run, passRate, diffSize, score };
});

scored.sort((a, b) => b.score - a.score);
const winner = scored[0];

// Scoreboard log
log('🏆 Tournament results:');
for (const s of scored) {
  log(`  ${s === winner ? '👑' : '  '} ${s.candidate.philosophy}: ${s.run.passed}/${s.run.total || '?'} passed, ${s.diffSize} diff lines, score=${s.score.toFixed(2)}`);
}

// ── Phase 5: Final repair if no candidate passes all ─────────────────────────
let finalPatch = winner.candidate;
let repaired = false;

if (winner.run.failed > 0) {
  phase('Final Repair');
  log(`Best candidate (${winner.candidate.philosophy}) has ${winner.run.failed} failures — repairing...`);

  const repairResult = await agent(
    `Repair the best tournament patch to fix remaining test failures.\n\n` +
    `ISSUE:\n${issue.slice(0, 2000)}\n\n` +
    `CURRENT PATCH (best of ${N} candidates, score=${winner.score.toFixed(2)}):\n${winner.candidate.diff}\n\n` +
    `FAILURES (${winner.run.failed}):\n${(winner.run.failures || []).slice(0, 20).join('\n')}\n\n` +
    `Fix ONLY the remaining failures. Keep the patch minimal. Return the complete repaired diff and diagnosis.`,
    { label: 'final-repair', phase: 'Final Repair', schema: PATCH_SCHEMA }
  );

  if (repairResult?.diff) {
    finalPatch = { ...repairResult, philosophy: `${winner.candidate.philosophy}+repair` };
    repaired = true;
    log('Repair patch generated');
  }
}

// ── Report ───────────────────────────────────────────────────────────────────
const fence = '```';
let report = `# Tournament Fix Report\n\n`;
report += `**Winner:** ${finalPatch.philosophy} (score: ${winner.score.toFixed(2)})${repaired ? ' → repaired' : ''}\n`;
report += `**Diagnosis:** ${finalPatch.diagnosis}\n\n`;

report += `## Scoreboard\n\n| Rank | Philosophy | Passed | Diff | Score |\n|------|-----------|--------|------|-------|\n`;
for (let i = 0; i < scored.length; i++) {
  const s = scored[i];
  report += `| ${i + 1} | ${s.candidate.philosophy} | ${s.run.passed}/${s.run.total || '?'} | ${s.diffSize} lines | ${s.score.toFixed(2)} |\n`;
}

report += `\n## Winner Patch\n\n${fence}diff\n${finalPatch.diff}\n${fence}\n\n`;
report += `**Reasoning:** ${finalPatch.reasoning || 'N/A'}\n\n`;

if (repaired) {
  report += `## Repair Note\nOriginal winner (${winner.candidate.philosophy}) had ${winner.run.failed} failures. Final patch includes repairs.\n\n`;
}

report += `## Adversarial Tests (${advTests.length})\n\n`;
for (const t of advTests.slice(0, 10)) {
  report += `- **${t.name}**: ${t.description || 'no description'}\n`;
}

log(report);

return {
  winner: { philosophy: finalPatch.philosophy, diagnosis: finalPatch.diagnosis, diff: finalPatch.diff, reasoning: finalPatch.reasoning },
  scoreboard: scored.map(s => ({ rank: scored.indexOf(s) + 1, philosophy: s.candidate.philosophy, passed: s.run.passed, failed: s.run.failed, total: s.run.total, diffSize: s.diffSize, score: s.score.toFixed(2) })),
  repaired,
  adversarialTestCount: advTests.length,
  report,
};
