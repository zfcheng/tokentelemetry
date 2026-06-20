"use client";

import React, { useEffect, useState, useMemo, useRef, useCallback } from "react";
import { useParams, useSearchParams, useRouter } from "next/navigation";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { ArrowLeft, Brain, Code, MessageSquare, Terminal, User, FileText, Activity, Zap, Info, Sparkles, GitBranch, LayoutPanelLeft, ListMusic, ChevronRight, ChevronLeft, Play, Pause, Wrench, Cpu, Folder, AlertTriangle, Hash, Clock, FileCode, Settings2, ChevronDown, ChevronUp, Copy, RefreshCw } from "lucide-react";
import Link from "next/link";
import { format } from "date-fns";
import { AgentBadge, Badge, Button, Skeleton } from "@/components/ui";
import SourceBadge from "@/components/SourceBadge";
import CopilotSourceBadge from "@/components/CopilotSourceBadge";
import AntigravitySourceBadge from "@/components/AntigravitySourceBadge";
import SummaryPanel from "@/components/summarizer/SummaryPanel";
import { apiFetch, artifactUrl } from "@/lib/api";
import { formatTokens, formatCost } from "@/lib/format";
import { resolveSessionBackTarget } from "@/lib/navigation";
import { buildContextUsageTurns, collectTurnDetails, type ContextUsageEvent, type ContextUsageTurn } from "@/lib/contextUsage";
import { analyzeSessionQuality, type QualityEvent, type QualityInsight, type QualitySeverity } from "@/lib/sessionQualityInsights";
import {
  inferSessionRuntimeStatus,
  runtimeStatusDescription,
  type RuntimeEvent,
  type RuntimeStatus,
  type RuntimeStatusResult,
} from "@/lib/sessionRuntimeStatus";
import { canOpenResumeTerminal, resumeCommandText, resumeTargetMessage, type ResumeTarget } from "@/lib/sessionResume";
import { buildModelSegments, type ModelSegment } from "@/lib/modelSegments";
import {
  buildHandoffPacket,
  buildHandoffTarget,
  detectHandoffSignals,
  handoffTargetOptions,
  type HandoffSignal,
  type HandoffTarget,
} from "@/lib/sessionHandoff";

interface Artifact {
  name: string;
  path: string;
  type: 'video' | 'image' | 'document' | 'terminal';
}

interface Session {
  id: string;
  agent: string;
  project: string;
  timestamp: string;
  display?: string;
  text?: string;
  mcp_tools: string[];
  subagents: string[];
  has_plan: boolean;
  plans: any[];
  model?: string;
  models_used?: string[];
  tokens?: { input: number; output: number; cached: number; total: number; cost?: number };
  cost?: number;
  artifacts?: Artifact[];
  /** Copilot-only: which surface (cli vs vscode) */
  copilot_source?: string;
  /** Antigravity-only: which surface (cli / ide / app) */
  antigravity_source?: string;
  /** Hermes-only */
  source_subtype?: string;
  parent_session_id?: string | null;
  end_reason?: string | null;
  ended_at?: string | number | null;
  status?: string | null;
}

interface Event {
  id?: string;
  type: string;
  role?: string;
  timestamp?: string;
  normalized_timestamp?: number;
  payload?: any;
  message?: any;
  attachment?: any;
  toolUseResult?: any;
  uuid?: string;
  content?: any;
  thoughts?: any[];
  toolCalls?: any[];
}

type StepKind = "user" | "assistant" | "reasoning" | "tool" | "tool_result" | "meta" | "other";

interface Step {
  idx: number;
  kind: StepKind;
  label: string;
  ts?: number;
}

function eventKind(evt: Event): StepKind {
  const type = evt.type;
  const role = evt.role || evt.message?.role;
  const payloadType = (evt.payload as any)?.type;

  // Codex event_msg sub-types
  if (type === "event_msg" && payloadType === "user_message") return "user";
  if (type === "event_msg" && payloadType === "agent_message") return "assistant";
  if (type === "event_msg" && payloadType === "agent_reasoning") return "reasoning";
  if (type === "event_msg" && payloadType === "function_call_output") return "tool_result";
  // Codex function_call_output as response_item
  if (type === "response_item" && payloadType === "function_call_output") return "tool_result";

  if (type === "session_meta" || type === "event_msg" || type === "turn_context") return "meta";
  if (type === "agent_reasoning" || evt.thoughts || payloadType === "reasoning" || type === "assistant_thinking") return "reasoning";

  if (Array.isArray(evt.payload) && (evt.payload as any[]).some((p: any) => p.kind === "thinking" || p.type === "thinking")) return "reasoning";
  if (role === "assistant" && Array.isArray(evt.message?.content) && evt.message.content.some((c: any) => c.type === "thinking" || c.type === "thought")) return "reasoning";
  if (evt.toolCalls || payloadType === "function_call" || payloadType === "tool_use") return "tool";
  if (role === "assistant" && Array.isArray(evt.message?.content) && evt.message.content.some((c: any) => c.type === "tool_use")) return "tool";
  if ((type === "user" || role === "user") && Array.isArray(evt.message?.content) && evt.message.content.some((c: any) => c.type === "tool_result")) return "tool_result";
  if (type === "user" || role === "user" || (type === "response_item" && evt.payload?.role === "user") || type === "request_item") return "user";
  if (type === "assistant" || role === "assistant" || role === "model" || role === "gemini" || type === "model" || type === "gemini" || (type === "response_item" && evt.payload?.role === "assistant" && evt.payload?.type === "message")) return "assistant";
  return "other";
}

/* Normalize a raw trace payload (session detail or subagent transcript) into
   renderable events — shared by the main trace fetch and the subagent
   drill-in viewer so both filter the same noise. */
function normalizeTraceEvents(agent: string | null, data: any): Event[] {
  let evts: any[] = [];
  if (agent === "gemini" || agent === "antigravity") {
    evts = (data?.messages || []).map((m: any) => ({
      ...m,
      type: m.type === "gemini" ? "assistant" : m.type,
    }));
  } else {
    evts = Array.isArray(data) ? data : [];
  }
  if (data && typeof data === "object" && !Array.isArray(data) && data.error) {
    evts = [];
  }
  if (agent === "codex") {
    evts = evts.filter((e: any) => {
      if (e.type === "turn_context") return false;
      if (e.type === "event_msg" && e.payload?.type === "token_count") return false;
      return true;
    });
  }
  if (agent === "claude" || agent === "cursor") {
    const NOISE_TYPES = new Set([
      "last-prompt", "permission-mode", "ai-title", "file-history-snapshot",
      "queue-operation", "attachment", "system",
    ]);
    evts = evts.filter((e: any) => {
      if (NOISE_TYPES.has(e.type)) return false;
      if (e.type === "user" && e.isMeta) return false;
      const c = e.message?.content;
      if (e.type === "user" && typeof c === "string" && c.startsWith("<local-command-")) return false;
      return true;
    });
  }
  return evts;
}

function normalizeTs(evt: Event): number | undefined {
  if (typeof evt.normalized_timestamp === "number") return evt.normalized_timestamp;
  if (evt.timestamp) {
    const t = new Date(evt.timestamp).getTime();
    if (!Number.isNaN(t)) return t;
  }
  return undefined;
}

const stepRingClass: Record<StepKind, string> = {
  user: "ring-2 ring-blue-500/70",
  assistant: "ring-2 ring-emerald-500/70",
  reasoning: "ring-2 ring-amber-500/70",
  tool: "ring-2 ring-sky-500/70",
  tool_result: "ring-2 ring-slate-500/70",
  meta: "ring-2 ring-slate-600/60",
  other: "ring-2 ring-slate-600/60",
};

function stepLabel(evt: Event, kind: StepKind): string {
  if (kind === "tool") {
    if (evt.toolCalls?.[0]) return evt.toolCalls[0].name;
    const tu = Array.isArray(evt.message?.content) ? evt.message.content.find((c: any) => c.type === "tool_use") : null;
    if (tu) return tu.name;
    if (evt.payload?.type === "function_call" || evt.payload?.type === "tool_use") return (evt.payload as any).name;
  }
  if (kind === "user") {
    // Codex event_msg user_message
    if (evt.type === "event_msg" && (evt.payload as any)?.type === "user_message") {
      return ((evt.payload as any).message || "User Query").slice(0, 40);
    }
    const c = evt.message?.content || evt.payload?.content;
    const text = Array.isArray(c) ? c.map((p: any) => p.text || p.input_text).filter(Boolean).join(" ") : (typeof c === "string" ? c : "");
    return (text || "User Query").slice(0, 40);
  }
  if (kind === "assistant") return "Response";
  if (kind === "reasoning") return "Reasoning";
  if (kind === "tool_result") return "Tool output";
  if (kind === "meta") return evt.type;
  return evt.type || "event";
}

export default function SessionDetailPage() {
  const params = useParams();
  const router = useRouter();
  const id = params?.id as string;
  const searchParams = useSearchParams();
  const agent = searchParams.get("agent");
  const fromParam = searchParams.get("from");
  const initialTab = (() => {
    const t = searchParams.get("tab");
    return t === "tools" || t === "artifacts" || t === "raw" || t === "context" ? t : "context";
  })();

  const [events, setEvents] = useState<Event[]>([]);
  const [rawEvents, setRawEvents] = useState<ContextUsageEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [sessionInfo, setSessionInfo] = useState<Session | null>(null);
  const [hermesOverlay, setHermesOverlay] = useState<any | null>(null);
  const [allHermesSessions, setAllHermesSessions] = useState<Session[] | null>(null);
  const [grokForensics, setGrokForensics] = useState<any | null>(null);
  const [delegation, setDelegation] = useState<any | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [resumeTarget, setResumeTarget] = useState<ResumeTarget | null>(null);
  const [resumeActionStatus, setResumeActionStatus] = useState<string | null>(null);
  const [resumeCopyStatus, setResumeCopyStatus] = useState<string | null>(null);
  const [openingResume, setOpeningResume] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [lastRefreshedAt, setLastRefreshedAt] = useState<number | null>(null);
  const [selectedHandoffAgent, setSelectedHandoffAgent] = useState("codex");
  const [handoffCopyStatus, setHandoffCopyStatus] = useState<string | null>(null);
  // Subagent drill-in: holds the spawn entry whose trace is open in the
  // slide-over viewer. Parent trace state (scrubber, tabs) stays untouched.
  const [subagentView, setSubagentView] = useState<any | null>(null);

  // Trace View States
  const [splitView, setSplitView] = useState(false);
  const [playbackIndex, setPlaybackIndex] = useState(1000);
  const [isPlaying, setIsPlaying] = useState(false);
  const [sidebarTab, setSidebarTab] = useState<"context" | "tools" | "artifacts" | "raw">(initialTab);
  const [activeStep, setActiveStep] = useState<number | null>(null);
  const [timelineOpen, setTimelineOpen] = useState(true);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [projectConfig, setProjectConfig] = useState<any>(null);
  const stepRefs = useRef<Record<number, HTMLDivElement | null>>({});

  const loadSessionData = useCallback(async (mode: "initial" | "manual" = "initial") => {
    if (!id || !agent) return;
    if (mode === "initial") setLoading(true);
    setRefreshing(true);
    setResumeActionStatus(null);

    try {
      const [sessionsResult, traceResult, hermesResult, grokResult, delegationResult, resumeResult] = await Promise.allSettled([
        apiFetch(`/sessions`).then(res => res.json()),
        apiFetch(`/sessions/${id}?agent=${agent}`).then(res => res.json()),
        agent === "hermes"
          ? apiFetch(`/sessions/${id}/hermes-overlay`).then(res => res.json())
          : Promise.resolve(null),
        agent === "grok"
          ? apiFetch(`/sessions/${id}/grok-forensics`).then(res => res.json())
          : Promise.resolve(null),
        ["claude", "cursor", "opencode", "hermes", "grok", "codex", "antigravity"].includes(agent)
          ? apiFetch(`/sessions/${id}/delegation?agent=${agent}`).then(res => res.json())
          : Promise.resolve(null),
        ["codex", "claude"].includes(agent)
          ? apiFetch(`/sessions/${id}/resume-target?agent=${agent}`).then(res => res.json())
          : Promise.resolve({
              supported: false,
              kind: "not_supported",
              capabilities: [],
              reason: "当前 agent 暂不支持继续工作入口。",
            }),
      ]);

      if (sessionsResult.status === "fulfilled") {
        const sessions = sessionsResult.value;
        const info = Array.isArray(sessions) ? sessions.find((s: any) => s.id === id) : null;
        if (info) setSessionInfo(info);
        setAllHermesSessions(agent === "hermes" && Array.isArray(sessions)
          ? sessions.filter((s: any) => s.agent === "hermes")
          : null);
      }

      if (traceResult.status === "fulfilled") {
        const data = traceResult.value;
        setRawEvents(Array.isArray(data) ? data : data?.messages || []);
        const evts = normalizeTraceEvents(agent, data);
        setEvents(evts);
        setPlaybackIndex(evts.length);
      } else {
        console.error("Failed to fetch session detail:", traceResult.reason);
        setRawEvents([]);
      }

      setHermesOverlay(hermesResult.status === "fulfilled" ? hermesResult.value : null);
      setGrokForensics(grokResult.status === "fulfilled" ? grokResult.value : null);
      setDelegation(delegationResult.status === "fulfilled" && delegationResult.value?.supported ? delegationResult.value : null);
      setResumeTarget(resumeResult.status === "fulfilled" ? resumeResult.value : {
        supported: false,
        kind: "not_supported",
        capabilities: [],
        reason: "继续工作入口识别失败。",
      });
      setLastRefreshedAt(Date.now());
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [id, agent]);

  useEffect(() => {
    loadSessionData("initial");
  }, [loadSessionData]);

  useEffect(() => {
    const timer = window.setInterval(() => setNowTick(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, []);

  // Timeline Auto-play logic
  useEffect(() => {
    if (!isPlaying) return;
    const interval = setInterval(() => {
      setPlaybackIndex((prev) => {
        if (prev >= events.length) {
          setIsPlaying(false);
          return prev;
        }
        const next = prev + 1;
        const target = next - 1;
        setActiveStep(target);
        requestAnimationFrame(() => {
          stepRefs.current[target]?.scrollIntoView({ behavior: "smooth", block: "center" });
        });
        return next;
      });
    }, 600);
    return () => clearInterval(interval);
  }, [isPlaying, events.length]);

  const togglePlay = () => {
    if (!isPlaying && playbackIndex >= events.length) {
      setPlaybackIndex(0);
      setActiveStep(null);
    }
    setIsPlaying((v) => !v);
  };

  const visibleEvents = useMemo(() => {
     return events.slice(0, playbackIndex);
  }, [events, playbackIndex]);

  // SAFE Helper to check content for a type (Fixes TypeError)
  const hasContentType = (event: Event, type: string) => {
    const content = event.message?.content;
    if (Array.isArray(content)) {
      return content.some((c: any) => c.type === type);
    }
    return false;
  };

  // Steps for left index
  const steps: Step[] = useMemo(
    () =>
      events.map((evt, idx) => {
        const kind = eventKind(evt);
        return { idx, kind, label: stepLabel(evt, kind), ts: normalizeTs(evt) };
      }),
    [events]
  );

  // Stats
  const stats = useMemo(() => {
    let toolCalls = 0;
    let reasoning = 0;
    let errors = 0;
    let userTurns = 0;
    const timestamps: number[] = [];
    events.forEach((e) => {
      const k = eventKind(e);
      if (k === "tool") toolCalls++;
      if (k === "reasoning") reasoning++;
      if (k === "user") userTurns++;
      const ts = normalizeTs(e);
      if (ts) timestamps.push(ts);
      const raw = JSON.stringify(e).toLowerCase();
      if (raw.includes('"is_error":true') || raw.includes("exception")) errors++;
    });
    let duration = "—";
    if (timestamps.length >= 2) {
      const ms = Math.max(...timestamps) - Math.min(...timestamps);
      duration = ms > 60000 ? `${(ms / 60000).toFixed(1)}m` : `${(ms / 1000).toFixed(1)}s`;
    }
    return { total: events.length, toolCalls, reasoning, userTurns, errors, duration };
  }, [events]);

  // Limited to agents whose decomposition we've verified against real traces
  // (Claude / Codex / OpenCode). Other agents fall through to the card's
  // placeholder rather than risk speculative, unvalidated numbers.
  const contextUsageTurns = useMemo(
    () => (agent && CONTEXT_USAGE_SUPPORTED.has(agent) ? buildContextUsageTurns(rawEvents) : []),
    [agent, rawEvents]
  );

  const qualityInsights = useMemo(
    () => analyzeSessionQuality((rawEvents.length > 0 ? rawEvents : events) as QualityEvent[]),
    [rawEvents, events]
  );

  const runtimeStatus = useMemo(
    () => inferSessionRuntimeStatus({
      session: sessionInfo,
      events: (rawEvents.length > 0 ? rawEvents : events) as RuntimeEvent[],
      now: nowTick,
    }),
    [sessionInfo, rawEvents, events, nowTick]
  );

  const modelSegments = useMemo(
    () => buildModelSegments((rawEvents.length > 0 ? rawEvents : events) as any[]),
    [rawEvents, events]
  );

  // Models used across the session (distinct, in order of first appearance)
  const modelsUsed = useMemo(() => {
    const seen = new Set<string>();
    const order: string[] = [];
    const push = (m?: string) => {
      if (m && !seen.has(m)) {
        seen.add(m);
        order.push(m);
      }
    };
    events.forEach((e: any) => {
      push(e.message?.model); // Claude per-message
      push(e.model); // some providers
      if (e.type === "session_meta") {
        push(e.payload?.model);
        push(e.payload?.model_provider);
      }
      if (e.type === "turn_context") {
        push(e.payload?.model);
        push(e.payload?.model_provider);
      }
      if (e.payload?.model) push(e.payload.model);
    });
    // Agents whose trace events don't carry per-message models (e.g. OpenCode)
    // surface the list at the session level instead (#39, mixed-model sessions).
    (sessionInfo?.models_used ?? []).forEach(push);
    return order;
  }, [events, sessionInfo]);

  // Context Inspector
  const context = useMemo(() => {
    const meta = events.find((e) => e.type === "session_meta")?.payload;
    const turnCtx = events.find((e) => e.type === "turn_context")?.payload;
    const firstSystem = events.find((e) => e.type === "user" && typeof e.message?.content === "string")?.message?.content;
    return {
      sessionId: id,
      agent: sessionInfo?.agent,
      model: modelsUsed[0] || meta?.model || meta?.model_provider || sessionInfo?.model,
      modelsUsed,
      provider: meta?.model_provider,
      cwd: meta?.cwd || sessionInfo?.project,
      sandbox: meta?.sandbox_policy || turnCtx?.sandbox_policy,
      approvalPolicy: meta?.approval_policy || turnCtx?.approval_policy,
      reasoningEffort: turnCtx?.model_reasoning_effort,
      instructions: meta?.instructions || turnCtx?.instructions,
      env: meta?.env,
      systemPrompt: typeof firstSystem === "string" ? firstSystem : undefined,
      projectConfig,
    };
  }, [events, sessionInfo, modelsUsed, projectConfig, id]);

  const handoffCwd = resumeTarget?.cwd || context.cwd;
  const handoffSignals = useMemo(
    () => detectHandoffSignals((rawEvents.length > 0 ? rawEvents : events) as any[], qualityInsights),
    [rawEvents, events, qualityInsights]
  );
  const handoffPacket = useMemo(
    () => buildHandoffPacket({
      sessionId: id,
      currentAgent: agent,
      cwd: handoffCwd,
      signals: handoffSignals,
      events: (rawEvents.length > 0 ? rawEvents : events) as any[],
    }),
    [id, agent, handoffCwd, handoffSignals, rawEvents, events]
  );
  const handoffTarget = useMemo(
    () => buildHandoffTarget(selectedHandoffAgent, handoffCwd),
    [selectedHandoffAgent, handoffCwd]
  );

  // Fetch per-project config (skills + MCPs) once we know the cwd
  useEffect(() => {
    const cwd = events.find((e) => e.type === "session_meta")?.payload?.cwd || sessionInfo?.project;
    if (!cwd) return;
    apiFetch(`/config?project=${encodeURIComponent(cwd)}`)
      .then((r) => r.json())
      .then(setProjectConfig)
      .catch(() => {});
  }, [events, sessionInfo]);

  // Tool summary
  const toolSummary = useMemo(() => {
    const rows: { name: string; start: number; duration: number }[] = [];
    events.forEach((evt, idx) => {
      const ts = normalizeTs(evt);
      if (evt.message?.role === "assistant" && Array.isArray(evt.message?.content)) {
        const tu = evt.message.content.find((c: any) => c.type === "tool_use");
        if (tu && ts) {
          const result = events.slice(idx + 1).find((e) => e.type === "user" && Array.isArray(e.message?.content) && e.message.content.some((c: any) => c.tool_use_id === tu.id));
          const end = (result && normalizeTs(result)) || ts + 200;
          rows.push({ name: tu.name, start: ts, duration: end - ts });
        }
      }
      if (evt.toolCalls && ts) {
        evt.toolCalls.forEach((tc: any) => rows.push({ name: tc.name, start: ts, duration: 300 }));
      }
      if ((evt.payload?.type === "function_call" || evt.payload?.type === "tool_use") && ts) {
         rows.push({ name: evt.payload.name, start: ts, duration: 400 });
      }
    });
    const m: Record<string, { count: number; total: number }> = {};
    rows.forEach((r) => {
      m[r.name] = m[r.name] || { count: 0, total: 0 };
      m[r.name].count++;
      m[r.name].total += r.duration;
    });
    return Object.entries(m)
      .map(([name, v]) => ({ name, count: v.count, avg: v.total / v.count }))
      .sort((a, b) => b.count - a.count);
  }, [events]);

  const jumpTo = (idx: number) => {
    setActiveStep(idx);
    setPlaybackIndex((p) => Math.max(p, idx + 1));
    requestAnimationFrame(() => {
      stepRefs.current[idx]?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
  };

  const openResumeTerminal = async () => {
    if (!agent || !canOpenResumeTerminal(resumeTarget)) return;
    setOpeningResume(true);
    setResumeActionStatus(null);
    try {
      const res = await apiFetch(`/sessions/${id}/resume/open-terminal?agent=${agent}`, { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        setResumeActionStatus(data.reason || "打开终端失败。");
      } else {
        setResumeActionStatus("已打开本机终端。");
      }
    } catch {
      setResumeActionStatus("打开终端失败。");
    } finally {
      setOpeningResume(false);
    }
  };

  const copyHandoffText = async (value: string, successText: string) => {
    try {
      await navigator.clipboard?.writeText(value);
      setHandoffCopyStatus(successText);
    } catch {
      setHandoffCopyStatus("复制失败，请手动选中文本复制。");
    }
  };

  const copyResumeCommand = async () => {
    const command = resumeCommandText(resumeTarget);
    if (!command) return;
    try {
      await navigator.clipboard?.writeText(command);
      setResumeCopyStatus("已复制恢复命令。");
    } catch {
      setResumeCopyStatus("复制失败，请手动复制命令。");
    }
  };

  // Waterfall Logic
  const waterfallData = useMemo(() => {
     const tools: any[] = [];
     events.forEach((evt, idx) => {
        let toolName = "";
        let startTime = evt.normalized_timestamp || (evt.timestamp ? new Date(evt.timestamp).getTime() : 0);
        
        // Claude Tool Call Detection
        if (evt.type === "assistant" && Array.isArray(evt.message?.content)) {
           const tu = evt.message.content.find((c: any) => c.type === "tool_use");
           if (tu) {
              toolName = tu.name;
              // Look ahead for tool_result from user
              const result = events.slice(idx).find(e => e.type === "user" && Array.isArray(e.message?.content) && e.message.content.some((c: any) => c.tool_use_id === tu.id));
              const endTime = result?.normalized_timestamp || (result?.timestamp ? new Date(result.timestamp).getTime() : startTime + 2000);
              tools.push({ name: toolName, start: startTime, end: endTime, id: tu.id });
           }
        }
        // Gemini / Antigravity Tool Call Detection
        if (evt.toolCalls) {
           evt.toolCalls.forEach(tc => {
              tools.push({ name: tc.name, start: startTime, end: startTime + 800, id: tc.name + idx });
           });
        }
        // Codex Tool Call Detection
        if (evt.payload?.type === "function_call" || evt.payload?.type === "tool_use") {
           tools.push({ name: evt.payload.name, start: startTime, end: startTime + 500, id: (evt.payload.name || "tool") + idx });
        }
     });
     return tools;
  }, [events]);

  return (
    <div className="min-h-screen bg-[var(--tt-canvas)] text-[var(--tt-fg)] font-sans flex flex-col">
      <header className="bg-[var(--tt-canvas)]/85 border-b border-[var(--tt-border)] px-6 py-4 sticky top-0 z-50 backdrop-blur supports-[backdrop-filter]:bg-[var(--tt-canvas)]/65">
        <div className="max-w-[1600px] mx-auto flex flex-col gap-4">
          <div className="flex items-start justify-between gap-4 flex-wrap">
            <div className="flex items-start gap-3 min-w-0">
              <button
                onClick={() => router.push(resolveSessionBackTarget(searchParams.get("from"), agent))}
                title="Back"
                aria-label="Back"
                className="h-9 w-9 grid place-items-center rounded-[var(--tt-radius)] border border-[var(--tt-border)] text-[var(--tt-fg-muted)] hover:text-[var(--tt-fg)] hover:tt-tint-1 transition-colors shrink-0 mt-0.5"
              >
                <ArrowLeft size={16} />
              </button>
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-[10px] font-semibold uppercase tracking-[0.18em] text-[var(--tt-fg-dim)] mb-1">
                  <Activity size={11} className="text-[var(--tt-brand)]" />
                  Session trace
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                  {agent && <AgentBadge agent={agent} />}
                  {agent === "copilot" && <CopilotSourceBadge source={sessionInfo?.copilot_source} size="sm" />}
                  {agent === "antigravity" && <AntigravitySourceBadge source={sessionInfo?.antigravity_source} size="sm" />}
                  {agent === "hermes" && <SourceBadge source={sessionInfo?.source_subtype} size="sm" />}
                  <button
                    onClick={() => navigator.clipboard?.writeText(id)}
                    title="Copy session id"
                    className="inline-flex items-center gap-1.5 font-mono text-[11px] text-[var(--tt-fg-muted)] hover:text-[var(--tt-fg)] bg-[var(--tt-sunken)] border border-[var(--tt-border)] px-2 h-6 rounded-md transition-colors"
                  >
                    {id.slice(0, 12)}…<Copy size={10} className="opacity-60" />
                  </button>
                  {modelsUsed.slice(0, 3).map((m) => (
                    <Badge key={m} variant="success" size="xs" className="font-mono normal-case max-w-[260px] truncate" title={m}>
                      <Cpu size={10} /> {m}
                    </Badge>
                  ))}
                  {modelsUsed.length > 3 && (
                    <span className="text-[10px] font-mono text-[var(--tt-fg-dim)]">+{modelsUsed.length - 3}</span>
                  )}
                  <RuntimeStatusBadge runtime={runtimeStatus} />
                </div>
              </div>
            </div>

            <div className="flex items-center gap-2 flex-wrap justify-end">
              <div className="flex items-center gap-1 flex-wrap">
                <StatPill icon={<Hash size={11} />}     label="Steps"  value={stats.total} />
                <StatPill icon={<Wrench size={11} />}   label="Tools"  value={stats.toolCalls} tone="blue" />
                {sessionInfo?.artifacts && sessionInfo.artifacts.length > 0 && <StatPill icon={<LayoutPanelLeft size={11} />} label="Arts" value={sessionInfo.artifacts.length} tone="emerald" />}
                <StatPill icon={<Brain size={11} />}    label="Reason" value={stats.reasoning} tone="amber" />
                <StatPill icon={<User size={11} />}     label="Turns"  value={stats.userTurns} />
                <StatPill icon={<Clock size={11} />}    label="Dur"    value={stats.duration} />
                <StatPill icon={<AlertTriangle size={11} />} label="Err" value={stats.errors} tone={stats.errors > 0 ? "red" : undefined} />
              </div>
              {sessionInfo?.tokens && (
                <div className="hidden lg:flex items-center gap-3 bg-[var(--tt-sunken)] px-3 h-9 rounded-[var(--tt-radius)] border border-[var(--tt-border)]">
                  {agent === "grok" ? (
                    // Grok Build only reports cumulative context (input-side) usage —
                    // it never logs generated-output or cache-read tokens, so we label
                    // the figure "Context" and show "—" (not reported) rather than a
                    // misleading 0. See GrokForensicsCard for the context-window meter.
                    <>
                      <TokenStat label="Context" value={sessionInfo.tokens.input.toLocaleString()} />
                      <span className="w-px h-5 bg-[var(--tt-border)]" />
                      <TokenStat label="Output" value="—" />
                      <span className="w-px h-5 bg-[var(--tt-border)]" />
                      <TokenStat label="Cached" value="—" accent="text-[var(--tt-cyan-fg)]" />
                    </>
                  ) : (
                    <>
                      <TokenStat label="Input"  value={sessionInfo.tokens.input.toLocaleString()} />
                      <span className="w-px h-5 bg-[var(--tt-border)]" />
                      <TokenStat label="Output" value={sessionInfo.tokens.output.toLocaleString()} />
                      <span className="w-px h-5 bg-[var(--tt-border)]" />
                      <TokenStat label="Cached" value={sessionInfo.tokens.cached.toLocaleString()} accent="text-[var(--tt-cyan-fg)]" />
                      {delegation?.totals?.total > 0 && (
                        <>
                          <span className="w-px h-5 bg-[var(--tt-border)]" />
                          <TokenStat label="Delegated" value={`+${formatTokens(delegation.totals.total)}`} accent="text-[var(--tt-brand)]" />
                        </>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center justify-end gap-2 flex-wrap">
            {lastRefreshedAt && (
              <span className="text-[10px] font-mono text-[var(--tt-fg-dim)]">
                Updated {new Date(lastRefreshedAt).toLocaleTimeString()}
              </span>
            )}
            <Button
              variant="secondary"
              size="md"
              onClick={() => loadSessionData("manual")}
              disabled={refreshing}
              title="重新拉取当前会话数据"
            >
              <RefreshCw size={14} className={refreshing ? "animate-spin" : ""} />
              {refreshing ? "Refreshing" : "Refresh"}
            </Button>
            <Button
              variant={splitView ? "primary" : "secondary"}
              size="md"
              onClick={() => setSplitView(!splitView)}
            >
              <LayoutPanelLeft size={14} />
              {splitView ? "Unified view" : "Split brain"}
            </Button>
          </div>

          {/* Timeline scrubber */}
          {!loading && events.length > 0 && (
            <div className="bg-[var(--tt-sunken)] px-4 py-3 rounded-[var(--tt-radius)] border border-[var(--tt-border)] flex items-center gap-4">
              <div className="flex items-center gap-1">
                <button
                  onClick={() => setPlaybackIndex(Math.max(0, playbackIndex - 1))}
                  aria-label="Previous step"
                  className="h-8 w-8 grid place-items-center rounded-md text-[var(--tt-fg-muted)] hover:text-[var(--tt-fg)] hover:tt-tint-1 transition-colors"
                >
                  <ChevronLeft size={16} />
                </button>
                <button
                  onClick={togglePlay}
                  title={isPlaying ? "Pause replay" : (playbackIndex >= events.length ? "Replay from start" : "Resume replay")}
                  className="h-8 w-8 grid place-items-center rounded-md bg-[var(--tt-brand-strong)] hover:bg-[var(--tt-brand)] text-white transition-colors active:scale-95"
                >
                  {isPlaying ? <Pause size={14} /> : <Play size={14} />}
                </button>
                <button
                  onClick={() => setPlaybackIndex(Math.min(events.length, playbackIndex + 1))}
                  aria-label="Next step"
                  className="h-8 w-8 grid place-items-center rounded-md text-[var(--tt-fg-muted)] hover:text-[var(--tt-fg)] hover:tt-tint-1 transition-colors"
                >
                  <ChevronRight size={16} />
                </button>
              </div>
              <div className="flex-1 flex flex-col gap-1.5">
                <input
                  type="range"
                  min="0"
                  max={events.length}
                  value={playbackIndex}
                  onChange={(e) => setPlaybackIndex(parseInt(e.target.value))}
                  className="w-full h-1 rounded-full appearance-none cursor-pointer accent-[var(--tt-brand)]"
                  style={{ background: `linear-gradient(to right, var(--tt-brand) 0%, var(--tt-brand) ${(playbackIndex / Math.max(1, events.length)) * 100}%, rgba(255,255,255,0.06) ${(playbackIndex / Math.max(1, events.length)) * 100}%, rgba(255,255,255,0.06) 100%)` }}
                />
                <div className="flex justify-between text-[10px] tabular text-[var(--tt-fg-dim)]">
                  <span className="uppercase tracking-[0.16em]">Start</span>
                  <span className="font-mono text-[var(--tt-brand)]">Step {playbackIndex} / {events.length}</span>
                  <span className="uppercase tracking-[0.16em]">End</span>
                </div>
              </div>
            </div>
          )}
        </div>
      </header>

      {loading ? (
        <div className="flex-1 flex items-center justify-center text-[var(--tt-fg-dim)] flex-col gap-4 p-12">
          <div className="w-full max-w-3xl space-y-3">
            <Skeleton className="h-10 w-1/2" />
            <Skeleton className="h-24 w-full" />
            <Skeleton className="h-24 w-full" />
            <Skeleton className="h-24 w-full" />
          </div>
          <span className="text-[11px] uppercase tracking-[0.18em] text-[var(--tt-fg-dim)]">Loading session trace…</span>
        </div>
      ) : events.length === 0 ? (
        <div className="flex-1 flex items-center justify-center p-12">
          <div className="max-w-md text-center space-y-4">
            <div className="inline-flex items-center justify-center w-12 h-12 rounded-[var(--tt-radius-lg)] bg-[var(--tt-panel)] border border-[var(--tt-border)] text-[var(--tt-fg-dim)]">
              <Info size={20} />
            </div>
            <div>
              <h2 className="text-[15px] font-semibold text-[var(--tt-fg)] mb-1">No trace available</h2>
              <p className="text-[12px] text-[var(--tt-fg-muted)] leading-relaxed">
                {agent === "antigravity"
                  ? "No per-step trace was found for this session. Antigravity CLI (agy) sessions render their full trajectory here; IDE/app or older log-only sessions keep just the metadata, which still appears in Insights and Analytics."
                  : "This session was registered but no per-step events were found in the local log. The session metadata still appears in Insights and Analytics."}
              </p>
            </div>
          </div>
        </div>
      ) : (
        <main className={`flex-1 w-full max-w-[1800px] mx-auto grid min-h-0 ${sidebarOpen ? "grid-cols-[240px_1fr_380px]" : "grid-cols-[240px_1fr_40px]"}`}>
          {/* LEFT: Step Index */}
          <aside className="border-r border-[var(--tt-border)] bg-[var(--tt-sunken)]/60 overflow-y-auto max-h-[calc(100vh-200px)] sticky top-[200px]">
             <div className="px-3 py-2 border-b border-[var(--tt-border)] flex items-center gap-2 text-[10px] font-semibold uppercase tracking-[0.18em] text-[var(--tt-fg-dim)]">
                <ListMusic size={12} /> Step Index
             </div>
             <div className="py-1">
                {steps.map((s) => (
                   <StepRow key={s.idx} step={s} active={activeStep === s.idx} beyond={s.idx >= playbackIndex} onClick={() => jumpTo(s.idx)} />
                ))}
             </div>
          </aside>

          {/* CENTER: Conversation */}
          <section className="overflow-y-auto max-h-[calc(100vh-200px)] p-8">
             {/* Trace summary — narrative + deterministic brief, near the top of the trace */}
             {agent && (
               <div className="mb-8">
                 <SummaryPanel sessionId={id} agent={agent} />
               </div>
             )}
             <RuntimeStatusCard
               runtime={runtimeStatus}
               resumeTarget={resumeTarget}
               resumeActionStatus={resumeActionStatus}
               resumeCopyStatus={resumeCopyStatus}
               openingResume={openingResume}
               onOpenResume={openResumeTerminal}
               onCopyResumeCommand={copyResumeCommand}
             />
             <HandoffCard
               signals={handoffSignals}
               target={handoffTarget}
               selectedTargetId={selectedHandoffAgent}
               packet={handoffPacket}
               copyStatus={handoffCopyStatus}
               onSelectTarget={setSelectedHandoffAgent}
               onCopyPacket={() => copyHandoffText(handoffPacket, "已复制交接包。")}
               onCopyCommand={() => copyHandoffText(handoffTarget.commandPreview, "已复制命令模板。")}
             />
             {modelSegments.length > 0 && <ModelSegmentsCard segments={modelSegments} />}
             <QualityInsightsCard insights={qualityInsights} eventCount={(rawEvents.length > 0 ? rawEvents.length : events.length)} />
             {/* Hermes session chain (compression / branched continuations) */}
             {agent === "hermes" && sessionInfo && allHermesSessions && (
               <HermesChainBanner current={sessionInfo} all={allHermesSessions} from={fromParam} />
             )}
             {/* Hermes performance overlay */}
             {agent === "hermes" && hermesOverlay && <HermesOverlayCard overlay={hermesOverlay} />}
             {/* Context usage by message — per-call context decomposition for every
                 agent; shows a placeholder when the trace carries no token readings. */}
             {rawEvents.length > 0 && <ContextUsageCard turns={contextUsageTurns} agent={agent} events={rawEvents} context={context} />}
             {/* Grok Build forensics — token growth, permissions, tool lifecycle, plan mode */}
             {agent === "grok" && grokForensics && <GrokForensicsCard forensics={grokForensics} cost={sessionInfo?.tokens?.cost ?? sessionInfo?.cost} />}
             {/* Delegated work — subagent spawns and what they actually cost */}
             {delegation && agent && <DelegationCard delegation={delegation} agent={agent} sessionId={id} onOpenSubagent={setSubagentView} />}
             <div className={splitView ? "grid grid-cols-2 gap-8" : "space-y-8"}>
                <div className="space-y-8">
                   {splitView && <h3 className="text-[10px] font-black text-[var(--tt-fg-dim)] uppercase tracking-[0.2em] ml-2 mb-2 flex items-center gap-2"><User size={14}/> User & Agent Dialogue</h3>}
                   {visibleEvents.map((event, idx) => {
                      const isReasoning = event.type === "agent_reasoning" || event.thoughts || (event.message?.role === "assistant" && (hasContentType(event, "thinking") || hasContentType(event, "thought"))) || event.payload?.type === "reasoning" || event.type === "assistant_thinking";
                      const isTool = event.toolCalls || (event.message?.role === "assistant" && hasContentType(event, "tool_use")) || (event.type === "user" && hasContentType(event, "tool_result")) || event.payload?.type === "function_call";
                      
                      // Check for thinking inside Copilot assistant payload array
                      const hasThinkingPart = Array.isArray(event.payload) && event.payload.some((p: any) => p.kind === "thinking" || p.type === "thinking");
                      
                      // For Cursor/Claude/Codex/Copilot: If it's an message with BOTH text and tools/reasoning, 
                      // we want the text to show up in the dialogue column.
                      const hasText = (Array.isArray(event.message?.content) && event.message.content.some((c: any) => (c.type === "text" || c.type === "input_text") && (c.text || c.input_text))) || 
                                      (event.type === "response_item" && event.payload?.type === "message" && Array.isArray(event.payload.content) && event.payload.content.some((c: any) => c.text || c.input_text)) ||
                                      (event.type === "assistant" && Array.isArray(event.payload) && event.payload.some((p: any) => p.value && p.kind !== "thinking")) ||
                                      (event.type === "user" && (event.payload?.text || typeof event.payload === 'string')) ||
                                      (typeof event.content === 'string' && event.content.trim().length > 0);
                      
                      if (splitView && ((isReasoning || hasThinkingPart) && !hasText)) return null;
                      const kind = eventKind(event);

                      return (
                         <div key={idx} ref={(el) => { stepRefs.current[idx] = el; }} className={activeStep === idx ? `${stepRingClass[kind]} rounded-[var(--tt-radius-lg)]` : ""}>
                            <EventCard event={event} mode={splitView ? "dialogue" : "all"} agent={agent} />
                         </div>
                      );
                   })}
                </div>
                {splitView && (
                   <div className="space-y-8 border-l border-[var(--tt-border)] pl-8">
                      <h3 className="text-[10px] font-black text-[var(--tt-success-fg)] uppercase tracking-[0.2em] mb-2 flex items-center gap-2"><Brain size={14}/> Internal Reasoning & Tools</h3>
                      {visibleEvents.map((event, idx) => {
                         const isReasoning = event.type === "agent_reasoning" || event.thoughts || (event.message?.role === "assistant" && (hasContentType(event, "thinking") || hasContentType(event, "thought"))) || event.payload?.type === "reasoning" || event.type === "assistant_thinking";
                         const isTool = event.toolCalls || (event.message?.role === "assistant" && hasContentType(event, "tool_use")) || (event.type === "user" && hasContentType(event, "tool_result")) || event.payload?.type === "function_call";
                         
                         const hasThinkingPart = Array.isArray(event.payload) && event.payload.some((p: any) => p.kind === "thinking" || p.type === "thinking");

                         if (!isReasoning && !isTool && !hasThinkingPart) return null;
                         const kind = eventKind(event);
                         return (
                            <div key={idx} ref={(el) => { stepRefs.current[idx] = el; }} className={activeStep === idx ? `${stepRingClass[kind]} rounded-[var(--tt-radius-lg)]` : ""}>
                               <EventCard event={event} mode="brain" agent={agent} />
                            </div>
                         );
                      })}
                   </div>
                )}
             </div>
          </section>

          {/* RIGHT: Sidebar */}
          <aside className="border-l border-[var(--tt-border)] bg-[var(--tt-sunken)]/60 overflow-y-auto max-h-[calc(100vh-200px)] sticky top-[200px]">
             {!sidebarOpen ? (
                <button
                   onClick={() => setSidebarOpen(true)}
                   title="Open inspector"
                   className="w-full h-full flex flex-col items-center justify-start gap-3 pt-4 text-[var(--tt-fg-dim)] hover:text-[var(--tt-brand)] hover:bg-[var(--tt-panel)]/70 transition-colors"
                >
                   <ChevronLeft size={16} />
                   <span className="text-[9px] font-semibold uppercase tracking-[0.18em] [writing-mode:vertical-rl] rotate-180">Inspector</span>
                </button>
             ) : (
             <>
             <div className="flex border-b border-[var(--tt-border)] text-[10px] font-semibold uppercase tracking-[0.18em]">
                <TabBtn active={sidebarTab === "context"} onClick={() => setSidebarTab("context")} icon={<Settings2 size={12} />}>Context</TabBtn>
                <TabBtn active={sidebarTab === "tools"} onClick={() => setSidebarTab("tools")} icon={<Wrench size={12} />}>Tools</TabBtn>
                {sessionInfo?.artifacts && sessionInfo.artifacts.length > 0 && <TabBtn active={sidebarTab === "artifacts"} onClick={() => setSidebarTab("artifacts")} icon={<LayoutPanelLeft size={12} />}>Artifacts</TabBtn>}
                <TabBtn active={sidebarTab === "raw"} onClick={() => setSidebarTab("raw")} icon={<FileCode size={12} />}>Raw</TabBtn>
                <button
                   onClick={() => setSidebarOpen(false)}
                   title="Close inspector"
                   className="px-3 border-l border-[var(--tt-border)] text-[var(--tt-fg-dim)] hover:text-[var(--tt-fg)] hover:bg-[var(--tt-panel)] transition-colors"
                >
                   <ChevronRight size={14} />
                </button>
             </div>
             <div className="p-4 text-[11px]">
                {sidebarTab === "context" && (
                  <>
                    <ContextPanel ctx={context} />
                    {delegation && agent && ((delegation.subagents?.length ?? 0) > 0 || (delegation.child_session_ids?.length ?? 0) > 0) && (
                      <SubagentsSidebar delegation={delegation} agent={agent} onOpen={setSubagentView} />
                    )}
                  </>
                )}
                {sidebarTab === "tools" && <ToolsPanel summary={toolSummary} onJump={(name) => {
                   const idx = events.findIndex((e) => {
                      const mc = Array.isArray(e.message?.content) ? e.message.content : [];
                      const tu = mc.find?.((c: any) => c.type === "tool_use" && c.name === name);
                      return !!tu || !!e.toolCalls?.some?.((t: any) => t.name === name);
                   });
                   if (idx >= 0) jumpTo(idx);
                }} />}
                {sidebarTab === "artifacts" && <ArtifactsPanel artifacts={sessionInfo?.artifacts || []} />}
                {sidebarTab === "raw" && (
                   <pre className="text-[9px] font-mono text-[var(--tt-fg-muted)] whitespace-pre-wrap break-all max-h-[calc(100vh-260px)] overflow-y-auto">
                      {JSON.stringify(activeStep !== null ? events[activeStep] : events[0], null, 2)}
                   </pre>
                )}
             </div>
             </>
             )}
          </aside>
        </main>
      )}

      {/* RESTORED: Waterfall Footer */}
      {!loading && waterfallData.length > 0 && (
         <footer className="bg-[var(--tt-panel)] border-t border-[var(--tt-border)] sticky bottom-0 z-40 backdrop-blur-xl bg-opacity-80">
            <div className={`max-w-[1600px] mx-auto ${timelineOpen ? "p-6" : "px-6 py-2"}`}>
               <div className={`flex items-center justify-between ${timelineOpen ? "mb-6" : ""}`}>
                  <button
                     onClick={() => setTimelineOpen((v) => !v)}
                     className="flex items-center gap-2 group"
                     title={timelineOpen ? "Collapse timeline" : "Expand timeline"}
                  >
                     <div className="p-1.5 bg-blue-500/10 rounded-lg border border-blue-500/20 group-hover:bg-blue-500/20 transition-colors">
                        <ListMusic size={16} className="text-[var(--tt-brand)]" />
                     </div>
                     <span className="text-[10px] font-semibold uppercase tracking-[0.18em] text-[var(--tt-fg)]">Execution Timeline</span>
                     <span className="text-[var(--tt-fg-dim)] group-hover:text-[var(--tt-fg)] transition-colors">
                        {timelineOpen ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
                     </span>
                  </button>
                  <div className="flex items-center gap-3">
                     <span className="text-[9px] font-mono text-[var(--tt-fg-dim)]">{waterfallData.length} Tools Invoked</span>
                     <button
                        onClick={() => setTimelineOpen((v) => !v)}
                        className="text-[9px] font-semibold uppercase tracking-[0.18em] text-[var(--tt-fg-muted)] hover:text-[var(--tt-fg)] px-2 py-1 rounded-md border border-[var(--tt-border)] hover:border-[var(--tt-border-strong)] bg-[var(--tt-sunken)]/80 transition-colors"
                     >
                        {timelineOpen ? "Close" : "Open"}
                     </button>
                  </div>
               </div>
               {timelineOpen && (
               <div className="flex flex-col gap-2.5 max-h-48 overflow-y-auto pr-6 scrollbar-thin">
                  {waterfallData.map((tool, i) => {
                     const totalRange = waterfallData[waterfallData.length-1].end - waterfallData[0].start;
                     const left = ((tool.start - waterfallData[0].start) / Math.max(1, totalRange)) * 95;
                     const width = ((tool.end - tool.start) / Math.max(1, totalRange)) * 95;
                     
                     return (
                        <div key={i} className="flex items-center gap-4 group">
                           <div className="w-28 flex flex-col">
                              <span className="text-[9px] font-bold text-[var(--tt-fg-muted)] truncate group-hover:text-[var(--tt-fg)] transition-colors">{tool.name}</span>
                              <span className="text-[7px] font-mono text-[var(--tt-fg-faint)] uppercase">{(tool.end - tool.start).toFixed(0)}ms</span>
                           </div>
                           <div className="flex-1 bg-[var(--tt-sunken)] h-3 rounded-full relative border border-[var(--tt-border)]">
                              <div 
                                 className="absolute h-full bg-gradient-to-r from-blue-600/30 to-blue-500/60 border-r border-blue-400 rounded-full group-hover:from-blue-500 group-hover:to-blue-400 transition-all"
                                 style={{ left: `${left}%`, width: `${Math.max(1, width)}%` }}
                              ></div>
                           </div>
                        </div>
                     );
                  })}
               </div>
               )}
            </div>
         </footer>
      )}

      {/* Subagent drill-in: slide-over trace viewer. Closing returns to the
          main session exactly where the user left it. */}
      {subagentView && agent && (
        <SubagentTraceModal
          entry={subagentView}
          agent={agent}
          sessionId={id}
          onClose={() => setSubagentView(null)}
        />
      )}
    </div>
  );
}

/* Sidebar list of this session's subagents — the at-a-glance "what was
   delegated" context, one click from each child's full trace. */
function SubagentsSidebar({ delegation, agent, onOpen }: { delegation: any; agent: string; onOpen: (entry: any) => void }) {
  const entries: any[] = delegation.subagents?.length
    ? delegation.subagents
    : (delegation.child_session_ids || []).map((cid: string) => ({ child_session_id: cid }));
  if (entries.length === 0) return null;
  return (
    <div className="px-4 py-4 border-t border-[var(--tt-border)]">
      <div className="flex items-center gap-2 text-[10px] font-semibold uppercase tracking-[0.18em] text-[var(--tt-fg-dim)] mb-3">
        <GitBranch size={12} /> Subagents
        <span className="tabular text-[var(--tt-fg-faint)]">{entries.length}</span>
      </div>
      <div className="space-y-1.5">
        {entries.map((s: any, i: number) => (
          <button
            key={s.agent_id ?? s.child_session_id ?? i}
            onClick={() => onOpen(s)}
            className="w-full text-left rounded-[var(--tt-radius)] border border-[var(--tt-border)] bg-[var(--tt-sunken)] px-2.5 py-2 hover:border-[var(--tt-brand)]/50 transition-colors group"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-[10px] font-semibold uppercase tracking-[0.14em] text-[var(--tt-brand)]">
                {s.agent_type || s.agent_role || "subagent"}
              </span>
              <ChevronRight size={12} className="text-[var(--tt-fg-faint)] group-hover:text-[var(--tt-fg)] shrink-0" />
            </div>
            <div className="text-[11px] text-[var(--tt-fg)] truncate mt-0.5">
              {s.description || s.nickname || s.child_session_id || s.agent_id}
            </div>
            <div className="text-[10px] tabular text-[var(--tt-fg-dim)] mt-0.5">
              {s.model && <span>{String(s.model).replace(/-\d{8}$/, "")} · </span>}
              {s.tokens != null && <span>{formatTokens(s.tokens.total)} tok · </span>}
              {s.cost != null && <span>{formatCost(s.cost)} · </span>}
              {typeof s.duration_ms === "number" && <span>{(s.duration_ms / 1000).toFixed(1)}s</span>}
            </div>
          </button>
        ))}
      </div>
    </div>
  );
}

/* Slide-over trace viewer for one subagent — the LangSmith-style drill-in:
   inspect the child's full trace without losing your place in the parent.
   claude/cursor subagent transcripts come from the dedicated trace endpoint
   (they aren't sessions); everyone else's children are real sessions. */
function SubagentTraceModal({ entry, agent, sessionId, onClose }: { entry: any; agent: string; sessionId: string; onClose: () => void }) {
  const [traceEvents, setTraceEvents] = useState<Event[] | null>(null);

  const isTranscript = entry.agent_id && (agent === "claude" || agent === "cursor");
  const childId: string | null = entry.child_session_id || null;

  useEffect(() => {
    setTraceEvents(null);
    const url = isTranscript
      ? `/sessions/${sessionId}/subagents/${entry.agent_id}/trace?agent=${agent}`
      : childId
      ? `/sessions/${childId}?agent=${agent}`
      : null;
    if (!url) { setTraceEvents([]); return; }
    apiFetch(url)
      .then((r) => r.json())
      .then((d) => setTraceEvents(normalizeTraceEvents(agent, d)))
      .catch(() => setTraceEvents([]));
  }, [entry, agent, sessionId, isTranscript, childId]);

  useEffect(() => {
    const h = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [onClose]);

  const backTo = encodeURIComponent(`/sessions/${sessionId}?agent=${agent}`);

  return (
    <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true">
      <div className="absolute inset-0 bg-black/50 backdrop-blur-[2px]" onClick={onClose} />
      <div className="relative h-full w-full max-w-3xl bg-[var(--tt-canvas)] border-l border-[var(--tt-border)] shadow-2xl flex flex-col">
        <div className="px-5 py-4 border-b border-[var(--tt-border)] flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <GitBranch size={13} className="text-[var(--tt-brand)] shrink-0" />
              <span className="text-[10px] font-black uppercase tracking-[0.2em] text-[var(--tt-brand)]">Subagent trace</span>
              <Badge>{entry.agent_type || entry.agent_role || "subagent"}</Badge>
            </div>
            <div className="text-[13px] font-semibold text-[var(--tt-fg)] truncate mt-1">
              {entry.description || entry.nickname || childId || entry.agent_id}
            </div>
            <div className="text-[10px] tabular text-[var(--tt-fg-dim)] mt-0.5">
              {entry.model && <span>{String(entry.model).replace(/-\d{8}$/, "")} · </span>}
              {entry.tokens != null && <span>in/out {formatTokens(entry.tokens.input)}/{formatTokens(entry.tokens.output)} · {formatTokens(entry.tokens.cached)} cached · </span>}
              {entry.cost != null && <span>{formatCost(entry.cost)} · </span>}
              {typeof entry.duration_ms === "number" && <span>{(entry.duration_ms / 1000).toFixed(1)}s · </span>}
              {entry.status && <span>{entry.status}</span>}
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {childId && (
              <Link
                href={`/sessions/${childId}?agent=${agent}&from=${backTo}`}
                className="text-[11px] text-[var(--tt-brand)] hover:underline whitespace-nowrap"
                onClick={onClose}
              >
                Open full session →
              </Link>
            )}
            <button
              onClick={onClose}
              aria-label="Close subagent trace"
              className="h-8 w-8 grid place-items-center rounded-md text-[var(--tt-fg-muted)] hover:text-[var(--tt-fg)] hover:tt-tint-1 transition-colors"
            >
              ✕
            </button>
          </div>
        </div>
        <div className="flex-1 overflow-y-auto p-6 space-y-6">
          {traceEvents === null ? (
            <div className="space-y-3">
              <Skeleton className="h-20 w-full" />
              <Skeleton className="h-20 w-full" />
              <Skeleton className="h-20 w-full" />
            </div>
          ) : traceEvents.length === 0 ? (
            <div className="text-[12px] text-[var(--tt-fg-dim)] italic py-8 text-center">
              No per-step trace recorded for this subagent.
            </div>
          ) : (
            traceEvents.map((event, idx) => <EventCard key={idx} event={event} agent={agent} />)
          )}
        </div>
      </div>
    </div>
  );
}

function RuntimeStatusCard({
  runtime,
  resumeTarget,
  resumeActionStatus,
  resumeCopyStatus,
  openingResume,
  onOpenResume,
  onCopyResumeCommand,
}: {
  runtime: RuntimeStatusResult;
  resumeTarget: ResumeTarget | null;
  resumeActionStatus: string | null;
  resumeCopyStatus: string | null;
  openingResume: boolean;
  onOpenResume: () => void;
  onCopyResumeCommand: () => void;
}) {
  const tone = runtimeStatusTone(runtime.status);
  const canOpen = canOpenResumeTerminal(resumeTarget);
  const copyCommand = resumeCommandText(resumeTarget);
  return (
    <div className={`mb-8 bg-[var(--tt-panel)]/60 border rounded-[var(--tt-radius-lg)] p-5 ${tone.border}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[10px] font-black uppercase tracking-[0.2em] text-[var(--tt-fg-dim)] flex items-center gap-2">
            <Activity size={12} strokeWidth={3} className={tone.icon} />
            会话运行状态
          </div>
          <div className="mt-2 text-[13px] leading-relaxed text-[var(--tt-fg)]">
            {runtime.reason}
          </div>
          <div className="mt-1 text-[10px] text-[var(--tt-fg-dim)]">
            {runtimeStatusDescription(runtime.status)}
            {runtime.lastEventAt && (
              <span className="ml-2 font-mono">
                最后事件：{new Date(runtime.lastEventAt).toLocaleString()}
              </span>
            )}
          </div>
          <div className="mt-3 rounded border border-[var(--tt-border)] bg-[var(--tt-sunken)] px-3 py-2">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-[10px] font-black uppercase tracking-[0.16em] text-[var(--tt-fg-dim)]">继续工作入口</div>
                <div className="mt-1 text-[11px] text-[var(--tt-fg-muted)] truncate" title={resumeTargetMessage(resumeTarget)}>
                  {resumeTargetMessage(resumeTarget)}
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={onCopyResumeCommand}
                  disabled={!copyCommand}
                  title={copyCommand ? `复制命令：${copyCommand}` : resumeTargetMessage(resumeTarget)}
                >
                  <Copy size={13} />
                  复制恢复命令
                </Button>
                <Button
                  variant={canOpen ? "primary" : "secondary"}
                  size="sm"
                  onClick={onOpenResume}
                  disabled={!canOpen || openingResume}
                  title={canOpen ? "在本机 Terminal 中恢复这个会话" : resumeTargetMessage(resumeTarget)}
                >
                  <Terminal size={13} />
                  {openingResume ? "打开中" : "继续工作"}
                </Button>
              </div>
            </div>
            {resumeActionStatus && (
              <div className="mt-2 text-[10px] text-[var(--tt-fg-muted)]">{resumeActionStatus}</div>
            )}
            {resumeCopyStatus && (
              <div className="mt-2 text-[10px] text-[var(--tt-success-fg)]">{resumeCopyStatus}</div>
            )}
          </div>
        </div>
        <div className="flex flex-col items-end gap-1 shrink-0">
          <RuntimeStatusBadge runtime={runtime} />
          <span className="text-[9px] uppercase tracking-[0.16em] text-[var(--tt-fg-dim)]">
            {runtime.confidence === "high" ? "高置信度" : runtime.confidence === "medium" ? "中置信度" : "低置信度"}
          </span>
        </div>
      </div>
    </div>
  );
}

function RuntimeStatusBadge({ runtime }: { runtime: RuntimeStatusResult }) {
  const tone = runtimeStatusTone(runtime.status);
  return (
    <span
      title={`${runtime.reason} ${runtimeStatusDescription(runtime.status)}`}
      className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[10px] font-semibold whitespace-nowrap ${tone.badge}`}
    >
      {runtime.status === "running" && (
        <span className="relative flex w-1.5 h-1.5">
          <span className="absolute inline-flex h-full w-full rounded-full bg-current opacity-50 animate-ping" />
          <span className="relative inline-flex rounded-full h-1.5 w-1.5 bg-current" />
        </span>
      )}
      {runtime.label}
    </span>
  );
}

function runtimeStatusTone(status: RuntimeStatus) {
  if (status === "running") {
    return {
      icon: "text-[var(--tt-success-fg)]",
      border: "border-[var(--tt-success-bd)]",
      badge: "bg-[var(--tt-success-bg)] text-[var(--tt-success-fg)] border-[var(--tt-success-bd)]",
    };
  }
  if (status === "waiting_user") {
    return {
      icon: "text-[var(--tt-warn-fg)]",
      border: "border-[var(--tt-warn-bd)]",
      badge: "bg-[var(--tt-warn-bg)] text-[var(--tt-warn-fg)] border-[var(--tt-warn-bd)]",
    };
  }
  if (status === "completed") {
    return {
      icon: "text-[var(--tt-info-fg)]",
      border: "border-[var(--tt-info-bd)]",
      badge: "bg-[var(--tt-info-bg)] text-[var(--tt-info-fg)] border-[var(--tt-info-bd)]",
    };
  }
  return {
    icon: "text-[var(--tt-fg-dim)]",
    border: "border-[var(--tt-border)]",
    badge: "tt-tint-2 text-[var(--tt-fg-muted)] border-[var(--tt-border)]",
  };
}

function HandoffCard({
  signals,
  target,
  selectedTargetId,
  packet,
  copyStatus,
  onSelectTarget,
  onCopyPacket,
  onCopyCommand,
}: {
  signals: HandoffSignal[];
  target: HandoffTarget;
  selectedTargetId: string;
  packet: string;
  copyStatus: string | null;
  onSelectTarget: (id: string) => void;
  onCopyPacket: () => void;
  onCopyCommand: () => void;
}) {
  const hasSignals = signals.length > 0;
  return (
    <div className="mb-8 bg-[var(--tt-panel)]/60 border border-[var(--tt-border)] rounded-[var(--tt-radius-lg)] p-5">
      <div className="flex items-start justify-between gap-3 mb-4">
        <div>
          <div className="text-[10px] font-black uppercase tracking-[0.2em] text-[var(--tt-fg-dim)] flex items-center gap-2">
            <GitBranch size={12} strokeWidth={3} className={hasSignals ? "text-[var(--tt-warn-fg)]" : "text-[var(--tt-brand)]"} />
            交给其他 Agent
          </div>
          <div className="mt-1 text-[11px] leading-relaxed text-[var(--tt-fg-muted)]">
            生成精简交接包，由你确认后复制给另一个本地 agent；当前不会自动调度或接管任务。
          </div>
        </div>
        <Badge variant={hasSignals ? "warn" : "neutral"} size="xs">
          {hasSignals ? `${signals.length} 个交接信号` : "手动交接"}
        </Badge>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-[260px_1fr] gap-3">
        <div className="rounded border border-[var(--tt-border)] bg-[var(--tt-sunken)] p-3 space-y-3">
          <div>
            <label className="block text-[9px] font-black uppercase tracking-[0.16em] text-[var(--tt-fg-dim)] mb-1">
              目标 Agent
            </label>
            <select
              value={selectedTargetId}
              onChange={(event) => onSelectTarget(event.target.value)}
              className="w-full h-9 rounded-md border border-[var(--tt-border)] bg-[var(--tt-panel)] px-2 text-[12px] text-[var(--tt-fg)] outline-none"
            >
              {handoffTargetOptions.map((option) => (
                <option key={option.id} value={option.id}>{option.label}</option>
              ))}
            </select>
            <div className="mt-2 text-[10px] leading-relaxed text-[var(--tt-fg-muted)]">
              {target.description}
            </div>
          </div>

          <div>
            <div className="text-[9px] font-black uppercase tracking-[0.16em] text-[var(--tt-fg-dim)] mb-1">
              建议原因
            </div>
            {signals.length > 0 ? (
              <div className="space-y-1.5">
                {signals.slice(0, 3).map((signal) => {
                  const tone = qualityTone(signal.severity);
                  return (
                    <div key={signal.id} className={`rounded border px-2 py-1.5 bg-[var(--tt-panel)]/50 ${tone.border}`}>
                      <div className={`text-[10px] font-semibold ${tone.text}`}>{signal.title}</div>
                      <div className="mt-0.5 text-[9px] leading-relaxed text-[var(--tt-fg-dim)]">{signal.description}</div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="text-[10px] leading-relaxed text-[var(--tt-fg-muted)]">
                没有明显异常，也可以手动交接给更适合的 agent 做第二阶段工作。
              </div>
            )}
          </div>

          <div>
            <div className="text-[9px] font-black uppercase tracking-[0.16em] text-[var(--tt-fg-dim)] mb-1">
              命令模板
            </div>
            <div className="rounded border border-[var(--tt-border)] bg-[var(--tt-panel)]/60 p-2 font-mono text-[10px] leading-relaxed text-[var(--tt-fg-muted)] break-words">
              {target.commandPreview}
            </div>
          </div>
        </div>

        <div className="rounded border border-[var(--tt-border)] bg-[var(--tt-sunken)] p-3">
          <div className="flex items-center justify-between gap-2 mb-2">
            <div className="text-[9px] font-black uppercase tracking-[0.16em] text-[var(--tt-fg-dim)]">
              交接包预览
            </div>
            <div className="flex items-center gap-2">
              <Button variant="secondary" size="sm" onClick={onCopyCommand} title="复制命令模板">
                <Terminal size={13} />
                复制命令
              </Button>
              <Button variant="primary" size="sm" onClick={onCopyPacket} title="复制交接包">
                <Copy size={13} />
                复制交接包
              </Button>
            </div>
          </div>
          <textarea
            readOnly
            value={packet}
            className="w-full min-h-[220px] resize-y rounded-md border border-[var(--tt-border)] bg-[var(--tt-panel)]/70 p-3 font-mono text-[10px] leading-relaxed text-[var(--tt-fg-muted)] outline-none"
          />
          <div className="mt-2 flex items-center justify-between gap-2 text-[10px] text-[var(--tt-fg-dim)]">
            <span>建议把交接包保存为本地文件后，将路径替换到 {"{handoff_file}"}。</span>
            {copyStatus && <span className="text-[var(--tt-success-fg)]">{copyStatus}</span>}
          </div>
        </div>
      </div>
    </div>
  );
}

function ModelSegmentsCard({ segments }: { segments: ModelSegment[] }) {
  const totalTokens = segments.reduce((sum, segment) => sum + segment.tokens.total, 0);
  const switches = segments.filter((segment) => segment.switchFrom);

  return (
    <div className="mb-8 bg-[var(--tt-panel)]/60 border border-[var(--tt-border)] rounded-[var(--tt-radius-lg)] p-5">
      <div className="flex items-center justify-between gap-3 mb-4">
        <div className="text-[10px] font-black uppercase tracking-[0.2em] text-[var(--tt-fg-dim)] flex items-center gap-2">
          <Cpu size={12} strokeWidth={3} className="text-[var(--tt-brand)]" />
          模型分段对比
        </div>
        <div className="text-[10px] font-mono text-[var(--tt-fg-muted)]">
          {segments.length} 段 · {switches.length} 次切换
        </div>
      </div>

      <div className="space-y-2">
        {segments.map((segment) => {
          const share = totalTokens > 0 ? (segment.tokens.total / totalTokens) * 100 : 0;
          return (
            <div key={`${segment.index}-${segment.model}-${segment.startStep}`} className="rounded border border-[var(--tt-border)] bg-[var(--tt-sunken)] p-3">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <Badge variant="brand" size="xs" className="font-mono normal-case max-w-[320px] truncate" title={segment.model}>
                      {segment.model}
                    </Badge>
                    <span className="text-[10px] font-mono text-[var(--tt-fg-dim)]">
                      step {segment.startStep} - {segment.endStep}
                    </span>
                  </div>
                  {segment.firstUserText && (
                    <div className="mt-2 text-[11px] text-[var(--tt-fg-muted)] truncate" title={segment.firstUserText}>
                      触发内容：{segment.firstUserText}
                    </div>
                  )}
                  {segment.lastAssistantText && (
                    <div className="mt-1 text-[11px] text-[var(--tt-fg)] truncate" title={segment.lastAssistantText}>
                      最后回复：{segment.lastAssistantText}
                    </div>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-right shrink-0">
                  <MiniMetric label="Token" value={formatTokens(segment.tokens.total)} />
                  <MiniMetric label="占比" value={`${share.toFixed(0)}%`} />
                  <MiniMetric label="工具" value={String(segment.toolCalls)} />
                  <MiniMetric label="异常" value={String(segment.errors)} tone={segment.errors > 0 ? "text-[var(--tt-danger-fg)]" : undefined} />
                </div>
              </div>
              <div className="mt-3 h-1.5 rounded-full bg-[var(--tt-border)] overflow-hidden">
                <div className="h-full rounded-full bg-[var(--tt-brand)]" style={{ width: `${Math.max(2, Math.min(100, share))}%` }} />
              </div>
            </div>
          );
        })}
      </div>

      {switches.length > 0 && (
        <div className="mt-4 space-y-2">
          <div className="text-[9px] font-black uppercase tracking-[0.16em] text-[var(--tt-fg-dim)]">切换点前后内容</div>
          {switches.map((segment) => {
            const sw = segment.switchFrom!;
            return (
              <details key={`${segment.index}-${sw.fromModel}-${sw.toModel}`} className="group rounded border border-[var(--tt-border)] bg-[var(--tt-sunken)]">
                <summary className="cursor-pointer list-none px-3 py-2">
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0 flex items-center gap-2">
                      <ChevronRight size={13} className="text-[var(--tt-fg-dim)] transition-transform group-open:rotate-90" />
                      <span className="text-[11px] text-[var(--tt-fg-muted)] truncate">
                        step {sw.atStep}: <span className="font-mono text-[var(--tt-fg)]">{sw.fromModel}</span> → <span className="font-mono text-[var(--tt-brand)]">{sw.toModel}</span>
                      </span>
                    </div>
                    <span className="text-[10px] font-mono text-[var(--tt-fg-dim)] whitespace-nowrap">
                      Δ工具 {signedDelta(segment.toolCalls, previousSegment(segments, segment)?.toolCalls)}
                    </span>
                  </div>
                </summary>
                <div className="border-t border-[var(--tt-border)] px-3 py-3 grid grid-cols-1 md:grid-cols-2 gap-2">
                  <SwitchText title="切换前最后内容" text={sw.beforeText || "未捕获到切换前文本"} />
                  <SwitchText title="切换后触发内容" text={sw.afterText || "未捕获到切换后文本"} />
                  <SwitchMetricCompare previous={previousSegment(segments, segment)} current={segment} />
                </div>
              </details>
            );
          })}
        </div>
      )}
    </div>
  );
}

function MiniMetric({ label, value, tone }: { label: string; value: string; tone?: string }) {
  return (
    <div>
      <div className="text-[9px] uppercase tracking-[0.14em] text-[var(--tt-fg-dim)]">{label}</div>
      <div className={`text-[12px] font-semibold tabular ${tone ?? "text-[var(--tt-fg)]"}`}>{value}</div>
    </div>
  );
}

function SwitchText({ title, text }: { title: string; text: string }) {
  return (
    <div className="rounded border border-[var(--tt-border)] bg-[var(--tt-panel)]/50 p-2">
      <div className="text-[9px] font-black uppercase tracking-[0.14em] text-[var(--tt-fg-dim)] mb-1">{title}</div>
      <div className="text-[11px] leading-relaxed text-[var(--tt-fg-muted)]">{text}</div>
    </div>
  );
}

function SwitchMetricCompare({ previous, current }: { previous?: ModelSegment; current: ModelSegment }) {
  if (!previous) return null;
  return (
    <div className="md:col-span-2 grid grid-cols-2 md:grid-cols-4 gap-2">
      <CompareMetric label="Token" previous={previous.tokens.total} current={current.tokens.total} formatter={formatTokens} />
      <CompareMetric label="工具调用" previous={previous.toolCalls} current={current.toolCalls} />
      <CompareMetric label="异常" previous={previous.errors} current={current.errors} />
      <CompareMetric label="回复数" previous={previous.assistantMessages} current={current.assistantMessages} />
    </div>
  );
}

function CompareMetric({ label, previous, current, formatter }: { label: string; previous: number; current: number; formatter?: (value: number) => string }) {
  const delta = current - previous;
  const fmt = formatter ?? ((value: number) => value.toLocaleString());
  const tone = delta > 0 ? "text-[var(--tt-warn-fg)]" : delta < 0 ? "text-[var(--tt-success-fg)]" : "text-[var(--tt-fg-muted)]";
  return (
    <div className="rounded border border-[var(--tt-border)] bg-[var(--tt-panel)]/50 p-2">
      <div className="text-[9px] uppercase tracking-[0.14em] text-[var(--tt-fg-dim)]">{label}</div>
      <div className="mt-1 text-[11px] tabular text-[var(--tt-fg)]">{fmt(previous)} → {fmt(current)}</div>
      <div className={`text-[10px] tabular ${tone}`}>{delta === 0 ? "0" : `${delta > 0 ? "+" : ""}${formatter ? formatTokens(Math.abs(delta)) : delta.toLocaleString()}`}</div>
    </div>
  );
}

function previousSegment(segments: ModelSegment[], segment: ModelSegment): ModelSegment | undefined {
  return segments.find((item) => item.index === segment.index - 1);
}

function signedDelta(current: number, previous?: number): string {
  if (typeof previous !== "number") return "—";
  const delta = current - previous;
  if (delta === 0) return "0";
  return `${delta > 0 ? "+" : ""}${delta}`;
}

function QualityInsightsCard({ insights, eventCount }: { insights: QualityInsight[]; eventCount: number }) {
  const topSeverity = insights[0]?.severity;
  const tone = topSeverity ? qualityTone(topSeverity) : qualityTone("watch");

  return (
    <div className="mb-8 bg-[var(--tt-panel)]/60 border border-[var(--tt-border)] rounded-[var(--tt-radius-lg)] p-5">
      <div className="flex items-center justify-between gap-3 mb-4">
        <div className="text-[10px] font-black uppercase tracking-[0.2em] text-[var(--tt-fg-dim)] flex items-center gap-2">
          <AlertTriangle size={12} strokeWidth={3} className={insights.length > 0 ? tone.icon : "text-[var(--tt-success-fg)]"} />
          会话质量洞察
        </div>
        <div className="text-[10px] font-mono text-[var(--tt-fg-muted)]">
          已扫描 {eventCount.toLocaleString()} 个事件
        </div>
      </div>

      {insights.length === 0 ? (
        <div className="bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded-[var(--tt-radius)] px-3 py-3 flex items-center justify-between gap-3">
          <div>
            <div className="text-[12px] font-semibold text-[var(--tt-success-fg)]">未检测到会话质量异常</div>
            <div className="text-[10px] text-[var(--tt-fg-dim)] mt-0.5">当前没有任何已配置风险规则超过阈值。</div>
          </div>
          <Badge variant="success" size="xs">低风险</Badge>
        </div>
      ) : (
        <div className="space-y-2">
          {insights.map((insight) => {
            const itemTone = qualityTone(insight.severity);
            return (
              <details key={insight.id} className={`group bg-[var(--tt-sunken)] border rounded-[var(--tt-radius)] ${itemTone.border}`}>
                <summary className="cursor-pointer list-none px-3 py-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <ChevronRight size={13} className="text-[var(--tt-fg-dim)] transition-transform group-open:rotate-90" />
                        <span className={`text-[12px] font-semibold ${itemTone.text}`}>{insight.title}</span>
                        <span className="text-[10px] font-mono tabular text-[var(--tt-fg-dim)]">{formatQualityCount(insight)}</span>
                      </div>
                      <div className="text-[10px] text-[var(--tt-fg-muted)] mt-1 leading-relaxed pl-5">{insight.description}</div>
                    </div>
                    <span className={`shrink-0 rounded px-2 py-1 text-[9px] font-black uppercase tracking-[0.16em] ${itemTone.badge}`}>
                      {severityLabel(insight.severity)}
                    </span>
                  </div>
                </summary>
                <div className="border-t border-[var(--tt-border)] px-3 py-3 space-y-3">
                  <div className="rounded border border-[var(--tt-border)] bg-[var(--tt-panel)]/60 p-3">
                    <div className="text-[9px] font-black uppercase tracking-[0.16em] text-[var(--tt-fg-dim)] mb-1">建议计划</div>
                    <div className="text-[11px] leading-relaxed text-[var(--tt-fg)]">{insight.recommendation}</div>
                  </div>
                  {insight.evidence.length > 0 && (
                    <div>
                      <div className="text-[9px] font-black uppercase tracking-[0.16em] text-[var(--tt-fg-dim)] mb-2">命中明细</div>
                      <div className="space-y-1.5">
                        {insight.evidence.map((item) => (
                          <div key={`${insight.id}-${item.step}-${item.type}`} className="rounded border border-[var(--tt-border)] bg-[var(--tt-panel)]/45 p-2">
                            <div className="flex items-center justify-between gap-2 text-[9px] font-mono text-[var(--tt-fg-dim)] mb-1">
                              <span>step {item.step.toString().padStart(3, "0")} · {item.type}</span>
                              {item.timestamp && <span>{new Date(item.timestamp).toLocaleTimeString()}</span>}
                            </div>
                            <div className="text-[10px] leading-relaxed text-[var(--tt-fg-muted)] break-words">{item.snippet}</div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </details>
            );
          })}
        </div>
      )}
    </div>
  );
}

function qualityTone(severity: QualitySeverity) {
  if (severity === "critical") {
    return {
      icon: "text-red-400",
      text: "text-red-300",
      border: "border-red-500/35",
      badge: "bg-red-500/15 text-red-200 border border-red-500/30",
    };
  }
  if (severity === "high") {
    return {
      icon: "text-[var(--tt-danger-fg)]",
      text: "text-[var(--tt-danger-fg)]",
      border: "border-red-500/25",
      badge: "bg-red-500/10 text-[var(--tt-danger-fg)] border border-red-500/25",
    };
  }
  return {
    icon: "text-[var(--tt-warn-fg)]",
    text: "text-[var(--tt-warn-fg)]",
    border: "border-amber-500/25",
    badge: "bg-amber-500/10 text-[var(--tt-warn-fg)] border border-amber-500/25",
  };
}

function severityLabel(severity: QualitySeverity): string {
  if (severity === "critical") return "严重";
  if (severity === "high") return "高风险";
  return "需关注";
}

function formatQualityCount(insight: QualityInsight): string {
  if (insight.id === "token-volume") return formatTokens(insight.count);
  if (insight.id === "long-running") return `${insight.count}m`;
  return insight.count.toLocaleString();
}

const CONTEXT_USAGE_AGENT_LABELS: Record<string, string> = {
  claude: "Claude Code", codex: "Codex", cursor: "Cursor", gemini: "Gemini CLI",
  antigravity: "Antigravity", qwen: "Qwen Code", opencode: "OpenCode", grok: "Grok",
  copilot: "Copilot", hermes: "Hermes", vibe: "Vibe",
};

// Agents whose per-message context decomposition is verified against real traces.
const CONTEXT_USAGE_SUPPORTED = new Set(["claude", "codex", "opencode"]);

function ContextUsageCard({ turns, agent, events, context }: { turns: ContextUsageTurn[]; agent: string | null; events: ContextUsageEvent[]; context: any }) {
  const agentLabel = (agent && CONTEXT_USAGE_AGENT_LABELS[agent]) ?? agent ?? "该 agent";
  // Index (into `turns`) of the turn whose composition detail is open, or null.
  const [detailIndex, setDetailIndex] = useState<number | null>(null);

  // The card stays present for a consistent experience, but only the verified
  // agents (Claude / Codex / OpenCode) get a real decomposition; everything else
  // shows this placeholder rather than speculative or fabricated numbers.
  if (turns.length === 0) {
    return (
      <div className="mb-8 bg-[var(--tt-panel)]/60 border border-[var(--tt-border)] rounded-[var(--tt-radius-lg)] p-5">
        <div className="text-[10px] font-black uppercase tracking-[0.2em] text-[var(--tt-fg-dim)] flex items-center gap-2 mb-3">
          <Activity size={12} strokeWidth={3} className="text-[var(--tt-brand)]" />
          Context Usage by Message
        </div>
        <div className="flex items-start gap-2.5 text-[12px] text-[var(--tt-fg-muted)] bg-[var(--tt-sunken)]/70 border border-[var(--tt-border)] rounded-[var(--tt-radius)] p-3">
          <Info size={14} className="text-[var(--tt-fg-faint)] shrink-0 mt-0.5" />
          <div>
            <span className="text-[var(--tt-fg)]">{agentLabel}</span> 暂不支持按消息分解上下文用量 (历史 / 本次输入 / 工具动态)。
            <div className="text-[11px] text-[var(--tt-fg-dim)] mt-1">已支持的 agent:Claude Code、Codex、OpenCode。</div>
          </div>
        </div>
      </div>
    );
  }

  const latest = turns[turns.length - 1];
  const peak = turns.reduce((best, turn) => (
    turn.peakInputTokens > best.peakInputTokens ? turn : best
  ), turns[0]);
  const totalCalls = turns.reduce((sum, turn) => sum + turn.calls, 0);
  // Only Codex logs a model_context_window, so % is shown only when it's known.
  const hasWindow = turns.some((t) => t.contextWindow != null);
  const latestPct = latest.peakContextPercent ?? 0;
  const peakPct = peak.peakContextPercent ?? 0;
  const pressureTone =
    peakPct >= 85 ? "text-[var(--tt-danger-fg)]" :
    peakPct >= 70 ? "text-[var(--tt-warn-fg)]" :
    "text-[var(--tt-success-fg)]";
  const recentTurns = turns.slice(-6).reverse();

  return (
    <div className="mb-8 bg-[var(--tt-panel)]/60 border border-[var(--tt-border)] rounded-[var(--tt-radius-lg)] p-5">
      <div className="flex items-center justify-between gap-3 mb-4">
        <div className="text-[10px] font-black uppercase tracking-[0.2em] text-[var(--tt-fg-dim)] flex items-center gap-2">
          <Activity size={12} strokeWidth={3} className="text-[var(--tt-brand)]" />
          Context Usage by Message
        </div>
        <div className="text-[10px] font-mono text-[var(--tt-fg-muted)]">
          {turns.length} user turns · {totalCalls} model calls
        </div>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2 mb-4">
        <ContextMetric label="Latest context" value={formatTokens(latest.totalContextTokens)} detail={hasWindow ? `${latestPct.toFixed(1)}%` : "context"} tone={hasWindow && latestPct >= 70 ? pressureTone : undefined} />
        <ContextMetric label="Session peak" value={formatTokens(peak.peakInputTokens)} detail={hasWindow ? `${peakPct.toFixed(1)}%` : "peak"} tone={hasWindow ? pressureTone : undefined} />
        <ContextMetric label="Window" value={hasWindow ? formatTokens(latest.contextWindow ?? peak.contextWindow) : "—"} detail="tokens" />
        <ContextMetric label="Cached latest" value={formatTokens(latest.cachedInputTokens)} detail={`${latest.calls} calls`} />
      </div>

      <div
        onClick={() => setDetailIndex(turns.length - 1)}
        className="bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded-[var(--tt-radius)] p-3 mb-4 cursor-pointer hover:border-[var(--tt-brand)]/50 transition-colors"
        title="点击查看本轮上下文构成详情"
      >
        <div className="flex items-center justify-between text-[11px] mb-2">
          <div className="min-w-0">
            <div className="text-[10px] uppercase tracking-[0.16em] text-[var(--tt-fg-dim)] flex items-center gap-1.5">Latest User Message <span className="text-[var(--tt-brand)] normal-case tracking-normal">· 点击看构成</span></div>
            <div className="text-[12px] font-medium text-[var(--tt-fg)] truncate mt-0.5">{latest.label}</div>
          </div>
          <div className="font-mono tabular text-[var(--tt-fg)] shrink-0 ml-3">
            {formatTokens(latest.totalContextTokens)}
            {hasWindow && <span className="text-[var(--tt-fg-dim)] ml-2">{latestPct.toFixed(1)}%</span>}
          </div>
        </div>
        <div className="h-1.5 w-full bg-[var(--tt-border)] rounded-full overflow-hidden flex">
          <div className="h-full bg-[var(--tt-fg-faint)]" style={{ width: `${ctxPct(latest.priorContextTokens, latest.totalContextTokens)}%` }} title="历史上下文" />
          <div className="h-full bg-emerald-400" style={{ width: `${ctxPct(latest.messageInputTokens, latest.totalContextTokens)}%` }} title="本次输入内容" />
          <div className="h-full bg-sky-400" style={{ width: `${ctxPct(latest.toolDynamicTokens, latest.totalContextTokens)}%` }} title="工具调用 (动态)" />
        </div>
        <div className="flex items-center gap-x-3 gap-y-1 flex-wrap mt-2 text-[10px] font-mono text-[var(--tt-fg-muted)]">
          <span className="inline-flex items-center gap-1"><span className="inline-block w-2 h-2 rounded-sm bg-[var(--tt-fg-faint)]" />历史 {formatTokens(latest.priorContextTokens)}</span>
          <span className="inline-flex items-center gap-1"><span className="inline-block w-2 h-2 rounded-sm bg-emerald-400" />本次输入 {formatTokens(latest.messageInputTokens)}</span>
          <span className="inline-flex items-center gap-1"><span className="inline-block w-2 h-2 rounded-sm bg-sky-400" />工具动态 {formatTokens(latest.toolDynamicTokens)}</span>
          <span className="ml-auto text-[var(--tt-fg-dim)]">总 = 历史 + 本次 + 工具 = {formatTokens(latest.totalContextTokens)}</span>
        </div>
      </div>

      <div className="space-y-1.5">
        {recentTurns.map((turn) => (
          <div
            key={`${turn.turnIndex}-${turn.userStep}`}
            onClick={() => setDetailIndex(turns.indexOf(turn))}
            title="点击查看本轮上下文构成详情"
            className={`grid items-center gap-3 text-[11px] bg-[var(--tt-sunken)]/70 border border-[var(--tt-border)] rounded px-2.5 py-2 cursor-pointer hover:border-[var(--tt-brand)]/50 transition-colors ${hasWindow ? "grid-cols-[1fr_auto_auto]" : "grid-cols-[1fr_auto]"}`}
          >
            <div className="min-w-0">
              <div className="text-[var(--tt-fg)] truncate">{turn.label}</div>
              <div className="text-[9px] uppercase tracking-[0.14em] text-[var(--tt-fg-dim)] mt-0.5">
                {turn.calls} calls · output {formatTokens(turn.outputTokens)} · reasoning {formatTokens(turn.reasoningOutputTokens)}
              </div>
            </div>
            <TurnTokenBreakdown turn={turn} />
            {hasWindow && (
              <div className={`font-mono tabular w-12 text-right ${(turn.peakContextPercent ?? 0) >= 70 ? pressureTone : "text-[var(--tt-fg-muted)]"}`}>
                {(turn.peakContextPercent ?? 0).toFixed(1)}%
              </div>
            )}
          </div>
        ))}
      </div>

      {detailIndex != null && turns[detailIndex] && (
        <TurnContextDetailModal
          turns={turns}
          index={detailIndex}
          events={events}
          context={context}
          agentLabel={agentLabel}
          onClose={() => setDetailIndex(null)}
        />
      )}
    </div>
  );
}

// Full-screen detail of one turn's context composition — what the 历史 / 本次输入 /
// 工具动态 token numbers actually contain. Shows verbatim content where the agent
// logs it (user message, prior turns, system prompt/instructions for Codex) and an
// honest token-only note where it doesn't (Claude never persists its system prompt).
function TurnContextDetailModal({ turns, index, events, context, agentLabel, onClose }: {
  turns: ContextUsageTurn[]; index: number; events: ContextUsageEvent[]; context: any; agentLabel: string; onClose: () => void;
}) {
  const turn = turns[index];
  const details = useMemo(() => collectTurnDetails(events, turns, index), [events, turns, index]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const priorFromTurns = details.priorTurns.reduce((sum, t) => sum + t.contributionTokens, 0);
  // Whatever 历史 isn't explained by prior conversation turns is the baseline
  // default context: system prompt + tool definitions + CLAUDE.md / project config.
  const baselineTokens = Math.max(0, turn.priorContextTokens - priorFromTurns);
  const systemPrompt: string | undefined = context?.systemPrompt;
  const instructions: string | undefined = context?.instructions;
  const skills = Array.isArray(context?.projectConfig?.skills) ? context.projectConfig.skills : [];
  const mcps = Array.isArray(context?.projectConfig?.mcpServers)
    ? context.projectConfig.mcpServers
    : Array.isArray(context?.projectConfig?.mcps) ? context.projectConfig.mcps : [];
  const hasDefaultText = !!(systemPrompt || instructions || skills.length || mcps.length || details.injected.length);

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center p-4 sm:p-8 bg-black/50 backdrop-blur-sm" onClick={onClose}>
      <div
        className="relative w-full max-w-2xl max-h-full overflow-y-auto bg-[var(--tt-panel)] border border-[var(--tt-border-strong)] rounded-[var(--tt-radius-lg)] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sticky top-0 bg-[var(--tt-panel)] border-b border-[var(--tt-border)] px-5 py-3.5 flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[10px] font-black uppercase tracking-[0.2em] text-[var(--tt-fg-dim)] flex items-center gap-2">
              <Activity size={12} strokeWidth={3} className="text-[var(--tt-brand)]" />
              本轮上下文构成
            </div>
            <div className="text-[13px] font-medium text-[var(--tt-fg)] truncate mt-1">{turn.label}</div>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            <div className="text-right font-mono">
              <div className="text-[14px] font-semibold text-[var(--tt-fg)]">{formatTokens(turn.totalContextTokens)}</div>
              <div className="text-[9px] uppercase tracking-[0.14em] text-[var(--tt-fg-dim)]">总上下文</div>
            </div>
            <button onClick={onClose} title="关闭 (Esc)" className="h-7 w-7 grid place-items-center rounded-md text-[var(--tt-fg-muted)] hover:text-[var(--tt-fg)] hover:tt-tint-1 transition-colors">✕</button>
          </div>
        </div>

        <div className="p-5 space-y-4">
          {/* 历史上下文 */}
          <DetailSection color="bg-[var(--tt-fg-faint)]" title="历史上下文" tokens={turn.priorContextTokens}>
            {/* 默认上下文 baseline */}
            <div className="rounded-[var(--tt-radius)] border border-[var(--tt-border)] bg-[var(--tt-sunken)] p-3">
              <div className="flex items-center justify-between mb-1.5">
                <div className="text-[11px] font-semibold text-[var(--tt-fg)]">默认上下文 · 系统提示 + 工具 + 项目配置</div>
                <div className="font-mono tabular text-[11px] text-[var(--tt-fg-muted)]">≈ {formatTokens(baselineTokens)}</div>
              </div>
              {index === 0 && (
                <div className="text-[10px] text-[var(--tt-warn-fg)] mb-1.5">首轮的系统提示 / CLAUDE.md 已计入“本次输入内容”,无法单独拆分其 token。</div>
              )}
              {instructions && (
                <DetailPre label="Instructions / CLAUDE.md" text={instructions} />
              )}
              {systemPrompt && (
                <DetailPre label="System prompt" text={systemPrompt} />
              )}
              {(skills.length > 0 || mcps.length > 0) && (
                <div className="mt-2 text-[10px] text-[var(--tt-fg-muted)] space-y-0.5">
                  {skills.length > 0 && <div><span className="text-[var(--tt-fg-dim)] uppercase tracking-[0.14em]">Skills:</span> {skills.map((s: any) => s.name || s).join(", ")}</div>}
                  {mcps.length > 0 && <div><span className="text-[var(--tt-fg-dim)] uppercase tracking-[0.14em]">MCP:</span> {mcps.map((m: any) => m.name || m).join(", ")}</div>}
                </div>
              )}
              {details.injected.length > 0 && (
                <div className="mt-2 space-y-1.5">
                  <div className="text-[9px] uppercase tracking-[0.14em] text-[var(--tt-fg-dim)]">注入上下文 · {details.injected.length} 项</div>
                  {details.injected.map((it, i) => (
                    <details key={i} className="group/inj rounded border border-[var(--tt-border)] bg-[var(--tt-panel)]">
                      <summary className="flex items-center gap-2 px-2.5 py-1.5 cursor-pointer text-[11px] text-[var(--tt-fg)] list-none">
                        <ChevronRight size={11} className="text-[var(--tt-fg-faint)] group-open/inj:rotate-90 transition-transform shrink-0" />
                        <span className="font-medium">{it.label}</span>
                        <span className="text-[var(--tt-fg-muted)] truncate">{it.summary.replace(/\s+/g, " ").slice(0, 80)}</span>
                      </summary>
                      <pre className="text-[10px] font-mono text-[var(--tt-fg-muted)] whitespace-pre-wrap break-words border-t border-[var(--tt-border)] p-2.5 max-h-56 overflow-y-auto">{it.summary.slice(0, 6000)}{it.summary.length > 6000 ? "\n…(截断)" : ""}</pre>
                    </details>
                  ))}
                </div>
              )}
              {!hasDefaultText && (
                <div className="text-[10px] text-[var(--tt-fg-muted)] leading-relaxed">
                  {agentLabel} 不会把系统提示与工具定义的原文写入会话记录,这里只能给出它们占用的 token 量(≈ {formatTokens(baselineTokens)})。
                </div>
              )}
            </div>
            {/* 之前的对话 */}
            <div className="mt-2">
              <div className="text-[10px] uppercase tracking-[0.14em] text-[var(--tt-fg-dim)] mb-1">之前的对话 · {details.priorTurns.length} 轮</div>
              {details.priorTurns.length === 0 ? (
                <div className="text-[11px] text-[var(--tt-fg-muted)]">本轮是首条用户消息,没有更早的对话。</div>
              ) : (
                <div className="space-y-1">
                  {details.priorTurns.map((p) => (
                    <div key={p.turnIndex} className="flex items-center justify-between gap-3 text-[11px] bg-[var(--tt-sunken)]/70 border border-[var(--tt-border)] rounded px-2.5 py-1.5">
                      <span className="text-[var(--tt-fg)] truncate">{p.label}</span>
                      <span className="font-mono tabular text-[var(--tt-fg-muted)] shrink-0">+{formatTokens(p.contributionTokens)}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </DetailSection>

          {/* 本次输入内容 */}
          <DetailSection color="bg-emerald-400" title="本次输入内容" tokens={turn.messageInputTokens}>
            {turn.fullText ? (
              <pre className="text-[11px] font-mono text-[var(--tt-fg-muted)] whitespace-pre-wrap break-words bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded-[var(--tt-radius)] p-3 max-h-72 overflow-y-auto">{turn.fullText}</pre>
            ) : (
              <div className="text-[11px] text-[var(--tt-fg-muted)]">(无文本内容)</div>
            )}
          </DetailSection>

          {/* 工具调用 (动态) */}
          <DetailSection color="bg-sky-400" title="工具调用 (动态)" tokens={turn.toolDynamicTokens}>
            {details.toolCalls.length === 0 ? (
              <div className="text-[11px] text-[var(--tt-fg-muted)]">本轮没有可解析的工具调用;该增量来自模型在本轮内累加的工具结果 / 推理。</div>
            ) : (
              <div className="space-y-1">
                {details.toolCalls.map((t, i) => (
                  <div key={i} className="text-[11px] bg-[var(--tt-sunken)]/70 border border-[var(--tt-border)] rounded px-2.5 py-1.5">
                    <span className="font-mono text-[var(--tt-cyan-fg)]">{t.name}</span>
                    {t.preview && <span className="text-[var(--tt-fg-muted)] ml-2 break-all">{t.preview}</span>}
                  </div>
                ))}
              </div>
            )}
          </DetailSection>
        </div>
      </div>
    </div>
  );
}

function DetailSection({ color, title, tokens, children }: { color: string; title: string; tokens: number; children: React.ReactNode }) {
  return (
    <div>
      <div className="flex items-center justify-between mb-2">
        <div className="flex items-center gap-2 text-[12px] font-semibold text-[var(--tt-fg)]">
          <span className={`inline-block w-2.5 h-2.5 rounded-sm ${color}`} />
          {title}
        </div>
        <div className="font-mono tabular text-[12px] text-[var(--tt-fg)]">{formatTokens(tokens)}</div>
      </div>
      {children}
    </div>
  );
}

function DetailPre({ label, text }: { label: string; text: string }) {
  return (
    <div className="mt-1.5">
      <div className="text-[9px] uppercase tracking-[0.14em] text-[var(--tt-fg-dim)] mb-1">{label}</div>
      <pre className="text-[10px] font-mono text-[var(--tt-fg-muted)] whitespace-pre-wrap break-words bg-[var(--tt-panel)] border border-[var(--tt-border)] rounded-lg p-2.5 max-h-48 overflow-y-auto">{text.slice(0, 6000)}{text.length > 6000 ? "\n…(截断)" : ""}</pre>
    </div>
  );
}

function ctxPct(part: number, total: number): number {
  return total > 0 ? Math.round((part / total) * 100) : 0;
}

// Per-turn context decomposition: 总 = 历史 + 本次输入内容 + 工具调用(动态).
// Renders the total + a 3-segment mini-bar, with a layered detail card on hover
// that breaks the number down and shows the verbatim user-message text — so a
// "20.7k for one short line" reads as "mostly 历史, tiny 本次输入".
function TurnTokenBreakdown({ turn }: { turn: ContextUsageTurn }) {
  const total = turn.totalContextTokens || turn.peakInputTokens || 0;
  const segs = [
    { key: "prior", label: "历史上下文", hint: "默认 system + 工具 + CLAUDE.md + 之前对话", tokens: turn.priorContextTokens, color: "bg-[var(--tt-fg-faint)]" },
    { key: "msg", label: "本次输入内容", hint: "你这条消息引起的上下文跳变", tokens: turn.messageInputTokens, color: "bg-emerald-400" },
    { key: "tool", label: "工具调用 (动态)", hint: "本轮跑工具时累加进上下文的量", tokens: turn.toolDynamicTokens, color: "bg-sky-400" },
  ];
  return (
    <div className="group/bd relative flex items-center gap-2 justify-end cursor-help">
      <span className="font-mono tabular text-[var(--tt-fg)]">{formatTokens(total)}</span>
      <span className="hidden sm:flex h-1.5 w-16 rounded-full overflow-hidden bg-[var(--tt-border)]">
        {segs.map((s) => (
          <span key={s.key} className={s.color} style={{ width: `${ctxPct(s.tokens, total)}%` }} />
        ))}
      </span>
      <div className="hidden group-hover/bd:block absolute right-0 top-full mt-1.5 z-40 w-72 rounded-[var(--tt-radius)] border border-[var(--tt-border-strong)] bg-[var(--tt-panel)] shadow-xl p-3 text-left cursor-default">
        <div className="text-[9px] font-black uppercase tracking-[0.18em] text-[var(--tt-fg-dim)] mb-2">本轮上下文构成</div>
        <div className="space-y-2">
          {segs.map((s) => (
            <div key={s.key}>
              <div className="flex items-center justify-between text-[11px] gap-2">
                <span className="flex items-center gap-1.5 min-w-0">
                  <span className={`inline-block w-2 h-2 rounded-sm shrink-0 ${s.color}`} />
                  <span className="text-[var(--tt-fg)] truncate">{s.label}</span>
                </span>
                <span className="font-mono tabular text-[var(--tt-fg)] shrink-0">
                  {formatTokens(s.tokens)} <span className="text-[var(--tt-fg-dim)]">{ctxPct(s.tokens, total)}%</span>
                </span>
              </div>
              <div className="text-[9px] text-[var(--tt-fg-muted)] pl-3.5 mt-0.5">{s.hint}</div>
            </div>
          ))}
        </div>
        <div className="flex items-center justify-between text-[11px] mt-2 pt-2 border-t border-[var(--tt-border)]">
          <span className="text-[9px] uppercase tracking-[0.14em] text-[var(--tt-fg-dim)]">总 = 历史 + 本次 + 工具</span>
          <span className="font-mono tabular font-semibold text-[var(--tt-fg)]">{formatTokens(total)}</span>
        </div>
        {turn.fullText && (
          <div className="mt-2 pt-2 border-t border-[var(--tt-border)]">
            <div className="text-[9px] uppercase tracking-[0.14em] text-[var(--tt-success-fg)] mb-1">本次输入内容原文</div>
            <div className="text-[11px] text-[var(--tt-fg-muted)] max-h-28 overflow-y-auto whitespace-pre-wrap break-words leading-snug">
              {turn.fullText.slice(0, 600)}{turn.fullText.length > 600 ? "…" : ""}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function ContextMetric({ label, value, detail, tone }: { label: string; value: string; detail: string; tone?: string }) {
  return (
    <div className="bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded px-3 py-2">
      <div className="text-[9px] uppercase tracking-[0.16em] text-[var(--tt-fg-dim)]">{label}</div>
      <div className={`text-[15px] font-semibold tabular mt-1 ${tone ?? "text-[var(--tt-fg)]"}`}>{value}</div>
      <div className="text-[10px] font-mono text-[var(--tt-fg-muted)] mt-0.5">{detail}</div>
    </div>
  );
}

function StatPill({ icon, label, value, tone }: { icon: React.ReactNode; label: string; value: number | string; tone?: "blue" | "amber" | "red" | "emerald" | "cyan" }) {
  const toneCls =
    tone === "blue"    ? "text-[var(--tt-brand)]" :
    tone === "amber"   ? "text-[var(--tt-warn-fg)]" :
    tone === "red"     ? "text-[var(--tt-danger-fg)]" :
    tone === "emerald" ? "text-[var(--tt-success-fg)]" :
    tone === "cyan"    ? "text-[var(--tt-cyan-fg)]" :
    "text-[var(--tt-fg)]";
  return (
    <div className="inline-flex items-center gap-1.5 bg-[var(--tt-panel)] border border-[var(--tt-border)] rounded-md px-2 h-7">
      <span className="text-[var(--tt-fg-faint)]">{icon}</span>
      <span className="text-[10px] font-medium text-[var(--tt-fg-dim)] uppercase tracking-[0.14em]">{label}</span>
      <span className={`text-[12px] font-semibold tabular ${toneCls}`}>{value}</span>
    </div>
  );
}

function TokenStat({ label, value, accent }: { label: string; value: string; accent?: string }) {
  return (
    <div className="flex flex-col items-center leading-tight">
      <span className={`text-[10px] uppercase tracking-[0.14em] ${accent ?? "text-[var(--tt-fg-dim)]"}`}>{label}</span>
      <span className={`text-[12px] font-semibold tabular ${accent ?? "text-[var(--tt-fg)]"}`}>{value}</span>
    </div>
  );
}

function TabBtn({ active, onClick, icon, children }: { active: boolean; onClick: () => void; icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      className={`flex-1 flex items-center justify-center gap-1.5 py-2.5 border-b-2 transition-colors ${active ? "border-blue-500 text-[var(--tt-brand)] bg-blue-500/5" : "border-transparent text-[var(--tt-fg-dim)] hover:text-[var(--tt-fg)]"}`}
    >
      {icon}
      {children}
    </button>
  );
}

function StepRow({ step, active, beyond, onClick }: { step: Step; active: boolean; beyond: boolean; onClick: () => void }) {
  const icon: Record<StepKind, React.ReactNode> = {
    user: <User size={11} />,
    assistant: <MessageSquare size={11} />,
    reasoning: <Brain size={11} />,
    tool: <Wrench size={11} />,
    tool_result: <Terminal size={11} />,
    meta: <Info size={11} />,
    other: <Zap size={11} />,
  };
  const color: Record<StepKind, string> = {
    user: "text-[var(--tt-brand)]",
    assistant: "text-[var(--tt-success-fg)]",
    reasoning: "text-[var(--tt-warn-fg)]",
    tool: "text-sky-400",
    tool_result: "text-[var(--tt-fg-dim)]",
    meta: "text-[var(--tt-fg-faint)]",
    other: "text-[var(--tt-fg-faint)]",
  };
  return (
    <button
      onClick={onClick}
      className={`w-full text-left flex items-center gap-2 px-3 py-1.5 text-[10px] font-mono border-l-2 transition-colors ${active ? "bg-blue-500/10 border-blue-500" : "border-transparent hover:bg-[var(--tt-panel)]/70"} ${beyond ? "opacity-30" : ""}`}
    >
      <span className="text-[var(--tt-fg-faint)] w-7 tabular-nums">{step.idx.toString().padStart(3, "0")}</span>
      <span className={color[step.kind]}>{icon[step.kind]}</span>
      <span className="text-[var(--tt-fg)] truncate flex-1">{step.label}</span>
    </button>
  );
}

function ContextPanel({ ctx }: { ctx: any }) {
  const Row = ({ k, v, mono = true }: { k: string; v?: any; mono?: boolean }) =>
    v ? (
      <div className="space-y-0.5">
        <div className="text-[9px] font-semibold uppercase tracking-[0.16em] text-[var(--tt-fg-dim)]">{k}</div>
        <div className={`text-[var(--tt-fg)] break-all ${mono ? "font-mono text-[10px]" : ""}`}>{typeof v === "string" ? v : JSON.stringify(v)}</div>
      </div>
    ) : null;
  const hasAny = ctx.model || ctx.cwd || ctx.systemPrompt || ctx.instructions || ctx.sandbox;
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2 text-[10px] font-semibold uppercase tracking-[0.18em] text-[var(--tt-fg-muted)]">
        <Cpu size={12} /> Session Context
      </div>
      {ctx.sessionId && (
        <div className="space-y-1">
          <div className="text-[9px] font-semibold uppercase tracking-[0.16em] text-[var(--tt-fg-dim)]">Session ID</div>
          <div className="flex items-center gap-1.5 bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded px-2 py-1.5">
            <span className="text-[10px] font-mono text-[var(--tt-fg)] break-all flex-1" title={ctx.sessionId}>{ctx.sessionId}</span>
            <button
              onClick={() => { navigator.clipboard?.writeText(ctx.sessionId); }}
              className="text-[9px] font-black uppercase text-[var(--tt-fg-dim)] hover:text-[var(--tt-brand)] transition-colors px-1"
              title="Copy">
              copy
            </button>
          </div>
          {ctx.agent && <div className="text-[9px] font-mono text-[var(--tt-fg-faint)] uppercase">agent: {ctx.agent}</div>}
        </div>
      )}
      <Row k="Model" v={ctx.model} />
      <Row k="Provider" v={ctx.provider} />
      {ctx.modelsUsed && ctx.modelsUsed.length > 0 && (
        <div className="space-y-1">
          <div className="text-[9px] font-semibold uppercase tracking-[0.16em] text-[var(--tt-fg-dim)]">Models Used ({ctx.modelsUsed.length})</div>
          <div className="flex flex-wrap gap-1.5">
            {ctx.modelsUsed.map((m: string) => (
              <span key={m} className="flex items-center gap-1 text-[10px] font-mono text-[var(--tt-success-fg)] bg-emerald-500/10 px-2 py-0.5 rounded border border-emerald-500/20">
                <Cpu size={10} /> {m}
              </span>
            ))}
          </div>
        </div>
      )}
      <Row k="CWD" v={ctx.cwd} />

      {ctx.projectConfig && (ctx.projectConfig.counts?.skills > 0 || ctx.projectConfig.counts?.mcps > 0) && (
        <div className="space-y-3 pt-2 border-t border-[var(--tt-border)]">
          <div className="flex items-center gap-2 text-[10px] font-semibold uppercase tracking-[0.18em] text-[var(--tt-fg-muted)]">
            <Settings2 size={12} /> Project Configuration
          </div>
          {ctx.projectConfig.counts.skills > 0 && (
            <details open>
              <summary className="text-[9px] font-semibold uppercase tracking-[0.16em] text-[var(--tt-fg-dim)] cursor-pointer hover:text-[var(--tt-fg)]">
                Skills ({ctx.projectConfig.counts.skills}) ▸
              </summary>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {ctx.projectConfig.skills.map((s: any, i: number) => (
                  <span
                    key={i}
                    title={`${s.scope} · ${s.agent}${s.description ? "\n" + s.description : ""}`}
                    className={`text-[10px] font-mono px-2 py-0.5 rounded border ${s.scope === "project" ? "bg-cyan-500/10 text-[var(--tt-cyan-fg)] border-cyan-500/20" : "tt-tint-2 text-[var(--tt-fg-muted)] border-[var(--tt-border-strong)]"}`}
                  >
                    {s.name}
                  </span>
                ))}
              </div>
            </details>
          )}
          {ctx.projectConfig.counts.mcps > 0 && (
            <details open>
              <summary className="text-[9px] font-semibold uppercase tracking-[0.16em] text-[var(--tt-fg-dim)] cursor-pointer hover:text-[var(--tt-fg)]">
                MCP Servers ({ctx.projectConfig.counts.mcps}) ▸
              </summary>
              <div className="mt-2 space-y-1">
                {ctx.projectConfig.mcps.map((m: any, i: number) => (
                  <div key={i} className="flex items-center justify-between gap-2 text-[10px] font-mono bg-[var(--tt-panel)]/70 border border-[var(--tt-border)] rounded px-2 py-1">
                    <span className="text-[var(--tt-fg)] truncate" title={m.command || m.url || ""}>{m.name}</span>
                    <span className={`px-1.5 py-0.5 rounded text-[8px] font-black uppercase ${m.scope === "project" ? "bg-blue-500/10 text-[var(--tt-brand)] border border-blue-500/20" : "tt-tint-2 text-[var(--tt-fg-muted)] border border-[var(--tt-border-strong)]"}`}>{m.agent}</span>
                  </div>
                ))}
              </div>
            </details>
          )}
        </div>
      )}

      <Row k="Sandbox" v={ctx.sandbox} />
      <Row k="Approval Policy" v={ctx.approvalPolicy} />
      <Row k="Reasoning Effort" v={ctx.reasoningEffort} />
      {ctx.instructions && (
        <details>
          <summary className="text-[9px] font-semibold uppercase tracking-[0.16em] text-[var(--tt-fg-dim)] cursor-pointer hover:text-[var(--tt-fg)]">Instructions ▸</summary>
          <pre className="mt-2 text-[10px] font-mono text-[var(--tt-fg-muted)] whitespace-pre-wrap bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded-lg p-3 max-h-64 overflow-y-auto">{ctx.instructions}</pre>
        </details>
      )}
      {ctx.systemPrompt && (
        <details>
          <summary className="text-[9px] font-semibold uppercase tracking-[0.16em] text-[var(--tt-fg-dim)] cursor-pointer hover:text-[var(--tt-fg)]">System Prompt ▸</summary>
          <pre className="mt-2 text-[10px] font-mono text-[var(--tt-fg-muted)] whitespace-pre-wrap bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded-lg p-3 max-h-64 overflow-y-auto">
            {ctx.systemPrompt.slice(0, 4000)}
            {ctx.systemPrompt.length > 4000 ? "\n…(truncated)" : ""}
          </pre>
        </details>
      )}
      {ctx.env && (
        <details>
          <summary className="text-[9px] font-semibold uppercase tracking-[0.16em] text-[var(--tt-fg-dim)] cursor-pointer hover:text-[var(--tt-fg)]">Environment ▸</summary>
          <pre className="mt-2 text-[10px] font-mono text-[var(--tt-fg-muted)] whitespace-pre-wrap bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded-lg p-3 max-h-48 overflow-y-auto">{JSON.stringify(ctx.env, null, 2)}</pre>
        </details>
      )}
      {!hasAny && <div className="text-[var(--tt-fg-faint)] text-[10px] italic">No context metadata found for this session.</div>}
    </div>
  );
}

function ToolsPanel({ summary, onJump }: { summary: { name: string; count: number; avg: number }[]; onJump: (name: string) => void }) {
  if (!summary.length) return <div className="text-[var(--tt-fg-faint)] text-[10px] italic">No tool calls in this session.</div>;
  const maxCount = summary[0]?.count || 1;
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2 text-[10px] font-semibold uppercase tracking-[0.18em] text-[var(--tt-fg-muted)]">
        <Wrench size={12} /> Tool Summary
      </div>
      {summary.map((t) => (
        <button key={t.name} onClick={() => onJump(t.name)} className="w-full text-left bg-[var(--tt-panel)]/70 border border-[var(--tt-border)] hover:border-[var(--tt-border-strong)] rounded-lg px-3 py-2 transition-colors">
          <div className="flex items-center justify-between mb-1">
            <span className="text-[11px] font-mono text-[var(--tt-fg)] truncate">{t.name}</span>
            <span className="text-[9px] font-black text-[var(--tt-brand)] tabular-nums">×{t.count}</span>
          </div>
          <div className="h-1 tt-tint-2 rounded overflow-hidden">
            <div className="h-full bg-blue-500/60" style={{ width: `${(t.count / maxCount) * 100}%` }} />
          </div>
          <div className="text-[9px] font-mono text-[var(--tt-fg-faint)] mt-1">avg {t.avg >= 1000 ? `${(t.avg / 1000).toFixed(2)}s` : `${t.avg.toFixed(0)}ms`}</div>
        </button>
      ))}
    </div>
  );
}

function ArtifactsPanel({ artifacts }: { artifacts: Artifact[] }) {
  if (!artifacts.length) return <div className="text-[var(--tt-fg-faint)] text-[10px] italic">No artifacts for this session.</div>;
  
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-2 text-[10px] font-semibold uppercase tracking-[0.18em] text-[var(--tt-fg-muted)]">
        <LayoutPanelLeft size={12} /> Session Artifacts
      </div>
      <div className="space-y-4">
        {artifacts.map((a, i) => (
          <div key={i} className="bg-[var(--tt-panel)]/70 border border-[var(--tt-border)] rounded-xl overflow-hidden group text-[11px]">
            <div className="px-3 py-2 border-b border-[var(--tt-border)] bg-[var(--tt-sunken)]/60 flex items-center justify-between">
               <div className="flex items-center gap-2 min-w-0">
                  {a.type === 'video' ? <Play size={10} className="text-[var(--tt-brand)]" /> : 
                   a.type === 'image' ? <LayoutPanelLeft size={10} className="text-[var(--tt-success-fg)]" /> :
                   a.type === 'terminal' ? <Terminal size={10} className="text-[var(--tt-violet-fg)]" /> :
                   <FileText size={10} className="text-[var(--tt-fg-muted)]" />}
                  <span className="text-[10px] font-mono text-[var(--tt-fg)] truncate" title={a.name}>{a.name}</span>
               </div>
               <a
                 href={artifactUrl(`/artifacts?path=${encodeURIComponent(a.path)}`)}
                 download={a.name}
                 className="text-[8px] font-black uppercase text-[var(--tt-fg-dim)] hover:text-[var(--tt-fg)] transition-colors"
               >
                 DL
               </a>
            </div>
            
            <div className="p-3">
               {a.type === 'video' && (
                 <video controls className="w-full rounded-lg bg-black aspect-video">
                   <source src={artifactUrl(`/artifacts?path=${encodeURIComponent(a.path)}`)} type="video/mp4" />
                   Your browser does not support the video tag.
                 </video>
               )}
               {a.type === 'image' && (
                 <img
                    src={artifactUrl(`/artifacts?path=${encodeURIComponent(a.path)}`)}
                    alt={a.name}
                    className="w-full rounded-lg bg-[var(--tt-sunken)]" 
                 />
               )}
               {(a.type === 'terminal' || a.type === 'document') && (
                 <div className="max-h-48 overflow-y-auto scrollbar-thin">
                    <ArtifactViewer path={a.path} />
                 </div>
               )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function ArtifactViewer({ path }: { path: string }) {
  const [content, setContent] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    apiFetch(`/artifacts?path=${encodeURIComponent(path)}`)
      .then(res => res.text())
      .then(t => {
        setContent(t);
        setLoading(false);
      })
      .catch(() => setLoading(false));
  }, [path]);

  if (loading) return <div className="animate-pulse h-4 tt-tint-2 rounded w-1/2"></div>;
  return (
    <pre className="text-[9px] font-mono text-[var(--tt-fg-muted)] whitespace-pre-wrap break-all leading-relaxed">
      {content || "Failed to load content."}
    </pre>
  );
}

function EventCard({ event, mode = "all", agent }: { event: any, mode?: "dialogue" | "brain" | "all", agent?: string | null }) {
  const { type, timestamp, message, attachment, toolUseResult, payload, content, thoughts, toolCalls } = event;

  // Render a tiny timestamp badge if available
  const renderTimestamp = () => {
    const ts = timestamp || event.normalized_timestamp;
    if (!ts) return null;
    const date = new Date(ts);
    if (Number.isNaN(date.getTime())) return null;
    const timeStr = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
    return (
      <div className="flex items-center gap-1 text-[9px] font-mono text-[var(--tt-fg-dim)] mb-2 opacity-60 group-hover:opacity-100 transition-opacity">
        <Clock size={10} />
        {timeStr}
      </div>
    );
  };

  // Helper to extract text from content array (Used by Claude and Cursor)
  const extractText = (contentArr: any[]) => {
    if (!Array.isArray(contentArr)) return "";
    return contentArr
      .filter((c: any) => c.type === "text")
      .map((c: any) => c.text)
      .filter(Boolean)
      .join("\n");
  };

  const parts: React.ReactNode[] = [];

  // 1. OLLAMA
  if (agent === "ollama") {
     parts.push(
        <div className="bg-[var(--tt-panel)] border border-[var(--tt-border)] rounded-[var(--tt-radius-lg)] p-6 relative overflow-hidden group hover:border-[var(--tt-border-strong)] transition-all text-left">
          <div className="absolute top-0 left-0 w-1 h-full bg-blue-600"></div>
          <div className="flex justify-between items-start mb-4">
            <div className="flex items-center gap-2 text-[var(--tt-brand)] font-black text-[10px] uppercase tracking-[0.2em]">
                <User size={16} strokeWidth={3} /> Ollama History
            </div>
            {renderTimestamp()}
          </div>
          <div className="text-[var(--tt-fg)] whitespace-pre-wrap text-sm leading-relaxed font-medium">{content}</div>
        </div>
     );
  }

  // 2. COPILOT (Separate blocks for user/assistant parts)
  if (agent === "copilot") {
    if (type === "user" && payload?.text) {
       parts.push(
        <div className="bg-[var(--tt-panel)] border border-[var(--tt-border)] rounded-[var(--tt-radius-lg)] p-6 relative overflow-hidden group hover:border-[var(--tt-border-strong)] transition-all text-left">
          <div className="absolute top-0 left-0 w-1 h-full bg-blue-600"></div>
          <div className="flex justify-between items-start mb-4">
            <div className="flex items-center gap-2 text-[var(--tt-brand)] font-black text-[10px] uppercase tracking-[0.2em]">
                <User size={16} strokeWidth={3} /> User Prompt
            </div>
            {renderTimestamp()}
          </div>
          <div className="text-[var(--tt-fg)] whitespace-pre-wrap text-sm leading-relaxed font-medium">{payload.text}</div>
        </div>
       );
    }
    if (type === "assistant_thinking" && payload?.text && mode !== "dialogue") {
       parts.push(
        <div className="bg-indigo-500/5 border border-indigo-500/20 rounded-[var(--tt-radius)] p-6 ml-4 border-l-4 border-l-indigo-500/50 group">
          <div className="flex justify-between items-start mb-3">
            <div className="flex items-center gap-2 text-[var(--tt-violet-fg)] font-bold text-xs uppercase tracking-widest">
              <Brain size={16} /> Copilot Reasoning
            </div>
            {renderTimestamp()}
          </div>
          <div className="text-[var(--tt-fg-muted)] whitespace-pre-wrap italic text-xs leading-relaxed font-mono opacity-80">{payload.text}</div>
        </div>
       );
    }
    if (type === "assistant" && Array.isArray(payload)) {
       const thinkingParts = payload.filter((p: any) => p.kind === "thinking" || p.type === "thinking");
       const textParts = payload.filter((p: any) => p.kind !== "thinking" && p.type !== "thinking" && (p.value || typeof p === 'string'));
       const combinedText = textParts.map((p: any) => typeof p === 'string' ? p : (p.value || "")).join("");

       if (thinkingParts.length > 0 && mode !== "dialogue") {
         thinkingParts.forEach((p: any, i: number) => {
           parts.push(
             <div key={`copilot-think-${i}`} className="bg-indigo-500/5 border border-indigo-500/20 rounded-[var(--tt-radius)] p-6 ml-4 border-l-4 border-l-indigo-500/50 group">
               <div className="flex justify-between items-start mb-3">
                 <div className="flex items-center gap-2 text-[var(--tt-violet-fg)] font-bold text-xs uppercase tracking-widest">
                   <Brain size={16} /> Reasoning
                 </div>
                 {renderTimestamp()}
               </div>
               <div className="text-[var(--tt-fg-muted)] whitespace-pre-wrap italic text-xs leading-relaxed font-mono opacity-80">{p.value}</div>
             </div>
           );
         });
       }
       if (combinedText && mode !== "brain") {
         parts.push(
           <div className="bg-[var(--tt-panel)] border border-[var(--tt-border)] rounded-[var(--tt-radius-lg)] p-6 relative overflow-hidden group hover:border-[var(--tt-border-strong)] transition-all">
             <div className="absolute top-0 left-0 w-1 h-full bg-indigo-600"></div>
             <div className="flex justify-between items-start mb-4">
               <div className="flex items-center gap-2 text-[var(--tt-violet-fg)] font-black text-[10px] uppercase tracking-[0.2em]">
                   <GitBranch size={16} strokeWidth={3} /> Response
               </div>
               {renderTimestamp()}
             </div>
             <ResponseBody text={combinedText} />
           </div>
         );
       }
    }
  }

  // 3. VIBE / OPENCODE Common User Prompt
  if (type === "user" && payload?.content && !message) {
     parts.push(
        <div className="bg-[var(--tt-panel)] border border-[var(--tt-border)] rounded-[var(--tt-radius-lg)] p-6 relative overflow-hidden group hover:border-[var(--tt-border-strong)] transition-all text-left">
          <div className="absolute top-0 left-0 w-1 h-full bg-blue-600"></div>
          <div className="flex justify-between items-start mb-4">
            <div className="flex items-center gap-2 text-[var(--tt-brand)] font-black text-[10px] uppercase tracking-[0.2em]">
                <User size={16} strokeWidth={3} /> User Prompt
            </div>
            {renderTimestamp()}
          </div>
          <div className="text-[var(--tt-fg)] whitespace-pre-wrap text-sm leading-relaxed font-medium">{payload.content}</div>
        </div>
     );
  }

  // 4. VIBE / OPENCODE / HERMES Assistant Response
  if (type === "assistant" && payload?.content && !message) {
    const isOpencode = agent === "opencode";
    const isHermes = agent === "hermes";
    const accent = isHermes ? "bg-yellow-500" : isOpencode ? "bg-amber-600" : "bg-pink-600";
    const textColor = isHermes ? "text-[#eab308]" : isOpencode ? "text-[var(--tt-warn-fg)]" : "text-[var(--tt-danger-fg)]";
    parts.push(
      <div className="bg-[var(--tt-panel)] border border-[var(--tt-border)] rounded-[var(--tt-radius-lg)] p-6 relative overflow-hidden group hover:border-[var(--tt-border-strong)] transition-all text-left">
        <div className={`absolute top-0 left-0 w-1 h-full ${accent}`}></div>
        <div className="flex justify-between items-start mb-4">
          <div className={`flex items-center gap-2 ${textColor} font-black text-[10px] uppercase tracking-[0.2em]`}>
              <Zap size={16} strokeWidth={3} /> Response
          </div>
          {renderTimestamp()}
        </div>
        <ResponseBody text={payload.content} />
      </div>
    );
  }

  // 5. OPENCODE tool_call
  if (agent === "opencode" && type === "tool_call" && payload && mode !== "dialogue") {
    const state = payload.state || {};
    const status = state.status;
    const input = state.input;
    const output = state.output;
    parts.push(
      <div className="bg-[var(--tt-panel)]/70 border border-[var(--tt-border)] rounded-[var(--tt-radius)] p-4 group">
        <div className="flex items-center justify-between mb-2">
          <div className="flex items-center gap-2 text-[var(--tt-warn-fg)] font-black text-[10px] uppercase tracking-[0.2em]">
            <Wrench size={14} strokeWidth={3} /> Tool · {payload.tool || "unknown"}
          </div>
          <div className="flex items-center gap-3">
             {renderTimestamp()}
             {status && <span className="text-[9px] font-bold uppercase tracking-widest text-[var(--tt-fg-dim)]">{status}</span>}
          </div>
        </div>
        {input && (
          <details className="mt-1">
            <summary className="text-[10px] font-mono text-[var(--tt-fg-dim)] cursor-pointer hover:text-[var(--tt-fg)]">input ▸</summary>
            <pre className="mt-2 text-[10px] font-mono text-[var(--tt-fg-muted)] whitespace-pre-wrap bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded-lg p-3 max-h-64 overflow-y-auto">{typeof input === "string" ? input : JSON.stringify(input, null, 2)}</pre>
          </details>
        )}
        {output && (
          <details className="mt-1">
            <summary className="text-[10px] font-mono text-[var(--tt-fg-dim)] cursor-pointer hover:text-[var(--tt-fg)]">output ▸</summary>
            <pre className="mt-2 text-[10px] font-mono text-[var(--tt-fg-muted)] whitespace-pre-wrap bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded-lg p-3 max-h-64 overflow-y-auto">{typeof output === "string" ? output.slice(0, 4000) : JSON.stringify(output, null, 2).slice(0, 4000)}</pre>
          </details>
        )}
      </div>
    );
  }

  // 5a. HERMES tool_call (with delegate_task special-casing)
  if (agent === "hermes" && type === "tool_call" && payload && mode !== "dialogue") {
    const toolName = payload.tool || "unknown";
    const isDelegate = toolName === "delegate_task";
    const isMemory = toolName === "memory";
    const args = payload.args;
    let goalPreview: string | null = null;
    if (isDelegate && args && typeof args === "object") {
      goalPreview = args.goal || args.prompt || args.task || null;
    }
    const accent = isDelegate
      ? "text-violet-300"
      : isMemory
      ? "text-cyan-300"
      : "text-[var(--tt-warn-fg)]";
    parts.push(
      <div className={`bg-[var(--tt-panel)]/70 border border-[var(--tt-border)] rounded-[var(--tt-radius)] p-4 group ${isDelegate ? "border-violet-500/30" : isMemory ? "border-cyan-500/30" : ""}`}>
        <div className="flex items-center justify-between mb-2">
          <div className={`flex items-center gap-2 ${accent} font-black text-[10px] uppercase tracking-[0.2em]`}>
            {isDelegate ? <GitBranch size={14} strokeWidth={3} /> : <Wrench size={14} strokeWidth={3} />}
            {isDelegate ? "Subagent · delegate_task" : `Tool · ${toolName}`}
          </div>
          {renderTimestamp()}
        </div>
        {goalPreview && (
          <div className="text-[12px] text-[var(--tt-fg)] mb-2 italic">
            “{goalPreview.length > 240 ? goalPreview.slice(0, 240) + "…" : goalPreview}”
          </div>
        )}
        {args && (
          <details className="mt-1">
            <summary className="text-[10px] font-mono text-[var(--tt-fg-dim)] cursor-pointer hover:text-[var(--tt-fg)]">arguments ▸</summary>
            <pre className="mt-2 text-[10px] font-mono text-[var(--tt-fg-muted)] whitespace-pre-wrap bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded-lg p-3 max-h-64 overflow-y-auto">{typeof args === "string" ? args : JSON.stringify(args, null, 2)}</pre>
          </details>
        )}
      </div>
    );
  }

  // 5b. HERMES tool_result — pair to its tool_call via callID; for delegate_task,
  // surface the child summary as a richer card with metadata.
  if (agent === "hermes" && type === "tool_result" && payload && mode !== "dialogue") {
    const toolName = payload.tool || "";
    const content = payload.content || "";
    const isDelegate = toolName === "delegate_task";
    let parsed: any = null;
    if (isDelegate && content) {
      try { parsed = JSON.parse(content); } catch { parsed = null; }
    }
    // delegate_task returns {results: [{summary, tokens, duration_seconds, status, ...}], ...}
    const results = Array.isArray(parsed?.results) ? parsed.results : null;
    parts.push(
      <div className={`bg-[var(--tt-panel)]/40 border ${isDelegate ? "border-violet-500/20" : "border-[var(--tt-border)]"} rounded-[var(--tt-radius)] p-4 ml-4 group`}>
        <div className="flex items-center justify-between mb-2">
          <div className={`flex items-center gap-2 ${isDelegate ? "text-violet-300" : "text-[var(--tt-fg-muted)]"} font-black text-[10px] uppercase tracking-[0.2em]`}>
            {isDelegate ? <GitBranch size={14} strokeWidth={3} /> : <Wrench size={14} strokeWidth={3} />}
            {isDelegate ? `Subagent result${results && results.length > 1 ? ` · ${results.length} children` : ""}` : `Result · ${toolName}`}
          </div>
          {renderTimestamp()}
        </div>
        {results ? (
          <div className="space-y-3">
            {results.map((r: any, i: number) => (
              <div key={i} className="bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded p-3">
                <div className="flex items-center justify-between text-[10px] font-mono text-[var(--tt-fg-dim)] mb-1.5">
                  <span>child #{r.task_index ?? i + 1} · {r.model || "—"}</span>
                  <span className="flex items-center gap-2">
                    {typeof r.duration_seconds === "number" && <span>{r.duration_seconds.toFixed(1)}s</span>}
                    {r.tokens && <span>{(r.tokens.input || 0).toLocaleString()}/{(r.tokens.output || 0).toLocaleString()} tok</span>}
                    {r.status && (
                      <span className={r.status === "completed" ? "text-[var(--tt-success-fg)]" : "text-[var(--tt-danger-fg)]"}>
                        {r.status}
                      </span>
                    )}
                  </span>
                </div>
                {r.summary && (
                  <div className="text-[11px] text-[var(--tt-fg)] whitespace-pre-wrap leading-relaxed">
                    {r.summary.length > 600 ? r.summary.slice(0, 600) + "…" : r.summary}
                  </div>
                )}
                {Array.isArray(r.tool_trace) && r.tool_trace.length > 0 && (
                  <details className="mt-2">
                    <summary className="text-[9px] font-mono text-[var(--tt-fg-dim)] cursor-pointer">tool trace · {r.tool_trace.length} call{r.tool_trace.length === 1 ? "" : "s"} ▸</summary>
                    <div className="mt-1 space-y-0.5">
                      {r.tool_trace.map((t: any, j: number) => (
                        <div key={j} className="text-[10px] font-mono text-[var(--tt-fg-muted)]">
                          {t.tool || "?"} <span className="text-[var(--tt-fg-dim)]">({t.status || "—"})</span>
                        </div>
                      ))}
                    </div>
                  </details>
                )}
              </div>
            ))}
          </div>
        ) : content ? (
          <details>
            <summary className="text-[10px] font-mono text-[var(--tt-fg-dim)] cursor-pointer hover:text-[var(--tt-fg)]">output · {content.length.toLocaleString()} chars ▸</summary>
            <pre className="mt-2 text-[10px] font-mono text-[var(--tt-fg-muted)] whitespace-pre-wrap bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded-lg p-3 max-h-80 overflow-y-auto">{content.slice(0, 6000)}</pre>
          </details>
        ) : (
          <div className="text-[10px] font-mono text-[var(--tt-fg-dim)] italic">empty result</div>
        )}
      </div>
    );
  }

  // 6. GEMINI / ANTIGRAVITY (Multi-part support: thoughts + content + toolCalls)
  if (thoughts && Array.isArray(thoughts) && mode !== "dialogue") {
    parts.push(
      <div className="space-y-4">
        {thoughts.map((thought: any, i: number) => (
          <div key={i} className="bg-cyan-500/5 border border-cyan-500/20 rounded-[var(--tt-radius)] p-6 ml-4 border-l-4 border-l-cyan-500/50 group">
            <div className="flex justify-between items-start mb-3">
              <div className="flex items-center gap-2 text-[var(--tt-cyan-fg)] font-bold text-xs uppercase tracking-widest">
                <Brain size={16} /> {thought.subject || "Reasoning"}
              </div>
              {renderTimestamp()}
            </div>
            <div className="text-[var(--tt-fg-muted)] whitespace-pre-wrap italic text-[11px] leading-relaxed font-mono opacity-80">{thought.description}</div>
          </div>
        ))}
      </div>
    );
  }

  if (toolCalls && Array.isArray(toolCalls) && mode !== "dialogue") {
    parts.push(
      <div className="space-y-4">
        {toolCalls.map((call: any, i: number) => (
          <div key={i} className="space-y-4">
            <div className="bg-blue-500/5 border border-blue-500/20 rounded-[var(--tt-radius)] p-6 ml-4 border-l-4 border-l-blue-500/50 group">
              <div className="flex justify-between items-start mb-4">
                <div className="flex items-center gap-2 text-[var(--tt-brand)] font-bold text-xs uppercase tracking-widest">
                  <Code size={16} /> Tool Call: {call.name}
                </div>
                {renderTimestamp()}
              </div>
              <pre className="bg-[var(--tt-sunken)] text-[var(--tt-brand)] p-5 rounded-xl text-[11px] overflow-x-auto font-mono border border-[var(--tt-border)]">
                {JSON.stringify(call.args, null, 2)}
              </pre>
            </div>
            {call.result && (
              <div className="bg-[var(--tt-panel)] border border-[var(--tt-border)] rounded-[var(--tt-radius)] p-5 ml-8 group hover:border-emerald-500/30 transition-all">
                <div className="flex justify-between items-start mb-4">
                  <div className="flex items-center gap-2 text-[var(--tt-fg-dim)] font-bold text-xs uppercase tracking-widest group-hover:text-[var(--tt-success-fg)]">
                    <Terminal size={16} /> Tool Output
                  </div>
                  {renderTimestamp()}
                </div>
                <pre className="bg-[var(--tt-sunken)] text-[var(--tt-success-fg)] p-5 rounded-xl text-[11px] overflow-x-auto font-mono border border-[var(--tt-border)]">
                  {typeof call.result === 'string' ? call.result : JSON.stringify(call.result, null, 2)}
                </pre>
              </div>
            )}
          </div>
        ))}
      </div>
    );
  }

  if (type === "user" && content && (agent === "gemini" || agent === "antigravity")) {
    const textContent = Array.isArray(content) ? content.map((c: any) => c.text).filter(Boolean).join("\n") : (typeof content === 'string' ? content : "");
    if (textContent) {
      parts.push(
        <div className="bg-[var(--tt-panel)] border border-[var(--tt-border)] rounded-[var(--tt-radius-lg)] p-6 relative overflow-hidden group hover:border-[var(--tt-border-strong)] transition-all text-left">
          <div className="absolute top-0 left-0 w-1 h-full bg-blue-600"></div>
          <div className="flex justify-between items-start mb-4">
            <div className="flex items-center gap-2 text-[var(--tt-brand)] font-black text-[10px] uppercase tracking-[0.2em]">
                <User size={16} strokeWidth={3} /> User Prompt
            </div>
            {renderTimestamp()}
          </div>
          <div className="text-[var(--tt-fg)] whitespace-pre-wrap text-sm leading-relaxed font-medium">{textContent}</div>
        </div>
      );
    }
  }

  const role = event.role || event.message?.role;
  if ((type === "assistant" || role === "assistant" || role === "model" || role === "gemini" || type === "model" || type === "gemini") && typeof content === 'string' && content.trim() && mode !== "brain") {
    parts.push(
      <div className="bg-[var(--tt-panel)] border border-[var(--tt-border)] rounded-[var(--tt-radius-lg)] p-6 relative overflow-hidden group hover:border-[var(--tt-border-strong)] transition-all text-left">
        <div className="absolute top-0 left-0 w-1 h-full bg-cyan-600"></div>
        <div className="flex justify-between items-start mb-4">
          <div className="flex items-center gap-2 text-[var(--tt-cyan-fg)] font-black text-[10px] uppercase tracking-[0.2em]">
              <Sparkles size={16} strokeWidth={3} /> Response
          </div>
          {renderTimestamp()}
        </div>
        <ResponseBody text={content} />
      </div>
    );
  }

  // 7. CATCH-ALL for separate reasoning events (Claude/Cursor/Copilot/Qwen)
  if ((type === "agent_reasoning" || type === "assistant_thinking" || type === "reasoning" || payload?.type === "reasoning") && mode !== "dialogue") {
    const rawReasoning = payload?.text ?? payload?.content ?? payload?.thinking ?? payload?.summary ?? payload?.value ?? payload?.message ?? event.thoughts ?? (typeof payload === 'string' ? payload : payload);
    let text = "";
    if (typeof rawReasoning === 'string') text = rawReasoning;
    else if (Array.isArray(rawReasoning)) text = rawReasoning.map((p: any) => (typeof p === 'string' ? p : (p?.text ?? p?.thinking ?? p?.content ?? p?.value ?? ""))).filter(Boolean).join("\n\n");
    else if (rawReasoning && typeof rawReasoning === 'object') text = rawReasoning.text ?? rawReasoning.thinking ?? rawReasoning.content ?? rawReasoning.value ?? JSON.stringify(rawReasoning, null, 2);
    if (text) {
      const isCopilot = agent === "copilot" || type === "assistant_thinking";
      const accent = isCopilot ? "border-l-indigo-500/50" : "border-l-amber-500/50";
      const textColor = isCopilot ? "text-[var(--tt-violet-fg)]" : "text-[var(--tt-warn-fg)]";
      const bg = isCopilot ? "bg-indigo-500/5" : "bg-amber-500/5";
      const border = isCopilot ? "border-indigo-500/20" : "border-amber-500/20";

      parts.push(
        <div className={`${bg} border ${border} rounded-[var(--tt-radius)] p-6 ml-4 border-l-4 ${accent} group`}>
          <div className="flex justify-between items-start mb-3">
            <div className={`flex items-center gap-2 ${textColor} font-bold text-xs uppercase tracking-widest`}>
              <Brain size={16} /> Reasoning
            </div>
            {renderTimestamp()}
          </div>
          <div className="text-[var(--tt-fg-muted)] whitespace-pre-wrap italic text-[11px] leading-relaxed font-mono opacity-80">{text}</div>
        </div>
      );
    }
  }

  // 8. CLAUDE / CURSOR (Multi-part support: thinkingArr + text + tool_result)
  if ((type === "user" || role === "user") && message?.role === "user") {
    const toolResults = Array.isArray(message.content) ? message.content.filter((c: any) => c.type === "tool_result") : [];
    if (toolResults.length > 0 && mode !== "dialogue") {
      parts.push(
        <div className="bg-[var(--tt-panel)] border border-[var(--tt-border)] rounded-[var(--tt-radius)] p-5 ml-8 group hover:border-emerald-500/30 transition-all">
          <div className="flex justify-between items-start mb-4">
            <div className="flex items-center gap-2 text-[var(--tt-fg-dim)] font-bold text-xs uppercase tracking-widest group-hover:text-[var(--tt-success-fg)]">
              <Terminal size={16} /> Tool Output
            </div>
            {renderTimestamp()}
          </div>
          {toolResults.map((c: any, i: number) => (
            <div key={i} className="space-y-3 mb-6 last:mb-0">
               <div className="text-[9px] font-mono text-[var(--tt-fg-faint)] bg-[var(--tt-sunken)] px-2 py-0.5 rounded border border-[var(--tt-border)] w-fit">ID: {c.tool_use_id}</div>
              <pre className="bg-[var(--tt-sunken)] text-[var(--tt-success-fg)] p-5 rounded-xl text-[11px] overflow-x-auto font-mono border border-[var(--tt-border)]">
                {typeof c.content === 'string' ? c.content : JSON.stringify(c.content, null, 2)}
              </pre>
            </div>
          ))}
        </div>
      );
    }
    const textContent = Array.isArray(message.content) ? extractText(message.content) : (typeof message.content === 'string' ? message.content : "");
    if (textContent && mode !== "brain") {
      parts.push(
        <div className="bg-[var(--tt-panel)] border border-[var(--tt-border)] rounded-[var(--tt-radius-lg)] p-6 relative overflow-hidden group hover:border-[var(--tt-border-strong)] transition-all text-left">
          <div className="absolute top-0 left-0 w-1 h-full bg-blue-600"></div>
          <div className="flex justify-between items-start mb-4">
            <div className="flex items-center gap-2 text-[var(--tt-brand)] font-black text-[10px] uppercase tracking-[0.2em]">
                <User size={16} strokeWidth={3} /> User Prompt
            </div>
            {renderTimestamp()}
          </div>
          <div className="text-[var(--tt-fg)] whitespace-pre-wrap text-sm leading-relaxed font-medium">{textContent}</div>
        </div>
      );
    }
  }

  if ((type === "assistant" || role === "assistant") && (message?.role === "assistant" || role === "assistant")) {
    const contentArr = Array.isArray(message?.content) ? message.content : [];
    const toolCallsArr = contentArr.filter((c: any) => c.type === "tool_use");
    const thinkingArr = contentArr.filter((c: any) => c.type === "thinking");
    const text = extractText(contentArr);

    if (thinkingArr.length > 0 && mode !== "dialogue") {
       thinkingArr.forEach((t: any, i: number) => {
         const body = t.thinking || t.text || t.content || "";
         const isEncrypted = !body && (t.signature || t.type === "redacted_thinking");
         parts.push(
            <div key={`think-${i}`} className="bg-amber-500/5 border border-amber-500/20 rounded-[var(--tt-radius)] p-6 ml-4 border-l-4 border-l-amber-500/50 group">
              <div className="flex justify-between items-start mb-3">
                <div className="flex items-center gap-2 text-[var(--tt-warn-fg)] font-bold text-xs uppercase tracking-widest">
                  <Brain size={16} /> Reasoning {isEncrypted && <span className="text-[9px] font-mono normal-case tracking-normal text-[var(--tt-warn-fg)]/70 bg-amber-500/10 px-1.5 py-0.5 rounded border border-amber-500/30">encrypted</span>}
                </div>
                {renderTimestamp()}
              </div>
              {isEncrypted ? (
                <div className="text-[var(--tt-fg-dim)] italic text-[11px] leading-relaxed">
                  Extended thinking is sealed by the API — the local log stores only the cryptographic signature, not the reasoning text.
                  <div className="mt-2 text-[9px] font-mono text-[var(--tt-fg-faint)] break-all opacity-60">sig: {String(t.signature || "").slice(0, 64)}…</div>
                </div>
              ) : (
                <div className="text-[var(--tt-fg-muted)] whitespace-pre-wrap italic text-[11px] leading-relaxed font-mono opacity-80">{body || JSON.stringify(t)}</div>
              )}
            </div>
         );
       });
    }

    if (text && mode !== "brain") {
      parts.push(
        <div className="bg-[var(--tt-panel)] border border-[var(--tt-border)] rounded-[var(--tt-radius-lg)] p-6 relative overflow-hidden group hover:border-[var(--tt-border-strong)] transition-all text-left">
          <div className="absolute top-0 left-0 w-1 h-full bg-emerald-500"></div>
          <div className="flex justify-between items-start mb-4">
            <div className="flex items-center gap-2 text-[var(--tt-success-fg)] font-black text-[10px] uppercase tracking-[0.2em]">
                <MessageSquare size={16} strokeWidth={3} /> Response
            </div>
            {renderTimestamp()}
          </div>
          <ResponseBody text={text} />
        </div>
      );
    }

    if (toolCallsArr.length > 0 && mode !== "dialogue") {
      toolCallsArr.forEach((toolUse: any, i: number) => {
        parts.push(
          <div key={`tool-${i}`} className="bg-blue-500/5 border border-blue-500/20 rounded-[var(--tt-radius)] p-6 ml-4 border-l-4 border-l-blue-500/50 group">
            <div className="flex justify-between items-start mb-4">
              <div className="flex items-center gap-2 text-[var(--tt-brand)] font-bold text-xs uppercase tracking-widest">
                <Code size={16} /> Tool Call: {toolUse.name}
              </div>
              {renderTimestamp()}
            </div>
            <pre className="bg-[var(--tt-sunken)] text-[var(--tt-brand)] p-5 rounded-xl text-[11px] overflow-x-auto font-mono border border-[var(--tt-border)]">
              {JSON.stringify(toolUse.input || toolUse.args || toolUse.payload, null, 2)}
            </pre>
          </div>
        );
      });
    }
  }

  // 9. CODEX (request_item / response_item)
  if (type === "response_item" || type === "request_item") {
    const role = payload?.role || (type === "request_item" ? "user" : "assistant");
    const itemType = payload?.type;
    
    if (itemType === "reasoning" && mode !== "dialogue") {
       parts.push(
          <div className="bg-purple-500/5 border border-purple-500/20 rounded-[var(--tt-radius)] p-6 ml-4 border-l-4 border-l-purple-500/50 group">
            <div className="flex justify-between items-start mb-3">
              <div className="flex items-center gap-2 text-[var(--tt-violet-fg)] font-bold mb-3 text-xs uppercase tracking-widest">
                <Brain size={16} /> Reasoning
              </div>
              {renderTimestamp()}
            </div>
            <div className="text-[var(--tt-fg-muted)] whitespace-pre-wrap italic text-xs leading-relaxed font-mono opacity-80">{
              Array.isArray(payload.content)
                ? payload.content.map((c: any) => c?.text ?? c?.summary ?? c?.content ?? (typeof c === 'string' ? c : "")).filter(Boolean).join("\n\n")
                : (typeof payload.content === 'string' ? payload.content : (payload.summary ?? payload.text ?? ""))
            }</div>
          </div>
       );
    }

    if ((itemType === "function_call" || itemType === "tool_use") && mode !== "dialogue") {
       parts.push(
          <div className="bg-blue-500/5 border border-blue-500/20 rounded-[var(--tt-radius)] p-6 ml-4 border-l-4 border-l-blue-500/50 group">
            <div className="flex justify-between items-start mb-4">
              <div className="flex items-center gap-2 text-[var(--tt-brand)] font-bold mb-4 text-xs uppercase tracking-widest">
                <Code size={16} /> Tool Call: {payload.name}
              </div>
              {renderTimestamp()}
            </div>
            <pre className="bg-[var(--tt-sunken)] text-[var(--tt-brand)] p-5 rounded-xl text-[11px] overflow-x-auto font-mono border border-[var(--tt-border)]">
              {(() => {
                const raw = payload.arguments || payload.input || payload.parameters;
                if (typeof raw === "string") { try { return JSON.stringify(JSON.parse(raw), null, 2); } catch { return raw; } }
                return JSON.stringify(raw, null, 2);
              })()}
            </pre>
          </div>
       );
    }

    if (itemType === "message") {
       const content = payload.content;
       let text = "";
       if (Array.isArray(content)) {
          text = content.map((c: any) => c.text || c.input_text).filter(Boolean).join("\n");
       } else if (typeof content === 'string') {
          text = content;
       }

       if (text) {
         const isAssistant = role === "assistant";
         if (mode !== "brain") {
           parts.push(
              <div className="bg-[var(--tt-panel)] border border-[var(--tt-border)] rounded-[var(--tt-radius-lg)] p-6 relative overflow-hidden group hover:border-[var(--tt-border-strong)] transition-all text-left">
                <div className={`absolute top-0 left-0 w-1 h-full ${isAssistant ? 'bg-emerald-600' : 'bg-blue-600'}`}></div>
                <div className="flex justify-between items-start mb-4">
                  <div className={`flex items-center gap-2 ${isAssistant ? 'text-[var(--tt-success-fg)]' : 'text-[var(--tt-brand)]'} font-black text-[10px] uppercase tracking-[0.2em]`}>
                      {isAssistant ? <MessageSquare size={16} strokeWidth={3} /> : <User size={16} strokeWidth={3} />}
                      {isAssistant ? 'Response' : 'User Prompt'}
                  </div>
                  {renderTimestamp()}
                </div>
                {isAssistant
                  ? <ResponseBody text={text} />
                  : <div className="text-[var(--tt-fg)] whitespace-pre-wrap text-sm leading-relaxed font-medium">{text}</div>}
              </div>
           );
         }
       }
    }
  }

  // 10. CODEX event_msg sub-types (user_message, agent_message, agent_reasoning, function_call_output)
  if (type === "event_msg") {
    const msgType = payload?.type;

    if (msgType === "user_message" && payload?.message && mode !== "brain") {
      parts.push(
        <div className="bg-[var(--tt-panel)] border border-[var(--tt-border)] rounded-[var(--tt-radius-lg)] p-6 relative overflow-hidden group hover:border-[var(--tt-border-strong)] transition-all text-left">
          <div className="absolute top-0 left-0 w-1 h-full bg-blue-600"></div>
          <div className="flex justify-between items-start mb-4">
            <div className="flex items-center gap-2 text-[var(--tt-brand)] font-black text-[10px] uppercase tracking-[0.2em]">
              <User size={16} strokeWidth={3} /> User Prompt
            </div>
            {renderTimestamp()}
          </div>
          <div className="text-[var(--tt-fg)] whitespace-pre-wrap text-sm leading-relaxed font-medium">{payload.message}</div>
        </div>
      );
    } else if (msgType === "agent_message" && payload?.message && mode !== "brain") {
      parts.push(
        <div className="bg-[var(--tt-panel)] border border-[var(--tt-border)] rounded-[var(--tt-radius-lg)] p-6 relative overflow-hidden group hover:border-[var(--tt-border-strong)] transition-all text-left">
          <div className="absolute top-0 left-0 w-1 h-full bg-emerald-500"></div>
          <div className="flex justify-between items-start mb-4">
            <div className="flex items-center gap-2 text-[var(--tt-success-fg)] font-black text-[10px] uppercase tracking-[0.2em]">
              <MessageSquare size={16} strokeWidth={3} /> Agent Response
            </div>
            {renderTimestamp()}
          </div>
          <ResponseBody text={payload.message} />
        </div>
      );
    } else if (msgType === "agent_reasoning" && payload?.text && mode !== "dialogue") {
      parts.push(
        <div className="bg-purple-500/5 border border-purple-500/20 rounded-[var(--tt-radius)] p-6 ml-4 border-l-4 border-l-purple-500/50 group">
          <div className="flex justify-between items-start mb-3">
            <div className="flex items-center gap-2 text-[var(--tt-violet-fg)] font-bold text-xs uppercase tracking-widest">
              <Brain size={16} /> Reasoning
            </div>
            {renderTimestamp()}
          </div>
          <div className="text-[var(--tt-fg-muted)] whitespace-pre-wrap italic text-[11px] leading-relaxed font-mono opacity-80">{payload.text}</div>
        </div>
      );
    } else if (msgType !== "user_message" && msgType !== "agent_message" && msgType !== "agent_reasoning" && msgType !== "token_count") {
      // Generic event_msg badge (skip token_count noise)
      parts.push(
        <div className="bg-[var(--tt-panel)]/40 border border-[var(--tt-border)] rounded-xl p-4 text-[10px] text-[var(--tt-fg-dim)] flex items-center gap-4 group hover:tt-tint-2/20 transition-all">
          <Zap size={14} className="text-[var(--tt-violet-fg)]/50 group-hover:text-[var(--tt-violet-fg)]" />
          <span className="font-bold text-[var(--tt-fg-muted)] uppercase tracking-[0.2em]">{msgType}</span>
        </div>
      );
    }
  }

  // 10b. Codex function_call_output (tool result)
  if (type === "response_item" && payload?.type === "function_call_output" && mode !== "dialogue") {
    const output = payload.output;
    if (output !== undefined && output !== null) {
      parts.push(
        <div className="bg-[var(--tt-panel)] border border-[var(--tt-border)] rounded-[var(--tt-radius)] p-5 ml-8 group hover:border-emerald-500/30 transition-all">
          <div className="flex justify-between items-start mb-4">
            <div className="flex items-center gap-2 text-[var(--tt-fg-dim)] font-bold text-xs uppercase tracking-widest group-hover:text-[var(--tt-success-fg)]">
              <Terminal size={16} /> Tool Output
            </div>
            {renderTimestamp()}
          </div>
          <pre className="bg-[var(--tt-sunken)] text-[var(--tt-success-fg)] p-5 rounded-xl text-[11px] overflow-x-auto font-mono border border-[var(--tt-border)] max-h-48 overflow-y-auto">
            {typeof output === "string" ? output.slice(0, 2000) : JSON.stringify(output, null, 2).slice(0, 2000)}
          </pre>
        </div>
      );
    }
  }

  // 11. SYSTEM METADATA
  if (type === "session_meta") {
    parts.push(
      <div className="bg-[var(--tt-panel)] border border-[var(--tt-border)] rounded-[var(--tt-radius)] p-5 opacity-90 border-dashed">
        <div className="flex items-center gap-2 text-[var(--tt-fg-muted)] font-bold mb-4 text-xs uppercase tracking-widest">
          <Info size={16} /> Session Metadata
        </div>
        <div className="grid grid-cols-2 gap-6 text-[11px] font-mono text-[var(--tt-fg-dim)]">
           <div className="flex flex-col gap-1">
              <span className="text-[8px] uppercase tracking-widest opacity-50">CWD</span>
              <span className="text-[var(--tt-fg)] truncate">{payload.cwd}</span>
           </div>
           <div className="flex flex-col gap-1">
              <span className="text-[8px] uppercase tracking-widest opacity-50">Model</span>
              <span className="text-[var(--tt-fg)]">{payload.model_provider}</span>
           </div>
        </div>
      </div>
    );
  }

  if (parts.length === 0 && mode === "all") {
    parts.push(
      <div className="bg-[var(--tt-panel)]/30 border border-[var(--tt-border)] rounded-xl p-3 text-[10px] text-[var(--tt-fg-faint)] flex justify-between items-center opacity-40 hover:opacity-100 transition-opacity">
        <span className="font-mono">System Event: {type}</span>
      </div>
    );
  }

  return <div className="space-y-6 w-full">{parts.map((p, i) => <React.Fragment key={i}>{p}</React.Fragment>)}</div>;
}
function ResponseBody({ text, tone = "default" }: { text: string; tone?: "default" | "muted" }) {
  const [mode, setMode] = useState<"md" | "raw">("md");
  if (!text) return null;
  const base = tone === "muted"
    ? "text-[var(--tt-fg-muted)] whitespace-pre-wrap italic text-xs leading-relaxed font-mono opacity-80"
    : "text-[var(--tt-fg)] whitespace-pre-wrap text-sm leading-relaxed font-medium";
  return (
    <div className="relative group/body">
      {mode === "md" ? (
        <div className="prose prose-sm max-w-none text-[var(--tt-fg)] text-sm leading-relaxed">
          <ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown>
        </div>
      ) : (
        <div className={base}>{text}</div>
      )}
      <button
        onClick={(e) => { e.stopPropagation(); setMode(mode === "md" ? "raw" : "md"); }}
        className="absolute -bottom-2 -right-2 text-[8px] font-semibold uppercase tracking-[0.16em] px-2 py-1 rounded-lg bg-[var(--tt-panel)]/80 backdrop-blur-md border border-[var(--tt-border)] text-[var(--tt-fg-dim)] hover:text-[var(--tt-brand)] hover:border-blue-500/50 transition-all opacity-0 group-hover/body:opacity-100 z-10"
        title={mode === "md" ? "Show raw text" : "Render markdown"}
      >
        {mode === "md" ? "View Raw" : "View MD"}
      </button>
    </div>
  );
}

function DelegationCard({ delegation, agent, sessionId, onOpenSubagent }: { delegation: any; agent: string; sessionId: string; onOpenSubagent?: (entry: any) => void }) {
  const subagents: any[] = delegation?.subagents || [];
  const spawnCount: number = delegation?.spawn_count ?? 0;
  const children: string[] = delegation?.child_session_ids || [];
  const parentId: string | null = delegation?.parent_session_id || null;
  // Nothing delegated and not itself a child → no card, no fake zeros.
  if (spawnCount === 0 && children.length === 0 && !parentId) return null;
  const totals = delegation?.totals;
  // Children listed in subagent entries don't need a duplicate "Child session" row.
  const inlineChildIds = new Set(subagents.map((s: any) => s.child_session_id).filter(Boolean));
  const backTo = encodeURIComponent(`/sessions/${sessionId}?agent=${agent}`);
  return (
    <div className="mb-8 bg-[var(--tt-panel)]/60 border border-[var(--tt-brand)]/30 rounded-[var(--tt-radius-lg)] p-5">
      <div className="flex items-center justify-between mb-3">
        <div className="text-[10px] font-black uppercase tracking-[0.2em] text-[var(--tt-brand)] flex items-center gap-2">
          <GitBranch size={12} strokeWidth={3} /> Delegated work
        </div>
        {!delegation.tokens_recorded && spawnCount > 0 && (
          <span className="text-[10px] font-mono text-[var(--tt-fg-dim)]">tokens not recorded by {agent}</span>
        )}
      </div>

      {/* Claude: full per-subagent attribution */}
      {totals && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-3">
          <Stat label="Subagents" value={String(spawnCount)} />
          <Stat label="Delegated tokens" value={formatTokens(totals.total)} />
          <Stat label="Cache writes" value={formatTokens(totals.cache_creation)} />
          <Stat label="Delegated cost" value={formatCost(delegation.cost)} />
        </div>
      )}
      {subagents.length > 0 && (
        <div className="space-y-1">
          {subagents.map((s: any, i: number) => (
            <div
              key={s.agent_id ?? s.child_session_id ?? i}
              onClick={() => onOpenSubagent?.(s)}
              role={onOpenSubagent ? "button" : undefined}
              title={onOpenSubagent ? "View this subagent's trace" : undefined}
              className={`flex items-center justify-between gap-3 text-[11px] font-mono text-[var(--tt-fg-muted)] py-1.5 px-2 rounded ${onOpenSubagent ? "cursor-pointer hover:bg-[var(--tt-sunken)] hover:text-[var(--tt-fg)]" : "hover:bg-[var(--tt-sunken)]"}`}
            >
              <span className="flex items-center gap-2 min-w-0">
                <Badge>{s.agent_type || s.agent_role || "subagent"}</Badge>
                <span className="truncate text-[var(--tt-fg)]">{s.description || s.nickname || s.agent_id}</span>
              </span>
              <span className="flex items-center gap-3 shrink-0">
                {s.model && <span className="text-[var(--tt-fg-dim)]">{s.model.replace(/-\d{8}$/, "")}</span>}
                {typeof s.duration_ms === "number" && <span className="text-[var(--tt-fg-dim)]">{(s.duration_ms / 1000).toFixed(1)}s</span>}
                {s.tokens != null && (
                  <>
                    <span>in/out {formatTokens(s.tokens?.input)}/{formatTokens(s.tokens?.output)}</span>
                    <span className="text-[var(--tt-cyan-fg)]">{formatTokens(s.tokens?.cached)} cached</span>
                  </>
                )}
                {s.cost != null && <span className="text-[var(--tt-fg)]">{formatCost(s.cost)}</span>}
                {onOpenSubagent && <span className="text-[var(--tt-brand)]">view ▸</span>}
                {s.child_session_id && (
                  <Link
                    href={`/sessions/${s.child_session_id}?agent=${agent}&from=${backTo}`}
                    onClick={(e) => e.stopPropagation()}
                    className="text-[var(--tt-brand)] hover:underline"
                  >open</Link>
                )}
              </span>
            </div>
          ))}
        </div>
      )}

      {/* Cursor: spawn count only — its transcripts carry no usage data and no descriptions */}
      {spawnCount > 0 && agent === "cursor" && (
        <div className="mt-2 text-[11px] text-[var(--tt-fg-muted)]">
          Cursor's subagent transcripts contain no token usage, so their cost can't be attributed.
        </div>
      )}

      {/* OpenCode / Hermes: linked child sessions (already counted as sessions) */}
      {(children.some((cid) => !inlineChildIds.has(cid)) || parentId) && (
        <div className="space-y-1 text-[11px] font-mono">
          {parentId && (
            <div className="text-[var(--tt-fg-muted)]">
              Spawned by{" "}
              <Link href={`/sessions/${parentId}?agent=${agent}&from=${backTo}`} className="text-[var(--tt-brand)] hover:underline">{parentId}</Link>
            </div>
          )}
          {children.filter((cid) => !inlineChildIds.has(cid)).map((cid) => (
            <div key={cid} className="text-[var(--tt-fg-muted)]">
              Child session{" "}
              {onOpenSubagent ? (
                <button onClick={() => onOpenSubagent({ child_session_id: cid })} className="text-[var(--tt-brand)] hover:underline font-mono">{cid}</button>
              ) : (
                <Link href={`/sessions/${cid}?agent=${agent}&from=${backTo}`} className="text-[var(--tt-brand)] hover:underline">{cid}</Link>
              )}
              <span className="text-[var(--tt-fg-dim)]"> · tokens counted in its own session</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function HermesOverlayCard({ overlay }: { overlay: any }) {
  const perf = overlay?.performance;
  const journey: string[] = overlay?.model_journey || [];
  const mem = overlay?.memory_io;
  const apiCalls = overlay?.api_calls || [];
  if (!perf && journey.length === 0 && (!mem || mem.total === 0)) return null;
  return (
    <div className="mb-8 bg-[var(--tt-panel)]/60 border border-[#eab308]/30 rounded-[var(--tt-radius-lg)] p-5 group">
      <div className="flex items-center justify-between mb-3">
        <div className="text-[10px] font-black uppercase tracking-[0.2em] text-[#eab308] flex items-center gap-2">
          <Activity size={12} strokeWidth={3} /> Hermes performance
        </div>
        {journey.length > 1 && (
          <div className="text-[10px] font-mono text-[var(--tt-fg-muted)] flex items-center gap-1.5">
            {journey.map((m, i) => (
              <span key={i} className="flex items-center gap-1.5">
                {i > 0 && <span className="text-[var(--tt-fg-dim)]">→</span>}
                <span>{m}</span>
              </span>
            ))}
          </div>
        )}
      </div>
      {perf && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-3">
          <Stat label="API calls" value={String(perf.api_call_count)} />
          <Stat label="Total latency" value={`${perf.total_latency_s}s`} />
          <Stat label="Avg latency" value={`${perf.avg_latency_s}s`} />
          <Stat label="Cache hit" value={perf.cache_hit_pct != null ? `${perf.cache_hit_pct}%` : "—"} />
        </div>
      )}
      {mem && mem.total > 0 && (
        <div className="text-[11px] text-[var(--tt-fg-muted)] mb-3">
          <span className="text-[var(--tt-cyan-fg)] font-semibold">Memory I/O:</span>{" "}
          {mem.add_memory > 0 && <span>+{mem.add_memory} memory </span>}
          {mem.add_user > 0 && <span>+{mem.add_user} user </span>}
          {mem.replace_memory > 0 && <span>~{mem.replace_memory} memory </span>}
          {mem.replace_user > 0 && <span>~{mem.replace_user} user </span>}
          {mem.remove_memory > 0 && <span>-{mem.remove_memory} memory </span>}
          {mem.remove_user > 0 && <span>-{mem.remove_user} user </span>}
        </div>
      )}
      {apiCalls.length > 0 && (
        <details>
          <summary className="text-[10px] font-mono text-[var(--tt-fg-dim)] cursor-pointer hover:text-[var(--tt-fg)]">per-call breakdown · {apiCalls.length} call{apiCalls.length === 1 ? "" : "s"} ▸</summary>
          <div className="mt-2 space-y-1 max-h-64 overflow-y-auto">
            {apiCalls.map((c: any, i: number) => (
              <div key={`${c.n ?? "x"}-${i}`} className="flex items-center justify-between text-[10px] font-mono text-[var(--tt-fg-muted)] py-1 px-2 hover:bg-[var(--tt-sunken)] rounded">
                <span>#{c.n} · {c.model}</span>
                <span className="flex items-center gap-3">
                  <span>in/out {c.input.toLocaleString()}/{c.output.toLocaleString()}</span>
                  <span className="text-[var(--tt-fg)]">{c.latency_s}s</span>
                  {c.cache_hit_pct != null && (
                    <span className={c.cache_hit_pct >= 80 ? "text-emerald-400" : c.cache_hit_pct >= 40 ? "text-amber-400" : "text-[var(--tt-fg-dim)]"}>
                      {c.cache_hit_pct}% cache
                    </span>
                  )}
                </span>
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}

function GrokForensicsCard({ forensics, cost }: { forensics: any; cost?: number }) {
  if (!forensics || forensics.error) return null;

  const summary = forensics.summary || {};
  const plan = forensics.plan_mode || {};
  const tokenProg = forensics.token_progression || [];
  const permEvents = forensics.permission_events || [];
  const counts = forensics.counts || {};
  const signals = forensics.signals || {};

  const latestTokens = tokenProg.length > 0 ? Number(tokenProg[tokenProg.length - 1].totalTokens || 0) : null;

  // Context usage
  const ctxUsed = Number(signals.context_tokens_used ?? 0);
  const ctxWindow = Number(signals.context_window_tokens ?? 0);
  const ctxPctRaw = Number(
    signals.context_window_usage_pct ??
      (ctxWindow > 0 ? (ctxUsed / ctxWindow) * 100 : 0)
  );
  const ctxPct = Math.max(0, Math.min(100, ctxPctRaw));

  // Duration formatting (e.g. "1m 49s")
  const fmtDuration = (secs: number) => {
    const s = Math.max(0, Math.round(secs));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${m}m ${rem}s`;
  };
  // TTFT: ms or s
  const fmtMs = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`);

  const toolsUsed: string[] = Array.isArray(signals.tools_used) ? signals.tools_used : [];

  // Metric tiles — only render those with a meaningful source value.
  const has = (k: string) => signals[k] != null && Number(signals[k]) > 0;
  type Tile = { label: string; value: string; show: boolean };
  const tiles: Tile[] = [
    { label: "Tools", value: Number(signals.tool_call_count ?? 0).toLocaleString(), show: has("tool_call_count") },
    { label: "Turns", value: Number(signals.turn_count ?? 0).toLocaleString(), show: has("turn_count") },
    { label: "Duration", value: fmtDuration(Number(signals.session_duration_seconds ?? 0)), show: has("session_duration_seconds") },
    { label: "Errors", value: Number(signals.error_count ?? 0).toLocaleString(), show: has("error_count") },
    { label: "Tool failures", value: Number(signals.tool_failure_count ?? 0).toLocaleString(), show: has("tool_failure_count") },
    { label: "Cancellations", value: Number(signals.cancellation_count ?? 0).toLocaleString(), show: has("cancellation_count") },
    { label: "Compactions", value: Number(signals.compaction_count ?? 0).toLocaleString(), show: has("compaction_count") },
    { label: "Doom-loops", value: Number(signals.doom_loop_detections ?? 0).toLocaleString(), show: has("doom_loop_detections") },
    {
      label: "Lines",
      value: `+${Number(signals.agent_lines_added ?? 0).toLocaleString()} / −${Number(signals.agent_lines_removed ?? 0).toLocaleString()}`,
      show: has("agent_lines_added") || has("agent_lines_removed"),
    },
    { label: "Files touched", value: Number(signals.agent_files_touched ?? 0).toLocaleString(), show: has("agent_files_touched") },
    { label: "Avg TTFT", value: fmtMs(Number(signals.avg_time_to_first_token_ms ?? 0)), show: has("avg_time_to_first_token_ms") },
  ];
  const visibleTiles = tiles.filter((t) => t.show);

  return (
    <div className="mb-8 bg-[var(--tt-panel)]/60 border border-zinc-600/40 rounded-[var(--tt-radius-lg)] p-5">
      <div className="flex items-center justify-between mb-3">
        <div className="text-[10px] font-black uppercase tracking-[0.2em] text-zinc-300 flex items-center gap-2">
          <Cpu size={12} strokeWidth={3} className="text-zinc-400" /> Grok Build Forensics
        </div>
        <div className="text-[10px] font-mono text-[var(--tt-fg-muted)]">
          {summary.num_messages || 0} msgs · {counts.tools || 0} tool events
        </div>
      </div>

      {/* Summary + Git context */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mb-4 text-[11px]">
        <div className="bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded p-3">
          <div className="text-[var(--tt-fg-dim)] mb-1">Session</div>
          <div className="font-medium text-[var(--tt-fg)]">{summary.generated_title || summary.session_summary || "—"}</div>
          <div className="text-[var(--tt-fg-muted)] mt-1">
            Model: <span className="font-mono">{summary.current_model_id || "grok-build"}</span>
          </div>
          {typeof cost === "number" && cost > 0 && (
            <div className="text-[var(--tt-fg-muted)] mt-0.5">
              API equiv.: <span className="font-mono text-[var(--tt-fg)]">${cost.toFixed(4)}</span>
              <span className="text-[var(--tt-fg-faint)] ml-1">· API list-price estimate</span>
            </div>
          )}
        </div>
        <div className="bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded p-3">
          <div className="text-[var(--tt-fg-dim)] mb-1">Git Context</div>
          <div className="font-mono text-[var(--tt-fg)] truncate">{summary.git_root_dir || "—"}</div>
          <div className="text-[var(--tt-fg-muted)] mt-0.5">
            {summary.head_branch ? <span className="text-emerald-400">{summary.head_branch}</span> : null}
            {summary.head_commit ? <span className="ml-2 text-[var(--tt-fg-faint)]">{String(summary.head_commit).slice(0, 8)}</span> : null}
          </div>
        </div>
      </div>

      {/* Context Usage — authoritative context-window pressure */}
      {ctxWindow > 0 && (
        <div className="mb-4 bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded p-3">
          <div className="flex items-center justify-between text-[11px] mb-1.5">
            <span className="text-[10px] uppercase tracking-wider text-[var(--tt-fg-dim)]">Context Usage</span>
            <span className="font-mono text-[var(--tt-fg)]">
              {ctxUsed.toLocaleString()} / {ctxWindow.toLocaleString()}
              <span className="text-zinc-400 ml-2">{ctxPct.toFixed(1)}%</span>
            </span>
          </div>
          <div className="h-1.5 w-full bg-[var(--tt-border)] rounded-full overflow-hidden">
            <div className="h-full bg-zinc-300 rounded-full" style={{ width: `${ctxPct}%` }} />
          </div>
        </div>
      )}

      {/* Signals metrics grid */}
      {visibleTiles.length > 0 && (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-2 mb-4">
          {visibleTiles.map((t) => (
            <div key={t.label} className="bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded px-2.5 py-1.5">
              <div className="text-[9px] uppercase tracking-[0.16em] text-[var(--tt-fg-dim)]">{t.label}</div>
              <div className="text-[12px] font-mono tabular text-[var(--tt-fg)] mt-0.5">{t.value}</div>
            </div>
          ))}
        </div>
      )}

      {/* Tools used — canonical names from signals */}
      {toolsUsed.length > 0 && (
        <div className="mb-4">
          <div className="text-[10px] uppercase tracking-wider text-[var(--tt-fg-dim)] mb-1.5">Tools Used</div>
          <div className="flex flex-wrap gap-1.5">
            {toolsUsed.map((t, i) => (
              <span
                key={`${t}-${i}`}
                className="text-[10px] font-mono px-2 py-0.5 rounded border border-zinc-600/40 bg-zinc-700/20 text-zinc-300"
              >
                {t}
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Permission decisions — very useful forensics */}
      {permEvents.length > 0 && (
        <div className="mb-4">
          <div className="text-[10px] uppercase tracking-wider text-[var(--tt-fg-dim)] mb-1">Permission Decisions</div>
          <div className="space-y-1 text-[11px]">
            {permEvents.slice(-6).map((p: any, i: number) => (
              <div key={i} className="flex items-center gap-2 bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded px-2 py-1">
                <span className="font-mono text-[var(--tt-fg-muted)]">{p.tool_name}</span>
                {p.decision && (
                  <span className={p.decision === "allow" ? "text-emerald-400" : "text-amber-400"}>
                    {p.decision}
                  </span>
                )}
                {p.wait_ms != null && <span className="text-[var(--tt-fg-faint)] text-[10px]">({p.wait_ms}ms)</span>}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Context Growth (streaming samples) — NOT billed input/output */}
      {tokenProg.length > 0 && (
        <div className="mb-4">
          <div className="text-[10px] uppercase tracking-wider text-[var(--tt-fg-dim)] mb-1 flex items-center gap-2">
            Context Growth (streaming samples) <span className="text-zinc-400">({tokenProg.length})</span>
            {latestTokens != null && <span className="font-mono text-[var(--tt-fg)]">→ {latestTokens.toLocaleString()} total</span>}
          </div>
          <div className="text-[9px] text-[var(--tt-fg-faint)] mb-1.5">
            Cumulative context observed during streaming — not billed input/output tokens.
          </div>
          <div className="bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded p-2 max-h-28 overflow-y-auto text-[10px] font-mono">
            {tokenProg.slice(-12).map((t: any, i: number) => (
              <div key={i} className="flex justify-between py-0.5">
                <span className="text-[var(--tt-fg-muted)]">{t.updateType || "update"}</span>
                <span className="text-[var(--tt-fg)]">{Number(t.totalTokens || 0).toLocaleString()}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Plan mode + high level counts */}
      <div className="flex flex-wrap gap-3 text-[11px]">
        <div className="px-3 py-1 rounded border border-[var(--tt-border)] bg-[var(--tt-sunken)]">
          Plan mode: <span className={plan?.state === "Active" ? "text-zinc-200 font-medium" : "text-[var(--tt-fg-muted)]"}>{plan?.state || "Inactive"}</span>
        </div>
        <div className="px-3 py-1 rounded border border-[var(--tt-border)] bg-[var(--tt-sunken)] text-[var(--tt-fg-muted)]">
          {counts.tools || 0} tool events · {counts.permissions || 0} permission prompts
        </div>
      </div>
    </div>
  );
}

function HermesChainBanner({ current, all, from }: { current: Session; all: Session[]; from?: string | null }) {
  const fromSuffix = from ? `&from=${encodeURIComponent(from)}` : "";
  // Compression-style continuation chain via parent_session_id.
  // delegate_task subagents are NOT in state.db (verified — see HERMES_INTERNALS.md §1.6).
  const parent = current.parent_session_id
    ? all.find((s) => s.id === current.parent_session_id)
    : null;
  const children = all.filter((s) => s.parent_session_id === current.id);
  if (!parent && children.length === 0) return null;
  const reasonLabel = (r?: string | null) =>
    r === "compression" ? "compression continuation" :
    r === "orphaned_compression" ? "orphaned compression" :
    r === "branched" ? "branched" : null;
  const cur = reasonLabel(current.end_reason);
  return (
    <div className="mb-6 bg-violet-500/5 border border-violet-500/20 rounded-[var(--tt-radius-lg)] p-3">
      <div className="text-[9px] font-black uppercase tracking-[0.2em] text-violet-300 mb-2 flex items-center gap-2">
        <GitBranch size={11} strokeWidth={3} /> Session chain
        {cur && <span className="text-[var(--tt-fg-muted)] font-normal normal-case">· {cur}</span>}
      </div>
      <div className="flex items-center gap-2 flex-wrap">
        {parent && (
          <Link
            href={`/sessions/${parent.id}?agent=hermes${fromSuffix}`}
            className="inline-flex items-center gap-1.5 text-[11px] font-mono bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded px-2 py-1 hover:border-violet-500/50 hover:bg-violet-500/5 text-[var(--tt-fg-muted)] hover:text-[var(--tt-fg)] transition-colors"
          >
            <ChevronLeft size={11} />
            <span className="truncate max-w-[200px]">{parent.display || parent.id}</span>
          </Link>
        )}
        <span className="text-[10px] tabular text-[var(--tt-fg-dim)] px-1">this</span>
        {children.map((c) => (
          <Link
            key={c.id}
            href={`/sessions/${c.id}?agent=hermes${fromSuffix}`}
            className="inline-flex items-center gap-1.5 text-[11px] font-mono bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded px-2 py-1 hover:border-violet-500/50 hover:bg-violet-500/5 text-[var(--tt-fg-muted)] hover:text-[var(--tt-fg)] transition-colors"
          >
            <span className="truncate max-w-[200px]">{c.display || c.id}</span>
            <ChevronRight size={11} />
            {reasonLabel(c.end_reason) === "branched" && (
              <span className="text-[9px] text-violet-300 ml-0.5">branched</span>
            )}
          </Link>
        ))}
      </div>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded-[var(--tt-radius)] px-3 py-2">
      <div className="text-[9px] uppercase tracking-[0.18em] text-[var(--tt-fg-dim)]">{label}</div>
      <div className="text-[14px] font-mono tabular text-[var(--tt-fg)]">{value}</div>
    </div>
  );
}
