import type { QualityEvidence, QualityInsight, QualitySeverity } from "./sessionQualityInsights";

export interface HandoffEvent {
  type?: string;
  timestamp?: string;
  role?: string;
  payload?: unknown;
  message?: unknown;
  toolCalls?: unknown[];
}

export interface HandoffSignal {
  id: string;
  title: string;
  severity: QualitySeverity;
  description: string;
  recommendation: string;
  evidence: QualityEvidence[];
}

export interface HandoffPacketInput {
  sessionId: string;
  currentAgent?: string | null;
  cwd?: string | null;
  signals: HandoffSignal[];
  events: HandoffEvent[];
}

export interface HandoffTargetOption {
  id: string;
  label: string;
  description: string;
  commandTemplate: string;
}

export interface HandoffTarget extends HandoffTargetOption {
  commandPreview: string;
}

const QUOTA_TERMS = [
  "rate limit",
  "quota",
  "usage limit",
  "limit reached",
  "429",
  "too many requests",
  "用量限制",
  "额度",
  "限量",
  "达到上限",
];

export const handoffTargetOptions: HandoffTargetOption[] = [
  {
    id: "codex",
    label: "Codex",
    description: "复制交接包后，在 Codex 中开启一个聚焦的新任务。",
    commandTemplate: "codex -C {cwd} \"请读取交接包 {handoff_file} 并继续\"",
  },
  {
    id: "claude",
    label: "Claude Code",
    description: "复制交接包后，让 Claude Code 接手工程实现或复盘。",
    commandTemplate: "claude \"请读取交接包 {handoff_file} 并继续\"",
  },
  {
    id: "opencode",
    label: "OpenCode",
    description: "复制交接包后，用 OpenCode 作为替代执行 agent。",
    commandTemplate: "opencode run --cwd {cwd} --prompt-file {handoff_file}",
  },
  {
    id: "grok",
    label: "Grok",
    description: "复制交接包后，用 Grok 做分析、排错或第二意见。",
    commandTemplate: "grok --cwd {cwd} --prompt-file {handoff_file}",
  },
  {
    id: "pi",
    label: "Pi",
    description: "复制交接包后，用本地 Pi 命令模板继续；具体参数可后续配置。",
    commandTemplate: "pi --cwd {cwd} --prompt-file {handoff_file}",
  },
];

export function detectHandoffSignals(events: HandoffEvent[], qualityInsights: QualityInsight[]): HandoffSignal[] {
  const signals: HandoffSignal[] = [];
  const quotaEvidence = matchingEvidence(events, (event) => {
    const text = eventText(event);
    return QUOTA_TERMS.some((term) => text.includes(term.toLowerCase()));
  });

  if (quotaEvidence.length > 0) {
    signals.push({
      id: "quota-limit",
      title: "额度/限量瓶颈",
      severity: "high",
      description: "检测到 rate limit、quota、usage limit、429 或额度上限信号，当前 agent 可能无法继续稳定推进。",
      recommendation: "建议先生成交接包，由人确认目标 agent 后再继续；交接前检查工作树状态，避免另一个 agent 重复修改或覆盖未提交变更。",
      evidence: quotaEvidence,
    });
  }

  for (const insight of qualityInsights.slice(0, 3)) {
    if (insight.severity === "watch" && insight.id !== "long-running") continue;
    signals.push({
      id: `quality-${insight.id}`,
      title: insight.title,
      severity: insight.severity,
      description: insight.description,
      recommendation: insight.recommendation,
      evidence: insight.evidence,
    });
  }

  return uniqueSignals(signals);
}

export function buildHandoffPacket(input: HandoffPacketInput): string {
  const userGoal = firstUserText(input.events) || "未捕获到明确用户目标，请先根据会话页面确认任务目标。";
  const latestAssistant = lastAssistantText(input.events) || "未捕获到最近回复，请先查看原会话最近几步。";
  const toolSummary = summarizeTools(input.events);
  const riskLines = input.signals.length > 0
    ? input.signals.map((signal) => `- ${severityLabel(signal.severity)}：${signal.title}。${signal.description}`)
    : ["- 暂未检测到明确异常；本交接主要用于更换执行 agent 或降低上下文压力。"];
  const evidenceLines = input.signals.flatMap((signal) =>
    signal.evidence.slice(0, 2).map((item) => `- step ${item.step} ${item.type}：${item.snippet}`)
  );

  return [
    "# Agent 交接包",
    "",
    "## 基本信息",
    `- 原会话：${input.sessionId}`,
    `- 原 agent：${input.currentAgent || "未知"}`,
    `- 工作目录：${input.cwd || "未识别，请在接手前确认 cwd"}`,
    "",
    "## 当前目标",
    `- ${userGoal}`,
    "",
    "## 当前状态",
    `- 最近回复：${latestAssistant}`,
    `- 工具调用概览：${toolSummary}`,
    "",
    "## 交接原因和风险",
    ...riskLines,
    "",
    "## 证据摘录",
    ...(evidenceLines.length > 0 ? evidenceLines : ["- 暂无异常证据摘录，请查看原会话详情。"]),
    "",
    "## 接手建议",
    "- 请先检查 git 状态，确认未提交变更和当前分支。",
    "- 不要重复原会话已经失败的尝试；先复核上面的风险和证据。",
    "- 先用 3-5 句话复述你理解的目标、当前状态和下一步计划，再开始修改。",
    "- 如果发现需要登录、授权、付费额度或人工确认，请停止并明确请求用户参与。",
  ].join("\n");
}

export function buildHandoffTarget(targetId: string, cwd?: string | null): HandoffTarget {
  const option = handoffTargetOptions.find((target) => target.id === targetId) ?? {
    id: "custom",
    label: "自定义 Agent",
    description: "复制交接包后，粘贴到你选择的本地 agent。",
    commandTemplate: "自定义命令 --cwd {cwd} --prompt-file {handoff_file}",
  };
  return {
    ...option,
    commandPreview: option.commandTemplate
      .replaceAll("{cwd}", shellPlaceholder(cwd || "<cwd>"))
      .replaceAll("{handoff_file}", "{handoff_file}"),
  };
}

function matchingEvidence(events: HandoffEvent[], predicate: (event: HandoffEvent) => boolean): QualityEvidence[] {
  const evidence: QualityEvidence[] = [];
  for (let step = 0; step < events.length; step += 1) {
    const event = events[step];
    if (!predicate(event)) continue;
    evidence.push({
      step,
      type: event.type || payloadType(event) || "event",
      timestamp: event.timestamp,
      snippet: snippetFor(event),
    });
    if (evidence.length >= 5) break;
  }
  return evidence;
}

function firstUserText(events: HandoffEvent[]): string | undefined {
  for (const event of events) {
    const text = userText(event);
    if (text) return text;
  }
  return undefined;
}

function lastAssistantText(events: HandoffEvent[]): string | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const text = assistantText(events[index]);
    if (text) return text;
  }
  return undefined;
}

function summarizeTools(events: HandoffEvent[]): string {
  const counts = new Map<string, number>();
  for (const event of events) {
    for (const name of toolNames(event)) {
      counts.set(name, (counts.get(name) || 0) + 1);
    }
  }
  const top = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([name, count]) => `${name} x${count}`);
  return top.length > 0 ? top.join("，") : "未捕获到工具调用";
}

function userText(event: HandoffEvent): string | undefined {
  const payload = asRecord(event.payload);
  const message = asRecord(event.message);
  if (event.type === "event_msg" && payload?.type === "user_message") return compactText(payload.message);
  const role = firstString([event.role, message?.role, payload?.role]);
  if (event.type === "user" || role === "user" || event.type === "request_item") {
    return visibleText(message?.content ?? payload?.content ?? payload?.text ?? event.payload);
  }
  if (event.type === "response_item" && payload?.type === "message" && payload.role === "user") {
    return visibleText(payload.content);
  }
  return undefined;
}

function assistantText(event: HandoffEvent): string | undefined {
  const payload = asRecord(event.payload);
  const message = asRecord(event.message);
  if (event.type === "event_msg" && payload?.type === "agent_message") return compactText(payload.message);
  const role = firstString([event.role, message?.role, payload?.role]);
  if (event.type === "assistant" || role === "assistant" || role === "model") {
    return compactText(message?.content ?? payload?.content ?? payload?.text ?? event.payload);
  }
  if (event.type === "response_item" && payload?.type === "message" && payload.role === "assistant") {
    return compactText(payload.content);
  }
  return undefined;
}

function toolNames(event: HandoffEvent): string[] {
  const names: string[] = [];
  if (Array.isArray(event.toolCalls)) {
    for (const call of event.toolCalls) {
      const record = asRecord(call);
      const name = firstString([record?.name]);
      if (name) names.push(name);
    }
  }
  const payload = asRecord(event.payload);
  const payloadTypeValue = typeof payload?.type === "string" ? payload.type : "";
  if (payloadTypeValue === "function_call" || payloadTypeValue === "tool_use" || payloadTypeValue === "tool.call") {
    const name = firstString([payload?.name]);
    if (name) names.push(name);
  }
  return names;
}

function compactText(value: unknown): string | undefined {
  const text = textFromValue(value).replace(/\s+/g, " ").trim();
  return text ? text.slice(0, 260) : undefined;
}

function visibleText(value: unknown): string | undefined {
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
      return firstString([record?.text, record?.input_text, record?.value]) || "";
    }).filter(Boolean).join(" ");
  }
  const record = asRecord(value);
  if (!record) return "";
  return firstString([record.text, record.content, record.message, record.value]) || JSON.stringify(value).slice(0, 260);
}

function eventText(event: HandoffEvent): string {
  return JSON.stringify(event.payload ?? event.message ?? event).toLowerCase();
}

function snippetFor(event: HandoffEvent): string {
  return JSON.stringify(event.payload ?? event.message ?? event).replace(/\s+/g, " ").slice(0, 240);
}

function payloadType(event: HandoffEvent): string | undefined {
  const payload = asRecord(event.payload);
  return typeof payload?.type === "string" ? payload.type : undefined;
}

function uniqueSignals(signals: HandoffSignal[]): HandoffSignal[] {
  const seen = new Set<string>();
  return signals.filter((signal) => {
    if (seen.has(signal.id)) return false;
    seen.add(signal.id);
    return true;
  });
}

function severityLabel(severity: QualitySeverity): string {
  if (severity === "critical") return "严重";
  if (severity === "high") return "高风险";
  return "需关注";
}

function shellPlaceholder(value: string): string {
  return value.includes(" ") ? `"${value.replaceAll('"', '\\"')}"` : value;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function firstString(values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === "string" && value.trim().length > 0)?.trim();
}
