export type RuntimeStatus = "running" | "waiting_user" | "completed" | "stale_unknown";
export type RuntimeConfidence = "high" | "medium" | "low";

export interface RuntimeSessionSummary {
  id?: string;
  timestamp?: string;
  ended_at?: string | number | null;
  end_reason?: string | null;
  status?: string | null;
}

export interface RuntimeEvent {
  type?: string;
  timestamp?: string;
  normalized_timestamp?: number;
  payload?: unknown;
  message?: unknown;
}

export interface RuntimeStatusResult {
  status: RuntimeStatus;
  label: string;
  confidence: RuntimeConfidence;
  reason: string;
  lastEventAt?: string;
  ageSeconds?: number;
}

interface InferRuntimeStatusInput {
  session?: RuntimeSessionSummary | null;
  events?: RuntimeEvent[];
  now?: number | Date;
}

const RUNNING_WINDOW_SECONDS = 120;
const WAITING_WINDOW_SECONDS = 30 * 60;

export function inferSessionRuntimeStatus(input: InferRuntimeStatusInput): RuntimeStatusResult {
  const nowMs = normalizeNow(input.now);
  const ended = explicitEndReason(input.session);
  if (ended) {
    return {
      status: "completed",
      label: runtimeStatusLabel("completed"),
      confidence: "high",
      reason: `检测到明确结束标记：${ended}。`,
      lastEventAt: latestTimestampIso(input.events, input.session),
      ageSeconds: ageSeconds(latestTimestampMs(input.events, input.session), nowMs),
    };
  }

  const latestFromEvents = latestEventTimestamp(input.events);
  if (latestFromEvents) {
    const age = ageSeconds(latestFromEvents.ms, nowMs);
    if (typeof age === "number" && age <= RUNNING_WINDOW_SECONDS) {
      return {
        status: "running",
        label: runtimeStatusLabel("running"),
        confidence: "medium",
        reason: `最近 ${formatAge(age)} 内仍有 trace 事件写入。`,
        lastEventAt: latestFromEvents.iso,
        ageSeconds: age,
      };
    }
    if (typeof age === "number" && age <= WAITING_WINDOW_SECONDS) {
      return {
        status: "waiting_user",
        label: runtimeStatusLabel("waiting_user"),
        confidence: "medium",
        reason: `最近事件距今 ${formatAge(age)}，未检测到结束标记，可能在等待用户继续输入。`,
        lastEventAt: latestFromEvents.iso,
        ageSeconds: age,
      };
    }
    return {
      status: "stale_unknown",
      label: runtimeStatusLabel("stale_unknown"),
      confidence: "low",
      reason: `最后 trace 事件距今 ${formatAge(age ?? 0)}，且没有明确结束标记。`,
      lastEventAt: latestFromEvents.iso,
      ageSeconds: age,
    };
  }

  const summaryMs = timestampMs(input.session?.timestamp);
  if (typeof summaryMs === "number") {
    const age = ageSeconds(summaryMs, nowMs);
    if (typeof age === "number" && age <= RUNNING_WINDOW_SECONDS) {
      return {
        status: "running",
        label: runtimeStatusLabel("running"),
        confidence: "low",
        reason: `仅基于会话摘要时间推断：最近 ${formatAge(age)} 有更新。`,
        lastEventAt: new Date(summaryMs).toISOString(),
        ageSeconds: age,
      };
    }
    if (typeof age === "number" && age <= WAITING_WINDOW_SECONDS) {
      return {
        status: "waiting_user",
        label: runtimeStatusLabel("waiting_user"),
        confidence: "low",
        reason: `仅基于会话摘要时间推断：最近 ${formatAge(age)} 有更新，可能在等待用户。`,
        lastEventAt: new Date(summaryMs).toISOString(),
        ageSeconds: age,
      };
    }
  }

  return {
    status: "stale_unknown",
    label: runtimeStatusLabel("stale_unknown"),
    confidence: "low",
    reason: "未检测到结束标记，也缺少近期事件可用于判断。",
    lastEventAt: typeof summaryMs === "number" ? new Date(summaryMs).toISOString() : undefined,
    ageSeconds: ageSeconds(summaryMs, nowMs),
  };
}

export function runtimeStatusLabel(status: RuntimeStatus): string {
  switch (status) {
    case "running":
      return "运行中";
    case "waiting_user":
      return "等待用户";
    case "completed":
      return "已结束";
    case "stale_unknown":
      return "状态未知";
  }
}

export function runtimeStatusDescription(status: RuntimeStatus): string {
  switch (status) {
    case "running":
      return "最近仍有事件写入，可能正在执行。";
    case "waiting_user":
      return "未明确结束，但近期没有持续写入，可能在等下一条用户消息。";
    case "completed":
      return "检测到明确结束标记。";
    case "stale_unknown":
      return "缺少结束标记，且最近没有事件写入。";
  }
}

function explicitEndReason(session?: RuntimeSessionSummary | null): string | null {
  if (!session) return null;
  if (session.ended_at) return "ended_at";
  if (session.end_reason) return session.end_reason;
  if (session.status && ["completed", "done", "failed", "cancelled", "canceled"].includes(session.status.toLowerCase())) {
    return session.status;
  }
  return null;
}

function latestEventTimestamp(events?: RuntimeEvent[]): { ms: number; iso: string } | null {
  const timestamps = (events ?? [])
    .map((event) => eventTimestampMs(event))
    .filter((value): value is number => typeof value === "number");
  if (timestamps.length === 0) return null;
  const ms = Math.max(...timestamps);
  return { ms, iso: new Date(ms).toISOString() };
}

function latestTimestampMs(events?: RuntimeEvent[], session?: RuntimeSessionSummary | null): number | undefined {
  return latestEventTimestamp(events)?.ms ?? timestampMs(session?.timestamp);
}

function latestTimestampIso(events?: RuntimeEvent[], session?: RuntimeSessionSummary | null): string | undefined {
  const ms = latestTimestampMs(events, session);
  return typeof ms === "number" ? new Date(ms).toISOString() : undefined;
}

function eventTimestampMs(event: RuntimeEvent): number | undefined {
  if (typeof event.normalized_timestamp === "number") return normalizeEpoch(event.normalized_timestamp);
  return timestampMs(event.timestamp);
}

function timestampMs(value?: string | number | null): number | undefined {
  if (typeof value === "number") return normalizeEpoch(value);
  if (!value) return undefined;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : undefined;
}

function normalizeEpoch(value: number): number {
  return value < 10_000_000_000 ? value * 1000 : value;
}

function normalizeNow(now?: number | Date): number {
  if (now instanceof Date) return now.getTime();
  if (typeof now === "number") return normalizeEpoch(now);
  return Date.now();
}

function ageSeconds(timestamp: number | undefined, nowMs: number): number | undefined {
  if (typeof timestamp !== "number") return undefined;
  return Math.max(0, Math.round((nowMs - timestamp) / 1000));
}

function formatAge(seconds: number): string {
  if (seconds < 60) return `${seconds} 秒`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} 分钟`;
  return `${(seconds / 3600).toFixed(1)} 小时`;
}
