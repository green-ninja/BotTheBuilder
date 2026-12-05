// How times, durations, tokens and costs are written, and the small pieces more than one view shows: the
// assignee, a text in Markdown, the docs checklist.

import { parseMarkdown } from '../markdown.js';
import { el } from './dom.js';

export function formatTime(iso) {
  return new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/** One or two letters to stand for an agent: "AI" for aider, "C1" for claude-1, "QR" for qa-reviewer. */
function initials(name) {
  const parts = name.split(/[^A-Za-z0-9]+/).filter(Boolean);
  const letters = parts.length > 1 ? parts[0][0] + parts[1][0] : (parts[0] ?? '?').slice(0, 2);
  return letters.toUpperCase();
}

/**
 * The assignee as it is shown everywhere: a round badge with the agent's
 * initials, in a colour that belongs to that name, followed by the name. The
 * same agent looks the same on every card, so that several agents can be
 * told apart at a glance.
 */
export function assigneeChip(name, title) {
  const hue = [...name].reduce((sum, character) => sum + character.codePointAt(0), 0) % 8;
  return el('span', { className: 'assignee', title }, el('span', { className: `avatar agent hue-${hue}`, textContent: initials(name) }), el('span', { className: 'assignee-name', textContent: name }));
}

/** In words, what the assignee is to the ticket right now. */
export function assigneeRole(item) {
  if (item.status === 'In Progress') return item.claimed_by === item.assignee ? 'is working on it now' : 'was working on it; no agent holds it at the moment';
  if (item.status === 'Review') return 'did the work and handed it over for your review';
  if (item.status === 'Done') return 'did the work';
  return 'is assigned';
}

/**
 * The elements for a text written in Markdown (a comment). The text is read
 * into a structure by markdown.js and built here piece by piece with
 * textContent, so nothing in it is ever taken as HTML.
 */
export function renderMarkdown(text) {
  const inline = (spans) =>
    spans.map((span) => {
      let node = span.code ? el('code', { textContent: span.text }) : document.createTextNode(span.text);
      if (span.italic) node = el('em', {}, node);
      if (span.bold) node = el('strong', {}, node);
      if (span.href) node = el('a', { href: span.href, target: '_blank', rel: 'noopener noreferrer' }, node);
      return node;
    });
  return parseMarkdown(text).map((block) => {
    if (block.type === 'heading') return el('p', { className: `md-heading md-h${block.level}` }, ...inline(block.spans));
    if (block.type === 'code') return el('pre', { className: 'md-code' }, el('code', { textContent: block.text }));
    if (block.type === 'quote') return el('blockquote', {}, ...inline(block.spans));
    if (block.type === 'rule') return el('hr');
    if (block.type === 'list') return el(block.ordered ? 'ol' : 'ul', {}, ...block.items.map((item) => el('li', { className: `md-level-${item.level}` }, ...inline(item.spans))));
    return el('p', {}, ...inline(block.spans));
  });
}

/** The docs checklist the agent submitted with its last review request. */
export function docsChecklist(item) {
  if (item.docs_updated === true) {
    const files = el('ul');
    for (const file of item.docs_files) files.append(el('li', { textContent: file }));
    return el('div', { className: 'docs ok' }, el('strong', { textContent: 'Docs updated' }), files);
  }
  if (item.docs_updated === false) {
    return el(
      'div',
      { className: 'docs skipped' },
      el('strong', { textContent: 'Docs NOT updated' }),
      el('p', { textContent: item.docs_skipped_reason ?? '' }),
    );
  }
  return el('div', { className: 'docs none', textContent: 'No docs checklist (not submitted by an agent).' });
}

/** "42 s", "4 min 12 s" or "1 h 5 min". */
export function formatDuration(seconds) {
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
  return `${Math.floor(seconds / 3600)} h ${Math.floor((seconds % 3600) / 60)} min`;
}

/** A number of tokens in short: 950, 4.2k, 1.3M. */
export function formatTokens(count) {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  return count >= 1000 ? `${(count / 1000).toFixed(count >= 10_000 ? 0 : 1)}k` : String(count);
}

/** An amount of money: two decimals, more for amounts under a cent. */
export function formatCost(usd) {
  return `$${usd > 0 && usd < 0.01 ? usd.toFixed(4) : usd.toFixed(2)}`;
}

/** What a run, or a number of runs, used: "12k tokens, $0.42", with `lead` in front; '' if nothing was reported. */
export function formatUsage(used, lead = '') {
  const tokens = (used.tokens_sent ?? 0) + (used.tokens_received ?? 0);
  const parts = [tokens > 0 ? `${formatTokens(tokens)} tokens` : '', used.cost_usd ? formatCost(used.cost_usd) : ''].filter(Boolean);
  return parts.length ? lead + parts.join(', ') : '';
}
