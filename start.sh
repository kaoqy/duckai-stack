#!/usr/bin/env bash
#
# start.sh —— 同时拉起 captcha 求解服务与 duck-main，并负责进程生命周期。
#
# 容器内：tini(PID 1) → 本脚本 → { node captcha/server.js, node duck-main/server.js }
# 裸机：  bash start.sh  同样可用（不用 Docker 的部署方式必须保留，需求 §6）
#
# 为什么重写（旧版的问题）：
#   1. 旧版 `trap cleanup INT TERM EXIT` + `set -e`：任一子进程退出后脚本直接走到
#      EXIT trap，但 trap 里 `kill`/`wait` 的失败会因 `set -e` 提前中断清理，
#      结果只杀掉一个进程，另一个变成孤儿继续占端口（"子进程退出会留下另一个"）。
#   2. 旧版没有等子进程真正退出就返回；容器里 PID 1 立刻退出 → 内核强杀剩下的进程，
#      来不及 flush SQLite，统计/日志可能丢。
#   3. 旧版用 `wait -n`（bash 4.3+ 才有），macOS 自带 bash 3.2 上会直接报错。
#
# 本版行为（可验证的约定）：
#   * 任一子进程意外退出 → 立刻给另一个发 SIGTERM → 最多等 SHUTDOWN_GRACE_S 秒
#     → 仍在就 SIGKILL → 回收 → 以**退出进程的退出码**结束（非 0 表示异常）。
#   * 本脚本收到 SIGTERM/SIGINT → 给两个子进程发 SIGTERM → 同上等待/强杀 →
#     干净退出（SIGTERM: 0；SIGINT: 130），不会留下任何子进程。
#   * duck-main 自己的优雅退出（/readyz 503 → 等在飞 ≤30s → flush DB）在收到
#     SIGTERM 后触发，所以等待窗口必须 > SHUTDOWN_DRAIN_MS（默认 30s）。
#   * Ctrl-C（SIGINT）同样会清理两个进程。
#
# 环境变量（都可不设）：
#   SHUTDOWN_GRACE_S   本脚本等待子进程退出的秒数，默认 40（compose stop_grace_period=45s）
#   CAPTCHA_ENABLED    0 = 不启动 captcha（无 Python 依赖时联调用），默认 1
#   SKIP_DEPS_INSTALL  1 = 不做任何联网安装（镜像内固定为 1）
#   CAPTCHA_HOST/PORT  captcha 监听地址/端口，默认 127.0.0.1:9977（只回环，不对外）
#   PYTHON             跑 captcha 的 Python 解释器，默认 python3（镜像里是 /opt/venv/bin/python）
#   HOST / PORT        duck-main 监听地址/端口，默认 127.0.0.1:8899

set -u

SCRIPT_DIR="$(dirname "$0")"
ROOT="$(cd "$SCRIPT_DIR" && pwd)"
cd "$ROOT"

log() { printf '[start] %s\n' "$*"; }
warn() { printf '[start] WARNING: %s\n' "$*" >&2; }

# ---------------------------------------------------------------------------
# 0) 配置
# ---------------------------------------------------------------------------
# 本地 .env（容器里由 compose 注入环境变量，通常没有这个文件）。
# 只补空值，不覆盖已显式导出的变量。
if [ -f .env ]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
  log "loaded .env"
fi

SHUTDOWN_GRACE_S="${SHUTDOWN_GRACE_S:-40}"
CAPTCHA_ENABLED="${CAPTCHA_ENABLED:-1}"
SKIP_DEPS_INSTALL="${SKIP_DEPS_INSTALL:-0}"
CAPTCHA_HOST="${CAPTCHA_HOST:-127.0.0.1}"
CAPTCHA_PORT="${CAPTCHA_PORT:-9977}"
APP_HOST="${HOST:-127.0.0.1}"
APP_PORT="${PORT:-8899}"
PYTHON_BIN="${PYTHON:-python3}"

case "$SHUTDOWN_GRACE_S" in
  ''|*[!0-9]*) warn "SHUTDOWN_GRACE_S='$SHUTDOWN_GRACE_S' 非法，回退 40"; SHUTDOWN_GRACE_S=40 ;;
esac

mkdir -p logs

# ---------------------------------------------------------------------------
# 1) 依赖检查（镜像内依赖已烘好，SKIP_DEPS_INSTALL=1 时全部跳过）
# ---------------------------------------------------------------------------
if [ "$SKIP_DEPS_INSTALL" != "1" ]; then
  if [ ! -d node_modules/express ]; then
    if command -v npm >/dev/null 2>&1; then
      log "installing node dependencies (npm install)..."
      npm install || { warn "npm install 失败"; exit 1; }
    elif command -v pnpm >/dev/null 2>&1; then
      log "installing node dependencies (pnpm install)..."
      pnpm install || { warn "pnpm install 失败"; exit 1; }
    else
      warn "node_modules 缺失且找不到 npm/pnpm；请先安装依赖（参考 README）"
      exit 1
    fi
  fi
else
  [ -d node_modules/express ] || warn "SKIP_DEPS_INSTALL=1 但 node_modules/express 不存在，duck-main 可能启动失败"
fi

# captcha 的 Python 依赖：只在真的要起 captcha 时检查
if [ "$CAPTCHA_ENABLED" = "1" ] && [ "$SKIP_DEPS_INSTALL" != "1" ]; then
  if command -v "$PYTHON_BIN" >/dev/null 2>&1; then
    if ! "$PYTHON_BIN" -c 'import numpy, onnxruntime, PIL' >/dev/null 2>&1; then
      log "installing python dependencies for captcha solver..."
      "$PYTHON_BIN" -m pip install -r captcha/requirements.txt \
        || warn "python 依赖安装失败；captcha 可能不可用（/readyz 会 503，可用 READY_REQUIRE_CAPTCHA=0 临时放宽）"
    fi
  else
    warn "找不到 $PYTHON_BIN；captcha 将无法工作（可用 CAPTCHA_ENABLED=0 明确关掉）"
  fi
fi

# ---------------------------------------------------------------------------
# 2) 子进程管理
# ---------------------------------------------------------------------------
CAP_PID=""
MAIN_PID=""
STOPPING=0

# 子进程存活判断：优先 bash 内建 job 表（jobs -pr 只列运行中的作业，
# 已退出但未被 wait 回收的也不会被当成"活着"）。这比 kill -0 可靠：
# kill -0 对僵尸进程仍然成功，会把"已退出"误判为"还在跑"。
# 极简 shell 可能没有 jobs，这时回退 kill -0（僵尸判定变弱，但不会误判"还活着"为死）。
HAVE_JOBS=0
if ( set +u; sleep 0.05 & jobs -pr ) 2>/dev/null | grep -q .; then
  HAVE_JOBS=1
fi

child_alive() {
  local pid="$1"
  [ -n "$pid" ] || return 1
  if [ "$HAVE_JOBS" = "1" ]; then
    jobs -pr 2>/dev/null | grep -qx "$pid"
  else
    kill -0 "$pid" 2>/dev/null
  fi
}

# 是否有 `wait -n`（bash ≥ 4.3）。没有就用轮询，保证 macOS bash 3.2 也能跑。
have_wait_n() {
  ( set +u; sleep 0.01 & wait -n ) >/dev/null 2>&1
}

# 给子进程发信号（忽略"已经没了"的错误）
signal_child() {
  local sig="$1" pid="$2"
  [ -n "$pid" ] || return 0
  kill -"$sig" "$pid" 2>/dev/null || true
}

# 等两个子进程都退出，最多 $SHUTDOWN_GRACE_S 秒；超时则 SIGKILL。
wait_children_gone() {
  local waited=0
  local half_steps=$(( SHUTDOWN_GRACE_S * 2 ))
  while [ "$waited" -lt "$half_steps" ]; do
    if ! child_alive "$CAP_PID" && ! child_alive "$MAIN_PID"; then
      return 0
    fi
    sleep 0.5
    waited=$(( waited + 1 ))
  done
  warn "子进程在 ${SHUTDOWN_GRACE_S}s 内未退出，发送 SIGKILL"
  signal_child KILL "$CAP_PID"
  signal_child KILL "$MAIN_PID"
  return 0
}

# 统一清理：TERM → 等 → KILL → 回收。绝不留下任何子进程。
shutdown_children() {
  if [ "$STOPPING" = "1" ]; then
    return 0
  fi
  STOPPING=1
  log "shutting down (captcha pid=${CAP_PID:-none}, duck-main pid=${MAIN_PID:-none})"
  signal_child TERM "$CAP_PID"
  signal_child TERM "$MAIN_PID"
  wait_children_gone
  # 回收僵尸，避免留下 <defunct>（容器里 tini 也会兜底）。
  if [ -n "$CAP_PID" ]; then wait "$CAP_PID" 2>/dev/null || true; fi
  if [ -n "$MAIN_PID" ]; then wait "$MAIN_PID" 2>/dev/null || true; fi
  log "all child processes stopped"
}

on_signal() {
  local sig="$1" code="$2"
  trap - TERM INT HUP   # 清理过程中不再被重复信号打断
  log "received SIG$sig"
  shutdown_children
  exit "$code"
}

trap 'on_signal TERM 0' TERM
trap 'on_signal INT 130' INT
trap 'on_signal HUP 0' HUP

# ---------------------------------------------------------------------------
# 3) 启动子进程
# ---------------------------------------------------------------------------
if [ "$CAPTCHA_ENABLED" = "1" ]; then
  log "captcha solver -> http://${CAPTCHA_HOST}:${CAPTCHA_PORT} (python: ${PYTHON_BIN})"
  HOST="$CAPTCHA_HOST" PORT="$CAPTCHA_PORT" PYTHON="$PYTHON_BIN" \
    node captcha/server.js &
  CAP_PID=$!
else
  log "CAPTCHA_ENABLED=0：不启动 captcha（请确认上游仍需验证码时的行为）"
fi

log "duck-main -> http://${APP_HOST}:${APP_PORT}"
node duck-main/server.js &
MAIN_PID=$!

if [ "$APP_HOST" != "127.0.0.1" ] && [ "$APP_HOST" != "localhost" ]; then
  log "NOTE: 监听 ${APP_HOST}（非回环）；所有 /v1 请求仍然强制 API Key"
fi

# ---------------------------------------------------------------------------
# 4) 监控：任一子进程退出 → 清理另一个 → 以其退出码退出
# ---------------------------------------------------------------------------
EXIT_CODE=0
EXITED_NAME=""

if have_wait_n; then
  log "monitor mode: wait -n"
  # wait -n 会被信号 trap 打断（此时 STOPPING=1，直接退出）。
  wait -n
  RC=$?   # wait -n 返回"先退出的那个子进程"的退出码
  if [ "$STOPPING" = "1" ]; then
    exit 0
  fi
  # CAPTCHA_ENABLED=0 时 CAP_PID 为空，不能把它当成"captcha 退出了"。
  # 注意：退出的那个已经被 wait -n 回收，再 wait 它只会得到 127，
  # 所以这里只用于确认"是哪一个"，退出码仍用上面的 RC。
  if [ -n "$CAP_PID" ] && ! child_alive "$CAP_PID"; then
    EXITED_NAME="captcha"; wait "$CAP_PID" 2>/dev/null || true; CAP_PID=""
  else
    EXITED_NAME="duck-main"; wait "$MAIN_PID" 2>/dev/null || true; MAIN_PID=""
  fi
  EXIT_CODE=$RC
else
  log "monitor mode: polling (bash 无 wait -n)"
  while :; do
    if [ -n "$CAP_PID" ] && ! child_alive "$CAP_PID"; then
      wait "$CAP_PID" 2>/dev/null; EXIT_CODE=$?; EXITED_NAME="captcha"; CAP_PID=""
      break
    fi
    if ! child_alive "$MAIN_PID"; then
      wait "$MAIN_PID" 2>/dev/null; EXIT_CODE=$?; EXITED_NAME="duck-main"; MAIN_PID=""
      break
    fi
    sleep 0.5
  done
  if [ "$STOPPING" = "1" ]; then
    exit 0
  fi
fi

if [ -n "$EXITED_NAME" ]; then
  if [ "$EXIT_CODE" -le 128 ] || [ "$EXIT_CODE" -eq 143 ] || [ "$EXIT_CODE" -eq 130 ]; then
    warn "$EXITED_NAME 退出（code=$EXIT_CODE），正在停止其余进程"
  else
    warn "$EXITED_NAME 异常退出（code=$EXIT_CODE），正在停止其余进程"
  fi
fi

# 关键：另一个进程必须被显式终止并等待，否则容器里会残留进程/占着端口。
shutdown_children
exit "$EXIT_CODE"
