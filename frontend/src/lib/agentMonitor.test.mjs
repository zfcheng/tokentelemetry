import test from "node:test";
import assert from "node:assert/strict";
import {
  aggregateAgentHealth,
  buildAgentMonitorRows,
  summarizeAgentMonitor,
} from "./agentMonitor.ts";

const now = new Date("2026-06-19T14:00:00.000Z").getTime();

test("prioritizes active high-token and high-tool sessions", () => {
  const rows = buildAgentMonitorRows([
    {
      id: "hot",
      agent: "codex",
      project: "/repo/a",
      timestamp: "2026-06-19T13:50:00.000Z",
      text: "long task",
      tokens: { input: 1, output: 1, cached: 0, total: 12_000_000 },
      tool_counts: { exec_command: 120 },
      has_plan: true,
    },
    {
      id: "quiet",
      agent: "claude",
      project: "/repo/b",
      timestamp: "2026-06-10T00:00:00.000Z",
      text: "done",
      tokens: { input: 1, output: 1, cached: 0, total: 10_000 },
      tool_counts: { Read: 2 },
      ended_at: "2026-06-10T00:02:00.000Z",
      end_reason: "completed",
    },
  ], now);

  assert.equal(rows[0].session.id, "hot");
  assert.equal(rows[0].severity, "critical");
  assert.ok(rows[0].score >= 10);
  assert.ok(rows[0].reasons.some((reason) => reason.id === "token-critical"));
  assert.ok(rows[0].reasons.some((reason) => reason.id === "tool-high"));
  assert.ok(rows[0].reasons.some((reason) => reason.id === "active-unfinished"));

  assert.equal(rows[1].severity, "normal");
});

test("summarizes attention counts and human-action candidates", () => {
  const rows = buildAgentMonitorRows([
    {
      id: "auth",
      agent: "claude",
      project: "/repo/a",
      timestamp: "2026-06-19T13:58:00.000Z",
      text: "401 auth failed, 等待授权",
      tokens: { input: 0, output: 0, cached: 0, total: 2000 },
      tool_counts: { Bash: 2 },
    },
    {
      id: "normal",
      agent: "opencode",
      project: "/repo/b",
      timestamp: "2026-06-19T10:00:00.000Z",
      text: "small task",
      tokens: { input: 0, output: 0, cached: 0, total: 2000 },
      tool_counts: { read: 1 },
      ended_at: "2026-06-19T10:02:00.000Z",
    },
  ], now);
  const summary = summarizeAgentMonitor(rows);

  assert.equal(summary.totalSessions, 2);
  assert.equal(summary.attentionSessions, 1);
  assert.equal(summary.humanActionSessions, 1);
  assert.equal(summary.runningSessions, 1);
});

test("aggregates quality by agent", () => {
  const rows = buildAgentMonitorRows([
    {
      id: "codex-risk",
      agent: "codex",
      project: "/repo/a",
      timestamp: "2026-06-19T13:50:00.000Z",
      tokens: { input: 0, output: 0, cached: 0, total: 20_000_000 },
      tool_counts: { exec_command: 101 },
    },
    {
      id: "codex-ok",
      agent: "codex",
      project: "/repo/b",
      timestamp: "2026-06-19T13:00:00.000Z",
      tokens: { input: 0, output: 0, cached: 0, total: 1000 },
      tool_counts: {},
      ended_at: "2026-06-19T13:05:00.000Z",
    },
    {
      id: "grok-risk",
      agent: "grok",
      project: "/repo/c",
      timestamp: "2026-06-19T13:30:00.000Z",
      text: "timeout failed",
      tokens: { input: 0, output: 0, cached: 0, total: 1000 },
      tool_counts: {},
    },
  ], now);
  const byAgent = aggregateAgentHealth(rows);

  assert.equal(byAgent[0].agent, "codex");
  assert.equal(byAgent[0].sessions, 2);
  assert.equal(byAgent[0].attentionSessions, 1);
  assert.equal(byAgent[0].topReason, "Token 消耗严重");
  assert.equal(byAgent.find((row) => row.agent === "grok")?.attentionSessions, 1);
});
