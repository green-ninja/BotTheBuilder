// What a pipeline step can be given as its model, and what to tell the human
// about the choice. It depends on the coding tool the step is done with and
// on how the harness is set up, so that the editor can offer a list instead
// of an empty field. No DOM here, so that node:test can test it.

/** The value of the choice "another model", which opens a field to type a name into. */
export const OTHER_MODEL = '__other__';

// The short names Aider knows for the models of a provider, by the API key that provider needs.
const AIDER_SHORT_NAMES = {
  ANTHROPIC_API_KEY: { provider: 'Anthropic', models: ['sonnet', 'opus', 'haiku'] },
  OPENAI_API_KEY: { provider: 'OpenAI', models: ['4o'] },
  GEMINI_API_KEY: { provider: 'Google Gemini', models: ['gemini', 'flash'] },
  DEEPSEEK_API_KEY: { provider: 'DeepSeek', models: ['deepseek', 'r1'] },
};
// The short names Claude Code takes for Anthropic's models.
const CLAUDE_SHORT_NAMES = ['sonnet', 'opus', 'haiku'];

/**
 * The model choices for one step. `step` is { tool, model } as the editor has
 * them ('' = as in Settings), `config` the harness settings (GET
 * /api/harness/config, or null if they could not be read) and `used` the
 * model names used elsewhere with the same tool (other steps, earlier runs).
 *
 * Returns:
 *   tool      the coding tool the step is done with, the setting applied
 *   inherited the model "as in Settings" stands for right now ('' if none)
 *   groups    [{ label, models: [{ name, note }] }]: the lists to choose from
 *   names     every name in those lists
 *   hint      a sentence or two on what belongs here
 *   warning   something that will not work as it stands, or ''
 */
export function modelChoices(step, config, used = []) {
  const settings = config ?? {};
  const tool = step.tool || settings.tool || 'aider';
  const stored = new Set([...(settings.variables ?? []).map((variable) => variable.name), ...(settings.env_names ?? [])]);
  const llm = settings.llm ?? null;
  const local = tool === 'aider' && Boolean(settings.llm_url);
  const groups = [];
  let inherited = settings.model ?? '';
  let hint = '';
  let warning = '';

  if (local) {
    // A model on the human's own LLM server: only that server's models can be meant.
    const offered = llm?.models ?? [];
    inherited = llm?.model ?? settings.llm_model ?? '';
    if (offered.length > 0) {
      groups.push({
        label: `On your LLM server (${settings.llm_url})`,
        // What the server says about images is known for the model in use only.
        models: offered.map((name) => ({ name, note: name === inherited ? (llm.vision === true ? 'the one in use now, accepts images' : 'the one in use now') : '' })),
      });
    }
    if (llm?.error) hint = `${llm.error} Its models cannot be listed right now; you can still type a name under "Another model".`;
    else if (offered.length <= 1) hint = 'Your LLM server offers one model, so there is nothing to choose between: every step uses it. Load more models on the server to pick a different one for a step.';
    else hint = `Your LLM server offers ${offered.length} models. Pick the one this step should use; the others keep the one from Settings.`;
    if (step.model && offered.length > 0 && !offered.includes(step.model)) warning = `"${step.model}" is not among the models your LLM server offers right now. The step will fail unless the server has it when the step runs.`;
  } else if (tool === 'claude') {
    // Claude Code does not use a local LLM server; with one set up, it has no model from Settings to fall back on.
    if (settings.llm_url) inherited = '';
    groups.push({ label: 'Short names Claude Code knows', models: CLAUDE_SHORT_NAMES.map((name) => ({ name, note: '' })) });
    hint = 'Claude Code takes the names of Anthropic\'s models: one of the short names, or a full model name under "Another model".';
    if (!stored.has('ANTHROPIC_API_KEY') && !stored.has('ANTHROPIC_AUTH_TOKEN')) warning = 'No ANTHROPIC_API_KEY is stored in Settings. Claude Code needs one.';
  } else if (tool === 'custom') {
    hint = 'The name is handed to your agent command as $HARNESS_STEP_MODEL. What it means is up to that command.';
  } else {
    // Aider with a hosted model: the short names of the providers a key is stored for; of all of them if none is.
    const mine = Object.entries(AIDER_SHORT_NAMES).filter(([key]) => stored.has(key));
    for (const [key, { provider, models }] of mine.length > 0 ? mine : Object.entries(AIDER_SHORT_NAMES)) {
      groups.push({ label: mine.length > 0 ? `${provider} (you have ${key})` : `${provider} (needs ${key} in Settings)`, models: models.map((name) => ({ name, note: '' })) });
    }
    hint = 'A short name stands for a model of that provider as the Aider in the harness knows it. Any other name Aider understands goes under "Another model", written provider/model, for example openrouter/anthropic/claude-sonnet-4. The provider\'s API key has to be stored in Settings.';
    if (!inherited && !step.model) warning = 'No model is set in Settings, so this step has none. Choose one here, or set the model in Settings.';
  }

  // What the human used with this tool before is worth offering again.
  const listed = new Set(groups.flatMap((group) => group.models.map((model) => model.name)));
  const before = [...new Set(used)].filter((name) => name && !listed.has(name) && name !== inherited);
  if (!local && before.length > 0) groups.push({ label: 'Used here before', models: before.map((name) => ({ name, note: '' })) });

  return { tool, inherited, groups, names: groups.flatMap((group) => group.models.map((model) => model.name)), hint, warning };
}
