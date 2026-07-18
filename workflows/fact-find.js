export const meta = {
  name: 'fact-find',
  description: 'Multi-source, fact-checked research report on any topic — fan-out web searches, fetch sources, adversarially verify, synthesize, and completeness-critic.',
  phases: [
    { title: 'Search', detail: 'Multi-angle web searches' },
    { title: 'Fetch', detail: 'Fetch and extract claims from top sources' },
    { title: 'Verify', detail: 'Adversarially verify each claim' },
    { title: 'Synthesize', detail: 'Write cited research report' },
    { title: 'Critic', detail: 'Completeness review and gap-fill' },
  ],
}

// ── Schemas ──────────────────────────────────────────────────────────

const SEARCH_RESULT = {
  type: 'object',
  properties: {
    query: { type: 'string', description: 'The search query used' },
    angle: { type: 'string', description: 'The perspective or angle this query targets' },
    topUrls: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          url: { type: 'string' },
          snippet: { type: 'string' },
          relevance: { type: 'number', description: '0–10 relevance score' },
        },
        required: ['title', 'url', 'snippet', 'relevance'],
      },
    },
  },
  required: ['query', 'angle', 'topUrls'],
}

const SOURCE_ANALYSIS = {
  type: 'object',
  properties: {
    url: { type: 'string' },
    title: { type: 'string' },
    keyClaims: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          claim: { type: 'string' },
          confidence: { type: 'string', enum: ['fact', 'likely', 'disputed', 'opinion'] },
          supportingQuote: { type: 'string' },
        },
        required: ['claim', 'confidence'],
      },
    },
    credibilityAssessment: { type: 'string', description: 'Brief assessment of source credibility and potential biases' },
    relevantFacts: { type: 'array', items: { type: 'string' } },
    publicationDate: { type: 'string' },
  },
  required: ['url', 'keyClaims', 'credibilityAssessment', 'relevantFacts'],
}

const VERIFICATION_VERDICT = {
  type: 'object',
  properties: {
    claim: { type: 'string' },
    sourceUrl: { type: 'string' },
    refuted: { type: 'boolean' },
    confidence: { type: 'number', description: '0–1 confidence in the verdict' },
    reasoning: { type: 'string' },
    corroboratingSource: { type: 'string', description: 'URL that corroborates or contradicts, if found' },
  },
  required: ['claim', 'refuted', 'confidence', 'reasoning'],
}

const SYNTHESIS_REPORT = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    executiveSummary: { type: 'string' },
    sections: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          heading: { type: 'string' },
          content: { type: 'string' },
          citations: {
            type: 'array',
            items: { type: 'string', description: 'URL citation' },
          },
        },
        required: ['heading', 'content', 'citations'],
      },
    },
    conclusion: { type: 'string' },
    openQuestions: { type: 'array', items: { type: 'string' } },
    sourceList: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          url: { type: 'string' },
          title: { type: 'string' },
          credibility: { type: 'string' },
        },
        required: ['url', 'title'],
      },
    },
  },
  required: ['title', 'executiveSummary', 'sections', 'conclusion', 'openQuestions', 'sourceList'],
}

const COMPLETENESS_CRITIC = {
  type: 'object',
  properties: {
    gapsFound: { type: 'boolean' },
    missingAngles: { type: 'array', items: { type: 'string' } },
    unverifiedClaims: { type: 'array', items: { type: 'string' } },
    suggestedFollowUpQueries: { type: 'array', items: { type: 'string' } },
    overallCoverage: { type: 'number', description: '0–10 coverage score' },
    critique: { type: 'string' },
  },
  required: ['gapsFound', 'missingAngles', 'overallCoverage', 'critique'],
}

// ── Main ─────────────────────────────────────────────────────────────

const topic = args?.topic || args
if (!topic || typeof topic !== 'string') {
  throw new Error('Pass a research topic via args, e.g. { topic: "How does passkey auth work?" }')
}

log(`Research topic: "${topic}"`)
log('')

// ═══════════════════════════════════════════════════════════════════════
// PHASE 1: Multi-angle search
// ═══════════════════════════════════════════════════════════════════════
phase('Search')

const SEARCH_ANGLES = [
  { angle: 'overview', query: `${topic} explained` },
  { angle: 'technical', query: `${topic} technical details how it works` },
  { angle: 'critical', query: `${topic} problems limitations criticism` },
  { angle: 'comparative', query: `${topic} vs alternatives comparison` },
  { angle: 'news', query: `${topic} latest developments 2025 2026` },
  { angle: 'practical', query: `${topic} real world usage examples case studies` },
]

const searchResults = await parallel(
  SEARCH_ANGLES.map(angle => () =>
    agent(
      `Search the web for "${angle.query}". For each result you find, assign a relevance score (0–10) for the research topic "${topic}". Return the top 5 most relevant, distinct URLs with their titles and snippets.`,
      { label: `search:${angle.angle}`, phase: 'Search', schema: SEARCH_RESULT }
    )
  )
)

// Deduplicate URLs across all search angles
const seen = new Set()
const allUrls = searchResults
  .filter(Boolean)
  .flatMap(r => r.topUrls)
  .filter(u => {
    const key = u.url.toLowerCase().replace(/\/+$/, '')
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  .sort((a, b) => b.relevance - a.relevance)

log(`Found ${allUrls.length} unique URLs across ${searchResults.filter(Boolean).length} search angles`)

// Pick top N for deep fetch (cap at 15 to stay manageable)
const topUrls = allUrls.slice(0, 15)
const topUrlList = topUrls.map(u => u.url).join('\n')
log(`Fetching top ${topUrls.length} sources`)

// ═══════════════════════════════════════════════════════════════════════
// PHASE 2: Fetch and extract
// ═══════════════════════════════════════════════════════════════════════
phase('Fetch')

const sourceAnalyses = await pipeline(
  topUrls,
  src =>
    agent(
      `Fetch and analyze: ${src.url}\n\nExtract every factual claim, assess source credibility, note biases, and capture publication date. Be thorough — read the full page.`,
      { label: `fetch:${src.url.slice(0, 60)}`, phase: 'Fetch', schema: SOURCE_ANALYSIS }
    )
)

const fetchedSources = sourceAnalyses.filter(Boolean)
log(`Successfully fetched and analyzed ${fetchedSources.length}/${topUrls.length} sources`)

// Collect all claims across sources
const allClaims = fetchedSources.flatMap(s =>
  s.keyClaims.map(c => ({
    ...c,
    sourceUrl: s.url,
    sourceTitle: s.title,
    sourceCredibility: s.credibilityAssessment,
  }))
)

log(`Extracted ${allClaims.length} total claims across sources`)

// ═══════════════════════════════════════════════════════════════════════
// PHASE 3: Adversarial verification
// ═══════════════════════════════════════════════════════════════════════
phase('Verify')

// Pick high-impact claims to verify: facts and disputed claims, skip mere opinions
const claimsToVerify = allClaims.filter(
  c => c.confidence === 'fact' || c.confidence === 'disputed' || c.confidence === 'likely'
)

log(`Verifying ${claimsToVerify.length} claims (3 skeptics each)`)

// Adversarial verification: 3 independent skeptics per claim
const verifiedClaims = await pipeline(
  claimsToVerify,
  claim =>
    parallel(
      Array.from({ length: 3 }, (_, i) => () =>
        agent(
          `CRITICAL SKEPTIC ROLE — you must try to REFUTE this claim. Default to refuted=true if you can't confirm it independently.

Claim: "${claim.claim}"
Source: ${claim.sourceUrl} (${claim.sourceTitle})
Source credibility context: ${claim.sourceCredibility}

Search the web and try to find evidence that CONTRADICTS this claim, or that the source is unreliable. Only mark refuted=false if you find strong corroborating evidence from a reputable independent source.`,
          {
            label: `verify:${claim.claim.slice(0, 50)}-skeptic${i + 1}`,
            phase: 'Verify',
            schema: VERIFICATION_VERDICT,
          }
        )
      )
    ).then(verdicts => {
      const valid = verdicts.filter(Boolean)
      const refuteVotes = valid.filter(v => v.refuted).length
      const survives = refuteVotes < 2 // need ≥2 to refute (i.e. ≤1 refute vote = survives)
      return {
        claim: claim.claim,
        sourceUrl: claim.sourceUrl,
        sourceTitle: claim.sourceTitle,
        survives,
        refuteVotes,
        totalVotes: valid.length,
        verdicts: valid,
      }
    })
)

const survivedClaims = verifiedClaims.filter(Boolean).filter(c => c.survives)
const refutedClaims = verifiedClaims.filter(Boolean).filter(c => !c.survives)

log(`${survivedClaims.length} claims survived verification, ${refutedClaims.length} refuted`)

// ═══════════════════════════════════════════════════════════════════════
// PHASE 4: Synthesize report
// ═══════════════════════════════════════════════════════════════════════
phase('Synthesize')

const verifiedFacts = survivedClaims.map(c => c.claim).join('\n- ')
const refutedFacts = refutedClaims.map(c => c.claim).join('\n- ')
const sourceSummary = fetchedSources
  .map(s => `- [${s.title}](${s.url}) — ${s.credibilityAssessment}`)
  .join('\n')

const report = await agent(
  `Write a thorough, well-structured research report on: "${topic}"

Use ONLY the verified claims and source material below. Do not invent facts.

## Verified Claims (survived adversarial fact-checking):
- ${verifiedFacts || '(none)'}

## Refuted / Unverified Claims (do NOT include these as fact):
- ${refutedFacts || '(none)'}

## Source Material:
${sourceSummary}

## Requirements:
1. Start with an executive summary
2. Organize into clear sections with headings
3. Every factual statement must cite its source URL
4. Note the credibility of each source when relying on it
5. Include a conclusion
6. List open questions that remain unanswered
7. Include a full source list at the end

Be honest about uncertainty. Prefer understatement over overstatement.`,
  { label: 'synthesize-report', phase: 'Synthesize', schema: SYNTHESIS_REPORT }
)

// ═══════════════════════════════════════════════════════════════════════
// PHASE 5: Completeness critic
// ═══════════════════════════════════════════════════════════════════════
phase('Critic')

const critic = await agent(
  `You are a completeness critic. Review this research report on "${topic}" and identify what's MISSING.

## Report:
Title: ${report?.title}
Summary: ${report?.executiveSummary}
Sections: ${report?.sections?.map(s => `- ${s.heading}`).join('\n')}
Conclusion: ${report?.conclusion}
Open Questions: ${report?.openQuestions?.join(', ')}

## Source Angles Searched:
${SEARCH_ANGLES.map(a => `- ${a.angle}: "${a.query}"`).join('\n')}

## Questions to answer:
1. What important angles or perspectives were NOT covered?
2. Are there claims that should have been verified but weren't?
3. What follow-up searches would fill the gaps?
4. On a scale of 0–10, how comprehensive is this report?
5. What's the single biggest blind spot?`,
  { label: 'completeness-critic', phase: 'Critic', schema: COMPLETENESS_CRITIC }
)

log(`Coverage score: ${critic?.overallCoverage}/10`)
if (critic?.gapsFound) {
  log(`Gaps found: ${critic.missingAngles.join(', ')}`)
}

// If coverage is low and there are suggested follow-ups, do one more round
let followUpRound = null
if (critic?.gapsFound && critic?.overallCoverage < 7 && critic?.suggestedFollowUpQueries?.length > 0) {
  log('Coverage below threshold — running follow-up search round')
  log(`Follow-up queries: ${critic.suggestedFollowUpQueries.join(', ')}`)

  const followUpSearches = await parallel(
    critic.suggestedFollowUpQueries.slice(0, 3).map(q => () =>
      agent(
        `Search the web for: "${q}". This is a follow-up to fill gaps in research on "${topic}". Return top 3 most relevant results.`,
        { label: `followup:${q.slice(0, 50)}`, phase: 'Search', schema: SEARCH_RESULT }
      )
    )
  )

  const followUpUrls = followUpSearches
    .filter(Boolean)
    .flatMap(r => r.topUrls || [])
    .filter(u => !seen.has(u.url.toLowerCase().replace(/\/+$/, '')))
    .slice(0, 5)

  if (followUpUrls.length > 0) {
    const followUpAnalyses = await pipeline(
      followUpUrls,
      src =>
        agent(
          `Fetch and analyze: ${src.url}\nFocus on filling gaps: ${critic.missingAngles.join(', ')}`,
          { label: `fetch-gap:${src.url.slice(0, 60)}`, phase: 'Fetch', schema: SOURCE_ANALYSIS }
        )
    )

    followUpRound = {
      sources: followUpAnalyses.filter(Boolean),
      missingAngles: critic.missingAngles,
      critique: critic.critique,
    }
  }
}

// ── Return final result ──────────────────────────────────────────────

return {
  topic,
  report,
  stats: {
    sourcesSearched: searchResults.filter(Boolean).length,
    uniqueUrlsFound: allUrls.length,
    sourcesFetched: fetchedSources.length,
    totalClaims: allClaims.length,
    claimsVerified: claimsToVerify.length,
    claimsSurvived: survivedClaims.length,
    claimsRefuted: refutedClaims.length,
    coverageScore: critic?.overallCoverage,
  },
  critic,
  followUpRound,
}
