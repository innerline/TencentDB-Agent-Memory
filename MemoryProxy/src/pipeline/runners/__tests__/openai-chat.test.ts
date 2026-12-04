import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const RUNNER_PATH = fileURLToPath(new URL("../openai-chat.ts", import.meta.url));

describe("openai-chat runner source", () => {
  it("no longer contains the removed [session-init-debug] prompt-print block", () => {
    const source = readFileSync(RUNNER_PATH, "utf8");
    expect(source.includes("session-init-debug")).toBe(false);
  });
});
