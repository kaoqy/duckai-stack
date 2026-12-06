#!/usr/bin/env bash
# 下载验证码求解需要的 ONNX 模型（14MB，仓库里不跟踪，避免把二进制塞进 git）。
#
#   bash scripts/fetch-captcha-model.sh                    # 从默认地址下载
#   bash scripts/fetch-captcha-model.sh https://your/url   # 自定义地址
#   bash scripts/fetch-captcha-model.sh --check            # 只检查是否已有
#
# 说明：
#   - Docker 构建会自动下载（Dockerfile stage 0），**只在裸机/离线部署时才需要手动跑**；
#   - 模型放到 captcha/mobilenetv2-7.onnx（captcha/duck_check.py 的默认路径）；
#   - 已有且非空时默认跳过，--force 强制覆盖。

set -u

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
TARGET="$ROOT/captcha/mobilenetv2-7.onnx"
DEFAULT_URL="https://raw.githubusercontent.com/NyaNexNah/duckai-stack/main/captcha/mobilenetv2-7.onnx"
MIN_BYTES=1000000

URL="$DEFAULT_URL"
FORCE=0
CHECK_ONLY=0
for arg in "$@"; do
  case "$arg" in
    --check) CHECK_ONLY=1 ;;
    --force) FORCE=1 ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    http://*|https://*) URL="$arg" ;;
    *) echo "未知参数: $arg" >&2; exit 2 ;;
  esac
done

size_of() {
  if [ -f "$1" ]; then wc -c < "$1" | tr -d ' '; else echo 0; fi
}

CURRENT="$(size_of "$TARGET")"
if [ "$CURRENT" -ge "$MIN_BYTES" ] && [ "$FORCE" != "1" ]; then
  echo "[model] 已存在 ${CURRENT} 字节，跳过（--force 可强制覆盖）"
  exit 0
fi

if [ "$CHECK_ONLY" = "1" ]; then
  if [ "$CURRENT" -ge "$MIN_BYTES" ]; then
    echo "[model] OK ${CURRENT} 字节"
    exit 0
  fi
  echo "[model] 缺失（当前 ${CURRENT} 字节）" >&2
  exit 1
fi

if command -v curl >/dev/null 2>&1; then
  echo "[model] 下载 $URL"
  curl -fL --retry 3 --retry-delay 2 -o "$TARGET.part" "$URL" || { echo "[model] 下载失败" >&2; rm -f "$TARGET.part"; exit 1; }
elif command -v wget >/dev/null 2>&1; then
  echo "[model] 下载（wget） $URL"
  wget -O "$TARGET.part" "$URL" || { echo "[model] 下载失败" >&2; rm -f "$TARGET.part"; exit 1; }
else
  echo "[model] 找不到 curl/wget" >&2
  exit 1
fi

GOT="$(size_of "$TARGET.part")"
if [ "$GOT" -lt "$MIN_BYTES" ]; then
  echo "[model] 下载内容过小（${GOT} 字节），可能不是模型文件" >&2
  rm -f "$TARGET.part"
  exit 1
fi
mv "$TARGET.part" "$TARGET"
echo "[model] 完成：$TARGET（${GOT} 字节）"
