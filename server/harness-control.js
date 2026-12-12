// The harness control: what the routes and the startup use to look after the harness containers. It is put
// together here from its parts: the stored settings and their view (harness-settings.js), the supervisor
// (harness-supervisor.js) and the delivery of finished work (harness-delivery.js).
import { detectLlm, postNotification } from './clients.js';
import { createDelivery } from './harness-delivery.js';
import { createHarnessConfig, createHarnessSettings } from './harness-settings.js';
import { createSupervisor } from './harness-supervisor.js';
import { HttpError } from './validation.js';

/**
 * Supervises the Aider harness containers through the launcher. `tick()`
 * refreshes their state and, with auto-start on, starts one for every ticket
 * there is room for: the next pipeline step of a ticket that is under way, or
 * a ticket from To Do. A harness container does one pipeline step of one
 * ticket and exits, so working through To Do is this loop starting a fresh
 * container per step. By default one ticket is worked on at a time; the
 * setting `max_parallel` allows several, each in a container of its own (a
 * "slot" of the launcher). It also keeps the harness settings the human edits
 * in the board and hands them to the launcher at each start. Without a
 * launcher (`launcher` is undefined) the feature is off and the actions
 * answer 409.
 */
export function createHarnessControl({ db, token, launcher, now = Date.now, detect = detectLlm, localhostAlias = '', defaultLlmUrl = '', notifier = postNotification, githubApi = 'https://api.github.com' }) {
  function assertConfigured() {
    if (!launcher) throw new HttpError(409, 'The harness is not available: this server runs without a launcher (LAUNCHER_URL is not set). Start BotTheBuilder with docker compose to use it.');
  }

  const { loadConfig, configFor, sharedProjectSettings, currentProject } = createHarnessConfig({ db, defaultLlmUrl });
  // The supervisor looks at GitHub at every tick, and the delivery needs what the launcher last said, which the
  // supervisor keeps. So the supervisor is handed the look at GitHub as a function that finds it when it is called.
  const supervisor = createSupervisor({ db, token, launcher, now, detect, localhostAlias, notifier, loadConfig, configFor, currentProject, assertConfigured, syncPulls: () => syncPulls() });
  const { notify, testNotification, forget, view, tick, start, stop, logs, setAutoStart, inTurn, reachable, refresh, checkLlm, llmView, launcherStatus, clearRefusal, heardFolders } = supervisor;
  const { publish, publishLater, mergePull, syncPulls, importIssues, deliveryFor, mergesOnDone, deliver, changes } = createDelivery({ db, launcher, now, githubApi, loadConfig, configFor, assertConfigured, launcherStatus });
  const { getConfig, setConfig, createRepo, projects, assertProject } = createHarnessSettings({ db, launcher, loadConfig, currentProject, assertConfigured, reachable, refresh, checkLlm, llmView, launcherStatus, clearRefusal, heardFolders });

  // Whether a ticket may be started on work that is still in Review (the setting; db/items.js acts on it).
  const buildsOnReview = () => loadConfig().build_on_review === true;

  // Asked for from outside (after a pull request was opened), the look at GitHub takes its turn like a tick: both
  // act on what they find.
  const syncPullsInTurn = (options) => inTurn(() => syncPulls(options));

  return { publish, publishLater, mergePull, syncPulls: syncPullsInTurn, importIssues, deliveryFor, notify, testNotification, forget, view, tick, start, stop, logs, setAutoStart, getConfig, setConfig, createRepo, currentProject, projects, assertProject, sharedProjectSettings, mergesOnDone, buildsOnReview, deliver, changes };
}
