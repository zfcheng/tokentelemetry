import test from "node:test";
import assert from "node:assert/strict";
import {
  buildHandoffPacket,
  buildHandoffTarget,
  detectHandoffSignals,
  handoffTargetOptions,
} from "./sessionHandoff.ts";

test("detects quota and limit signals as handoff reasons", () => {
  const signals = detectHandoffSignals([
    { type: "assistant", payload: { text: "Claude usage limit reached. Please try again later." } },
    { type: "event", payload: { message: "429 rate limit exceeded" } },
  ], []);

  assert.equal(signals[0].id, "quota-limit");
  assert.equal(signals[0].severity, "high");
  assert.match(signals[0].title, /限量|额度/);
});

test("builds a compact Chinese handoff packet with state, evidence, and next steps", () => {
  const packet = buildHandoffPacket({
    sessionId: "session-123",
    currentAgent: "claude",
    cwd: "/Users/zfcs/project",
    signals: [
      {
        id: "quota-limit",
        title: "额度/限量瓶颈",
        severity: "high",
        description: "检测到 rate limit。",
        recommendation: "交给另一个 agent 前先确认工作树状态。",
        evidence: [{ step: 3, snippet: "rate limit exceeded" }],
      },
    ],
    events: [
      { type: "user", message: { content: "实现异常洞察能力" } },
      { type: "assistant", message: { content: "已经增加质量分析卡片。" } },
      { type: "tool.call", payload: { name: "rg" } },
    ],
  });

  assert.match(packet, /# Agent 交接包/);
  assert.match(packet, /session-123/);
  assert.match(packet, /\/Users\/zfcs\/project/);
  assert.match(packet, /实现异常洞察能力/);
  assert.match(packet, /已经增加质量分析卡片/);
  assert.match(packet, /请先检查 git 状态/);
  assert.ok(packet.length < 3000);
});

test("creates target-specific copy instructions without pretending to auto-resume", () => {
  assert.ok(handoffTargetOptions.some((target) => target.id === "opencode"));

  const target = buildHandoffTarget("codex", "/Users/zfcs/project");
  assert.equal(target.id, "codex");
  assert.match(target.commandPreview, /codex/);
  assert.match(target.commandPreview, /\{handoff_file\}/);
  assert.match(target.description, /复制交接包/);

  const unknown = buildHandoffTarget("missing-agent", "/Users/zfcs/project");
  assert.equal(unknown.id, "custom");
  assert.match(unknown.commandPreview, /自定义命令/);
});
