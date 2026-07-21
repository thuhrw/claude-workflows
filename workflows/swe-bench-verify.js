export const meta = {
  name: 'swe-bench-verify',
  description: 'Adversarially verify a patch from 4 angles, then an arbiter issues a final verdict with a fix checklist',
  whenToUse: 'Compose after any fix-generating workflow. Given a patch, issue, and repo, returns a verdict (accept/reject) plus per-angle reports. Pass args.patch (diff string), args.issue, args.repo_path.',
  phases: [
    { title: 'Root-Cause Skeptic', detail: 'Does the patch fix the root cause or just the symptom? Construct a scenario where the bug still reproduces.' },
    { title: 'Regression Hunt', detail: 'Trace code paths through changed lines and find callers that might break.' },
    { title: 'Edge Probe', detail: 'Generate specific inputs/state that would cause the patched code to fail.' },
    { title: 'Completeness Critic', detail: 'What else should have changed? Docs, tests, related functions, type annotations.' },
    { title: 'Arbiter', detail: 'Synthesize all reports into a final verdict and fix checklist.' },
  ],
};

const patch = args?.patch;
const issue = args?.issue || '';
const repoPath = args?.repo_path || '.';

if (!patch || typeof patch !== 'string') throw new Error('Provide a unified diff via args.patch');
if (!issue) throw new Error('Provide issue context via args.issue');

// ── Schema ───────────────────────────────────────────────────────────────────
const VERDICT_SCHEMA = {
  type: 'object',
  properties: {
    lens: { type: 'string', enum: ['root-cause', 'regression', 'edge-case', 'completeness'] },
    verdict: { type: 'string', enum: ['pass', 'fail'] },
    severity: { type: 'string', enum: ['fatal', 'major', 'minor'] },
    evidence: { type: 'string', description: 'concrete evidence — specific lines, callers, inputs, or missing items' },
  },
  required: ['lens', 'verdict', 'evidence'],
};

const ARBITER_SCHEMA = {
  type: 'object',
  properties: {
    accepted: { type: 'boolean' },
    summary: { type: 'string' },
    fixChecklist: { type: 'array', items: { type: 'object', properties: { priority: { type: 'string', enum: ['P0-blocking', 'P1-should-fix', 'P2-nice-to-have'] }, item: { type: 'string' }, from: { type: 'string', description: 'which lens raised this' } }, required: ['priority', 'item'] } },
  },
  required: ['accepted', 'summary', 'fixChecklist'],
};

// ── Shared context block ─────────────────────────────────────────────────────
const ctx = [
  `ISSUE:\n${issue.slice(0, 3000)}`,
  `REPO: ${repoPath}`,
  `PATCH DIFF:\n${patch.slice(0, 8000)}`,
].join('\n\n');

// ── Phase 1-4: 4 parallel verifiers ──────────────────────────────────────────
const verdicts = (await parallel([
  () => {
    phase('Root-Cause Skeptic');
    return agent(
      `ROOT-CAUSE SKEPTIC: try to prove this patch does NOT actually fix the bug.\n\n${ctx}\n\n` +
      `Check:\n- Does this fix the ROOT CAUSE or just paper over the symptom?\n- Construct a concrete scenario where the bug still reproduces after the patch.\n- Are there code paths that bypass the fix entirely?\n- If the fix changes logic, is the NEW logic correct for all cases?\n\n` +
      `PASS only if the root cause is definitively fixed. FAIL with specific evidence and reproduction scenario.`,
      { label: 'skeptic', schema: VERDICT_SCHEMA }
    );
  },
  () => {
    phase('Regression Hunt');
    return agent(
      `REGRESSION HUNTER: find what existing behavior this patch might break.\n\n${ctx}\n\n` +
      `Check:\n- Every caller of every changed function — would any break?\n- Does the patch change any public API (return values, exceptions, side effects)?\n- Does behavior change for previously-working inputs?\n- Any implicit contracts violated (e.g., "never returns null")?\n\n` +
      `PASS only if the patch is safe for all existing callers. FAIL with specific callers or contracts at risk.`,
      { label: 'regression', schema: VERDICT_SCHEMA }
    );
  },
  () => {
    phase('Edge Probe');
    return agent(
      `EDGE-CASE PROBER: find inputs or states that break the patched code.\n\n${ctx}\n\n` +
      `Probe:\n- null/None/undefined, empty collections, zero, negative, very large values, special chars\n- Boundary: off-by-one at loop limits, first/last element, exactly-at-limit\n- Error paths: if a guard was added, is the guarded case handled correctly or silently swallowed?\n\n` +
      `PASS only if the patch handles all plausible edge cases. FAIL with the specific edge case and incorrect behavior.`,
      { label: 'edge', schema: VERDICT_SCHEMA }
    );
  },
  () => {
    phase('Completeness Critic');
    return agent(
      `COMPLETENESS CRITIC: what else should have been changed but wasn't?\n\n${ctx}\n\n` +
      `Check:\n- Do docs/docstrings need updating for the changed behavior?\n- Should tests be added for the fix?\n- Are there related functions with the same bug pattern that were missed?\n- Do type annotations or interfaces need updating?\n- Are imports/declarations consistent with the changes?\n\n` +
      `PASS if nothing essential is missing. FAIL with the specific missing items and their importance.`,
      { label: 'completeness', schema: VERDICT_SCHEMA }
    );
  },
])).filter(Boolean);

// ── Phase 5: Arbiter synthesizes ─────────────────────────────────────────────
phase('Arbiter');

const arbiter = await agent(
  `ARBITER: synthesize 4 adversarial verification reports into a final verdict.\n\n${ctx}\n\n` +
  `VERIFICATION REPORTS:\n` +
  verdicts.map(v => `### ${v.lens} — ${v.verdict.toUpperCase()} [${v.severity || '?'}]\n${v.evidence}`).join('\n\n') +
  `\n\nRules:\n- If any FATAL failure → reject (accepted=false)\n- If 2+ MAJOR failures → reject\n- If only minor issues → accept with P2 checklist items\n- The fixChecklist must be actionable: "in file X, add null check for Y before line Z" not "improve error handling"\n\n` +
  `Return accepted (boolean), summary (one paragraph), and fixChecklist (each item with priority P0/P1/P2 and which lens raised it).`,
  { label: 'arbiter', phase: 'Arbiter', schema: ARBITER_SCHEMA }
);

// ── Report ───────────────────────────────────────────────────────────────────
const fails = verdicts.filter(v => v.verdict === 'fail');
const fatal = fails.filter(v => v.severity === 'fatal');

let report = `# Patch Verification Report\n\n`;
report += `**Verdict:** ${arbiter?.accepted ? '✅ ACCEPT' : '❌ REJECT'} — ${fails.length}/4 lenses flagged issues${fatal.length ? ` (${fatal.length} fatal)` : ''}\n\n`;
report += `**Summary:** ${arbiter?.summary || 'N/A'}\n\n`;

report += `## Per-Lens Results\n\n`;
for (const v of verdicts) {
  report += `### ${v.verdict === 'pass' ? '✅' : '❌'} ${v.lens} [${v.severity || 'info'}]\n${v.evidence}\n\n`;
}

if (arbiter?.fixChecklist?.length) {
  report += `## Fix Checklist\n\n`;
  for (const item of arbiter.fixChecklist) {
    report += `- **[${item.priority}]** ${item.item} _(from: ${item.from})_\n`;
  }
  report += `\n`;
}

report += `## Patch Under Review\n\n\`\`\`diff\n${patch.slice(0, 3000)}${patch.length > 3000 ? '\n... (truncated)' : ''}\n\`\`\`\n`;

log(report);

return {
  accepted: arbiter?.accepted ?? false,
  summary: arbiter?.summary || '',
  verdicts: verdicts.map(v => ({ lens: v.lens, verdict: v.verdict, severity: v.severity || 'minor', evidence: v.evidence })),
  fixChecklist: arbiter?.fixChecklist || [],
  report,
};
