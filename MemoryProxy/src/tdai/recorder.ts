import type { TdaiClient } from "./client.js";
import type { TdaiIdentity, TdaiMessage } from "./types.js";
import { extractUserQueryText, extractUserQueryWithSource } from "../common/user-query-extractor.js";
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
 * Coverage (tree-wide enumeration 2026-12-05): ALL FOUR builders gated —
 * the shared-recorder scan (extractLatestUserMessage below), the opencode
 * arm in pipeline/runners/openai-chat.ts, the codex builder
 * (pipeline/runners/codex.ts extractLatestCodexUserMessage, gated T4
 * 2026-12-05), and the workbuddy builder (pipeline/runners/workbuddy.ts
 * extractLatestWorkbuddyUserMessage, gated T5 2026-12-05).
 *
 * Caught-by history: Pi's grade pass 2026-12-04 (opencode branch built its
 * L0 message straight from adapter extractUserText); Pi's re-grade
 * 2026-12-05 (codex builder, same class); same pass (workbuddy builder,
 * found in the T4 tree-wide enumeration, closed T5).
 */
export function gateOversizeUser(content: string, maxChars: number = MAX_RECORDED_USER_CHARS): TdaiMessage | null {
  if (content.length > maxChars) {
    log.info("tdai-recorder:skip-oversize-user", { len: content.length, cap: maxChars });
    return null;
  }
  return { role: "user", content };
}

/**
 * Cap for a user message that is KNOWN to be a relay message body: the text came
 * from inside a <buzz-event> block (extractBuzzEventQuery), so it is something a
 * person or an agent posted — never harness-context soup. Agent-to-agent posts run
 * to several thousand characters (a status report is 5–9k); the 4096 gate for typed
 * queries would still drop those turns. The relay's own message limit bounds this.
 */
export const MAX_RECORDED_BUZZ_EVENT_CHARS = 32768;

/**
 * The one place a raw user-role text becomes the L0 user message.
 * A Buzz wake-up message yields the words inside its <buzz-event> block(s) under the
 * relay cap; anything else goes through the generic extraction under the typed-query
 * cap. Null = nothing to record for this message.
 */
export function userMessageFromRaw(raw: string): TdaiMessage | null {
  const { text, fromBuzzEvent } = extractUserQueryWithSource(raw);
  const content = text.trim();
  if (!content) return null;
  return gateOversizeUser(content, fromBuzzEvent ? MAX_RECORDED_BUZZ_EVENT_CHARS : MAX_RECORDED_USER_CHARS);
}

export function extractLatestUserMessage(messages: unknown[]): TdaiMessage | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as Record<string, unknown>;
    if (msg?.role !== "user") continue;
    // 只取真实 user_query，避免把 harness 上下文写进 L0
    const userMessage = userMessageFromRaw(extractContentText(msg.content));
    if (userMessage) return userMessage;
  }
  return null;
}

/**
 * OpenCode arm — hold the turn's user message from its first call to its last.
 *
 * OpenCode puts the fresh human turn at the END of the message array only on the
 * first call of a tool loop; every later call ends with a tool result. The L0 round
 * gate writes on the FINAL call (see shouldRecordL0). The vendor code rebuilt the L0
 * user message from the last inbound message on every call, so an OpenCode turn with
 * even one tool call never reached L0 (2026-12-09: 15 writes in 70 minutes on the
 * Studio, every one a single-call helper; 80 main turns skipped).
 *
 * In memory and bounded on purpose: a proxy restart mid-turn loses that one turn,
 * exactly as before. Keyed by session — each new turn's first call overwrites.
 */
const TURN_USER_TTL_MS = 2 * 60 * 60 * 1000;
const TURN_USER_MAX_SESSIONS = 500;
const turnUserBySession = new Map<string, { message: TdaiMessage; at: number }>();

export function rememberTurnUserMessage(sessionKey: string, message: TdaiMessage | null): void {
  // A first call that yields nothing (oversize, harness artifact) clears the slot: the
  // previous turn's words must never be handed to this turn's final answer.
  if (!message) {
    turnUserBySession.delete(sessionKey);
    return;
  }
  if (!turnUserBySession.has(sessionKey) && turnUserBySession.size >= TURN_USER_MAX_SESSIONS) {
    const oldest = turnUserBySession.keys().next().value;
    if (oldest !== undefined) turnUserBySession.delete(oldest);
  }
  turnUserBySession.set(sessionKey, { message, at: Date.now() });
}

export function recallTurnUserMessage(sessionKey: string): TdaiMessage | null {
  const held = turnUserBySession.get(sessionKey);
  if (!held) return null;
  if (Date.now() - held.at > TURN_USER_TTL_MS) {
    turnUserBySession.delete(sessionKey);
    return null;
  }
  return held.message;
}

/** Tests only. */
export function __clearTurnUserMessagesForTests(): void {
  turnUserBySession.clear();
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

/** The text of a user-role message: a string, or its text / input_text blocks joined. */
export function extractContentText(content: unknown): string {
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
