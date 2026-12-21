/**
 * LLM client for Edge Functions.
 * Primary: OpenAI — OPENAI_MODEL from _shared/openai-model.ts (gpt-6-luna,
 *   $0.10/$0.50 per MTok), run at reasoning_effort "none".
 * Fallback: Claude Sonnet (reliability / complex tool calls).
 *
 * Public API is unchanged so all callers (coach, channel-router, crons, etc.)
 * keep working without modification:
 *   callClaude()          — batch call, returns AnthropicResponse shape
 *   callClaudeStreaming() — streaming call, returns Anthropic-format SSE
 *   extractText()
 *   calculateCost()
 *
 * Internally, the OpenAI model is called first. On any error (network, quota, 5xx),
 * Claude Sonnet is used as the fallback. Tool definitions are translated
 * between Anthropic and OpenAI formats transparently.
 */

import { logLlmCost, priceLlmCall } from "./llm-cost.ts";
import { OPENAI_CHAT_URL, OPENAI_MODEL, openAIChatParams, type ReasoningEffort } from "./openai-model.ts";
import type { createSupabaseClient } from "./supabase.ts";

// ─── MODELS ──────────────────────────────────────────────────────────────

const CLAUDE_MODEL = "claude-sonnet-4-6";

/**
 * Cost attribution for a call. Optional on every entry point, because a few
 * callers (channel-router, the report generators) already write their own
 * `cost_tracking` row and passing this too would double-count them.
 *
 * "Optional" is not "forgettable": scripts/check-cost-logging.mjs fails the
 * gate when a module reaches an LLM and neither passes this nor logs for
 * itself. That check is the actual guarantee — this parameter is just the
 * cheap way to satisfy it.
 */
export interface CostContext {
  supabase: ReturnType<typeof createSupabaseClient>;
  userId?: string | null;
  purpose: string;
  metadata?: Record<string, unknown>;
}

/** Logs whichever model actually served the call — GPT primary or Claude fallback. */
async function maybeLogCost(cost: CostContext | undefined, res: AnthropicResponse): Promise<void> {
  if (!cost) return;
  await logLlmCost(cost.supabase, {
    userId: cost.userId ?? null,
    purpose: cost.purpose,
    model: res.model || (res._fallback ? CLAUDE_MODEL : OPENAI_MODEL),
    usage: res.usage,
    metadata: cost.metadata,
  });
}

const OPENAI_API_URL = OPENAI_CHAT_URL;

/**
 * Reasoning effort for the coach's OpenAI primary. Must be "none": the coach
 * sends function tools (search_facts etc.), and gpt-6-luna on Chat Completions
 * only accepts function tools with reasoning_effort "none". It is also what
 * keeps streaming time-to-first-token close to gpt-4o-mini's — any higher
 * effort reasons silently before the first visible token.
 */
const COACH_REASONING_EFFORT: ReasoningEffort = "none";
const ANTHROPIC_API_URL = "https://api.anthropic.com/v1/messages";

const DEFAULT_MAX_TOKENS = 1024;
const REQUEST_TIMEOUT_MS = 30_000;

// ─── PUBLIC TYPES (unchanged — callers depend on these) ──────────────────

export interface AnthropicMessage {
  role: "user" | "assistant";
  content: string;
}

export interface AnthropicTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export interface AnthropicResponse {
  id: string;
  content: Array<{
    type: "text" | "tool_use";
    text?: string;
    id?: string;
    name?: string;
    input?: Record<string, unknown>;
  }>;
  model: string;
  stop_reason: string;
  usage: {
    input_tokens: number;
    output_tokens: number;
    /**
     * Prompt-cache accounting. Anthropic subtracts a cached prefix from
     * `input_tokens` and reports it here instead. So a caller that keeps
     * summing `input_tokens` alone after caching is switched on records a
     * spend drop far bigger than the real one, because most of the prompt
     * stopped being counted anywhere. `calculateCost` prices all three
     * buckets; keep passing all three.
     */
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
  };
  _fallback?: boolean;
}

// ─── FORMAT TRANSLATORS ───────────────────────────────────────────────────

function toOpenAITools(tools: AnthropicTool[]) {
  return tools.map((t) => ({
    type: "function" as const,
    function: { name: t.name, description: t.description, parameters: t.input_schema },
  }));
}

function toOpenAIMessages(system: string, messages: AnthropicMessage[]) {
  return [
    { role: "system" as const, content: system },
    ...messages.map((m) => ({
      role: m.role === "assistant" ? ("assistant" as const) : ("user" as const),
      content: m.content,
    })),
  ];
}

function openAIBatchToAnthropic(data: Record<string, unknown>): AnthropicResponse {
  const choice = (data.choices as Array<Record<string, unknown>>)[0];
  const msg = choice.message as Record<string, unknown>;
  const usage = data.usage as Record<string, number> | undefined;

  const content: AnthropicResponse["content"] = [];

  if (msg.content) {
    content.push({ type: "text", text: msg.content as string });
  }

  // Map OpenAI tool_calls → Anthropic tool_use blocks
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls as Array<Record<string, unknown>>) {
      const fn = tc.function as Record<string, unknown>;
      let parsedInput: Record<string, unknown> = {};
      try { parsedInput = JSON.parse(fn.arguments as string); } catch { /* keep empty */ }
      content.push({
        type: "tool_use",
        id: tc.id as string,
        name: fn.name as string,
        input: parsedInput,
      });
    }
  }

  const finishReason = choice.finish_reason as string;
  const stopReason =
    finishReason === "tool_calls" ? "tool_use" :
    finishReason === "stop" ? "end_turn" :
    finishReason ?? "end_turn";

  return {
    id: data.id as string || "openai-" + crypto.randomUUID(),
    content,
    model: OPENAI_MODEL,
    stop_reason: stopReason,
    usage: {
      input_tokens: usage?.prompt_tokens ?? 0,
      output_tokens: usage?.completion_tokens ?? 0,
    },
  };
}

// ─── BATCH: OPENAI PRIMARY ────────────────────────────────────────────────

/**
 * Sends a prompt and returns a full response (batch mode).
 * OpenAI (OPENAI_MODEL) first; falls back to Claude on any failure.
 */
export async function callClaude(opts: {
  system: string;
  /**
   * A byte-exact leading slice of `system` that is stable across calls, sent as
   * an Anthropic prompt-cache block. Ignored on the OpenAI path (OpenAI caches
   * automatically) and ignored entirely if it is not actually a prefix.
   */
  systemPrefix?: string;
  messages: AnthropicMessage[];
  tools?: AnthropicTool[];
  maxTokens?: number;
  /**
   * Skip the OpenAI primary and go straight to Claude, mirroring
   * `callClaudeStreaming`'s option of the same name. Added for the integration
   * coach's regeneration call (I3.4): a regenerated draft has to come from the
   * same model that produced the first one, or the rewrite arrives in a
   * different voice than the conversation — and this pack's whole register is
   * the thing being protected. Defaults to false, so every existing caller
   * keeps the OpenAI-primary behaviour.
   */
  forceClaude?: boolean;
  /** See `CostContext`. When passed, this call is written to `cost_tracking`. */
  cost?: CostContext;
}): Promise<AnthropicResponse> {
  const openaiKey = Deno.env.get("OPENAI_API_KEY");

  if (opts.forceClaude) {
    const r = await callClaudeDirectly(opts);
    await maybeLogCost(opts.cost, r);
    return r;
  }

  if (!openaiKey) {
    console.warn("[llm] OPENAI_API_KEY not set — using Claude directly");
    const r = await callClaudeDirectly(opts);
    await maybeLogCost(opts.cost, r);
    return r;
  }

  const body: Record<string, unknown> = {
    ...openAIChatParams({
      reasoningEffort: COACH_REASONING_EFFORT,
      maxTokens: opts.maxTokens ?? DEFAULT_MAX_TOKENS,
    }),
    messages: toOpenAIMessages(opts.system, opts.messages),
  };
  if (opts.tools?.length) body.tools = toOpenAITools(opts.tools);

  try {
    const response = await fetch(OPENAI_API_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${openaiKey}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
      const err = await response.text();
      console.warn(`[llm] OpenAI (${OPENAI_MODEL}) batch error (${response.status}), falling back to Claude: ${err.slice(0, 200)}`);
      const r = await callClaudeDirectly(opts);
      await maybeLogCost(opts.cost, r);
      return r;
    }

    const ok = openAIBatchToAnthropic(await response.json());
    await maybeLogCost(opts.cost, ok);
    return ok;
  } catch (error) {
    const err = error as Error;
    if (err.name === "TimeoutError" || err.name === "AbortError" || err.message.includes("fetch failed")) {
      console.warn(`[llm] OpenAI (${OPENAI_MODEL}) unreachable (${err.name}), falling back to Claude`);
      const r = await callClaudeDirectly(opts);
      await maybeLogCost(opts.cost, r);
      return r;
    }
    throw error;
  }
}

// ─── STREAMING: OPENAI PRIMARY ────────────────────────────────────────────

/**
 * Streams a response via OpenAI (OPENAI_MODEL) and returns a Response with Anthropic-format SSE.
 * The SSE format matches Anthropic's exactly so coach/index.ts requires no changes.
 * Falls back to Claude streaming on OpenAI failure.
 */
export async function callClaudeStreaming(opts: {
  system: string;
  /** See `callClaude` — a stable leading slice of `system`, cached on the Claude path. */
  systemPrefix?: string;
  messages: AnthropicMessage[];
  tools?: AnthropicTool[];
  maxTokens?: number;
  // E14: when true, go straight to Claude (claude-sonnet-4-6) and skip the OpenAI
  // primary. The Relatti relationship coach uses this — lab-tested, gpt-4o-mini
  // produced templated replies and missed safety cues a small model shouldn't.
  forceClaude?: boolean;
}): Promise<Response> {
  const openaiKey = Deno.env.get("OPENAI_API_KEY");

  if (opts.forceClaude) {
    console.log("[llm] forceClaude — using Claude streaming directly");
    return await callClaudeStreamingDirectly(opts);
  }

  if (!openaiKey) {
    console.warn("[llm] OPENAI_API_KEY not set — using Claude streaming directly");
    return await callClaudeStreamingDirectly(opts);
  }

  const body: Record<string, unknown> = {
    ...openAIChatParams({
      reasoningEffort: COACH_REASONING_EFFORT,
      maxTokens: opts.maxTokens ?? DEFAULT_MAX_TOKENS,
    }),
    messages: toOpenAIMessages(opts.system, opts.messages),
    stream: true,
    stream_options: { include_usage: true },
  };
  if (opts.tools?.length) {
    body.tools = toOpenAITools(opts.tools);
    body.tool_choice = "auto";
  }

  try {
    const response = await fetch(OPENAI_API_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${openaiKey}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
      const err = await response.text();
      console.warn(`[llm] OpenAI (${OPENAI_MODEL}) streaming error (${response.status}), falling back to Claude: ${err.slice(0, 200)}`);
      return await callClaudeStreamingDirectly(opts);
    }

    return transformOpenAIStreamToAnthropicSSE(response);
  } catch (error) {
    const err = error as Error;
    if (err.name === "TimeoutError" || err.name === "AbortError" || err.message.includes("fetch failed")) {
      console.warn(`[llm] OpenAI (${OPENAI_MODEL}) streaming unreachable (${err.name}), falling back to Claude`);
      return await callClaudeStreamingDirectly(opts);
    }
    throw error;
  }
}

// ─── STREAM TRANSFORMER: OpenAI SSE → Anthropic SSE ─────────────────────
//
// OpenAI streaming uses delta.content for text and delta.tool_calls[] for
// tool calls. We translate on the fly to Anthropic's event schema so the
// coach/index.ts stream parser doesn't need to change.

function transformOpenAIStreamToAnthropicSSE(openAIResponse: Response): Response {
  const enc = new TextEncoder();

  function sse(event: string, data: unknown): Uint8Array {
    return enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();

  // Process asynchronously — response streams back to the client in parallel
  (async () => {
    try {
      // Emit message_start immediately so the client knows which model was used
      await writer.write(sse("message_start", {
        type: "message_start",
        message: {
          id: "openai-" + crypto.randomUUID(),
          type: "message",
          role: "assistant",
          content: [],
          model: OPENAI_MODEL,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      }));

      const reader = openAIResponse.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      // Track state across chunks
      let textBlockOpen = false;
      // tool_calls accumulate across chunks; keyed by index
      const toolCallsById: Map<number, { id: string; name: string; arguments: string }> = new Map();
      let openToolBlockIndex: number | null = null; // Anthropic block index for current tool
      let anthropicBlockIndex = 0;
      let outputTokens = 0;
      let inputTokens = 0;
      let stopReason = "end_turn";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const raw = line.slice(6).trim();
          if (raw === "[DONE]") continue;

          let chunk: Record<string, unknown>;
          try { chunk = JSON.parse(raw); } catch { continue; }

          // Usage comes in the final chunk when stream_options.include_usage = true
          const usage = chunk.usage as Record<string, number> | undefined;
          if (usage) {
            inputTokens = usage.prompt_tokens ?? 0;
            outputTokens = usage.completion_tokens ?? 0;
          }

          const choices = chunk.choices as Array<Record<string, unknown>> | undefined;
          if (!choices?.length) continue;

          const choice = choices[0];
          const delta = choice.delta as Record<string, unknown> | undefined;
          const finishReason = choice.finish_reason as string | null;

          if (delta?.content) {
            const text = delta.content as string;

            if (!textBlockOpen) {
              await writer.write(sse("content_block_start", {
                type: "content_block_start",
                index: anthropicBlockIndex,
                content_block: { type: "text", text: "" },
              }));
              textBlockOpen = true;
            }

            await writer.write(sse("content_block_delta", {
              type: "content_block_delta",
              index: anthropicBlockIndex,
              delta: { type: "text_delta", text },
            }));
          }

          // Accumulate tool call deltas
          if (Array.isArray(delta?.tool_calls)) {
            for (const tc of delta!.tool_calls as Array<Record<string, unknown>>) {
              const tcIndex = tc.index as number;
              const fn = tc.function as Record<string, unknown> | undefined;

              if (!toolCallsById.has(tcIndex)) {
                // First delta for this tool — close text block if open
                if (textBlockOpen) {
                  await writer.write(sse("content_block_stop", {
                    type: "content_block_stop", index: anthropicBlockIndex,
                  }));
                  textBlockOpen = false;
                  anthropicBlockIndex++;
                }

                const toolName = (fn?.name as string) ?? "";
                const toolId = (tc.id as string) ?? ("tool_" + tcIndex);
                toolCallsById.set(tcIndex, { id: toolId, name: toolName, arguments: "" });
                openToolBlockIndex = anthropicBlockIndex;

                await writer.write(sse("content_block_start", {
                  type: "content_block_start",
                  index: anthropicBlockIndex,
                  content_block: { type: "tool_use", id: toolId, name: toolName, input: {} },
                }));
              }

              if (fn?.arguments) {
                const tool = toolCallsById.get(tcIndex)!;
                tool.arguments += fn.arguments as string;

                await writer.write(sse("content_block_delta", {
                  type: "content_block_delta",
                  index: openToolBlockIndex ?? anthropicBlockIndex,
                  delta: { type: "input_json_delta", partial_json: fn.arguments as string },
                }));
              }
            }
          }

          if (finishReason) {
            stopReason = finishReason === "tool_calls" ? "tool_use" : "end_turn";
          }
        }
      }

      // Close whatever block is open
      if (textBlockOpen || openToolBlockIndex !== null) {
        await writer.write(sse("content_block_stop", {
          type: "content_block_stop", index: anthropicBlockIndex,
        }));
      }

      await writer.write(sse("message_delta", {
        type: "message_delta",
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage: { output_tokens: outputTokens },
      }));

      await writer.write(sse("message_stop", { type: "message_stop" }));

      // Emit usage as a final hidden event (for cost tracking in coach/index.ts)
      await writer.write(sse("_usage", { input_tokens: inputTokens, output_tokens: outputTokens }));

    } catch (err) {
      console.error("[llm] Stream transform error:", (err as Error).message);
    } finally {
      try { await writer.close(); } catch { /* already closed */ }
    }
  })();

  return new Response(readable, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}

// ─── PROMPT CACHING ───────────────────────────────────────────────────────

/**
 * Renders the `system` request field, adding an Anthropic prompt-cache
 * breakpoint when the caller supplied a stable prefix.
 *
 * Caching is a PREFIX match over `tools` → `system` → `messages`, so the one
 * breakpoint here also caches the tool definitions ahead of it for free. The
 * two blocks concatenate back to exactly the string a caller would have sent
 * without caching, which is the property that keeps this invisible to the
 * model.
 *
 * Fails open on every doubt: no prefix, an empty prefix, or a prefix that
 * isn't actually the head of `system` (a caller assembled them out of order)
 * all fall back to the plain string. A prompt under ~1024 tokens also silently
 * won't cache — the API returns no error and both cache_* usage fields come
 * back 0, so watch those rather than assuming a hit.
 */
function buildSystemParam(
  system: string,
  systemPrefix?: string
): string | Array<Record<string, unknown>> {
  if (!systemPrefix || !system.startsWith(systemPrefix) || systemPrefix.length === system.length) {
    return system;
  }
  return [
    { type: "text", text: systemPrefix, cache_control: { type: "ephemeral" } },
    { type: "text", text: system.slice(systemPrefix.length) },
  ];
}

// ─── CLAUDE FALLBACK ──────────────────────────────────────────────────────

async function callClaudeDirectly(opts: {
  system: string;
  systemPrefix?: string;
  messages: AnthropicMessage[];
  tools?: AnthropicTool[];
  maxTokens?: number;
}): Promise<AnthropicResponse> {
  const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
  if (!apiKey) throw new Error("Neither OPENAI_API_KEY nor ANTHROPIC_API_KEY is set");

  const body: Record<string, unknown> = {
    model: CLAUDE_MODEL,
    max_tokens: opts.maxTokens ?? DEFAULT_MAX_TOKENS,
    system: buildSystemParam(opts.system, opts.systemPrefix),
    messages: opts.messages,
  };
  if (opts.tools?.length) body.tools = opts.tools;

  const response = await fetch(ANTHROPIC_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    const err = await response.text();
    throw new Error(`Claude fallback also failed (${response.status}): ${err}`);
  }

  const data = await response.json();
  data._fallback = true;
  return data as AnthropicResponse;
}

async function callClaudeStreamingDirectly(opts: {
  system: string;
  systemPrefix?: string;
  messages: AnthropicMessage[];
  tools?: AnthropicTool[];
  maxTokens?: number;
}): Promise<Response> {
  const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
  if (!apiKey) throw new Error("Neither OPENAI_API_KEY nor ANTHROPIC_API_KEY is set");

  const body: Record<string, unknown> = {
    model: CLAUDE_MODEL,
    max_tokens: opts.maxTokens ?? DEFAULT_MAX_TOKENS,
    system: buildSystemParam(opts.system, opts.systemPrefix),
    messages: opts.messages,
    stream: true,
  };
  if (opts.tools?.length) body.tools = opts.tools;

  const response = await fetch(ANTHROPIC_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    const err = await response.text();
    throw new Error(`Claude streaming fallback also failed (${response.status}): ${err}`);
  }

  return response; // Already Anthropic SSE format — pass through directly
}

// ─── JSON MODE (report generation fallback) ──────────────────────────────
//
// The Decoded/Relatti report generators call OpenAI with
// response_format: json_object. Anthropic has no JSON mode, so this helper
// gets the same guarantee via forced tool use: a single permissive
// `emit_json` tool with tool_choice pinned to it, so the reply is always a
// parseable JSON object (the tool input). NOTE: the older "{" assistant
// prefill trick is NOT an option — claude-sonnet-4-6 rejects prefill with a
// 400. Used as the fallback when the OpenAI account is down or out of quota
// (2026-07-16: a 429 billing lapse stored placeholder text in every section
// of a live user report).

export async function callClaudeJson(opts: {
  system: string;
  user: string;
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  /** See `CostContext`. When passed, this call is written to `cost_tracking`. */
  cost?: CostContext;
}): Promise<{
  json: Record<string, unknown>;
  usage: { input_tokens: number; output_tokens: number };
  model: string;
}> {
  const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY not set — Claude JSON fallback unavailable");

  const response = await fetch(ANTHROPIC_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: CLAUDE_MODEL,
      max_tokens: opts.maxTokens ?? 4096,
      temperature: opts.temperature ?? 0.7,
      system: opts.system,
      messages: [{ role: "user", content: opts.user }],
      tools: [{
        name: "emit_json",
        description:
          "Emit the JSON object exactly as specified by the structure in the instructions. The input to this tool IS the final answer.",
        input_schema: { type: "object", additionalProperties: true },
      }],
      tool_choice: { type: "tool", name: "emit_json" },
    }),
    // Report sections run longer than coach turns (the couples report is
    // several thousand tokens), so this gets its own generous timeout.
    signal: AbortSignal.timeout(opts.timeoutMs ?? 90_000),
  });

  if (!response.ok) {
    const err = await response.text();
    throw new Error(`Claude JSON call failed (${response.status}): ${err.slice(0, 200)}`);
  }

  const data = await response.json() as AnthropicResponse;
  if (data.stop_reason === "max_tokens") {
    throw new Error("Claude JSON response truncated at max_tokens");
  }

  const toolUse = data.content.find((b) => b.type === "tool_use");
  if (!toolUse?.input || typeof toolUse.input !== "object") {
    throw new Error("Claude returned no emit_json tool call");
  }

  const usage = {
    input_tokens: data.usage?.input_tokens ?? 0,
    output_tokens: data.usage?.output_tokens ?? 0,
    cache_creation_input_tokens: data.usage?.cache_creation_input_tokens ?? 0,
    cache_read_input_tokens: data.usage?.cache_read_input_tokens ?? 0,
  };
  if (opts.cost) {
    await logLlmCost(opts.cost.supabase, {
      userId: opts.cost.userId ?? null,
      purpose: opts.cost.purpose,
      model: data.model ?? CLAUDE_MODEL,
      usage,
      metadata: opts.cost.metadata,
    });
  }

  return {
    json: toolUse.input as Record<string, unknown>,
    usage,
    model: data.model ?? CLAUDE_MODEL,
  };
}

// ─── UTILITIES ────────────────────────────────────────────────────────────

/** Extracts concatenated text from an AnthropicResponse (handles multi-block). */
export function extractText(response: AnthropicResponse): string {
  return response.content
    .filter((b) => b.type === "text")
    .map((b) => b.text ?? "")
    .join("\n");
}

/**
 * Calculates approximate cost for a call.
 * OpenAI primary: OPENAI_MODEL's rate in llm-cost.ts (gpt-6-luna $0.10/$0.50)
 * Claude Sonnet (fallback): $3/MTok input, $15/MTok output
 */
export function calculateCost(
  usage: AnthropicResponse["usage"],
  isFallback = false
): number {
  // Rates and the two prompt-cache multipliers (write 1.25x, read 0.1x) live in
  // _shared/llm-cost.ts. They used to be inline here, and the inline copy is
  // how ALL Relatti traffic got billed at gpt-4o-mini rates for months — ~20x
  // under — while a stale `model.startsWith("gpt-")` test decided which branch
  // ran. One table, one place to be wrong.
  return priceLlmCall(isFallback ? CLAUDE_MODEL : OPENAI_MODEL, usage);
}
