export type MonitorSeverity = "normal" | "watch" | "high" | "critical";
export type MonitorRuntimeStatus = "running" | "waiting_user" | "completed" | "stale_unknown";

export interface MonitorSession {
  id: string;
  agent: string;
  project: string;
  timestamp: string;
  text?: string;
  tokens?: { input?: number; output?: number; cached?: number; total?: number; cost?: number };
  cost?: number;
  tool_counts?: Record<string, number>;
  has_plan?: boolean;
  ended_at?: string | number | null;
  end_reason?: string | null;
  status?: string | null;
}

export interface MonitorReason {
  id: string;
  label: string;
  category: "token_burn" | "tool_loop" | "human_action" | "long_running" | "failure" | "runtime";
  severity: Exclude<MonitorSeverity, "normal">;
  score: number;
  description: string;
  recommendation: string;
}

export interface MonitorRow {
  session: MonitorSession;
  score: number;
  severity: MonitorSeverity;
  runtimeStatus: MonitorRuntimeStatus;
  reasons: MonitorReason[];
  toolCalls: number;
  tokenTotal: number;
  lastActivityAt: number;
  action: string;
}

export interface MonitorSummary {
  totalSessions: number;
  attentionSessions: number;
  criticalSessions: number;
  highRiskSessions: number;
  runningSessions: number;
  humanActionSessions: number;
  tokenBurnSessions: number;
  toolLoopSessions: number;
}

export interface AgentHealthRow {
  agent: string;
  sessions: number;
  attentionSessions: number;
  criticalSessions: number;
  highRiskSessions: number;
  runningSessions: number;
  totalTokens: number;
  totalToolCalls: number;
  topReason: string;
}

const AUTH_TERMS = ["sso", "ciba", "auth failed", "401", "登录失败", "授权", "token 已过期"];
const FAILURE_TERMS = ["安装失败", "exit code 1", "error", "failed", "permission denied", "eacces"];
const TIMEOUT_TERMS = ["timeout", "timed out", "超时"];
const QUOTA_TERMS = ["rate limit", "quota", "usage limit", "limit reached", "429", "额度", "限量", "用量限制"];

export function buildAgentMonitorRows(sessions: MonitorSession[], now = Date.now()): MonitorRow[] {
  return sessions
    .map((session) => buildMonitorRow(session, now))
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return b.lastActivityAt - a.lastActivityAt;
    });
}

export function summarizeAgentMonitor(rows: MonitorRow[]): MonitorSummary {
  return {
    totalSessions: rows.length,
    attentionSessions: rows.filter((row) => row.severity !== "normal").length,
    criticalSessions: rows.filter((row) => row.severity === "critical").length,
    highRiskSessions: rows.filter((row) => row.severity === "high").length,
    runningSessions: rows.filter((row) => row.runtimeStatus === "running" || row.runtimeStatus === "waiting_user").length,
    humanActionSessions: rows.filter((row) => row.reasons.some((reason) => reason.category === "human_action")).length,
    tokenBurnSessions: rows.filter((row) => row.reasons.some((reason) => reason.category === "token_burn")).length,
    toolLoopSessions: rows.filter((row) => row.reasons.some((reason) => reason.category === "tool_loop")).length,
  };
}

export function aggregateAgentHealth(rows: MonitorRow[]): AgentHealthRow[] {
  const byAgent = new Map<string, MonitorRow[]>();
  for (const row of rows) {
    const list = byAgent.get(row.session.agent) || [];
    list.push(row);
    byAgent.set(row.session.agent, list);
  }
  return [...byAgent.entries()]
    .map(([agent, agentRows]) => {
      const reasonCounts = new Map<string, number>();
      for (const row of agentRows) {
        for (const reason of row.reasons) {
          reasonCounts.set(reason.label, (reasonCounts.get(reason.label) || 0) + 1);
        }
      }
      const topReason = [...reasonCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || "无明显异常";
      return {
        agent,
        sessions: agentRows.length,
        attentionSessions: agentRows.filter((row) => row.severity !== "normal").length,
        criticalSessions: agentRows.filter((row) => row.severity === "critical").length,
        highRiskSessions: agentRows.filter((row) => row.severity === "high").length,
        runningSessions: agentRows.filter((row) => row.runtimeStatus === "running" || row.runtimeStatus === "waiting_user").length,
        totalTokens: agentRows.reduce((sum, row) => sum + row.tokenTotal, 0),
        totalToolCalls: agentRows.reduce((sum, row) => sum + row.toolCalls, 0),
        topReason,
      };
    })
    .sort((a, b) => {
      if (b.criticalSessions !== a.criticalSessions) return b.criticalSessions - a.criticalSessions;
      if (b.highRiskSessions !== a.highRiskSessions) return b.highRiskSessions - a.highRiskSessions;
      return b.attentionSessions - a.attentionSessions;
    });
}

function buildMonitorRow(session: MonitorSession, now: number): MonitorRow {
  const tokenTotal = session.tokens?.total || 0;
  const toolCalls = Object.values(session.tool_counts || {}).reduce((sum, count) => sum + count, 0);
  const runtimeStatus = inferMonitorRuntimeStatus(session, now);
  const lastActivityAt = parseTimestamp(session.timestamp);
  const reasons: MonitorReason[] = [];
  const text = `${session.text || ""} ${session.project || ""}`.toLowerCase();

  if (tokenTotal >= 10_000_000) {
    reasons.push(reason("token-critical", "Token 消耗严重", "token_burn", "critical", 4, "会话累计 token 超过 10,000,000。", "优先复盘是否存在长会话、重复读取或上下文污染；必要时拆分新会话并生成交接包。"));
  } else if (tokenTotal >= 1_000_000) {
    reasons.push(reason("token-watch", "Token 消耗偏高", "token_burn", "watch", 2, "会话累计 token 超过 1,000,000。", "检查高 token 阶段，减少大输出进入上下文。"));
  }

  if (toolCalls >= 100) {
    reasons.push(reason("tool-high", "工具调用密集", "tool_loop", "high", 3, "工具调用超过 100 次。", "检查是否存在重复读取、失败重试或工具循环。"));
  } else if (toolCalls >= 50) {
    reasons.push(reason("tool-watch", "工具调用偏多", "tool_loop", "watch", 1, "工具调用超过 50 次。", "抽查高频工具，确认是否需要缩小任务范围。"));
  }

  if ((runtimeStatus === "running" || runtimeStatus === "waiting_user") && !session.ended_at) {
    reasons.push(reason("active-unfinished", "活跃且未结束", "runtime", "watch", 2, "会话仍可能处于运行或等待状态。", "如果持续时间较长，建议要求 agent 做阶段总结或准备交接。"));
  }

  if (session.has_plan && !session.ended_at) {
    reasons.push(reason("plan-unfinished", "计划未完成", "long_running", "watch", 1, "会话包含计划但没有结束标记。", "检查计划是否卡在某一步，必要时人工介入收敛范围。"));
  }

  if (matchesAny(text, AUTH_TERMS) || matchesAny(text, QUOTA_TERMS)) {
    reasons.push(reason("human-action", "可能需要人工参与", "human_action", "high", 3, "命中认证、授权、额度或限量相关信号。", "优先确认登录态、授权、额度；不要让 agent 继续盲目重试。"));
  }

  if (matchesAny(text, FAILURE_TERMS) || matchesAny(text, TIMEOUT_TERMS)) {
    reasons.push(reason("failure-signal", "失败/超时信号", "failure", "high", 2, "命中失败、错误或超时信号。", "打开会话详情查看异常明细，定位最早失败点。"));
  }

  const score = reasons.reduce((sum, item) => sum + item.score, 0);
  return {
    session,
    score,
    severity: severityFromScore(score, reasons),
    runtimeStatus,
    reasons,
    toolCalls,
    tokenTotal,
    lastActivityAt,
    action: actionForReasons(reasons),
  };
}

function inferMonitorRuntimeStatus(session: MonitorSession, now: number): MonitorRuntimeStatus {
  const explicitStatus = String(session.status || "").toLowerCase();
  if (session.ended_at || session.end_reason || ["completed", "done", "failed", "cancelled"].includes(explicitStatus)) {
    return "completed";
  }
  const ts = parseTimestamp(session.timestamp);
  if (!ts) return "stale_unknown";
  const ageMs = now - ts;
  if (ageMs <= 2 * 60 * 1000) return "running";
  if (ageMs <= 30 * 60 * 1000) return "waiting_user";
  return "stale_unknown";
}

function reason(
  id: string,
  label: string,
  category: MonitorReason["category"],
  severity: MonitorReason["severity"],
  score: number,
  description: string,
  recommendation: string,
): MonitorReason {
  return { id, label, category, severity, score, description, recommendation };
}

function severityFromScore(score: number, reasons: MonitorReason[]): MonitorSeverity {
  if (score >= 9 || reasons.some((item) => item.severity === "critical")) return "critical";
  if (score >= 5 || reasons.some((item) => item.severity === "high")) return "high";
  if (score > 0) return "watch";
  return "normal";
}

function actionForReasons(reasons: MonitorReason[]): string {
  if (reasons.some((item) => item.category === "human_action")) return "先人工确认登录、授权或额度";
  if (reasons.some((item) => item.category === "token_burn")) return "生成交接包并拆分会话";
  if (reasons.some((item) => item.category === "tool_loop")) return "检查工具循环和失败重试";
  if (reasons.some((item) => item.category === "long_running")) return "要求阶段总结或收敛计划";
  return "继续观察";
}

function matchesAny(text: string, terms: string[]): boolean {
  return terms.some((term) => text.includes(term.toLowerCase()));
}

function parseTimestamp(timestamp: string): number {
  const parsed = new Date(timestamp).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}
