export const meta = {
  name: 'staged-review',
  description: 'Review staged git changes across 5 lenses with adversarial verification',
  phases: [
    { title: 'Multi-Lens Review', detail: 'Parallel review across bugs, security, perf, style, and test coverage' },
    { title: 'Adversarial Verify', detail: 'Second-pass skeptic verifies each finding' },
    { title: 'Prioritize', detail: 'Merge and rank findings by severity' },
  ],
};

const FINDING_SCHEMA = {
  type: 'object',
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low'] },
          file: { type: 'string' },
          line: { type: 'number' },
          snippet: { type: 'string' },
          explanation: { type: 'string' },
        },
        required: ['title', 'severity', 'file', 'explanation'],
      },
    },
  },
  required: ['findings'],
};

const VERDICT_SCHEMA = {
  type: 'object',
  properties: {
    isReal: { type: 'boolean' },
    adjustedSeverity: { type: 'string', enum: ['critical', 'high', 'medium', 'low'] },
    reasoning: { type: 'string' },
  },
  required: ['isReal', 'reasoning'],
};

// Get staged diff once
phase('Multi-Lens Review');

const LENSES = [
  {
    key: 'bugs',
    prompt: `Review this staged git diff for CORRECTNESS BUGS — logic errors, null/undefined access, race conditions, off-by-one, wrong types, incorrect error handling, broken edge cases. For each finding provide title, severity, file, line, the code snippet, and a clear explanation.`,
  },
  {
    key: 'security',
    prompt: `Review this staged git diff for SECURITY VULNERABILITIES — injection risks, XSS, broken authz, exposed secrets, unsafe deserialization, path traversal, missing input validation, insecure defaults. For each finding provide title, severity, file, line, snippet, and explanation.`,
  },
  {
    key: 'perf',
    prompt: `Review this staged git diff for PERFORMANCE issues — N+1 queries, unnecessary re-renders, missing memoization, sync I/O in hot paths, large allocations, unbatched operations, missing indexes. For each finding provide title, severity, file, line, snippet, and explanation.`,
  },
  {
    key: 'style',
    prompt: `Review this staged git diff for STYLE/IDIOM violations — inconsistent naming, unclear variable names, overly complex functions, missing early returns, deep nesting, magic numbers, duplicated logic. For each finding provide title, severity, file, line, snippet, and explanation.`,
  },
  {
    key: 'tests',
    prompt: `Review this staged git diff for MISSING TEST COVERAGE — new code paths without tests, untested error branches, missing edge case coverage, untested async failure modes, missing integration tests for new wiring. For each finding provide title, severity, file, line, snippet, and explanation.`,
  },
];

// Fan out reviews, then pipeline each finding through a skeptic for verification
const reviewed = await pipeline(
  LENSES,
  lens => agent(lens.prompt, { label: lens.key, phase: 'Multi-Lens Review', schema: FINDING_SCHEMA }),
  (result, _lens, i) => {
    if (!result?.findings?.length) return { lens: LENSES[i].key, findings: [] };
    return parallel(
      result.findings.map(f => () =>
        agent(
          `Skeptically verify this finding. Try to REFUTE it. Consider: is this a false positive? Would it actually happen? Is the severity correct? Finding: "${f.title}" — ${f.explanation} — Code: ${f.snippet || 'see diff'} — File: ${f.file}:${f.line || '?'}. Return isReal=false if you can refute it, with reasoning. If real, optionally adjust severity.`,
          { label: `verify:${f.title.slice(0, 40)}`, phase: 'Adversarial Verify', schema: VERDICT_SCHEMA }
        ).then(v => ({ ...f, verdict: v }))
      )
    ).then(verified => ({ lens: LENSES[i].key, findings: verified.filter(Boolean) }));
  }
);

// Phase 3: Merge & prioritize
phase('Prioritize');

const allFindings = reviewed
  .filter(Boolean)
  .flatMap(r => r.findings)
  .filter(f => f.verdict?.isReal);

const order = { critical: 0, high: 1, medium: 2, low: 3 };
allFindings.sort((a, b) => {
  const sa = order[a.verdict?.adjustedSeverity || a.severity] ?? 4;
  const sb = order[b.verdict?.adjustedSeverity || b.severity] ?? 4;
  return sa - sb;
});

// Group by severity
const bySeverity = {};
for (const f of allFindings) {
  const sev = f.verdict?.adjustedSeverity || f.severity;
  (bySeverity[sev] ??= []).push(f);
}

// Render report
let report = `# Staged Diff Review\n\n`;
report += `**${allFindings.length} confirmed findings** (${reviewed.reduce((s, r) => s + r.findings.length, 0)} raw, ${reviewed.reduce((s, r) => s + r.findings.filter(f => f.verdict && !f.verdict.isReal).length, 0)} refuted)\n\n`;

for (const sev of ['critical', 'high', 'medium', 'low']) {
  const items = bySeverity[sev];
  if (!items?.length) continue;
  const emoji = { critical: '🔴', high: '🟠', medium: '🟡', low: '⚪' }[sev];
  report += `## ${emoji} ${sev.toUpperCase()} (${items.length})\n\n`;
  for (const f of items) {
    report += `### ${f.title}\n`;
    report += `- **File**: ${f.file}:${f.line || '?'}\n`;
    report += `- **Lens**: ${f.verdict ? 'verified' : 'unverified'}\n`;
    report += `- **Why**: ${f.explanation}\n`;
    if (f.snippet) report += `- **Code**: \`${f.snippet.slice(0, 120)}${f.snippet.length > 120 ? '...' : ''}\`\n`;
    if (f.verdict?.reasoning) report += `- **Skeptic note**: ${f.verdict.reasoning}\n`;
    report += '\n';
  }
}

log(report);
return { findings: allFindings, bySeverity, report };
