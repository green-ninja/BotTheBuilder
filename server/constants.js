// The limits and other fixed values of the server. They are kept in one place because most are used by more than
// one of the files in this folder.
import { join } from 'node:path';

// The folder of the repository: openapi.json, AGENT_API.md and public/ are found from here.
export const ROOT = join(import.meta.dirname, '..');

export const MAX_TITLE = 200;
export const MAX_TEXT = 100_000;
export const MAX_AGENT_NAME = 64;
export const MAX_IMPORT_ROWS = 1000;
export const HARNESS_TICK_MS = 3000; // how often the harness is checked and, if needed, started
export const AUTO_START_GAP_MS = 5_000; // never auto-start more often than this
export const LLM_CHECK_MS = 15_000; // how long a detected local LLM is trusted before it is probed again
export const LLM_PROBE_TIMEOUT_MS = 4_000;
export const RUN_LOG_LINES = 5000; // how much of a harness run's output is kept with the ticket
export const RUN_LOG_CHARS = 200_000;
export const IMPORT_COLUMNS = ['title', 'description', 'acceptance_criteria', 'priority'];
export const MAX_BLOCKERS = 20; // how many other items one item may wait for
export const MAX_SUGGESTIONS_PER_ITEM = 5; // undecided follow-up suggestions one item may have at a time
export const MAX_SUGGESTION_TEXT = 5000;
export const MAX_NOTES = 50; // notes on the lines of one item's changes
export const MAX_NOTE = 2000;
export const MAX_LESSON = 500; // a lesson is a rule in a sentence or two
export const MAX_DIGEST = 20000; // the summary that stands in for the older comments of a long conversation
// The settings for long tickets, in characters: from when a conversation is summarised, and how much of a diff is read at once.
export const MIN_PROMPT_CHARS = 4000;
export const MAX_PROMPT_CHARS = 400000;
export const MAX_DIFF_PARTS = 40;
export const MAX_LESSONS = 30; // lessons in force per project: all of them go into every prompt
export const MAX_PENDING_LESSONS_PER_ITEM = 3;
export const MAX_ATTACHMENTS = 10; // files per item
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
export const MAX_ATTACHMENT_NAME = 120;
export const MAX_SCREENSHOTS = 8; // pictures the harness may attach to one item
export const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;
export const MAX_JSON_BYTES = 1024 * 1024; // a request body that is JSON: every route but the two that take a file
export const MAX_SHOT_URLS = 5; // pages one screenshot step may take a picture of
export const DAY_MS = 24 * 60 * 60 * 1000;
// How long the harness waits before it tries a step again that failed because the model provider had trouble:
// after the first such failure, the second, and so on.
export const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000];
export const MAX_RETRY_LIMIT = RETRY_DELAYS_MS.length;
export const TRANSIENT_EXIT = 3; // the exit code with which harness.py says "this may pass"
export const CONFIG_EXIT = 2; // and "the setup is wrong", which no other ticket would survive either
export const BREAKER_RUNS = 3; // this many failed runs in a row stop everything: something is wrong beyond one ticket
// A harness container that is still up after this many time limits, and this much more, is taken to hang.
// harness.py ends each call of a coding tool or a command after one time limit, and a step may need a few calls
// (a long diff is read in parts, a summary is written first), so no working step comes near it.
export const WATCHDOG_LIMITS = 3;
export const WATCHDOG_GRACE_MS = 10 * 60_000;
// What the human can be told about through the notification address.
export const NOTIFY_EVENTS = ['question', 'review', 'hold', 'stopped'];
export const NOTIFY_TIMEOUT_MS = 5000;
export const GITHUB_POLL_MS = 60_000; // how often GitHub is asked about the open pull requests
export const GITHUB_TIMEOUT_MS = 15_000;
export const DELIVERIES = ['merge', 'pr']; // how approved work is delivered: merged in the local repository, or as a pull request on GitHub
export const MAX_BUDGET_USD = 1_000_000;
export const MAX_TOKENS = 1e12;

// Everything the page needs comes from this origin; nothing inline is allowed
// on the board, so ticket text can never turn into running script.
// blob: lets the page preview an image or video the human has chosen but not uploaded yet.
export const CSP = "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
// An attachment opened on its own is a picture or a film and nothing else.
export const ATTACHMENT_CSP = "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'";
// /docs is a single self-contained file, so it needs its inline script and style.
export const DOCS_CSP = "default-src 'none'; connect-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; frame-ancestors 'none'";

// What a model step is done with. aider: the model proposes changes and Aider applies them, in one go.
// claude: Claude Code, which works on its own (reads files, runs commands, tries again) until it is done.
// custom: an agent command set on the host (HARNESS_AGENT_CMD), for any other tool.
export const TOOLS = ['aider', 'claude', 'custom'];
export const MODEL_NAME = /^[\w.:/@-]*$/;
