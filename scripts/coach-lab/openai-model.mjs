/**
 * The coach-lab's view of the production OpenAI model — keep in step with
 * supabase/functions/_shared/openai-model.ts (that file is TypeScript for Deno
 * and can't be imported from these .mjs scripts).
 *
 * The lab's "openai" option exists to test what production runs, so it reads
 * the same OPENAI_MODEL override and sends the same params as the coach's
 * OpenAI primary in _shared/anthropic.ts: reasoning_effort "none" and
 * max_completion_tokens (gpt-6-luna rejects max_tokens).
 */
export const DEFAULT_OPENAI_MODEL = "gpt-6-luna";
export const OPENAI_MODEL = (process.env.OPENAI_MODEL ?? "").trim() || DEFAULT_OPENAI_MODEL;

/** Same reasoning effort as the deployed coach (COACH_REASONING_EFFORT). */
export const COACH_REASONING_EFFORT = "none";

export function isReasoningModel(model) {
  return !/^(gpt-4|gpt-3\.5)/.test(model);
}

/** { model, max_completion_tokens, reasoning_effort? , temperature? } for a chat body. */
export function openAIChatParams({ model = OPENAI_MODEL, maxTokens, reasoningEffort = COACH_REASONING_EFFORT, temperature } = {}) {
  const reasoning = isReasoningModel(model);
  const p = { model };
  if (maxTokens !== undefined) p.max_completion_tokens = maxTokens;
  if (reasoning) p.reasoning_effort = reasoningEffort;
  if (temperature !== undefined && (!reasoning || reasoningEffort === "none")) p.temperature = temperature;
  return p;
}
