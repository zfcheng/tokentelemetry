export type QualitySeverity = "watch" | "high" | "critical";

export interface QualityEvent {
  type?: string;
  timestamp?: string;
  normalized_timestamp?: number;
  payload?: unknown;
  message?: unknown;
  toolCalls?: unknown[];
  error_type?: string;
}

export interface QualityInsight {
  id: string;
  title: string;
  severity: QualitySeverity;
  count: number;
  description: string;
  recommendation: string;
  evidence: QualityEvidence[];
}

export interface QualityEvidence {
  step: number;
  type: string;
  timestamp?: string;
  snippet: string;
}

const AUTH_TERMS = ["sso", "ciba", "auth failed", "401", "登录失败", "授权"];
const FAILURE_TERMS = ["安装失败", "exit code 1", "error", "failed"];
const TIMEOUT_TERMS = ["timeout", "timed out", "超时"];

export function analyzeSessionQuality(events: QualityEvent[]): QualityInsight[] {
  const insights: QualityInsight[] = [];
  const eventCount = events.length;
  const errorTypeCount = events.filter(hasErrorType).length;
  const authCount = countPayloadMatches(events, AUTH_TERMS);
  const failureCount = countPayloadMatches(events, FAILURE_TERMS);
  const timeoutCount = countPayloadMatches(events, TIMEOUT_TERMS);
  const toolCallCount = events.filter(isToolCall).length;
  const tokenTotal = events.reduce((sum, event) => sum + llmResponseTokens(event), 0);
  const durationMinutes = sessionDurationMinutes(events);

  if (errorTypeCount > 0) {
    insights.push({
      id: "error-events",
      title: "错误事件",
      severity: "high",
      count: errorTypeCount,
      description: `检测到 ${errorTypeCount} 个包含 error_type 的事件。`,
      recommendation: "优先查看 error_type 对应的原始事件，确认是否为工具失败、服务异常或应用错误，并把可复现问题拆成独立修复任务。",
      evidence: matchingEvidence(events, hasErrorType),
    });
  }

  if (authCount >= 2) {
    insights.push({
      id: "auth-anomalies",
      title: "认证/授权异常",
      severity: "high",
      count: authCount,
      description: "多次命中 SSO、CIBA、401、登录失败或授权相关信号。",
      recommendation: "先核对登录态、SSO/CIBA 配置、token 权限和 401 返回来源；如果多次重试仍失败，应停止自动尝试并补充明确的认证恢复步骤。",
      evidence: termEvidence(events, AUTH_TERMS),
    });
  }

  if (failureCount >= 2) {
    insights.push({
      id: "dense-failures",
      title: "失败信号密集",
      severity: "high",
      count: failureCount,
      description: "多次命中 failed、error、安装失败或 exit code 1 等失败信号。",
      recommendation: "把失败信号按命令或工具分组，优先处理最早出现的根因；避免继续堆叠后续工具调用导致上下文污染。",
      evidence: termEvidence(events, FAILURE_TERMS),
    });
  }

  if (timeoutCount >= 2) {
    insights.push({
      id: "timeouts",
      title: "超时信号",
      severity: "watch",
      count: timeoutCount,
      description: "多次命中 timeout、timed out 或超时信号，可能表示任务阻塞或服务不稳定。",
      recommendation: "检查超时发生在哪个外部服务、命令或页面加载阶段；必要时缩小请求范围、增加明确超时处理或改为分步验证。",
      evidence: termEvidence(events, TIMEOUT_TERMS),
    });
  }

  if (eventCount >= 600) {
    insights.push({
      id: "event-volume",
      title: "事件量严重异常",
      severity: "critical",
      count: eventCount,
      description: "这条会话的 trace 事件量非常高，可能难以复盘，并可能存在循环或过宽探索。",
      recommendation: "建议按用户消息或阶段切分复盘，找出事件暴增区间；后续任务应提前限定读取范围、工具调用次数和验证出口。",
      evidence: sampleEvidence(events),
    });
  } else if (eventCount >= 200) {
    insights.push({
      id: "event-volume",
      title: "事件量偏高",
      severity: "watch",
      count: eventCount,
      description: "这条会话的 trace 事件较多，建议检查是否存在循环、反复尝试或范围过宽的问题。",
      recommendation: "查看工具调用和失败信号是否集中在同一阶段；如果是探索过宽，后续应先写检查清单再执行。",
      evidence: sampleEvidence(events),
    });
  }

  if (toolCallCount >= 100) {
    insights.push({
      id: "tool-density",
      title: "工具调用密集",
      severity: "high",
      count: toolCallCount,
      description: "工具调用非常密集，可能表示循环、读取范围过宽或探索效率偏低。",
      recommendation: "按工具名称统计高频调用，优先检查是否有重复读取、反复失败重试或无效搜索；给 agent 增加调用上限和退出条件。",
      evidence: matchingEvidence(events, isToolCall),
    });
  } else if (toolCallCount >= 50) {
    insights.push({
      id: "tool-density",
      title: "工具调用偏多",
      severity: "watch",
      count: toolCallCount,
      description: "工具调用数量偏高，建议检查调用是否必要、是否足够聚焦。",
      recommendation: "抽查高频工具调用的输入和输出，确认是否可以用更小范围查询、批量读取或阶段性总结降低调用数。",
      evidence: matchingEvidence(events, isToolCall),
    });
  }

  if (tokenTotal >= 10_000_000) {
    insights.push({
      id: "token-volume",
      title: "Token 消耗严重异常",
      severity: "critical",
      count: tokenTotal,
      description: "这条会话内 llm.response token 汇总超过 10,000,000。",
      recommendation: "优先检查大输出和重复总结来源；把长会话拆分，并把稳定结论沉淀到项目记忆或规格文档，减少反复注入上下文。",
      evidence: matchingEvidence(events, (event) => llmResponseTokens(event) > 0),
    });
  } else if (tokenTotal >= 1_000_000) {
    insights.push({
      id: "token-volume",
      title: "Token 消耗偏高",
      severity: "watch",
      count: tokenTotal,
      description: "这条会话内 llm.response token 汇总超过 1,000,000。",
      recommendation: "复盘 token 峰值阶段，减少大文件/大输出进入上下文；必要时启用分段分析和摘要缓存。",
      evidence: matchingEvidence(events, (event) => llmResponseTokens(event) > 0),
    });
  }

  if (durationMinutes >= 120) {
    insights.push({
      id: "long-running",
      title: "长时间运行",
      severity: "watch",
      count: Math.round(durationMinutes),
      description: "这条会话持续时间超过 120 分钟，建议复盘是否存在长时间阻塞或上下文膨胀。",
      recommendation: "将长会话按阶段拆分，标记阻塞点和已验证结论；后续超过 2 小时时建议主动总结并开启新会话。",
      evidence: durationEvidence(events),
    });
  }

  return insights.sort((a, b) => severityRank(b.severity) - severityRank(a.severity));
}

function hasErrorType(event: QualityEvent): boolean {
  if (typeof event.error_type === "string" && event.error_type) return true;
  const payload = asRecord(event.payload);
  return typeof payload?.error_type === "string" && payload.error_type.length > 0;
}

function countPayloadMatches(events: QualityEvent[], terms: string[]): number {
  return events.reduce((count, event) => {
    if (!isOperationalTextEvent(event)) return count;
    const text = JSON.stringify(event.payload ?? event.message ?? event).toLowerCase();
    return count + (terms.some((term) => text.includes(term.toLowerCase())) ? 1 : 0);
  }, 0);
}

function termEvidence(events: QualityEvent[], terms: string[]): QualityEvidence[] {
  return matchingEvidence(events, (event) => {
    if (!isOperationalTextEvent(event)) return false;
    const text = eventText(event);
    return terms.some((term) => text.includes(term.toLowerCase()));
  });
}

function isOperationalTextEvent(event: QualityEvent): boolean {
  if (event.type === "session_meta" || event.type === "turn_context") return false;
  const payload = asRecord(event.payload);
  if (event.type === "event_msg" && payload?.type === "task_started") return false;
  if (event.type === "response_item" && payload?.type === "message" && payload.role === "developer") return false;
  return true;
}

function matchingEvidence(events: QualityEvent[], predicate: (event: QualityEvent) => boolean): QualityEvidence[] {
  const out: QualityEvidence[] = [];
  for (let step = 0; step < events.length; step += 1) {
    const event = events[step];
    if (!predicate(event)) continue;
    out.push(evidenceFor(event, step));
    if (out.length >= 5) break;
  }
  return out;
}

function sampleEvidence(events: QualityEvent[]): QualityEvidence[] {
  if (events.length === 0) return [];
  const indexes = [0, Math.floor(events.length / 4), Math.floor(events.length / 2), Math.floor(events.length * 3 / 4), events.length - 1];
  return Array.from(new Set(indexes)).map((idx) => evidenceFor(events[idx], idx));
}

function durationEvidence(events: QualityEvent[]): QualityEvidence[] {
  const stamped = events
    .map((event, step) => ({ event, step, ts: eventTimestamp(event) }))
    .filter((item): item is { event: QualityEvent; step: number; ts: number } => typeof item.ts === "number")
    .sort((a, b) => a.ts - b.ts);
  if (stamped.length === 0) return [];
  const first = stamped[0];
  const last = stamped[stamped.length - 1];
  return first.step === last.step
    ? [evidenceFor(first.event, first.step)]
    : [evidenceFor(first.event, first.step), evidenceFor(last.event, last.step)];
}

function evidenceFor(event: QualityEvent, step: number): QualityEvidence {
  return {
    step,
    type: event.type || payloadType(event) || "event",
    timestamp: event.timestamp,
    snippet: snippetFor(event),
  };
}

function snippetFor(event: QualityEvent): string {
  const raw = JSON.stringify(event.payload ?? event.message ?? event);
  return raw.replace(/\s+/g, " ").slice(0, 240);
}

function eventText(event: QualityEvent): string {
  return JSON.stringify(event.payload ?? event.message ?? event).toLowerCase();
}

function payloadType(event: QualityEvent): string | undefined {
  const payload = asRecord(event.payload);
  return typeof payload?.type === "string" ? payload.type : undefined;
}

function isToolCall(event: QualityEvent): boolean {
  if (event.type === "tool.call") return true;
  if (Array.isArray(event.toolCalls) && event.toolCalls.length > 0) return true;
  const payload = asRecord(event.payload);
  const payloadType = typeof payload?.type === "string" ? payload.type : "";
  return payloadType === "function_call" || payloadType === "tool_use" || payloadType === "tool.call";
}

function llmResponseTokens(event: QualityEvent): number {
  const payload = asRecord(event.payload);
  const isLlmResponse = event.type === "llm.response" || payload?.type === "llm.response";
  if (!isLlmResponse) return 0;
  return firstNumber([
    getNestedNumber(payload, ["usage", "total_tokens"]),
    getNestedNumber(payload, ["usage", "total"]),
    getNestedNumber(payload, ["tokens", "total"]),
    getNestedNumber(payload, ["token_usage", "total_tokens"]),
    getNestedNumber(payload, ["info", "total_token_usage", "total_tokens"]),
  ]);
}

function sessionDurationMinutes(events: QualityEvent[]): number {
  const timestamps = events
    .map(eventTimestamp)
    .filter((value): value is number => typeof value === "number");
  if (timestamps.length < 2) return 0;
  return (Math.max(...timestamps) - Math.min(...timestamps)) / 60000;
}

function eventTimestamp(event: QualityEvent): number | undefined {
  if (typeof event.normalized_timestamp === "number") return event.normalized_timestamp;
  if (!event.timestamp) return undefined;
  const parsed = new Date(event.timestamp).getTime();
  return Number.isFinite(parsed) ? parsed : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function getNestedNumber(source: Record<string, unknown> | null, path: string[]): number | undefined {
  let current: unknown = source;
  for (const key of path) {
    if (!current || typeof current !== "object" || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return typeof current === "number" && Number.isFinite(current) ? current : undefined;
}

function firstNumber(values: Array<number | undefined>): number {
  return values.find((value): value is number => typeof value === "number") ?? 0;
}

function severityRank(severity: QualitySeverity): number {
  if (severity === "critical") return 3;
  if (severity === "high") return 2;
  return 1;
}
