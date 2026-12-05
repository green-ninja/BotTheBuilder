// The sheets that list things of the project on screen: the replays of a ticket, lessons, plans and suggested
// tickets.

import { $, api, askText, el, toast } from './dom.js';
import { formatCost, formatDuration, formatTime, formatTokens } from './format.js';
import { TOOL_LABELS } from './pipeline-editor.js';
import { hasProjects, refresh } from './projects.js';
import { state } from './state.js';

// --- Suggested follow-up tickets -----------------------------------------------

/** Lists the agent's suggestions for the project on screen, each with "Add to Backlog" and "Discard". */
// --- Replays and lessons ---------------------------------------------------------

/** Shows the open ticket beside its replays: what each took. */
export async function loadComparison(id) {
  const tool = $('#replay-tool');
  if (tool.options.length === 0) tool.replaceChildren(el('option', { value: '', textContent: 'As the pipeline says' }), ...Object.entries(TOOL_LABELS).map(([value, textContent]) => el('option', { value, textContent: textContent.split(' (')[0] })));
  let family = [];
  try {
    family = await api('GET', `/api/items/${id}/compare`);
  } catch {
    // The comparison is an extra; the ticket is shown without it.
  }
  if (state.open?.id !== id) return;
  const cell = (value) => el('td', { textContent: String(value) });
  $('#replay-table').hidden = family.length < 2;
  $('#replay-status').textContent =
    family.length < 2
      ? 'Have the same ticket done again with another coding tool or model, and compare. The copy lands in Backlog; its work is on a branch of its own.'
      : 'This ticket and its replays, side by side. Open each to read its changes.';
  $('#replay-table tbody').replaceChildren(
    ...family.map((entry) =>
      el(
        'tr',
        {},
        el('th', { scope: 'row', textContent: `#${entry.id}${entry.id === id ? ' (this one)' : ''}${entry.replay_of === null ? ' · original' : ''}` }),
        cell(entry.models.join(', ') || [entry.run_tool, entry.run_model].filter(Boolean).join(' ') || 'not run yet'),
        cell(`${entry.status}${entry.unresolved ? ' (not all steps satisfied)' : ''}`),
        cell(entry.runs),
        cell(entry.runs ? formatDuration(entry.seconds) : ''),
        cell(entry.sent_back),
        cell(entry.runs ? formatTokens(entry.tokens_sent + entry.tokens_received) : ''),
        cell(entry.cost_usd ? formatCost(entry.cost_usd) : ''),
      ),
    ),
  );
}

export async function createReplay() {
  if (!state.open?.id) return;
  try {
    const copy = await api('POST', `/api/items/${state.open.id}/replay`, { tool: $('#replay-tool').value, model: $('#replay-model').value.trim() });
    toast(`Created #${copy.id} in Backlog: "${copy.title}". Move it to To Do to have it worked on.`);
    state.boardText = '';
    await refresh();
    loadComparison(state.open.id);
  } catch (err) {
    toast(err.message, 'error');
  }
}

/** Shows the lessons of the current project: those in force, and those an agent proposed. */
export async function showLessons() {
  const dialog = $('#lessons-dialog');
  let lessons;
  try {
    lessons = await api('GET', `/api/lessons?project=${encodeURIComponent(state.projects.current)}`);
  } catch (err) {
    return toast(err.message, 'error');
  }
  const act = (text, change, primary = false) => {
    const button = el('button', { type: 'button', textContent: text, className: primary ? 'primary' : '' });
    button.addEventListener('click', async () => {
      try {
        await api('PATCH', `/api/lessons/${change.id}`, change.body);
      } catch (err) {
        toast(err.message, 'error');
      }
      state.projectsText = '';
      await refresh();
      showLessons();
    });
    return button;
  };
  const pending = lessons.filter((lesson) => lesson.status === 'pending');
  $('#lessons-list').replaceChildren(
    ...[...pending, ...lessons.filter((lesson) => lesson.status === 'active')].map((lesson) => {
      const proposed = lesson.status === 'pending';
      const reword = el('button', { type: 'button', textContent: 'Reword' });
      reword.addEventListener('click', async () => {
        const text = await askText({ title: 'The Lesson, in a Sentence or Two', value: lesson.text });
        if (text === null || text === '' || text === lesson.text) return;
        try {
          await api('PATCH', `/api/lessons/${lesson.id}`, { text });
        } catch (err) {
          toast(err.message, 'error');
        }
        showLessons();
      });
      return el(
        'li',
        {},
        el('p', { className: 'text', textContent: lesson.text }),
        el('p', { className: 'hint', textContent: `${proposed ? 'Proposed by the agent' : lesson.source === 'agent' ? 'Proposed by the agent, kept by you' : 'Written by you'}${lesson.item_id ? `, from #${lesson.item_id}` : ''}, ${formatTime(lesson.created_at)}${proposed ? '. Not in force until you keep it.' : ''}` }),
        el('div', { className: 'actions' }, ...(proposed ? [act('Keep', { id: lesson.id, body: { status: 'active' } }, true)] : []), reword, act(proposed ? 'Discard' : 'Remove', { id: lesson.id, body: { status: 'discarded' } })),
      );
    }),
  );
  if (lessons.length === 0) $('#lessons-list').append(el('li', { className: 'empty', textContent: 'None yet. Add one below, or state one when you reject a ticket.' }));
  if (!dialog.open) dialog.showModal();
  return undefined;
}

export async function submitLesson(event) {
  event.preventDefault();
  const form = $('#lesson-form');
  const error = $('#lesson-error');
  error.hidden = true;
  try {
    await api('POST', '/api/lessons', { text: form.elements.text.value, project: state.projects.current });
    form.reset();
    showLessons();
  } catch (err) {
    error.textContent = err.message;
    error.hidden = false;
  }
}

// --- Plans: a goal broken down into tickets -------------------------------------

const PLAN_STATUS = {
  pending: 'Waiting for the agent to start…',
  running: 'The agent is reading the project and writing the tickets…',
  failed: 'No proposal came of it.',
};

/** One proposed ticket of a plan, with a box to leave it out. */
function proposedTicket(ticket, position) {
  const needs = ticket.depends_on.length ? ` · after ${ticket.depends_on.map((other) => `ticket ${other}`).join(', ')}` : '';
  return el(
    'li',
    {},
    el('label', { className: 'check' }, el('input', { type: 'checkbox', checked: true, value: String(position) }), el('strong', { textContent: ` ${position}. ${ticket.title}` })),
    el('p', { className: 'hint', textContent: `Priority ${ticket.priority}${needs}` }),
    el('p', { className: 'text', textContent: ticket.description || '(no description)' }),
    el('p', { className: 'text', textContent: ticket.acceptance_criteria ? `Acceptance criteria:\n${ticket.acceptance_criteria}` : '(no acceptance criteria)' }),
  );
}

/** Shows the plans of the current project: what is being written, what was proposed, what failed. */
export async function showPlans() {
  const dialog = $('#plans-dialog');
  let plans;
  try {
    plans = await api('GET', `/api/plans?project=${encodeURIComponent(state.projects.current)}`);
  } catch (err) {
    return toast(err.message, 'error');
  }
  const act = (text, action, primary = false) => {
    const button = el('button', { type: 'button', textContent: text, className: primary ? 'primary' : '' });
    button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        await action();
      } catch (err) {
        toast(err.message, 'error');
      }
      state.boardText = '';
      await refresh();
      showPlans();
    });
    return button;
  };
  $('#plans-list').replaceChildren(
    ...plans.map((plan) => {
      const tickets = el('ol', { className: 'suggestions' }, ...plan.tickets.map((ticket, index) => proposedTicket(ticket, index + 1)));
      const buttons = [];
      if (plan.status === 'ready') {
        buttons.push(
          act(
            'Create the Ticked Tickets',
            async () => {
              const skip = [...tickets.querySelectorAll('input[type=checkbox]')].filter((box) => !box.checked).map((box) => Number(box.value));
              const created = await api('POST', `/api/plans/${plan.id}/accept`, { skip });
              toast(`Created ${created.length} ticket${created.length === 1 ? '' : 's'} in Backlog, linked in the order they need.`);
            },
            true,
          ),
        );
      }
      if (plan.status === 'failed') buttons.push(act('Try Again', () => api('POST', `/api/plans/${plan.id}/retry`)));
      buttons.push(act(plan.status === 'ready' || plan.status === 'failed' ? 'Discard' : 'Cancel', () => api('DELETE', `/api/plans/${plan.id}`)));
      return el(
        'li',
        {},
        el('strong', { textContent: plan.goal.length > 300 ? `${plan.goal.slice(0, 297)}…` : plan.goal }),
        el('p', { className: plan.status === 'failed' ? 'form-error' : 'hint', textContent: plan.status === 'ready' ? `${plan.tickets.length} ticket${plan.tickets.length === 1 ? '' : 's'} proposed. Untick what you do not want.` : PLAN_STATUS[plan.status] }),
        ...(plan.status === 'failed' ? [el('p', { className: 'text', textContent: plan.error ?? '' })] : []),
        ...(plan.status === 'ready' ? [tickets] : []),
        el('div', { className: 'actions' }, ...buttons),
      );
    }),
  );
  if (!dialog.open) dialog.showModal();
  // While a proposal is being written, look again every few seconds.
  if (plans.some((plan) => ['pending', 'running'].includes(plan.status))) setTimeout(() => dialog.open && showPlans(), 4000);
  return undefined;
}

export async function submitPlan(event) {
  event.preventDefault();
  const form = $('#plan-form');
  const error = $('#plan-error');
  error.hidden = true;
  try {
    await api('POST', '/api/plans', { goal: form.elements.goal.value, project: state.projects.current });
    form.reset();
    showPlans();
  } catch (err) {
    error.textContent = err.message;
    error.hidden = false;
  }
}

export async function showSuggestions() {
  const dialog = $('#suggestions-dialog');
  const list = $('#suggestions-list');
  let suggestions;
  try {
    suggestions = await api('GET', `/api/suggestions${hasProjects() ? `?project=${encodeURIComponent(state.projects.current)}` : ''}`);
  } catch (err) {
    return toast(err.message, 'error');
  }
  if (suggestions.length === 0) {
    if (dialog.open) dialog.close();
    return undefined;
  }
  const decide = (text, action) => {
    const button = el('button', { type: 'button', textContent: text });
    button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        await action();
      } catch (err) {
        toast(err.message, 'error');
      }
      state.projectsText = ''; // the count on the button has changed
      await refresh();
      showSuggestions();
    });
    return button;
  };
  list.replaceChildren(
    ...suggestions.map((suggestion) =>
      el(
        'li',
        {},
        el('strong', { textContent: suggestion.title }),
        el('p', { className: 'text', textContent: suggestion.description || '(no description)' }),
        el('p', { className: 'hint', textContent: `Suggested by ${suggestion.author}${suggestion.item_id ? ` while working on #${suggestion.item_id}` : ''}, ${formatTime(suggestion.created_at)}` }),
        el(
          'div',
          { className: 'actions' },
          decide('Add to Backlog', async () => {
            const created = await api('POST', `/api/suggestions/${suggestion.id}/accept`);
            toast(`Created #${created.id} in Backlog from the suggestion.`);
          }),
          decide('Discard', () => api('DELETE', `/api/suggestions/${suggestion.id}`)),
        ),
      ),
    ),
  );
  if (!dialog.open) dialog.showModal();
  return undefined;
}
