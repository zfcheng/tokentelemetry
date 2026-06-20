type ContentParts = Array<{ text?: string; input_text?: string; type?: string }> | string;

/** Anthropic-style usage (Claude / Cursor mirror it). The full context the model
 *  saw on a call = input + cache_read + cache_creation. */
interface AnthropicUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

/** Generic {input,output,cache:{read,write}} usage (OpenCode and similar). */
interface GenericTokens {
  input?: number;
  output?: number;
  reasoning?: number;
  cache?: { read?: number; write?: number };
}

// Deliberately permissive: every agent's trace is normalized into a slightly
// different event shape (see backend get_session_detail), so the parser sniffs
// several carriers rather than assuming one canonical layout.
export interface ContextUsageEvent {
  type?: string;
  role?: string;
  timestamp?: string;
  normalized_timestamp?: number;
  content?: ContentParts;
  usage?: AnthropicUsage;
  tokens?: GenericTokens;
  payload?: {
    type?: string;
    message?: string;
    role?: string;
    content?: ContentParts;
    usage?: AnthropicUsage;
    tokens?: GenericTokens;
    info?: {
      last_token_usage?: {
        input_tokens?: number;
        cached_input_tokens?: number;
        output_tokens?: number;
        reasoning_output_tokens?: number;
        total_tokens?: number;
      };
      model_context_window?: number;
    };
    model_context_window?: number;
  };
  message?: {
    role?: string;
    content?: ContentParts;
    usage?: AnthropicUsage;
  };
}

export interface ContextUsageCall {
  step: number;
  timestamp?: string;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
  contextWindow?: number;
  contextPercent?: number;
}

export interface ContextUsageTurn {
  turnIndex: number;
  label: string;
  /** Full, untruncated user message text — surfaced in the hover breakdown. */
  fullText: string;
  userStep: number;
  calls: number;
  firstTimestamp?: string;
  lastTimestamp?: string;
  firstInputTokens: number;
  lastInputTokens: number;
  peakInputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
  contextWindow?: number;
  peakContextPercent?: number;
  usageCalls: ContextUsageCall[];
  // ── Context decomposition: 总 = 历史 + 本次输入内容 + 工具调用(动态) ──
  /** 历史: context already accumulated before this user message (prior turn's
   *  last input reading — default system prompt + tools + CLAUDE.md + earlier
   *  conversation). 0 for the very first reading. */
  priorContextTokens: number;
  /** 本次输入内容: the jump caused by adding *this* user message, measured as
   *  this turn's first input reading minus the prior accumulated context. */
  messageInputTokens: number;
  /** 工具调用(动态): in-turn context growth from tool calls / results, measured
   *  as this turn's peak input minus its first input reading. */
  toolDynamicTokens: number;
  /** 总: priorContextTokens + messageInputTokens + toolDynamicTokens. Equals the
   *  turn's peak input reading (the full context the model saw this turn). */
  totalContextTokens: number;
}

export function buildContextUsageTurns(events: ContextUsageEvent[]): ContextUsageTurn[] {
  const turns: ContextUsageTurn[] = [];
  let current: ContextUsageTurn | null = null;
  let userTurnIndex = 0;

  events.forEach((event, step) => {
    const text = userMessageText(event);
    if (text !== null) {
      current = {
        ...blankTurn(userTurnIndex, step),
        label: compactLabel(text),
        fullText: text,
      };
      turns.push(current);
      userTurnIndex += 1;
      return;
    }

    const call = tokenUsageCall(event, step);
    if (!call) return;

    if (!current) {
      current = {
        ...blankTurn(userTurnIndex, -1),
        label: "Session start",
        fullText: "",
      };
      turns.push(current);
      userTurnIndex += 1;
    }

    current.usageCalls.push(call);
    current.calls += 1;
    current.firstTimestamp ??= call.timestamp;
    current.lastTimestamp = call.timestamp;
    if (current.calls === 1) current.firstInputTokens = call.inputTokens;
    current.lastInputTokens = call.inputTokens;
    current.cachedInputTokens = call.cachedInputTokens;
    current.outputTokens += call.outputTokens;
    current.reasoningOutputTokens += call.reasoningOutputTokens;
    current.totalTokens += call.totalTokens;
    if (call.inputTokens >= current.peakInputTokens) {
      current.peakInputTokens = call.inputTokens;
      current.contextWindow = call.contextWindow;
      current.peakContextPercent = call.contextPercent;
    }
  });

  const result = turns.filter((turn) => turn.calls > 0);

  // Second pass: decompose each turn's context into 历史 / 本次输入内容 / 工具动态.
  // "历史" is whatever the *previous* turn's context had already grown to, so the
  // decomposition is only meaningful once turns are in chronological order.
  result.forEach((turn, i) => {
    const prior = i > 0 ? result[i - 1].lastInputTokens : 0;
    turn.priorContextTokens = prior;
    turn.messageInputTokens = Math.max(0, turn.firstInputTokens - prior);
    turn.toolDynamicTokens = Math.max(0, turn.peakInputTokens - turn.firstInputTokens);
    turn.totalContextTokens =
      turn.priorContextTokens + turn.messageInputTokens + turn.toolDynamicTokens;
  });

  return result;
}

function blankTurn(turnIndex: number, userStep: number): ContextUsageTurn {
  return {
    turnIndex,
    label: "User message",
    fullText: "",
    userStep,
    calls: 0,
    firstInputTokens: 0,
    lastInputTokens: 0,
    peakInputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 0,
    usageCalls: [],
    priorContextTokens: 0,
    messageInputTokens: 0,
    toolDynamicTokens: 0,
    totalContextTokens: 0,
  };
}

// Extracts a single context-token reading from one trace event, trying each
// agent's shape in turn. `inputTokens` is normalized to mean *the full context
// the model saw on this call* (cumulative), so the turn decomposition is uniform
// across agents. Returns null for events that carry no token reading.
function tokenUsageCall(event: ContextUsageEvent, step: number): ContextUsageCall | null {
  // 1) Codex — event_msg/token_count carries a cumulative input reading directly.
  if (event.type === "event_msg" && event.payload?.type === "token_count") {
    const usage = event.payload.info?.last_token_usage;
    if (!usage) return null;
    const inputTokens = numberOrZero(usage.input_tokens);
    if (inputTokens <= 0) return null;
    const contextWindow = event.payload.info?.model_context_window ?? event.payload.model_context_window;
    return makeCall(step, event.timestamp, inputTokens, numberOrZero(usage.cached_input_tokens),
      numberOrZero(usage.output_tokens), numberOrZero(usage.reasoning_output_tokens),
      numberOrZero(usage.total_tokens), contextWindow);
  }

  // 2) Anthropic-style usage (Claude, Cursor). The full context = input (new,
  //    non-cached) + cache_read (cached history) + cache_creation (newly cached).
  const a = event.message?.usage ?? event.usage ?? event.payload?.usage;
  if (a && hasAnthropicTokens(a)) {
    const cacheRead = numberOrZero(a.cache_read_input_tokens);
    const totalContext = numberOrZero(a.input_tokens) + cacheRead + numberOrZero(a.cache_creation_input_tokens);
    if (totalContext <= 0) return null;
    const output = numberOrZero(a.output_tokens);
    return makeCall(step, event.timestamp, totalContext, cacheRead, output, 0, totalContext + output, undefined);
  }

  // 3) Generic {input,output,cache:{read,write}} usage (OpenCode and similar).
  const g = event.payload?.tokens ?? event.tokens;
  if (g && hasGenericTokens(g)) {
    const cacheRead = numberOrZero(g.cache?.read);
    const totalContext = numberOrZero(g.input) + cacheRead + numberOrZero(g.cache?.write);
    if (totalContext <= 0) return null;
    const output = numberOrZero(g.output);
    const reasoning = numberOrZero(g.reasoning);
    return makeCall(step, event.timestamp, totalContext, cacheRead, output, reasoning, totalContext + output, undefined);
  }

  return null;
}

function makeCall(
  step: number, timestamp: string | undefined, inputTokens: number, cachedInputTokens: number,
  outputTokens: number, reasoningOutputTokens: number, totalTokens: number, contextWindow?: number,
): ContextUsageCall {
  return {
    step,
    timestamp,
    inputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningOutputTokens,
    totalTokens,
    contextWindow,
    contextPercent: contextWindow ? Number(((inputTokens / contextWindow) * 100).toFixed(1)) : undefined,
  };
}

function hasAnthropicTokens(u: AnthropicUsage): boolean {
  return [u.input_tokens, u.cache_read_input_tokens, u.cache_creation_input_tokens]
    .some((v) => typeof v === "number");
}

function hasGenericTokens(t: GenericTokens): boolean {
  return typeof t.input === "number" || typeof t.cache?.read === "number" || typeof t.cache?.write === "number";
}

// ── Per-turn constituents (for the "本轮上下文构成" detail view) ───────────────

export interface TurnToolCall {
  name: string;
  preview: string;
}

export interface TurnPriorRef {
  turnIndex: number;
  label: string;
  /** Tokens this prior turn added to the running context (本次输入 + 工具动态). */
  contributionTokens: number;
}

/** A real piece of injected/default context the agent persisted — Claude logs
 *  these as `attachment` entries (skill listing, tool/MCP/agent deltas, …) and as
 *  `<system-reminder>` blocks, which together make up much of the baseline 历史. */
export interface InjectedContextItem {
  kind: string;
  label: string;
  summary: string;
}

export interface TurnDetails {
  /** Earlier turns whose accumulated context makes up this turn's 历史. */
  priorTurns: TurnPriorRef[];
  /** Tool calls made *within* this turn — the source of 工具动态 growth. */
  toolCalls: TurnToolCall[];
  /** Injected/default context present by this turn (skills, tools, MCP, reminders). */
  injected: InjectedContextItem[];
}

/** Slices the raw trace into the constituent parts of one turn so the UI can show
 *  what the token numbers actually represent. `events` must be the same array
 *  passed to {@link buildContextUsageTurns} (turn.userStep indexes into it). */
export function collectTurnDetails(
  events: ContextUsageEvent[], turns: ContextUsageTurn[], index: number,
): TurnDetails {
  const turn = turns[index];
  const priorTurns: TurnPriorRef[] = turns.slice(0, index).map((t) => ({
    turnIndex: t.turnIndex,
    label: t.label,
    contributionTokens: t.messageInputTokens + t.toolDynamicTokens,
  }));

  // End of this turn's event slice (start of the next user turn, or EOF).
  const next = turn ? turns.slice(index + 1).find((t) => t.userStep > turn.userStep) : undefined;
  const end = next ? next.userStep : events.length;

  const toolCalls: TurnToolCall[] = [];
  if (turn && turn.userStep >= 0) {
    for (let s = turn.userStep + 1; s < end && s < events.length; s++) {
      collectToolCalls(events[s], toolCalls);
    }
  }

  // Injected/default context accumulated from session start through this turn.
  const injected: InjectedContextItem[] = [];
  const seen = new Set<string>();
  for (let s = 0; s < end && s < events.length; s++) {
    for (const item of injectedFromEvent(events[s])) {
      const key = item.kind + "|" + item.label;
      if (seen.has(key)) continue;
      seen.add(key);
      injected.push(item);
    }
  }

  return { priorTurns, toolCalls, injected };
}

function injectedFromEvent(event: ContextUsageEvent | undefined): InjectedContextItem[] {
  if (!event) return [];
  const out: InjectedContextItem[] = [];

  // Claude attachment entries — the persisted shape of injected context.
  const a = (event as { attachment?: Record<string, unknown> }).attachment;
  if (event.type === "attachment" && a && typeof a === "object") {
    const item = attachmentSummary(a);
    if (item) out.push(item);
  }

  // <system-reminder> blocks embedded in any message text (CLAUDE.md, etc.).
  const text = contentText(event.message?.content ?? event.payload?.content ?? event.content);
  if (text.includes("<system-reminder>")) {
    const re = /<system-reminder>([\s\S]*?)<\/system-reminder>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const body = m[1].trim();
      if (body) out.push({ kind: "system_reminder", label: "System reminder", summary: body });
    }
  }
  return out;
}

function attachmentSummary(a: Record<string, unknown>): InjectedContextItem | null {
  const ty = String(a.type ?? "");
  const names = (k: string) => (Array.isArray(a[k]) ? (a[k] as unknown[]).map(String) : []);
  switch (ty) {
    case "skill_listing": {
      const count = typeof a.skillCount === "number" ? a.skillCount : names("names").length;
      const summary = typeof a.content === "string" && a.content ? a.content : names("names").join(", ");
      return { kind: ty, label: `Skills (${count})`, summary };
    }
    case "deferred_tools_delta": {
      const added = names("addedNames");
      if (!added.length) return null;
      return { kind: ty, label: `Tools +${added.length}`, summary: added.join(", ") };
    }
    case "mcp_instructions_delta": {
      const added = names("addedNames");
      if (!added.length) return null;
      return { kind: ty, label: `MCP servers (${added.length})`, summary: added.join(", ") };
    }
    case "agent_listing_delta": {
      const added = names("addedTypes");
      if (!added.length) return null;
      return { kind: ty, label: `Agents +${added.length}`, summary: added.join(", ") };
    }
    case "edited_text_file":
      return a.filename ? { kind: ty, label: `Edited file`, summary: String(a.filename) } : null;
    case "queued_command":
      return a.prompt ? { kind: ty, label: `Queued command`, summary: String(a.prompt) } : null;
    case "date_change":
      return a.newDate ? { kind: ty, label: `Date change`, summary: String(a.newDate) } : null;
    default:
      return null; // task_reminder (usually empty) and unknown types are noise.
  }
}

function collectToolCalls(event: ContextUsageEvent | undefined, out: TurnToolCall[]): void {
  if (!event) return;
  // Claude / Cursor: tool_use blocks live inside assistant message content.
  const content = event.message?.content ?? event.payload?.content ?? event.content;
  if (Array.isArray(content)) {
    for (const part of content) {
      const p = part as { type?: string; name?: string; input?: unknown };
      if (p && typeof p === "object" && p.type === "tool_use") {
        out.push({ name: p.name || "tool", preview: previewValue(p.input) });
      }
    }
  }
  // OpenCode / Hermes / Copilot: discrete tool_call events. Codex: function_call.
  const pl = event.payload as { type?: string; tool?: string; name?: string; arguments?: unknown; args?: unknown } | undefined;
  if (event.type === "tool_call" || pl?.type === "function_call" || pl?.type === "local_shell_call") {
    out.push({ name: pl?.tool || pl?.name || "tool", preview: previewValue(pl?.arguments ?? pl?.args) });
  }
}

function previewValue(value: unknown): string {
  if (value == null) return "";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.replace(/\s+/g, " ").trim().slice(0, 140);
}

// Codex injects context (environment, internal state) as role=user message items
// wrapped in these tags. They are NOT user turns — counting them steals the model
// calls that belong to the real preceding prompt and mislabels the turn.
const INJECTED_CONTEXT_RE = /^<\/?(codex_internal_context|environment_context|user_instructions|system_reminder)\b/i;

// Detects a *real* user turn across every agent's event shape and returns its
// text, or null. Tool-result events (logged as role=user with only tool_result
// blocks and no text) and injected-context wrappers are intentionally excluded.
function userMessageText(event: ContextUsageEvent): string | null {
  // Codex: event_msg/user_message carries the text as a plain string.
  if (event.type === "event_msg" && event.payload?.type === "user_message") {
    const msg = typeof event.payload.message === "string" ? event.payload.message : "";
    return INJECTED_CONTEXT_RE.test(msg.trim()) ? null : nonEmpty(msg);
  }

  const isAssistant =
    event.type === "assistant" || event.type === "assistant_thinking" ||
    event.payload?.role === "assistant" || event.message?.role === "assistant" || event.role === "assistant";
  if (isAssistant) return null;

  const isUser =
    event.type === "user" ||
    event.role === "user" ||
    event.message?.role === "user" ||
    event.payload?.role === "user";
  if (!isUser) return null;

  // Gather text from whichever carrier this agent uses (claude message.content,
  // codex payload.content, copilot/opencode/hermes payload.content, gemini/vibe
  // top-level content). Empty (e.g. tool_result-only) → not a user turn.
  const text =
    contentText(event.message?.content) ||
    contentText(event.payload?.content) ||
    contentText(event.content);
  if (INJECTED_CONTEXT_RE.test(text.trim())) return null;
  return nonEmpty(text);
}

function contentText(content: ContentParts | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (typeof part === "string" ? part : part.text || part.input_text || ""))
    .filter(Boolean)
    .join(" ");
}

function nonEmpty(text: string): string | null {
  return text.trim() ? text : null;
}

function compactLabel(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 80) || "User message";
}

function numberOrZero(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
