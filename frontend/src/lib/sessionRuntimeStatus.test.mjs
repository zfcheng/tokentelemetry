import test from "node:test";
import assert from "node:assert/strict";
import { inferSessionRuntimeStatus, runtimeStatusLabel } from "./sessionRuntimeStatus.ts";

const NOW = new Date("2026-06-17T10:00:00.000Z").getTime();

test("marks a session completed when it has an explicit end marker", () => {
  const status = inferSessionRuntimeStatus({
    session: {
      id: "s1",
      timestamp: "2026-06-17T09:59:00.000Z",
      end_reason: "completed",
    },
    now: NOW,
  });

  assert.equal(status.status, "completed");
  assert.equal(status.confidence, "high");
  assert.match(status.reason, /结束/);
});

test("marks a fresh unfinished trace as running from recent operational events", () => {
  const status = inferSessionRuntimeStatus({
    events: [
      { type: "event_msg", timestamp: "2026-06-17T09:59:10.000Z", payload: { type: "task_started" } },
      { type: "event_msg", timestamp: "2026-06-17T09:59:30.000Z", payload: { type: "token_count" } },
    ],
    now: NOW,
  });

  assert.equal(status.status, "running");
  assert.equal(status.confidence, "medium");
  assert.equal(status.lastEventAt, "2026-06-17T09:59:30.000Z");
  assert.match(status.reason, /最近.*事件/);
});

test("marks an unfinished recent assistant response as waiting for user", () => {
  const status = inferSessionRuntimeStatus({
    events: [
      { type: "response_item", timestamp: "2026-06-17T09:45:00.000Z", payload: { type: "message", role: "assistant" } },
    ],
    now: NOW,
  });

  assert.equal(status.status, "waiting_user");
  assert.equal(status.confidence, "medium");
  assert.match(status.reason, /等待用户/);
});

test("marks an old unfinished session as stale unknown", () => {
  const status = inferSessionRuntimeStatus({
    events: [
      { type: "response_item", timestamp: "2026-06-17T08:00:00.000Z", payload: { type: "message", role: "assistant" } },
    ],
    now: NOW,
  });

  assert.equal(status.status, "stale_unknown");
  assert.equal(status.confidence, "low");
});

test("uses session summary timestamp with low confidence when raw events are unavailable", () => {
  const status = inferSessionRuntimeStatus({
    session: {
      id: "s2",
      timestamp: "2026-06-17T09:59:20.000Z",
    },
    now: NOW,
  });

  assert.equal(status.status, "running");
  assert.equal(status.confidence, "low");
  assert.match(status.reason, /摘要/);
});

test("returns Chinese labels for runtime states", () => {
  assert.equal(runtimeStatusLabel("running"), "运行中");
  assert.equal(runtimeStatusLabel("waiting_user"), "等待用户");
  assert.equal(runtimeStatusLabel("completed"), "已结束");
  assert.equal(runtimeStatusLabel("stale_unknown"), "状态未知");
});
