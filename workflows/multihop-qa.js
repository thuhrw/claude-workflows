export const meta = {
  name: 'multihop-qa',
  description: 'Answer a multi-hop question by decomposing it into an ordered chain of sub-questions, resolving each with accumulated context, then composing and verifying',
  whenToUse: 'A question that requires chaining several dependent lookups/inferences (each hop builds on the last). Pass the question as args.question.',
  phases: [
    { title: 'Decompose', detail: 'A planner breaks the question into an ordered chain of dependent sub-questions' },
    { title: 'Hop-by-Hop Resolve', detail: 'Each sub-question is answered in order (web search or reasoning) using prior hops as context' },
    { title: 'Compose & Verify', detail: 'A composer assembles the final answer while a verifier checks every hop is evidence-supported' },
  ],
};

const question = args?.question ?? (typeof args === 'string' ? args : undefined);
if (!question || typeof question !== 'string') throw new Error('Provide a question via args.question');

const MAX_HOPS = Math.max(1, Math.min(12, Number(args?.maxHops ?? 8)));

const fmtConf = (c) => (typeof c === 'number' && isFinite(c) ? c.toFixed(2) : String(c ?? '?'));

// ── Schemas ──────────────────────────────────────────────────────────────────
const PLAN_SCHEMA = {
  type: 'object',
  properties: {
    interpretation: { type: 'string', description: 'how you read the question' },
    subQuestions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'hop id like h1, h2 (optional; will be assigned if omitted)' },
          question: { type: 'string', description: 'the sub-question, phrased to become concrete once earlier hops are answered' },
          why: { type: 'string', description: 'what this hop contributes toward the final answer' },
          needsSearch: { type: 'boolean', description: 'true if answering needs an external/world fact (web search); false if pure reasoning over earlier hops' },
        },
        required: ['question', 'needsSearch'],
      },
    },
  },
  required: ['subQuestions'],
};

const HOP_SCHEMA = {
  type: 'object',
  properties: {
    answer: { type: 'string', description: 'concise, direct answer to THIS sub-question only' },
    reasoning: { type: 'string', description: 'how you derived it, including which prior-hop facts you used' },
    sources: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'source name/publisher' },
          url: { type: 'string', description: 'direct URL; "" if answered from reasoning or prior hops' },
          excerpt: { type: 'string', description: 'the specific evidence relied on' },
        },
        required: ['title', 'url'],
      },
    },
    usedSearch: { type: 'boolean', description: 'did you actually run a web search for this hop?' },
    confidence: { type: 'number', description: 'calibrated confidence in [0,1] for this hop' },
  },
  required: ['answer', 'reasoning', 'confidence'],
};

const COMPOSE_SCHEMA = {
  type: 'object',
  properties: {
    finalAnswer: { type: 'string', description: 'the direct final answer to the original question' },
    explanation: { type: 'string', description: 'how the hops chain together to yield the answer' },
    confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
  },
  required: ['finalAnswer', 'explanation', 'confidence'],
};

const VERIFY_SCHEMA = {
  type: 'object',
  properties: {
    hopChecks: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          supported: { type: 'boolean', description: 'is this hop answer actually backed by its cited sources, or by sound reasoning over prior hops?' },
          issue: { type: 'string', description: 'if unsupported: what evidence is missing, wrong, or overreaching' },
        },
        required: ['id', 'supported'],
      },
    },
    allSupported: { type: 'boolean', description: 'true only if every hop is evidence-grounded end to end' },
    assessment: { type: 'string', description: 'overall judgement of whether the reasoning chain holds up' },
  },
  required: ['hopChecks', 'allSupported', 'assessment'],
};

// ── Prompts ──────────────────────────────────────────────────────────────────
const plannerPrompt =
  `You are a research planner. Break this question into a MINIMAL ordered chain of sub-questions ("hops") such that answering them in order yields the final answer.\n\n` +
  `QUESTION:\n${question}\n\n` +
  `Rules:\n` +
  `- Order matters: a later hop may depend on an earlier hop's ANSWER (e.g. "the director identified in h1"). Phrase each sub-question so it becomes fully concrete once earlier hops are answered.\n` +
  `- Use the FEWEST hops that genuinely decompose the problem — do not pad. A simple question can be a single hop.\n` +
  `- For each hop, set needsSearch=true if it requires an external/world fact (web search), or false if it is pure reasoning/derivation over earlier hops.\n` +
  `- Do NOT answer the hops here; only plan them.`;

const contextBlock = (hops) =>
  hops.length
    ? hops
        .map((h) => {
          const src = (h.sources ?? []).map((s) => s.url || s.title).filter(Boolean).join('; ');
          return `- [${h.id}] ${h.question}\n    → ${h.answer}${src ? `\n    (sources: ${src})` : ''}`;
        })
        .join('\n')
    : '(none yet — this is the first hop)';

const hopPrompt = (hop, i, n, resolved) =>
  `You are answering ONE hop of a multi-hop question. Answer ONLY the sub-question — precisely and concisely.\n\n` +
  `ORIGINAL QUESTION (context only — do NOT answer this directly):\n${question}\n\n` +
  `SUB-QUESTION (hop ${i + 1} of ${n}, id ${hop.id}):\n${hop.question}\n\n` +
  `ESTABLISHED ANSWERS FROM PRIOR HOPS (use these as facts and to resolve references):\n${contextBlock(resolved)}\n\n` +
  `Instructions:\n` +
  `- Resolve every reference ("that person", "it", "the company above") using the prior-hop answers before answering.\n` +
  (hop.needsSearch
    ? `- This hop needs an external fact: USE WEB SEARCH, and cite the specific source URLs and excerpts you rely on.\n`
    : `- This hop should be answerable by reasoning over the prior hops; if you find you genuinely need an external fact, web-search and cite it.\n`) +
  `- Return a direct answer, your reasoning (naming which prior hops you used), the sources actually used (real URLs; use "" only for pure reasoning), whether you searched, and a calibrated confidence in [0,1].\n` +
  `- If you cannot find reliable evidence, say so and lower confidence rather than guessing.`;

const composePrompt = (resolved) =>
  `Assemble the final answer to the original question from the resolved hop chain below.\n\n` +
  `ORIGINAL QUESTION:\n${question}\n\n` +
  `RESOLVED HOPS (in order):\n${JSON.stringify(resolved.map((h) => ({ id: h.id, subQuestion: h.question, answer: h.answer, confidence: h.confidence })), null, 2)}\n\n` +
  `Give the direct finalAnswer, an explanation of how the hops chain to that answer, and an overall confidence (high/medium/low). ` +
  `Do not introduce facts beyond what the hops establish; if the chain is insufficient to answer, say what is missing and lower confidence.`;

const verifyPrompt = (resolved) =>
  `You are an evidence auditor. For a multi-hop answer, check that EVERY hop is actually supported — do not take the answers on trust.\n\n` +
  `ORIGINAL QUESTION:\n${question}\n\n` +
  `HOP CHAIN (each hop's sub-question, answer, reasoning, and cited sources):\n${JSON.stringify(resolved.map((h) => ({ id: h.id, subQuestion: h.question, answer: h.answer, reasoning: h.reasoning, sources: h.sources, usedSearch: h.usedSearch })), null, 2)}\n\n` +
  `For each hop decide supported=true only if its cited sources genuinely establish its answer, OR it follows by sound reasoning from earlier hops. Flag hops that: rely on a URL that does not actually support the claim, cite nothing for an external fact, make an unjustified leap, or mis-resolve a reference from a prior hop. You MAY web-search to spot-check a doubtful hop. ` +
  `Return per-hop checks (id, supported, issue), whether all hops are supported, and an overall assessment.`;

// ── Phase 1: decompose ───────────────────────────────────────────────────────
phase('Decompose');

const planned = await agent(plannerPrompt, { label: 'planner', phase: 'Decompose', schema: PLAN_SCHEMA });
let plan = (planned?.subQuestions ?? []).slice(0, MAX_HOPS).map((q, i) => ({
  id: q.id || `h${i + 1}`,
  question: q.question,
  why: q.why || '',
  needsSearch: q.needsSearch !== false, // default to searching when unspecified
}));
if (!plan.length) plan = [{ id: 'h1', question, why: 'single-hop question', needsSearch: true }];
log(`Decomposed into ${plan.length} hop(s): ${plan.map((p) => p.id).join(' → ')}`);

// ── Phase 2: resolve hops STRICTLY IN ORDER ──────────────────────────────────
// A sequential await-loop (not pipeline/parallel): hop N+1 needs hop N's ANSWER, so the hops
// cannot run independently or concurrently — each must finish before the next can be made concrete.
phase('Hop-by-Hop Resolve');

const resolved = [];
for (let i = 0; i < plan.length; i++) {
  const hop = plan[i];
  const r = await agent(hopPrompt(hop, i, plan.length, resolved), { label: `hop:${hop.id}`, phase: 'Hop-by-Hop Resolve', schema: HOP_SCHEMA });
  if (!r) {
    resolved.push({ id: hop.id, question: hop.question, needsSearch: hop.needsSearch, answer: '(unresolved — agent skipped)', reasoning: '', sources: [], usedSearch: false, confidence: 0 });
    log(`Hop ${i + 1}/${plan.length} [${hop.id}]: (unresolved)`);
    continue;
  }
  resolved.push({ id: hop.id, question: hop.question, needsSearch: hop.needsSearch, ...r, sources: r.sources ?? [] });
  log(`Hop ${i + 1}/${plan.length} [${hop.id}]: ${r.answer}`);
}

// ── Phase 3: compose + verify (barrier: both consume all resolved hops) ───────
phase('Compose & Verify');

const [composed, verification] = await parallel([
  () => agent(composePrompt(resolved), { label: 'compose', phase: 'Compose & Verify', schema: COMPOSE_SCHEMA }),
  () => agent(verifyPrompt(resolved), { label: 'verify', phase: 'Compose & Verify', schema: VERIFY_SCHEMA }),
]);
if (!composed) throw new Error('Composer failed to produce a final answer');

// Fold verification into the reported confidence.
const checks = new Map((verification?.hopChecks ?? []).map((c) => [c.id, c]));
const unsupported = resolved.filter((h) => checks.get(h.id)?.supported === false);
const everyHopChecked = resolved.every((h) => checks.has(h.id));
const allSupported = verification ? verification.allSupported && unsupported.length === 0 && everyHopChecked : null;
const downgrade = { high: 'medium', medium: 'low', low: 'low' };
const finalConfidence = unsupported.length ? downgrade[composed.confidence] ?? 'low' : composed.confidence;

// Collect + dedupe supporting sources across all hops.
const sources = [];
const seen = new Set();
for (const h of resolved) {
  for (const s of h.sources ?? []) {
    const url = (s.url || '').trim();
    const key = url || `${h.id}:${s.title || ''}`;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    sources.push({ hop: h.id, title: s.title || '', url, excerpt: s.excerpt || '' });
  }
}

// ── Report ───────────────────────────────────────────────────────────────────
const mark = (h) => {
  const c = checks.get(h.id);
  return c ? (c.supported ? '✓ supported' : '⚠ UNSUPPORTED') : '· unchecked';
};

let report = `# Answer: ${composed.finalAnswer}\n\n`;
report += `**Confidence:** ${finalConfidence}`;
if (finalConfidence !== composed.confidence) report += ` _(downgraded from ${composed.confidence}: ${unsupported.length} unsupported hop(s))_`;
report += `\n\n## How we got there\n\n${composed.explanation}\n\n`;

report += `## Reasoning chain (${resolved.length} hops)\n\n`;
resolved.forEach((h, i) => {
  report += `${i + 1}. **[${h.id}]** ${h.question}\n`;
  report += `   → ${h.answer}  _(conf ${fmtConf(h.confidence)}${h.usedSearch ? ', web' : ''}; ${mark(h)})_\n`;
  const c = checks.get(h.id);
  if (c && c.supported === false && c.issue) report += `   ⚠ ${c.issue}\n`;
  const urls = (h.sources ?? []).map((s) => s.url).filter(Boolean);
  if (urls.length) report += `   sources: ${urls.join(', ')}\n`;
  report += `\n`;
});

if (verification) {
  report += `## Verification\n\n${verification.assessment}\n`;
  report += unsupported.length ? `\nUnsupported hops: ${unsupported.map((h) => h.id).join(', ')}\n` : `\nAll hops evidence-supported.\n`;
}

if (sources.length) {
  report += `\n## Sources\n\n`;
  for (const s of sources) report += `- [${s.hop}] ${s.title || s.url}${s.url ? ` — ${s.url}` : ''}\n`;
}

log(report);

return {
  question,
  finalAnswer: composed.finalAnswer,
  confidence: finalConfidence,
  composerConfidence: composed.confidence,
  explanation: composed.explanation,
  reasoningChain: resolved.map((h) => ({
    id: h.id,
    subQuestion: h.question,
    answer: h.answer,
    reasoning: h.reasoning,
    confidence: h.confidence,
    usedSearch: !!h.usedSearch,
    supported: checks.get(h.id)?.supported ?? null,
    issue: checks.get(h.id)?.issue ?? '',
    sources: h.sources ?? [],
  })),
  verification: { allSupported, assessment: verification?.assessment ?? '(verification unavailable)', unsupportedHops: unsupported.map((h) => h.id) },
  sources,
  report,
};
