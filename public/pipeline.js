// The shape of a pipeline: which steps run side by side, where a ticket goes
// when a step is satisfied and when it is not, and what is wrong with a
// pipeline that cannot work. No DOM here: the server uses it to check and to
// route (server.js imports this file), the Pipeline editor to draw and to
// edit, and node:test tests it. The harness (Python) does not have these rules: the board sends it what follows from them, see pipelineShape
// (`stages_of`, `stage_exits`).
//
// A pipeline is stored as a flat list of steps, in order. Three optional
// fields of a step give it a shape other than a straight line:
//
//   parallel: true     the step runs side by side with the step before it.
//                      Steps joined like this are one "stage": the ticket
//                      leaves the stage when all of them have reported.
//   on_done            where the ticket goes when the stage is satisfied: the
//                      index of a step in a later stage, or "end" (hand over
//                      for review). Left out: the next stage.
//   on_send_back       where it goes when a step of the stage is not
//                      satisfied: the index of a step in another stage.
//                      Left out: decided by `automaticBack`.
//
// The two exits belong to the stage and are written on its first step.

/** The kinds that check the code without a model. What they find wrong is for a code step to put right. */
export const CHECK_KINDS = ['test', 'screenshot'];

/** The stages of a pipeline, in order: for each, `first` (the index of its first step) and `steps` (the indexes of all its steps). */
export function stagesOf(steps) {
  const stages = [];
  steps.forEach((step, index) => {
    if (index > 0 && step?.parallel === true) stages.at(-1).steps.push(index);
    else stages.push({ first: index, steps: [index] });
  });
  return stages;
}

/** The number of the stage that holds step `index`, or -1. */
export function stageOf(steps, index) {
  return stagesOf(steps).findIndex((stage) => stage.steps.includes(index));
}

/**
 * The stage a ticket returns to when stage `number` is not satisfied and the
 * pipeline does not say where, or -1 if there is none.
 *
 * A stage that holds a check (a test or screenshot step), or several steps,
 * sends the ticket to the nearest code step before it, since only that can
 * put right what they found. If there is no code step before a stage of
 * several model steps, or the stage is one model step, the ticket goes to the
 * nearest earlier stage that holds a model step (running a command again
 * changes nothing).
 */
export function automaticBack(steps, number) {
  const stages = stagesOf(steps);
  const stage = stages[number];
  if (!stage) return -1;
  const kinds = (entry) => entry.steps.map((index) => steps[index].kind);
  const checks = kinds(stage).some((kind) => CHECK_KINDS.includes(kind));
  const earlier = (wanted) => {
    for (let i = number - 1; i >= 0; i--) if (kinds(stages[i]).some(wanted)) return i;
    return -1;
  };
  if (checks || stage.steps.length > 1) {
    const code = earlier((kind) => kind === 'code');
    if (code >= 0 || checks) return code;
  }
  return earlier((kind) => !CHECK_KINDS.includes(kind));
}

/**
 * Where a ticket goes from each stage: `done` (the number of the stage it
 * moves on to when the stage is satisfied, or "end"), `back` (the stage it
 * goes to when a step is not satisfied, or -1 if a step of this stage cannot
 * be "not satisfied"), and whether the pipeline says so itself
 * (`doneChosen`, `backChosen`) or it is the default. A target that does not
 * exist counts as not given.
 */
export function stageExits(steps) {
  const stages = stagesOf(steps);
  return stages.map((stage, number) => {
    const head = steps[stage.first] ?? {};
    const chosenDone = head.on_done === 'end' ? 'end' : Number.isInteger(head.on_done) ? stageOf(steps, head.on_done) : -1;
    const chosenBack = Number.isInteger(head.on_send_back) ? stageOf(steps, head.on_send_back) : -1;
    const doneChosen = chosenDone === 'end' || chosenDone > number;
    const backChosen = chosenBack >= 0 && chosenBack !== number;
    return {
      done: doneChosen ? chosenDone : number + 1 < stages.length ? number + 1 : 'end',
      doneChosen,
      back: backChosen ? chosenBack : automaticBack(steps, number),
      backChosen,
    };
  });
}

/**
 * The shape of a pipeline in numbers, for a program that should not have to
 * know these rules (the harness, which is Python): `stages`, for each stage
 * the indexes of its steps, and `exits`, for each stage where a ticket goes
 * from it (`done`: a stage number or "end"; `back`: a stage number, or -1).
 * The board sends it with the pipeline (GET /api/agent/pipeline).
 */
export function pipelineShape(steps) {
  return { stages: stagesOf(steps).map((stage) => stage.steps), exits: stageExits(steps).map((exit) => ({ done: exit.done, back: exit.back })) };
}

/**
 * The step (index of the first step of its stage) a ticket returns to when
 * step `index` is not satisfied, or -1. For a straight-line pipeline this is
 * the rule BotTheBuilder always had.
 */
export function sendBackTarget(steps, index) {
  const number = stageOf(steps, index);
  if (number < 0) return -1;
  const back = stageExits(steps)[number].back;
  return back < 0 ? -1 : stagesOf(steps)[back].first;
}

/** The numbers of the stages a ticket can get to, starting at the first and following every exit. */
export function reachableStages(steps) {
  const exits = stageExits(steps);
  const seen = new Set();
  const open = exits.length > 0 ? [0] : [];
  while (open.length > 0) {
    const number = open.pop();
    if (seen.has(number)) continue;
    seen.add(number);
    for (const target of [exits[number].done, exits[number].back]) if (Number.isInteger(target) && target >= 0) open.push(target);
  }
  return seen;
}

/**
 * What is wrong with the shape of a pipeline: a list of { step, message,
 * warning }, empty if nothing. `step` is the index of the step the message is
 * about. A warning does not keep the pipeline from being saved. (What is
 * wrong with a single step, such as a missing name, is not looked at here.)
 */
export function shapeProblems(steps) {
  const problems = [];
  const stages = stagesOf(steps);
  const exits = stageExits(steps);
  const name = (index) => `step ${index + 1}`;
  steps.forEach((step, index) => {
    const number = stageOf(steps, index);
    const stage = stages[number];
    const head = index === stage.first;
    if (index === 0 && step.parallel === true) problems.push({ step: index, message: `${name(index)}: the first step has no step before it to run side by side with` });
    if (stage.steps.length > 1 && step.kind === 'code') {
      problems.push({ step: index, message: `${name(index)}: a code step cannot run side by side with other steps, because they would not see the same code. Give it a place of its own` });
    }
    if (!head && (step.on_done !== undefined || step.on_send_back !== undefined)) {
      problems.push({ step: index, message: `${name(index)}: where the ticket goes next is said on the first of the steps that run side by side (${name(stage.first)}), not on this one` });
    }
    if (!head) return;
    if (step.on_done !== undefined && step.on_done !== 'end') {
      const target = Number.isInteger(step.on_done) ? stageOf(steps, step.on_done) : -1;
      if (target < 0) problems.push({ step: index, message: `${name(index)}: on_done must be the index of a step of this pipeline, or "end"` });
      else if (target <= number) problems.push({ step: index, message: `${name(index)}: when it is satisfied a ticket can only go on to a later step (or to the end). To go back, use "not satisfied"` });
    }
    if (step.on_send_back !== undefined) {
      const target = Number.isInteger(step.on_send_back) ? stageOf(steps, step.on_send_back) : -1;
      if (target < 0) problems.push({ step: index, message: `${name(index)}: on_send_back must be the index of a step of this pipeline` });
      else if (target === number) problems.push({ step: index, message: `${name(index)}: a step that is not satisfied cannot send the ticket to itself` });
    }
  });
  stages.forEach((stage, number) => {
    const check = stage.steps.find((index) => CHECK_KINDS.includes(steps[index].kind));
    if (check !== undefined && exits[number].back < 0) {
      problems.push({ step: check, message: `${name(check)}: a ${steps[check].kind} step needs a code step somewhere before it, because that is where a failing command sends the ticket back to (or say where it goes when it is not satisfied)` });
    }
  });
  const reachable = reachableStages(steps);
  stages.forEach((stage, number) => {
    if (!reachable.has(number)) problems.push({ step: stage.first, warning: true, message: `${name(stage.first)}: no path leads here, so it never runs. Another step has to point to it` });
  });
  return problems;
}

// --- The editor's view of a pipeline: columns ------------------------------------
//
// The editor works on columns (one per stage) whose steps and targets are
// named by ids that stay the same while steps are moved about. `toColumns`
// and `fromColumns` convert between that and the stored list.

let lastId = 0;
/** A new id for a step or column of the editor's draft. */
export function newId() {
  lastId += 1;
  return `n${lastId}`;
}

/**
 * A stored pipeline as columns: [{ id, steps: [{ id, ...the step's own fields }], on_done, on_send_back }].
 * on_done is the id of a column, "end" or null (the next column); on_send_back the id of a column or null (automatic).
 */
export function toColumns(steps) {
  const stages = stagesOf(steps);
  const columns = stages.map(() => ({ id: newId(), steps: [], on_done: null, on_send_back: null }));
  stages.forEach((stage, number) => {
    const head = steps[stage.first];
    const target = (index) => (Number.isInteger(index) && stageOf(steps, index) >= 0 ? columns[stageOf(steps, index)].id : null);
    columns[number].on_done = head.on_done === 'end' ? 'end' : target(head.on_done);
    columns[number].on_send_back = target(head.on_send_back);
    for (const index of stage.steps) {
      const { parallel, on_done: done, on_send_back: back, ...own } = steps[index];
      columns[number].steps.push({ id: newId(), ...own });
    }
  });
  return columns;
}

/** The columns as the list of steps that is stored. Columns without steps are left out; a target that is gone, or that is the default anyway, is not written. */
export function fromColumns(columns) {
  const kept = columns.filter((column) => column.steps.length > 0);
  const first = new Map();
  let count = 0;
  for (const column of kept) {
    first.set(column.id, count);
    count += column.steps.length;
  }
  return kept.flatMap((column, number) =>
    column.steps.map(({ id, ...own }, position) => {
      if (position > 0) return { ...own, parallel: true };
      const exits = {};
      if (column.on_done === 'end' && number < kept.length - 1) exits.on_done = 'end';
      else if (first.has(column.on_done) && kept.findIndex((other) => other.id === column.on_done) > number + 1) exits.on_done = first.get(column.on_done);
      if (first.has(column.on_send_back) && column.on_send_back !== column.id) exits.on_send_back = first.get(column.on_send_back);
      return { ...own, ...exits };
    }),
  );
}

/** Whether `step` may stand in a column together with `others`: only steps that do not change the code run side by side. */
export function canShare(step, others) {
  return others.length === 0 || (step.kind !== 'code' && others.every((other) => other.kind !== 'code'));
}

/** The column and position of the step with id `stepId`, or null. */
export function findStep(columns, stepId) {
  for (const [number, column] of columns.entries()) {
    const position = column.steps.findIndex((step) => step.id === stepId);
    if (position >= 0) return { number, column, position, step: column.steps[position] };
  }
  return null;
}

/** Columns that have lost all their steps are dropped, and what pointed at them points nowhere (the default applies). A satisfied exit must lead forward: one that no longer does is dropped too. */
function tidy(columns) {
  const kept = columns.filter((column) => column.steps.length > 0);
  const place = new Map(kept.map((column, number) => [column.id, number]));
  return kept.map((column, number) => ({
    ...column,
    on_done: column.on_done === 'end' || (place.has(column.on_done) && place.get(column.on_done) > number) ? column.on_done : null,
    on_send_back: place.has(column.on_send_back) && column.on_send_back !== column.id ? column.on_send_back : null,
  }));
}

/**
 * The columns after step `stepId` has been moved. `to` says where:
 * { column: id } puts it into that column, side by side with the steps there
 * (refused, with the columns unchanged, if they may not share a column);
 * { at: n } gives it a column of its own in front of what is column n now
 * (n = the number of columns puts it at the end).
 */
export function moveStep(columns, stepId, to) {
  const found = findStep(columns, stepId);
  if (!found) return columns;
  const without = columns.map((column) => ({ ...column, steps: column.steps.filter((step) => step.id !== stepId) }));
  if (to.column !== undefined) {
    const target = without.find((column) => column.id === to.column);
    if (!target || target.id === found.column.id || !canShare(found.step, target.steps)) return columns;
    target.steps.push(found.step);
    return tidy(without);
  }
  const at = Math.max(0, Math.min(to.at, columns.length));
  // A step that is alone in its column takes the column along, with its exits; otherwise it gets a new one.
  const alone = found.column.steps.length === 1;
  const moved = alone ? { ...found.column } : { id: newId(), steps: [found.step], on_done: null, on_send_back: null };
  const rest = alone ? without.filter((column) => column.id !== found.column.id) : without;
  const before = alone && found.number < at ? at - 1 : at;
  return tidy([...rest.slice(0, before), moved, ...rest.slice(before)]);
}

/** The columns with a new step: in a column of its own in front of column `at`, or (with `column`) side by side with the steps of that column. Returns { columns, id } with the new step's id. */
export function addStep(columns, step, { at = columns.length, column } = {}) {
  const added = { id: newId(), ...step };
  if (column !== undefined) {
    const target = columns.find((entry) => entry.id === column);
    if (!target || !canShare(added, target.steps)) return { columns, id: null };
    return { columns: columns.map((entry) => (entry.id === column ? { ...entry, steps: [...entry.steps, added] } : entry)), id: added.id };
  }
  const place = Math.max(0, Math.min(at, columns.length));
  return { columns: [...columns.slice(0, place), { id: newId(), steps: [added], on_done: null, on_send_back: null }, ...columns.slice(place)], id: added.id };
}

/** The columns without step `stepId`. */
export function removeStep(columns, stepId) {
  return tidy(columns.map((column) => ({ ...column, steps: column.steps.filter((step) => step.id !== stepId) })));
}

/** The columns with the fields of `changes` set on step `stepId`. */
export function updateStep(columns, stepId, changes) {
  return columns.map((column) => ({ ...column, steps: column.steps.map((step) => (step.id === stepId ? { ...step, ...changes } : step)) }));
}

/** The columns with an exit of column `columnId` set: `exit` is "on_done" or "on_send_back", `target` a column id, "end" or null. */
export function setExit(columns, columnId, exit, target) {
  return tidy(columns.map((column) => (column.id === columnId ? { ...column, [exit]: target } : column)));
}

/**
 * The arrows to draw between columns: [{ from, to, kind, chosen }], with
 * `from` and `to` column numbers (`to` may be "end"), `kind` "done" or
 * "back", and `chosen` false for an exit the pipeline leaves to the default.
 */
export function arrows(columns) {
  const steps = fromColumns(columns);
  return stageExits(steps).flatMap((exit, number) => [
    { from: number, to: exit.done, kind: 'done', chosen: exit.doneChosen },
    ...(exit.back >= 0 ? [{ from: number, to: exit.back, kind: 'back', chosen: exit.backChosen }] : []),
  ]);
}

/**
 * The line of an arrow between two columns of the editor, as the `d` of an
 * SVG path. `from` and `to` are the frames of the columns: { left, right,
 * top, bottom } with `mid` (the height of their middle) and `centre` (the
 * middle of their width). A "done" arrow to the column next door is a
 * straight line; one that skips columns arches over them; a "back" arrow
 * (not satisfied) hangs under them, whichever way it leads.
 */
export function arrowPath(from, to, kind, adjacent = false) {
  const round = (value) => Math.round(value * 10) / 10;
  const reach = Math.min(64, 26 + Math.abs(to.centre - from.centre) / 9);
  if (kind === 'done' && adjacent) return `M ${round(from.right)} ${round(from.mid)} L ${round(to.left - 7)} ${round(to.mid)}`;
  const forward = to.centre >= from.centre;
  const start = round(from.centre + (forward ? 16 : -16));
  const end = round(to.centre + (forward ? -16 : 16));
  if (kind === 'done') {
    const peak = round(Math.min(from.top, to.top) - reach);
    return `M ${start} ${round(from.top)} C ${start} ${peak}, ${end} ${peak}, ${end} ${round(to.top - 7)}`;
  }
  const dip = round(Math.max(from.bottom, to.bottom) + reach);
  return `M ${start} ${round(from.bottom)} C ${start} ${dip}, ${end} ${dip}, ${end} ${round(to.bottom + 7)}`;
}

/** What a step lacks to be saved: a list of short reasons, empty if it is complete. */
export function stepGaps(step) {
  const gaps = [];
  const empty = (value) => !String(value ?? '').trim();
  if (empty(step.name)) gaps.push('a name');
  if (step.kind === 'test' && empty(step.command)) gaps.push('the command to run');
  if (step.kind === 'screenshot' && empty(step.url)) gaps.push('the pages to take a picture of');
  if (['analyse', 'code'].includes(step.kind) && empty(step.prompt)) gaps.push('instructions');
  return gaps;
}

/** A step of the editor's draft as it is stored: the fields its kind has, and nothing the editor keeps for itself. */
export function storedStep(step) {
  const shape = {};
  for (const name of ['parallel', 'on_done', 'on_send_back']) if (step[name] !== undefined) shape[name] = step[name];
  const name = String(step.name ?? '').trim();
  if (step.kind === 'test') return { name, kind: 'test', command: String(step.command ?? '').trim(), ...shape };
  if (step.kind === 'screenshot') return { name, kind: 'screenshot', url: String(step.url ?? '').trim(), ...(String(step.command ?? '').trim() ? { command: String(step.command).trim() } : {}), ...shape };
  return { name, kind: step.kind, prompt: step.prompt ?? '', ...(step.model ? { model: step.model } : {}), ...(step.tool ? { tool: step.tool } : {}), ...shape };
}
