export const meta = {
  name: 'fact-check',
  description: 'Fact-check a claim via multi-source web search + adversarial verification',
  phases: [
    { title: 'Source Discovery', detail: 'search the web across 5 source types' },
    { title: 'Adversarial Verify', detail: 'a skeptic tries to refute each source' },
    { title: 'Verdict Synthesis', detail: 'merge into a truthfulness verdict' },
  ],
}

const claim = args?.claim
if (!claim) throw new Error('Provide a claim via args.claim')

// One agent per angle keeps token cost bounded (5 discover + 5 verify + 1 synth = 11 agents).
const ANGLES = [
  { key: 'primary', desc: 'primary/official sources — government data, official records, original documents' },
  { key: 'academic', desc: 'academic, peer-reviewed research and papers' },
  { key: 'news', desc: 'reputable news reporting' },
  { key: 'expert', desc: 'expert opinion and authoritative commentary' },
  { key: 'opposing', desc: 'opposing viewpoints and counter-evidence' },
]

const SOURCE_SCHEMA = {
  type: 'object',
  properties: {
    source: { type: 'string', description: 'name/publisher of the source' },
    url: { type: 'string', description: 'direct URL, or "" if none found' },
    supportsClaim: { type: 'boolean', description: 'does this source support the claim?' },
    confidence: { type: 'number', description: 'source reliability + relevance, 0-1' },
    excerpt: { type: 'string', description: 'short quote or paraphrase of the key evidence' },
  },
  required: ['source', 'url', 'supportsClaim', 'confidence', 'excerpt'],
}

const REFUTE_SCHEMA = {
  type: 'object',
  properties: {
    refuted: { type: 'boolean', description: 'true if the source is unreliable/misused/does not hold up' },
    reason: { type: 'string', description: 'why it was or was not refuted' },
    adjustedConfidence: { type: 'number', description: 'confidence after scrutiny, 0-1' },
  },
  required: ['refuted', 'reason', 'adjustedConfidence'],
}

const VERDICT_SCHEMA = {
  type: 'object',
  properties: {
    truthfulnessScore: { type: 'number', description: '0 = false, 100 = true' },
    confidenceLevel: { type: 'string', enum: ['low', 'medium', 'high'] },
    evidenceFor: { type: 'array', items: { type: 'string' } },
    evidenceAgainst: { type: 'array', items: { type: 'string' } },
    summary: { type: 'string' },
  },
  required: ['truthfulnessScore', 'confidenceLevel', 'evidenceFor', 'evidenceAgainst', 'summary'],
}

// Phases 1 + 2 pipelined: each source is verified the moment its discovery finishes.
const verified = await pipeline(
  ANGLES,
  // Stage 1 — Source Discovery
  (a) =>
    agent(
      `Fact-checking the claim: "${claim}".\n` +
        `Search the web for ${a.desc}. Find the single most relevant source and report ` +
        `whether it supports or contradicts the claim, with a short excerpt of the key evidence.`,
      { label: `discover:${a.key}`, phase: 'Source Discovery', schema: SOURCE_SCHEMA }
    ),
  // Stage 2 — Adversarial Verify
  (src, a) =>
    agent(
      `You are a skeptic scrutinizing a source used to fact-check: "${claim}".\n` +
        `Source: ${JSON.stringify(src)}\n` +
        `Try to refute it: is it unreliable, outdated, cherry-picked, misquoted, or does it not ` +
        `actually establish what it appears to? Default to skepticism when uncertain.`,
      { label: `verify:${a.key}`, phase: 'Adversarial Verify', schema: REFUTE_SCHEMA }
    ).then((v) => ({ ...src, angle: a.key, ...v }))
)

const sources = verified.filter(Boolean)
log(`${sources.length}/${ANGLES.length} sources discovered and scrutinized`)

// Phase 3 — Verdict Synthesis (barrier: needs every verified source at once)
phase('Verdict Synthesis')
const verdict = await agent(
  `Produce a fact-check verdict for the claim: "${claim}".\n` +
    `Verified sources (each includes a skeptic's refutation check):\n${JSON.stringify(sources, null, 2)}\n` +
    `Weight sources that survived scrutiny (refuted=false, high adjustedConfidence) more heavily. ` +
    `Give a truthfulness score (0-100), an overall confidence level, key evidence for and against, ` +
    `and a one-paragraph summary.`,
  { schema: VERDICT_SCHEMA }
)

return { claim, verdict, sources }
