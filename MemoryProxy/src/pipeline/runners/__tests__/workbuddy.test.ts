import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { extractLatestWorkbuddyUserMessage } from "../workbuddy.js";

const RUNNER_PATH = fileURLToPath(new URL("../workbuddy.ts", import.meta.url));

/** Responses-API input[] item carrying one user input_text block. */
function workbuddyInputWithUserText(text: string): unknown[] {
  return [
    { type: "message", role: "user", content: [{ type: "input_text", text }] },
  ];
}

describe("T5 — workbuddy L0 builder routes through the oversize gate", () => {
  it("returns the user row for a normal-size payload", () => {
    const row = extractLatestWorkbuddyUserMessage(
      workbuddyInputWithUserText("real typed query"),
    );
    expect(row).toEqual({ role: "user", content: "real typed query" });
  });

  it("accepts exactly 4096 chars (boundary holds)", () => {
    const text = "a".repeat(4096);
    const row = extractLatestWorkbuddyUserMessage(workbuddyInputWithUserText(text));
    expect(row).toEqual({ role: "user", content: text });
  });

  it("returns null for a >4096-char wrapper payload (gate fires)", () => {
    const row = extractLatestWorkbuddyUserMessage(
      workbuddyInputWithUserText("a".repeat(4097)),
    );
    expect(row).toBeNull();
  });

  it("returns null for the 4946-class wrapper fingerprint", () => {
    const row = extractLatestWorkbuddyUserMessage(
      workbuddyInputWithUserText("a".repeat(4946)),
    );
    expect(row).toBeNull();
  });

  it("preserves existing behavior: non-array and message-less inputs return null", () => {
    expect(extractLatestWorkbuddyUserMessage(null)).toBeNull();
    expect(extractLatestWorkbuddyUserMessage("not an array")).toBeNull();
    expect(extractLatestWorkbuddyUserMessage([])).toBeNull();
    expect(
      extractLatestWorkbuddyUserMessage([{ type: "function_call" }]),
    ).toBeNull();
  });
});

describe("T5 — workbuddy runner source", () => {
  const src = readFileSync(RUNNER_PATH, "utf8");

  it("builds the workbuddy L0 user message via gateOversizeUser, not a raw literal", () => {
    expect(src).toContain("gateOversizeUser(text)");
    expect(src).not.toContain('{ role: "user", content: text }');
  });
});
