import test from "node:test";
import assert from "node:assert/strict";
import { buildContextUsageTurns, collectTurnDetails } from "./contextUsage.ts";

test("groups Codex token counts under the latest user message", () => {
  const turns = buildContextUsageTurns([
    {
      type: "event_msg",
      timestamp: "2026-06-17T08:00:00.000Z",
      payload: { type: "task_started", model_context_window: 1000 },
    },
    {
      type: "response_item",
      timestamp: "2026-06-17T08:00:01.000Z",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "First request with a long body" }],
      },
    },
    {
      type: "event_msg",
      timestamp: "2026-06-17T08:00:02.000Z",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: {
            input_tokens: 250,
            cached_input_tokens: 100,
            output_tokens: 30,
            reasoning_output_tokens: 5,
            total_tokens: 280,
          },
          model_context_window: 1000,
        },
      },
    },
    {
      type: "event_msg",
      timestamp: "2026-06-17T08:00:03.000Z",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: {
            input_tokens: 400,
            cached_input_tokens: 300,
            output_tokens: 20,
            reasoning_output_tokens: 0,
            total_tokens: 420,
          },
          model_context_window: 1000,
        },
      },
    },
    {
      type: "event_msg",
      timestamp: "2026-06-17T08:01:00.000Z",
      payload: { type: "user_message", message: "Second request" },
    },
    {
      type: "event_msg",
      timestamp: "2026-06-17T08:01:02.000Z",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: {
            input_tokens: 850,
            cached_input_tokens: 600,
            output_tokens: 10,
            reasoning_output_tokens: 1,
            total_tokens: 860,
          },
          model_context_window: 1000,
        },
      },
    },
  ]);

  assert.equal(turns.length, 2);
  assert.equal(turns[0].label, "First request with a long body");
  assert.equal(turns[0].fullText, "First request with a long body");
  assert.equal(turns[0].calls, 2);
  assert.equal(turns[0].peakInputTokens, 400);
  assert.equal(turns[0].peakContextPercent, 40);
  assert.equal(turns[0].lastInputTokens, 400);
  assert.equal(turns[0].cachedInputTokens, 300);
  // 总 = 历史 + 本次输入内容 + 工具动态. First turn has no prior context.
  assert.equal(turns[0].priorContextTokens, 0);
  assert.equal(turns[0].messageInputTokens, 250); // first reading − prior (0)
  assert.equal(turns[0].toolDynamicTokens, 150);  // peak (400) − first (250)
  assert.equal(turns[0].totalContextTokens, 400); // == peak

  assert.equal(turns[1].label, "Second request");
  assert.equal(turns[1].fullText, "Second request");
  assert.equal(turns[1].calls, 1);
  assert.equal(turns[1].peakInputTokens, 850);
  assert.equal(turns[1].peakContextPercent, 85);
  assert.equal(turns[1].contextWindow, 1000);
  // 历史 carries over the prior turn's last reading (400); single call → no tool growth.
  assert.equal(turns[1].priorContextTokens, 400);
  assert.equal(turns[1].messageInputTokens, 450); // first (850) − prior (400)
  assert.equal(turns[1].toolDynamicTokens, 0);
  assert.equal(turns[1].totalContextTokens, 850);
});

test("ignores Codex injected-context messages so the real prompt keeps its turn", () => {
  const usage = (input) => ({
    type: "event_msg",
    payload: { type: "token_count", info: { last_token_usage: { input_tokens: input, total_tokens: input }, model_context_window: 1000 } },
  });
  const turns = buildContextUsageTurns([
    { type: "event_msg", payload: { type: "user_message", message: "Real prompt" } },
    // Codex injects these as role=user response items — must not become turns.
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>\ncwd=/x\n</environment_context>" }] } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<codex_internal_context source=\"x\">state</codex_internal_context>" }] } },
    usage(500),
  ]);

  assert.equal(turns.length, 1);
  assert.equal(turns[0].label, "Real prompt");
  assert.equal(turns[0].calls, 1);
  assert.equal(turns[0].totalContextTokens, 500);
});

test("returns an empty list when a trace has no token_count events", () => {
  const turns = buildContextUsageTurns([
    { type: "session_meta", payload: { id: "abc" } },
    { type: "event_msg", payload: { type: "user_message", message: "No usage yet" } },
  ]);

  assert.deepEqual(turns, []);
});

test("decomposes Claude usage (input + cache_read + cache_creation) and ignores tool_result turns", () => {
  const turns = buildContextUsageTurns([
    { type: "user", message: { role: "user", content: "Short question" } },
    {
      type: "assistant",
      message: {
        role: "assistant",
        usage: { input_tokens: 4, cache_read_input_tokens: 20000, cache_creation_input_tokens: 700, output_tokens: 150 },
      },
    },
    // Claude logs tool results as a role=user message with only tool_result blocks —
    // this must NOT start a new user turn.
    { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: "ok" }] } },
    {
      type: "assistant",
      message: {
        role: "assistant",
        usage: { input_tokens: 10, cache_read_input_tokens: 20800, cache_creation_input_tokens: 0, output_tokens: 50 },
      },
    },
  ]);

  assert.equal(turns.length, 1);
  assert.equal(turns[0].label, "Short question");
  assert.equal(turns[0].calls, 2);
  // first call total = 4 + 20000 + 700 = 20704; second = 10 + 20800 = 20810 (peak).
  assert.equal(turns[0].priorContextTokens, 0);
  assert.equal(turns[0].messageInputTokens, 20704);
  assert.equal(turns[0].toolDynamicTokens, 106); // peak 20810 − first 20704
  assert.equal(turns[0].totalContextTokens, 20810);
  assert.equal(turns[0].contextWindow, undefined);
  assert.equal(turns[0].peakContextPercent, undefined);
});

test("collectTurnDetails slices tool calls per turn and lists prior turns", () => {
  const events = [
    { type: "attachment", attachment: { type: "skill_listing", skillCount: 2, content: "- foo: does foo\n- bar: does bar" } },
    { type: "attachment", attachment: { type: "deferred_tools_delta", addedNames: ["Read", "Bash"] } },
    { type: "user", message: { role: "user", content: "First" } },
    { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "Read", input: { file: "a.py" } }], usage: { input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 10 } } },
    { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: "ok" }] } },
    { type: "assistant", message: { role: "assistant", usage: { input_tokens: 8, cache_read_input_tokens: 200, output_tokens: 5 } } },
    { type: "user", message: { role: "user", content: "Second" } },
    { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "Bash", input: { cmd: "ls" } }], usage: { input_tokens: 3, cache_read_input_tokens: 300, output_tokens: 4 } } },
  ];
  const turns = buildContextUsageTurns(events);
  assert.equal(turns.length, 2);

  const d0 = collectTurnDetails(events, turns, 0);
  assert.equal(d0.priorTurns.length, 0);
  assert.equal(d0.toolCalls.length, 1); // tool_result is not a tool_use
  assert.equal(d0.toolCalls[0].name, "Read");
  assert.match(d0.toolCalls[0].preview, /a\.py/);
  // injected/default context attachments are surfaced.
  assert.equal(d0.injected.length, 2);
  assert.equal(d0.injected[0].kind, "skill_listing");
  assert.match(d0.injected[0].summary, /does foo/);
  assert.equal(d0.injected[1].label, "Tools +2");

  const d1 = collectTurnDetails(events, turns, 1);
  assert.equal(d1.priorTurns.length, 1);
  assert.equal(d1.priorTurns[0].label, "First");
  // turn 0: first total 105, peak 208 → message 105 + tool 103 = 208 contributed.
  assert.equal(d1.priorTurns[0].contributionTokens, 208);
  assert.equal(d1.toolCalls.length, 1);
  assert.equal(d1.toolCalls[0].name, "Bash");
});

test("decomposes generic {input,output,cache} usage (OpenCode shape)", () => {
  const turns = buildContextUsageTurns([
    { type: "user", payload: { content: "hi there" } },
    { type: "assistant", payload: { content: "working", tokens: { input: 5000, output: 200, cache: { read: 12000, write: 300 } } } },
  ]);

  assert.equal(turns.length, 1);
  assert.equal(turns[0].label, "hi there");
  assert.equal(turns[0].totalContextTokens, 17300); // 5000 + 12000 + 300
  assert.equal(turns[0].messageInputTokens, 17300);
  assert.equal(turns[0].cachedInputTokens, 12000);
});
