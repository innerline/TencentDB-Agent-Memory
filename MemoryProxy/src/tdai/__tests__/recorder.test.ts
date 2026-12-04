import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { extractLatestUserMessage, gateOversizeUser, shouldRecordL0, MAX_RECORDED_USER_CHARS } from "../recorder.js";
import { log } from "../../report/log.js";

describe("extractLatestUserMessage — oversize drop", () => {
  let infoSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    infoSpy = vi.spyOn(log, "info").mockImplementation(() => {});
  });
  afterEach(() => {
    infoSpy.mockRestore();
  });

  it("returns null for a 5,000-char user message and logs the skip", () => {
    const content = "word ".repeat(1_000); // 5,000 raw chars
    const row = extractLatestUserMessage([{ role: "user", content }]);
    expect(row).toBeNull();
    expect(infoSpy).toHaveBeenCalledWith(
      "tdai-recorder:skip-oversize-user",
      expect.objectContaining({ len: expect.any(Number) }),
    );
  });

  it("returns a row for a 1,000-char user message", () => {
    const content = "please summarize the deployment notes for me today";
    const row = extractLatestUserMessage([{ role: "user", content: content.padEnd(1_000, ".") }]);
    expect(row).not.toBeNull();
    expect(row?.role).toBe("user");
    expect(row?.content.length).toBeGreaterThan(0);
    expect(infoSpy).not.toHaveBeenCalled();
  });

  it("boundary: exactly the cap records, cap+1 drops", () => {
    const atCap = extractLatestUserMessage([{ role: "user", content: "a".repeat(MAX_RECORDED_USER_CHARS) }]);
    expect(atCap).not.toBeNull();

    const overCap = extractLatestUserMessage([{ role: "user", content: "a".repeat(MAX_RECORDED_USER_CHARS + 1) }]);
    expect(overCap).toBeNull();
    expect(infoSpy).toHaveBeenCalledTimes(1);
  });

  it("still extracts the latest user message ahead of an assistant reply", () => {
    const messages = [
      { role: "user", content: "what changed in the runner" },
      { role: "assistant", content: "the round gate landed" },
    ];
    expect(extractLatestUserMessage(messages)?.content).toContain("what changed");
  });

  it("returns null when no user message exists", () => {
    expect(extractLatestUserMessage([{ role: "assistant", content: "hi" }])).toBeNull();
    expect(extractLatestUserMessage([])).toBeNull();
  });
});

describe("shouldRecordL0 — runner round gate", () => {
  // Message shapes exactly as the runner call sites build them.
  const openaiFinal = { role: "assistant", content: "final answer text" };
  const openaiToolCall = { role: "assistant", content: null, tool_calls: [{ id: "call_1", function: { name: "read" } }] };
  const anthropicFinal = { role: "assistant", content: [{ type: "text", text: "final" }] };
  const anthropicToolUse = { role: "assistant", content: [{ type: "text", text: "working" }, { type: "tool_use", id: "tu_1", name: "bash", input: {} }] };
  const responsesRaw = { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] };

  it("allows the final answer of a round (non-stream openai shape)", () => {
    expect(shouldRecordL0({ assistantMessage: openaiFinal, isAuxiliary: false, headless: false })).toBe(true);
  });

  it("suppresses a mid-turn tool-call response (non-stream openai shape)", () => {
    expect(shouldRecordL0({ assistantMessage: openaiToolCall, isAuxiliary: false, headless: false })).toBe(false);
  });

  it("handles anthropic content blocks (non-stream)", () => {
    expect(shouldRecordL0({ assistantMessage: anthropicFinal })).toBe(true);
    expect(shouldRecordL0({ assistantMessage: anthropicToolUse })).toBe(false);
  });

  it("uses the stream accumulator count as the authority", () => {
    // Streamed content is flattened to a string, so the override decides.
    expect(shouldRecordL0({ assistantMessage: { role: "assistant", content: "partial" }, toolCallCountOverride: 3 })).toBe(false);
    expect(shouldRecordL0({ assistantMessage: { role: "assistant", content: "partial" }, toolCallCountOverride: 0 })).toBe(true);
  });

  it("mirrors the archive stage call (responses raw + override)", () => {
    expect(shouldRecordL0({ assistantMessage: responsesRaw, toolCallCountOverride: 2 })).toBe(false);
    expect(shouldRecordL0({ assistantMessage: responsesRaw, toolCallCountOverride: 0 })).toBe(true);
  });

  it("suppresses when no assistant message was parsed", () => {
    expect(shouldRecordL0({ assistantMessage: null })).toBe(false);
    expect(shouldRecordL0({})).toBe(false);
  });

  it("never records aux-classified or headless requests", () => {
    expect(shouldRecordL0({ assistantMessage: openaiFinal, isAuxiliary: true, headless: false })).toBe(false);
    expect(shouldRecordL0({ assistantMessage: openaiFinal, isAuxiliary: false, headless: true })).toBe(false);
    expect(shouldRecordL0({ assistantMessage: openaiToolCall, isAuxiliary: true })).toBe(false);
  });
});

describe("gateOversizeUser", () => {
  it("passes through text at or under the cap", () => {
    const row = gateOversizeUser("a".repeat(4096));
    expect(row).not.toBeNull();
    expect(row?.role).toBe("user");
    expect(row?.content.length).toBe(4096);
  });

  it("drops text over the cap (the Honey-lane bypass shape)", () => {
    // Pi grade 17:17Z: the opencode branch wrote a 4,946-char wrapper blob.
    expect(gateOversizeUser("a".repeat(4946))).toBeNull();
    expect(gateOversizeUser("a".repeat(4097))).toBeNull();
  });

  it("drops an empty string as no row, not as a crash", () => {
    expect(gateOversizeUser("")).toEqual({ role: "user", content: "" });
  });
});
