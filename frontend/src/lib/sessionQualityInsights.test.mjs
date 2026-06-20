import test from "node:test";
import assert from "node:assert/strict";
import { analyzeSessionQuality } from "./sessionQualityInsights.ts";

test("flags high-risk error, auth, failure, and timeout signals", () => {
  const insights = analyzeSessionQuality([
    { type: "event", payload: { error_type: "RuntimeError" } },
    { type: "event", payload: { message: "SSO auth failed with 401" } },
    { type: "event", payload: { message: "登录失败，等待授权" } },
    { type: "event", payload: { output: "install failed with exit code 1" } },
    { type: "event", payload: { output: "failed again" } },
    { type: "event", payload: { output: "request timeout" } },
    { type: "event", payload: { output: "timed out while waiting" } },
  ]);

  assert.equal(insights.find((i) => i.id === "error-events")?.severity, "high");
  assert.equal(insights.find((i) => i.id === "auth-anomalies")?.severity, "high");
  assert.equal(insights.find((i) => i.id === "dense-failures")?.severity, "high");
  assert.equal(insights.find((i) => i.id === "timeouts")?.severity, "watch");

  const auth = insights.find((i) => i.id === "auth-anomalies");
  assert.equal(auth?.evidence.length, 2);
  assert.match(auth?.evidence[0].snippet || "", /SSO auth failed/i);
  assert.match(auth?.recommendation || "", /认证|授权/);
});

test("applies volume, tool-call, token, and duration thresholds", () => {
  const events = [
    { type: "session_meta", timestamp: "2026-06-17T00:00:00.000Z" },
    { type: "event", timestamp: "2026-06-17T02:30:00.000Z" },
  ];
  for (let i = 0; i < 598; i += 1) events.push({ type: "event" });
  for (let i = 0; i < 100; i += 1) events.push({ type: "tool.call" });
  events.push({
    type: "llm.response",
    payload: { usage: { total_tokens: 10_000_000 } },
  });

  const insights = analyzeSessionQuality(events);

  assert.equal(insights.find((i) => i.id === "event-volume")?.severity, "critical");
  assert.equal(insights.find((i) => i.id === "tool-density")?.severity, "high");
  assert.equal(insights.find((i) => i.id === "token-volume")?.severity, "critical");
  assert.equal(insights.find((i) => i.id === "long-running")?.severity, "watch");

  const tools = insights.find((i) => i.id === "tool-density");
  assert.equal(tools?.evidence.length, 5);
  assert.match(tools?.recommendation || "", /工具/);
});

test("returns no findings for a quiet short session", () => {
  const insights = analyzeSessionQuality([
    { type: "session_meta", timestamp: "2026-06-17T00:00:00.000Z" },
    { type: "response_item", timestamp: "2026-06-17T00:01:00.000Z" },
  ]);

  assert.deepEqual(insights, []);
});

test("ignores metadata and developer instruction text when matching operational signals", () => {
  const insights = analyzeSessionQuality([
    {
      type: "session_meta",
      payload: { instructions: "Authorization header, SSO, auth failed, 401, timeout, failed" },
    },
    {
      type: "response_item",
      payload: {
        type: "message",
        role: "developer",
        content: [{ type: "input_text", text: "auth failed 401 timeout failed" }],
      },
    },
    { type: "response_item", payload: { type: "message", role: "assistant", content: [] } },
  ]);

  assert.deepEqual(insights, []);
});
