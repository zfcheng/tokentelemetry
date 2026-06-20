export interface ModelSegmentEvent {
  type?: string;
  timestamp?: string;
  normalized_timestamp?: number;
  role?: string;
  payload?: unknown;
  message?: unknown;
  toolCalls?: unknown[];
  error_type?: string;
}

export interface ModelSegmentTokens {
  input: number;
  output: number;
  cached: number;
  total: number;
}

export interface ModelSwitchComparison {
  atStep: number;
  fromModel: string;
  toModel: string;
  beforeText?: string;
  afterText?: string;
}

export interface ModelSegment {
  index: number;
  model: string;
  startStep: number;
  endStep: number;
  firstTimestamp?: string;
  lastTimestamp?: string;
  eventCount: number;
  userTurns: number;
  assistantMessages: number;
  toolCalls: number;
  errors: number;
  tokens: ModelSegmentTokens;
  firstUserText?: string;
  firstAssistantText?: string;
  lastAssistantText?: string;
  switchFrom?: ModelSwitchComparison;
}

interface MutableSegment extends ModelSegment {
  lastUserText?: string;
}

export function buildModelSegments(events: ModelSegmentEvent[]): ModelSegment[] {
  const segments: MutableSegment[] = [];
  let current: MutableSegment | null = null;
  let activeModel: string | null = null;
  let latestUserText: string | undefined;
  let latestAssistantText: string | undefined;

  events.forEach((event, step) => {
    const observedModel = modelForEvent(event);
    if (observedModel && observedModel !== activeModel) {
      if (current) current.endStep = Math.max(current.endStep, step - 1);
      current = createSegment(segments.length, observedModel, step, event);
      current.firstUserText ??= latestUserText;
      if (segments.length > 0) {
        const previous = segments[segments.length - 1];
        current.switchFrom = {
          atStep: step,
          fromModel: previous.model,
          toModel: observedModel,
          beforeText: previous.lastAssistantText || latestAssistantText || previous.firstAssistantText,
          afterText: latestUserText,
        };
      }
      segments.push(current);
      activeModel = observedModel;
    }

    if (!current) {
      const userTextBeforeModel = userText(event);
      if (userTextBeforeModel) latestUserText = userTextBeforeModel;
      return;
    }

    current.endStep = step;
    current.eventCount += 1;
    current.firstTimestamp ??= event.timestamp;
    current.lastTimestamp = event.timestamp ?? current.lastTimestamp;

    const user = userText(event);
    if (user) {
      current.userTurns += 1;
      current.firstUserText ??= user;
      current.lastUserText = user;
      latestUserText = user;
    }

    const assistant = assistantText(event);
    if (assistant) {
      current.assistantMessages += 1;
      current.firstAssistantText ??= assistant;
      current.lastAssistantText = assistant;
      latestAssistantText = assistant;
    }

    if (isToolCall(event)) current.toolCalls += 1;
    if (hasError(event)) current.errors += 1;

    const tokens = tokensForEvent(event);
    current.tokens.input += tokens.input;
    current.tokens.output += tokens.output;
    current.tokens.cached += tokens.cached;
    current.tokens.total += tokens.total;
  });

  return segments.map((segment) => {
    const publicSegment: ModelSegment = {
      index: segment.index,
      model: segment.model,
      startStep: segment.startStep,
      endStep: segment.endStep,
      firstTimestamp: segment.firstTimestamp,
      lastTimestamp: segment.lastTimestamp,
      eventCount: segment.eventCount,
      userTurns: segment.userTurns,
      assistantMessages: segment.assistantMessages,
      toolCalls: segment.toolCalls,
      errors: segment.errors,
      tokens: segment.tokens,
      firstUserText: segment.firstUserText,
      firstAssistantText: segment.firstAssistantText,
      lastAssistantText: segment.lastAssistantText,
      switchFrom: segment.switchFrom,
    };
    return publicSegment;
  });
}

function createSegment(index: number, model: string, step: number, event: ModelSegmentEvent): MutableSegment {
  return {
    index,
    model,
    startStep: step,
    endStep: step,
    firstTimestamp: event.timestamp,
    lastTimestamp: event.timestamp,
    eventCount: 0,
    userTurns: 0,
    assistantMessages: 0,
    toolCalls: 0,
    errors: 0,
    tokens: { input: 0, output: 0, cached: 0, total: 0 },
  };
}

function modelForEvent(event: ModelSegmentEvent): string | null {
  const message = asRecord(event.message);
  const payload = asRecord(event.payload);
  const info = asRecord(payload?.info);
  const usage = asRecord(info?.last_token_usage) ?? asRecord(payload?.usage) ?? asRecord(message?.usage);
  return firstString([
    message?.model,
    event.type === "session_meta" ? payload?.model : undefined,
    event.type === "turn_context" ? payload?.model : undefined,
    payload?.model,
    info?.model,
    usage?.model,
  ]);
}

function tokensForEvent(event: ModelSegmentEvent): ModelSegmentTokens {
  const message = asRecord(event.message);
  const payload = asRecord(event.payload);
  const info = asRecord(payload?.info);
  const codexUsage = asRecord(info?.last_token_usage);
  if (codexUsage) {
    const input = numberOrZero(codexUsage.input_tokens);
    const output = numberOrZero(codexUsage.output_tokens);
    const cached = numberOrZero(codexUsage.cached_input_tokens);
    return {
      input,
      output,
      cached,
      total: numberOrZero(codexUsage.total_tokens) || input + output,
    };
  }

  const usage = asRecord(message?.usage) ?? asRecord(payload?.usage) ?? asRecord(payload?.token_usage);
  if (!usage) return { input: 0, output: 0, cached: 0, total: 0 };
  const input = firstNumber([
    usage.input_tokens,
    usage.input,
    usage.prompt_tokens,
  ]);
  const output = firstNumber([
    usage.output_tokens,
    usage.output,
    usage.completion_tokens,
  ]);
  const cached = firstNumber([
    usage.cache_read_input_tokens,
    usage.cached_input_tokens,
    usage.cached,
  ]);
  const total = firstNumber([usage.total_tokens, usage.total]) || input + output;
  return { input, output, cached, total };
}

function userText(event: ModelSegmentEvent): string | undefined {
  const payload = asRecord(event.payload);
  const message = asRecord(event.message);
  if (event.type === "event_msg" && payload?.type === "user_message") {
    return compactText(payload.message);
  }
  if (payload?.role === "developer" || payload?.role === "system") return undefined;
  if (event.type === "response_item" && payload?.type === "message" && payload.role === "user") {
    return visibleUserText(payload.content);
  }
  const role = firstString([event.role, message?.role, payload?.role]);
  if (event.type === "user" || role === "user" || event.type === "request_item") {
    return visibleUserText(message?.content ?? payload?.content ?? payload?.text ?? event.payload);
  }
  return undefined;
}

function assistantText(event: ModelSegmentEvent): string | undefined {
  const payload = asRecord(event.payload);
  const message = asRecord(event.message);
  if (event.type === "event_msg" && payload?.type === "agent_message") {
    return compactText(payload.message);
  }
  if (event.type === "response_item" && payload?.type === "message" && payload.role === "assistant") {
    return compactText(payload.content);
  }
  const role = firstString([event.role, message?.role, payload?.role]);
  if (event.type === "assistant" || role === "assistant" || role === "model" || role === "gemini") {
    return compactText(message?.content ?? payload?.content ?? payload?.text ?? event.payload);
  }
  return undefined;
}

function isToolCall(event: ModelSegmentEvent): boolean {
  if (event.type === "tool.call" || event.type === "tool_call") return true;
  if (Array.isArray(event.toolCalls) && event.toolCalls.length > 0) return true;
  const payload = asRecord(event.payload);
  const type = typeof payload?.type === "string" ? payload.type : "";
  return type === "function_call" || type === "tool_use" || type === "tool.call";
}

function hasError(event: ModelSegmentEvent): boolean {
  if (typeof event.error_type === "string" && event.error_type) return true;
  const payload = asRecord(event.payload);
  if (typeof payload?.error_type === "string" && payload.error_type) return true;
  const text = JSON.stringify(event.payload ?? event.message ?? event).toLowerCase();
  return text.includes('"is_error":true') || text.includes("exception");
}

function compactText(value: unknown): string | undefined {
  const text = textFromValue(value).replace(/\s+/g, " ").trim();
  return text ? text.slice(0, 220) : undefined;
}

function visibleUserText(value: unknown): string | undefined {
  const text = compactText(value);
  if (!text || isInjectedContext(text)) return undefined;
  return text;
}

function isInjectedContext(text: string): boolean {
  const lower = text.toLowerCase();
  return lower.startsWith("# agents.md instructions") ||
    lower.startsWith("<instructions>") ||
    lower.includes("<developer_context") ||
    lower.includes("knowledge cutoff:");
}

function textFromValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map((part) => {
      if (typeof part === "string") return part;
      const record = asRecord(part);
      return firstString([record?.text, record?.input_text, record?.content, record?.value]) ?? "";
    }).filter(Boolean).join(" ");
  }
  const record = asRecord(value);
  if (record) return firstString([record.text, record.input_text, record.content, record.value, record.message]) ?? "";
  return "";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function firstString(values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

function firstNumber(values: unknown[]): number {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return 0;
}

function numberOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
