export const meta = {
  name: 'perf-scan',
  description: 'Static performance analysis — scan for O(n²), N+1, missing memo, sync blocks, large imports, bad regex',
  phases: [
    { title: 'Pattern Scan', detail: 'Scan for 6 performance anti-patterns in parallel' },
    { title: 'Impact Estimation', detail: 'Estimate severity and aggregate findings' },
    { title: 'Rank', detail: 'Rank all findings by estimated impact' },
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
          pattern: { type: 'string' },
          file: { type: 'string' },
          line: { type: 'number' },
          snippet: { type: 'string' },
          impact: { type: 'string', enum: ['critical', 'high', 'medium', 'low'] },
          description: { type: 'string' },
        },
        required: ['pattern', 'file', 'line', 'snippet', 'impact', 'description'],
      },
    },
  },
  required: ['findings'],
};

// Phase 1: Fan out 6 agents, one per anti-pattern
phase('Pattern Scan');

const patterns = [
  {
    key: 'n2-loops',
    prompt: `Scan the codebase for O(n²) or worse loop patterns: nested for/forEach/while over arrays, .filter inside .map, .find inside .map/.filter, repeated .includes/.indexOf calls inside loops. For each finding: file, line, snippet, impact (critical/high/medium/low), and description of why it's problematic and what N could be. Skip node_modules, dist, build, test fixtures.`,
  },
  {
    key: 'n1-queries',
    prompt: `Scan for N+1 query patterns: database queries inside loops (for/while/forEach/map), API calls inside loops, file I/O inside loops, ORM calls (.findOne, .findBy, .query) inside iteration. Flag Promise.all opportunities. For each: file, line, snippet, impact, description. Skip node_modules, dist, build.`,
  },
  {
    key: 'missing-memo',
    prompt: `Scan for missing memoization/caching: expensive computations in render/hot paths without useMemo/useCallback, repeated JSON.parse, un-cached API responses, no cache headers, computed properties recalculated on every access without caching decorator. For each: file, line, snippet, impact, description. Skip node_modules, dist, build.`,
  },
  {
    key: 'sync-blocks',
    prompt: `Scan for synchronous blocking calls: fs.readFileSync/fs.writeFileSync in request handlers, sync child_process.execSync/spawnSync, sync crypto operations in hot paths, blocking sleep/delay loops, synchronous network calls, .read() / .write() on files without async variant. For each: file, line, snippet, impact, description. Skip node_modules, dist, build.`,
  },
  {
    key: 'large-imports',
    prompt: `Scan for large bundle imports: default imports from large libraries (lodash, moment, aws-sdk, etc. without tree-shaking), importing entire modules instead of sub-paths, duplicate imports across chunks, heavy polyfills, unused imports. For each: file, line, snippet, impact, description. Skip node_modules, dist, build.`,
  },
  {
    key: 'bad-regex',
    prompt: `Scan for unoptimized regex: catastrophic backtracking patterns (.+ inside group with star/plus, nested quantifiers), regex inside loops that could be hoisted, missing regex caching/compilation, regex.test on untrusted input without anchoring, repeated regex creation in hot paths. For each: file, line, snippet, impact, description. Skip node_modules, dist, build.`,
  },
];

const allResults = await parallel(
  patterns.map(p => () =>
    agent(p.prompt, { label: p.key, schema: FINDING_SCHEMA })
  )
);

// Phase 2: Aggregate and estimate impact
phase('Impact Estimation');

const allFindings = allResults.filter(Boolean).flatMap(r => r.findings);

// Deduplicate by file+line
const seen = new Set();
const deduped = [];
for (const f of allFindings) {
  const key = `${f.file}:${f.line}`;
  if (seen.has(key)) continue;
  seen.add(key);
  deduped.push(f);
}

const byPattern = {};
for (const f of deduped) {
  const p = f.pattern || 'unknown';
  (byPattern[p] ??= []).push(f);
}

log(`${deduped.length} unique findings across ${Object.keys(byPattern).length} anti-patterns (${allFindings.length} raw)`);

// Phase 3: Rank by severity
phase('Rank');

const order = { critical: 0, high: 1, medium: 2, low: 3 };
deduped.sort((a, b) => (order[a.impact] ?? 4) - (order[b.impact] ?? 4));

// Render report
let report = `# Static Performance Scan\n\n`;
report += `**${deduped.length} issues** found across **${Object.keys(byPattern).length}** anti-pattern categories\n\n`;

report += `## Overview by Pattern\n\n`;
report += `| Pattern | Count | Critical | High | Medium | Low |\n`;
report += `|---------|-------|----------|------|--------|-----|\n`;

for (const [pattern, findings] of Object.entries(byPattern)) {
  const counts = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const f of findings) counts[f.impact] = (counts[f.impact] || 0) + 1;
  report += `| ${pattern} | ${findings.length} | ${counts.critical} | ${counts.high} | ${counts.medium} | ${counts.low} |\n`;
}

report += `\n## Findings by Severity\n\n`;

for (const sev of ['critical', 'high', 'medium', 'low']) {
  const items = deduped.filter(f => f.impact === sev);
  if (!items.length) continue;
  const emoji = { critical: '🔴', high: '🟠', medium: '🟡', low: '⚪' }[sev];
  report += `### ${emoji} ${sev.toUpperCase()} (${items.length})\n\n`;
  for (const f of items.slice(0, 15)) {
    report += `- **${f.file}:${f.line}** — *${f.pattern}*\n`;
    report += `  ${f.description}\n`;
    report += `  \`${f.snippet.slice(0, 100)}${f.snippet.length > 100 ? '...' : ''}\`\n\n`;
  }
  if (items.length > 15) {
    report += `  ... and ${items.length - 15} more ${sev} findings.\n\n`;
  }
}

log(report);
return { findings: deduped, byPattern, report };
