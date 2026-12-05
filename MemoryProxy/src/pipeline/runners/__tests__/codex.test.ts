import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { extractLatestCodexUserMessage } from "../codex.js";

const RUNNER_PATH = fileURLToPath(new URL("../codex.ts", import.meta.url));

/** Codex responses-API input[] item carrying one user input_text block. */
function codexInputWithUserText(text: string): unknown[] {
  return [
    { type: "message", role: "user", content: [{ type: "input_text", text }] },
  ];
}

describe("T4 — codex L0 builder routes through the oversize gate", () => {
  it("returns the user row for a normal-size payload", () => {
    const row = extractLatestCodexUserMessage(
      codexInputWithUserText("real typed query"),
    );
    expect(row).toEqual({ role: "user", content: "real typed query" });
  });

  it("accepts exactly 4096 chars (boundary holds)", () => {
    const text = "a".repeat(4096);
    const row = extractLatestCodexUserMessage(codexInputWithUserText(text));
    expect(row).toEqual({ role: "user", content: text });
  });

  it("returns null for a >4096-char wrapper payload (gate fires)", () => {
    const row = extractLatestCodexUserMessage(
      codexInputWithUserText("a".repeat(4097)),
    );
    expect(row).toBeNull();
  });

  it("returns null for the 4946-class wrapper fingerprint", () => {
    const row = extractLatestCodexUserMessage(
      codexInputWithUserText("a".repeat(4946)),
    );
    expect(row).toBeNull();
  });

  it("preserves existing behavior: non-array, non-message, and blank inputs return null", () => {
    expect(extractLatestCodexUserMessage(null)).toBeNull();
    expect(extractLatestCodexUserMessage("not an array")).toBeNull();
    expect(extractLatestCodexUserMessage([])).toBeNull();
    expect(extractLatestCodexUserMessage([{ type: "function_call" }])).toBeNull();
    expect(extractLatestCodexUserMessage(codexInputWithUserText("   "))).toBeNull();
  });
});

describe("T4 — codex runner source", () => {
  const src = readFileSync(RUNNER_PATH, "utf8");

  it("builds the codex L0 user message via gateOversizeUser, not a raw literal", () => {
    expect(src).toContain("gateOversizeUser(trimmed)");
    expect(src).not.toContain('{ role: "user", content: trimmed }');
  });
});
