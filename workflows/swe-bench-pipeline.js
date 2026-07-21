export const meta = {
  name: 'swe-bench-pipeline',
  description: 'Full SWE-bench pipeline: parse issue → multi-strategy locate → context read → patch generate → adversarial verify → repair loop → verified patch',
  whenToUse: 'Given a GitHub issue and a repo, produce a verified patch. Pass args.issue (title + body), args.repo_path, and optionally args.test_cmd and args.maxRetries.',
  phases: [
    { title: 'Issue Parse', detail: 'Extract structured info: expected vs actual, errors, stack traces, keywords' },
    { title: 'Multi-Strategy Locate', detail: '3 parallel locators: keyword grep, stack trace walk, git log → merge & rank' },
    { title: 'Context Read', detail: 'Read top candidate files, produce diagnosis per file' },
    { title: 'Patch Generate', detail: 'Generate a unified diff from the diagnoses' },
    { title: 'Adversarial Verify', detail: 'Correctness + regression verifiers try to prove the patch wrong' },
    { title: 'Repair Loop', detail: 'Repair and re-verify until all pass or max retries exhausted' },
  ],
};

const issue = args?.issue;
const repoPath = args?.repo_path || '.';
const MAX_RETRIES = Math.max(0, Math.min(3, Number(args?.maxRetries ?? 2)));
if (!issue || typeof issue !== 'string') throw new Error('Provide args.issue');

// ── Shared schemas (lean) ────────────────────────────────────────────────────
const PARSE_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    expectedBehavior: { type: 'string' },
    actualBehavior: { type: 'string' },
    errorMessages: { type: 'array', items: { type: 'string' } },
    stackFrames: { type: 'array', items: { type: 'object', properties: { file: { type: 'string' }, line: { type: 'number' }, func: { type: 'string' } }, required: ['file'] } },
    mentionedFiles: { type: 'array', items: { type: 'string' } },
    mentionedSymbols: { type: 'array', items: { type: 'string' } },
    keywords: { type: 'array', items: { type: 'string' } },
    affectedComponent: { type: 'string' },
  },
  required: ['summary', 'keywords'],
};

const LOC_SCHEMA = {
  type: 'object',
  properties: {
    locations: { type: 'array', items: { type: 'object', properties: { file: { type: 'string' }, line: { type: 'number' }, rationale: { type: 'string' }, confidence: { type: 'number' } }, required: ['file', 'rationale', 'confidence'] } },
  },
  required: ['locations'],
};

const DIAG_SCHEMA = {
  type: 'object',
  properties: {
    file: { type: 'string' },
    location: { type: 'string' },
    rootCause: { type: 'string' },
    fixApproach: { type: 'string' },
    confidence: { type: 'number' },
  },
  required: ['rootCause', 'fixApproach'],
};

const PATCH_SCHEMA = {
  type: 'object',
  properties: { diagnosis: { type: 'string' }, diff: { type: 'string' }, reasoning: { type: 'string' } },
  required: ['diagnosis', 'diff'],
};

const VERDICT_SCHEMA = {
  type: 'object',
  properties: { lens: { type: 'string' }, verdict: { type: 'string', enum: ['pass', 'fail'] }, severity: { type: 'string', enum: ['fatal', 'major', 'minor'] }, evidence: { type: 'string' }, fixRequired: { type: 'string' } },
  required: ['lens', 'verdict', 'evidence'],
};

// ── Phase 1: Parse ───────────────────────────────────────────────────────────
phase('Issue Parse');
const parsed = await agent(
  `Parse this GitHub issue into structured data for bug fixing.\n\nISSUE:\n${issue}\n\n` +
  `Extract: summary, expectedBehavior, actualBehavior, errorMessages (verbatim), stackFrames (file/line/func from any traceback), mentionedFiles, mentionedSymbols, keywords (grep-able terms), affectedComponent.`,
  { label: 'parse', schema: PARSE_SCHEMA }
);
if (!parsed) throw new Error('Failed to parse issue');
log(`Parsed: "${parsed.summary}" — ${parsed.keywords.length} keywords, ${parsed.stackFrames?.length || 0} stack frames`);

const ctx = [
  `ISSUE: ${parsed.summary}`,
  `EXPECTED: ${parsed.expectedBehavior}`,
  `ACTUAL: ${parsed.actualBehavior}`,
  `ERRORS: ${(parsed.errorMessages || []).join(' | ')}`,
  `KEYWORDS: ${(parsed.keywords || []).join(', ')}`,
  `STACK:\n${(parsed.stackFrames || []).map(f => `  ${f.file}:${f.line || '?'} in ${f.func || '?'}`).join('\n') || '(none)'}`,
  `FILES: ${(parsed.mentionedFiles || []).join(', ') || '(none)'}`,
  `SYMBOLS: ${(parsed.mentionedSymbols || []).join(', ') || '(none)'}`,
].join('\n');

// ── Phase 2: 3-way parallel locate ───────────────────────────────────────────
phase('Multi-Strategy Locate');

const locResults = (await parallel([
  () => agent(
    `You have Bash access to "${repoPath}". Grep for bug locations using keywords.\n\n${ctx}\n\n` +
    `For each keyword, run: grep -rn '<keyword>' "${repoPath}" | head -15. Cross-reference with mentioned files. Return each hit as a location with file, line, rationale, and confidence (0-100). Prioritize hits in the affected component or error-handling code.`,
    { label: 'grep', schema: LOC_SCHEMA }
  ),
  () => agent(
    `You have Bash/Read access to "${repoPath}". Walk the stack trace to find the root cause.\n\n${ctx}\n\n` +
    `Read each stack frame's file at the reported line. Walk top-down: the root cause is the DEEPEST frame where the logic is incorrect (not just a victim of bad input). Mark the root-cause frame with confidence >= 80.`,
    { label: 'stack', schema: LOC_SCHEMA }
  ),
  () => agent(
    `You have Bash access to "${repoPath}". Use git history to find related changes.\n\n${ctx}\n\n` +
    `Run: git log --oneline -20; git log -S "<keyword>" -5 for key symbols; git log --follow -5 -- <mentioned-file>. Return locations tied to suspicious commits (include hash in rationale).`,
    { label: 'git', schema: LOC_SCHEMA }
  ),
])).filter(Boolean);

// Merge: deduplicate by file+line, boost multi-strategy hits
const merged = new Map();
for (const r of locResults) {
  for (const l of (r.locations || [])) {
    const k = `${(l.file || '').replace(/^\.\//, '')}:${l.line ? Math.round(l.line / 5) * 5 : 0}`;
    const prev = merged.get(k);
    if (prev) {
      prev.count++;
      prev.confidence = Math.min(100, prev.confidence + (l.confidence || 0) * 0.2);
      prev.rationale += ` | ${l.rationale || ''}`;
    } else {
      merged.set(k, { file: l.file, line: l.line, count: 1, confidence: l.confidence || 50, rationale: l.rationale || '' });
    }
  }
}
const ranked = Array.from(merged.values()).sort((a, b) => b.count - a.count || b.confidence - a.confidence).slice(0, 4);
log(`${Array.from(merged.values()).length} unique locations, top ${ranked.length}: ${ranked.map(l => `${l.file}:${l.line} (${l.count}×)`).join(', ')}`);
if (!ranked.length) throw new Error('No candidate locations found');

// ── Phase 3: Deep-read top files ─────────────────────────────────────────────
phase('Context Read');

const byFile = new Map();
for (const l of ranked) { const arr = byFile.get(l.file) || []; arr.push(l); byFile.set(l.file, arr); }

const diagnoses = (await parallel(
  Array.from(byFile.entries()).map(([file, locs]) => () =>
    agent(
      `Read "${file}" in "${repoPath}" and diagnose the bug.\n\n${ctx}\n\nSUSPICIOUS SPOTS:\n` +
      locs.map(l => `  L${l.line || '?'}: ${l.rationale?.slice(0, 150)}`).join('\n') + '\n\n' +
      `Read the file. Return: file, location, rootCause (WHY the code behaves wrongly), fixApproach (concrete — what lines to change and how), confidence (0-100). Be honest if a spot is a red herring.`,
      { label: `read:${file.split('/').pop()}`, schema: DIAG_SCHEMA }
    )
  )
)).filter(Boolean).filter(d => (d.confidence || 0) >= 15).sort((a, b) => (b.confidence || 0) - (a.confidence || 0));

log(`${diagnoses.length} diagnoses with confidence >= 15%`);

// ── Phase 4: Generate patch ──────────────────────────────────────────────────
phase('Patch Generate');

const patchResult = await agent(
  `Write a unified diff to fix the bug.\n\n${ctx}\n\nDIAGNOSES:\n` +
  JSON.stringify(diagnoses.slice(0, 6).map(d => ({ file: d.file, location: d.location, rootCause: d.rootCause, fixApproach: d.fixApproach, confidence: d.confidence }))) +
  `\n\nWrite a MINIMAL unified diff from repo root "${repoPath}". Fix the root cause, not the symptom. No refactoring or reformatting. Return diagnosis (one-line summary), diff, and reasoning.`,
  { label: 'patch', schema: PATCH_SCHEMA }
);
if (!patchResult?.diff) throw new Error('Patch generation produced no diff');
log(`Patch: ${patchResult.diagnosis}`);

// ── Phase 5+6: Verify + Repair Loop ──────────────────────────────────────────
phase('Adversarial Verify');

let current = patchResult;
let repaired = 0;
const repairLog = [];

const verify = (patch) => parallel([
  () => agent(
    `CORRECTNESS SKEPTIC: try to prove this patch does NOT fix the bug.\n\n${ctx}\n\nDIAGNOSIS: ${patch.diagnosis}\nDIFF:\n${patch.diff}\n\n` +
    `Check: Does it fix the ROOT CAUSE or just the symptom? Trace the patched code with the reproduction scenario. Are there code paths that bypass the fix? Is the new logic correct? PASS only if it definitively fixes the root cause.`,
    { label: 'v:correctness', schema: VERDICT_SCHEMA }
  ),
  () => agent(
    `REGRESSION HUNTER: find what existing behavior this patch might break.\n\n${ctx}\n\nDIFF:\n${patch.diff}\n\n` +
    `Check: Are callers affected? Does the public API change? Does behavior change for previously-working inputs? Are implicit contracts violated? PASS only if the patch is safe.`,
    { label: 'v:regression', schema: VERDICT_SCHEMA }
  ),
]);

let verdicts = (await verify(current)).filter(Boolean);

while (repaired < MAX_RETRIES) {
  const fails = verdicts.filter(v => v.verdict === 'fail' && v.severity !== 'minor');
  if (!fails.length) break;

  repaired++;
  log(`Round ${repaired}: ${fails.length} failure(s) — repairing...`);

  const fix = await agent(
    `Repair this patch to fix verification failures.\n\n${ctx}\n\nCURRENT DIFF:\n${current.diff}\n\nFAILURES:\n` +
    JSON.stringify(fails.map(f => ({ lens: f.lens, severity: f.severity, evidence: f.evidence, fixRequired: f.fixRequired }))) +
    `\n\nReturn the REPAIRED diff (complete, not just the delta). Address every failure. Keep it minimal.`,
    { label: `repair:${repaired}`, phase: 'Repair Loop', schema: PATCH_SCHEMA }
  );
  if (!fix?.diff) break;

  repairLog.push({ round: repaired, before: fails.map(f => f.lens), summary: fix.diagnosis });
  current = { diagnosis: fix.diagnosis || current.diagnosis, diff: fix.diff, reasoning: fix.reasoning || current.reasoning };
  verdicts = (await verify(current)).filter(Boolean);
}

// ── Report ───────────────────────────────────────────────────────────────────
const allOk = !verdicts.some(v => v.verdict === 'fail' && v.severity !== 'minor');
const fence = '```';

let report = `# SWE-bench Fix Report\n\n**Issue:** ${parsed.summary}\n**Diagnosis:** ${current.diagnosis}\n\n`;
report += `## Verification (${allOk ? '✅ ALL PASS' : '⚠ failures remain'})\n\n`;
for (const v of verdicts) {
  report += `- ${v.verdict === 'pass' ? '✅' : '❌'} **${v.lens}** [${v.severity}]: ${v.evidence?.slice(0, 250)}\n`;
}
report += `\n## Patch (${repaired} repair round(s))\n\n${fence}diff\n${current.diff}\n${fence}\n\n`;
report += `## Locations searched\n\n`;
for (const l of ranked) {
  report += `- **${l.file}:${l.line || '?'}** (${l.count} strategies, ${l.confidence}%): ${l.rationale?.slice(0, 150)}\n`;
}
if (repairLog.length) {
  report += `\n## Repair log\n\n`;
  for (const r of repairLog) report += `- Round ${r.round}: ${r.summary} (failures: ${r.before.join(', ')})\n`;
}

log(report);

return {
  summary: parsed.summary,
  patch: { diagnosis: current.diagnosis, diff: current.diff, reasoning: current.reasoning },
  verified: allOk,
  verdicts: verdicts.map(v => ({ lens: v.lens, verdict: v.verdict, severity: v.severity, evidence: v.evidence?.slice(0, 250) })),
  locations: ranked.map(l => ({ file: l.file, line: l.line, strategies: l.count, confidence: l.confidence })),
  diagnoses: diagnoses.slice(0, 6).map(d => ({ file: d.file, rootCause: d.rootCause, fixApproach: d.fixApproach, confidence: d.confidence })),
  repairRounds: repaired,
  report,
};
