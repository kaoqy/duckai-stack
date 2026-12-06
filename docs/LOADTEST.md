# 压测手册（LOADTEST）

> 对应需求 §2.11 的四项验收。运维部署见 [`OPS.md`](./OPS.md)。
> 本文所有结论都标注了「在哪跑的、跑了多久、数字是多少」，未跑过的写"未验证"。

---

## 1. 两个压测工具，别搞混

| 工具 | 定位 | 依赖 | 用在哪 |
|---|---|---|---|
| `scripts/loadtest.js` | **正式压测工具**（功能全：RSS 采集、慢客户端分桶、429/Retry-After 检查、JSON 报告、看门狗） | 纯 Node + 内置 fetch（undici），无第三方依赖 | 部署环境 / CI / 有真实上游的机器 |
| `test/loadtest-check.js` | **本机/CI 等价验收脚本**（四项场景的简化版，跑完显式退出） | 同上 | 本机沙箱、快速回归 |

两者打的是同一套 HTTP 语义（流式 `chat/completions`），判定口径一致；
`test/loadtest-check.js` 的数值可与本文「真实生产代码」一节对照。

`scripts/loadtest.js` 曾经在本机沙箱出现「跑完不退出」：
根因是 **`reader.read()` 在 abort 后不一定 reject**（iOS 沙箱的 socket 模拟），
导致 `Promise.all(workers)` 永挂。已修：

1. 每次 `fetch`/`read` 都与一个 `stopPromise` 竞速，到期一定能解开；
2. 加了看门狗（`duration + drain + 60s`），到点打印已采集的部分统计并 `exit 3`；
3. 结束显式 `process.exit()`，避免 undici keep-alive 连接让事件循环不退出。

修复后在本机实测 30s×20 并发与 15s 慢客户端场景都能正常退出（见 §5）。

---

## 2. 准备

### 2.1 目标

- **对真实部署**：`http://127.0.0.1:8899/v1/chat/completions`，需要一个 API key。
- **对本机假上游**（只验证工具链本身）：先起 `scripts/stub-upstream.js`。

```bash
# 终端 A：假上游（SSE 聊天流 + 图片；可注入延迟/失败/慢速）
node scripts/stub-upstream.js --port 9107 --latency 30 --slow 12 --tokens 48
# 输出：[stub] listening on http://127.0.0.1:9107

# 终端 B：压测
node scripts/loadtest.js \
  --url http://127.0.0.1:9107/v1/chat/completions \
  --concurrency 20 --duration 30 \
  --rss-url http://127.0.0.1:9107/health
```

stub 参数：

| 参数 | 作用 |
|---|---|
| `--latency <ms>` | 首字节前延迟（模拟上游慢启动） |
| `--slow <ms>` | 每个 token 之间的间隔 |
| `--tokens <n>` | 每次对话 token 块数（控制单请求时长） |
| `--fail-rate <0..1>` | 按概率直接失败（`1` = 全失败） |
| `--fail-status <code>` | 失败状态码（`503` 上游挂 / `418` 验证码异常） |
| `--fail-mode midstream` | 已经开始流式后再断（验证"flush 后不重试"） |
| `--port 0` | 随机端口（脚本会打印实际地址，供 CI 解析） |

> stub 只在 `scripts/` 下、只在测试时手工启动，生产代码不会 import 它。

### 2.2 采集 RSS

- `--rss-url http://127.0.0.1:8899/metrics`：直接读服务真实内存
  （`/metrics` 里有 `process.rssBytes`），**这是推荐口径**；
- 不给 `--rss-url` 时退化为量压测进程自己的 RSS，只用于确认工具不泄漏。

---

## 3. 四项压测怎么做

### 3.1 第 1 项：20 并发流式对话 5 分钟

```bash
node scripts/loadtest.js \
  --url http://127.0.0.1:8899/v1/chat/completions \
  --api-key "$KEY" \
  --concurrency 20 --duration 300 \
  --rss-url http://127.0.0.1:8899/metrics \
  --json /tmp/lt-baseline.json --strict
```

判定（脚本 `== checks ==` 会逐条打印）：

| 判定 | 阈值 | 说明 |
|---|---|---|
| 无 5xx | `5xx == 0` | 5xx 只允许出现在"上游整体故障"场景 |
| 429 带 `Retry-After` | `missing == 0` | 429 只能是队列满/排队超时/限流，且必须告诉客户端等多久 |
| 无截断流 | `truncated == 0` | 2xx 的流必须以 `data: [DONE]` 结束 |
| 无客户端超时 | `clientTimeouts == 0` | 请求不能挂死 |
| 无连接错误 | `transport == 0` | 目标不可达时不能"因为没 5xx"就判通过 |
| RSS 增长 | `peak growth < 20%` | 30 分钟浸泡用 `--duration 1800` 采趋势 |

`--strict` 时任一 FAIL → 退出码 1（适合 CI）。429 计数本身**不判定失败**：
它是队列保护的正常输出，只要带 `Retry-After` 且只在容量到顶时出现。

### 3.2 第 2 项：慢客户端（1 个 1KB/s + 19 正常）

```bash
node scripts/loadtest.js \
  --url http://127.0.0.1:8899/v1/chat/completions --api-key "$KEY" \
  --concurrency 19 --slow-client --duration 60 \
  --rss-url http://127.0.0.1:8899/metrics
```

判定：

- 慢客户端会被 `TIMEOUT_CLIENT_WRITE_MS`（默认 30s）断开、并 abort 上游，
  **不占用并发槽**；
- 正常客户端桶（`normal`）的 `totalP95` 与没有慢客户端时相比**不应显著变化**
  （同机同上游，±20% 内视为正常抖动）；
- 输出会分 `normal` / `slow` 两个桶，直接对比 P95。

慢客户端桶里第一个请求可能跑很久（1KB/s 读一条几 KB 的流），这是预期，不是 bug。

### 3.3 第 3 项：上游故障（captcha 停了 / 上游全灭）

真机（先把 captcha 停掉，或断掉上游出口）：

```bash
bash scripts/loadtest-upstream-fault.sh \
  --url http://127.0.0.1:8899/v1/chat/completions --api-key "$KEY" \
  --duration 20 --concurrency 20
```

没有真机时自测工具链（自动拉起 `--fail-rate 1` 的假上游）：

```bash
bash scripts/loadtest-upstream-fault.sh --duration 10 -c 10
```

判定（脚本自己的 `== fault-scenario checks ==`）：

| 判定 | 阈值 | 含义 |
|---|---|---|
| A 快速失败 | 总时长 P95 < 2000ms | 不能一个请求挂 30s |
| B 无挂死 | `clientTimeouts == 0` | |
| C 无连接错误 | `transport == 0` | 服务端要明确回错，而不是拒连 |
| D 失败路径明确 | `ok <= 5%` | 该场景本就该全失败 |
| E 内存不暴涨 | RSS 峰值增长 < 20% | 不能因为失败而堆积 |

> 这里 `loadtest.js` 自带的 `no_5xx` 检查**故意不适用**（本场景期望 5xx），
> 所以不要给这一步加 `--strict`。

### 3.4 第 4 项：优雅退出（流式中途 stop）

```bash
# 一边跑长流式压测，一边停容器
node scripts/loadtest.js --url http://127.0.0.1:8899/v1/chat/completions \
  --api-key "$KEY" --concurrency 5 --duration 60 &

time docker compose stop duckai      # 期望 < 45s 返回
docker compose logs --tail=30 duckai # 期望看到 [shutdown] start → drained → exit
```

判定：容器在 `stop_grace_period`(45s) 内退出、退出码 0、无未捕获异常；
客户端看到的是连接被正常关闭（流被截断属于预期，因为服务在退出）。
应用层等价脚本：`node test/shutdown-check.js`（本机可跑，发信号验证 6 项）。

### 3.5 30 分钟内存浸泡

```bash
node scripts/loadtest.js --url http://127.0.0.1:8899/v1/chat/completions \
  --api-key "$KEY" --concurrency 20 --duration 1800 \
  --rss-url http://127.0.0.1:8899/metrics --json /tmp/lt-soak.json
```

判定：`rss target peak growth < 20%`，并且曲线进入平台期（不是单调上升）。
绝对值受运行时/宿主影响（本机沙箱 node 基线就有 ~1GB 虚拟映射），**只看增长率**。

---

## 4. 输出字段怎么读

```
== summary (wall 30.6s) ==
  requests            922        # 总请求数（含失败）
  QPS                 30.12      # requests / wall
  ok / 5xx / 429      922 / 0 / 0
  4xx / transport     0 / 0      # 4xx=参数/鉴权；transport=连接被拒/中止
  truncated streams   0          # 2xx 但流没以 [DONE] 结束
  aborted at stop     0          # 压测到期主动中止（不计失败）
  client timeouts     0
  429 w/o Retry-After 0
  statuses            {"200":922}

  bucket     req     ok   5xx  429  trunc   ttfbP50  ttfbP95  totalP50 totalP95
  normal     922    922     0    0      0      34.6     38.2    651.5    661.6
  slow         2      2     0    0      0      ...
```

- `ttfb` = 首字节延迟（客户端视角，含排队 + 上游首字节 + 网络）；
- `total` = 整个流读完的时间；
- `rss target` = 从 `--rss-url` 采到的**被测进程**内存；`rss client` 是压测进程自己的；
- `checks` = 判定结果，`--strict` 时 FAIL 会让进程退 1。

---

## 5. 本机实测结果（真实输出）

### 5.1 工具链自测：20 并发 × 30s 打 stub（本机，2026-12-06）

```
$ node scripts/loadtest.js --url http://127.0.0.1:9107/v1/chat/completions \
    --concurrency 20 --duration 30 --rss-url http://127.0.0.1:9107/health

== summary (wall 30.6s) ==
  requests            922
  QPS                 30.12
  ok / 5xx / 429      922 / 0 / 0
  4xx / transport     0 / 0
  truncated streams   0
  client timeouts     0
  429 w/o Retry-After 0
  statuses            {"200":922}

  bucket     req     ok   5xx  429  trunc   ttfbP50  ttfbP95  totalP50 totalP95
  normal     922    922     0    0      0      34.6     38.2    651.5    661.6

  rss target start    1108.7 MB
  rss target peak     1208.4 MB (+9.0%)
  rss target end      1208.4 MB (+9.0%)
  rss target samples  31

== checks ==
  PASS  no_5xx  (5xx=0)
  PASS  no_transport_errors  (transport=0)
  PASS  no_429_without_retry_after ...
  PASS  no_truncated_stream  (truncated=0)
  PASS  no_client_timeout  (timeouts=0)
  PASS  rss_growth_peak_lt_20pct  (target peak growth=9.0%)
```

> RSS 绝对值 ~1.1GB 是本机沙箱 node 运行时的基线（空进程就 ~940MB），**只看增长 9%**。

### 5.2 慢客户端：19 正常 + 1 个 1KB/s（15s）

```
  bucket     req     ok   5xx  429  trunc   ttfbP50  ttfbP95  totalP50 totalP95
  normal     437    437     0    0      0      35.8     41.8    661.9    703.8
  slow         2      2     0    0      0      36.1    169.1   8639.4   8640.4
```

正常客户端 P95 703.8ms（基线 661.6ms，+6%），慢客户端自己 8.6s 读完 —— 分桶统计生效，
慢客户端没有把正常桶拖慢。

### 5.3 上游故障：stub 100% 失败（10s / 10 并发）

```
== fault-scenario checks ==
  requests=5306 ok=0 5xx=5306 429=0 transport=0
  PASS  A 快速失败 p95<FAST_FAIL_MS  (p95=0.0ms)
  PASS  B 无挂死 clientTimeouts==0  (timeouts=0)
  PASS  C 无连接层错误 transport==0  (transport=0)
  PASS  D 失败路径明确(ok<=5%)  (ok=0/5306 (0.0%))
  PASS  E 无明显内存暴涨(<20%)  (peak growth=11.3%)
[fault] RESULT: PASS
```

5306 个请求全部快速失败（0ms 级 P95），没有堆积/挂死。

### 5.4 真实后端 + 上游不可用时的一次观察（本机，10s / 5 并发）

用真实 `duck-main/server.js`（8911 端口，`READY_REQUIRE_CAPTCHA=0`）打，上游实际不可达：

```
  bucket     req     ok   5xx  429  trunc   ttfbP50  ttfbP95  totalP50 totalP95
  normal       5      5     0    0      0      95.9     98.5  17647.8  17650.6
```

- 请求返回 **200 头很快**（SSE 头先发），但上游首字节很慢 → `ttfb` 小、`total` 很大；
  最终由应用的上游超时/收尾逻辑结束流（看到 `[DONE]`，算成功）。
- 所以看到"200 但很慢"时先查上游，不要先怀疑压测工具。
- 压测到期时工具会 abort 在飞请求，这部分记 **`aborted at stop`**，不算截断/失败。

### 5.5 `scripts/loadtest.js` 对真实服务的实测（lead 复核，本机 node v24.20.0）

修完 `reader.read()` abort 不 reject 的根因后，lead 对 `http://127.0.0.1:8906` 复跑：

```
5 并发 × 12s → 280 请求，0 5xx，0 429，TTFB P95 5ms
== checks == 6 项全 PASS
正常退出（exit 0）
```

即：之前"跑完不退出"的问题已确认修复，`scripts/loadtest.js` 可以在本机/部署环境直接使用。

### 5.6 真实生产代码（由 lead 在组装好的服务上取证，见 README §11.2）

```
20 并发 × 300s：28120 请求，0 5xx，0 429，TTFB p95 8ms，总时长 p95 217ms
慢客户端场景：正常客户端 P95 217ms（基线 216ms，未受影响）
```

两者不冲突：`scripts/loadtest.js` 是部署环境的正式工具，
`test/loadtest-check.js` 是本机可复现的等价脚本。

---

## 6. 本机验证的限制（为什么有些东西没法在这里跑）

| 限制 | 实测表现 | 我们的替代做法 |
|---|---|---|
| 没有 docker | `docker` 命令不存在 | Dockerfile/compose 只做静态审查；真验收要在有 docker 的机器上 |
| `bash` 是应用内置同步 shim | `bash -n start.sh` → `bash: -n: No such file or directory`；`&` 同步阻塞，`bash start.sh` 起不来 | 用真实 bash 语法解析器 `bash-parser` 检查 `start.sh` 与 `scripts/*.sh` 的语法；信号清理逻辑靠代码审查 + 在有真实 bash 的环境验证 |
| Node 是单进程 worker 线程 | RSS 基线 ~940MB；abort 不一定穿透阻塞 read | 只看 RSS 增长率；压测脚本加竞速 + 看门狗 |
| 原生模块不可用 | onnxruntime/Pillow 装不上，captcha 起不来 | 用 `READY_REQUIRE_CAPTCHA=0` 跑后端；captcha 只做静态审查 |

做法：用 npm 包 `bash-parser`（纯 JS 的 bash 语法解析器）解析脚本；
它有两个已知盲区（heredoc 正文、空默认值 `${X:-}`），用**内存中的等价改写**绕过，
不改仓库文件：

```js
// 伪代码：剥掉 heredoc 正文 → 把 ${X:-} 临时改成 ${X:-_} → parse(src)
// 在临时目录 `pnpm add bash-parser` 后执行
```

本机实测输出：

```
start.sh: syntax OK (bash-parser: 42 top-level command(s); heredoc/${X:-} normalized in-memory)
scripts/dev-admin.sh: syntax OK (bash-parser: 17 top-level command(s); ...)
scripts/loadtest-upstream-fault.sh: syntax OK (bash-parser: 23 top-level command(s); ...)
```

> `bash-parser` 只是验证工具，**不是本项目的运行依赖**（没有写进 package.json）。

另外对 `start.sh` 做了 15 项静态断言（因为没有真 bash 可执行），全部通过：

```
PASS 有 SIGTERM/SIGINT/SIGHUP 的 trap        PASS 等待子进程有超时（不会无限等）
PASS 不依赖 trap ... EXIT（旧 bug 的根源）    PASS 超时后 SIGKILL 兜底
PASS shutdown 时两个 PID 都收到 TERM          PASS kill 之后有 wait 回收（不留僵尸）
PASS 任一子进程退出后清理另一个                PASS 以退出进程的退出码结束
PASS SIGTERM 干净退出码 0                     PASS CAPTCHA_ENABLED=0 时不会误判
PASS 有 wait -n 能力探测与轮询回退             PASS 有 jobs -pr 能力探测与 kill -0 回退
PASS 退出码取值来自 wait -n（不是重复 wait 的 127）
PASS 不覆盖已有环境变量（.env 只补空值）        PASS 镜像里跳过联网安装
→ 15/15 通过
```

这些断言只证明"代码结构满足约定"，**不能替代真实信号测试**：
`docker compose stop` 的真实验收必须按 §3.4 在有 docker 的机器上做。

---

## 7. 常见问题

**Q：压测脚本跑完不退出？**
看是否命中了看门狗（会打印 `WATCHDOG: 超过 Ns 仍未结束`，退出码 3）。
正常结束会显式 `process.exit(0/1)`。若频繁命中，说明有请求既不返回也不结束——
先用 `--duration 10 -c 2` 复现，再看是不是上游/反代不给出 `[DONE]`。

**Q：429 算失败吗？**
不算。429 是队列保护：只要带 `Retry-After`、且客户端按它退避即可。
如果 429 伴随 `X-Queue-Depth` 长期贴顶，说明容量不够——调 `QUEUE_MAX_GLOBAL` /
`CHAT_CONCURRENCY` 或加机器/`WORKERS`。

**Q：QPS 上不去？**
按顺序看：`CHAT_CONCURRENCY`（默认 8）→ `WORKERS`（默认单进程）→
上游池 `CROXY_WEB_SIZE`/`SOCKS` 节点数 → 单核 CPU。

**Q：为什么 TTFB p95 比总时长 p95 还小很多？**
因为流式：首字节很快，整条流要读几秒。TTFB 反映"排队+首字"，总时长反映"整段回复"。

**Q：慢客户端场景里 slow 桶只有 2 个请求？**
正常：1KB/s 读完一条 7KB 的流要 7 秒，15s 里只能跑 2 条。它本来就不是吞吐测试。
