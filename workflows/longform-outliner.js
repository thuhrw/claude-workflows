export const meta = {
  name: 'longform-outliner',
  description: 'Outline a book/thesis/longread: research structure, generate outline approaches, evaluate, and detail the winner',
  phases: [
    { title: 'Structure Ideation', detail: 'Research existing works, identify thesis, generate outline approaches' },
    { title: 'Example Hunt', detail: 'Find compelling examples and case studies' },
    { title: 'Outline Evaluation', detail: 'Score each outline against audience and goals' },
    { title: 'Detailed Plan', detail: 'Narrative arc pass + chapter-by-chapter plan for the winner' },
  ],
};

const { topic, targetLength, audience, tone } = args ?? {};
if (!topic) throw new Error('Provide at least args.topic (plus optional targetLength, audience, tone)');

const CTX =
  `Topic: ${topic}\n` +
  `Target length: ${targetLength ?? 'unstated'}\n` +
  `Audience: ${audience ?? 'general'}\n` +
  `Tone: ${tone ?? 'unstated'}`;

const OUTLINE_SCHEMA = {
  type: 'object',
  properties: {
    approach: { type: 'string', description: 'e.g. chronological, problem-solution, spiral, compare-contrast' },
    logline: { type: 'string', description: 'one line on the through-line of this structure' },
    sections: {
      type: 'array',
      description: 'top-level sections/parts (not full chapter detail yet)',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          purpose: { type: 'string', description: 'what this section does for the reader' },
        },
        required: ['title', 'purpose'],
      },
    },
  },
  required: ['approach', 'logline', 'sections'],
};

// Phase 1 + 2: fan out prep work in parallel. Three outline generators (different structural lenses),
// one thesis-finder, one example-hunter. Barrier here — the evaluator needs all outlines together.
phase('Structure Ideation');

const APPROACHES = [
  { key: 'chronological', desc: 'a chronological structure that unfolds over time' },
  { key: 'problem-solution', desc: 'a problem-solution structure building from tension to payoff' },
  { key: 'spiral', desc: 'a spiral structure revisiting the core idea at deepening levels' },
];

const [thesis, examples, ...outlines] = await parallel([
  // core argument / thesis (also researches existing works for structure inspiration)
  () =>
    agent(
      `Research how existing acclaimed works on similar topics are structured, then state the single core argument/thesis this piece should make.\n${CTX}`,
      { label: 'thesis', phase: 'Structure Ideation', schema: { type: 'object', properties: { thesis: { type: 'string' }, inspiration: { type: 'string', description: 'structural lessons from existing works' } }, required: ['thesis', 'inspiration'] } }
    ),
  // compelling examples / case studies
  () =>
    agent(
      `Find compelling real examples, case studies, and anecdotes that could illustrate a long-form piece on this topic.\n${CTX}`,
      { label: 'examples', phase: 'Example Hunt', schema: { type: 'object', properties: { examples: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, relevance: { type: 'string' } }, required: ['name', 'relevance'] } } }, required: ['examples'] } }
    ),
  // 3 candidate outlines, each a different structural approach
  ...APPROACHES.map((a) => () =>
    agent(
      `Generate an outline for a long-form piece using ${a.desc}. Give top-level sections with their purpose.\n${CTX}`,
      { label: `outline:${a.key}`, phase: 'Structure Ideation', schema: OUTLINE_SCHEMA }
    )
  ),
]);

const candidateOutlines = outlines.filter(Boolean);
log(`${candidateOutlines.length} candidate outlines; thesis + ${examples?.examples?.length ?? 0} examples gathered`);

// Phase 3: Evaluate/score every outline against audience + goals (1 agent, needs all outlines to compare)
phase('Outline Evaluation');

const EVAL_SCHEMA = {
  type: 'object',
  properties: {
    scored: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          approach: { type: 'string' },
          score: { type: 'number', description: '0-100 fit for audience + goals' },
          rationale: { type: 'string' },
        },
        required: ['approach', 'score', 'rationale'],
      },
    },
    winner: { type: 'string', description: 'approach name of the highest-scoring outline' },
  },
  required: ['scored', 'winner'],
};

const evaluation = await agent(
  `Score each candidate outline (0-100) for how well it serves the audience and the piece's goals. Pick a winner.\n` +
    `Core thesis: ${thesis?.thesis}\n${CTX}\n\nOutlines:\n${JSON.stringify(candidateOutlines, null, 2)}`,
  { label: 'evaluate', schema: EVAL_SCHEMA }
);

const winning = candidateOutlines.find(o => o.approach === evaluation.winner) ?? candidateOutlines[0];
log(`Winner: ${winning.approach}`);

// Phase 4: Narrative-arc pass + chapter-by-chapter detailed plan for the winner (1 agent)
phase('Detailed Plan');

const plan = await agent(
  `Take the winning outline and produce the final deliverable as markdown.\n${CTX}\n` +
    `Core thesis: ${thesis?.thesis}\n` +
    `Winning outline (${winning.approach}):\n${JSON.stringify(winning, null, 2)}\n` +
    `Available examples:\n${JSON.stringify(examples?.examples ?? [], null, 2)}\n\n` +
    `First ensure the structure has a narrative arc — tension, resolution, and emotional beats — adjusting section order if needed. Then output, in this order:\n` +
    `1. **Narrative Arc** — the tension → resolution shape and where the emotional beats land\n` +
    `2. **Chapter-by-Chapter Plan** — each chapter with title, goal, key points, and rough length share of the ${targetLength ?? 'total'}\n` +
    `3. **Key Examples to Include** — which example goes where and why\n` +
    `Return only the finished markdown.`,
  { label: 'detailed-plan' }
);

log(plan);
return {
  input: { topic, targetLength, audience, tone },
  thesis: thesis?.thesis,
  candidateOutlines,
  evaluation,
  examples: examples?.examples ?? [],
  plan,
};
