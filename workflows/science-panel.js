export const meta = {
  name: 'science-panel',
  description: 'Answer a hard graduate-level science question via a specialist panel, cross-examination, and an impartial judge',
  whenToUse: 'A hard graduate/PhD-level science question (optionally multiple-choice) that benefits from multiple disciplinary perspectives debating before a verdict. Pass args.question and optional args.choices.',
  phases: [
    { title: 'Specialist Answer', detail: 'One specialist per discipline (physics, chemistry, biology, generalist) answers independently' },
    { title: 'Cross-Examination', detail: 'Each specialist critiques the others\' reasoning and may revise their own position' },
    { title: 'Judge', detail: 'An impartial judge weighs the critiques and picks the best-supported answer' },
  ],
};

const question = args?.question ?? (typeof args === 'string' ? args : undefined);
if (!question || typeof question !== 'string') throw new Error('Provide a science question via args.question');

const choices = args?.choices;

// Accept choices as an array (['...','...'] -> A,B,C) or a label map ({A:'...'} -> keys as labels).
function normalizeChoices(c) {
  if (!c) return null;
  if (Array.isArray(c)) {
    if (!c.length) return null;
    return c.map((x, i) => {
      if (x && typeof x === 'object') return { label: String(x.label ?? String.fromCharCode(65 + i)), text: String(x.text ?? x.value ?? '') };
      return { label: String.fromCharCode(65 + i), text: String(x) };
    });
  }
  if (typeof c === 'object') {
    const e = Object.entries(c);
    return e.length ? e.map(([label, text]) => ({ label: String(label), text: String(text) })) : null;
  }
  return null;
}

const norm = normalizeChoices(choices);
const multipleChoice = !!(norm && norm.length);
const choicesText = multipleChoice ? `CHOICES:\n${norm.map((c) => `${c.label}) ${c.text}`).join('\n')}\n\n` : '';

// The panel — one specialist per discipline, plus a domain generalist. Edit/extend this array to change the panel.
const PANEL = [
  { key: 'physics', name: 'Physicist', persona: 'a PhD-level physicist (classical & quantum mechanics, thermodynamics/stat-mech, electromagnetism, relativity, condensed matter). Bring quantitative modeling, dimensional analysis, and physical-limit sanity checks.' },
  { key: 'chemistry', name: 'Chemist', persona: 'a PhD-level chemist (organic, inorganic, physical, analytical; thermodynamics/kinetics, bonding, spectroscopy). Bring reaction mechanisms, energetics, and stoichiometric rigor.' },
  { key: 'biology', name: 'Biologist', persona: 'a PhD-level biologist (molecular & cell biology, genetics, biochemistry, physiology, evolution, ecology). Bring mechanism, scale, and biological-plausibility reasoning.' },
  { key: 'generalist', name: 'Generalist', persona: 'a rigorous interdisciplinary scientist and domain generalist. Integrate across fields, catch cross-domain errors, and reason from first principles where no single specialty suffices.' },
];
const NAME = new Map(PANEL.map((p) => [p.key, p.name]));
const nameFor = (k) => NAME.get(k) || k;

const fmtConf = (c) => (typeof c === 'number' && isFinite(c) ? c.toFixed(2) : String(c ?? '?'));
const normLabel = (a) => String(a ?? '').trim().toUpperCase();
const positionsBlock = (list) =>
  list.map((s) => `### ${s.name || nameFor(s.key)} — answer: ${s.answer} (confidence ${fmtConf(s.confidence)})\n${s.reasoning}`).join('\n\n');
const critiqueBlock = (list) =>
  list
    .map((c) => {
      const crits = (c.critiques ?? []).map((x) => `  - on ${nameFor(x.of)}: [${x.verdict}] ${x.assessment}`).join('\n') || '  - (no critiques returned)';
      return `### ${c.name || nameFor(c.key)} — revised answer: ${c.revisedAnswer} (confidence ${fmtConf(c.revisedConfidence)})\n${c.revisedReasoning || ''}\nCritiques:\n${crits}`;
    })
    .join('\n\n');

// ── Schemas ──────────────────────────────────────────────────────────────────
const ANSWER_SCHEMA = {
  type: 'object',
  properties: {
    answer: { type: 'string', description: multipleChoice ? 'exactly one choice label (e.g. "A")' : 'the direct, precise final answer' },
    reasoning: { type: 'string', description: 'the key chain of reasoning justifying the answer, quantitative where appropriate' },
    confidence: { type: 'number', description: 'calibrated self-confidence in [0,1]' },
    keyAssumptions: { type: 'array', items: { type: 'string' }, description: 'assumptions the answer depends on' },
  },
  required: ['answer', 'reasoning', 'confidence'],
};

const CRITIQUE_SCHEMA = {
  type: 'object',
  properties: {
    critiques: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          of: { type: 'string', description: 'the discipline key of the colleague being critiqued' },
          assessment: { type: 'string', description: "specific strengths and flaws in that colleague's reasoning" },
          verdict: { type: 'string', enum: ['agree', 'partially-agree', 'disagree'] },
        },
        required: ['of', 'assessment', 'verdict'],
      },
    },
    revisedAnswer: { type: 'string', description: multipleChoice ? 'your answer after cross-examination (a choice label)' : 'your answer after cross-examination (may be unchanged)' },
    revisedConfidence: { type: 'number', description: 'your confidence in [0,1] after cross-examination' },
    revisedReasoning: { type: 'string', description: 'brief: why you kept or changed your position' },
  },
  required: ['critiques', 'revisedAnswer', 'revisedConfidence'],
};

const JUDGE_SCHEMA = {
  type: 'object',
  properties: {
    finalAnswer: { type: 'string', description: multipleChoice ? 'the winning choice label' : 'the final answer' },
    decisiveReasoning: { type: 'string', description: 'why this answer is best-supported, referencing the critiques that settled it' },
    confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
    keyDisagreement: { type: 'string', description: 'the crux disagreement among specialists and how it was resolved' },
    dissent: { type: 'string', description: 'the strongest surviving argument against the chosen answer, if any' },
  },
  required: ['finalAnswer', 'decisiveReasoning', 'confidence'],
};

// ── Prompts ──────────────────────────────────────────────────────────────────
const answerPrompt = (p) =>
  `You are ${p.persona}\n\n` +
  `Answer this hard, graduate-level science question, reasoning primarily from your discipline's principles while staying honest about where they run out.\n\n` +
  `QUESTION:\n${question}\n\n${choicesText}` +
  `Instructions:\n` +
  `- Work it carefully from first principles; show the key steps (quantitative with units/sanity checks where appropriate).\n` +
  (multipleChoice
    ? `- Your answer MUST be exactly one choice label (e.g. "A"). If your analysis contradicts every choice, pick the least-wrong one and say so.\n`
    : `- Give a precise, direct final answer.\n`) +
  `- Give a calibrated confidence in [0,1]: reserve >0.9 for near-certainty; use <0.5 when genuinely unsure.\n` +
  `- List the key assumptions your answer depends on.`;

const critiquePrompt = (me, others) =>
  `You are ${me.persona}\n\n` +
  `You already answered a graduate-level science question. Now CROSS-EXAMINE your colleagues: find errors, unjustified leaps, and hidden assumptions in their reasoning — and acknowledge where they are more right than you.\n\n` +
  `QUESTION:\n${question}\n\n${choicesText}` +
  `YOUR ORIGINAL POSITION:\nanswer: ${me.answer} (confidence ${fmtConf(me.confidence)})\n${me.reasoning}\n\n` +
  `YOUR COLLEAGUES' POSITIONS:\n${positionsBlock(others)}\n\n` +
  `For EACH colleague provide: "of" (their discipline key — one of: ${others.map((o) => o.key).join(', ')}), a specific assessment of their reasoning, and a verdict (agree | partially-agree | disagree).\n` +
  `Then, having weighed their arguments, give your revisedAnswer${multipleChoice ? ' (a choice label)' : ''}, revisedConfidence in [0,1], and a brief revisedReasoning. Change your mind if and only if the evidence warrants — do not cave to consensus, and do not dig in out of pride.`;

const judgePrompt = (initial, cross) =>
  `You are the presiding judge of an expert science panel — impartial, rigorous, aligned with no single discipline. Decide the best-supported answer.\n\n` +
  `QUESTION:\n${question}\n\n${choicesText}` +
  `INITIAL SPECIALIST POSITIONS:\n${positionsBlock(initial)}\n\n` +
  `CROSS-EXAMINATION (each specialist's critiques of the others, plus their revised stance):\n${cross.length ? critiqueBlock(cross) : '(cross-examination unavailable)'}\n\n` +
  `Weigh arguments on their MERITS, not by vote count or stated confidence alone — a lone specialist with a rigorous, unrefuted argument beats a confident majority whose flaw was exposed in cross-examination. Specifically:\n` +
  `- Identify the crux disagreement and determine which side survived cross-examination.\n` +
  `- Prefer reasoning that is quantitatively sound, dimensionally consistent, and free of the flaws colleagues exposed.\n` +
  (multipleChoice ? `- finalAnswer MUST be exactly one choice label.\n` : `- Give a precise final answer.\n`) +
  `- Provide decisiveReasoning (what settled it), a confidence level (high/medium/low), the keyDisagreement and how you resolved it, and the strongest surviving dissent (if any).`;

// ── Phase 1: specialists answer independently ────────────────────────────────
// Barrier (parallel): cross-examination needs EVERY specialist's answer before any critique can start.
phase('Specialist Answer');

const specialists = (
  await parallel(
    PANEL.map((p) => () =>
      agent(answerPrompt(p), { label: `answer:${p.key}`, phase: 'Specialist Answer', schema: ANSWER_SCHEMA }).then((r) => r && { key: p.key, name: p.name, ...r })
    )
  )
).filter(Boolean);

if (specialists.length < 2) throw new Error('Need at least two specialist answers to cross-examine');
log(`${specialists.length} specialists answered: ${specialists.map((s) => `${s.name}=${s.answer}`).join(', ')}`);

// ── Phase 2: each specialist critiques the others (all-to-all) ────────────────
// Barrier again: the judge needs the full set of critiques.
phase('Cross-Examination');

const crossExam = (
  await parallel(
    specialists.map((me) => () => {
      const others = specialists.filter((s) => s.key !== me.key);
      return agent(critiquePrompt(me, others), { label: `cross:${me.key}`, phase: 'Cross-Examination', schema: CRITIQUE_SCHEMA }).then((r) => r && { key: me.key, name: me.name, ...r });
    })
  )
).filter(Boolean);

// ── Phase 3: impartial judge ─────────────────────────────────────────────────
phase('Judge');

const verdict = await agent(judgePrompt(specialists, crossExam), { label: 'judge', schema: JUDGE_SCHEMA });
if (!verdict) throw new Error('Judge agent produced no verdict');

// ── Assemble per-specialist positions (initial + revised) and report ──────────
const byKeyCE = new Map(crossExam.map((c) => [c.key, c]));
const positions = specialists.map((s) => {
  const ce = byKeyCE.get(s.key);
  return {
    discipline: s.key,
    name: s.name,
    initialAnswer: s.answer,
    initialConfidence: s.confidence,
    reasoning: s.reasoning,
    keyAssumptions: s.keyAssumptions ?? [],
    revisedAnswer: ce?.revisedAnswer ?? s.answer,
    revisedConfidence: ce?.revisedConfidence ?? s.confidence,
    revisedReasoning: ce?.revisedReasoning ?? '',
    critiquesGiven: ce?.critiques ?? [],
  };
});

let report = `# Final answer: ${verdict.finalAnswer}\n\n`;
report += `**Confidence:** ${verdict.confidence}\n\n`;
if (multipleChoice) {
  const chosen = norm.find((c) => normLabel(c.label) === normLabel(verdict.finalAnswer));
  if (chosen) report += `> ${chosen.label}) ${chosen.text}\n\n`;
}
report += `## Decisive reasoning\n\n${verdict.decisiveReasoning}\n\n`;
if (verdict.keyDisagreement) report += `## Crux disagreement\n\n${verdict.keyDisagreement}\n\n`;
if (verdict.dissent) report += `## Strongest surviving dissent\n\n${verdict.dissent}\n\n`;

report += `## Panel positions\n\n`;
for (const p of positions) {
  const moved = normLabel(p.initialAnswer) !== normLabel(p.revisedAnswer);
  report += `- **${p.name}**: ${p.initialAnswer} (${fmtConf(p.initialConfidence)})`;
  report += moved ? ` → ${p.revisedAnswer} (${fmtConf(p.revisedConfidence)}) *revised*\n` : ` — held (${fmtConf(p.revisedConfidence)})\n`;
}
if (multipleChoice) {
  const tally = new Map();
  for (const p of positions) tally.set(normLabel(p.revisedAnswer), (tally.get(normLabel(p.revisedAnswer)) ?? 0) + 1);
  const line = [...tally.entries()].sort((a, b) => b[1] - a[1]).map(([a, n]) => `${a}×${n}`).join(', ');
  report += `\n**Panel vote (post-cross-examination):** ${line}\n`;
}

log(report);

return {
  question,
  choices: multipleChoice ? norm : undefined,
  finalAnswer: verdict.finalAnswer,
  confidence: verdict.confidence,
  decisiveReasoning: verdict.decisiveReasoning,
  keyDisagreement: verdict.keyDisagreement,
  dissent: verdict.dissent,
  positions,
  report,
};
