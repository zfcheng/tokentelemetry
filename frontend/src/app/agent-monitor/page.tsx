"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  Clock,
  Filter,
  Hand,
  ShieldAlert,
  Wrench,
  Zap,
} from "lucide-react";

import { useResource } from "@/lib/api";
import { formatTokens } from "@/lib/format";
import {
  aggregateAgentHealth,
  buildAgentMonitorRows,
  summarizeAgentMonitor,
  type MonitorRow,
  type MonitorSeverity,
  type MonitorSession,
} from "@/lib/agentMonitor";
import {
  PageHeader,
  StatTile,
  Section,
  Card,
  CardHeader,
  CardTitle,
  CardEyebrow,
  Table,
  THead,
  TBody,
  TR,
  TH,
  TD,
  AgentBadge,
  Badge,
  Button,
  Skeleton,
} from "@/components/ui";

type SeverityFilter = "attention" | "critical" | "high" | "watch" | "all";

const FILTERS: Array<{ key: SeverityFilter; label: string }> = [
  { key: "attention", label: "Needs attention" },
  { key: "critical", label: "Critical" },
  { key: "high", label: "High risk" },
  { key: "watch", label: "Watch" },
  { key: "all", label: "All sessions" },
];

export default function AgentMonitorPage() {
  const sessionsRes = useResource<MonitorSession[]>("/sessions", { pollMs: 15_000, initial: [] });
  const [filter, setFilter] = useState<SeverityFilter>("attention");
  const [agentFilter, setAgentFilter] = useState("all");
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, []);

  const rows = useMemo(
    () => buildAgentMonitorRows(sessionsRes.data ?? [], now),
    [sessionsRes.data, now],
  );
  const summary = useMemo(() => summarizeAgentMonitor(rows), [rows]);
  const agentRows = useMemo(() => aggregateAgentHealth(rows), [rows]);
  const agents = useMemo(() => agentRows.map((row) => row.agent), [agentRows]);

  const visibleRows = rows.filter((row) => {
    if (agentFilter !== "all" && row.session.agent !== agentFilter) return false;
    if (filter === "all") return true;
    if (filter === "attention") return row.severity !== "normal";
    return row.severity === filter;
  });
  const loading = sessionsRes.loading && rows.length === 0;

  return (
    <div className="px-8 py-8 max-w-[1600px] mx-auto space-y-8 pb-20">
      <PageHeader
        eyebrow="Operations"
        title="Agent Monitor"
        description="全局观察本地 agent 会话质量，优先发现长时间运行、token burn、工具循环和需要人工参与的会话。"
        icon={<ShieldAlert size={20} strokeWidth={2.25} />}
        actions={
          <Badge variant="success" size="sm" className="h-9 px-2.5">
            <span className="relative flex w-1.5 h-1.5">
              <span className="absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-60 animate-ping" />
              <span className="relative inline-flex rounded-full h-1.5 w-1.5 bg-emerald-400" />
            </span>
            Live
          </Badge>
        }
      />

      <Section title="Quality overview">
        <div className="grid grid-cols-2 xl:grid-cols-4 gap-4">
          <StatTile
            label="Need attention"
            value={loading ? <Skeleton className="h-8 w-16" /> : summary.attentionSessions.toLocaleString()}
            hint={`${summary.totalSessions.toLocaleString()} total sessions`}
            icon={<AlertTriangle size={16} />}
            accent="var(--tt-warn)"
          />
          <StatTile
            label="Critical"
            value={loading ? <Skeleton className="h-8 w-16" /> : summary.criticalSessions.toLocaleString()}
            hint="严重 token、工具循环或多重风险"
            icon={<ShieldAlert size={16} />}
            accent="var(--tt-danger)"
          />
          <StatTile
            label="Active"
            value={loading ? <Skeleton className="h-8 w-16" /> : summary.runningSessions.toLocaleString()}
            hint="运行中或等待用户的会话"
            icon={<Activity size={16} />}
            accent="var(--tt-success)"
          />
          <StatTile
            label="Needs human"
            value={loading ? <Skeleton className="h-8 w-16" /> : summary.humanActionSessions.toLocaleString()}
            hint="认证、授权、额度等人工介入信号"
            icon={<Hand size={16} />}
            accent="var(--tt-info)"
          />
        </div>
      </Section>

      <div className="grid grid-cols-1 xl:grid-cols-[1fr_360px] gap-6">
        <Section title="Sessions to watch">
          <Card padding="none">
            <div className="px-5 py-4 border-b border-[var(--tt-border)] flex items-center justify-between gap-3 flex-wrap">
              <div className="flex items-center gap-2 flex-wrap">
                <Filter size={14} className="text-[var(--tt-fg-dim)]" />
                {FILTERS.map((item) => (
                  <button
                    key={item.key}
                    onClick={() => setFilter(item.key)}
                    className={`h-8 px-2.5 rounded-md border text-[11px] font-medium transition-colors ${
                      filter === item.key
                        ? "border-[var(--tt-brand)] text-[var(--tt-brand)] bg-[var(--tt-brand-glow)]"
                        : "border-[var(--tt-border)] text-[var(--tt-fg-muted)] hover:text-[var(--tt-fg)] tt-tint-1"
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
              <select
                value={agentFilter}
                onChange={(event) => setAgentFilter(event.target.value)}
                className="h-8 rounded-md border border-[var(--tt-border)] bg-[var(--tt-panel)] px-2 text-[12px] text-[var(--tt-fg)] outline-none"
              >
                <option value="all">All agents</option>
                {agents.map((agent) => (
                  <option key={agent} value={agent}>{agent}</option>
                ))}
              </select>
            </div>

            <Table>
              <THead>
                <TR>
                  <TH>Risk</TH>
                  <TH>Session</TH>
                  <TH>Agent</TH>
                  <TH>Status</TH>
                  <TH>Signals</TH>
                  <TH>Tokens</TH>
                  <TH>Tools</TH>
                  <TH>Action</TH>
                </TR>
              </THead>
              <TBody>
                {loading ? (
                  Array.from({ length: 6 }).map((_, index) => (
                    <TR key={index}>
                      <TD colSpan={8}><Skeleton className="h-8 w-full" /></TD>
                    </TR>
                  ))
                ) : visibleRows.length === 0 ? (
                  <TR>
                    <TD colSpan={8} className="text-center text-[var(--tt-fg-muted)] py-10">
                      当前筛选条件下没有需要展示的会话。
                    </TD>
                  </TR>
                ) : (
                  visibleRows.slice(0, 80).map((row) => (
                    <MonitorSessionRow key={`${row.session.agent}-${row.session.id}`} row={row} />
                  ))
                )}
              </TBody>
            </Table>
          </Card>
        </Section>

        <div className="space-y-6">
          <Section title="By agent">
            <div className="space-y-3">
              {agentRows.map((row) => (
                <Card key={row.agent} padding="sm">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <AgentBadge agent={row.agent} />
                      <div className="mt-2 text-[11px] text-[var(--tt-fg-muted)] truncate" title={row.topReason}>
                        常见问题：{row.topReason}
                      </div>
                    </div>
                    <div className="text-right shrink-0">
                      <div className="text-[18px] font-semibold tabular text-[var(--tt-fg)]">{row.attentionSessions}</div>
                      <div className="text-[9px] uppercase tracking-[0.14em] text-[var(--tt-fg-dim)]">关注</div>
                    </div>
                  </div>
                  <div className="mt-3 grid grid-cols-3 gap-2 text-center">
                    <MiniStat label="Sessions" value={row.sessions.toLocaleString()} />
                    <MiniStat label="Tokens" value={formatTokens(row.totalTokens)} />
                    <MiniStat label="Tools" value={row.totalToolCalls.toLocaleString()} />
                  </div>
                </Card>
              ))}
            </div>
          </Section>

          <Card>
            <CardHeader>
              <div>
                <CardEyebrow>Signals</CardEyebrow>
                <CardTitle><Zap size={14} /> Risk mix</CardTitle>
              </div>
            </CardHeader>
            <div className="grid grid-cols-2 gap-3">
              <SignalPill icon={<Zap size={13} />} label="Token burn" value={summary.tokenBurnSessions} />
              <SignalPill icon={<Wrench size={13} />} label="Tool loop" value={summary.toolLoopSessions} />
              <SignalPill icon={<Hand size={13} />} label="Human needed" value={summary.humanActionSessions} />
              <SignalPill icon={<Clock size={13} />} label="Active" value={summary.runningSessions} />
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
}

function MonitorSessionRow({ row }: { row: MonitorRow }) {
  const href = `/sessions/${row.session.id}?agent=${encodeURIComponent(row.session.agent)}&from=${encodeURIComponent("/agent-monitor")}`;
  return (
    <TR interactive>
      <TD>
        <SeverityBadge severity={row.severity} score={row.score} />
      </TD>
      <TD>
        <div className="max-w-[320px]">
          <Link href={href} className="font-mono text-[11px] text-[var(--tt-brand)] hover:underline">
            {row.session.id.slice(0, 12)}…
          </Link>
          <div className="mt-1 text-[11px] text-[var(--tt-fg-muted)] truncate" title={row.session.text || row.session.project}>
            {row.session.text || row.session.project}
          </div>
        </div>
      </TD>
      <TD><AgentBadge agent={row.session.agent} /></TD>
      <TD><RuntimePill status={row.runtimeStatus} /></TD>
      <TD>
        <div className="flex flex-wrap gap-1.5 max-w-[360px]">
          {row.reasons.slice(0, 3).map((reason) => (
            <span
              key={reason.id}
              title={reason.recommendation}
              className="rounded border border-[var(--tt-border)] bg-[var(--tt-sunken)] px-1.5 py-1 text-[10px] text-[var(--tt-fg-muted)]"
            >
              {reason.label}
            </span>
          ))}
          {row.reasons.length > 3 && (
            <span className="text-[10px] text-[var(--tt-fg-dim)]">+{row.reasons.length - 3}</span>
          )}
        </div>
      </TD>
      <TD className="font-mono text-[11px] tabular">{formatTokens(row.tokenTotal)}</TD>
      <TD className="font-mono text-[11px] tabular">{row.toolCalls.toLocaleString()}</TD>
      <TD>
        <div className="flex items-center gap-2">
          <span className="max-w-[220px] truncate text-[11px] text-[var(--tt-fg-muted)]" title={row.action}>{row.action}</span>
          <Link href={href}>
            <Button variant="secondary" size="sm">
              <ArrowUpRight size={12} />
              Open
            </Button>
          </Link>
        </div>
      </TD>
    </TR>
  );
}

function SeverityBadge({ severity, score }: { severity: MonitorSeverity; score: number }) {
  const variant = severity === "critical" ? "danger" : severity === "high" ? "warn" : severity === "watch" ? "info" : "neutral";
  const label = severity === "critical" ? "严重" : severity === "high" ? "高风险" : severity === "watch" ? "需关注" : "正常";
  return <Badge variant={variant} size="xs">{label} · {score}</Badge>;
}

function RuntimePill({ status }: { status: string }) {
  const label = status === "running" ? "运行中" : status === "waiting_user" ? "等待用户" : status === "completed" ? "已结束" : "未知";
  const tone = status === "running" ? "text-[var(--tt-success-fg)] border-[var(--tt-success-bd)] bg-[var(--tt-success-bg)]" :
    status === "waiting_user" ? "text-[var(--tt-warn-fg)] border-[var(--tt-warn-bd)] bg-[var(--tt-warn-bg)]" :
      "text-[var(--tt-fg-muted)] border-[var(--tt-border)] tt-tint-1";
  return <span className={`inline-flex items-center rounded px-2 py-1 text-[10px] border ${tone}`}>{label}</span>;
}

function MiniStat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded border border-[var(--tt-border)] bg-[var(--tt-sunken)] px-2 py-2">
      <div className="text-[9px] uppercase tracking-[0.14em] text-[var(--tt-fg-dim)]">{label}</div>
      <div className="mt-1 text-[11px] font-semibold tabular text-[var(--tt-fg)]">{value}</div>
    </div>
  );
}

function SignalPill({ icon, label, value }: { icon: React.ReactNode; label: string; value: number }) {
  return (
    <div className="rounded border border-[var(--tt-border)] bg-[var(--tt-sunken)] p-3">
      <div className="flex items-center gap-1.5 text-[10px] text-[var(--tt-fg-dim)]">
        {icon}
        {label}
      </div>
      <div className="mt-2 text-[18px] font-semibold tabular text-[var(--tt-fg)]">{value.toLocaleString()}</div>
    </div>
  );
}
