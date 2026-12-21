/**
 * The OpenAI chat model for the Next.js app and Node scripts — the twin of
 * supabase/functions/_shared/openai-model.ts (Edge Functions can't import from
 * src/, so the two copies must change together).
 *
 * gpt-6-luna replaces gpt-4o / gpt-4o-mini (shut off 2027-01-14). It is a
 * reasoning model; on Chat Completions (verified with live calls 2026-12-21):
 *   - `max_tokens` is rejected → `max_completion_tokens`.
 *   - `temperature` is accepted only with reasoning_effort "none".
 *   - response_format json_object works.
 * Override with the OPENAI_MODEL env var (optional).
 */
import type OpenAI from 'openai';

export const DEFAULT_OPENAI_MODEL = 'gpt-6-luna';

export function getOpenAIModel(): string {
  return (process.env.OPENAI_MODEL ?? '').trim() || DEFAULT_OPENAI_MODEL;
}

export type ReasoningEffort = 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** Pre-reasoning chat models (gpt-4o etc.): no reasoning_effort, free temperature. */
export function isReasoningModel(model: string): boolean {
  return !/^(gpt-4|gpt-3\.5)/.test(model);
}

export interface OpenAIChatParams {
  model: string;
  max_completion_tokens?: number;
  temperature?: number;
  reasoning_effort?: OpenAI.ReasoningEffort;
}

/**
 * Model + limit/sampling params for `chat.completions.create`. Spread it in.
 * Temperature is sent only where the model accepts it.
 */
export function openAIChatParams(opts: {
  reasoningEffort: ReasoningEffort;
  maxTokens?: number;
  temperature?: number;
  model?: string;
}): OpenAIChatParams {
  const model = opts.model ?? getOpenAIModel();
  const reasoning = isReasoningModel(model);
  const params: OpenAIChatParams = { model };
  if (opts.maxTokens !== undefined) params.max_completion_tokens = opts.maxTokens;
  if (reasoning) {
    // The installed SDK (openai 4.x) types reasoning_effort as low|medium|high;
    // the API also takes "none" etc., and the SDK passes the value through.
    params.reasoning_effort = opts.reasoningEffort as unknown as OpenAI.ReasoningEffort;
  }
  if (opts.temperature !== undefined && (!reasoning || opts.reasoningEffort === 'none')) {
    params.temperature = opts.temperature;
  }
  return params;
}

/**
 * Unwraps strings that are bold end to end ("**One sentence.**" → "One sentence.").
 * gpt-6-luna takes the Decoded templates' "One bold sentence" literally; gpt-4o
 * never did, and the report viewer renders `tldr` as plain text. Inline bold in
 * longer markdown is left alone.
 */
export function stripBoldMarkers<T>(value: T): T {
  if (typeof value === 'string') {
    const m = /^\s*\*\*([^*][\s\S]*?)\*\*\s*$/.exec(value);
    return (m && !m[1].includes('**') ? m[1] : value) as T;
  }
  if (Array.isArray(value)) return value.map(stripBoldMarkers) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, stripBoldMarkers(v)]),
    ) as T;
  }
  return value;
}
