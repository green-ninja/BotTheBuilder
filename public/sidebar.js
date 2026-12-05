// The list of projects at the left of the board: what it shows for each
// project, and how wide it is. No DOM here: app.js renders the result, and
// node:test tests it.

/** Widths in pixels: the limits when resizing, the width to start with, the minimised rail, and how far left a drag minimises. */
export const SIDEBAR = { min: 160, max: 480, initial: 220, rail: 56, minimiseBelow: 110, step: 16 };

/**
 * Two characters that stand for a project when the list is minimised:
 * the first letters of its first two words, where a word also starts at a
 * capital inside a name ("BotTheBuilder" gives BT, "web-game" WG), or the
 * first two characters of a name that is one word. Tickets without a project
 * get a dash.
 */
export function projectInitials(name) {
  if (name === '') return '–';
  const words = name.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g) ?? [];
  if (words.length === 0) return name.slice(0, 2).toUpperCase();
  const letters = words.length > 1 ? words[0][0] + words[1][0] : words[0].slice(0, 2);
  return letters.toUpperCase();
}

/** One of eight colours that belongs to a name, so that a project looks the same every time. */
export function nameHue(name) {
  return [...name].reduce((sum, character) => sum + character.codePointAt(0), 0) % 8;
}

/**
 * The entries of the list, from the answer of GET /api/projects. Tickets
 * without a project are listed only when there are some, or when the board
 * is showing them; the project on screen is listed in any case. Each entry
 * has `name`, `label` (the name as shown), `initials`, `hue`, `current`,
 * `missing` (its folder is gone), `open` (open tickets) and `title` (what a
 * pointer resting on it is told, and a screen reader).
 */
export function projectEntries(projects) {
  const listed = projects.projects.filter((project) => project.name !== '' || project.tickets > 0 || projects.current === '');
  if (!listed.some((project) => project.name === projects.current)) listed.push({ name: projects.current, exists: true, tickets: 0, open: 0 });
  return listed.map((project) => {
    const label = project.name === '' ? '(no project)' : project.name;
    const missing = project.name !== '' && !project.exists;
    const current = project.name === projects.current;
    return {
      name: project.name,
      label,
      initials: projectInitials(project.name),
      hue: nameHue(project.name),
      current,
      missing,
      open: project.open,
      title: `${label}${missing ? ' (folder missing)' : ''} · ${project.open} open ticket${project.open === 1 ? '' : 's'}${current ? ' · on screen now' : ''}`,
    };
  });
}

/** Widths in pixels of the inspector at the right (the open ticket): the limits when resizing, the width to start with, and the step of an arrow key. */
export const INSPECTOR = { min: 320, max: 760, initial: 400, step: 16 };

/**
 * The width the inspector gets when `width` is asked for in a window
 * `viewport` pixels wide: within its limits, and leaving at least a strip of
 * the board to be seen where the window allows it.
 */
export function inspectorWidth(width, viewport = Infinity) {
  const most = Math.max(INSPECTOR.min, Math.min(INSPECTOR.max, viewport - 160));
  return Math.round(Math.min(most, Math.max(INSPECTOR.min, Number(width) || INSPECTOR.initial)));
}

/** The width as it was last left in this browser (what storage holds: a string, or null). */
export function storedInspectorWidth(stored) {
  const width = Number.parseInt(stored ?? '', 10);
  return Number.isNaN(width) ? INSPECTOR.initial : inspectorWidth(width);
}

const clamp = (width) => Math.min(SIDEBAR.max, Math.max(SIDEBAR.min, Math.round(width)));

/** The layout as it was last left in this browser: `stored.width` and `stored.minimised` are what storage holds (strings, or null). */
export function storedLayout(stored = {}) {
  const width = Number.parseInt(stored.width ?? '', 10);
  return { width: Number.isNaN(width) ? SIDEBAR.initial : clamp(width), minimised: stored.minimised === 'yes' };
}

/** The layout while the edge is dragged to `x` pixels from the left of the window. Far to the left minimises; the width is kept for when it is opened again. */
export function draggedLayout(x, layout) {
  return x < SIDEBAR.minimiseBelow ? { width: layout.width, minimised: true } : { width: clamp(x), minimised: false };
}

/** The layout after an arrow key on the edge: a step wider or narrower; narrower than the least minimises, wider from minimised opens. Other keys change nothing. */
export function keyedLayout(key, layout) {
  if (key === 'ArrowRight') return layout.minimised ? { ...layout, minimised: false } : { ...layout, width: clamp(layout.width + SIDEBAR.step) };
  if (key === 'ArrowLeft' && !layout.minimised) return layout.width <= SIDEBAR.min ? { ...layout, minimised: true } : { ...layout, width: clamp(layout.width - SIDEBAR.step) };
  return layout;
}
