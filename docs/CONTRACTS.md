# 内部契约（团队并行开发的唯一约定）

> 本文件由 lead 维护。**只有 lead 修改本文件**。任何模块的接口以此为准；
> 实现方若确需变更契约，先告知 lead，由 lead 改本文件并通知所有成员。

## 0. 运行环境事实（务必遵守，已实测）

- 仓库：`/home/dsh/Documents/Duck.AI/duckai-stack`（分支 `feat/admin-platform`）。
- 本机是 iOS 上的 Node 沙箱：`node v24.20.0`，**没有 npm/npx**，用 `pnpm`；
  **没有 docker**，不能起容器；没有 `ps/kill/top/lsof`。
- 原生二进制全部不可用：`better-sqlite3`、`esbuild`（因此 **Vite 不可用**）、
  任何 `*.node`。`numpy/Pillow/onnxruntime` 不可安装（captcha 服务无法在本机跑）。
- 可用：`node:sqlite`（`DatabaseSync`，同步 API，与 better-sqlite3 接口几乎一致）、
  `node:test`、`webpack 5`（纯 JS）、`tailwindcss@3` CLI（纯 JS）、`tsc`（纯 JS）、
  `rollup` 的 wasm 版（不推荐）。
- **`require.main === module` 在本机恒为 false**（node 以 worker 包装运行文件），
  脚本要直接执行顶层 `main()`，不要用 `require.main` 守卫。
- 用 `node node_modules/<pkg>/bin/<file>.js` 或 `node node_modules/.pnpm/...` 调 CLI；
  `node_modules/.bin/*` 是 bash 包装脚本，**不能**直接 `node node_modules/.bin/x`。
- 每次 `bash` 调用是全新 shell；`&` 不会真正后台化。要起服务用 `run_in_background`。
- 不要 `git commit`/`git push`（lead 统一提交），可以看 `git diff`。
- 不要动别人的文件（见第 1 节所有权）。需要对方改动就用消息说明。

## 1. 文件所有权（写作用域）

```
lead:
  duck-main/server.js
  duck-main/src/config.js
  duck-main/src/queue/**            # scheduler / lanes
  duck-main/src/http/**             # sse-writer / timeouts / respond
  duck-main/src/upstream/**         # breaker.js / retry.js（仅这两个文件）
  duck-main/src/observability/**    # metrics / logger / slow-log
  duck-main/src/routes/v1.js        # OpenAI 契约（逐字保留行为）
  duck-main/src/routes/system.js    # /health /readyz /metrics
  duck-main/src/routes/admin-static.js
  duck-main/src/workers.js
  docs/**  README.md  .env.example
  test/*.test.js 中除下列之外的

data-auth:
  duck-main/src/db/**               # driver/index/migrate/writer/repo/*
  duck-main/src/auth/**             # api-key / admin-session / password / login-limit
  duck-main/src/routes/admin-api/** # 所有 /admin/api/**
  test/db.test.js  test/auth.test.js test/admin-api.test.js

socks-proxy:
  duck-main/src/proxy/**            # socks5 connector / upstream manager / health / selection
  test/socks.test.js  test/proxy.test.js

ops:
  Dockerfile  docker-compose.yml  start.sh  .dockerignore
  scripts/**                        # 压测与运维脚本
  docs/OPS.md  docs/LOADTEST.md

ui:
  admin/**                          # 前端工程（含构建产物 admin/dist）
```

`admin/dist` 是构建产物，由 ui 负责生成；lead 只读取并托管。

## 2. 配置模块 `duck-main/src/config.js`

```js
const config = require('../config');
config.get()                 // 当前生效配置快照（对象；每次调用返回新对象，勿长期持有）
config.value('queue.maxGlobal')  // 点路径取值
config.set(key, value)       // 运行时修改（内存），校验类型/范围；返回 {ok,error?}
config.SETTINGS              // 可调参数清单：[{key,type:'int'|'bool'|'string',default,min,max,label,unit,restart?,danger?}]
config.loadDbOverrides(rows) // 启动时由 db 读出 setting 表覆盖；lead 调用
config.onChange(fn)          // 订阅变更（用于把新值推给 pool/queue）
```

约束：**新变量必须有默认值**；**旧 .env 变量（见原 .env.example）含义与默认值不变**。
所有超时/并发/池大小都从 `config.get()` 现取（不缓存到模块顶层），以保证"改完即时生效"。

## 3. 数据库 `duck-main/src/db/index.js`

```js
const { openDatabase, db } = require('../db');
openDatabase({ file, busyTimeoutMs })   // 建库+PRAGMA+跑迁移；幂等
db.get(sql, params) / db.all(sql, params) / db.run(sql, params)   // 同步读（鉴权/少量写）
db.write(sql, params)      // 入批处理队列：内存环形缓冲，每 200ms 或 50 条事务落库
db.flush()                 // 同步 flush（退出前调用）
db.healthy()               // 最近一次写入是否成功（/readyz 用）
db.migrate()               // 自动在 openDatabase 内执行
```

驱动：优先 `node:sqlite`（Node ≥22.5 内置，本机用它），回退 `better-sqlite3`（Docker
里 node:20 用它）。两者同步 API 一致。WAL + `synchronous=NORMAL` + `busy_timeout=5000`。

表结构见 `duck-main/src/db/migrations/001_init.sql`，字段以提示词第 5 节为最小集：
`admin_user, admin_session, api_key, request_log, image_asset, proxy_node,
proxy_health, setting`。时间统一 **epoch 毫秒 INTEGER**。

`request_log` 额外字段（在高并发下必须有的观测维度）：`kind('chat'|'image'|'other')`,
`stream(0|1)`, `client_wait_ms`, `retry_count`, `err_msg`。

### 3.1 仓储层（data-auth 提供，lead/其余模块消费）

```js
const repo = require('../db/repo');
repo.keys.list() / repo.keys.create({name,quota_daily,expires_at}) -> {id, plaintext}
repo.keys.findByHash(sha256hex) -> row|null
repo.keys.update(id, patch) / repo.keys.remove(id) / repo.keys.resetQuota(id)
repo.keys.touch(id)                       // 更新 last_used_at（走批处理）
repo.requestLog.insert(row)
repo.images.insert(row) / list({limit,offset,filters}) / get(id) / remove(id)
repo.proxies.crud.../ list() / setHealth(id, {ok,latency_ms,error})
repo.settings.all() / set(key,value)
repo.stats.query({window})                 // 见第 5 节 /admin/api/stats
```

## 4. 调度器 `duck-main/src/queue/scheduler.js`

```js
const { Scheduler } = require('../queue/scheduler');
const scheduler = new Scheduler({ config });
scheduler.run({ lane:'chat'|'image', keyId, label, signal }, async (ctx) => {...})
  // ctx: { queuedAt, startedAt, keyId, lane, aborted }
  // 命中上限/超时 -> reject(err)，err.status/err.code 已设好（见 §6 状态码）
scheduler.snapshot()   // { lanes: {chat:{active,waiting,max}, image:{...}},
                       //   global:{active,pending,max}, perKey:[{keyId,pending,active}],
                       //   queueDepth, dropped, timeouts, waitP50Ms, waitP95Ms }
scheduler.close()
```

规则（提示词 §2.2 的硬要求）：
- 全局排队上限默认 200（`queue.maxGlobal`），每 key 默认 16（`queue.maxPerKey`）。
- 跨 key 轮转（round-robin，单 key 不可连续占满）；同 key FIFO。
- 排队超时默认 30s → `429 ERR_QUEUE_TIMEOUT` + `Retry-After`。
- 队列满立即 `429 ERR_QUEUE_FULL` + `Retry-After` + `X-Queue-Depth`。
- chat / image **独立配额**（`chat.maxConcurrency` / `image.maxConcurrency`），互不阻塞。
- 上游池忙不再直接 429：请求先入队等会话，只有超时才 429（池等待由 `pool.acquire()` 负责，
  其等待时间计入排队超时预算）。

## 5. 管理后台 HTTP 契约（ui 消费 / data-auth 实现）

- 统一 JSON；时间都是 **epoch 毫秒数字**。
- 错误：HTTP 4xx/5xx + `{"error":{"message":"...","code":"ERR_XXX"}}`。
- 鉴权：**后台只认 cookie** `ds_admin`（httpOnly, SameSite=Lax, 7 天, 生产 Secure）。
  未登录一律 `401 {"error":{"code":"ERR_UNAUTHORIZED"}}`。
- API Key **不能**当后台凭证；后台 cookie **不能**访问 `/v1/*`。
- 所有响应 `Cache-Control: no-store`。

| 方法 | 路径 | 请求 | 响应 |
|---|---|---|---|
| GET | `/admin/api/bootstrap` | – | `{needsSetup:bool, authed:bool, version:string}` |
| POST | `/admin/api/setup` | `{username,password}` | `201 {ok:true}`；已有管理员 → `403 ERR_SETUP_DONE` |
| POST | `/admin/api/login` | `{username,password}` | `200 {username}` + Set-Cookie；`401 {attemptsLeft}`；`429 {retryAfter}` |
| POST | `/admin/api/logout` | – | `200 {ok:true}` |
| GET | `/admin/api/me` | – | `{username, created_at}` |
| POST | `/admin/api/password` | `{current, password}` | `200`，作废其他会话 |
| GET | `/admin/api/keys` | `?q=` | `{items:[Key]}` |
| POST | `/admin/api/keys` | `{name, quota_daily?, expires_at?}` | `201 {item:Key, key:"sk-..."}`（明文仅此一次） |
| PATCH | `/admin/api/keys/:id` | `{name?,disabled?,quota_daily?,expires_at?}` | `{item}` |
| POST | `/admin/api/keys/:id/reset-quota` | – | `{item}` |
| DELETE | `/admin/api/keys/:id` | – | `{ok:true}` |
| GET | `/admin/api/stats` | `?window=1h\|24h\|7d\|30d` | `{window, requests, successRate, p50Ms, p95Ms, chatCount, imageCount, tokensEst:{value,estimated:true}, queueP95Ms, inflight, queueDepth, queueMax, lanes:{chat:{active,waiting,max}, image:{active,waiting,max}}, upstreams:[{id,name,requests,successRate}], series:[{t,requests,errors,latencyP95}]}`（`t`=epoch ms 桶起点） |
| GET | `/admin/api/requests` | `?limit=50&offset=0&status=` | `{items:[{id,ts,kind,path,status,queue_ms,upstream_ms,total_ms,key_id,key_name,proxy_id,error_code}] , total}` |
| GET | `/admin/api/images` | `?limit&offset&key_id&model&from&to` | `{items:[Image], total}` |
| GET | `/admin/api/images/:id/raw` | – | 图片二进制（需 cookie） |
| DELETE | `/admin/api/images/:id` | – | `{ok:true}` |
| GET | `/admin/api/proxies` | – | `{items:[Proxy], mode:'socks'\|'croxy'}` |
| POST | `/admin/api/proxies` | `{label,host,port,type:'socks5',username?,password?,weight?,enabled?}` | `201 {item}` |
| PATCH | `/admin/api/proxies/:id` | 同上可选字段 | `{item}` |
| DELETE | `/admin/api/proxies/:id` | – | `{ok:true}` |
| POST | `/admin/api/proxies/:id/check` | – | `{item}` |
| POST | `/admin/api/proxies/check-all` | – | `{items}` |
| GET | `/admin/api/logs` | `?level=&limit=200&since=` | `{items:[{ts,level,msg,fields}]}` |
| GET | `/admin/api/settings` | – | `{items:[{key,type,value,default,min,max,unit,label,danger,restart}]}` |
| PATCH | `/admin/api/settings` | `{key,value}` | `{item}` |

数据结构：

```ts
Key  = {id, name, prefix, created_at, last_used_at, quota_daily, expires_at, disabled,
        request_count, quota_used_today}
Image= {id, file, prompt, model, width, height, key_id, proxy_id, created_at}
Proxy= {id, label, host, port, type, username, weight, enabled,
        health:{ok, latency_ms, checked_at, error},
        stats:{requests, successRate, avgLatencyMs, todayBytes}}
```

**托管**：
- `GET /admin`、`/admin/*`（非 `/admin/api/*`）→ 返回 `admin/dist/index.html`（SPA 回退）。
- 静态资源 `/admin/assets/*` → `admin/dist/assets/*`，`Cache-Control: public,max-age=31536000,immutable`。
- `admin/dist` 不存在时返回一段中文提示页（提示先 `npm --prefix admin run build`），HTTP 503。

## 6. 状态码语义（写进 README，代码不得违反）

| 码 | 用途 | code 常量 |
|---|---|---|
| 400 | 参数错误 | `ERR_BAD_REQUEST` / `ERR_BAD_IMAGE` |
| 401 | 鉴权失败（API Key 或后台 cookie 缺失/无效） | `ERR_UNAUTHORIZED` |
| 403 | 越权 / setup 已完成 | `ERR_FORBIDDEN` / `ERR_SETUP_DONE` |
| 404 | 不存在 | `ERR_NOT_FOUND` |
| 418 | 上游验证码异常（保留现状） | `ERR_CAPTCHA_*` |
| 429 | 队列满 / 排队超时 / 限流 | `ERR_QUEUE_FULL` `ERR_QUEUE_TIMEOUT` `ERR_RATE_LIMITED` `ERR_QUOTA_EXCEEDED` |
| 502 | 上游单次失败、重试耗尽 | `ERR_UPSTREAM` |
| 503 | 上游整体不可用 / 未就绪 / 熔断 | `ERR_CIRCUIT_OPEN` `ERR_NOT_READY` |
| 451 | 上游内容策略 | `ERR_UPSTREAM_POLICY` |

**禁止用 500 表达"忙"。**

## 7. 上游与代理层

```js
// lead 使用；socks-proxy 实现
const { UpstreamManager } = require('./proxy/manager');   // 由 socks-proxy 提供
mgr.chat(params) / mgr.generateImage(prompt, opts)           // 与现有 runner 同签名
mgr.acquire({ lane, signal, timeoutMs })                     // 拿一条上游会话（池忙时等待）
mgr.snapshot()                                               // {mode, sessions:[], proxies:[]}
mgr.applyConfig()                                            // 配置变更后热生效
mgr.close()
```

- `mode`: `socks`（有存活 socks 节点）| `croxy`（回退网页会话）。
- 熔断/健康/重试：见提示词 §2.4。流式已 flush 后**禁止**重试。
- SOCKS5 实现方式必须写进 README（选 a：自定义 undici connector）。

## 8. 观测

```js
const { metrics } = require('./observability/metrics');
metrics.inc('requests_total', {lane,status})
metrics.observe('queue_wait_ms', ms, {lane})
metrics.snapshot()            // JSON 指标
metrics.prometheus()          // Prometheus 文本（/metrics 同时支持 ?format=prom）
```

`/health`（鉴权后 `ok:true`，字段只增不减）、`/readyz`（公开，DB 可写 + 至少一个上游 +
captcha 可达；不可用 503 `ERR_NOT_READY`）、`/metrics`（公开只读聚合，不含密钥/用户名）。

## 9. 前端 `admin/`

- 技术：React 19 + TS + Tailwind 3 + **webpack 5**（替代 Vite，原因：本机 esbuild
  原生二进制不可用，见 §0；构建产物等价：代码分割 + terser 压缩）+ Recharts +
  Radix 原语（shadcn/ui 风格封装）+ lucide-react + cmdk。
- 构建：`npm --prefix admin run build` → `admin/dist/`（`index.html` + `assets/*.js|css`）。
  必须在**本机**能成功构建，`webpack.config.cjs` + `postcss.config.cjs`。
- 路由：`/admin` `/admin/login` `/admin/setup` `/admin/keys` `/admin/gallery`
  `/admin/proxies` `/admin/logs` `/admin/settings`；SPA 内部路由用 history API，
  **base 为 `/admin/`**（`publicPath: '/admin/assets/'`）。
- 首屏 JS < 250KB gzip（路由级 `React.lazy` + `splitChunks`），构建后需报告实测值。
- 设计基调严格按提示词 §3.1（#0B0F14 / #111820 / rgba(255,255,255,.06) / #22D3A5 /
  圆角 12-16px / tabular-nums / 150-200ms ease-out / prefers-reduced-motion / 中文界面 /
  lucide 图标，禁止 emoji 图标）。
- 开发期联调用 `scripts/dev-admin.sh`（webpack watch + 代理到 8899），由 ops 提供。

## 10. 消息与协作

- 需要对方接口就发消息（`send_message`），不要直接改对方文件。
- 完成后报告：改了哪些文件、怎么验证的、没验证的写清原因。
