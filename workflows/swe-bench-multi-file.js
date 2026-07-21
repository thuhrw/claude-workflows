export const meta = {
  name: 'swe-bench-multi-file',
  description: 'Multi-file coordinated fix: triage → pipeline edit in dependency order → cross-file consistency check → reconcile gaps',
  whenToUse: 'For SWE-bench bugs spanning multiple files. Pass args.issue and args.repo_path.',
  phases: [
    { title: 'Triage & Order', detail: 'Identify which files need changes and their dependency order' },
    { title: 'Per-File Pipeline Edit', detail: 'Edit each file in order, carrying accumulated changes forward' },
    { title: 'Cross-File Consistency', detail: 'Verify no orphaned references, imports correct, types match, change-set closed' },
    { title: 'Reconcile', detail: 'Patch any gaps found by the consistency checker' },
  ],
};

const issue = args?.issue || '';
const repoPath = args?.repo_path || '.';
if (!issue) throw new Error('Provide args.issue');

// ── Schemas ──────────────────────────────────────────────────────────────────
const TRIAGE_SCHEMA = {
  type: 'object',
  properties: {
    diagnosis: { type: 'string', description: 'one-line root cause summary' },
    files: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'relative path from repo root' },
          role: { type: 'string', description: 'what needs to change in this file and why' },
          dependsOn: { type: 'array', items: { type: 'string' }, description: 'paths of files that must be edited BEFORE this one' },
        },
        required: ['path', 'role'],
      },
    },
  },
  required: ['diagnosis', 'files'],
};

const EDIT_SCHEMA = {
  type: 'object',
  properties: {
    file: { type: 'string' },
    diff: { type: 'string', description: 'unified diff for THIS file only (cumulative with prior files)' },
    summary: { type: 'string', description: 'what was changed in this file' },
  },
  required: ['file', 'diff'],
};

const CONSISTENCY_SCHEMA = {
  type: 'object',
  properties: {
    consistent: { type: 'boolean' },
    issues: { type: 'array', items: { type: 'object', properties: { type: { type: 'string', enum: ['orphan-ref', 'import', 'type-mismatch', 'missing-update', 'other'] }, detail: { type: 'string' }, file: { type: 'string' }, severity: { type: 'string', enum: ['fatal', 'major', 'minor'] } }, required: ['type', 'detail', 'severity'] } },
  },
  required: ['consistent', 'issues'],
};

const RECONCILE_SCHEMA = {
  type: 'object',
  properties: { diff: { type: 'string', description: 'additional diff to apply on top of the accumulated changes' }, summary: { type: 'string' }, issuesResolved: { type: 'array', items: { type: 'string' } } },
  required: ['diff'],
};

// ── Phase 1: Triage — identify files + dependency order ──────────────────────
phase('Triage & Order');

const triage = await agent(
  `Analyze this issue and the repo structure to plan a multi-file fix.\n\n` +
  `ISSUE:\n${issue.slice(0, 4000)}\n\nREPO: ${repoPath}\n\n` +
  `Steps:\n` +
  `1. Use Bash to explore the repo structure (ls, tree, or list top-level dirs) and grep for files relevant to the issue keywords.\n` +
  `2. Identify every file that likely needs changes.\n` +
  `3. For each file, determine its role (what changes and why).\n` +
  `4. Determine dependency order: if file A's interface change requires file B to adapt, A comes before B. Files with no dependencies can be in any order.\n\n` +
  `Return diagnosis, and files[] ordered by dependency (independent files first, dependents after). Each file has path, role, and dependsOn (paths of prerequisite files).`,
  { label: 'triage', phase: 'Triage & Order', schema: TRIAGE_SCHEMA }
);

if (!triage?.files?.length) throw new Error('Triage found no files to edit');

const fileOrder = triage.files.map(f => f.path);
log(`Triage: ${triage.diagnosis}\nFiles (${fileOrder.length}): ${fileOrder.join(' → ')}`);

// ── Phase 2: Pipeline edit in dependency order ───────────────────────────────
phase('Per-File Pipeline Edit');

// Accumulate edits as we go: { file, diff, summary }[]
let accumulated = [];

const edits = (
  await pipeline(
    triage.files,
    (f) => {
      const priorDiffs = accumulated
        .map(e => `### ${e.file}\n${e.diff}`)
        .join('\n\n');
      const priorBlock = accumulated.length
        ? `\n\nPRIOR FILES ALREADY EDITED (these changes are committed — you MUST be consistent with them):\n${priorDiffs}`
        : '';

      return agent(
        `Edit ONE file as part of a coordinated multi-file fix.\n\n` +
        `ISSUE: ${triage.diagnosis}\n` +
        `THIS FILE: ${f.path}\n` +
        `ROLE: ${f.role}${priorBlock}\n\n` +
        `Steps:\n` +
        `1. Read "${f.path}" in "${repoPath}"\n` +
        `2. Write a unified diff for THIS file only. If prior files changed an interface you depend on, adapt to it.\n` +
        `3. Keep the diff minimal — only what's needed for this file's role.\n\n` +
        `Return file, diff, and a one-line summary.`,
        { label: `edit:${f.path.split('/').pop()?.split('.').shift() || f.path.slice(0, 20)}`, phase: 'Per-File Pipeline Edit', schema: EDIT_SCHEMA }
      );
    },
    (edit) => {
      if (edit) accumulated.push(edit);
      return edit;
    }
  )
).filter(Boolean);

log(`${edits.length}/${fileOrder.length} files edited`);

// Combine all per-file diffs into one unified diff
const combinedDiff = accumulated.map(e => `# ${e.file}\n${e.diff}`).join('\n\n');

// ── Phase 3: Cross-file consistency check ────────────────────────────────────
phase('Cross-File Consistency');

const consistency = await agent(
  `Verify cross-file consistency of a multi-file patch.\n\n` +
  `ISSUE: ${triage.diagnosis}\n` +
  `FILES CHANGED (in order): ${fileOrder.join(' → ')}\n\n` +
  `COMBINED DIFF:\n${combinedDiff.slice(0, 12000)}\n\n` +
  `Check:\n` +
  `1. ORPHANED REFERENCES: if function/class X was renamed in one file, does every other file use the new name? If X was removed, are all references gone?\n` +
  `2. IMPORTS: are new imports present? Are imports for removed/renamed symbols cleaned up?\n` +
  `3. TYPE/SIGNATURE MATCH: do function signatures match across files? If a parameter was added in file A, do callers in file B pass it?\n` +
  `4. CHANGE-SET CLOSURE: is every reference that should have been updated actually updated? No leftover old names or stale patterns.\n\n` +
  `If ALL checks pass, consistent=true with empty issues. Otherwise list every gap with type, detail, file, and severity.`,
  { label: 'consistency', phase: 'Cross-File Consistency', schema: CONSISTENCY_SCHEMA }
);

// ── Phase 4: Reconcile gaps ──────────────────────────────────────────────────
let finalDiff = combinedDiff;
let reconciled = false;
let reconcileSummary = '';

const gaps = consistency?.issues?.filter(i => i.severity === 'fatal' || i.severity === 'major') || [];

if (gaps.length) {
  phase('Reconcile');
  log(`${gaps.length} consistency gap(s) — reconciling...`);

  const reconcile = await agent(
    `Fix cross-file consistency gaps in a multi-file patch.\n\n` +
    `CURRENT COMBINED DIFF:\n${combinedDiff.slice(0, 8000)}\n\n` +
    `GAPS TO FIX:\n${JSON.stringify(gaps)}\n\n` +
    `Write an ADDITIONAL diff (on top of the current one) that resolves every gap. Do NOT redo the whole patch — only the minimal fixes to close the reference/import/type gaps.`,
    { label: 'reconcile', phase: 'Reconcile', schema: RECONCILE_SCHEMA }
  );

  if (reconcile?.diff) {
    finalDiff = combinedDiff + '\n\n# --- Reconciliation patch ---\n' + reconcile.diff;
    reconciled = true;
    reconcileSummary = reconcile.summary || '';
    log(`Reconciled: ${reconcileSummary}`);
  }
}

// ── Report ───────────────────────────────────────────────────────────────────
const fence = '```';
const allConsistent = consistency?.consistent && !gaps.length;

let report = `# Multi-File Fix Report\n\n`;
report += `**Diagnosis:** ${triage.diagnosis}\n`;
report += `**Files:** ${fileOrder.length} changed in dependency order\n`;
report += `**Consistency:** ${allConsistent ? '✅ clean' : reconciled ? '⚠ reconciled' : '❌ gaps remain'}\n\n`;

report += `## Dependency Graph\n\n`;
for (const f of triage.files) {
  const deps = f.dependsOn?.length ? ` ← depends on: ${f.dependsOn.join(', ')}` : '';
  report += `- **${f.path}** — ${f.role}${deps}\n`;
}

report += `\n## Per-File Changes\n\n`;
for (const e of accumulated) {
  report += `- **${e.file}**: ${e.summary}\n`;
}

if (consistency?.issues?.length) {
  report += `\n## Consistency Issues\n\n`;
  for (const i of consistency.issues) {
    report += `- [${i.severity}] **${i.type}** in ${i.file || '?'}: ${i.detail}\n`;
  }
}

if (reconciled) {
  report += `\n## Reconciliation\n\n${reconcileSummary}\n`;
}

report += `\n## Combined Patch\n\n${fence}diff\n${finalDiff.slice(0, 10000)}${finalDiff.length > 10000 ? '\n... (truncated)' : ''}\n${fence}\n`;

log(report);

return {
  diagnosis: triage.diagnosis,
  dependencyGraph: triage.files.map(f => ({ file: f.path, role: f.role, dependsOn: f.dependsOn || [] })),
  perFileEdits: accumulated.map(e => ({ file: e.file, summary: e.summary })),
  combinedDiff: finalDiff,
  consistent: allConsistent || reconciled,
  consistencyIssues: consistency?.issues || [],
  reconciled,
  reconcileSummary,
  report,
};
