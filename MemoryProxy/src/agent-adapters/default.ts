/**
 * Default agent adapter —— unknown/未识别客户端（cursor / windsurf / 用户自定义
 * SDK 等）的**保守兜底**实现，行为等价改造前的老逻辑：
 *   - extractUserText: 把 content 数组里所有 text block 拼接
 *
 * 未来新增客户端支持时，为它单独写一个 adapter（参考 claude-code.ts），
 * 在 index.ts 的 factory 里加分支即可。
 */

import type { AgentAdapter } from "./types.js";

// Aux-detection thresholds for the five-signal conjunction (see classifyRequest).
const AUX_MAX_TOKENS = 128;
const AUX_MAX_MESSAGES = 2;
const AUX_MAX_TOTAL_CONTENT_CHARS = 512;

/**
 * 把 content 数组里的所有 text block 拼接成字符串，等价现有 `contentToString`。
 * - string 输入 → 直接返回
 * - array 输入 → 收集每个 block 的 text，用 "\n" 拼接
 * - 其它 → null
 */
function joinAllTextBlocks(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const b of content) {
    if (!b || typeof b !== "object") continue;
    const block = b as Record<string, unknown>;
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.length > 0 ? parts.join("\n") : null;
}

/**
 * Total content length across messages: string length for string content;
 * sum of text-block text lengths for array content (non-text blocks ignored).
 */
function totalContentChars(messages: unknown[]): number {
  let total = 0;
  for (const msg of messages) {
    const content = (msg as Record<string, unknown> | undefined)?.content;
    if (typeof content === "string") {
      total += content.length;
    } else if (Array.isArray(content)) {
      for (const b of content) {
        if (!b || typeof b !== "object") continue;
        const block = b as Record<string, unknown>;
        if (typeof block.text === "string") total += block.text.length;
      }
    }
  }
  return total;
}

export const defaultAdapter: AgentAdapter = {
  agentKind: "unknown",
  /**
   * Conservative five-signal conjunction → "auxiliary"; anything else "main".
   * All of non-stream AND no tools AND max_tokens <= 128 AND <= 2 messages
   * AND total content <= 512 chars must hold. This catches unknown clients'
   * auxiliary calls (title generation, judge calls) so they stop being
   * recorded into memory lanes; real main turns carry tools or history and
   * never match.
   *
   * Tradeoff: a degenerate tiny no-tools non-stream main turn from an
   * unknown client would be skipped from memory — accepted, reversible.
   */
  classifyRequest(body?, _path?, _headers?) {
    if (!body || typeof body !== "object") return "main";
    if (body.stream === true) return "main";
    if (Array.isArray(body.tools) && body.tools.length > 0) return "main";
    if (typeof body.max_tokens !== "number" || body.max_tokens > AUX_MAX_TOKENS) return "main";
    if (!Array.isArray(body.messages) || body.messages.length > AUX_MAX_MESSAGES) return "main";
    if (totalContentChars(body.messages) > AUX_MAX_TOTAL_CONTENT_CHARS) return "main";
    return "auxiliary";
  },
  extractUserText(content) {
    return joinAllTextBlocks(content);
  },
};
