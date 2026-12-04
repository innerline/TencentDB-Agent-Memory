import { describe, expect, it } from "vitest";
import { defaultAdapter } from "../default.js";

/** A body satisfying the five-signal conjunction, with one signal overridden. */
function auxBody(override: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    stream: false,
    max_tokens: 128,
    messages: [{ role: "user", content: "Summarize this conversation in a title" }],
    ...override,
  };
}

describe("defaultAdapter.classifyRequest — aux five-signal conjunction", () => {
  it("returns auxiliary for the exact five-signal shape", () => {
    expect(defaultAdapter.classifyRequest(auxBody())).toBe("auxiliary");
  });

  it("returns auxiliary with array content blocks (text only)", () => {
    expect(defaultAdapter.classifyRequest(auxBody({
      messages: [{ role: "user", content: [{ type: "text", text: "title this chat" }] }],
    }))).toBe("auxiliary");
  });

  it("returns main when tools are present", () => {
    expect(defaultAdapter.classifyRequest(auxBody({ tools: [{ type: "function", function: { name: "read" } }] }))).toBe("main");
  });

  it("returns main when stream is true", () => {
    expect(defaultAdapter.classifyRequest(auxBody({ stream: true }))).toBe("main");
  });

  it("returns main when max_tokens is missing, oversized, or over the cap by one", () => {
    expect(defaultAdapter.classifyRequest(auxBody({ max_tokens: 4_096 }))).toBe("main");
    expect(defaultAdapter.classifyRequest(auxBody({ max_tokens: 129 }))).toBe("main");
    const withoutMaxTokens = auxBody();
    delete withoutMaxTokens.max_tokens;
    expect(defaultAdapter.classifyRequest(withoutMaxTokens)).toBe("main");
  });

  it("accepts max_tokens at exactly the cap", () => {
    expect(defaultAdapter.classifyRequest(auxBody({ max_tokens: 128 }))).toBe("auxiliary");
  });

  it("returns main with 3+ messages", () => {
    const msgs = [
      { role: "system", content: "sys" },
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
    ];
    expect(defaultAdapter.classifyRequest(auxBody({ messages: msgs }))).toBe("main");
  });

  it("accepts exactly 2 messages when the other signals hold", () => {
    const msgs = [
      { role: "user", content: "title this" },
      { role: "assistant", content: "chat so far".repeat(5) },
    ];
    expect(defaultAdapter.classifyRequest(auxBody({ messages: msgs }))).toBe("auxiliary");
  });

  it("returns main when total content exceeds 512 chars", () => {
    expect(defaultAdapter.classifyRequest(auxBody({
      messages: [{ role: "user", content: "x".repeat(513) }],
    }))).toBe("main");
    // Array content sums text-block lengths; two 300-char blocks blow the cap.
    expect(defaultAdapter.classifyRequest(auxBody({
      messages: [{ role: "user", content: [{ type: "text", text: "a".repeat(300) }, { type: "text", text: "b".repeat(300) }] }],
    }))).toBe("main");
  });

  it("accepts content at exactly 512 chars and ignores non-text blocks", () => {
    expect(defaultAdapter.classifyRequest(auxBody({
      messages: [{ role: "user", content: "x".repeat(512) }],
    }))).toBe("auxiliary");
    // Non-text blocks contribute nothing to the sum.
    expect(defaultAdapter.classifyRequest(auxBody({
      messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "http://x/" + "y".repeat(1_000) } }] }],
    }))).toBe("auxiliary");
  });

  it("returns main for a missing or malformed body", () => {
    expect(defaultAdapter.classifyRequest(undefined)).toBe("main");
    expect(defaultAdapter.classifyRequest(null as unknown as Record<string, unknown>)).toBe("main");
    expect(defaultAdapter.classifyRequest(auxBody({ messages: "not-an-array" }))).toBe("main");
  });
});
