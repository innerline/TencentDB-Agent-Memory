#!/usr/bin/env bash
# 单独拉起 proxy（context-proxy，端口 8096）。
#
# proxy 的转发上游走 PROXY_UPSTREAM_URL（与 memory 组的 MEMORY_LLM_* 独立）。
# proxy 会调 memory:8420 做鉴权 / skill / tdai memory 注入；调 memory-hub:8125
# 做 sessionInit control plane。可以单跑 proxy 但相关能力会降级 / 关闭。
#
# 用法：
#   ./start-proxy.sh
#
# 需要以下 proxy 组参数（写在 .env）：
#   PROXY_UPSTREAM_URL / PROXY_UPSTREAM_API_KEY / PROXY_UPSTREAM_MODEL

set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./_lib.sh
source "$SCRIPT_DIR/_lib.sh"

load_env
require_vars \
  PROXY_IMAGE PROXY_PORT \
  PROXY_UPSTREAM_URL PROXY_UPSTREAM_API_KEY PROXY_UPSTREAM_MODEL

# 与 memory-core 保持一致的 gateway 内部凭据（默认 local，仅本地体验）
MEMORY_CORE_GATEWAY_API_KEY="${MEMORY_CORE_GATEWAY_API_KEY:-local}"

CONTAINER=tdai-proxy
NETWORK=tdai-memory-stack

if ! $DOCKER network inspect "$NETWORK" >/dev/null 2>&1; then
  info "创建 docker 网络 $NETWORK"
  $DOCKER network create "$NETWORK" >/dev/null
fi

# 依赖检查（不阻塞，仅提醒）
if ! $DOCKER ps --format '{{.Names}}' 2>/dev/null | grep -qx "tdai-memory-core"; then
  warn "memory-core 容器未运行，proxy 的 auth / tdai memory / skill 注入将全部降级。"
fi
if ! $DOCKER ps --format '{{.Names}}' 2>/dev/null | grep -qx "tdai-memory-hub"; then
  warn "memory-hub 容器未运行，proxy 的 sessionInit control plane 不可达。"
fi

pull_image "$PROXY_IMAGE"
rm_container_if_exists "$CONTAINER"

# proxy 只从 YAML 读上游 URL / API key（不认 PROXY_UPSTREAM_URL 环境变量），
# 所以我们从 .env 生成一个最小 config.yaml 挂到容器 /data/config.yaml。
# 容器 CMD 已经是 [--config /data/config.yaml]。
CONFIG_DIR="${PROXY_CONFIG_DIR:-$SCRIPT_DIR/.proxy-config}"
mkdir -p "$CONFIG_DIR"
CONFIG_FILE="$CONFIG_DIR/config.yaml"

# ── 三大能力开关（默认最小可用；打开时自动串联依赖）──
# PROXY_ENABLE_AUTH        : 客户端凭 x-tdai-user-key 走内核 auth/verify → user_id
# PROXY_ENABLE_SESSION_INIT: 首轮弹表单选 team/agent/task；依赖 auth+tdai
# PROXY_ENABLE_TDAI        : L2/L3 记忆注入 + L1 召回；依赖 memory-core
#
# 便捷开关 PROXY_FULL_STACK=1 一键把三个都开。
if [[ "${PROXY_FULL_STACK:-0}" == "1" ]]; then
  PROXY_ENABLE_AUTH=1
  PROXY_ENABLE_TDAI=1
  PROXY_ENABLE_SESSION_INIT=1
fi
PROXY_ENABLE_AUTH="${PROXY_ENABLE_AUTH:-0}"
PROXY_ENABLE_TDAI="${PROXY_ENABLE_TDAI:-0}"
PROXY_ENABLE_SESSION_INIT="${PROXY_ENABLE_SESSION_INIT:-0}"
# PROXY_ENABLE_STORAGE       : injection/skill/binding state persists in ProxyStorage
#                              (sqlite) instead of the ephemeral in-process fallback
#                              (redis disabled in this deployment). 2026-11-23 OpenCode
#                              leg — Pi's audit: "the memory proxy is not keeping turns."
#                              Data rides the named volume tdai-proxy-data, so it
#                              survives container recreation (start-proxy recreates).
PROXY_ENABLE_STORAGE="${PROXY_ENABLE_STORAGE:-0}"

# sessionInit 依赖 auth 拿 user_id；开 sessionInit 时自动补 auth
if [[ "$PROXY_ENABLE_SESSION_INIT" == "1" && "$PROXY_ENABLE_AUTH" != "1" ]]; then
  warn "PROXY_ENABLE_SESSION_INIT=1 需要 auth；自动打开 PROXY_ENABLE_AUTH"
  PROXY_ENABLE_AUTH=1
fi

bool() { [[ "$1" == "1" ]] && echo "true" || echo "false"; }

# ── 2026-12-09 OpenCode leg: per-agent upstream lanes (restart-survivable) ──
# Any PROXY_AGENT_<NAME>_URL / PROXY_AGENT_<NAME>_API_KEY pair in .env becomes an
# upstream.agents.<lowercase-name> entry. The proxy picks the lane from the URL
# path prefix (/​<agent>/default/v1 → resolve-target-full.ts agentFromPath), so a
# lane added here survives container recreation. Without this block a restart
# regenerated config.yaml from .env alone and silently DROPPED every per-agent
# key split (that is exactly how the 2026-12-09 night lanes existed only as a
# hand edit). Values must not contain '$' (unquoted heredoc expansion).
AGENTS_YAML=""
for _kvar in $(env | LC_ALL=C sort | sed -n 's/^\(PROXY_AGENT_[A-Z0-9_]*_API_KEY\)=.*/\1/p'); do
  _uvar="${_kvar%_API_KEY}_URL"
  _name="$(printf '%s' "${_kvar#PROXY_AGENT_}" | sed 's/_API_KEY$//' | tr 'A-Z' 'a-z')"
  _uval="${!_uvar:-}"
  _kval="${!_kvar:-}"
  [[ -z "$_uval" ]] && _uval="$PROXY_UPSTREAM_URL"
  AGENTS_YAML="${AGENTS_YAML}    ${_name}:
      url: \"${_uval}\"
      apiKey: \"${_kval}\"
"
done
[[ -n "$AGENTS_YAML" ]] && AGENTS_YAML="  agents:
${AGENTS_YAML}"

info "生成 proxy config → $CONFIG_FILE  (auth=$(bool $PROXY_ENABLE_AUTH) session-init=$(bool $PROXY_ENABLE_SESSION_INIT) tdai=$(bool $PROXY_ENABLE_TDAI))"
cat > "$CONFIG_FILE" <<YAML
# 由 start-proxy.sh 自动生成 —— 每次启动覆盖，请不要手动改。
server:
  host: 0.0.0.0
  port: 8096
  # 2026-11-24: raised from 600000 (10 min) — a GLM-5.4 planning turn thinks
  # 10–13 min and was cut every time it crossed this proxy (DOMException
  # [TimeoutError], 17 hits in two days). Override in .env with
  # PROXY_FORWARD_TIMEOUT_MS.
  forwardTimeoutMs: ${PROXY_FORWARD_TIMEOUT_MS:-1800000}

upstream:
  url: "${PROXY_UPSTREAM_URL}"
  apiKey: "${PROXY_UPSTREAM_API_KEY}"
${AGENTS_YAML}

log:
  file: ""
  level: info
  backend: console

# tdai 内核对接（用于 injection / skill / auth 拉取）
tdai:
  enabled: $(bool $PROXY_ENABLE_TDAI)
  endpoint: "http://memory-core:8420"
  apiKey: "${MEMORY_CORE_GATEWAY_API_KEY}"
  serviceId: default
  memory:
    enabled: true
    inject: true
    writeL0: true
    recallL1: true
    injectL2L3: true

skill:
  endpoint: "http://memory-core:8420"
  serviceToken: "${MEMORY_CORE_GATEWAY_API_KEY}"

# knowledge 注入器的注册门槛（shouldRegisterKnowledgeInjector）：
# injectors 含 knowledge + knowledge.enabled + knowledge.serviceToken 三者同时满足。
# 缺了这一段时注入器静默不注册，<knowledge_tools> 永远不会出现。
knowledge:
  enabled: $(bool $PROXY_ENABLE_TDAI)
  endpoint: "http://memory-core:8420"
  serviceToken: "${MEMORY_CORE_GATEWAY_API_KEY}"
  serviceId: default

auth:
  enabled: $(bool $PROXY_ENABLE_AUTH)
  url: "http://memory-core:8420"
  timeoutMs: 5000

sessionInit:
  enabled: $(bool $PROXY_ENABLE_SESSION_INIT)
  maxRetries: 3
  injectAgentContext: true
  injectTaskContext: true
  headerAutoSelect:
    enabled: true
    teamHeader: "x-team-id"
    agentHeader: "x-agent-id"
    taskHeader: "x-task-id"
    onMismatch: "form"

costGuard:
  enabled: false

# 2026-12-09 OpenCode leg: the vendor usage report has no home in this deployment.
# An empty url makes the reporter skip at source (proxy commit c5cb2b9). Without
# this block the image's factory placeholder is used and EVERY call logs a failed
# report (591 in 4 h on Dec 8; again after the 2026-12-09 01:1xZ regeneration —
# the earlier fix was a hand edit this generator overwrote).
creditReport:
  url: ""

# 打开 skill + knowledge + tdai-memory 三个注入器；
# knowledge 依赖 memory-hub 起来，否则 hook 内部会降级为空块。
injection:
  enabled: true
  injectors:
    - skill
    - knowledge
    - tdai-memory
  # 下发到 <skill_tools>/<tdai_memory_tools> 的网关地址。未配（或空）时 fallback
  # 为容器自身 host:port —— 仅单节点/本地开发可用；多节点必须显式配置。
  # 由 .env 的 PROXY_EXTERNAL_GATEWAY_URL 驱动（2026-11-06 OpenCode leg）。
  externalGatewayUrl: "${PROXY_EXTERNAL_GATEWAY_URL:-}"

redis:
  enabled: false

# 注入/Skill/binding 状态的持久存储（enabled=false 时完全不读 backend，
# 行为与迁移前一致）。本部署 redis.enabled=false，关闭 storage 时这些
# 状态只活在进程内存里 —— 容器一重建就丢（2026-11-23 Pi audit 结论）。
storage:
  enabled: $(bool $PROXY_ENABLE_STORAGE)
  backend: sqlite
  ttlDays: 7
YAML

info "启动 proxy (image=$PROXY_IMAGE, port=$PROXY_PORT)"
VOL_ARGS=()
if [[ "$PROXY_ENABLE_STORAGE" == "1" ]]; then
  $DOCKER volume create tdai-proxy-data >/dev/null 2>&1 || true
  VOL_ARGS=(-v tdai-proxy-data:/data/tdai-memory-proxy)
fi
# shellcheck disable=SC2068  # empty-array-safe expansion (macOS bash 3.2 + set -u)
# RATELIMIT_RETRY_MAX — the 429 burst backoff ladder (proxy commit 7aeabcc). The proxy
# reads it from the container env at start; built-in default is 3 (~17 s of coverage).
# 5 was the value verified live on Dec 8 (~70 s). Passed here so a restart can never
# fall back to 3 again (it did at the 2026-12-09 01:10Z restart).
$DOCKER run -d --name "$CONTAINER" \
  --restart unless-stopped \
  --network "$NETWORK" \
  --network-alias proxy \
  --add-host=host.docker.internal:host-gateway \
  -p "127.0.0.1:${PROXY_PORT}:8096" \
  -e RATELIMIT_RETRY_MAX="${RATELIMIT_RETRY_MAX:-5}" \
  -v "$CONFIG_FILE:/data/config.yaml:ro" \
  ${VOL_ARGS[@]+"${VOL_ARGS[@]}"} \
  "$PROXY_IMAGE" >/dev/null

wait_healthy "$CONTAINER" 90
ok "proxy 已启动 → http://localhost:${PROXY_PORT}/"
ok "  用法：把 coding agent 的 API base 指向 http://localhost:${PROXY_PORT}"
