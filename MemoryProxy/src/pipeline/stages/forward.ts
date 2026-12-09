/**
 * stages/forward.ts — 转发 + retry stage (Phase 4)。
 *
 * 提取自 handler.ts + anthropic 的 forwardWithRetry (含 retryTarget 分支) /
 * codex + wb 的单次 fetch (无 retry)。
 *
 * blueprint §3.1 中风险: anthropic retry 时需 sanitizeForRetry(body); openai retry
 * 直接 `{...originalBody, model: retryTarget.model}`。本 stage 通过
 * protocol.sanitizeForRetry?.() 可选钩子支持两种姿势。
 *
 * codex/wb 的 stageGates.forwardRetry=false + forwardTimeout=false → 走单次
 * fetch 无超时 (与老 codex/wb 100% 等价; Phase 5 opt-in 修 bug B9)。
 */

import type { ForwardTarget } from "../../guard-adapter.js";
import type { ProtocolStrategy } from "../strategies/protocol/types.js";

export interface ForwardStageInput {
  target: ForwardTarget;
  protocol: ProtocolStrategy;
  upstreamUrl: string;
  upstreamHeaders: Record<string, string>;
  upstreamBody: unknown;
  originalBody: Record<string, unknown>;
  /** 0 = 无超时; 走 forwardTimeout gate 时由 caller 传 config.server.forwardTimeoutMs, 关时传 0 */
  forwardTimeoutMs: number;
  /** stageGates.forwardRetry=false 时传 false, 老 codex/wb 行为 */
  retryEnabled: boolean;
}

export interface ForwardStageResult {
  response: Response;
  retried: boolean;
}

export async function stageForward(input: ForwardStageInput): Promise<ForwardStageResult> {
  const primaryResp = await fetchWithRateLimitRetry(
    input.upstreamUrl,
    input.upstreamHeaders,
    input.upstreamBody,
    input.forwardTimeoutMs,
  );

  // retry gate — 只在 retryTarget 存在 + 4xx + retryEnabled 时触发
  if (
    input.retryEnabled
    && input.target.retryTarget
    && primaryResp.status >= 400
    && primaryResp.status < 500
  ) {
    const retryTarget = input.target.retryTarget;
    // retry body: openai = {...orig, model:retryTarget.model}; anthropic 额外走 sanitizeForRetry
    let retryBody: Record<string, unknown> = { ...input.originalBody, model: retryTarget.model };
    if (input.protocol.sanitizeForRetry) {
      retryBody = input.protocol.sanitizeForRetry(retryBody);
    }
    try {
      const retryResp = await fetchWithOptionalTimeout(
        retryTarget.url,
        // retry headers 走 target.authHeaders (含协议特化), 复用主 headers 里的 content-type 等
        { ...input.upstreamHeaders, ...(retryTarget.authHeaders ?? {}) },
        retryBody,
        input.forwardTimeoutMs,
      );
      return { response: retryResp, retried: true };
    } catch (err) {
      console.warn(`[stage-forward] retry failed: ${(err as Error).message}`);
      return { response: primaryResp, retried: false };
    }
  }

  return { response: primaryResp, retried: false };
}

async function fetchWithOptionalTimeout(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  timeoutMs: number,
): Promise<Response> {
  const init: RequestInit = {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  };
  if (timeoutMs > 0) {
    init.signal = AbortSignal.timeout(timeoutMs);
  }
  return fetch(url, init);
}

/** exported for stages that bypass stageForward (forward-with-retry.ts) */
export { fetchWithRateLimitRetry };

// ── 429 burst-limit retry (2026-12-08, z.ai coding-plan RPM bursts) ─────────
// The single shared upstream key hits z.ai's per-minute request throttle
// (error code "1302") whenever several agents fire concurrently. Clients
// received hard 429s and their sessions died. This wrapper retries the SAME
// target with backoff so queued requests wait out the minute instead of
// failing. Plan-expiry errors (code "1309") are NOT retried — they can never
// succeed. Disable with env RATELIMIT_RETRY_MAX=0.
const RATE_LIMIT_RETRIES: number = (() => {
  const v = Number(process.env.RATELIMIT_RETRY_MAX);
  return Number.isFinite(v) && v >= 0 ? v : 3;
})();
const RATE_LIMIT_BACKOFF_MS = [2000, 5000, 10000, 20000, 30000];

/** Consume the 429 body to classify it; remembers the text so the response
 *  can be rebuilt if we stop retrying (fetch bodies are single-use). */
async function classifyRateLimit(resp: Response): Promise<{ retryable: boolean; bodyText: string }> {
  let bodyText = "";
  try {
    bodyText = await resp.text();
  } catch {
    bodyText = "";
  }
  let code: string | undefined;
  try {
    code = JSON.parse(bodyText)?.error?.code;
  } catch {
    // non-JSON body — treat any bare 429 as retryable
  }
  return { retryable: code !== "1309", bodyText };
}

function rebuildResponse(resp: Response, bodyText: string): Response {
  const h = new Headers(resp.headers);
  h.delete("content-length");
  return new Response(bodyText, {
    status: resp.status,
    statusText: resp.statusText,
    headers: h,
  });
}

async function fetchWithRateLimitRetry(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  timeoutMs: number,
): Promise<Response> {
  let resp = await fetchWithOptionalTimeout(url, headers, body, timeoutMs);
  if (resp.status !== 429) return resp;

  let attempt = 0;
  let lastBodyText: string | undefined;
  while (resp.status === 429 && attempt < RATE_LIMIT_RETRIES) {
    const { retryable, bodyText } = await classifyRateLimit(resp);
    lastBodyText = bodyText;
    if (!retryable) break; // e.g. 1309 plan expired — retrying cannot succeed
    const ra = Number(resp.headers?.get("retry-after"));
    const delay =
      Number.isFinite(ra) && ra > 0
        ? ra * 1000
        : RATE_LIMIT_BACKOFF_MS[Math.min(attempt, RATE_LIMIT_BACKOFF_MS.length - 1)];
    console.warn(
      `[stage-forward] 429 rate-limit burst — retry ${attempt + 1}/${RATE_LIMIT_RETRIES} in ${delay}ms`,
    );
    await new Promise((r) => setTimeout(r, delay));
    resp = await fetchWithOptionalTimeout(url, headers, body, timeoutMs);
    attempt += 1;
  }
  // body was consumed by classification — rebuild before handing upstream/downstream
  if (lastBodyText !== undefined && resp.status === 429) {
    resp = rebuildResponse(resp, lastBodyText);
  }
  return resp;
}
