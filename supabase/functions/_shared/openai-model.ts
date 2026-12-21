/**
 * The one place that names the OpenAI chat model, and the one place that knows
 * which Chat Completions parameters that model accepts.
 *
 * 🔥 Why this module exists. gpt-4o / gpt-4o-mini / gpt-4.1(-mini) shut off on
 * 2027-01-14, and the model name was hard-coded at ~20 call sites, each with its
 * own copy of `max_tokens` + `temperature`. gpt-6-luna is a reasoning model and
 * rejects both of those as written, so every copy had to change anyway. Moving
 * them here makes the next migration a one-line change (or no change at all:
 * set the OPENAI_MODEL secret).
 *
 * What gpt-6-luna accepts on /v1/chat/completions — verified with live calls on
 * 2026-12-21, because the model page doesn't say:
 *   - `max_tokens`            → rejected. Use `max_completion_tokens`.
 *   - `temperature` / `top_p` → accepted ONLY with reasoning_effort "none";
 *                               any other effort rejects a non-default value.
 *   - response_format json_object and json_schema → accepted.
 *   - function tools          → only with reasoning_effort "none".
 *   - reasoning_effort        → none | low | medium | high | xhigh | max
 *                               (default medium). Reasoning tokens are billed as
 *                               output AND count against max_completion_tokens.
 *
 * `openAIChatParams()` encodes those rules, so a caller states what it wants
 * (cap, temperature, effort) and gets a body the model will take. If
 * OPENAI_MODEL is pointed back at a non-reasoning model (gpt-4o etc.), it drops
 * `reasoning_effort` and keeps `temperature`, so the override stays usable as a
 * rollback.
 */

import type { LlmUsage } from "./llm-cost.ts";

/** Change this line for the next model migration. */
export const DEFAULT_OPENAI_MODEL = "gpt-6-luna";

/** The model every OpenAI chat call uses. Optional override: the OPENAI_MODEL secret. */
export const OPENAI_MODEL: string =
  (Deno.env.get("OPENAI_MODEL") ?? "").trim() || DEFAULT_OPENAI_MODEL;

export const OPENAI_CHAT_URL = "https://api.openai.com/v1/chat/completions";

export type ReasoningEffort = "none" | "low" | "medium" | "high" | "xhigh" | "max";

/**
 * Pre-reasoning chat models: no `reasoning_effort`, free `temperature`.
 * Anything else is treated as a reasoning model.
 */
export function isReasoningModel(model: string): boolean {
  return !/^(gpt-4|gpt-3\.5)/.test(model);
}

/**
 * Model + sampling/limit parameters for a Chat Completions body. Spread it in:
 *   body: JSON.stringify({ ...openAIChatParams({ ... }), messages, response_format })
 *
 * - `maxTokens` → `max_completion_tokens` (accepted by gpt-4o too). With an
 *   effort above "none", reasoning tokens come out of this cap — size it for
 *   reasoning + visible output, or an answer arrives truncated or empty.
 * - `temperature` is sent only where the model accepts it (effort "none", or a
 *   non-reasoning model). Above "none" it is dropped and the model runs at its
 *   fixed default of 1.
 */
export function openAIChatParams(opts: {
  reasoningEffort: ReasoningEffort;
  maxTokens?: number;
  temperature?: number;
  model?: string;
}): Record<string, unknown> {
  const model = opts.model ?? OPENAI_MODEL;
  const reasoning = isReasoningModel(model);
  const params: Record<string, unknown> = { model };
  if (opts.maxTokens !== undefined) params.max_completion_tokens = opts.maxTokens;
  if (reasoning) params.reasoning_effort = opts.reasoningEffort;
  if (opts.temperature !== undefined && (!reasoning || opts.reasoningEffort === "none")) {
    params.temperature = opts.temperature;
  }
  return params;
}

/**
 * OpenAI `usage` → the LlmUsage shape `priceLlmCall` / `logLlmCost` take.
 *
 * OpenAI's prompt_tokens INCLUDES cached tokens; LlmUsage (Anthropic's shape)
 * keeps them separate, so they are split out here and price at the cached rate
 * (0.1x input — exactly gpt-6-luna's $0.01 vs $0.10). `logLlmCost` adds them
 * back into `tokens_in`, so the logged total is unchanged.
 */
export function openAIUsage(usage: Record<string, unknown> | null | undefined): LlmUsage {
  const u = (usage ?? {}) as {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };
  const prompt = u.prompt_tokens ?? 0;
  const cached = Math.min(u.prompt_tokens_details?.cached_tokens ?? 0, prompt);
  return {
    input_tokens: prompt - cached,
    output_tokens: u.completion_tokens ?? 0,
    ...(cached ? { cache_read_input_tokens: cached } : {}),
  };
}

/**
 * Unwraps any string in a parsed JSON value that is bold from end to end
 * (`"**One sentence.**"` → `"One sentence."`). Inline bold inside longer text
 * is left alone — fields like `content_markdown` use it on purpose.
 *
 * Why: the Decoded templates ask for "One bold sentence" in `tldr`. gpt-4o
 * read that as "punchy"; gpt-6-luna (and gpt-6.1-terra) read it literally and
 * wrap the sentence in `**`, which the report viewer renders as literal
 * asterisks (side-by-side, 2026-12-21: 24/24 new-model sections, 0/6 gpt-4o).
 * The viewer already styles `tldr` as bold, so stripping restores gpt-4o's
 * output shape without touching the prompts.
 */
export function stripBoldMarkers<T>(value: T): T {
  if (typeof value === "string") {
    const m = /^\s*\*\*([^*][\s\S]*?)\*\*\s*$/.exec(value);
    // Only a single bold run: "**a** and **b**" is inline markdown, not a wrapper.
    return (m && !m[1].includes("**") ? m[1] : value) as T;
  }
  if (Array.isArray(value)) return value.map(stripBoldMarkers) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, stripBoldMarkers(v)]),
    ) as T;
  }
  return value;
}
