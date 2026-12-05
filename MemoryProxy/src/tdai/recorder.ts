import type { TdaiClient } from "./client.js";
import type { TdaiIdentity, TdaiMessage } from "./types.js";
import { extractUserQueryText } from "../common/user-query-extractor.js";
import { isFinalAnswer } from "../skill/normalize-conversation.js";
import { log } from "../report/log.js";

/**
 * 从最后一条 user 消息中抽取「真正的用户提问」，写入 L0。
 *
 * 背景：CodeBuddy / Claude Code / DSH 等编码 agent 的 user 消息里除了真实问题，
 * 还塞了大量 harness 上下文（<additional_data>、current_time、<system_reminder>、
 * DSH 的 `Current runtime context.` 快照等）。如果把整条消息原样写进 L0，记忆
 * 会被这些噪声污染，而且每轮都不一样、检索价值极低。因此这里只保留真实提问。
 *
 * 抽取算法在 `common/user-query-extractor.ts` 内实现（tdai / mem-command /
 * codebuddy adapter 共用同一份，避免语义漂移）；本模块只负责"取最后一条
 * user message → 抽 query 文本 → 组装 TdaiMessage"这几步。
 */

// 保留 re-export，避免下游（含单测）import 路径变化引发一次性大改。
export { extractUserQueryText };

/**
 * Upper bound for user text recorded into L0. A genuinely typed user query is
 * never longer than this; anything longer is harness-context soup (wrapped
 * prompts, tool dumps that survived extraction), so the message is skipped
 * for L0 entirely.
 */
export const MAX_RECORDED_USER_CHARS = 4096;

/**
 * Oversize gate shared by the L0 user-message builders. >4096 chars of
 * "user" text is harness-context soup, not a typed query — the message (and
 * the turn) is skipped for L0 with one counter log per hit. Every builder
 * MUST route through this gate: a builder that bypasses it reopens the
 * wrapper-blob leak.
 *
 * Coverage at the time of writing (tree-wide enumeration 2026-12-05):
 * gated — the shared-recorder scan (extractLatestUserMessage below), the
 * opencode arm in pipeline/runners/openai-chat.ts, and the codex builder
 * (pipeline/runners/codex.ts extractLatestCodexUserMessage, gated T4
 * 2026-12-05). NOT yet gated — the workbuddy builder
 * (pipeline/runners/workbuddy.ts extractLatestWorkbuddyUserMessage) still
 * returns a raw literal; it carries the same leak class on its own lane
 * until it routes through this gate.
 *
 * Caught-by history: Pi's grade pass 2026-12-04 (opencode branch built its
 * L0 message straight from adapter extractUserText); Pi's re-grade
 * 2026-12-05 (codex builder, same class).
 */
export function gateOversizeUser(content: string): TdaiMessage | null {
  if (content.length > MAX_RECORDED_USER_CHARS) {
    log.info("tdai-recorder:skip-oversize-user", { len: content.length });
    return null;
  }
  return { role: "user", content };
}

export function extractLatestUserMessage(messages: unknown[]): TdaiMessage | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as Record<string, unknown>;
    if (msg?.role !== "user") continue;
    // 只取真实 user_query，避免把 harness 上下文写进 L0
    const content = extractUserQueryText(extractContentText(msg.content));
    if (content.trim()) return gateOversizeUser(content);
  }
  return null;
}

/**
 * L0 round gate: record once per agent turn, only on the round's final answer.
 *
 * A tool loop issues several model calls per turn; writing L0 on every call
 * re-records the same user text N times. The round is finished exactly when
 * the response carries no tool calls — the same `isFinalAnswer` rule the
 * skill lane uses for round-level triggering (normalize-conversation.ts).
 * `toolCallCountOverride` is the stream accumulator's count and is the
 * authority when streaming flattened the content blocks.
 *
 * Aux-classified / headless requests never record, independent of the round
 * check — explicit parity with the anthropic runner's `isMainDialog` gate,
 * so a write can never fire on an aux request even if client-nulling
 * changes later. Known tradeoff (see default adapter): a degenerate tiny
 * no-tools non-stream main turn from an unknown client would be skipped —
 * accepted, reversible.
 */
export function shouldRecordL0(args: {
  /** Protocol-specific full assistant message of this model call. */
  assistantMessage?: Record<string, unknown> | null;
  /** Stream accumulator tool-call count; authority when blocks were flattened. */
  toolCallCountOverride?: number;
  isAuxiliary?: boolean;
  headless?: boolean;
}): boolean {
  if (args.isAuxiliary || args.headless) return false;
  return isFinalAnswer(args.assistantMessage ?? null, args.toolCallCountOverride);
}

export async function recordTdaiTurn(client: TdaiClient, identity: TdaiIdentity | null, userMessage: TdaiMessage | null, assistantContent: string | null | undefined): Promise<void> {
  if (!identity || !userMessage) return;
  const messages: TdaiMessage[] = [userMessage];
  if (assistantContent?.trim()) {
    messages.push({ role: "assistant", content: assistantContent });
  }
  await client.addConversation(identity, messages);
}

function extractContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (!part || typeof part !== "object" || Array.isArray(part)) return "";
      const p = part as Record<string, unknown>;
      if (p.type !== "text" && p.type !== "input_text") return "";
      return typeof p.text === "string" ? p.text : "";
    }).filter(Boolean).join("\n");
  }
  return "";
}
