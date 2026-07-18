export const meta = {
  name: 'math-solver',
  description: 'Solve a math problem via N independent solvers + self-consistency majority vote, with a tie-breaker fallback',
  phases: [
    { title: 'Parallel Solve', detail: 'N independent solvers, each with a different approach' },
    { title: 'Vote Aggregation', detail: 'Majority vote on the normalized final answer' },
    { title: 'Tie-Break', detail: 'Only if no majority — pick the most rigorous solution' },
  ],
};

const problem = args?.problem ?? args;
if (!problem || typeof problem !== 'string') throw new Error('Provide a math problem via args.problem');

const N = Number(args?.n) || 5;

// Different lenses per index so solvers don't collapse to the same path (self-consistency needs diversity).
const APPROACHES = [
  'algebraically — set up equations and solve symbolically',
  'numerically — plug in and compute directly, carefully tracking arithmetic',
  'by working backwards from what is asked to what is given',
  'by estimating first, then verifying the exact answer against the estimate',
  'by a different/creative route than the obvious one (reframe or use a known identity)',
];

const SOLVE_SCHEMA = {
  type: 'object',
  properties: {
    answer: { type: 'string', description: 'the FINAL answer only, as a plain value (no units words, no prose)' },
    steps: { type: 'string', description: 'concise step-by-step reasoning' },
    confidence: { type: 'number', description: 'self-assessed confidence, 0-1' },
  },
  required: ['answer', 'steps', 'confidence'],
};

// Phase 1: Fan out N independent solvers (barrier — the vote needs all of them)
phase('Parallel Solve');

const solutions = (
  await parallel(
    Array.from({ length: N }, (_, i) => () =>
      agent(
        `Solve this math problem step by step, ${APPROACHES[i % APPROACHES.length]}.\n\n` +
          `Problem: ${problem}\n\n` +
          `Give the final answer as a plain normalized value (e.g. "42", "3/4", "-1.5", "x=2").`,
        { label: `solver:${i + 1}`, phase: 'Parallel Solve', schema: SOLVE_SCHEMA }
      )
    )
  )
).filter(Boolean);

if (!solutions.length) throw new Error('All solvers failed');

// Phase 2: Normalize answers and majority-vote (self-consistency) — plain JS, no agent needed
phase('Vote Aggregation');

const normalize = (a) =>
  String(a)
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/^x=/, '')       // strip a leading "x="
    .replace(/[.]+$/, '')      // trailing dots
    .replace(/[$\\]/g, '');    // stray latex/currency

const tally = new Map(); // normalized -> { count, confSum, reps: [solution] }
for (const s of solutions) {
  const key = normalize(s.answer);
  const e = tally.get(key) ?? { count: 0, confSum: 0, reps: [] };
  e.count += 1;
  e.confSum += Number(s.confidence) || 0;
  e.reps.push(s);
  tally.set(key, e);
}

const distribution = [...tally.entries()]
  .map(([answer, e]) => ({ answer, votes: e.count, avgConfidence: e.confSum / e.count }))
  .sort((a, b) => b.votes - a.votes || b.avgConfidence - a.avgConfidence);

log(`Vote distribution: ${distribution.map(d => `${d.answer}×${d.votes}`).join(', ')}`);

const top = distribution[0];
const tied = distribution.filter(d => d.votes === top.votes);
const hasMajority = tied.length === 1;

let winner;
let cleanest;
let tieBreak = null;

if (hasMajority) {
  winner = top.answer;
  // cleanest = highest-confidence solution among those that voted for the winner
  cleanest = tally.get(winner).reps.sort((a, b) => (b.confidence || 0) - (a.confidence || 0))[0];
} else {
  // Phase 3: Tie-break — ONLY spawned when there's a genuine tie (saves an agent in the common case)
  phase('Tie-Break');

  const candidates = tied.map(d => {
    const best = tally.get(d.answer).reps.sort((a, b) => (b.confidence || 0) - (a.confidence || 0))[0];
    return { answer: d.answer, votes: d.votes, steps: best.steps };
  });

  const TB_SCHEMA = {
    type: 'object',
    properties: {
      answer: { type: 'string', description: 'the chosen answer, matching one of the candidate answers' },
      reason: { type: 'string', description: 'why this solution is the most rigorous' },
    },
    required: ['answer', 'reason'],
  };

  tieBreak = await agent(
    `These candidate answers to a math problem are tied on votes. Review each solution's reasoning and pick the MOST RIGOROUS one — the one whose steps are logically sound with no errors.\n\n` +
      `Problem: ${problem}\n\nTied candidates:\n${JSON.stringify(candidates, null, 2)}`,
    { label: 'tie-breaker', schema: TB_SCHEMA }
  );

  winner = tieBreak.answer;
  const pick = tally.get(normalize(winner));
  cleanest = (pick?.reps ?? solutions).sort((a, b) => (b.confidence || 0) - (a.confidence || 0))[0];
}

log(`Winner: ${winner}${hasMajority ? '' : ' (via tie-break)'}`);

return {
  problem,
  winner,
  hasMajority,
  distribution,
  cleanestSolution: cleanest,
  tieBreak,
};
