import test from "node:test";
import assert from "node:assert/strict";
import { buildModelSegments } from "./modelSegments.ts";

test("splits a session whenever the observed model changes", () => {
  const segments = buildModelSegments([
    { type: "user", timestamp: "2026-06-18T00:00:00.000Z", message: { role: "user", content: "fix the tests" } },
    {
      type: "assistant",
      timestamp: "2026-06-18T00:00:10.000Z",
      message: {
        role: "assistant",
        model: "claude-sonnet-4-6",
        content: [{ type: "text", text: "I will inspect the failure." }],
        usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 30 },
      },
    },
    { type: "tool_call", payload: { tool: "Bash" } },
    { type: "user", timestamp: "2026-06-18T00:02:00.000Z", message: { role: "user", content: "try the stronger model" } },
    {
      type: "assistant",
      timestamp: "2026-06-18T00:02:10.000Z",
      message: {
        role: "assistant",
        model: "claude-opus-4-8",
        content: [{ type: "text", text: "I found the root cause." }],
        usage: { input_tokens: 150, output_tokens: 60 },
      },
    },
  ]);

  assert.equal(segments.length, 2);
  assert.equal(segments[0].model, "claude-sonnet-4-6");
  assert.equal(segments[0].startStep, 1);
  assert.equal(segments[0].endStep, 3);
  assert.equal(segments[0].toolCalls, 1);
  assert.equal(segments[0].tokens.input, 100);
  assert.equal(segments[0].tokens.output, 20);
  assert.equal(segments[0].tokens.cached, 30);
  assert.equal(segments[0].firstUserText, "fix the tests");

  assert.equal(segments[1].model, "claude-opus-4-8");
  assert.equal(segments[1].firstUserText, "try the stronger model");
  assert.equal(segments[1].firstAssistantText, "I found the root cause.");
});

test("builds switch comparisons with before and after content", () => {
  const segments = buildModelSegments([
    { type: "event_msg", payload: { type: "user_message", message: "before request" } },
    { type: "event_msg", payload: { type: "token_count", info: { model: "gpt-5-codex", last_token_usage: { input_tokens: 1000, output_tokens: 100, cached_input_tokens: 400 } } } },
    { type: "event_msg", payload: { type: "agent_message", message: "before answer" } },
    { type: "event_msg", payload: { type: "user_message", message: "after request" } },
    { type: "turn_context", payload: { model: "gpt-5.1-codex" } },
    { type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 900, output_tokens: 80 } } } },
    { type: "event_msg", payload: { type: "agent_message", message: "after answer" } },
  ]);

  assert.equal(segments.length, 2);
  assert.equal(segments[0].model, "gpt-5-codex");
  assert.equal(segments[1].model, "gpt-5.1-codex");
  assert.equal(segments[1].switchFrom?.fromModel, "gpt-5-codex");
  assert.equal(segments[1].switchFrom?.toModel, "gpt-5.1-codex");
  assert.equal(segments[1].switchFrom?.beforeText, "before answer");
  assert.equal(segments[1].switchFrom?.afterText, "after request");
  assert.equal(segments[1].tokens.input, 900);
  assert.equal(segments[1].tokens.output, 80);
});

test("returns an empty list when no per-event model is observed", () => {
  const segments = buildModelSegments([
    { type: "user", message: { role: "user", content: "hello" } },
    { type: "assistant", message: { role: "assistant", content: "hi" } },
  ]);

  assert.deepEqual(segments, []);
});

test("ignores injected instruction context when choosing segment trigger text", () => {
  const segments = buildModelSegments([
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "text", text: "# AGENTS.md instructions for /repo\n<INSTRUCTIONS>internal</INSTRUCTIONS>" }] } },
    { type: "turn_context", payload: { model: "gpt-5-codex" } },
    { type: "event_msg", payload: { type: "user_message", message: "real user request" } },
  ]);

  assert.equal(segments[0].firstUserText, "real user request");
});
