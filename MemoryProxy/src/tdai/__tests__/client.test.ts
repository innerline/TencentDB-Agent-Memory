import { describe, expect, it } from "vitest";
import { chunkConversationMessages } from "../client.js";
import type { TdaiMessage } from "../types.js";

// The gateway validates string.length, so the cap is code units. Must not change.
const CAP = 8192;

function wordsText(targetChars: number): string {
  const words = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"];
  let out = "";
  let i = 0;
  while (out.length < targetChars) {
    out += words[i % words.length] + " ";
    i++;
  }
  return out.trimEnd();
}

function chunkContent(message: TdaiMessage): string[] {
  return chunkConversationMessages([message]).map((m) => m.content);
}

describe("chunkConversationMessages", () => {
  it("passes short messages through unchanged", () => {
    const message: TdaiMessage = { role: "user", content: "hello world" };
    expect(chunkConversationMessages([message])).toEqual([message]);
  });

  it("keeps a message at exactly the cap as one chunk", () => {
    const message: TdaiMessage = { role: "assistant", content: "a".repeat(CAP) };
    const chunks = chunkConversationMessages([message]);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].content).toHaveLength(CAP);
  });

  it("splits a 20,000-char word message with whitespace boundaries", () => {
    const content = wordsText(20_000);
    expect(content.length).toBeGreaterThan(20_000 - 10);
    const chunks = chunkContent({ role: "assistant", content });
    expect(chunks.length).toBeGreaterThan(1);

    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(CAP);
    }
    // No mid-word cuts: each boundary has whitespace on at least one side.
    for (let i = 0; i < chunks.length - 1; i++) {
      const endsClean = /\s$/.test(chunks[i]);
      const startsClean = /^\s/.test(chunks[i + 1]);
      expect(endsClean || startsClean).toBe(true);
    }
    // Lossless: chunks join back to the original text, role preserved.
    expect(chunks.join("")).toBe(content);
    for (const chunk of chunkConversationMessages([{ role: "user", content }])) {
      expect(chunk.role).toBe("user");
    }
  });

  it("never splits a UTF-16 surrogate pair, even past the 8,192 mark", () => {
    // Words, then a 10,000-code-unit unbroken emoji run that crosses both the
    // first and second cap marks: chunk 1 exits on whitespace, chunk 2 has no
    // whitespace in its window and hard-splits inside the emoji run, so the
    // surrogate adjustment must fire (the boundary may not split a pair).
    const head = wordsText(8_000) + " ";
    const emojiRun = "😀".repeat(5_000);
    const content = `${head}${emojiRun} tail words after the emoji`;
    const chunks = chunkContent({ role: "assistant", content });

    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(CAP);
      // No lone high surrogate at the end, no lone low surrogate at the start.
      expect(/[\uD800-\uDBFF]$/.test(chunk)).toBe(false);
      expect(/^[\uDC00-\uDFFF]/.test(chunk)).toBe(false);
    }
    expect(chunks.join("")).toBe(content);
    // Every emoji survives intact.
    expect(chunks.join("").match(/😀/g)?.length).toBe(5_000);
  });

  it("hard-splits a single unbroken run at the cap", () => {
    const content = "a".repeat(20_000);
    const chunks = chunkContent({ role: "assistant", content });
    expect(chunks.map((c) => c.length)).toEqual([CAP, CAP, 20_000 - 2 * CAP]);
    expect(chunks.join("")).toBe(content);
  });

  it("cuts at the last whitespace inside the window, not the first", () => {
    // Window covers 8,192 chars; ensure several whitespace candidates exist
    // and the boundary lands on the one closest to the cap.
    const content = wordsText(20_000);
    const chunks = chunkContent({ role: "assistant", content });
    const first = chunks[0];
    expect(first.length).toBeLessThanOrEqual(CAP);
    expect(first.length).toBeGreaterThan(CAP - 10); // close to the cap
    expect(/^\s/.test(chunks[1])).toBe(true);
  });
});
