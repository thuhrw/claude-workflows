export const meta = {
  name: 'dependency-trace',
  description: 'Trace the full dependency chain of a function/class — definition, imports, calls, re-exports, mocks',
  phases: [
    { title: 'Definition Hunt', detail: 'Find definition, imports, and re-exports' },
    { title: 'Call Site Scan', detail: 'Find all call sites and test mock/stub references' },
    { title: 'Graph Synthesis', detail: 'Merge into a directed dependency graph' },
  ],
};

const name = args;
if (!name) throw new Error('args must be a function/class name');

const EDGE_SCHEMA = {
  type: 'object',
  properties: {
    edges: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          fromFile: { type: 'string' },
          fromSymbol: { type: 'string' },
          toFile: { type: 'string' },
          toSymbol: { type: 'string' },
          relation: { type: 'string', enum: ['imports', 'calls', 're-exports', 'mocks', 'defines'] },
        },
        required: ['fromFile', 'toFile', 'relation'],
      },
    },
  },
  required: ['edges'],
};

// Phase 1: Definition Hunt — definition + imports + re-exports
phase('Definition Hunt');

const [defResult, importResult, reexportResult] = await parallel([
  () => agent(
    `Find where "${name}" is DEFINED (function declaration, class declaration, const arrow function, etc.). Return the file, line, and the definition line as context. For each result, output an edge with relation "defines", toSymbol="${name}", fromSymbol=null.`,
    { label: 'definition', schema: EDGE_SCHEMA }
  ),
  () => agent(
    `Find all files that IMPORT "${name}" (ESM import, CommonJS require, destructured import). Return edges with relation "imports", fromFile=the importing file, toFile=the source module, toSymbol="${name}".`,
    { label: 'imports', schema: EDGE_SCHEMA }
  ),
  () => agent(
    `Find all files that RE-EXPORT "${name}" (export { ... } from, module.exports =, barrel index files). Return edges with relation "re-exports", fromFile=the re-exporting file, toFile=the source, toSymbol="${name}".`,
    { label: 're-exports', schema: EDGE_SCHEMA }
  ),
]);

// Phase 2: Call Site Scan — call sites + test mocks/stubs
phase('Call Site Scan');

const [callsResult, mockResult] = await parallel([
  () => agent(
    `Find all CALL SITES of "${name}" — function calls like ${name}(), new ${name}(), ${name}.method(), etc. Exclude the definition site itself. Return edges with relation "calls", fromFile=the calling file, fromSymbol=the enclosing function/component, toSymbol="${name}".`,
    { label: 'callsites', schema: EDGE_SCHEMA }
  ),
  () => agent(
    `Find all MOCK/STUB/SPY references to "${name}" in test files — jest.mock, vi.mock, sinon.stub, proxyquire, etc. Return edges with relation "mocks", fromFile=the test file, toSymbol="${name}".`,
    { label: 'mocks', schema: EDGE_SCHEMA }
  ),
]);

// Phase 3: Graph Synthesis
phase('Graph Synthesis');

const allEdges = [defResult, importResult, reexportResult, callsResult, mockResult]
  .filter(Boolean)
  .flatMap(r => r.edges);

// Deduplicate edges
const seen = new Set();
const deduped = [];
for (const e of allEdges) {
  const key = `${e.fromFile || '_'}|${e.fromSymbol || '_'}|${e.toFile || '_'}|${e.toSymbol || '_'}|${e.relation}`;
  if (seen.has(key)) continue;
  seen.add(key);
  deduped.push(e);
}

// Build graph
const nodes = new Set();
const edgesByRelation = {};
for (const e of deduped) {
  nodes.add(e.fromFile || e.fromSymbol || '(root)');
  nodes.add(e.toFile || e.toSymbol || name);
  (edgesByRelation[e.relation] ??= []).push(e);
}

// Render report
let report = `# Dependency Graph: \`${name}\`\n\n`;
report += `**${nodes.size} nodes**, **${deduped.length} edges**\n\n`;

report += `## Summary by relation\n\n`;
for (const [rel, edges] of Object.entries(edgesByRelation)) {
  report += `- **${rel}**: ${edges.length} edge(s)\n`;
}
report += '\n';

report += `## Edges\n\n`;
report += `| From | Relation | To |\n`;
report += `|------|----------|----|\n`;
for (const e of deduped) {
  const from = e.fromSymbol ? `${e.fromFile}::${e.fromSymbol}` : (e.fromFile || '-');
  const to = e.toSymbol ? `${e.toFile}::${e.toSymbol}` : (e.toFile || '-');
  report += `| ${from} | ${e.relation} | ${to} |\n`;
}

log(report);
return { name, nodes: [...nodes], edges: deduped, report };
