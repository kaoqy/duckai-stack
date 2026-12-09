# duckai-stack

OpenAI 兼容的 **duck.ai 网关**：把一个单进程、单密钥、无排队超时的研究型服务，
改造成能长期跑公网、扛并发、能自愈、带完整管理后台的服务。

- 对外契约（`/v1/chat/completions`、`/v1/images/generations`、`/v1/models`、
  `/models`、`/health`、`/files/:name`）**逐字保留**；
- 排队、上游选择、流式回写、记账全部重写；
- 新增 SQLite 数据层、多密钥管理、管理员后台（8 个页面）、SOCKS5 分流、
  熔断与就绪探针、优雅退出、压测工具。

> 本文档严格区分「已经真跑验证」和「无法在本机验证」。
> 未验证项集中在 [§11 验证记录](#11-验证记录必须真跑的部分) 与 [§12 未验证项](#12-未验证项与原因)。

---

## 目录

1. [快速开始](#1-快速开始)
2. [架构与请求生命周期](#2-架构与请求生命周期)
3. [并发模型（队列 / 池 / 熔断 / 背压）](#3-并发模型)
4. [超时矩阵与状态码](#4-超时矩阵与状态码)
5. [管理后台](#5-管理后台)
6. [密钥与鉴权模型](#6-密钥与鉴权模型)
7. [SOCKS5 分流](#7-socks5-分流)
8. [数据模型与持久化](#8-数据模型与持久化)
9. [可观测性](#9-可观测性)
10. [部署（Docker / 裸机）](#10-部署)
11. [验证记录（必须真跑的部分）](#11-验证记录必须真跑的部分)
12. [未验证项与原因](#12-未验证项与原因)
13. [目录结构](#13-目录结构)

---

## 1. 快速开始

> 当前版本 **v0.1.0**。站点根路径 `/` 是**免登录公共画廊**（展示留存期内的图片），
> 管理后台在 `/admin`。图片模型 `gpt-image-2` 支持三种调用方式，图片 URL 可免鉴权，
> 本地留存天数可在后台配置，SOCKS 出口默认「自适应多节点」选路。详见
> [§4.3](#43-图片模型-gpt-image-2与三种调用方式) 与 [§7](#7-socks5-分流)。

### 1.1 一键启动（**只需要 `docker run`**，其余全在后台配）

```bash
docker run -d --name duckai \
  -p 8899:8899 \
  -v duckai-data:/app/data \
  -v duckai-output:/app/duck-main/output \
  --restart unless-stopped \
  ghcr.io/kaoqy/duckai-stack:latest
```

然后打开 `http://<你的机器>:8899/admin`：

1. **初始化管理员**（`/admin/setup`，三步，只允许成功一次）；
2. 进入**引导页**，按提示完成：验证码服务 → 上游出口 → 第一个密钥 → 复制 `curl`；
3. 之后**所有配置都在后台改**（配置中心 13 个分组、64 项，保存即生效，无需重启、无需改 env）；
4. 需要排查时用后台「系统」页的**一键自检**（数据库/验证码/上游/图片目录/静态资源五项）。

**镜像里已经内置**：Node 运行时、前端构建产物、Python + ONNX 验证码求解服务、tini（PID 1）、
非 root 运行、`/readyz` 健康检查。首次启动会自动生成一个**内置兼容密钥**
（写入 `/app/data/api_key`），可在后台「系统」页查看掩码、按需显示完整值。

需要自定义时，**优先在后台改**；只有这几件事只能用环境变量（它们属于"进程/挂载"层，
不该由应用自己改）：`HOST`、`PORT`、`DATA_DIR`、`OUTPUT_DIR`、`DB_FILE`、`WORKERS`、
`API_KEY`（想指定固定钥匙时）、`ADMIN_COOKIE_SECURE`（HTTPS 场景，也可在后台配置中心改）。

> **镜像来源**：`deploy/docker-image.workflow.yml` 是现成的 GitHub Actions 工作流
> （push 到 `main` / 打 `v*` tag → 构建 `linux/amd64 + linux/arm64` → 推送 GHCR）。
> 启用只要一步：
>
> ```bash
> mkdir -p .github/workflows && cp deploy/docker-image.workflow.yml .github/workflows/docker-image.yml
> git add .github/workflows/docker-image.yml && git commit -m "ci: publish docker image" && git push
> ```
>
> （放在 `deploy/` 而不是直接放 `.github/workflows/` 是因为 **GitHub 要求 token 具备
> `workflow` 权限**才能提交工作流文件；用带该权限的账号推一次即可。）
> 也可以完全不用 CI：本地 `docker build -t duckai-stack .` 一样能跑。
> 构建时会在 stage 0 自动下载 ONNX 模型（14MB，不入 git）；离线构建见
> `scripts/fetch-captcha-model.sh`。

### 1.1.1 用 docker compose（等同，但可版本化配置）

```bash
cp .env.example .env      # 可选：compose 会读它；不建也能起（全部走默认值）
docker compose up -d --build
curl -s localhost:8899/health -H "Authorization: Bearer $API_KEY"   # API 侧存活
curl -s localhost:8899/readyz                                       # 就绪探针
open http://localhost:8899/admin                                     # 后台（首次 → /admin/setup）
```

`docker-compose.yml` 已修正原版缺陷：`./data` 也挂卷（SQLite 与 `api_key` 不会因重建而丢）、
容器内 `HOST=0.0.0.0`、`stop_grace_period: 45s`、json-file 日志轮转、healthcheck 打 `/readyz`。

> ⚠️ **Docker 无从在本机验证**：交付环境是 iOS 沙箱，没有 docker。Dockerfile/compose
> 已按多阶段 + tini + 非 root + `/readyz` healthcheck 写好，但「`docker compose up` 真跑」
> 需要你在有 Docker 的机器上执行。原因与自检清单见 [§12](#12-未验证项与原因)。

### 1.2 裸机（不用 Docker 也能跑）

```bash
npm install                                  # 或 pnpm install
bash scripts/fetch-captcha-model.sh          # 下载 ONNX 模型（14MB，仓库不跟踪；Docker 构建会自动下）
npm --prefix admin install && npm --prefix admin run build   # 构建管理后台（不构建则 /admin 显示构建提示页）
bash start.sh                                # 拉起 captcha + duck-main
open http://127.0.0.1:8899/admin              # 首次 → /admin/setup，之后全在后台配置
```


`start.sh` 保留「不用 Docker 直接跑」的能力，并修掉了原版 trap bug：任一子进程退出会留下另一个孤儿进程。

### 1.3 管理后台前端单独开发

```bash
npm --prefix admin install
npm --prefix admin run build      # 产物 admin/dist（express 直接托管）
npm --prefix admin run dev        # webpack watch + 本地 mock API，见 admin/README.md
```

---

## 2. 架构与请求生命周期

```
                    ┌──────────────────────────────────────────────┐
  client ──HTTP──▶  │ express: CORS → body → request-id → 鉴权       │
                    └───────────────┬──────────────────────────────┘
                                    ▼
                       ① 熔断快判（整体不可用 → 503 快速失败）
                                    ▼
                       ② 公平调度器 Scheduler（chat / image 独立通道）
                          · 全局排队上限 200 · 单 key 上限 16
                          · 跨 key 轮转 · 排队超时 30s → 429
                                    ▼
                       ③ 准入（拿到并发槽 + ctx.deadline）
                                    ▼
                       ④ 选上游（UpstreamManager：socks 节点 / croxy 回退）
                                    ▼
                       ⑤ 上游请求（超时矩阵逐段计时 + 可重试错误退避）
                                    ▼
                       ⑥ 流式回写（SseWriter：drain 背压 / 慢客户端保护 / ping）
                                    ▼
                       ⑦ 记账（request_log 批处理落库 + metrics + 慢请求三段日志）
```

| 层 | 文件 | 职责 |
|---|---|---|
| 入口 | `duck-main/server.js` | 组装、cluster、优雅退出 |
| 配置 | `duck-main/src/config.js` | env + 数据库 setting，运行时可改 |
| 契约 | `duck-main/src/openai.js` | OpenAI 字段/工具解析/图片输入（从旧实现逐字迁移） |
| 路由 | `duck-main/src/routes/v1.js` | `/v1/*`、`/files`、`/models` |
| 调度 | `duck-main/src/queue/scheduler.js` | 公平队列、双通道、超时、指标 |
| 流式 | `duck-main/src/http/sse-writer.js` | 背压、慢客户端、心跳 |
| 超时 | `duck-main/src/http/deadline.js` | 连接/首字节/空闲/总时长 |
| 上游 | `duck-main/src/proxy/` | socks5 connector、节点池、选路、健康、回退 |
| 熔断 | `duck-main/src/upstream/breaker.js` | 错误率熔断 + 半开探测 |
| 数据 | `duck-main/src/db/` | SQLite、迁移、批处理写、仓储 |
| 鉴权 | `duck-main/src/auth/` | API Key / 管理员会话 / 登录限流 |
| 后台 API | `duck-main/src/routes/admin-api/` | `/admin/api/*` |
| 观测 | `duck-main/src/observability/` | 结构化日志、指标 |

---

## 3. 并发模型

### 3.1 队列（替换原来的全局 FIFO）

原实现的问题：全局 FIFO、单 key 能吃满队列、没有排队超时、上游池一忙就直接 429。
现在：

| 能力 | 行为 |
|---|---|
| 全局上限 | `QUEUE_MAX_GLOBAL`（默认 **200**），满了立即 `429 ERR_QUEUE_FULL` + `Retry-After` + `X-Queue-Depth` |
| 单 key 上限 | `QUEUE_MAX_PER_KEY`（默认 **16**），超过 `429 ERR_RATE_LIMITED` + `Retry-After` |
| 调度 | 跨 key **轮转**（round-robin），同一 key 内部 FIFO；单 key 无法连续占满 |
| 排队超时 | `QUEUE_TIMEOUT_MS`（默认 **30s**）→ `429 ERR_QUEUE_TIMEOUT` + `Retry-After`，绝不无限期挂着 |
| 通道隔离 | `chat`（`CHAT_CONCURRENCY`，默认 8）与 `image`（`IMAGE_CONCURRENCY`，默认 2）**独立并发配额**，慢图片拖不死 chat |
| 池忙 | 不再直接 429：请求先拿到槽位再等会话，等待时间计入排队超时预算 |

### 3.2 流式背压（最容易出事的一环）

- `res.write()` 返回 `false` 必须等 `drain`；
- **慢客户端保护**：一次写不出去超过 `TIMEOUT_CLIENT_WRITE_MS`（默认 30s）→
  断开 socket + abort 上游 + 释放并发槽（否则 1KB/s 的客户端能永久占死一个槽）；
- 缓冲上限 4MB（`STREAM_MAX_BUFFER_BYTES`）：上游远快于客户端时不无界吃内存，直接判慢客户端；
- 空闲 `STREAM_PING_MS`（默认 15s）发 `: ping`；
- 客户端断连 → 立刻 abort 上游；
- 不在内存里缓存整个响应体，只在结束时聚合 usage。

### 3.3 上游池与熔断

- 会话级健康：连续失败 `SESSION_FAIL_THRESHOLD`（默认 3）次摘除，`SESSION_HALF_OPEN_MS`（默认 60s）后半开重试 1 次，成功即恢复；
- 补会话有并发上限（`POOL_WARM_CONCURRENCY`，默认 2），避免雪崩式补会话；
- 重试只针对可重试错误（418 / captcha / croxy / 网络），**指数退避 + 抖动**；
- **已经 flush 给客户端的流式响应禁止重试**；
- 熔断：窗口内（默认 30s）样本 ≥ 20 且错误率 > 50% → 快速失败
  `503 ERR_CIRCUIT_OPEN` + `Retry-After`，每 60s 放 1 个试探恢复。

### 3.4 单实例多核（可选）

`WORKERS=N`（默认 1）时用 Node cluster 起 N 个 worker 共享端口。代价（已写进 `.env.example`）：

- 并发上限变成「每 worker」，总量是 N 倍；
- `/metrics` 与 `/admin/api/stats` 是**各 worker 自己的视图**（不做跨 worker 聚合）；
- DB 写入每个 worker 各自批量落库（WAL 模式，能并发写）。

不启 cluster 时是单进程，受单核限制——这是默认形态。

### 3.5 数据库不阻塞事件循环

`better-sqlite3`/`node:sqlite` 都是**同步 API**，所以埋点不能逐条写：

- 内存环形缓冲 + **每 200ms 或 50 条**批量事务落库（`DB_FLUSH_MS` / `DB_FLUSH_ROWS`）；
- WAL + `synchronous=NORMAL` + `busy_timeout=5000`；
- 写入异常不抛到请求路径，只在 `/readyz` 反映为不可写；
- 退出前 `flush()`。

---

## 4.3 图片模型 gpt-image-2（与三种调用方式）

`/v1/models` 与 `/models` 里都包含 `gpt-image-2`，并带 `kind: "image"` 与
`endpoints / sizes / aspect_ratios / max_images / supports_edits` 元数据。
同一个模型支持三种接口调用：

| 接口 | 请求 | 说明 |
|---|---|---|
| `POST /v1/images/generations` | `{"model":"gpt-image-2","prompt":"…","n":1,"size":"1024x1024","response_format":"url\|b64_json"}` | 标准 OpenAI 出图 |
| `POST /v1/images/edits` | JSON：`{"model":"gpt-image-2","prompt":"…","image":"<base64/data-url/公网URL>","images":[…]}`；或 `multipart/form-data`：`image=<文件>` + 其它字段 | 改图 / 参考图，最多 3 张 |
| `POST /v1/chat/completions` | `{"model":"gpt-image-2","messages":[{"role":"user","content":"画一只柴犬"}]}` | 只支持 chat 的客户端也能出图：返回 chat 形状（`content` 是 markdown 图片、另附 `images[]`） |

```bash
# 1) 出图
curl -s localhost:8899/v1/images/generations -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"gpt-image-2","prompt":"一只戴墨镜的柴犬","size":"1024x1024"}'

# 2) 改图（multipart）
curl -s localhost:8899/v1/images/edits -H "Authorization: Bearer $KEY" \
  -F model=gpt-image-2 -F prompt="改成水彩风" -F image=@input.png

# 3) 用 chat 接口出图
curl -s localhost:8899/v1/chat/completions -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"gpt-image-2","messages":[{"role":"user","content":"画一只柴犬"}]}'
```

**模型名归一化**：客户端传 `image-2` / `image` / `gpt-image` / `dall-e-3` 等别名时，
服务端统一解析成 `gpt-image-2` 并**以规范名落库**；历史数据由迁移 `002_model_alias.sql` 改写，
读取时也会再归一化一次，所以后台/画廊/接口里不会再出现 "image-2" 这种半截名字。

**图片 URL 与本地留存**（配置中心可改，即时生效）：

- `image.publicUrls`（默认开）：`GET /files/<文件名>` **不需要 API Key**，带
  `Cache-Control: immutable` 长缓存；文件名形如 `gen-<时间戳>-<8 位随机 hex>.<ext>`，不可枚举。
  想收回公开访问就把这项关掉，`/files` 立即回到鉴权保护。
- `image.retentionDays`（默认 7 天，0=永久）、`image.retentionMaxFiles`（默认 5000，0=不限）、
  `image.retentionSweepMs`（清理间隔）：后台按天/按数量清理本地图片并同步删画廊元数据行；
  「系统」页有「立即清理」按钮，可手动跑一轮并看到扫描数/删除数/释放空间。
  只删本服务生成的 `gen-*` 文件，`output/` 里其它文件不动。

## 4. 超时矩阵与状态码

### 4.1 超时矩阵（全部可配，逐段独立计时）

| 阶段 | 变量 | 默认 |
|---|---|---|
| 排队 | `QUEUE_TIMEOUT_MS` | 30s |
| 上游连接 | `TIMEOUT_CONNECT_MS` | 10s |
| 上游首字节 | `TIMEOUT_FIRST_BYTE_MS` | 60s |
| 上游空闲 | `TIMEOUT_IDLE_MS` | 60s |
| 总时长（chat） | `TIMEOUT_TOTAL_MS` | 300s |
| 总时长（image） | `TIMEOUT_IMAGE_MS` | 600s |
| 客户端写 | `TIMEOUT_CLIENT_WRITE_MS` | 30s |

### 4.2 状态码语义

| 码 | 含义 | code |
|---|---|---|
| 400 | 参数错误 | `ERR_BAD_REQUEST` / `ERR_BAD_IMAGE` |
| 401 | 鉴权失败 | `ERR_UNAUTHORIZED` |
| 403 | setup 已完成 / 越权 | `ERR_SETUP_DONE` / `ERR_FORBIDDEN` |
| 404 | 不存在 | `ERR_NOT_FOUND` |
| 418 | 上游验证码异常（保留原行为） | `ERR_CAPTCHA_*` |
| 429 | 队列满 / 排队超时 / 限流 / 配额 | `ERR_QUEUE_FULL` `ERR_QUEUE_TIMEOUT` `ERR_RATE_LIMITED` `ERR_QUOTA_EXCEEDED` |
| 451 | 上游内容策略 | `ERR_UPSTREAM_POLICY` |
| 502 | 上游单次失败、重试耗尽 | `ERR_UPSTREAM` / `ERR_NO_IMAGE` |
| 503 | 上游整体不可用 / 熔断 / 未就绪 / 正在退出 | `ERR_CIRCUIT_OPEN` `ERR_NOT_READY` `ERR_SHUTTING_DOWN` |
| 504 | 上游超时（连接/首字节/空闲/总时长） | `ERR_UPSTREAM_TIMEOUT` |

> 504 是对同一份需求里「超时返回明确 code，不许一律 500」的落实：上游超时与
> 「上游返回错误」「服务未就绪」是三类不同故障，必须能区分。**任何地方都不再用 500 表达"忙"。**

所有 429/503 都带 `Retry-After`；队列类 429 额外带 `X-Queue-Depth`。

---

## 4.4 稳定性修复与视觉重构（v0.1.0 后续）

### 修掉的崩溃

`总览`/`画廊` 在渲染含 `key_id` 的行时崩溃：
`e.key_id.slice is not a function`。根因是 `key_id` 在数据库里是**整数**（`api_key.id`），
前端却按字符串调用 `.slice()`。修复方式：

- 新增 `lib/format.ts → shortId(value)`：数字/字符串/null 都能安全压成短标签；
- 类型放宽为 `string | number | null`，画廊的 key 过滤改用 `String(a) === String(b)`；
- 回归用例：向库里注入 `key_id = 1`（number）后刷新总览，表格显示 `1`，不再触发错误边界。

### 视觉重构要点

- **4 层背景 + 细描边**：卡片改为纯色面板（`#0E1319`）+ 1px 内高光 + 白系描边，
  不再用大面积渐变（避免 WebKit 合成伪影，也更耐看）；
- 侧栏按 **监控 / 资源 / 配置** 分组，激活项用强调色左侧细线 + 柔和底色；
- 指标卡：`label-caps` 小标签 + `num-hero` 大数字（tabular-nums）+ 迷你柱状趋势；
- 按钮：主按钮改为强调色渐变 + 内高光；次级按钮提亮描边；
- 页面标题统一 `.h-display`（22px / 420 字重 / -0.02em），说明文字限宽 74ch；
- 顶栏 64px、面包屑胶囊化、搜索框实体化；登录/初始化页加底部反光与更大标题；
- 入场动画只动 transform（不动 opacity），浏览器后台停帧也不会出现"内容隐形占位"。

## 4.5 公共画廊（免登录首页）

访问站点根路径 `/` 直接看到画廊，**不需要登录**：

- 展示窗口 = 后台配置的 `image.retentionDays`（默认 7 天）；超过留存期的图片会被清理任务删除，
  公共页不会出现"列表里有、点开 404"；
- 每页数量 `gallery.pageSize`（默认 24），点「继续加载」按 offset 追加；
- 是否开放 `gallery.public`（默认开）、是否显示提示词 `gallery.showPrompt`（默认开）；
- 图片地址走 `/files/<file>`，需要 `image.publicUrls` 为 true 才能在公共页直接显示，
  否则显示"图片需鉴权访问"；
- 数据接口：`GET /public/gallery?window=auto|24h|7d|30d|all&model=&limit=&offset=`
  与 `GET /public/site`（站点信息），带按 IP 的限流（180 次/分钟）。

页面结构（frontend-design 手册「编辑排版」思路）：品牌行 + 一句窗口信息、
一句主标题与说明、一排时间/模型筛选、图片瀑布流（图下是时间·模型·尺寸与提示词）、
底部一行 meta 与「管理后台 →」。右上角「进入后台」直达 `/admin`；后台顶栏也有「画廊」回到公共页。

## 5. 管理后台

### 5.1 技术栈与构建

React 19 + TypeScript(strict) + Tailwind 3 + Radix 原语（shadcn/ui 风格封装）+ Recharts + lucide-react + cmdk。

构建用 **webpack 5** 而不是 Vite：交付环境是 iOS 沙箱，esbuild 的原生二进制在该平台不存在
（`@esbuild/ios-arm64` 无法安装），Vite 无法构建也无法验证。webpack 是纯 JS，能力等价
（TS/JSX 转译、路由级代码分割、terser 压缩、Tailwind/PostCSS）。产物路径与托管方式
与 Vite 完全一致（`admin/dist` → `express` 托管 `/admin`），换回 Vite 只需要替换构建器。

### 5.2 页面

| 路径 | 内容 |
|---|---|
| `/admin/setup` | 三步 stepper（欢迎 → 建管理员 → 完成），强密码实时校验；只允许成功一次 |
| `/admin/login` | 居中卡片 + 背景细网格光晕；失败抖动 + 剩余尝试次数 |
| `/admin/onboarding` | **首次使用引导**：5 步清单（建号 → 验证码 → 上游 → 首个密钥 → 跑通第一条请求）+ 进度条 + 可复制的 curl |
| `/admin` | 4 指标卡（请求 / 成功率 / P95 / 在飞）+ 队列水位条（80%/100% 阈值刻度）+ 2 面积图（真实数据）+ 最近请求表（虚拟滚动）+ **自动刷新三档** + 未完成时的「快速开始」卡片 |
| `/admin/keys` | 密钥表格；右侧抽屉新建；一次性明文弹窗；复制反馈；行内禁用/重置配额；**内置兼容密钥卡片**（掩码 → 二次确认显示 → 30s 自动遮回） |
| `/admin/gallery` | masonry 瀑布流 + 懒加载；hover 显示 prompt 摘要；lightbox 支持 ←/→/ESC/下载/删除确认；按时间/key/模型筛选 |
| `/admin/proxies` | 节点卡片网格；健康点脉冲；延迟 sparkline；权重滑块；批量重测 |
| `/admin/logs` | 等宽字体；级别颜色 + 图标双编码；过滤 + **关键词搜索** + **下载日志** + 自动滚动开关 |
| `/admin/settings` | **配置中心**：64 项 / 13 分组，分组锚点 + 搜索 + 「只看已修改」；每项显示来源（默认/env/数据库/运行时）与生效方式（即时 / 下次登录 / 需重启）；危险项二次确认；底部固定「保存全部 / 撤销 / 重置全部」，`errors[]` 内联到行 |
| `/admin/system` | **系统页**：版本/运行时/路径/DB 体积/WAL/图片目录/内存/上游模式/验证码状态/内置密钥掩码；**一键自检**（DB 写入回读、验证码探测、上游存活、图片目录可写、后台资源完整，失败项给下一步建议） |

设计基调：背景 `#0B0F14`、卡片 `#111820`、描边 `rgba(255,255,255,.06)`、单一强调色
`#22D3A5`、圆角 12/16px、数字 `tabular-nums`、动效 150–200ms ease-out、
尊重 `prefers-reduced-motion`、中文文案、lucide 图标（不用 emoji）。
响应式：≥1280 左侧固定导航；768–1279 折叠图标栏；<768 底部标签栏 + 表格转卡片。
⌘K 命令面板：跳页 / 搜 key / 搜图片 prompt。

### 5.2.1 高定细节（10 条硬规则与落点）

| # | 规则 | 实现落点 |
|---|---|---|
| 1 | 禁 `#000`、禁黑框，靠 1–3% 微明度做 **4 层背景** | `tailwind.config.cjs` 的 `bg/surface/surface-2/surface-3` + `styles.css` 的 `--bg-0…--bg-3`；全站无 `bg-black`、无黑色描边（描边统一 `rgba(255,255,255,.07)`） |
| 2 | 输入框聚焦**禁描边**，改双环阴影 | `styles.css` 里 `:where(input,textarea,select):focus` → `box-shadow: inset 0 0 0 1px accent/.55 + 0 0 0 3px accent/.14`；`Field.tsx` 用 `focus:outline-none` |
| 3 | 暗色字重**整体降 40** | `tailwind.config.cjs` 的 `fontWeight`：`normal 260 / medium 300 / semibold 360 / bold 420`，全站不再出现 500+ |
| 4 | 流式打字 `blur(6px)` 渐显，120ms、字间错开 30ms | `components/ui/StreamText.tsx` + `@keyframes stream-in`；日志页新到行用它 |
| 5 | 图标下移 `0.125em` 对齐 | `styles.css` 对行内 `svg.lucide` 统一 `transform: translateY(0.125em)` |
| 6 | 数字锁 `tabular-nums` 防抖 | `.nums` / `[data-nums]` + `font-feature-settings:'tnum'`，数字变化不做宽度动画 |
| 7 | 折叠用 **Grid `0fr→1fr`** | `components/ui/Collapse.tsx`（`.collapse-grid`），配置中心分组折叠已替换掉条件渲染 |
| 8 | 正文 `text-wrap: pretty` | `styles.css` 对 `body/p/li/dd/blockquote` 生效，标题用 `balance` |
| 9 | 拖拽弹簧 1200/80 零回弹；点赞 380/18 微弹 | `Overlay.tsx` 抽屉拖拽关闭（拖动 1:1 跟手、松手 `cubic-bezier(.22,.61,.36,1)` 零回弹）；画廊 ❤ 用 `ease-pop` + `scale-110` |
| 10 | 复制对勾 2.5s 自隐 | `lib/hooks.ts` 的 `useCopy(2500)`，`CopyButton` 成功后显示对勾 2.5 秒回退 |

> 附加稳健性：入场动画（`fade-up` / `scale-in`）**只动 transform，不动 opacity**。
> 浏览器在后台会把动画停在首帧，如果首帧 `opacity:0`，内容会"已加载但看不见还占位"——
> 这条是在真机录制时抓到的真实问题，已从 keyframes 层面修掉。

### 5.3 所有配置都在后台

用户只需要 `docker run` 起服务，**其余全部在后台完成**：

- **配置文件层**（`HOST` / `PORT` / `DATA_DIR` / `OUTPUT_DIR` / `DB_FILE` / `WORKERS` / `API_KEY`）
  属于进程与挂载，交给 Docker；
- **运行参数层**（64 项 / 13 组：队列、并发、超时矩阵、流式、上游池与熔断、SOCKS、验证码、
  croxy、图片、接口与安全、管理员、DB、日志、退出）全部在「配置中心」里改，
  显示每项的默认值、来源、范围与生效方式，保存后**即时推送**到调度器 / 上游池 / 代理层；
- 只有确实需要重启的项（会话池大小、croxy 通道、DB busy_timeout 等）会明确标注「需重启」，
  不做"看起来生效其实没生效"的假热更新；
- 配错了可以「恢复默认」单项，或「重置全部」（危险项不会被批量重置）；
- 排障用「系统 → 一键自检」，五项真跑（写库回读、探测验证码、探测上游、写图片目录、检查后台资源），
  失败项给出下一步建议。

### 5.4 托管方式

`express` 在 `/admin` 托管 `admin/dist`：带 hash 的静态资源长缓存 + immutable，
其余路径 SPA 回退到 `index.html`；**构建产物缺失时返回中文提示页（503）而不是 404**。
`/admin/api/*` 永远不会被 SPA 回退吞掉。

---

## 6. 密钥与鉴权模型

### 6.1 两套凭证，严禁混用

| 入口 | 凭证 | 中间件 |
|---|---|---|
| `/v1/*`、`/files`、`/models`、`/health` | **API Key**（`Authorization: Bearer` 或 `x-api-key`） | `createApiKeyAuth` |
| `/admin/*`、`/admin/api/*` | **cookie** `ds_admin`（httpOnly + SameSite=Lax + 生产 Secure，7 天） | `createRequireAdmin` |
| `/readyz`、`/metrics` | 公开（只含聚合信息，不含密钥/用户名/prompt） | — |

API Key **不能**当后台凭证；后台 cookie **不能**访问 `/v1/*`。
**旧 API_KEY（env 或 `data/api_key`）继续有效**，行为与改造前一致：多密钥是叠加不是替换。
鉴权顺序：DB key（sha256 + `timingSafeEqual`）→ 旧 env/文件 key → 401。

### 6.2 密钥能力

- 列表：名称、`sk-...` 后 4 位、创建/最后使用时间、累计请求、状态、过期、配额；
- 新建：名称 + 可选每日配额 + 可选过期；**明文只显示一次**；
- 只存 sha256；日志永不打印完整 key（启动日志也改成 `sk-abc…1234` 形式）；
- 禁用/过期/超配额分别返回 401/401/429，语义清晰。

### 6.3 管理员账号

- 无管理员 → 强制 `/admin/setup`；已存在时 `403 ERR_SETUP_DONE` 且不泄露任何信息；
- 密码用 `scrypt` 存哈希；强密码校验；
- 同 IP 15 分钟 5 次失败限流 + 指数退避，失败响应带剩余尝试次数；
- 改密码作废该用户的其他会话。

---

## 7. SOCKS5 分流

`undici` 的 `ProxyAgent` 只支持 HTTP/HTTPS，**不支持 socks5**。本项目采用需求里的 **方案 a)**：
自定义 undici connector（`duck-main/src/proxy/socks5.js`）：

1. `net.connect()` 到 socks 节点；
2. SOCKS5 握手：无认证（0x00）或 RFC1929 用户名/密码（0x02）；
3. `CONNECT 目标:端口`，目标**始终以域名（ATYP=0x03）交给代理解析**（socks5h 语义），本机不做 DNS，避免 DNS 泄漏；
4. 目标为 `https:` 时 `tls.connect({ socket, servername })` 完成 TLS，再把 socket 交给 undici。

能力与限制：

- **不支持** UDP ASSOCIATE / BIND；`http` 类型节点未实现（会被标记 broken 并给出原因）；
- **SOCKS4 尽力支持**（userid + SOCKS4a 域名），但 SOCKS4 协议没有密码字段，配了密码会直接 `ERR_SOCKS_UNSUPPORTED`；
- 错误分类：`ERR_SOCKS_AUTH` / `ERR_SOCKS_CONNECT` / `ERR_SOCKS_TIMEOUT` / `ERR_SOCKS_PROTOCOL` / `ERR_SOCKS_UNSUPPORTED`；
- 节点来源：后台「代理池」表（DB 优先）或 `SOCKS_NODES` 环境变量（兜底）；
- 健康检查：TCP 连通 + 对 `SOCKS_PROBE_TARGET`（默认 `duck.ai:443`）做 CONNECT 探测，
  记录延迟/最后成功/错误到 `proxy_health`；按 `SOCKS_CHECK_INTERVAL_MS` 定时重检；
  连续 `SOCKS_FAIL_THRESHOLD` 次失败自动摘除，下一次成功自动恢复；
- 选路：`SOCKS_STRATEGY=weighted`（平滑加权轮询，默认）或 `leastconn`；
- **熔断回退**：池内无存活节点 → 自动回退 croxy 网页会话模式；单次请求所有出口都失败时
  也会改走回退，**不会整体 502**；
- 后台改节点即时生效（`applyConfig`，无需重启）；
- 已知限制：出口统计是**进程内**计数（多 worker 各自独立），`todayBytes` 是估算值。

---

## 8. 数据模型与持久化

SQLite（`DATA_DIR/duckai.db`），WAL 模式。表：

| 表 | 关键字段 |
|---|---|
| `admin_user` | id, username, password_hash, created_at |
| `admin_session` | id, token_hash, user_id, expires_at, ip, ua |
| `api_key` | id, name, key_hash, prefix, created_at, last_used_at, quota_daily, expires_at, disabled |
| `request_log` | id, ts, kind, stream, status, queue_ms, upstream_ms, total_ms, client_wait_ms, retry_count, key_id, key_name, proxy_id, model, error_code, err_msg, tokens_est, resp_bytes |
| `image_asset` | id, file, prompt, model, width, height, key_id, proxy_id, created_at, bytes, mime, duration_ms |
| `proxy_node` | id, label, host, port, type, username, password, weight, enabled |
| `proxy_health` | proxy_id, checked_at, ok, latency_ms, error |
| `setting` | key, value（后台调参的持久化覆盖） |

时间统一 **epoch 毫秒整数**。

**画库元数据**：图片落盘时（`persistImages`）写入 `file/prompt/model/width/height/key_id/proxy_id/created_at`
——宽高由内置的 PNG/JPEG/GIF/WebP 头解析得到，不依赖任何原生库。
历史文件没有元数据时按文件名回填，prompt 标「未知」。图片**通过鉴权接口**
`GET /admin/api/images/:id/raw` 读取，不静态暴露 `output/`。

**备份**：`data/` 与 `duck-main/output/` 两个卷即可完整恢复（账号、key、统计、图片）。
SQLite 在线备份用 `sqlite3 duckai.db ".backup out.db"`（WAL 兼容）。

---

## 9. 可观测性

### 9.1 端点

| 端点 | 鉴权 | 用途 |
|---|---|---|
| `/health` | **API Key**（保持旧契约：鉴权后 `ok:true`，字段只增不改） | 存活 + 队列快照 |
| `/readyz` | 公开 | 就绪：DB 可写 + 至少一个上游可用 + captcha 可达；否则 503 并给出具体原因；退出中 `draining:true` |
| `/metrics` | 公开（仅聚合，无敏感信息） | JSON；`?format=prom` 输出 Prometheus 文本 |

`/metrics` 包含：队列深度、各通道在飞/等待、各上游成功失败、P50/P95/P99（排队/上游/总时长/首字节）、
429/503 计数、熔断状态、慢客户端次数、进程 RSS/heap。

### 9.2 慢请求日志

单请求总时长 ≥ `LOG_SLOW_REQUEST_MS`（默认 10s）时记录三段耗时：
`queueMs / upstreamMs / writeMs`，避免"慢"只有一句笼统结论。

### 9.3 日志

结构化日志（`LOG_FORMAT=json` 时输出单行 JSON，适合 docker json-file）；
内存环形缓冲最近 1000 条供 `/admin/api/logs` 读取；
日志级别可在线改（设置页），**永不打印完整 API Key**。

---

## 10. 部署

完整运维手册见 [`docs/OPS.md`](docs/OPS.md)，压测手册见 [`docs/LOADTEST.md`](docs/LOADTEST.md)。要点：

- **卷**：`./data`（SQLite + `api_key` + croxy 状态）与 `./duck-main/output`（图片）都必须挂；
- **HOST**：容器内 `0.0.0.0`（compose 覆盖），宿主只映射需要的端口；公网必须放在 TLS 反代后；
- **反代**：流式必须关闭缓冲（nginx `proxy_buffering off; proxy_cache off;` + 已带 `X-Accel-Buffering: no`），
  并且 `proxy_read_timeout` 要大于最长流的空闲时间；
- **停止**：`stop_grace_period: 45s`；tini 做 PID 1；SIGTERM 时 `/readyz` 立即 503 → 停接新连接 → 等在飞最多 30s → 强断 → flush → `exit 0`；
- **单副本**：默认形态；多副本需要外置状态（SQLite 换成网络数据库、会话与指标外置），**不在本次范围**，不要直接把当前镜像扩成多副本；
- **captcha 服务**：只监听 `127.0.0.1:9977`，不对外暴露。

---

## 11. 验证记录（必须真跑的部分）

> 本机环境：iOS 沙箱内 `node v24.20.0`（jitless），**没有 docker**，没有公网 socks 节点，
> 没有 numpy/onnxruntime。以下命令均为实际执行的真实输出（节选）。

### 11.1 单元/契约自检

一条命令跑全部（本机 `node --test a b` 只跑第一个文件，所以用了串行 runner）：

```bash
$ node test/run-all.js
✔ queue（公平调度/超时/双通道）        ℹ tests 8  ℹ pass 8  ℹ fail 0
✔ breaker（熔断/半开/窗口）            ℹ tests 5  ℹ pass 5  ℹ fail 0
✔ db（SQLite/迁移/批处理写）           ℹ tests 20 ℹ pass 20 ℹ fail 0
✔ auth（密码/会话/限流/多密钥）        ℹ tests 13 ℹ pass 13 ℹ fail 0
✔ admin-api（后台 HTTP 契约）          ℹ tests 19 ℹ pass 19 ℹ fail 0
✔ socks（SOCKS5 connector 端到端）     ℹ tests 11 ℹ pass 11 ℹ fail 0
✔ proxy（节点池/选路/健康/回退）       ℹ tests 24 ℹ pass 24 ℹ fail 0
✔ v1 契约 + 代理层                    v1-check: 16/16 passed
✔ 流式背压（慢客户端/ping/断连）       stream-check: 5/5 passed
✔ 优雅退出                            shutdown-check: 6/6 passed
✔ SOCKS 全链路（加节点→记账→摘除→回退→恢复） socks-flow-check: 8/8 passed

汇总：11/11 组通过，用时 55s
```

各文件单独看（同样真实输出）：

```bash
$ node --test test/queue.test.js
✔ 队列满立即 429，并带 Retry-After 与 X-Queue-Depth 所需的深度
✔ 单 key 超过 per-key 上限被 429（ERR_RATE_LIMITED）
✔ 跨 key 轮转：一个 key 灌满队列也不会饿死另一个 key
✔ 排队超时返回 429 + Retry-After，不无限期挂着
✔ chat 与 image 使用独立配额，慢图片不阻塞 chat
✔ 等待时长统计（P50/P95）与指标可用
✔ 优雅退出：排队中的请求得到 503，在飞请求能跑完
✔ 客户端断连（AbortSignal）时排队请求立即退出
ℹ tests 8   ℹ pass 8   ℹ fail 0

$ node --test test/breaker.test.js
ℹ tests 5   ℹ pass 5   ℹ fail 0

$ node test/stream-check.js
✔ 正常客户端完整收到分片与 [DONE] (455ms)
✔ 慢客户端被断开并 abort 上游（clientWriteMs） (1022ms)
✔ 空闲超过 pingMs 发送 : ping 心跳 (1014ms)
✔ 客户端断连立刻 abort 上游 (256ms)
✔ 上游远快于客户端时命中缓冲上限即断开 (57ms)
stream-check: 5/5 passed

$ node test/v1-check.js
✔ /v1/models 与 /models 结构不变
✔ 非流式 chat 响应字段与旧契约一致
✔ 流式 chat 分片顺序与 [DONE] 与旧契约一致
✔ 流式 + stream_options.include_usage 追加 usage 帧
✔ tool_calls 解析：finish_reason=tool_calls 且 arguments 为字符串
✔ images: url 格式 + 元数据落库（prompt/model/尺寸）
✔ images: b64_json 格式返回 base64
✔ /files/:name 只放行生成文件，拒绝路径穿越
✔ 队列满 → 429 + Retry-After + X-Queue-Depth（不是 500）
✔ 排队超时 → 429 ERR_QUEUE_TIMEOUT + Retry-After
✔ 熔断打开 → 503 ERR_CIRCUIT_OPEN，快速失败不排队
✔ 流式客户端断连 → abort 上游
v1-check: 16/16 passed

$ node test/shutdown-check.js
✔ 服务就绪（/readyz 200）
✔ SIGTERM 后 /readyz 立刻 503
✔ shutdown 在 30s 内完成且 exitCode=0
✔ 在飞请求全部结束（没有悬挂）
✔ 排队中的请求得到 503 ERR_SHUTTING_DOWN（不是悬挂/500）
✔ 数据库已 flush
shutdown-check: 6/6 passed

$ node --test test/socks.test.js    # 11/11
$ node --test test/proxy.test.js    # 24/24
```

SOCKS 端到端是**真的**走了一遍：本机用 `node:net` 起一个真 SOCKS5 服务器，
`undici.fetch('https://example.com')` 经它出去并完成 TLS：

```
[socks.test] https://example.com via 127.0.0.1:64343 -> status=200 bytesOut=1877 bytesIn=6302
             events=greeting,request,connect,connect-ok
```

### 11.2 压测（20 并发流式 5 分钟，需求 §2.11 第 1 项）

被测进程是把**真实生产代码**（Express + 鉴权 + 调度器 + 超时矩阵 + SseWriter + SQLite 批处理埋点）
组装起来、只把"上游对话"换成可编程替身的服务（`test/loadtest-server.js`）：

```bash
$ node test/loadtest-check.js --url http://127.0.0.1:8906 --key sk-loadtest \
    --concurrency 20 --duration 300 --only concurrent
[1/3] 20 并发流式对话 300s
  成功: 28120  429: 0（缺 Retry-After: 0）  5xx: 0
  状态分布: {"200":28120}
  TTFB   p50=5ms p95=8ms max=14ms
  总时长 p50=214ms p95=217ms max=226ms
  吞吐: 82080.7 KB  判定: 无 5xx=PASS  429 带 Retry-After=PASS  有成功请求=PASS
```

### 11.3 慢客户端（需求 §2.11 第 2 项）

1 个 1KB/s 客户端 + 19 个正常客户端：

```
慢客户端: status=200 读到 2989B 用时 2207ms
正常客户端 成功: 1791  429: 0  5xx: 0
  TTFB   p50=4ms p95=9ms
  总时长 p50=213ms p95=217ms        ← 基线 216ms，未受影响
判定: 正常客户端无 5xx=PASS  P95 不受影响=PASS
```

慢客户端本身由 `test/stream-check.js` 的"慢客户端"用例证明会被在 `clientWriteMs` 内断开并 abort 上游
（实测 1022ms 内断开，写入 862KB 后卡住即判死）。

### 11.4 上游故障（需求 §2.11 第 3 项）

把上游替身调成 100% 失败，10 并发打 8 秒：

```
状态分布: {"200":23,"503":9483}
失败样例: {"code":"ERR_CIRCUIT_OPEN","message":"upstream circuit is open, retry in 60s"}
熔断打开后单请求: status 503, 92ms, retry-after: 55
健康检查: queue.active=0, pending=0（无堆积）
```

→ 前 23 个请求走真实上游失败（502 语义），随后熔断器打开，**9483 个请求在 8 秒内被秒拒**，
队列没有堆积、进程没有 OOM。

### 11.5 优雅退出（需求 §2.11 第 4 项）

`test/shutdown-check.js` 在进程内驱动真实的 `shutdown('SIGTERM')`：

```
SIGTERM 前：在飞 8，排队 16
SIGTERM 后 /readyz = 503          （4ms 内摘流）
退出耗时 20461ms，exitCode=0，drained=true
在飞请求结果分布: {"200":8,"503":12}
排队请求结果: [503,503,503,503,429,429,429,429,429,429]
数据库文件 shutdown.db 大小 131072B
```

> 说明：本机 node 以 worker 线程运行，"子进程"没有真正的 OS 进程语义，`kill -TERM` 会直接杀掉
> 而不触发 handler（实测），所以这一项改为**直接调用同一段生产代码的 `shutdown()`**。
> Docker 里的真实 SIGTERM 路径（tini → node）需要在有 Docker 的机器上最终确认。

### 11.6 全链路手工验收（真实进程 + curl）

```bash
$ curl -s -H "Authorization: Bearer $KEY" localhost:8901/health      → 200 {"ok":true,...}
$ curl -s localhost:8901/health                                      → 401
$ curl -s -H "Authorization: Bearer $KEY" localhost:8901/v1/models   → 200
$ curl -s localhost:8901/readyz                                      → 200 {"ok":true,"status":"ready"}
$ curl -s localhost:8901/admin                                       → 后台页面（未构建时为中文提示页）

$ curl -X POST localhost:8901/admin/api/setup -d '{...}'             → 201
$ curl -X POST localhost:8901/admin/api/setup -d '{...}'             → 403 ERR_SETUP_DONE
$ curl -c jar -X POST localhost:8901/admin/api/login -d '{...}'      → 200 + Set-Cookie ds_admin
$ curl -b jar localhost:8901/admin/api/stats?window=24h              → 200 {...}
$ curl localhost:8901/admin/api/stats                                → 401

$ curl -b jar -X POST localhost:8901/admin/api/keys -d '{"name":"k1"}'  → 201 + 一次性明文
$ curl -H "Authorization: Bearer sk-...（新 key）" localhost:8901/v1/models  → 200
$ curl -b jar -X PATCH localhost:8901/admin/api/keys/1 -d '{"disabled":true}'
$ curl -H "Authorization: Bearer sk-...（新 key）" localhost:8901/v1/models  → 401（已禁用）
$ curl -H "Authorization: Bearer $OLD_LEGACY_KEY" localhost:8901/v1/models   → 200（旧 key 不受影响）
```

### 11.7 SOCKS 分流全链路（需求 §4.5 + §8）

`test/socks-flow-check.js` 全程用**真实进程 + 真实 HTTP 接口**，SOCKS 服务器是本机用
`node:net` 实现的真 SOCKS5（真握手、真转发）：

```
✔ 真实服务就绪（/readyz）
✔ 初始化管理员 + 登录拿 cookie
✔ 后台新增 socks5 节点 → /check 返回 ok        探测延迟 15ms
✔ 管理后台与 /metrics 显示 mode=socks
    chat 状态 502：{"error":{"message":"WebAssembly is not defined",...}}
    request_log: kind=chat status=502 proxy_id=1 total=1336ms
✔ 请求真的从该节点出去（request_log.proxy_id = 节点 id）
    摘除后 mode=croxy
    /readyz=200 upstream={"ok":true,"detail":"croxy mode, 0 session(s)"}
✔ 节点挂掉 → 自动摘除并回退 croxy（不整体 502）
    恢复后 mode=socks
✔ 节点恢复 → 自动回到 socks 模式
socks-flow-check: 8/8 passed
```

> 「chat 502」是**上游**不可用（jsdom 里的 PoW 脚本缺 `WebAssembly`，见 §12），
> 与 SOCKS 无关；这一条验的是「请求确实从该出口出去 + 记账正确 + 节点故障自动回退」。

### 11.8 管理后台（真实后端 + 真实浏览器）

不是用 mock 截图交差，而是**真实 `duck-main` 进程 + 真实 `/admin/api/*` + 浏览器**：

1. `node duck-main/server.js` 起服务（`admin/dist` 由 webpack 构建）；
2. 浏览器打开 `http://127.0.0.1:8901/admin` → 未登录自动跳 `/admin/login`；
3. 登录（cookie `ds_admin`）→ 总览页拿到真实 `/admin/api/stats`：请求总数、成功率、
   P95、在飞、队列水位（200，含 80%/100% 刻度）、chat/image 分通道配额（8 / 2，
   与 `config` 一致）、上游成功率、两面积图、最近请求表（真实 `request_log` 行）；
4. 控制台无 404、无报错；`/admin`（无尾斜杠）直接出页面，资源走
   `/admin/assets/*`（immutable 长缓存），缺失资源返回 404 而不是被 SPA 回退吞成 HTML。

截图（都在本仓库里，可直接看）：

| 目录 | 内容 |
|---|---|
| [`docs/screenshots/`](docs/screenshots) | 我用真实后端 + 真实浏览器截的 3 张：`admin-01-dashboard-real.jpg`（总览，含真实数据与两张面积图）、`admin-02-keys-real.jpg`（密钥列表，真实 demo-key）、`admin-03-gallery-real.jpg`（画廊 masonry，真实 PNG 文件） |
| [`admin/screenshots/`](admin/screenshots) | 前端交付的 14 张：8 个页面的桌面版（1440px）+ 375px 窄屏版；`03-dashboard-real-desktop.jpg` 与 `09-dashboard-real-375.jpg` 是**真实后端 8930**，其余用 mock 数据补充视觉细节的**文件名带 `-mock` 且页面右下角有 `v0.1.0-mock` 标记**。缺 `login-375`/`setup-375`（登录页在 <640px 为单列居中卡片，未单独截图） |

种子数据（截图用）由 `test/seed-demo.js` 写入，prompt 一律带 `[demo]` 前缀，不与真实数据混淆。

### 11.11 重启持久化（对应 §8 的「docker compose restart 后都还在」）

用**同一个** `DATA_DIR` 起第二个进程（等价于容器重启，只是少了 Docker 层）：

```
readyz: 200
bootstrap: {"needsSetup":false,...}        ← 管理员账号还在，不会再次要求初始化
login → 200 + ds_admin cookie              ← 密码哈希（scrypt）还在
GET /admin/api/keys    → ["demo-key"]      ← 密钥还在
GET /admin/api/stats   → requests 119      ← 统计还在（1 条差值是另一进程批处理未落库，属预期）
GET /admin/api/images  → 6 张              ← 画廊元数据与文件都还在
```

SQLite 在 `./data`、图片在 `./duck-main/output`，两个卷都在 compose 里，所以重建容器不会丢。

### 11.10 前端构建体积（实测）

```
runtime          1.8 KB gz      react-vendor   80.0 KB gz
ui-vendor       31.9 KB gz      vendor         28.9 KB gz
main            13.1 KB gz      main.css       11.0 KB gz
page-login       2.2 KB gz
────────────────────────────────────────────────
首屏 JS 158.3 KB gz + 首屏 CSS 11.0 KB gz = 169.3 KB gz

其余路由 chunk（懒加载，不进首屏）：
page-dashboard 6.9 / page-keys 6.7 / page-gallery 5.6 / page-proxies 6.4 /
page-logs 4.0 / page-settings 5.3 / page-setup 3.4（KB gz）
charts         102.8 KB gz   ← 仅 dashboard 懒加载
```

预算 250KB gzip → **达标**（实测首屏 169.3KB）。`cd admin && node node_modules/typescript/bin/tsc --noEmit`
= 0 错误；`webpack --mode production` = `compiled successfully`。

### 11.9 部署产物（静态审查 + 可验证部分）

| 产物 | 状态 |
|---|---|
| `Dockerfile` | 3 阶段（前端构建 → 生产依赖 → 运行时）；`node:24-bookworm-slim` + tini(PID1) + `USER node:node`(非 root) + `HEALTHCHECK` 打 `/readyz`（`--start-period=90s`）；captcha 依赖装在 `/opt/venv`（避开 PEP 668）；基础镜像用 node:24 的理由是**免原生编译**且与本机验证过的运行时一致（`db/driver.js` 同时支持 `node:sqlite` 与 better-sqlite3，回 node:20 的做法写在 Dockerfile 末尾注释） |
| `docker-compose.yml` | 双卷（`./data` + `./duck-main/output`）、`HOST=0.0.0.0`、`stop_grace_period: 45s`（> start.sh 40s > 服务端 drain 30s）、`logging` json-file 10m×3、单副本说明、可选的 `mem_limit/cpus/read_only` |
| `start.sh` | 重写信号与清理：任一子进程退出 → TERM 另一个 → 等 `SHUTDOWN_GRACE_S`(40s) → KILL → `wait` 回收 → 以**退出进程的退出码**结束；SIGTERM=0 / SIGINT=130；不再依赖会失效的 `trap ... EXIT`；兼容没有 `wait -n` 的 bash |
| `.env.example` | 41 个可调参数 **100% 覆盖** `config.js` 的 SETTINGS（机器校验，0 缺失），旧变量（`MAX_QUEUE`/`MAX_CONCURRENCY`/`REQUEST_TIMEOUT_MS`）继续生效且含义不变 |
| healthcheck 命令 | 对真实进程实测：`/readyz` → 200 `{"ok":true,"status":"ready",...}`，`node -e "fetch(...)"` 退出码 0 |
| `bash -n start.sh` | **本机不可用**：这里的 `bash` 是应用内置模拟器，不解析任何 bash 选项（`bash -n` 会把 `-n` 当脚本路径）。改用真实 bash 语法解析器（`bash-parser`）校验通过，并另外做了 15 项结构断言（trap 覆盖、双 PID TERM、等待有超时、KILL 兜底、退出码不丢等）|
| `docker build` / `docker compose up` | **未验证**（本机没有 docker，无法安装）——见 §12 |

压测工具链自测（`scripts/loadtest.js`，假上游）：20 并发 × 30s → 922 请求、QPS 30.1、0 5xx、0 429、`truncated=0`、checks 6 项 PASS；慢客户端 19+1（1KB/s）×15s → 正常桶 P95 661.6ms → 703.8ms（+6%），慢桶独立统计；上游 100% 故障 → 5306 请求全部快速失败、无挂死、内存不涨。

### 11.7 内存浸泡（需求 §2.11 "RSS 30 分钟增长 < 20%"）

两轮实测（被测进程 = 真实生产代码组装的服务，`test/loadtest-server.js`）：

```bash
# ① 30 分钟长跑（10 并发流式）
$ node test/soak-check.js --url http://127.0.0.1:8909 --key ... --concurrency 10 --duration 1800
浸泡 1802s，并发 10，完成 84657 个流式请求
状态分布: {"200":84657}
RSS 起始均值 981.9MB → 结束均值 1169.1MB，峰值 1731.7MB
RSS 增长率: 19.07%（阈值 20%）→ PASS

# ② 4 分钟短跑（同时看 JS heap —— 本机 RSS 与宿主进程共享，heap 才是服务自己的内存）
$ node test/soak-check.js ... --concurrency 10 --duration 240
浸泡 240s，并发 10，完成 11280 个流式请求
状态分布: {"200":11280}
RSS 起始均值 1078.0MB → 结束均值 1107.6MB，峰值 1170.8MB
RSS 增长率: 2.75%（阈值 20%）→ PASS（本机 RSS 与宿主共享，仅供参考）
JS heap 起始均值 16.00MB → 结束均值 16.83MB
JS heap 增长率: 5.23%（阈值 20%）→ PASS
```

> 口径说明：本交付环境的 node 以 **worker 线程**运行，被测服务与宿主/采样器共享同一进程，
> 所以 RSS 绝对值（~1GB）不能代表服务本身（空进程基线就有 ~940MB），只能看趋势；
> 部署环境请用 `docker stats` 或 `/metrics` 的 `process.rssBytes` 重新采一次 30 分钟。
> JS heap 从 16.00MB 涨到 16.83MB（+5.23%），没有持续增长迹象。

---

## 12. 未验证项与原因

> 以下项目**没有**在本机验证通过，原因均为环境限制，不是"跑通了没写"。

| 未验证 | 原因 | 你可以怎么验 |
|---|---|---|
| `docker compose up -d --build` 全流程 | 交付环境是 iOS 沙箱，**没有 docker**（无法安装、也无容器运行时） | 在有 Docker 的机器上执行 README §1.1 三条命令；Dockerfile/compose 已按多阶段 + tini + 非 root + `/readyz` healthcheck 写好 |
| 真实 duck.ai 上游的 chat / 出图成功 | `pow.js` 用 jsdom 执行 duck.ai 的 PoW 脚本，而 jsdom 的 VM 上下文里没有 `WebAssembly` → 本机必然报 `WebAssembly is not defined`；此外 captcha 需要 numpy/onnxruntime，**本机无法安装**（原生扩展） | 在部署环境（有 captcha 服务 + 能访问 croxy/duck.ai）跑 `curl /v1/chat/completions` |
| captcha ONNX 服务 | 同上：`onnxruntime`/`numpy`/`Pillow` 是原生扩展，本机装不上 | 部署环境 `python3 -m pip install -r captcha/requirements.txt` 后自检 `/readyz` |
| 真实公网 SOCKS5 节点 | 手上没有可用节点与凭据 | 后台「代理池」加节点 → `/check` ok → 发 chat → `request_log.proxy_id` 显示该节点 → 停节点 → 自动回退 |
| 管理后台个别交互在**真实后端**上的点验 | 已用真实后端验收：登录跳转、总览（真实 stats/series/请求表）、密钥列表、画廊（真实 PNG）、setup 三步 stepper、静态资源与 404 行为。**未逐项点验**的是：⌘K 搜真实图片 prompt、lightbox 下载真实 PNG、代理权重 PATCH 真实生效、批量重测、设置页 21 项逐项 PATCH（其中 `queue.maxGlobal` 已实测即时生效 200→150→200） | 部署环境按 `admin/screenshots/` 的页面清单点一遍 |
| 多副本 / 多 worker 的指标聚合 | 明确不在本次范围（需要外置状态） | 见 §3.4 说明 |
| 30 分钟浸泡的绝对值 | 本机 node 是**单进程 worker 线程**模型，被测服务与宿主/采样器共享同一进程，RSS 绝对值包含宿主开销，只能看趋势 | 部署环境用 `docker stats` 或 `/metrics` 的 `process.rssBytes` 采 30 分钟 |
| 多 worker（`WORKERS>1`）的 cluster 行为 | 本机 node 以 **worker 线程**模拟子进程，`cluster.fork()` 在本沙箱里会退化成同一进程（实测 worker 永远拿不到 `cluster.worker`）；默认 `WORKERS=1` 单进程是已验证形态，cluster 代码按 Node 官方语义编写但需要在真机上确认 | 部署环境 `WORKERS=4 docker compose up` 后看 `/health` 的 `worker.pid` 是否分布 |
| `scripts/loadtest.js` 的早期版本 | 曾因 `reader.read()` 在 abort 后不 reject 而在本沙箱挂死；**已修复**（fetch/read 与 `stopPromise` 竞速 + 看门狗 + 结束显式 `exit`），本机实测 5c×12s = 280 请求、checks 6 项全 PASS、exit 0；20c×30s = 922 请求、0 5xx、0 429 | `node scripts/loadtest.js --help` |

---

## 13. 目录结构

```
duckai-stack/
├── duck-main/                 # 主服务
│   ├── server.js              # 组装 + cluster + 优雅退出
│   └── src/
│       ├── config.js          # 配置中心（env + DB setting，可热改）
│       ├── openai.js          # OpenAI 契约层（从旧实现逐字迁移）
│       ├── db/                # SQLite、迁移、批处理写、仓储
│       ├── auth/              # API Key、管理员会话、登录限流
│       ├── queue/             # 公平调度器
│       ├── http/              # SseWriter（背压）、超时矩阵
│       ├── upstream/          # 熔断器、重试退避
│       ├── proxy/             # SOCKS5 connector、节点池、健康、回退
│       ├── observability/     # 日志、指标
│       ├── images/            # 图片尺寸解析（画库元数据）
│       └── routes/            # v1 / 系统端点 / 后台 API / 后台静态托管
├── admin/                     # 管理后台前端（React+TS+Tailwind，webpack 构建）
├── croxy/                     # croxy 代理与网页会话（原有）
├── captcha/                   # ONNX 验证码服务（原有，只监听 127.0.0.1）
├── scripts/                   # 压测与联调脚本
├── test/                      # 契约/并发/流式/退出/压测自检
├── docs/                      # 契约、运维、压测手册
├── Dockerfile  docker-compose.yml  start.sh  .env.example
└── README.md
```

---

## License

MIT（见 [LICENSE](LICENSE)）。本项目仅做协议适配与代理调度，不改变 duck.ai 的服务条款适用性，
请自行确认上游服务的合规使用边界。
