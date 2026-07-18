export const meta = {
  name: 'test-gaps',
  description: 'Analyze test coverage gaps and produce a prioritized test-writing queue',
  phases: [
    { title: 'Coverage Mapping', detail: 'Map test files to source files' },
    { title: 'Gap Detection', detail: 'Find untested exports, complex code without coverage, high-churn gaps' },
    { title: 'Prioritization', detail: 'Build risk-scored test-writing queue' },
  ],
};

const GAP_SCHEMA = {
  type: 'object',
  properties: {
    gaps: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          sourceFile: { type: 'string' },
          symbol: { type: 'string' },
          issue: { type: 'string' },
          complexity: { type: 'number' },
          churn: { type: 'number' },
          riskScore: { type: 'number' },
        },
        required: ['sourceFile', 'issue'],
      },
    },
  },
  required: ['gaps'],
};

// Phase 1: Map test files to source files
phase('Coverage Mapping');

const mappingSchema = {
  type: 'object',
  properties: {
    pairs: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          sourceFile: { type: 'string' },
          testFile: { type: 'string' },
          exportedSymbols: { type: 'array', items: { type: 'string' } },
          testedSymbols: { type: 'array', items: { type: 'string' } },
        },
        required: ['sourceFile', 'testFile'],
      },
    },
  },
  required: ['pairs'],
};

const mappingResult = await agent(
  `Map every test file to the source file(s) it covers. For each pair, list: sourceFile, testFile, exportedSymbols (all public functions/classes exported from source), and testedSymbols (which of those exports are actually referenced in the test file). Common conventions: src/foo.ts ↔ src/__tests__/foo.test.ts, src/foo.ts ↔ test/foo_test.js. Skip node_modules, dist, build.`,
  { label: 'test-mapping', schema: mappingSchema }
);

const pairs = mappingResult?.pairs || [];
const testedFiles = new Set(pairs.map(p => p.sourceFile));
log(`${pairs.length} test→source mappings found`);

// Phase 2: Gap detection — 3 agents in parallel
phase('Gap Detection');

const [untestedResult, complexResult, churnResult] = await parallel([
  // Untested exported functions
  () => agent(
    `Based on this test map, identify exported functions/classes/methods that have NO test coverage. Look at each source file's exportedSymbols vs testedSymbols. Also scan for source files that have NO corresponding test file at all. For each gap: sourceFile, symbol (if applicable), issue description, and start computing complexity (cyclomatic — count branches/conditions roughly) and set churn=0 for now.`,
    { label: 'untested', schema: GAP_SCHEMA }
  ),
  // High complexity without coverage
  () => agent(
    `Scan the codebase for functions with high cyclomatic complexity (deep nesting, many branches, long parameter lists, switch statements with many cases) that lack test coverage. Look at files NOT in the tested set: ${[...testedFiles].join(', ') || '(none mapped yet)'}. For each gap: sourceFile, symbol, issue describing the complexity, estimated complexity score (1-20), and churn=0. Skip node_modules, dist, build.`,
    { label: 'complex', schema: GAP_SCHEMA }
  ),
  // High-churn files with low coverage
  () => agent(
    `Run "git log --oneline --name-only -50" and identify files that change frequently (high churn). Cross-reference with the test map — flag high-churn source files that have either no test file or very few tests relative to their change frequency. For each gap: sourceFile, symbol (or "file-level"), issue describing the churn risk, churn count (number of recent commits touching it, 1-50), and complexity=0.`,
    { label: 'churn', schema: GAP_SCHEMA }
  ),
]);

// Merge all gaps
const allGaps = [untestedResult, complexResult, churnResult]
  .filter(Boolean)
  .flatMap(r => r.gaps);

// Deduplicate by sourceFile+symbol
const seen = new Set();
const deduped = [];
for (const g of allGaps) {
  const key = `${g.sourceFile}:${g.symbol || '_'}`;
  if (seen.has(key)) continue;
  seen.add(key);

  // Fill in missing fields
  g.complexity ??= 0;
  g.churn ??= 0;

  // Risk score: complexity * 3 + churn * 2 + untested bonus
  const isUntested = g.issue.toLowerCase().includes('no test') || g.issue.toLowerCase().includes('untested');
  g.riskScore = (g.complexity || 0) * 3 + (g.churn || 0) * 2 + (isUntested ? 10 : 0);
  deduped.push(g);
}

log(`${deduped.length} unique gaps after dedup (${allGaps.length} raw)`);

// Phase 3: Prioritize by risk score
phase('Prioritization');

deduped.sort((a, b) => (b.riskScore || 0) - (a.riskScore || 0));

const tiers = { critical: [], high: [], medium: [], low: [] };
for (const g of deduped) {
  const s = g.riskScore || 0;
  if (s >= 30) tiers.critical.push(g);
  else if (s >= 15) tiers.high.push(g);
  else if (s >= 5) tiers.medium.push(g);
  else tiers.low.push(g);
}

// Render report
let report = `# Test Coverage Gap Analysis\n\n`;
report += `**${deduped.length} gaps** found — **${testedFiles.size}** files have tests, **${pairs.length}** test→source mappings\n\n`;

report += `## Risk Summary\n\n`;
report += `| Tier | Count | Criteria |\n`;
report += `|------|-------|----------|\n`;
report += `| 🔴 Critical | ${tiers.critical.length} | Score ≥ 30 |\n`;
report += `| 🟠 High | ${tiers.high.length} | Score 15–29 |\n`;
report += `| 🟡 Medium | ${tiers.medium.length} | Score 5–14 |\n`;
report += `| ⚪ Low | ${tiers.low.length} | Score < 5 |\n`;
report += '\n';

report += `## Test-Writing Queue (Top 20)\n\n`;
report += `| # | Risk | File | Symbol | Complexity | Churn | Issue |\n`;
report += `|---|-----|------|--------|------------|-------|-------|\n`;

for (let i = 0; i < Math.min(deduped.length, 20); i++) {
  const g = deduped[i];
  const badge = g.riskScore >= 30 ? '🔴' : g.riskScore >= 15 ? '🟠' : g.riskScore >= 5 ? '🟡' : '⚪';
  report += `| ${i + 1} | ${badge} ${g.riskScore} | ${g.sourceFile} | ${g.symbol || '-'} | ${g.complexity || '-'} | ${g.churn || '-'} | ${g.issue.slice(0, 80)} |\n`;
}

if (deduped.length > 20) {
  report += `\n... and ${deduped.length - 20} more (see full output).\n`;
}

log(report);
return { gaps: deduped, tiers, report };
