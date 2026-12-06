#!/usr/bin/env bash
#
# scripts/dev-admin.sh —— 管理后台前端开发模式（webpack watch + 本地静态服务 + API 代理）
#
# 用途：改 admin/src/** 时热构建，页面通过 dev/serve.js 打开，
#       /admin/api/* 代理到真实后端（默认 http://127.0.0.1:8899）或 mock（--mock）。
#
# 用法：
#   bash scripts/dev-admin.sh                    # 真实后端 127.0.0.1:8899，前端 127.0.0.1:8902
#   bash scripts/dev-admin.sh --mock             # 用 admin/dev/mock-api.js 造数据（无需后端）
#   bash scripts/dev-admin.sh --api http://127.0.0.1:8901 --port 8903
#   bash scripts/dev-admin.sh --build            # 只做一次生产构建，然后退出
#
# 说明：
#   * admin 是独立工程（不在 npm workspaces 里），所以命令是 `npm --prefix admin run dev`。
#   * 默认端口 8902 而不是 8899：8899 通常被后端占用，避免"打开的是前端静态服务、
#     却以为连的是后端"。
#   * 真实后端模式下，登录用后端里真实的管理员账号；mock 模式的账号是
#     admin / Str0ng-Pass-123（见 admin/dev/mock-api.js）。
#   * SPA 的 base 是 /admin/，所以打开 http://127.0.0.1:<port>/admin（不是 /）。

set -u

SCRIPT_DIR="$(dirname "$0")"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$ROOT"

API="http://127.0.0.1:8899"
PORT_DEV="8902"
MODE="dev"

while [ $# -gt 0 ]; do
  case "$1" in
    --api) API="${2:-}"; shift 2 ;;
    --port) PORT_DEV="${2:-}"; shift 2 ;;
    --mock) API="http://127.0.0.1:8788"; shift ;;
    --build) MODE="build"; shift ;;
    -h|--help) sed -n '2,25p' "$0"; exit 0 ;;
    *) echo "[dev-admin] unknown arg: $1" >&2; exit 2 ;;
  esac
done

if [ ! -d admin ]; then
  echo "[dev-admin] 找不到 admin/ 目录（请在仓库根目录执行）" >&2
  exit 1
fi

# 选包管理器：优先 npm（与 Dockerfile/README 一致），没有就用 pnpm
if command -v npm >/dev/null 2>&1; then
  PKG="npm --prefix admin"
elif command -v pnpm >/dev/null 2>&1; then
  PKG="pnpm --dir admin"
else
  echo "[dev-admin] 需要 npm 或 pnpm" >&2
  exit 1
fi

if [ ! -d admin/node_modules ]; then
  echo "[dev-admin] 安装 admin 依赖（首次运行）..."
  $PKG install || { echo "[dev-admin] 依赖安装失败" >&2; exit 1; }
fi

if [ "$MODE" = "build" ]; then
  echo "[dev-admin] 生产构建 -> admin/dist"
  $PKG run build
  exit $?
fi

echo "[dev-admin] 前端      : http://127.0.0.1:${PORT_DEV}/admin"
echo "[dev-admin] API 代理  : ${API}"
if [ "$API" = "http://127.0.0.1:8788" ]; then
  echo "[dev-admin] 模式      : mock（账号 admin / Str0ng-Pass-123）"
else
  echo "[dev-admin] 模式      : 真实后端（登录用该后端的管理员账号）"
  echo "[dev-admin] 提示      : 后端需已启动；/admin/api/bootstrap 应返回 JSON"
fi
echo "[dev-admin] Ctrl-C 退出"

# PORT 给 dev/serve.js（静态服务端口）；ADMIN_API 给它要代理的后端。
# admin/dev/dev.js 会同时起 webpack --watch、mock-api(8788) 和 dev-serve。
PORT="$PORT_DEV" ADMIN_API="$API" $PKG run dev
