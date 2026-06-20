import test from "node:test";
import assert from "node:assert/strict";
import { canOpenResumeTerminal, resumeCommandText, resumeTargetMessage } from "./sessionResume.ts";

test("allows terminal opening only for supported terminal targets", () => {
  assert.equal(canOpenResumeTerminal({
    supported: true,
    kind: "terminal",
    capabilities: ["copy_command", "open_terminal"],
  }), true);
  assert.equal(canOpenResumeTerminal({
    supported: true,
    kind: "terminal",
    capabilities: ["copy_command"],
  }), false);
  assert.equal(canOpenResumeTerminal({
    supported: false,
    kind: "not_supported",
    capabilities: [],
  }), false);
});

test("returns Chinese resume target messages", () => {
  assert.equal(resumeTargetMessage({
    supported: true,
    kind: "terminal",
    capabilities: ["open_terminal"],
    display_command: "codex resume abc",
  }), "将在本机终端中打开：codex resume abc");

  assert.equal(resumeTargetMessage({
    supported: false,
    kind: "not_supported",
    capabilities: [],
    reason: "未找到可打开的本地工作目录。",
  }), "未找到可打开的本地工作目录。");
});

test("returns copyable resume command text without braces", () => {
  assert.equal(resumeCommandText({
    supported: true,
    kind: "terminal",
    capabilities: ["copy_command"],
    command: ["codex", "resume", "019edbd0-db10-7e71-91bb-13ca6cd0ba98"],
  }), "codex resume 019edbd0-db10-7e71-91bb-13ca6cd0ba98");

  assert.equal(resumeCommandText({
    supported: false,
    kind: "not_supported",
    capabilities: [],
  }), "");
});
