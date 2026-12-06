#!/usr/bin/env bash
# scripts/loadtest-upstream-fault.sh
#
# 场景三：上游整体故障 / captcha 挂掉时的行为验收（对应提示词 §2.11 第三条）。
#
# 期望结果：请求**快速失败**（503 ERR_CIRCUIT_OPEN / ERR_NOT_READY / 502 ERR_UPSTREAM，
# 队列满时才允许 429），不堆积、不 OOM、不出现客户端超时（挂死）。
#
# 两种模式：
#   1) --stub（默认，无需真实上游）：本脚本自己拉起
#      `scripts/stub-upstream.js --fail-rate 1 --fail-status 503` 充当"整体挂掉的上游"，
#      用它验证**工具链与判定逻辑**本身。
#   2) --url（打真机）：先把 captcha 停掉（Ctrl-C 掉 9977 上的 python 服务，或
#      `docker compose stop captcha` 若是独立服务），然后：
#        bash scripts/loadtest-upstream-fault.sh --url http://127.0.0.1:8899/v1/chat/completions \
#          --api-key "$KEY" --duration 20
#
# 用法：
#   bash scripts/loadtest-upstream-fault.sh                       # stub 自测，20 并发 20 秒
#   bash scripts/loadtest-upstream-fault.sh --duration 30 -c 30
#   bash scripts/loadtest-upstream-fault.sh --url http://127.0.0.1:8899/v1/chat/completions --api-key "$KEY"
#
# 判定（脚本末尾输出 PASS/FAIL，任一 FAIL 退出码 1）：
#   A. 失败请求必须"快"：全部请求的 total P95 < FAST_FAIL_MS（默认 2000ms）
#   B. 不能有挂死：clientTimeouts == 0
#   C. 不能有连接层错误：transport == 0（说明服务端仍在接受连接并明确回错）
#   D. 失败必须是明确的 5xx/429：ok 占比 <= 5%
#   E. 内存不能暴涨：目标/客户端 RSS 峰值增长 < 20%
#   注意：loadtest.js 自带的 `no_5xx` 检查在本场景**故意不适用**，这里只认上面的判定。

set -uo pipefail

SCRIPT_DIR="$(dirname "$0")"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$ROOT"

DURATION=20
CONCURRENCY=20
TARGET_URL=""
API_KEY="${LOADTEST_API_KEY:-}"
FAST_FAIL_MS=2000
FAIL_STATUS=503
JSON_OUT="$(mktemp -t duckai-fault-XXXXXX.json)"

while [ $# -gt 0 ]; do
  case "$1" in
    --url) TARGET_URL="${2:-}"; shift 2 ;;
    --api-key) API_KEY="${2:-}"; shift 2 ;;
    --duration|-d) DURATION="${2:-}"; shift 2 ;;
    --concurrency|-c) CONCURRENCY="${2:-}"; shift 2 ;;
    --fail-status) FAIL_STATUS="${2:-}"; shift 2 ;;
    --fast-fail-ms) FAST_FAIL_MS="${2:-}"; shift 2 ;;
    --json) JSON_OUT="${2:-}"; shift 2 ;;
    --stub) TARGET_URL=""; shift ;;
    -h|--help) sed -n '2,40p' "$0"; exit 0 ;;
    *) echo "[fault] unknown arg: $1" >&2; exit 2 ;;
  esac
done

STUB_PID=""
cleanup() {
  if [ -n "$STUB_PID" ] && kill -0 "$STUB_PID" 2>/dev/null; then
    kill "$STUB_PID" 2>/dev/null || true
    wait "$STUB_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

if [ -z "$TARGET_URL" ]; then
  echo "[fault] mode=stub  用 --fail-rate=1 --fail-status=$FAIL_STATUS 的假上游模拟上游整体故障"
  STUB_LOG="$(mktemp -t duckai-stub-XXXXXX.log)"
  node scripts/stub-upstream.js --port 0 --fail-rate 1 --fail-status "$FAIL_STATUS" --quiet \
    >"$STUB_LOG" 2>&1 &
  STUB_PID=$!
  # 最多等 10s 拿到监听地址（stub 会打印 "[stub] listening on http://host:port"）
  STUB_URL=""
  for _ in $(seq 1 100); do
    STUB_URL="$(grep -m1 -o "http://[0-9a-zA-Z.:]*" "$STUB_LOG" 2>/dev/null || true)"
    [ -n "$STUB_URL" ] && break
    sleep 0.1
  done
  if [ -z "$STUB_URL" ]; then
    echo "[fault] FAIL: stub 未能在 10s 内启动（见 $STUB_LOG）" >&2
    cat "$STUB_LOG" >&2 || true
    exit 1
  fi
  TARGET_URL="$STUB_URL/v1/chat/completions"
else
  echo "[fault] mode=real  目标：$TARGET_URL（确认 captcha 已停 / 上游不可达）"
fi

echo "[fault] concurrency=$CONCURRENCY duration=${DURATION}s fastFailP95<${FAST_FAIL_MS}ms"
echo

node scripts/loadtest.js \
  --url "$TARGET_URL" \
  --concurrency "$CONCURRENCY" \
  --duration "$DURATION" \
  --progress-ms 5000 \
  --drain-ms 3000 \
  --json "$JSON_OUT" \
  ${API_KEY:+--api-key "$API_KEY"}
LOADTEST_RC=$?
echo

# ---------------------------------------------------------------------------
# 判定：用 node 读 JSON（机器上没有 jq 也能跑）
# ---------------------------------------------------------------------------
EVAL_RC=0
# 用临时 .js 文件而不是 `node - <<EOF`：`node -`（stdin 脚本）在部分环境/运行时
# （包括本项目验证用的沙箱）不可用，落文件最稳。
EVAL_JS="$(mktemp -t duckai-fault-eval-XXXXXX.js)"
cat >"$EVAL_JS" <<'NODE'
const fs = require('node:fs');
const file = process.argv[2];
const fastFailMs = Number(process.argv[3] || 2000);
let r;
try {
  r = JSON.parse(fs.readFileSync(file, 'utf8'));
} catch (e) {
  console.log('[fault] FAIL: 读不到 loadtest JSON:', e.message);
  process.exit(1);
}
const n = r.normal || {};
const s = r.slow || {};
const requests = (n.requests || 0) + (s.requests || 0);
const ok = (n.ok || 0) + (s.ok || 0);
const err5xx = (n.fail5xx || 0) + (s.fail5xx || 0);
const err429 = (n.fail429 || 0) + (s.fail429 || 0);
const transport = (n.transport || 0) + (s.transport || 0);
const timeouts = (n.clientTimeouts || 0) + (s.clientTimeouts || 0);
const p95 = Math.max(n.totalP95 || 0, s.totalP95 || 0);
const growth = r.rss && Number.isFinite(r.rss.clientGrowthPeakPct)
  ? Math.max(
      r.rss.targetGrowthPeakPct === null || r.rss.targetGrowthPeakPct === undefined ? -Infinity : r.rss.targetGrowthPeakPct,
      r.rss.clientGrowthPeakPct
    )
  : null;

const checks = [];
checks.push({ name: 'A 快速失败 p95<FAST_FAIL_MS', pass: requests > 0 && p95 < fastFailMs, detail: `p95=${p95.toFixed(1)}ms` });
checks.push({ name: 'B 无挂死 clientTimeouts==0', pass: timeouts === 0, detail: `timeouts=${timeouts}` });
checks.push({ name: 'C 无连接层错误 transport==0', pass: transport === 0, detail: `transport=${transport}` });
checks.push({ name: 'D 失败路径明确(ok<=5%)', pass: requests > 0 && ok / requests <= 0.05, detail: `ok=${ok}/${requests} (${((ok / requests) * 100 || 0).toFixed(1)}%)` });
checks.push({ name: 'E 无明显内存暴涨(<20%)', pass: growth === null || growth < 20, detail: growth === null ? 'rss n/a' : `peak growth=${growth.toFixed(1)}%` });

console.log('\n== fault-scenario checks ==');
console.log(`  requests=${requests} ok=${ok} 5xx=${err5xx} 429=${err429} transport=${transport}`);
for (const c of checks) console.log(`  ${c.pass ? 'PASS' : 'FAIL'}  ${c.name}  (${c.detail})`);
process.exit(checks.every((c) => c.pass) ? 0 : 1);
NODE

node "$EVAL_JS" "$JSON_OUT" "$FAST_FAIL_MS" || EVAL_RC=$?
rm -f "$EVAL_JS" "$JSON_OUT"
if [ "$LOADTEST_RC" -ne 0 ] && [ "$LOADTEST_RC" -ne 1 ]; then
  echo "[fault] loadtest 自身异常退出（rc=$LOADTEST_RC）" >&2
fi
if [ "$EVAL_RC" -ne 0 ]; then
  echo "[fault] RESULT: FAIL"
  exit 1
fi
echo "[fault] RESULT: PASS"
