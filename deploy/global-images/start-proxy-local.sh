#!/usr/bin/env bash
# 单独拉起 LOCAL-lane proxy（tdai-proxy-local，端口 8097，上游 = 本机 oMLX）。
#
# 与 start-proxy.sh 的区别：上游是 100% 本地模型（oMLX :3123），永不经云。
# 服务所有 local lane：Larry 的本地引擎、Megan 的 local option、将来的
# embeddings 线。鉴权 / 注入 / 记忆捕获仍走同一个 memory-core —— 本地线上
# 的每一轮对话照常进 TAM，只是模型不出机器。
#
# 用法：./start-proxy-local.sh
# 需要 .env：PROXY_LOCAL_IMAGE / PROXY_LOCAL_PORT /
#   PROXY_LOCAL_UPSTREAM_URL / PROXY_LOCAL_UPSTREAM_API_KEY / PROXY_LOCAL_UPSTREAM_MODEL

set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./_lib.sh
source "$SCRIPT_DIR/_lib.sh"

load_env
require_vars \
  PROXY_LOCAL_IMAGE PROXY_LOCAL_PORT \
  PROXY_LOCAL_UPSTREAM_URL PROXY_LOCAL_UPSTREAM_API_KEY

MEMORY_CORE_GATEWAY_API_KEY="${MEMORY_CORE_GATEWAY_API_KEY:-local}"

CONTAINER=tdai-proxy-local
NETWORK=tdai-memory-stack

if ! $DOCKER network inspect "$NETWORK" >/dev/null 2>&1; then
  info "创建 docker 网络 $NETWORK"
  $DOCKER network create "$NETWORK" >/dev/null
fi

if ! $DOCKER ps --format '{{.Names}}' 2>/dev/null | grep -qx "tdai-memory-core"; then
  warn "memory-core 容器未运行，local proxy 的 auth / tdai memory / skill 注入将全部降级。"
fi

pull_image "$PROXY_LOCAL_IMAGE"
rm_container_if_exists "$CONTAINER"

# 与 start-proxy.sh 同理：上游只认 YAML，不认环境变量 → 生成最小 config 挂载。
# 注意 network-alias 必须不是 "proxy" —— 那是云上游实例（tdai-proxy）的名字。
CONFIG_DIR="${PROXY_LOCAL_CONFIG_DIR:-$SCRIPT_DIR/.proxy-config-local}"
mkdir -p "$CONFIG_DIR"
CONFIG_FILE="$CONFIG_DIR/config.yaml"

# local lane 默认全开：auth + tdai memory + sessionInit + sqlite storage。
# （本地线存在的意义就是捕获 + 召回；半开等于又一个记忆洞。）
PROXY_LOCAL_ENABLE_AUTH="${PROXY_LOCAL_ENABLE_AUTH:-1}"
PROXY_LOCAL_ENABLE_TDAI="${PROXY_LOCAL_ENABLE_TDAI:-1}"
PROXY_LOCAL_ENABLE_SESSION_INIT="${PROXY_LOCAL_ENABLE_SESSION_INIT:-1}"
PROXY_LOCAL_ENABLE_STORAGE="${PROXY_LOCAL_ENABLE_STORAGE:-1}"

bool() { [[ "$1" == "1" ]] && echo "true" || echo "false"; }

info "生成 local proxy config → $CONFIG_FILE (auth=$(bool $PROXY_LOCAL_ENABLE_AUTH) session-init=$(bool $PROXY_LOCAL_ENABLE_SESSION_INIT) tdai=$(bool $PROXY_LOCAL_ENABLE_TDAI))"
cat > "$CONFIG_FILE" <<YAML
# 由 start-proxy-local.sh 自动生成 —— 每次启动覆盖，请不要手动改。
# LOCAL lane: upstream = 本机 oMLX，流量永不出机器，捕获照常进 TAM。
server:
  host: 0.0.0.0
  port: 8096
  # 2026-11-24: raised from 600000 (10 min) — long GLM-5.4 thinking turns
  # were cut at 10 min by this deadline. Override in .env with
  # PROXY_FORWARD_TIMEOUT_MS.
  forwardTimeoutMs: ${PROXY_FORWARD_TIMEOUT_MS:-1800000}

upstream:
  url: "${PROXY_LOCAL_UPSTREAM_URL}"
  apiKey: "${PROXY_LOCAL_UPSTREAM_API_KEY}"

log:
  file: ""
  level: info
  backend: console

tdai:
  enabled: $(bool $PROXY_LOCAL_ENABLE_TDAI)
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

knowledge:
  enabled: $(bool $PROXY_LOCAL_ENABLE_TDAI)
  endpoint: "http://memory-core:8420"
  serviceToken: "${MEMORY_CORE_GATEWAY_API_KEY}"
  serviceId: default

auth:
  enabled: $(bool $PROXY_LOCAL_ENABLE_AUTH)
  url: "http://memory-core:8420"
  timeoutMs: 5000

sessionInit:
  enabled: $(bool $PROXY_LOCAL_ENABLE_SESSION_INIT)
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

# 2026-12-09 OpenCode leg: same as start-proxy.sh — empty url makes the usage
# reporter skip at source (proxy commit c5cb2b9); the factory placeholder otherwise
# fails on every call. Was a hand edit in the generated file until now.
creditReport:
  url: ""

injection:
  enabled: true
  injectors:
    - skill
    - knowledge
    - tdai-memory
  externalGatewayUrl: "http://127.0.0.1:${PROXY_LOCAL_PORT}"

redis:
  enabled: false

storage:
  enabled: $(bool $PROXY_LOCAL_ENABLE_STORAGE)
  backend: sqlite
  ttlDays: 7
YAML

info "启动 local proxy (image=$PROXY_LOCAL_IMAGE, port=$PROXY_LOCAL_PORT, upstream=$PROXY_LOCAL_UPSTREAM_URL)"
VOL_ARGS=()
if [[ "$PROXY_LOCAL_ENABLE_STORAGE" == "1" ]]; then
  $DOCKER volume create tdai-proxy-local-data >/dev/null 2>&1 || true
  VOL_ARGS=(-v tdai-proxy-local-data:/data/tdai-memory-proxy)
fi
# shellcheck disable=SC2068  # empty-array-safe expansion (macOS bash 3.2 + set -u)
# RATELIMIT_RETRY_MAX — same ladder as start-proxy.sh (2026-12-09); built-in is 3.
$DOCKER run -d --name "$CONTAINER" \
  --restart unless-stopped \
  --network "$NETWORK" \
  --network-alias proxy-local \
  --add-host=host.docker.internal:host-gateway \
  -p "127.0.0.1:${PROXY_LOCAL_PORT}:8096" \
  -e RATELIMIT_RETRY_MAX="${RATELIMIT_RETRY_MAX:-5}" \
  -v "$CONFIG_FILE:/data/config.yaml:ro" \
  ${VOL_ARGS[@]+"${VOL_ARGS[@]}"} \
  "$PROXY_LOCAL_IMAGE" >/dev/null

wait_healthy "$CONTAINER" 90
ok "local proxy 已启动 → http://localhost:${PROXY_LOCAL_PORT}/ (upstream: ${PROXY_LOCAL_UPSTREAM_URL})"
