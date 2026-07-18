export const meta = {
  name: 'tool-plan-validate',
  description: 'Plan a tool/API-using task, validate each step (tool choice, arg shape, dependency ordering) and repair flagged steps into an executable plan',
  whenToUse: 'A task that must be solved by a sequence of tool/API calls from a fixed toolset, where you want a validated, dependency-consistent plan with per-step tool bindings. Pass args.task and args.tools.',
  phases: [
    { title: 'Plan', detail: 'A planner produces a step-by-step plan naming the tool and arguments for each step' },
    { title: 'Validate', detail: 'Deterministic structural checks + a validator agent flag infeasible steps (tool choice, arg shape, ordering)' },
    { title: 'Repair', detail: 'A repair agent fixes each flagged step; the assembled plan is re-validated' },
  ],
};

const task = args?.task;
if (!task || typeof task !== 'string') throw new Error('Provide a task via args.task');

const MAX_STEPS = Math.max(1, Math.min(40, Number(args?.maxSteps ?? 30)));

// ── Normalize the toolset (accepts signature strings, objects, or a name→signature map) ──
function parseSig(s) {
  const m = /([A-Za-z_$][\w$.]*)\s*\(([^)]*)\)(?:\s*(?:->|:)\s*(.+))?/.exec(String(s));
  if (!m) return { name: String(s).split(/[(\s]/)[0] || String(s), params: null, returns: '' };
  const inside = m[2].trim();
  const params = inside
    ? inside.split(',').map((p) => {
        const part = p.trim();
        return { name: part.split(/[:=\s?]/)[0], required: !part.includes('?') && !part.includes('='), type: (part.split(':')[1] || '').trim() };
      }).filter((p) => p.name)
    : [];
  return { name: m[1], params, returns: (m[3] || '').trim() };
}
function normalizeParams(p) {
  if (!p) return null;
  if (Array.isArray(p)) return p.map((x) => (typeof x === 'string' ? { name: x, required: true, type: '' } : { name: x.name, required: x.required !== false, type: x.type || x.schema || '' })).filter((x) => x.name);
  if (typeof p === 'object') return Object.entries(p).map(([name, type]) => ({ name, required: true, type: typeof type === 'string' ? type : '' }));
  return null;
}
const buildSig = (name, params, returns) =>
  `${name}(${(params || []).map((p) => `${p.name}${p.required === false ? '?' : ''}${p.type ? `: ${p.type}` : ''}`).join(', ')})${returns && typeof returns === 'string' ? `: ${returns}` : ''}`;

function normalizeTools(tools) {
  const out = [];
  const push = (name, signature, description, params, returns) => { if (name) out.push({ name, signature: signature || name, description: description || '', params: params || null, returns: returns || '' }); };
  if (Array.isArray(tools)) {
    for (const t of tools) {
      if (typeof t === 'string') { const p = parseSig(t); push(p.name, t, '', p.params, p.returns); }
      else if (t && typeof t === 'object') {
        const name = t.name || t.tool || t.function || '';
        const params = normalizeParams(t.parameters || t.params || t.args || t.arguments);
        push(name, t.signature || buildSig(name, params, t.returns || t.returnType), t.description || t.desc, params, t.returns || t.returnType || '');
      }
    }
  } else if (tools && typeof tools === 'object') {
    for (const [name, v] of Object.entries(tools)) {
      if (typeof v === 'string') { const p = parseSig(v.includes('(') ? v : `${name}(${v})`); push(name, v.includes('(') ? v : buildSig(name, p.params, p.returns), '', p.params, p.returns); }
      else if (v && typeof v === 'object') { const params = normalizeParams(v.parameters || v.params || v.args); push(name, v.signature || buildSig(name, params, v.returns), v.description || v.desc, params, v.returns || ''); }
    }
  }
  return out;
}

const tools = normalizeTools(args?.tools);
if (!tools.length) throw new Error('Provide available tool signatures via args.tools (array of strings/objects, or a name→signature map)');
const toolMap = new Map(tools.map((t) => [t.name, t]));
const toolsBlock = tools.map((t) => `- ${t.signature}${t.description ? ` — ${t.description}` : ''}`).join('\n');

// ── Schemas ──────────────────────────────────────────────────────────────────
const STEP_PROPS = {
  id: { type: 'string', description: 'step id like s1, s2' },
  goal: { type: 'string', description: 'what this step accomplishes' },
  tool: { type: 'string', description: 'the exact name of the tool this step calls (from the available tools)' },
  arguments: {
    type: 'array',
    items: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'the tool parameter name' },
        value: { type: 'string', description: 'the value or an expression/description of it' },
        source: { type: 'string', description: 'where the value comes from: "literal" | "task-input" | "assumption" | "step:<id>" (output of an earlier step)' },
      },
      required: ['name'],
    },
  },
  dependsOn: { type: 'array', items: { type: 'string' }, description: 'ids of steps that must run before this one' },
  produces: { type: 'string', description: 'name of the output variable this step yields (referenced by later steps)' },
  why: { type: 'string', description: 'why this tool is the right choice for this step' },
};

const PLAN_SCHEMA = {
  type: 'object',
  properties: {
    assumptions: { type: 'array', items: { type: 'string' }, description: 'assumptions made about inputs, tool behavior, or the environment' },
    finalOutput: { type: 'string', description: 'what the final step yields as the task result' },
    steps: { type: 'array', items: { type: 'object', properties: STEP_PROPS, required: ['id', 'goal', 'tool'] } },
  },
  required: ['steps'],
};

const VALIDATION_SCHEMA = {
  type: 'object',
  properties: {
    feasible: { type: 'boolean', description: 'false if any fatal/major issue makes this step infeasible as written' },
    issues: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: ['tool-choice', 'arg-shape', 'ordering', 'dependency', 'infeasible', 'other'] },
          detail: { type: 'string' },
          severity: { type: 'string', enum: ['fatal', 'major', 'minor'] },
        },
        required: ['type', 'detail', 'severity'],
      },
    },
    notes: { type: 'string' },
  },
  required: ['feasible', 'issues'],
};

const REPAIR_SCHEMA = {
  type: 'object',
  properties: { step: { type: 'object', properties: STEP_PROPS, required: ['id', 'goal', 'tool'] }, changeSummary: { type: 'string' } },
  required: ['step'],
};

// ── Deterministic structural checks (exact, cheap — done in JS, not by an agent) ──
function structuralCheck(steps) {
  const idIndex = new Map(steps.map((s, i) => [s.id, i]));
  return steps.map((s, i) => {
    const issues = [];
    const tool = toolMap.get(s.tool);
    if (!s.tool) issues.push({ type: 'tool-choice', detail: 'no tool named for this step', severity: 'fatal' });
    else if (!tool) issues.push({ type: 'tool-choice', detail: `tool "${s.tool}" is not in the available toolset`, severity: 'fatal' });
    if (tool && tool.params) {
      const provided = new Set((s.arguments || []).map((a) => a.name).filter(Boolean));
      for (const p of tool.params) if (p.required && !provided.has(p.name)) issues.push({ type: 'arg-shape', detail: `missing required argument "${p.name}" for ${tool.name}(...)`, severity: 'major' });
      const known = new Set(tool.params.map((p) => p.name));
      for (const a of s.arguments || []) if (a.name && !known.has(a.name)) issues.push({ type: 'arg-shape', detail: `unknown argument "${a.name}" for ${tool.name}(...)`, severity: 'minor' });
    }
    const checkDep = (dep, label) => {
      if (!idIndex.has(dep)) issues.push({ type: 'dependency', detail: `${label} references unknown step "${dep}"`, severity: 'fatal' });
      else if (idIndex.get(dep) >= i) issues.push({ type: 'ordering', detail: `${label} "${dep}" does not run before this step`, severity: 'major' });
    };
    for (const a of s.arguments || []) {
      const m = /^step:(.+)$/.exec(String(a.source || '').trim());
      if (m) checkDep(m[1], `argument "${a.name}" sourced from`);
    }
    for (const d of s.dependsOn || []) checkDep(d, 'dependsOn');
    return { stepId: s.id, issues };
  });
}

const planBlock = (steps) =>
  steps.map((s, i) => `${i + 1}. [${s.id}] tool=${s.tool || '?'} — ${s.goal || ''}${s.produces ? ` → produces ${s.produces}` : ''}${s.dependsOn?.length ? ` (deps: ${s.dependsOn.join(', ')})` : ''}`).join('\n');

// ── Prompts ──────────────────────────────────────────────────────────────────
const plannerPrompt =
  `You are a planning agent. Produce a step-by-step plan that solves the task using ONLY the available tools.\n\n` +
  `TASK:\n${task}\n\n` +
  `AVAILABLE TOOLS (the ONLY tools you may use):\n${toolsBlock}\n\n` +
  `For each step provide: id (s1, s2, …), goal, the exact tool name, arguments (each with name, value, and source — one of "literal" | "task-input" | "assumption" | "step:<id>" when the value is an earlier step's output), dependsOn (ids of prerequisite steps), produces (a name for this step's output), and why this tool fits.\n` +
  `Order steps so every "step:<id>" input is produced by an earlier step. Keep the plan minimal. List any assumptions and describe the finalOutput.`;

const validatePrompt = (step, steps, i, structural) =>
  `You are a strict plan validator. Judge the FEASIBILITY of ONE step of a tool-use plan.\n\n` +
  `TASK:\n${task}\n\n` +
  `AVAILABLE TOOLS (only these may be used):\n${toolsBlock}\n\n` +
  `FULL PLAN (context):\n${planBlock(steps)}\n\n` +
  `STEP UNDER REVIEW (step ${i + 1}, id ${step.id}):\n${JSON.stringify(step, null, 2)}\n\n` +
  `Automated structural findings for this step (already detected — confirm and extend, do not just repeat):\n${JSON.stringify(structural.issues, null, 2)}\n\n` +
  `Check:\n` +
  `- Tool choice: is step.tool an available tool AND the right tool for this step's goal?\n` +
  `- Argument shape: do the arguments match the tool's parameters (names, required/optional, plausible types/values), and are their sources valid?\n` +
  `- Ordering & dependencies: does every "step:<id>" input come from a step that exists, runs earlier, and actually produces that value?\n` +
  `Set feasible=false if any fatal or major issue exists. Return specific, actionable issues.`;

const repairPrompt = (step, steps, issues) =>
  `You are repairing ONE flagged step of a tool-use plan. Fix ONLY the reported issues. Keep the step's id, and preserve its "produces" name and dependency contract wherever possible so the rest of the plan stays valid.\n\n` +
  `TASK:\n${task}\n\n` +
  `AVAILABLE TOOLS (only these may be used):\n${toolsBlock}\n\n` +
  `FULL PLAN (context):\n${planBlock(steps)}\n\n` +
  `FLAGGED STEP:\n${JSON.stringify(step, null, 2)}\n\n` +
  `ISSUES TO FIX:\n${JSON.stringify(issues, null, 2)}\n\n` +
  `Return the corrected step (same schema: id, goal, tool, arguments[{name,value,source}], dependsOn, produces, why) using only available tools with valid argument shapes and sources, plus a one-line changeSummary. If the step is fundamentally impossible with the available tools, keep it, pick the closest feasible tool, and explain the gap in "why".`;

// ── Phase 1: plan ────────────────────────────────────────────────────────────
phase('Plan');

const planned = await agent(plannerPrompt, { label: 'planner', phase: 'Plan', schema: PLAN_SCHEMA });
let steps = (planned?.steps ?? []).slice(0, MAX_STEPS).map((s, i) => ({
  id: s.id || `s${i + 1}`,
  goal: s.goal || '',
  tool: s.tool || '',
  arguments: Array.isArray(s.arguments) ? s.arguments : [],
  dependsOn: Array.isArray(s.dependsOn) ? s.dependsOn : [],
  produces: s.produces || '',
  why: s.why || '',
}));
if (!steps.length) throw new Error('Planner produced no steps');
log(`Planned ${steps.length} step(s): ${steps.map((s) => `${s.id}=${s.tool || '?'}`).join(' → ')}`);

const structural = structuralCheck(steps);

// ── Phases 2 + 3: validate then repair — pipelined per step ──────────────────
// pipeline() is correct here: each step's validation needs the STATIC plan as read-only context
// (to check ordering/deps), but NOT any other step's validation RESULT — so steps are independent.
const processed = (
  await pipeline(
    steps,
    (step, _orig, i) =>
      agent(validatePrompt(step, steps, i, structural[i]), { label: `validate:${step.id}`, phase: 'Validate', schema: VALIDATION_SCHEMA }).then((v) => ({ step, i, validation: v, structural: structural[i] })),
    (r) => {
      if (!r) return null;
      const structFlag = (r.structural?.issues?.length ?? 0) > 0;
      const valFlag = r.validation ? r.validation.feasible === false : false;
      if (!structFlag && !valFlag) return { ...r, finalStep: r.step, repaired: false };
      const issues = [...(r.structural?.issues ?? []), ...(r.validation?.issues ?? [])];
      return agent(repairPrompt(r.step, steps, issues), { label: `repair:${r.step.id}`, phase: 'Repair', schema: REPAIR_SCHEMA }).then((fix) => {
        if (!fix?.step) return { ...r, finalStep: r.step, repaired: false, issues };
        const s = fix.step;
        const merged = {
          id: r.step.id,
          goal: s.goal ?? r.step.goal,
          tool: s.tool ?? r.step.tool,
          arguments: Array.isArray(s.arguments) ? s.arguments : r.step.arguments,
          dependsOn: Array.isArray(s.dependsOn) ? s.dependsOn : r.step.dependsOn,
          produces: s.produces ?? r.step.produces,
          why: s.why ?? r.step.why,
        };
        return { ...r, finalStep: merged, repaired: true, changeSummary: fix.changeSummary || '', issues };
      });
    }
  )
).filter(Boolean);

// ── Assemble the validated plan and re-check it deterministically ────────────
const perStep = processed.sort((a, b) => a.i - b.i);
const finalSteps = perStep.map((r) => r.finalStep);
const postStructural = structuralCheck(finalSteps);
const residualIssues = postStructural.filter((x) => x.issues.length).map((x) => ({ stepId: x.stepId, issues: x.issues }));
const executable = residualIssues.length === 0;

// Per-step tool bindings.
const toolBindings = finalSteps.map((s) => {
  const t = toolMap.get(s.tool);
  return { stepId: s.id, goal: s.goal, tool: s.tool, toolKnown: !!t, signature: t?.signature ?? null, arguments: s.arguments, produces: s.produces || null, dependsOn: s.dependsOn };
});

// Collect assumptions (planner-level + any argument sourced from an assumption).
const assumptionArgs = finalSteps.flatMap((s) => (s.arguments || []).filter((a) => String(a.source || '').startsWith('assumption')).map((a) => `${s.id}.${a.name} = ${a.value ?? '?'}`));
const assumptions = [...(planned?.assumptions ?? []), ...assumptionArgs];

// ── Report ───────────────────────────────────────────────────────────────────
const argStr = (s) => (s.arguments || []).map((a) => `${a.name}=${a.value ?? '?'}${a.source && a.source !== 'literal' ? ` «${a.source}»` : ''}`).join(', ');
const residualBy = new Map(residualIssues.map((r) => [r.stepId, r.issues]));

let report = `# Tool-use plan — ${finalSteps.length} step(s) — ${executable ? '✅ executable' : `⚠ ${residualIssues.length} step(s) with residual issues`}\n\n`;
if (planned?.finalOutput) report += `**Final output:** ${planned.finalOutput}\n\n`;
if (assumptions.length) report += `## Assumptions\n\n${assumptions.map((a) => `- ${a}`).join('\n')}\n\n`;
report += `## Plan\n\n`;
finalSteps.forEach((s, i) => {
  const p = perStep[i];
  report += `${i + 1}. **[${s.id}]** \`${s.tool}(${argStr(s)})\`${p?.repaired ? ' _(repaired)_' : ''}\n`;
  report += `   - goal: ${s.goal}\n`;
  if (s.produces) report += `   - produces: \`${s.produces}\`${s.dependsOn?.length ? ` · deps: ${s.dependsOn.join(', ')}` : ''}\n`;
  if (p?.repaired && p.changeSummary) report += `   - fix: ${p.changeSummary}\n`;
  const ri = residualBy.get(s.id);
  if (ri) for (const iss of ri) report += `   - ⚠ [${iss.severity}] ${iss.type}: ${iss.detail}\n`;
  report += `\n`;
});
if (!executable) report += `## Residual issues\n\n${residualIssues.map((r) => `- **${r.stepId}**: ${r.issues.map((i) => i.detail).join('; ')}`).join('\n')}\n`;

log(report);

return {
  task,
  executable,
  assumptions,
  plan: { finalOutput: planned?.finalOutput ?? '', assumptions, steps: finalSteps },
  toolBindings,
  steps: perStep.map((r) => ({ id: r.step.id, repaired: r.repaired, changeSummary: r.changeSummary ?? '', feasible: r.validation?.feasible ?? null, issuesFound: r.issues ?? r.structural?.issues ?? [] })),
  residualIssues,
  stats: { steps: finalSteps.length, repaired: perStep.filter((r) => r.repaired).length, residual: residualIssues.length, tools: tools.length },
  report,
};
