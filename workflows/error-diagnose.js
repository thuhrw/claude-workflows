export const meta = {
  name: 'error-diagnose',
  description: 'Diagnose an error from a stack trace or error message via multi-source analysis',
  phases: [
    { title: 'Multi-Source Diagnosis', detail: 'Grep codebase, git log, issue tracker, config/env analysis' },
    { title: 'Hypothesis Merge', detail: 'Deduplicate and merge hypotheses across sources' },
    { title: 'Rank', detail: 'Rank by aggregated confidence and likelihood' },
  ],
};

const error = args;
if (!error) throw new Error('args must be a stack trace or error message');

const HYPOTHESIS_SCHEMA = {
  type: 'object',
  properties: {
    hypotheses: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          cause: { type: 'string' },
          file: { type: 'string' },
          line: { type: 'number' },
          confidence: { type: 'number' },
          evidence: { type: 'string' },
          fix: { type: 'string' },
        },
        required: ['cause', 'confidence', 'evidence'],
      },
    },
  },
  required: ['hypotheses'],
};

// Phase 1: Fan out 4 diagnostic agents
phase('Multi-Source Diagnosis');

const [codeResult, gitResult, configResult] = await parallel([
  // 1. Grep codebase for error origin
  () => agent(
    `Diagnose this error by searching the codebase:\n\n"""\n${error}\n"""\n\nSteps:\n1. Extract key identifiers from the error (function names, file paths, error codes, exception types)\n2. Grep the codebase for where the error is thrown, logged, or originates\n3. Trace the call chain from the error site up through callers\n4. Check for recent changes that could have introduced it\n\nReturn hypotheses with: cause, file, line, confidence (0-100), evidence (what you found), and suggested fix.`,
    { label: 'code-search', schema: HYPOTHESIS_SCHEMA }
  ),
  // 2. Recent git log near error site
  () => agent(
    `Diagnose this error via git history:\n\n"""\n${error}\n"""\n\nSteps:\n1. Extract file paths and function names from the error\n2. Run "git log --oneline -30" and "git log -p --follow -10 -- <suspected-files>"\n3. Identify recent commits that touched the error site or nearby code\n4. Flag any commit that changed error handling, validation, types, or config\n\nReturn hypotheses with: cause (linking to specific commit if found), file, line, confidence (0-100), evidence (commit hash + message), and suggested fix.`,
    { label: 'git-history', schema: HYPOTHESIS_SCHEMA }
  ),
  // 3. Config/env analysis
  () => agent(
    `Diagnose this error via configuration/environment analysis:\n\n"""\n${error}\n"""\n\nSteps:\n1. Identify if the error suggests a config issue (missing env var, wrong value, connection failure, timeout, permission)\n2. Search .env files, config files, CI configs, and hardcoded defaults for related settings\n3. Check for environment-specific behavior (NODE_ENV, feature flags, API URLs)\n4. Look for misconfigured secrets, ports, hosts, or credentials\n\nReturn hypotheses with: cause, file, line, confidence (0-100), evidence, and suggested fix.`,
    { label: 'config-env', schema: HYPOTHESIS_SCHEMA }
  ),
]);

// Phase 2: Merge and deduplicate hypotheses
phase('Hypothesis Merge');

const allHypotheses = [codeResult, gitResult, configResult]
  .filter(Boolean)
  .flatMap(r => r.hypotheses);

// Deduplicate by similar cause (normalize and compare)
const merged = [];
const seen = new Set();

for (const h of allHypotheses) {
  // Normalize cause for dedup: lowercase, strip whitespace
  const key = h.cause.toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 80);
  if (seen.has(key)) {
    // Boost confidence of existing matching hypothesis
    const existing = merged.find(m => m._key === key);
    if (existing) {
      existing.confidence = Math.min(100, existing.confidence + h.confidence * 0.3);
      if (!existing.file && h.file) existing.file = h.file;
      if (!existing.line && h.line) existing.line = h.line;
      existing.evidence += `; ALSO: ${h.evidence}`;
      if (!existing.fix && h.fix) existing.fix = h.fix;
    }
    continue;
  }
  seen.add(key);
  h._key = key;
  merged.push(h);
}

log(`${merged.length} unique hypotheses (${allHypotheses.length} raw from ${[codeResult, gitResult, configResult].filter(Boolean).length} sources)`);

// Phase 3: Rank by likelihood
phase('Rank');

// Sort by confidence descending
merged.sort((a, b) => (b.confidence || 0) - (a.confidence || 0));

const tiers = { likely: [], possible: [], unlikely: [] };
for (const h of merged) {
  if (h.confidence >= 60) tiers.likely.push(h);
  else if (h.confidence >= 25) tiers.possible.push(h);
  else tiers.unlikely.push(h);
}

// Build report
let report = `# Error Diagnosis\n\n`;
report += `**Error:**\n\`\`\`\n${error.slice(0, 500)}${error.length > 500 ? '\n... (truncated)' : ''}\n\`\`\`\n\n`;
report += `**${merged.length} hypotheses** from 3 sources\n\n`;

report += `## 🔴 Likely Causes (${tiers.likely.length})\n\n`;
if (tiers.likely.length) {
  for (const h of tiers.likely) {
    report += formatHypothesis(h);
  }
} else {
  report += `No high-confidence hypotheses found.\n\n`;
}

report += `## 🟡 Possible Causes (${tiers.possible.length})\n\n`;
if (tiers.possible.length) {
  for (const h of tiers.possible) {
    report += formatHypothesis(h);
  }
} else {
  report += `No medium-confidence hypotheses.\n\n`;
}

report += `## ⚪ Unlikely / Low Confidence (${tiers.unlikely.length})\n\n`;
if (tiers.unlikely.length) {
  for (const h of tiers.unlikely.slice(0, 5)) {
    report += formatHypothesis(h);
  }
  if (tiers.unlikely.length > 5) {
    report += `... and ${tiers.unlikely.length - 5} more low-confidence hypotheses.\n`;
  }
}

function formatHypothesis(h) {
  let out = '';
  out += `### ${h.cause} (confidence: ${h.confidence}%)\n`;
  if (h.file) out += `- **File**: ${h.file}${h.line ? `:${h.line}` : ''}\n`;
  out += `- **Evidence**: ${h.evidence}\n`;
  if (h.fix) out += `- **Suggested fix**: ${h.fix}\n`;
  out += '\n';
  return out;
}

log(report);
return { hypotheses: merged, tiers, report };
