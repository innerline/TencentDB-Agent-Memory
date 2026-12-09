import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const RUNNER_PATH = fileURLToPath(new URL("../openai-chat.ts", import.meta.url));
const RECORDER_PATH = fileURLToPath(new URL("../../../tdai/recorder.ts", import.meta.url));

describe("openai-chat runner source", () => {
  it("no longer contains the removed [session-init-debug] prompt-print block", () => {
    const source = readFileSync(RUNNER_PATH, "utf8");
    expect(source.includes("session-init-debug")).toBe(false);
  });
});

describe("T3 — opencode-source L0 branch routes through the oversize gate", () => {
  const src = readFileSync(RUNNER_PATH, "utf8");

  it("builds the opencode L0 user message through userMessageFromRaw, never a raw literal", () => {
    // 2026-12-09: the arm holds the turn's first-call message (rememberTurnUserMessage)
    // and reads it back on the final call (recallTurnUserMessage) — a turn with tool
    // calls used to lose its user text before the round gate fired. Both ends go through
    // userMessageFromRaw, the one builder that ends in gateOversizeUser.
    expect(src).toContain("rememberTurnUserMessage(sessionKey, userMessageFromRaw(");
    expect(src).toContain("? recallTurnUserMessage(sessionKey)");
    expect(src).not.toContain('{ role: "user", content: opencodeUserQuery }');
    expect(src).not.toMatch(/\{\s*role:\s*"user"\s*,\s*content:\s*(?:lastInboundMessage|extractContentText|opencodeUserQuery)/);
  });

  it("userMessageFromRaw is the gated builder (its body ends in gateOversizeUser)", () => {
    const recorder = readFileSync(RECORDER_PATH, "utf8");
    const start = recorder.indexOf("export function userMessageFromRaw");
    expect(start).toBeGreaterThanOrEqual(0);
    const body = recorder.slice(start, recorder.indexOf("\n}\n", start));
    expect(body).toContain("gateOversizeUser(");
  });
});
