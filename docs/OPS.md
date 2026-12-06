# 运维手册（OPS）

> 面向部署与值班的人：怎么装、怎么备份、怎么接反代、出事看哪里。
> 压测方法与判定标准见 [`LOADTEST.md`](./LOADTEST.md)；接口契约见 [`CONTRACTS.md`](./CONTRACTS.md)。
>
> 本文所有数字都来自代码默认值（`duck-main/src/config.js` 的 `SETTINGS`）。
> **本机（iOS 沙箱）没有 docker**，所以「`docker compose up` 全流程」属于未验证项，
> 见 [§12 验证边界](#12-验证边界哪些在这里没验证)。

---

## 1. 部署形态

| 形态 | 命令 | 适用 |
|---|---|---|
| Docker Compose（推荐） | `docker compose up -d --build` | 长期运行、需要卷/日志轮转/优雅退出 |
| 裸机 | `bash start.sh` | 无 Docker、或本机调试 |
| 单进程直启 | `node duck-main/server.js` | 只调后端、不要 captcha 时（`CAPTCHA_ENABLED=0`） |

**单副本**：状态都在本机（SQLite + 文件），只能跑 1 个容器实例。
原因、后果和扩容路线见 [§10](#10-单副本限制与扩容路线)。

---

## 2. Docker 部署（推荐）

### 2.1 首次部署

```bash
git clone <repo> duckai-stack && cd duckai-stack

cp .env.example .env
# 至少要改这三项：
#   HOST=0.0.0.0            # 容器里 compose 已强制覆盖，裸机部署必须改
#   API_KEY=sk-<随机>        # 留空会生成到 data/api_key（可以，但要能从容器里取）
#   ADMIN_COOKIE_SECURE=1   # 走 https 时保持默认（NODE_ENV=production 默认 1）

mkdir -p data duck-main/output
# 容器以 uid/gid 1000:1000（官方 node 镜像的 node 用户）运行。
# 宿主机目录若不属于 1000，容器写不进去：
sudo chown -R 1000:1000 data duck-main/output

docker compose up -d --build
docker compose logs -f duckai        # 看到 [boot] listening + prewarm 日志
```

### 2.2 部署后自检

```bash
curl -s localhost:8899/readyz                # 200 {"ok":true,"status":"ready",...}
curl -s localhost:8899/health -H "Authorization: Bearer $API_KEY"   # 200 ok:true
curl -s localhost:8899/metrics | head -c 300 # 公开只读聚合指标
docker inspect --format '{{.State.Health.Status}}' duckai-stack  # healthy
```

首次打开 `http://<host>:8899/admin` 会跳 `/admin/setup` 建管理员；只能建一次。

### 2.3 为什么基础镜像是 node:24（不是 node:20）

- `duck-main/src/db/driver.js` 优先用 **`node:sqlite`**（Node ≥ 22.5 内置）。
- 这样**完全不需要原生编译**：没有 better-sqlite3、没有 node-gyp、没有 python3-dev/make/g++，
  镜像停留在 slim，构建快、升级 node 不用重编。
- 代价：`node:sqlite` 在 Node 24 仍标注 experimental（API 稳定、无需 flag）；
  需要回到 Node 20 时，改 `Dockerfile` 的 `NODE_IMAGE` 并按文件末尾注释装 better-sqlite3。

### 2.4 镜像里有什么

| 内容 | 位置 | 说明 |
|---|---|---|
| 管理后台 | `/app/admin/dist` | 前端构建阶段产出，`/admin` 托管 |
| node 依赖 | `/app/node_modules` | `npm install --omit=dev`，无 devDependencies |
| captcha Python 依赖 | `/opt/venv` | venv 装 numpy/onnxruntime/Pillow，`PYTHON=/opt/venv/bin/python` |
| 入口 | `tini` → `bash start.sh` | 非 root（uid 1000），`STOPSIGNAL SIGTERM` |

### 2.5 目录权限出问题时的表现

容器内以 uid 1000 运行，若 `./data` 属于 root：

- 启动日志出现 `SQLITE_CANTOPEN` / `EACCES`，`/readyz` 返回 503（`db` 项失败）；
- `docker inspect` 显示 `unhealthy`。

修复：`sudo chown -R 1000:1000 data duck-main/output`。
若要换 uid：compose 里加 `user: "1001:1001"` 并同步 chown。

---

## 3. 裸机部署（不用 Docker）

前提：Node ≥ 24（推荐，`node:sqlite` 无需 flag）或 ≥ 22.5（可能需要 `--experimental-sqlite`）。

```bash
# 1) node 依赖（workspaces: croxy + duck-main）
npm install            # 或 pnpm install

# 2) 管理后台（可选；不构建时 /admin 返回 503 提示页，/v1 不受影响）
npm --prefix admin install
npm --prefix admin run build      # 产物 admin/dist/

# 3) captcha 的 Python 依赖（建议 venv，避免污染系统包）
python3 -m venv .venv && . .venv/bin/activate
pip install -r captcha/requirements.txt
export PYTHON="$PWD/.venv/bin/python"

# 4) 配置与启动
cp .env.example .env
bash start.sh
```

`start.sh` 的行为：

- 拉起两个子进程：`captcha/server.js`（默认 127.0.0.1:9977）与 `duck-main/server.js`；
- **任一子进程退出 → 立刻给另一个发 SIGTERM → 最多等 `SHUTDOWN_GRACE_S`（默认 40s）
  → 还在就 SIGKILL → 回收 → 以退出进程的退出码结束**；
- 收到 SIGTERM/SIGINT（`docker stop` / Ctrl-C）→ 两个子进程都收到 SIGTERM →
  等待/强杀 → 不残留（SIGTERM 退出 0，SIGINT 退出 130）；
- `CAPTCHA_ENABLED=0` 可只跑 duck-main；`SKIP_DEPS_INSTALL=1` 跳过启动时的联网安装。

> 为什么不用 `wait -n` 单一路径：bash 3.2（macOS 默认）没有 `wait -n`。
> 脚本先探测能力，有就用 `wait -n`，没有就退化为轮询 `jobs -pr`，两种模式下信号清理逻辑相同。

---

## 4. 卷、备份与恢复

### 4.1 需要持久化的东西

| 卷 | 内容 | 丢了会怎样 |
|---|---|---|
| `./data` | `duckai.db`（SQLite：账号/key/请求日志/图片元数据/设置）、`api_key`（旧版单 key）、`croxy_front.json`（前端探测缓存） | 后台账号、所有 API key、统计、画廊元数据全丢（图片文件还在但没法索引） |
| `./duck-main/output` | 生成的图片文件 | 画廊里的图片 404 |

### 4.2 SQLite 在线备份（推荐）

WAL 模式下**不要**直接 `cp` 数据库文件（可能拷到不一致快照）。用 SQLite 自己的备份 API：

```bash
# 在宿主机执行（容器里没装 sqlite3 CLI，用宿主机的）
mkdir -p backups
sqlite3 data/duckai.db ".backup 'backups/duckai-$(date +%Y%m%d-%H%M%S).db'"
sqlite3 backups/duckai-*.db "PRAGMA integrity_check;"   # 期望 ok
```

或者冷备（要求短暂停机，最稳）：

```bash
docker compose stop duckai          # 会优雅退出并 flush DB
tar czf backups/data-$(date +%F).tgz data
docker compose start duckai
```

图片目录：

```bash
rsync -a --delete duck-main/output/ backups/output-$(date +%F)/
```

一键打包（含元数据与图片）：

```bash
docker compose stop duckai
tar czf backups/duckai-full-$(date +%F).tgz data duck-main/output
docker compose start duckai
```

### 4.3 恢复

```bash
docker compose down
cp backups/data-2026-01-01.tgz /tmp/ && tar xzf /tmp/data-2026-01-01.tgz
# 覆盖 data/ 与 duck-main/output/，确保属主是 1000
sudo chown -R 1000:1000 data duck-main/output
docker compose up -d
curl -s localhost:8899/readyz
```

注意：DB 迁移是**向前**的（启动时自动 migration）。用新版本跑过之后再回退到旧版本，
旧代码可能读不懂新表结构——回滚要连 `data/duckai.db` 一起回滚到升级前的备份。

### 4.4 备份策略建议

- 每天 `.backup` 一次 + 每周一次全量 tar，保留 14 天；
- 备份目录不要放在 `./data` 里面（否则会被下一次备份包进去）；
- 定期做一次恢复演练（至少 `integrity_check` + 起容器看 `/readyz`）。

---

## 5. 反向代理（流式是重点）

### 5.1 nginx

```nginx
# /etc/nginx/conf.d/duckai.conf
upstream duckai {
    server 127.0.0.1:8899;
    keepalive 32;
}

server {
    listen 443 ssl http2;
    server_name api.example.com;

    ssl_certificate     /etc/letsencrypt/live/api.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/api.example.com/privkey.pem;

    # 图片响应可能较大；按需调整
    client_max_body_size 32m;

    location / {
        proxy_pass http://duckai;
        proxy_http_version 1.1;
        proxy_set_header Host              $host;
        proxy_set_header X-Real-IP         $remote_addr;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Connection        "";

        # ---- 流式（SSE）关键三行 ----
        proxy_buffering off;              # 不缓冲，逐块转发
        proxy_cache off;
        proxy_read_timeout 3600s;         # 长对话/大图，必须大于 TIMEOUT_TOTAL_MS
        proxy_send_timeout 3600s;

        # 不压缩 SSE（压缩会把小块攒起来）
        gzip off;
    }
}
```

> 应用侧已经给 SSE 响应加了 `X-Accel-Buffering: no`（nginx 见到它就关缓冲），
> 但仍建议显式 `proxy_buffering off`：不同发行版/中间层对响应头的处理不一致。

### 5.2 Caddy

```caddy
api.example.com {
    reverse_proxy 127.0.0.1:8899 {
        flush_interval -1      # 等价于 proxy_buffering off
        transport http {
            read_timeout 3600s
            write_timeout 3600s
        }
    }
}
```

### 5.3 访问控制与公网暴露

- **API Key 保护 `/v1/*`、`/models`、`/files`、`/health`；`/readyz`、`/metrics` 是公开的**
  （健康检查与监控需要），不要在这两个端点暴露到不信任网络。
- `/admin` 的 HTML 是公开的，但 `/admin/api/*` 全部要 cookie 会话；
  首次部署前 `/admin/setup` 可被任何人访问——**部署完立刻建管理员**，否则存在抢注风险。
- 只暴露 `/v1` 给公网、把 `/admin` 限制在内网/VPN 是一种稳妥做法：
  ```nginx
  location /admin { allow 10.0.0.0/8; deny all; proxy_pass http://duckai; }
  ```
- 建议在反代层再加一层限流（`limit_req_zone`），与应用层的 429 互补。
- `TRUST_PROXY=1`（默认）才会用 `X-Forwarded-For` 识别真实 IP；
  直接暴露公网且没有反代时设 `TRUST_PROXY=0`，否则客户端可以伪造 IP 绕过登录限流。

### 5.4 健康检查与摘流

- 反代/负载均衡的存活检查用 `/readyz`（200 = 可接流量，503 = 别转发）。
- 容器 `docker stop`：应用先让 `/readyz` 返回 503，`SHUTDOWN_LB_GRACE_MS`（默认 300ms）
  后停止接新连接。**反代的健康检查间隔要小于这个窗口的容忍度**，否则会有少量请求打到
  正在退出的实例。若你的反代检查间隔是 5s，把 `SHUTDOWN_LB_GRACE_MS` 提到 1000–2000。

---

## 6. 状态码语义

| 码 | 含义 | code 常量 | 客户端该怎么做 |
|---|---|---|---|
| 400 | 参数错误 | `ERR_BAD_REQUEST` / `ERR_BAD_IMAGE` | 修参数，别重试 |
| 401 | API Key 缺失/无效，或后台 cookie 无效 | `ERR_UNAUTHORIZED` | 换 key；后台重新登录 |
| 403 | 越权 / setup 已完成 | `ERR_FORBIDDEN` / `ERR_SETUP_DONE` | 别重试 |
| 404 | 不存在 | `ERR_NOT_FOUND` | 别重试 |
| 418 | 上游验证码异常（保留旧行为） | `ERR_CAPTCHA_*` | 可重试（应用内部已重试） |
| 429 | 队列满 / 排队超时 / 限流 / 配额 | `ERR_QUEUE_FULL` `ERR_QUEUE_TIMEOUT` `ERR_RATE_LIMITED` `ERR_QUOTA_EXCEEDED` | 按 `Retry-After` 退避 |
| 451 | 上游内容策略 | `ERR_UPSTREAM_POLICY` | 改 prompt，别重试 |
| 502 | 上游单次失败、重试耗尽 | `ERR_UPSTREAM` / `ERR_NO_IMAGE` | 可重试（有上限） |
| 503 | 上游整体不可用 / 熔断 / 未就绪 / 正在退出 | `ERR_CIRCUIT_OPEN` `ERR_NOT_READY` `ERR_SHUTTING_DOWN` | 按 `Retry-After` 退避 |
| 504 | 上游超时（连接/首字节/空闲/总时长） | `ERR_UPSTREAM_TIMEOUT` | 可重试，或调大超时 |

约定：

- 所有 429/503 带 `Retry-After`；队列类 429 额外带 `X-Queue-Depth`。
- **禁止用 500 表达"忙"**。500 只表示代码 bug。
- `/readyz` 的 503 body 里有 `checks.{db,upstream,captcha}`，直接看哪项挂了。

---

## 7. 超时矩阵

| 阶段 | 变量 | 默认 | 超时后的行为 |
|---|---|---|---|
| 排队 | `QUEUE_TIMEOUT_MS` | 30s | 429 `ERR_QUEUE_TIMEOUT` + `Retry-After` |
| 上游连接 | `TIMEOUT_CONNECT_MS` | 10s | 504 `ERR_UPSTREAM_TIMEOUT` |
| 上游首字节 | `TIMEOUT_FIRST_BYTE_MS` | 60s | 504 `ERR_UPSTREAM_TIMEOUT` |
| 上游流空闲 | `TIMEOUT_IDLE_MS` | 60s | 504 `ERR_UPSTREAM_TIMEOUT` |
| chat 总时长 | `TIMEOUT_TOTAL_MS` | 300s | 504 `ERR_UPSTREAM_TIMEOUT` |
| image 总时长 | `TIMEOUT_IMAGE_MS` | 600s | 504 `ERR_UPSTREAM_TIMEOUT` |
| 客户端写 | `TIMEOUT_CLIENT_WRITE_MS` | 30s | 断开客户端连接并 abort 上游（释放并发槽） |

设计要点：

- 六段**独立计时**，不是一个大 `REQUEST_TIMEOUT_MS` 包打天下；旧变量
  `REQUEST_TIMEOUT_MS` 仍映射到 chat 总时长（含义不变）。
- 超时返回专门的 504 code，和"上游返回错误（502）""服务未就绪（503）"区分开。
- `TIMEOUT_CLIENT_WRITE_MS` 是慢客户端保护：1KB/s 的客户端不能永久占住并发槽。
- 调大超时前先确认反代的 `proxy_read_timeout` 也够大，否则反代会先断。

---

## 8. 环境变量

> 完整清单以 `duck-main/src/config.js` 的 `SETTINGS` 为准（后台「设置」页就是它的投影）。
> **环境变量只是初始默认值**；后台改过的值存在 `setting` 表，优先级更高。
> 「即时生效」= 改完不用重启（后台保存后立即推给调度器/池）。

### 8.1 可调参数（41 项，全部有默认值）

| 变量 | 默认 | 说明 | 生效 |
|---|---|---|---|
| `QUEUE_MAX_GLOBAL` | `200` | 全局排队上限（个请求）（1–5000），旧名 `MAX_QUEUE` | 即时生效 |
| `QUEUE_MAX_PER_KEY` | `16` | 单密钥排队上限（个请求）（1–1000） | 即时生效 |
| `QUEUE_TIMEOUT_MS` | `30000` | 排队超时（ms）（1000–600000） | 即时生效 |
| `CHAT_CONCURRENCY` | `8` | chat 并发配额（个请求）（1–256），旧名 `MAX_CONCURRENCY` | 即时生效 |
| `IMAGE_CONCURRENCY` | `2` | image 并发配额（个请求）（1–64） | 即时生效 |
| `TIMEOUT_CONNECT_MS` | `10000` | 上游连接超时（ms）（500–120000） | 即时生效 |
| `TIMEOUT_FIRST_BYTE_MS` | `60000` | 上游首字节超时（ms）（1000–600000） | 即时生效 |
| `TIMEOUT_IDLE_MS` | `60000` | 上游空闲超时（ms）（1000–600000） | 即时生效 |
| `TIMEOUT_TOTAL_MS` | `300000` | chat 总时长上限（ms）（5000–1800000），旧名 `REQUEST_TIMEOUT_MS` | 即时生效 |
| `TIMEOUT_IMAGE_MS` | `600000` | image 总时长上限（ms）（5000–1800000） | 即时生效 |
| `TIMEOUT_CLIENT_WRITE_MS` | `30000` | 慢客户端写超时（ms）（1000–300000） | 即时生效 |
| `STREAM_PING_MS` | `15000` | SSE 心跳间隔（ms）（1000–120000） | 即时生效 |
| `CROXY_WEB_SIZE` | `4` | 网页会话池大小（个会话）（1–64） | 即时生效 |
| `CROXY_WEB_SPARE` | `2` | 备用会话数（个会话）（0–64） | 即时生效 |
| `POOL_WARM_CONCURRENCY` | `2` | 补会话并发上限（个并发）（1–32） | 即时生效 |
| `SESSION_FAIL_THRESHOLD` | `3` | 会话连续失败摘除阈值（次）（1–50） | 即时生效 |
| `SESSION_HALF_OPEN_MS` | `60000` | 摘除后重试间隔（ms）（1000–1800000） | 即时生效 |
| `BREAKER_ERROR_RATE` | `0.5` | 熔断错误率阈值 | 即时生效 |
| `BREAKER_WINDOW_MS` | `30000` | 熔断统计窗口（ms）（1000–600000） | 即时生效 |
| `BREAKER_MIN_SAMPLES` | `20` | 熔断最小样本数（个请求）（3–10000） | 即时生效 |
| `BREAKER_PROBE_MS` | `60000` | 熔断试探间隔（ms）（1000–1800000） | 即时生效 |
| `RETRY_MAX` | `2` | 可重试错误最大重试次数（次）（0–10） | 即时生效 |
| `RETRY_BASE_MS` | `500` | 重试退避基数（ms）（50–30000） | 即时生效 |
| `RETRY_MAX_MS` | `8000` | 重试退避上限（ms）（100–120000） | 即时生效 |
| `DB_BUSY_TIMEOUT_MS` | `5000` | SQLite busy_timeout（ms）（100–60000） | 重启生效 |
| `DB_FLUSH_MS` | `200` | 埋点批量落库间隔（ms）（20–5000） | 即时生效 |
| `DB_FLUSH_ROWS` | `50` | 埋点批量落库条数（条）（1–5000） | 即时生效 |
| `ADMIN_SESSION_DAYS` | `7` | 后台会话有效期（天）（1–90） | 即时生效 |
| `ADMIN_LOGIN_MAX_ATTEMPTS` | `5` | 登录失败次数上限（次/窗口）（3–100） | 即时生效 |
| `ADMIN_LOGIN_WINDOW_MS` | `900000` | 登录限流窗口（ms）（10000–86400000） | 即时生效 |
| `SOCKS_STRATEGY` | `weighted` | 出口选择策略（weighted|leastconn） | 即时生效 |
| `SOCKS_CHECK_INTERVAL_MS` | `300000` | socks 节点自动重检间隔（ms）（10000–3600000） | 即时生效 |
| `SOCKS_FAIL_THRESHOLD` | `3` | socks 连续失败摘除阈值（次）（1–50） | 即时生效 |
| `SOCKS_PROBE_TIMEOUT_MS` | `8000` | socks 探测超时（ms）（500–60000） | 即时生效 |
| `SOCKS_PROBE_TARGET` | `duck.ai:443` | socks 探测目标 | 即时生效 |
| `IMAGE_COOLDOWN_MS` | `20000` | 图片生成冷却（ms）（0–600000） | 即时生效 |
| `IMAGE_RETRIES` | `2` | 图片异常重试次数（次）（0–5） | 即时生效 |
| `IMAGE_RETRY_DELAY_MS` | `30000` | 图片重试间隔（ms）（0–600000） | 即时生效 |
| `IMAGE_CACHE_MS` | `60000` | 图片缓存窗口（ms）（0–3600000） | 即时生效 |
| `LOG_LEVEL` | `info` | 日志级别（debug|info|warn|error） | 即时生效 |
| `LOG_SLOW_REQUEST_MS` | `10000` | 慢请求阈值（ms）（0–600000） | 即时生效 |

### 8.2 非 SETTINGS 的运行参数

| 变量 | 默认 | 说明 |
|---|---|---|
| `HOST` | `127.0.0.1` | 监听地址。容器里 compose 覆盖为 `0.0.0.0` |
| `PORT` | `8899` | 监听端口 |
| `DATA_DIR` | `./data` | SQLite / api_key / croxy 状态目录（容器内 `/app/data`） |
| `DB_FILE` | `$DATA_DIR/duckai.db` | 数据库文件 |
| `OUTPUT_DIR` | `./duck-main/output` | 图片输出目录 |
| `ADMIN_DIST_DIR` | `./admin/dist` | 后台静态产物目录 |
| `API_KEY` | 空 | 旧版单 key；空则读 `API_KEY_FILE` 或 `data/api_key`，都没有就生成 |
| `API_KEY_FILE` | `./data/api_key` | 旧 key 文件 |
| `DUCK_MODEL` | `gpt-6-luna` | 默认模型名 |
| `PUBLIC_BASE_URL` | 空 | 图片绝对 URL 前缀 |
| `CORS_ORIGIN` | `*` | CORS |
| `TRUST_PROXY` | `1` | 是否信任 `X-Forwarded-*` |
| `VERIFY_UPSTREAM` | `1` | 上游自检 |
| `NODE_ENV` | `development` | `production` 时 cookie 默认 Secure |
| `ADMIN_COOKIE_SECURE` | 随 `NODE_ENV` | 本地 http 调试设 `0` |
| `WORKERS` | `0` | cluster worker 数；0/1 = 单进程 |
| `READY_REQUIRE_CAPTCHA` | `1` | `0` = `/readyz` 不检查 captcha（**仅本机开发**） |
| `READY_REQUIRE_UPSTREAM` | `1` | `0` = 不检查上游（**仅本机开发**） |
| `CAPTCHA_PROBE_URL` | 空 | 自定义 captcha 探活 URL |
| `SHUTDOWN_DRAIN_MS` | `30000` | SIGTERM 后等在飞请求的上限 |
| `SHUTDOWN_LB_GRACE_MS` | `300` | `/readyz` 503 后到停接新连接的观察窗口 |
| `SHUTDOWN_GRACE_S` | `40` | **start.sh** 等子进程退出的秒数；必须小于 compose `stop_grace_period` |
| `CAPTCHA_ENABLED` | `1` | **start.sh** 是否启动 captcha |
| `SKIP_DEPS_INSTALL` | `0` | **start.sh** 跳过启动时联网安装（镜像里固定 1） |
| `CAPTCHA_HOST` / `CAPTCHA_PORT` | `127.0.0.1` / `9977` | captcha 监听地址（只回环） |
| `PYTHON` | `python3` | 跑 captcha 的 Python（镜像内 `/opt/venv/bin/python`） |
| `CAPTCHA_SOLVER` | `http://127.0.0.1:9977/topk` | 主服务调 captcha 的地址 |
| `LOG_FORMAT` | 空 | `json` = 单行 JSON 日志 |
| `LOG_BUFFER_SIZE` | `1000` | 后台日志页内存缓冲条数 |
| `STREAM_MAX_BUFFER_BYTES` | 4 MiB | 流式回写缓冲上限 |
| `SOCKS_ENABLED` | `1` | `0` = 强制 croxy 网页会话回退 |
| `SOCKS_NODES` | 空 | 初始节点列表（见 §11） |
| `CROXY_WEB` / `CROXY_WEB_PREWARM` | `1` / `1` | croxy 网页会话开关/预热 |
| `CROXY_WEB_STATE_FILE` | `./data/croxy_front.json` | 前端域名探测缓存 |
| `CROXY_API_URL` | `https://www.croxy.network/api/config` | croxy 配置接口 |
| `INCLUDE_BASE64` | `1` | 图片响应是否带 b64_json |
| `DUCKAI_DEBUG` | `0` | 调试日志 |
| `SYSTEM_AS_USER` | `1` | 旧行为开关，含义不变 |
| `HTTP(S)_PROXY` / `ALL_PROXY` / `NO_PROXY` | 空 | 出站代理（croxy 配置请求用） |

---

## 9. 优雅退出与重启

### 9.1 SIGTERM 顺序（应用内）

1. `/readyz` 立即返回 503（摘流），等 `SHUTDOWN_LB_GRACE_MS`（默认 300ms）；
2. 停止接受新连接（已建立的继续）；
3. 等在飞请求最多 `SHUTDOWN_DRAIN_MS`（默认 30s）；
4. 强断剩余连接；
5. `db.flush()` 落盘，关闭上游/代理；
6. `exit 0`。

### 9.2 容器层

```
docker stop
  └─ 内核给 PID 1（tini）发 SIGTERM
       └─ tini 转发给 start.sh
            └─ start.sh 转发给 node captcha + node duck-main，等 SHUTDOWN_GRACE_S=40s，超时 SIGKILL
                 └─ duck-main 走 §9.1 的 6 步
```

`docker-compose.yml` 里 `stop_grace_period: 45s` > `SHUTDOWN_GRACE_S`(40s) >
`SHUTDOWN_DRAIN_MS`(30s)，三个数必须保持这个大小关系。

### 9.3 验证方式

```bash
# 在长对话进行中（或压测时）执行：
time docker compose stop duckai
# 期望：< 45s 返回，退出码 0，日志出现 [shutdown] start → scheduler drained → [shutdown] exit
docker compose logs duckai | tail -20
```

若退不干净：先看 `docker compose logs` 里 `[shutdown]` 三段是否都出现；
若卡在 drain，说明有请求没在 30s 内结束（`TIMEOUT_TOTAL_MS` 比 drain 大是正常设计，
但会到点强断）；若进程根本没收到信号，检查是否有人把 `ENTRYPOINT` 改掉了 tini。

---

## 10. 单副本限制与扩容路线

**当前只支持单副本。** 状态位置：

- SQLite `./data/duckai.db`（账号、key、请求日志、图片元数据、设置）；
- 旧版 key 文件 `./data/api_key`；
- 图片文件 `./duck-main/output`；
- 进程内状态（队列、会话池、熔断、指标）。

多副本会出的事故：

| 现象 | 原因 |
|---|---|
| 两个实例的 API key 不一致 | key 在本地 DB，实例 A 建的 key 在 B 上 401 |
| SQLite `database is locked` / 数据错乱 | 同一文件被多个进程写（bind mount 还可能跨主机） |
| 统计/配额各算一半 | `request_log`、每日配额都按实例本地计 |
| 图片 404 | 文件写到了另一个实例的目录 |
| 队列/熔断失效 | 上限是"每实例"的，总量翻倍 |

扩容优先级：

1. **先看 `WORKERS`**：同一台机器上用 cluster 吃满多核（`WORKERS=<核数>`）。
   注意并发上限、队列、指标都变成"每 worker"，统计需要相加（后台按 worker 汇总）。
2. **再换机器**：垂直扩容（CPU/内存）。
3. 真要多机：需要把 SQLite 换 Postgres、图片换对象存储、队列/限流换 Redis，
   属于新工程量，不在本次范围。

---

## 11. SOCKS 节点运维

### 11.1 添加节点（两种方式）

后台「代理池」页面（`/admin/proxies`）添加，或环境变量给初始值：

```bash
# label|host|port|user|pass|weight，多条用逗号分隔
SOCKS_NODES=hk1|1.2.3.4|1080|user|pass|100,jp1|5.6.7.8|1080|||50
```

- 后台添加的节点存 DB，优先级高于环境变量；改完即时生效，不用重启。
- `weight` 越大被选中的概率越高（`SOCKS_STRATEGY=weighted`），
  `leastconn` 则按当前连接数选。

### 11.2 健康检查

- 自动：每 `SOCKS_CHECK_INTERVAL_MS`（默认 5 分钟）重检一次全部启用节点。
- 手动：后台「一键全部重测」或 `POST /admin/api/proxies/check-all`。
- 检查内容：TCP 连通 + 通过该节点对 `SOCKS_PROBE_TARGET`（默认 `duck.ai:443`）发起
  CONNECT 探测，记录 `latency_ms` / `ok` / `error` / `checked_at`。
- 连续失败 `SOCKS_FAIL_THRESHOLD`（默认 3）次 → 自动摘除（`enabled` 保留但不再被选中）。

### 11.3 熔断回退

- 池内**没有存活节点**时，自动回退到 croxy 网页会话模式，不会整体 502；
- 回退是自动的，但**不会自动恢复**：节点恢复健康后会重新参与选择；
- 排查"为什么走了网页会话"：看 `/metrics` 的 upstream 分项，或后台日志页搜 `[proxy]`。

### 11.4 常见故障

| 症状 | 排查 |
|---|---|
| 节点 `ok=false, error=timeout` | 节点不可达/被墙；提高 `SOCKS_PROBE_TIMEOUT_MS` 或换节点 |
| 节点 ok 但请求仍失败 | 目标站对该出口 IP 返回验证码 → 看 418 计数与 captcha 可用性 |
| 全部节点被摘除 | 阈值太敏感（`SOCKS_FAIL_THRESHOLD`）或节点真的全挂；先手动重测 |
| 想临时全关 | `SOCKS_ENABLED=0`（重启生效）或后台把节点全部禁用 |

### 11.5 凭据安全

- 节点账号密码存 SQLite（明文列）；**`./data` 的权限必须是 700/600 级别**，
  备份包要加密。
- 后台接口返回的 `Proxy` 不含密码；日志里也不要打密码。
- 用固定出口做"某 key 绑定固定出口"时，注意该节点故障时的降级行为（会回退到其他节点/网页会话）。

---

## 12. 验证边界（哪些在这里没验证）

| 项 | 状态 | 原因 |
|---|---|---|
| `docker compose up -d --build` | **未验证** | 验证环境是 iOS 沙箱，没有 docker，也无法安装容器运行时 |
| 镜像内 captcha 依赖安装（venv + onnxruntime） | **未验证** | 同上；本机没有 docker，且 onnxruntime 在本机装不上 |
| `bash -n start.sh` | **未验证（工具不可用）** | 本机的 `bash` 是应用内置的同步 shim，**不支持任何 bash 选项**（`bash -n` 直接报 `bash: -n: No such file or directory`）；改用真实 bash 语法解析器 `bash-parser` 做语法检查（见 LOADTEST.md §6） |
| `bash start.sh` 实跑 | **未验证** | 同一 shim 无法真正后台执行（`&` 是同步的：`sleep 3 &` 会阻塞 3 秒），两个子进程起不来；信号清理逻辑只能在真实 bash/容器里验证。已做的是：语法检查（bash-parser）+ 15 项静态断言（trap 覆盖、两个 PID 都 TERM、等待有超时、KILL 兜底、wait 回收、退出码不丢、`CAPTCHA_ENABLED=0` 不误判），见 LOADTEST.md §6 |
| 真实 duck.ai 上游成功对话/出图 | 由 lead 在部署环境验证 | 本机 jsdom 无 WebAssembly，captcha 依赖装不上 |

可验证的部分（已实测）：`docker-compose.yml` 的 YAML 结构、`Dockerfile` 静态审查、
`/readyz` + 精确 healthcheck 命令对真实进程的行为、`start.sh`/脚本语法、
`scripts/loadtest.js` 对 stub 的真跑（见 LOADTEST.md）。

---

## 13. 升级与回滚

```bash
# 升级
docker compose stop duckai                       # 或先备份，见 §4.2
git pull
docker compose build --pull
docker compose up -d
docker compose logs --tail=50 duckai

# 回滚（镜像标记）
docker tag duckai-stack:latest duckai-stack:prev  # 升级前先打标记
docker compose down
docker tag duckai-stack:prev duckai-stack:latest
docker compose up -d
```

注意：

- **DB 迁移只向前**。回滚代码 = 必须同时回滚 `data/duckai.db` 到升级前备份，
  否则旧代码可能读不懂新表（启动即迁移失败或查询报错）。
- 回滚前后都跑一次 `curl -s localhost:8899/readyz` 确认。
- 升级窗口内 `/readyz` 会 503，反代自动摘流；客户端应按 `Retry-After` 重试。

---

## 14. 日志与观测

### 14.1 容器日志

- driver `json-file`，`max-size=10m`、`max-file=3`（≈30MB 上限，不会撑爆磁盘）。
- `docker compose logs -f --tail=200 duckai`；
- 想接 Loki/ELK 就换成对应 driver，或保持 json-file 用 promtail 采集。
- `LOG_FORMAT=json` 可让每行变成结构化 JSON（字段与后台日志页一致）。

### 14.2 指标

`GET /metrics`（公开只读，无密钥/用户名/prompt）：

- JSON：`{ts, uptimeMs, process:{pid,rssBytes,heapUsedBytes,...}, queue:{lanes,global,queueDepth,...}, ...}`
- Prometheus 文本：`GET /metrics?format=prom`

```yaml
# prometheus.yml
scrape_configs:
  - job_name: duckai
    metrics_path: /metrics
    params: { format: [prom] }
    static_configs:
      - targets: ["127.0.0.1:8899"]
```

关键指标：队列深度、在飞数、每上游成功/失败、P95、429/503 计数、
`process_rss_bytes`（内存浸泡就看它）。

### 14.3 慢请求

超过 `LOG_SLOW_REQUEST_MS`（默认 10s）的请求会记录三段耗时：
排队 `queue_ms` / 上游 `upstream_ms` / 写回 `write_ms`，并落到 `request_log`。
后台「日志」「请求」页可直接看。

### 14.4 日志轮转（裸机）

裸机部署用 logrotate（容器部署不需要）：

```
/opt/duckai-stack/logs/*.log {
  daily
  rotate 7
  compress
  missingok
  notifempty
  copytruncate
}
```

---

## 15. 故障速查

| 现象 | 先看 | 常见原因 |
|---|---|---|
| 502 突然变多 | `/readyz` 的 `checks.upstream`、`/metrics` 上游分项 | 上游/croxy 抖动；会话被摘除后补不回来 |
| 503 `ERR_NOT_READY` | `/readyz` body | DB 不可写（磁盘满/权限）、captcha 挂了、上游全灭 |
| 503 `ERR_CIRCUIT_OPEN` | `/metrics` 熔断状态 | 上游错误率超阈值，等 `BREAKER_PROBE_MS` 后试探 |
| 429 突然变多 | 响应头 `X-Queue-Depth`、`Retry-After` | 真的到容量上限；或客户端没遵守重试退避 |
| 直播流卡住不断 | `TIMEOUT_IDLE_MS`、`TIMEOUT_TOTAL_MS` | 客户端慢（`clientWriteMs` 会兜底断），或上游不吐字 |
| 内存一直涨 | `/metrics` 的 `process.rssBytes` | 长连接/大图；看是否稳定在平台期（30 分钟 < 20%） |
| 图片 404 | `./duck-main/output`、DB `image_asset.file` | 卷没挂/换了容器没带文件/文件名对不上 |
| 后台登录失败 | 反代 `X-Forwarded-For`、`ADMIN_LOGIN_*` | 走了反代但 `TRUST_PROXY=0`，所有请求同 IP 被限流 |
| `/admin` 503 提示页 | `admin/dist` 是否存在 | 没构建前端或 `ADMIN_DIST_DIR` 指错 |
