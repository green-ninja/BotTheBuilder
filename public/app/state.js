// What more than one module of the page reads and changes, as the properties of one object: a name imported from
// another module cannot be assigned to, a property of an imported object can. What only one module uses is a
// `let` in that module.

import { DEFAULT_FILTERS } from '../filters.js';
import { INSPECTOR, storedLayout } from '../sidebar.js';

export const state = {
  items: [], // last board snapshot: everything the server sent, before filtering
  boardText: '', // raw JSON of that snapshot, for change detection
  draggingId: null,
  // What the search field and the filters currently say. The filters are not stored anywhere: every page load
  // starts unfiltered, with archived tickets hidden.
  filters: { ...DEFAULT_FILTERS },
  pipelineSteps: [], // names and kinds of the pipeline steps, for the step badge on cards
  harnessConfigured: false, // whether this server can reach a harness launcher
  // Projects: each is a repository folder with its own tickets. The board shows one at a time.
  projects: { current: '', projects_dir: null, projects: [] },
  projectsText: '',
  // Files chosen for a ticket that does not exist yet; they are uploaded when it is created.
  pendingFiles: [],
  // The side panel: null when closed, { id: null } for a new item, otherwise
  // { id, detail, loaded } where `loaded` holds the field values last shown.
  open: null,
  // Whose pipeline the editor shows: the one shared by all projects, or the current project's own.
  pipelineScope: 'shared',
  pipelineProject: '', // the project the editor was opened for
  savedLlmUrl: '', // the saved local LLM address the settings dialog currently shows
  // What the log sheet shows: null for the live harness container, or { itemId, run } for a stored run.
  logSource: null,
  // The panel at the left: how wide it is and whether it is minimised (projects.js reads what this browser kept).
  sidebarLayout: storedLayout(),
  // The one menu or popover that is open, and the toolbar button it hangs under (none for a right-click).
  floating: null,
  floatingOpener: null,
  inspectorSize: INSPECTOR.initial, // how wide the inspector is (inspector.js reads what this browser kept)
};
