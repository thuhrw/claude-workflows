export const meta = {
  name: 'literature-review',
  description: 'Produce a structured literature review on a research question via multi-source paper search',
  phases: [
    { title: 'Paper Discovery', detail: 'Parallel search across Google Scholar, arXiv, Semantic Scholar, citation networks' },
    { title: 'Dedup & Cluster', detail: 'Deduplicate papers, then cluster by approach/finding' },
    { title: 'Review Synthesis', detail: 'Write structured literature review' },
  ],
};

const question = args?.question ?? args;
if (!question || typeof question !== 'string') throw new Error('Provide a research question via args.question');

// Lean by design (4 discovery + 1 cluster + 1 synth = 6 agents) since workflow tokens are limited.
const PAPERS_SCHEMA = {
  type: 'object',
  properties: {
    papers: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          authors: { type: 'string', description: 'comma-separated author list' },
          year: { type: 'number' },
          abstract: { type: 'string', description: 'short abstract or summary' },
          keyFindings: { type: 'string', description: '1-2 sentences on the main finding' },
          citations: { type: 'number', description: 'approx citation count, 0 if unknown' },
        },
        required: ['title', 'authors', 'year', 'abstract', 'keyFindings', 'citations'],
      },
    },
  },
  required: ['papers'],
};

// Phase 1: Fan out paper discovery across 4 sources
phase('Paper Discovery');

const SOURCES = [
  { key: 'scholar', prompt: `Search Google Scholar for papers on: "${question}". Return the most relevant/cited papers.` },
  { key: 'arxiv', prompt: `Search arXiv for preprints and papers on: "${question}". Favor recent and foundational work.` },
  { key: 'semantic', prompt: `Search Semantic Scholar for papers on: "${question}". Include citation counts where available.` },
  { key: 'citations', prompt: `Explore citation networks for: "${question}" — find seminal papers and highly-cited works others build on.` },
];

const results = await parallel(
  SOURCES.map(s => () =>
    agent(
      `${s.prompt}\nFor each paper report title, authors, year, a short abstract, its key findings, and citation count.`,
      { label: s.key, phase: 'Paper Discovery', schema: PAPERS_SCHEMA }
    )
  )
);

// Phase 2: Deduplicate (plain JS — cheaper than an agent), then cluster thematically (1 agent)
phase('Dedup & Cluster');

const seen = new Set();
const papers = [];
for (const r of results) {
  if (!r?.papers) continue;
  for (const p of r.papers) {
    const key = `${(p.title || '').toLowerCase().replace(/\s+/g, ' ').trim()}|${p.year}`;
    if (seen.has(key)) continue;
    seen.add(key);
    papers.push(p);
  }
}
const raw = results.filter(Boolean).reduce((n, r) => n + r.papers.length, 0);
log(`${papers.length} unique papers after dedup (${raw} raw from ${SOURCES.length} sources)`);

const CLUSTER_SCHEMA = {
  type: 'object',
  properties: {
    clusters: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          theme: { type: 'string', description: 'name of the approach/finding theme' },
          summary: { type: 'string', description: 'what unites papers in this cluster' },
          paperTitles: { type: 'array', items: { type: 'string' } },
        },
        required: ['theme', 'summary', 'paperTitles'],
      },
    },
  },
  required: ['clusters'],
};

const { clusters } = await agent(
  `Group these papers into thematic clusters by methodological approach or finding, for a literature review on "${question}".\n` +
    `Papers:\n${JSON.stringify(papers.map(p => ({ title: p.title, year: p.year, keyFindings: p.keyFindings })), null, 2)}`,
  { label: 'cluster', schema: CLUSTER_SCHEMA }
);

// Phase 3: Synthesize the structured review (1 agent)
phase('Review Synthesis');

const review = await agent(
  `Write a structured literature review answering: "${question}".\n` +
    `Thematic clusters:\n${JSON.stringify(clusters, null, 2)}\n` +
    `Papers:\n${JSON.stringify(papers, null, 2)}\n\n` +
    `Structure the review with these sections, as markdown:\n` +
    `1. Research Landscape Overview\n2. Methodological Themes (use the clusters)\n` +
    `3. Consensus Findings\n4. Gaps and Controversies\n5. Bibliography (title, authors, year, citations)\n` +
    `Return only the finished markdown review.`,
  { label: 'synthesis' }
);

log(review);
return { question, papers, clusters, review };
