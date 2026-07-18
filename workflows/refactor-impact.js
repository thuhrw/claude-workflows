export const meta = {
  name: 'refactor-impact',
  description: 'Map every reference to a refactor target, completeness check, and effort estimate',
  phases: [
    { title: 'Impact Discovery', detail: 'Find call sites, type refs, re-exports, docs, tests, config refs' },
    { title: 'Completeness Check', detail: 'Critic checks for missed reference types' },
    { title: 'Effort Estimate', detail: 'Build change-impact map with effort estimates' },
  ],
};

const target = args;
if (!target) throw new Error('args must be a refactor target (e.g. function name, module path, interface)');

const REF_SCHEMA = {
  type: 'object',
  properties: {
    refs: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          type: { type: 'string' },
          file: { type: 'string' },
          line: { type: 'number' },
          snippet: { type: 'string' },
          effort: { type: 'string', enum: ['trivial', 'easy', 'medium', 'hard'] },
        },
        required: ['type', 'file', 'snippet'],
      },
    },
  },
  required: ['refs'],
};

// Phase 1: Fan out 6 agents for reference discovery
phase('Impact Discovery');

const dimensions = [
  {
    key: 'callsites',
    prompt: `Find every direct CALL SITE of "${target}" — function calls, method invocations, new expressions, JSX usage, hook calls. Include the file, line, code snippet, and estimate effort to update (trivial=rename only, easy=rename+argument tweak, medium=signature change needed, hard=logic change required).`,
  },
  {
    key: 'types',
    prompt: `Find every TYPE REFERENCE to "${target}" — type annotations, interfaces, generics, typeof, instanceof, implements, extends. Include file, line, snippet, and update effort.`,
  },
  {
    key: 'reexports',
    prompt: `Find every RE-EXPORT of "${target}" — barrel exports, index files, export { ... } from, module.exports forwarding. Include file, line, snippet, and update effort.`,
  },
  {
    key: 'docs',
    prompt: `Find every DOCUMENTATION mention of "${target}" — README, .md files, JSDoc comments, wiki references, example code in docs. Include file, line, snippet, and update effort.`,
  },
  {
    key: 'tests',
    prompt: `Find every TEST REFERENCE to "${target}" — imports, direct calls, mock setups (jest.mock, vi.mock), spy/stub config, test fixtures using it, snapshot references. Include file, line, snippet, and update effort.`,
  },
  {
    key: 'config',
    prompt: `Find every CONFIG/SCRIPT reference to "${target}" — package.json scripts calling it, config files referencing it by name, CLI entry points, Makefile/cmd/sh targets, CI pipeline steps. Include file, line, snippet, and update effort.`,
  },
];

const allResults = await parallel(
  dimensions.map(d => () =>
    agent(d.prompt, { label: d.key, schema: REF_SCHEMA })
  )
);

// Phase 2: Completeness critic — pipeline over the merged results
phase('Completeness Check');

const discovered = allResults.filter(Boolean).flatMap(r => r.refs);

const criticPrompt = `Here are ${discovered.length} references found for refactoring "${target}":
${discovered.map(r => `- [${r.type}] ${r.file}:${r.line || '?'} — ${r.snippet}`).join('\n')}

Critique this: what reference TYPE was MISSED? Consider: generated code, CI/CD pipelines, Dockerfiles, database migrations, GraphQL schemas, OpenAPI specs, .gitignore patterns, git hooks, lint-staged config, storybook stories, e2e tests, snapshot files, i18n/l10n keys, feature flags, analytics events. Return only genuinely missing categories — if coverage is complete, return an empty list.`;

const criticSchema = {
  type: 'object',
  properties: {
    missedTypes: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          type: { type: 'string' },
          why: { type: 'string' },
        },
        required: ['type', 'why'],
      },
    },
  },
  required: ['missedTypes'],
};

const critic = await agent(criticPrompt, { label: 'completeness-critic', schema: criticSchema });
const missed = critic?.missedTypes || [];

if (missed.length) {
  log(`Critic found ${missed.length} missed categories: ${missed.map(m => m.type).join(', ')}`);
} else {
  log('Completeness check passed — no missing reference types.');
}

// Phase 3: Effort estimate
phase('Effort Estimate');

const byFile = {};
for (const r of discovered) {
  (byFile[r.file] ??= []).push(r);
}

const effortWeights = { trivial: 1, easy: 2, medium: 5, hard: 13 };
let totalEffort = 0;
for (const r of discovered) {
  totalEffort += effortWeights[r.effort] || 3;
}

const effortLabel = totalEffort <= 10 ? '🟢 Small' : totalEffort <= 30 ? '🟡 Moderate' : totalEffort <= 60 ? '🟠 Large' : '🔴 Major';

// Build report
let report = `# Refactor Impact: \`${target}\`\n\n`;
report += `**${discovered.length} references** across **${Object.keys(byFile).length} files** — estimated effort: **${effortLabel}** (score: ${totalEffort})\n\n`;

if (missed.length) {
  report += `## ⚠️ Potentially Missed\n\n`;
  for (const m of missed) {
    report += `- **${m.type}**: ${m.why}\n`;
  }
  report += '\n';
}

report += `## Impact Map\n\n`;
report += `| File | Refs | Types |\n`;
report += `|------|------|-------|\n`;

for (const [file, refs] of Object.entries(byFile).sort()) {
  const types = [...new Set(refs.map(r => r.type))].join(', ');
  report += `| ${file} | ${refs.length} | ${types} |\n`;
}

report += `\n## By Reference Type\n\n`;
const byType = {};
for (const r of discovered) {
  (byType[r.type] ??= []).push(r);
}
for (const [type, refs] of Object.entries(byType)) {
  report += `- **${type}**: ${refs.length} ref(s)\n`;
}

log(report);
return { target, refs: discovered, files: Object.keys(byFile).length, totalEffort, missed, report };
