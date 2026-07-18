export const meta = {
  name: 'config-audit',
  description: 'Scan all config sources, extract keys, flag duplicates/conflicts/secrets',
  phases: [
    { title: 'Config Extraction', detail: 'Extract keys+values from each config source type' },
    { title: 'Conflict Detection', detail: 'Merge and flag duplicates, conflicts, undocumented keys' },
    { title: 'Risk Report', detail: 'Flag secrets-in-plaintext and produce risk summary' },
  ],
};

const CONFIG_SCHEMA = {
  type: 'object',
  properties: {
    entries: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          key: { type: 'string' },
          value: { type: 'string' },
          file: { type: 'string' },
          line: { type: 'number' },
        },
        required: ['key', 'value', 'file'],
      },
    },
  },
  required: ['entries'],
};

// Phase 1: Extract config from every source type in parallel
phase('Config Extraction');

const sources = [
  {
    key: 'json',
    prompt: `Scan all JSON config files (*.json, tsconfig.json, package.json config blocks, .eslintrc.json, etc.) and extract every configuration key with its value, file path, and line number. Skip node_modules, dist, and build directories.`,
  },
  {
    key: 'yaml',
    prompt: `Scan all YAML config files (*.yml, *.yaml, .github/workflows/*.yml, docker-compose.yml, etc.) and extract every configuration key with its value, file path, and line number. Skip node_modules, dist, and build directories.`,
  },
  {
    key: 'toml',
    prompt: `Scan all TOML config files (*.toml, pyproject.toml, Cargo.toml, etc.) and extract every configuration key with its value, file path, and line number. Skip node_modules, dist, and build directories.`,
  },
  {
    key: 'dotenv',
    prompt: `Scan all .env files (.env, .env.local, .env.development, .env.production, etc.) and extract every environment variable key with its value, file path, and line number. Flag lines that are commented out as such. Skip node_modules.`,
  },
  {
    key: 'cli-flags',
    prompt: `Scan package.json "scripts" block for CLI flags and configuration passed as command-line arguments (--port, --config, -e, NODE_ENV=, etc.). Extract each flag/setting with its value, the script name, file path (package.json), and line number.`,
  },
  {
    key: 'hardcoded',
    prompt: `Scan source files (*.js, *.ts, *.py, *.go, *.rs, etc.) for hardcoded configuration defaults — things like DEFAULT_PORT, const config = {...}, fallback values in config reads (process.env.X || 'default'), hardcoded URLs, API keys, timeouts. Extract each with its value, file path, and line number. Skip node_modules, dist, build.`,
  },
];

const allResults = await parallel(
  sources.map(s => () =>
    agent(s.prompt, { label: s.key, schema: CONFIG_SCHEMA })
  )
);

// Phase 2: Merge and detect conflicts
phase('Conflict Detection');

const allEntries = allResults.filter(Boolean).flatMap(r => r.entries);
log(`${allEntries.length} total config entries extracted`);

// Group by key (case-insensitive)
const byKey = {};
for (const e of allEntries) {
  const lower = e.key.toLowerCase();
  (byKey[lower] ??= { variants: [], entries: [] }).entries.push(e);
  if (!byKey[lower].variants.includes(e.key)) {
    byKey[lower].variants.push(e.key);
  }
}

const conflicts = [];
const duplicates = [];
const undocumented = [];

for (const [lower, group] of Object.entries(byKey)) {
  const sources = new Set(group.entries.map(e => e.file));

  // Duplicates: same key defined in multiple files
  if (sources.size > 1) {
    duplicates.push({
      key: group.variants.join(' / '),
      files: [...sources],
      count: group.entries.length,
    });
  }

  // Conflicts: same key with different values across files
  const values = new Set(group.entries.map(e => e.value));
  if (values.size > 1) {
    conflicts.push({
      key: group.variants.join(' / '),
      values: [...values],
      sources: group.entries.map(e => `${e.file}:${e.value}`),
    });
  }
}

log(`${duplicates.length} keys defined in multiple sources, ${conflicts.length} with conflicting values`);

// Phase 3: Risk Report
phase('Risk Report');

const SECRET_PATTERNS = [
  /secret|password|api[_-]?key|token|auth|credential|private[_-]?key/i,
  /^(?!.*(?:public|example|test|dummy|mock|placeholder|TODO|FIXME)).*(?:key|token|secret|password)/i,
];

const secrets = allEntries.filter(e => {
  const combined = `${e.key}=${e.value}`;
  return SECRET_PATTERNS.some(p => p.test(combined)) &&
    e.value.length > 4 &&
    !e.value.startsWith('$') &&         // not env var references
    !e.value.startsWith('{{') &&         // not template placeholders
    !e.value.includes('example') &&
    !e.value.includes('xxx') &&
    !e.value.includes('TODO');
});

log(`${secrets.length} potential secrets-in-plaintext flagged`);

// Build report
let report = `# Config Audit Report\n\n`;
report += `**${allEntries.length} keys** extracted from **${new Set(allEntries.map(e => e.file)).size} files**\n\n`;

report += `## Duplicates (${duplicates.length})\n\n`;
if (duplicates.length) {
  report += `Keys defined in multiple sources:\n\n`;
  for (const d of duplicates.sort((a, b) => b.count - a.count)) {
    report += `- **\`${d.key}\`** — ${d.count}x in: ${d.files.join(', ')}\n`;
  }
} else {
  report += `No duplicates found.\n`;
}
report += '\n';

report += `## Conflicts (${conflicts.length})\n\n`;
if (conflicts.length) {
  report += `Same key, different values across sources:\n\n`;
  for (const c of conflicts) {
    report += `- **\`${c.key}\`**\n`;
    for (const s of c.sources) {
      report += `  - ${s}\n`;
    }
  }
} else {
  report += `No conflicts found.\n`;
}
report += '\n';

report += `## Potential Secrets-in-Plaintext (${secrets.length})\n\n`;
if (secrets.length) {
  for (const s of secrets) {
    const masked = s.value.length > 12
      ? s.value.slice(0, 4) + '***' + s.value.slice(-4)
      : '***';
    report += `- **\`${s.key}\`** = \`${masked}\` — ${s.file}:${s.line || '?'}\n`;
  }
} else {
  report += `No secrets detected.\n`;
}

log(report);
return {
  totalKeys: allEntries.length,
  duplicates,
  conflicts,
  secrets: secrets.map(s => ({ key: s.key, file: s.file, line: s.line })),
  report,
};
