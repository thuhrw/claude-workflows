export const meta = {
  name: 'codebase-search',
  description: 'Multi-dimension codebase search with deduplication and unified reporting',
  phases: [
    { title: 'Search', detail: 'Parallel search across filename, content, imports, config, and docs' },
    { title: 'Deduplicate', detail: 'Deduplicate hits by file+line' },
    { title: 'Report', detail: 'Synthesize unified hit report' },
  ],
};

const term = args;
if (!term) throw new Error('args must be a search term string');

// Phase 1: Fan out parallel searches across 5 dimensions
phase('Search');

const HIT_SCHEMA = {
  type: 'object',
  properties: {
    hits: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          file: { type: 'string' },
          line: { type: 'number' },
          context: { type: 'string' },
        },
        required: ['file', 'line', 'context'],
      },
    },
  },
  required: ['hits'],
};

const dimensions = [
  {
    key: 'filename',
    prompt: `Search for files whose NAME matches "${term}". Use grep/find on filenames only. Return each match with file path, line=1, and the filename as context.`,
  },
  {
    key: 'content',
    prompt: `Search file CONTENTS for "${term}" using grep -rn. Return each match with file path, line number, and the matching line as context.`,
  },
  {
    key: 'imports',
    prompt: `Search import/require statements referencing "${term}". Return each match with file path, line number, and the full import line as context.`,
  },
  {
    key: 'config',
    prompt: `Search config files (JSON, YAML, TOML, .env, .rc) for references to "${term}". Return each match with file path, line number, and the matching config line as context.`,
  },
  {
    key: 'docs',
    prompt: `Search documentation files (README, .md, docs/) mentioning "${term}". Return each match with file path, line number, and the relevant text snippet as context.`,
  },
];

const allResults = await parallel(
  dimensions.map(d => () =>
    agent(d.prompt, {
      label: d.key,
      schema: HIT_SCHEMA,
    })
  )
);

// Phase 2: Deduplicate by file+line
phase('Deduplicate');

const seen = new Set();
const deduped = [];

for (const result of allResults) {
  if (!result?.hits) continue;
  for (const hit of result.hits) {
    const key = `${hit.file}:${hit.line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(hit);
  }
}

log(`${deduped.length} unique hits after deduplication (${seen.size} total from ${allResults.filter(Boolean).reduce((s, r) => s + r.hits.length, 0)} raw)`);

// Phase 3: Synthesize report
phase('Report');

const byFile = {};
for (const hit of deduped) {
  (byFile[hit.file] ??= []).push(hit);
}

let report = `# Search Report: "${term}"\n\n`;
report += `**${deduped.length} unique hits** across **${Object.keys(byFile).length} files**\n\n`;

for (const [file, hits] of Object.entries(byFile).sort()) {
  report += `## ${file}\n\n`;
  for (const h of hits.sort((a, b) => a.line - b.line)) {
    report += `- L${h.line}: ${h.context}\n`;
  }
  report += '\n';
}

log(report);
return { term, hits: deduped, report };
