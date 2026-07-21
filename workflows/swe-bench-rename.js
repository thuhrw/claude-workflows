export const meta = {
  name: 'swe-bench-rename',
  description: 'Safely rename a symbol or migrate an API across an entire repository with completeness verification',
  whenToUse: 'For repository-wide symbol rename or API migration. Pass args.repo_path, args.old_name, args.new_name, args.kind (function|class|module|method), optionally args.test_cmd.',
  phases: [
    { title: 'Reference Discovery', detail: '6 parallel agents find every reference by category: calls, imports, types, strings, docs, tests' },
    { title: 'Dedup & Scope', detail: 'Merge and deduplicate references by file+line, flag scope conflicts' },
    { title: 'Apply Rename', detail: 'Perform the rename in every file, respecting language scoping rules' },
    { title: 'Completeness Verify', detail: 'Final grep to confirm zero remaining old-name references, with explicit allowlist' },
  ],
};

const repoPath = args?.repo_path || '.';
const oldName = args?.old_name;
const newName = args?.new_name;
const kind = args?.kind || 'function';
const testCmd = args?.test_cmd || null;

if (!oldName || !newName) throw new Error('Provide args.old_name and args.new_name');
if (oldName === newName) throw new Error('old_name and new_name must differ');

// ── Schemas ──────────────────────────────────────────────────────────────────
const REFS_SCHEMA = {
  type: 'object',
  properties: {
    category: { type: 'string' },
    references: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          file: { type: 'string' },
          line: { type: 'number' },
          context: { type: 'string', description: 'the line content or surrounding snippet' },
          refType: { type: 'string', description: 'call | import | type-annotation | string | doc | test-fixture | mock | other' },
          scopeSafe: { type: 'boolean', description: 'true if the old_name here refers to the target symbol (not a same-named local variable)' },
        },
        required: ['file', 'line', 'context'],
      },
    },
  },
  required: ['category', 'references'],
};

const RENAME_SCHEMA = {
  type: 'object',
  properties: {
    diff: { type: 'string', description: 'unified diff of all rename changes' },
    filesChanged: { type: 'array', items: { type: 'string' } },
    skippedFiles: { type: 'array', items: { type: 'object', properties: { file: { type: 'string' }, line: { type: 'number' }, reason: { type: 'string' } } },
    summary: { type: 'string' },
  },
  required: ['diff', 'filesChanged'],
};

const VERIFY_SCHEMA = {
  type: 'object',
  properties: {
    clean: { type: 'boolean', description: 'true if zero remaining unintended references to old_name' },
    remaining: { type: 'array', items: { type: 'object', properties: { file: { type: 'string' }, line: { type: 'number' }, snippet: { type: 'string' }, intentional: { type: 'boolean' } } },
    summary: { type: 'string' },
  },
  required: ['clean', 'remaining'],
};

// ── Phase 1: 6 parallel discovery agents ─────────────────────────────────────
phase('Reference Discovery');

const CATEGORIES = [
  { key: 'calls', focus: 'direct calls, instantiations, method invocations — e.g., old_name(), new old_name(), obj.old_name()' },
  { key: 'imports', focus: 'import statements and re-exports — e.g., import old_name, from X import old_name, export { old_name }' },
  { key: 'types', focus: 'type annotations, type comments, generics — e.g., -> old_name, : old_name, List[old_name]' },
  { key: 'strings', focus: 'string-based references — getattr(obj, "old_name"), config keys, logging messages, f-strings mentioning the name' },
  { key: 'docs', focus: 'documentation — README, docs/, docstrings, comments, CHANGELOG entries referencing the symbol' },
  { key: 'tests', focus: 'test fixtures, mocks, patches — e.g., mock.patch("module.old_name"), @patch("old_name"), test_old_name functions' },
];

const discoveryResults = (await parallel(
  CATEGORIES.map(c => () =>
    agent(
      `Find every "${oldName}" reference in category: ${c.key} — ${c.focus}\n\n` +
      `REPO: ${repoPath}\nKIND: ${kind}\nOLD: ${oldName}\nNEW: ${newName}\n\n` +
      `Use grep/rg to find every occurrence of "${oldName}" matching this category. For each match, read enough context to confirm it refers to the target ${kind} (not a same-named local variable).\n` +
      `Return category="${c.key}" and references[] with file, line, context (the matching line), refType, and scopeSafe (false if this "${oldName}" is a DIFFERENT symbol — e.g., a local variable that happens to share the name).`,
      { label: `find:${c.key}`, phase: 'Reference Discovery', schema: REFS_SCHEMA }
    )
  )
)).filter(Boolean);

// ── Phase 2: Dedup & scope filter ────────────────────────────────────────────
phase('Dedup & Scope');

// Merge, deduplicate by file+line, filter out scope-unsafe matches
const refMap = new Map(); // file:line → { context, categories[], scopeSafe }
for (const r of discoveryResults) {
  for (const ref of (r.references || [])) {
    const key = `${ref.file}:${ref.line}`;
    const existing = refMap.get(key);
    if (existing) {
      existing.categories.push(r.category);
    } else {
      refMap.set(key, { file: ref.file, line: ref.line, context: ref.context, categories: [r.category], scopeSafe: ref.scopeSafe !== false });
    }
  }
}

// Separate safe vs unsafe
const safeRefs = Array.from(refMap.values()).filter(r => r.scopeSafe);
const unsafeRefs = Array.from(refMap.values()).filter(r => !r.scopeSafe);

const byCategory = {};
for (const c of CATEGORIES) {
  byCategory[c.key] = safeRefs.filter(r => r.categories.includes(c.key)).length;
}

log(`${safeRefs.length} safe references across ${new Set(safeRefs.map(r => r.file)).size} files (${unsafeRefs.length} skipped — same-named locals, etc.)`);
for (const [cat, count] of Object.entries(byCategory)) {
  if (count) log(`  ${cat}: ${count}`);
}

if (!safeRefs.length) {
  log(`No safe references to rename — nothing to do.`);
  return { renamed: false, referencesFound: 0, report: `# Rename: "${oldName}" → "${newName}"\n\nNo safe references found to rename.` };
}

// ── Phase 3: Apply rename ────────────────────────────────────────────────────
phase('Apply Rename');

const fileList = [...new Set(safeRefs.map(r => r.file))].sort();
const refList = safeRefs.map(r => `${r.file}:${r.line}  ${r.context?.slice(0, 100)}`).join('\n');

const renameResult = await agent(
  `Rename "${oldName}" → "${newName}" (${kind}) across ${fileList.length} files.\n\n` +
  `REPO: ${repoPath}\nOLD: ${oldName}\nNEW: ${newName}\nKIND: ${kind}\n\n` +
  `ALL REFERENCES TO RENAME (file:line + context):\n${refList.slice(0, 10000)}\n\n` +
  `FILES TO EDIT (${fileList.length}):\n${fileList.join('\n')}\n\n` +
  `Rules:\n` +
  `- Rename EVERY reference in the list above. Do NOT skip any file.\n` +
  `- Respect language scoping: do NOT rename local variables, parameters, or unrelated symbols that happen to have the same name (the list above should already be filtered, but double-check each line before renaming).\n` +
  `- If a reference was marked as scope-unsafe (skipped above), do NOT rename it.\n` +
  `- Write a unified diff from repo root. Be precise — each diff hunk should change exactly the reference on that line.\n\n` +
  `Return diff, filesChanged, skippedFiles (if any you intentionally skipped with reason), and a one-line summary.`,
  { label: 'rename', phase: 'Apply Rename', schema: RENAME_SCHEMA }
);

if (!renameResult?.diff) throw new Error('Rename produced no diff');
log(`Renamed in ${renameResult.filesChanged?.length || fileList.length} files`);

// ── Phase 4: Completeness verify ─────────────────────────────────────────────
phase('Completeness Verify');

const verifyResult = await agent(
  `Verify the rename "${oldName}" → "${newName}" is COMPLETE — no remaining references to the old name.\n\n` +
  `REPO: ${repoPath}\nOLD: ${oldName}\nNEW: ${newName}\nDIFF APPLIED:\n${renameResult.diff.slice(0, 5000)}\n\n` +
  `Steps:\n` +
  `1. Run: grep -rn --exclude-dir=.git --exclude-dir=node_modules "${oldName}" "${repoPath}" | head -40\n` +
  `2. For EVERY remaining match, determine: is this a reference to the OLD symbol that SHOULD have been renamed, or is it intentionally kept (CHANGELOG, historical docs, different symbol with same name, local variable)?\n` +
  `3. If there are matches that should have been renamed, the rename is INCOMPLETE — flag them.\n\n` +
  `Return clean=true ONLY if zero unintended matches remain. For each remaining match, note file, line, snippet, and whether it is intentional.`,
  { label: 'verify', phase: 'Completeness Verify', schema: VERIFY_SCHEMA }
);

// ── Report ───────────────────────────────────────────────────────────────────
const clean = verifyResult?.clean ?? false;
const remainingUnintended = (verifyResult?.remaining || []).filter(r => !r.intentional);
const fence = '```';

let report = `# Rename Report: \`${oldName}\` → \`${newName}\`\n\n`;
report += `**Kind:** ${kind} | **Files changed:** ${renameResult.filesChanged?.length || '?'} | **References:** ${safeRefs.length}\n`;
report += `**Completeness:** ${clean ? '✅ clean' : `⚠ ${remainingUnintended.length} unintended remaining`}\n\n`;

report += `## References by Category\n\n| Category | Count |\n|----------|-------|\n`;
for (const [cat, count] of Object.entries(byCategory)) {
  report += `| ${cat} | ${count} |\n`;
}

if (unsafeRefs.length) {
  report += `\n## Skipped (scope-unsafe — same name, different symbol)\n\n`;
  for (const r of unsafeRefs.slice(0, 10)) {
    report += `- ${r.file}:${r.line} — ${r.context?.slice(0, 100)}\n`;
  }
}

report += `\n## Diff\n\n${fence}diff\n${renameResult.diff.slice(0, 8000)}${renameResult.diff.length > 8000 ? '\n... (truncated)' : ''}\n${fence}\n`;

if (!clean) {
  report += `\n## Remaining References (unintended)\n\n`;
  for (const r of remainingUnintended) {
    report += `- **${r.file}:${r.line}** — ${r.snippet}\n`;
  }
}

if (testCmd) {
  report += `\n## Test Command\n\nRun after applying patch:\n\`\`\`\n${testCmd}\n\`\`\`\n`;
}

log(report);

return {
  renamed: true,
  oldName,
  newName,
  kind,
  references: { total: safeRefs.length, byCategory, unsafeSkipped: unsafeRefs.length, filesAffected: fileList.length },
  diff: renameResult.diff,
  filesChanged: renameResult.filesChanged || fileList,
  skippedInRename: renameResult.skippedFiles || [],
  completeness: { clean, remaining: verifyResult?.remaining || [], summary: verifyResult?.summary || '' },
  testCmd: testCmd || null,
  report,
};
