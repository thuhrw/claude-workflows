export const meta = {
  name: 'tech-stack-advisor',
  description: 'Recommend a technology stack for a problem via candidate discovery, evaluation, scoring, and risk analysis',
  phases: [
    { title: 'Candidate Discovery', detail: 'Find all viable technology options' },
    { title: 'Ecosystem Evaluation', detail: 'Community health, maturity, performance, learning cost per candidate' },
    { title: 'Fit Scoring', detail: 'Score each candidate against the requirements' },
    { title: 'Risk Analysis', detail: 'Stress-test each option under the constraints' },
  ],
};

const { problem, constraints, scale, teamSkills } = args ?? {};
if (!problem) throw new Error('Provide at least args.problem (plus optional constraints, scale, teamSkills)');

const CTX =
  `Problem: ${problem}\n` +
  `Constraints: ${constraints ?? 'none stated'}\n` +
  `Scale: ${scale ?? 'unstated'}\n` +
  `Team skills: ${teamSkills ?? 'unstated'}`;

// Phase 1: Discover candidates (1 agent — must finish before per-candidate evaluation can start)
phase('Candidate Discovery');

const CANDIDATES_SCHEMA = {
  type: 'object',
  properties: {
    candidates: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          category: { type: 'string', description: 'what role it fills, e.g. "backend framework"' },
          why: { type: 'string', description: 'one line on why it is a viable option here' },
        },
        required: ['name', 'category', 'why'],
      },
    },
  },
  required: ['candidates'],
};

const { candidates } = await agent(
  `Find ALL viable technology options for this problem. Cast a wide net, then keep the top 3-5 most credible.\n${CTX}`,
  { label: 'discover', schema: CANDIDATES_SCHEMA }
);
log(`${candidates.length} candidates: ${candidates.map(c => c.name).join(', ')}`);

// Schemas for the per-candidate stages
const EVAL_SCHEMA = {
  type: 'object',
  properties: {
    community: { type: 'string', description: 'GitHub stars, issue velocity, maintainer bus factor' },
    maturity: { type: 'string', description: 'plugins, docs quality, StackOverflow presence' },
    performance: { type: 'string', description: 'benchmarks / suitability for this use case' },
    learningCost: { type: 'string', description: 'migration + ramp-up cost for this team' },
  },
  required: ['community', 'maturity', 'performance', 'learningCost'],
};

const SCORE_SCHEMA = {
  type: 'object',
  properties: {
    fitScore: { type: 'number', description: '0-100 fit against the requirements' },
    strengths: { type: 'array', items: { type: 'string' } },
    weaknesses: { type: 'array', items: { type: 'string' } },
  },
  required: ['fitScore', 'strengths', 'weaknesses'],
};

const RISK_SCHEMA = {
  type: 'object',
  properties: {
    topRisks: { type: 'array', items: { type: 'string' } },
    breaksUnderConstraints: { type: 'boolean', description: 'does it fail any hard constraint?' },
    riskLevel: { type: 'string', enum: ['low', 'medium', 'high'] },
  },
  required: ['topRisks', 'breaksUnderConstraints', 'riskLevel'],
};

// Phases 2-4 pipelined: each candidate flows Evaluate -> Score -> Risk independently, no barriers between.
const assessed = await pipeline(
  candidates,
  // Phase 2 — Ecosystem Evaluation (one agent per candidate does all 4 angles; cheaper than 4 agents each)
  (c) =>
    agent(
      `Evaluate the technology "${c.name}" (${c.category}) for this problem across community health, ecosystem maturity, performance for the use case, and learning/migration cost for the team.\n${CTX}`,
      { label: `eval:${c.name}`, phase: 'Ecosystem Evaluation', schema: EVAL_SCHEMA }
    ).then((e) => ({ candidate: c, eval: e })),
  // Phase 3 — Fit Scoring
  (r) =>
    agent(
      `Score how well "${r.candidate.name}" fits the requirements, given this evaluation:\n${JSON.stringify(r.eval)}\n${CTX}`,
      { label: `score:${r.candidate.name}`, phase: 'Fit Scoring', schema: SCORE_SCHEMA }
    ).then((s) => ({ ...r, score: s })),
  // Phase 4 — Risk Analysis (stress-test under the constraints)
  (r) =>
    agent(
      `Stress-test "${r.candidate.name}" under the stated constraints. What breaks at scale or violates a hard constraint?\nEvaluation: ${JSON.stringify(r.eval)}\n${CTX}`,
      { label: `risk:${r.candidate.name}`, phase: 'Risk Analysis', schema: RISK_SCHEMA }
    ).then((risk) => ({ ...r, risk }))
);

const options = assessed.filter(Boolean).sort((a, b) => b.score.fitScore - a.score.fitScore);
log(`${options.length} candidates fully assessed`);

// Final synthesis (1 agent): decision matrix + recommendation + runner-up + adoption plan
const report = await agent(
  `Write a technology recommendation as markdown for this problem.\n${CTX}\n\n` +
    `Assessed options (sorted by fit score, includes evaluation, score, and risk):\n${JSON.stringify(options, null, 2)}\n\n` +
    `Include, in this order:\n` +
    `1. **Decision Matrix** — a markdown table: candidate | fit score | community | maturity | performance | learning cost | risk level\n` +
    `2. **Top Recommendation** — with justification tied to the constraints\n` +
    `3. **Runner-up** — with its trade-offs vs the top pick\n` +
    `4. **Phased Adoption Plan** — concrete steps to adopt the recommendation given the team's skills\n` +
    `Return only the finished markdown.`,
  { label: 'synthesis' }
);

log(report);
return { input: { problem, constraints, scale, teamSkills }, options, report };
