# syntax=docker/dockerfile:1.7
#
# duckai-stack 生产镜像（多阶段）
#
#   docker build -t duckai-stack:latest .
#
# 设计说明（为什么是 node:24 + node:sqlite，而不是 node:20 + better-sqlite3）：
#   * duck-main/src/db/driver.js 同时支持 `node:sqlite`（Node ≥ 22.5 内置）与
#     better-sqlite3。后者是原生模块，在 node:20 镜像里必须装 python3/make/g++
#     现场编译，构建慢、镜像大、且换 node 大版本就要重编。
#   * 本项目在 node v24 上完成全部功能验证（本机 node v24.20.0），选 node:24 让
#     "验证过的运行时"和"生产运行时"一致，并且**完全不需要原生编译**：
#     基础镜像保持 slim，运行阶段只额外装 tini/python3。
#   * 代价：node:24 比 node:20 新，`node:sqlite` 仍标注 experimental（API 稳定、
#     无需 flag）。若必须回到 node:20，把 ARG NODE_IMAGE 改成 node:20-bookworm-slim，
#     并在 prod-deps 阶段加 python3/make/g++ 与 better-sqlite3 依赖（见文末注释）。
#
# 镜像内容：
#   - admin/dist                   前端构建产物（stage 1）
#   - node_modules                 生产依赖（stage 2，无 devDependencies）
#   - captcha 的 Python 依赖        装在 /opt/venv（stage 3，不进系统 site-packages）
# 运行时以非 root（node，uid/gid 1000:1000）启动，tini 做 PID 1，SIGTERM 可透传。

ARG NODE_IMAGE=node:24-bookworm-slim

# ---------------------------------------------------------------------------
# stage 0: 验证码 ONNX 模型（14MB 二进制，不进 git，构建时下载）
#   - 想离线构建：把 mobilenetv2-7.onnx 放到 captcha/ 下，构建上下文会带上它，
#     下面的 RUN 会检测到并跳过下载（--build-arg CAPTCHA_MODEL_URL= 也可禁用下载）。
#   - 想换模型源：--build-arg CAPTCHA_MODEL_URL=https://...
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS captcha-model
ARG CAPTCHA_MODEL_URL=https://raw.githubusercontent.com/NyaNexNah/duckai-stack/main/captcha/mobilenetv2-7.onnx
RUN mkdir -p /model \
  && if [ -n "$CAPTCHA_MODEL_URL" ]; then \
       apt-get update && apt-get install -y --no-install-recommends curl ca-certificates; \
       curl -fsSL --retry 3 --retry-delay 2 "$CAPTCHA_MODEL_URL" -o /model/mobilenetv2-7.onnx; \
     fi \
  && if [ -s /model/mobilenetv2-7.onnx ]; then echo "[captcha-model] downloaded $(wc -c < /model/mobilenetv2-7.onnx) bytes"; \
     else echo "[captcha-model] WARNING: 模型未下载；镜像里 captcha 将不可用（可用 --build-arg CAPTCHA_MODEL_URL= 显式关闭）"; touch /model/EMPTY; fi

# ---------------------------------------------------------------------------
# stage 1: 前端构建（admin 是独立工程，不在 npm workspaces 里）
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS admin-build
WORKDIR /src

# 先只拷 manifest，最大化利用层缓存
COPY admin/package.json ./admin/
# admin 只有 pnpm-lock.yaml（没有 package-lock.json），这里用 npm 安装：
#   - 与根工程（npm workspaces）保持一致，镜像里只需要 npm；
#   - 不用 `npm ci`（没有 package-lock.json），用 `npm install` 解析依赖。
RUN cd admin && npm install --no-audit --no-fund --no-package-lock

COPY admin/ ./admin/

# 官方构建入口是 `npm --prefix admin run build`（webpack 5 + terser + 代码分割）。
# 若该脚本的后处理步骤（如 gzip 体积报告）缺失/失败，只要 dist 没产出，
# 就回退到直接调用 webpack-cli，保证镜像仍能构建出 admin/dist。
# 注意：真的前端编译错误会让两个分支都失败，RUN 以 test 收尾不会误判成功。
RUN npm --prefix admin run build || true; \
    if [ ! -f admin/dist/index.html ]; then \
      echo "[admin-build] WARN: 'npm --prefix admin run build' 未产出 admin/dist，回退到 webpack-cli" >&2; \
      node admin/node_modules/webpack-cli/bin/cli.js --config admin/webpack.config.cjs --mode production; \
    fi; \
    test -f admin/dist/index.html && echo "[admin-build] admin/dist OK"

# ---------------------------------------------------------------------------
# stage 2: 生产依赖（npm workspaces: croxy + duck-main）
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS prod-deps
WORKDIR /app
COPY package.json ./
COPY croxy/package.json ./croxy/
COPY duck-main/package.json ./duck-main/
# --omit=dev       不装 devDependencies（前端依赖在 stage 1 已单独处理）
# --no-package-lock 不在镜像里生成/改写 lockfile
# 依赖全部是纯 JS（express / jsdom / undici），无原生编译，slim 镜像即可。
# npm workspaces 通常把依赖提升到根 node_modules；但为了不依赖"是否恰好全部提升"，
# 先把两个 workspace 的 node_modules 目录建好（COPY 时源必须存在），运行阶段一并拷走。
RUN npm install --omit=dev --no-audit --no-fund --no-package-lock \
  && mkdir -p duck-main/node_modules croxy/node_modules \
  && npm ls --omit=dev --depth=0 || true

# ---------------------------------------------------------------------------
# stage 3: 运行时
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime

ENV DEBIAN_FRONTEND=noninteractive \
    NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8899 \
    DATA_DIR=/app/data \
    OUTPUT_DIR=/app/duck-main/output \
    CAPTCHA_HOST=127.0.0.1 \
    CAPTCHA_PORT=9977 \
    PYTHON=/opt/venv/bin/python \
    SKIP_DEPS_INSTALL=1

# tini   : PID 1，负责回收僵尸进程并把 SIGTERM/SIGINT 转发给 start.sh
# python3: captcha/duck_check.py 运行时（venv 里的解释器）
# libgomp1: onnxruntime CPU 推理需要的 OpenMP 运行时（wheel 不带）
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
       tini python3 python3-venv ca-certificates libgomp1 \
  && rm -rf /var/lib/apt/lists/*

# captcha 的 Python 依赖单独装进 venv：
#   Debian 12 的 pip 受 PEP 668 保护（externally-managed-environment），
#   用 venv 比 `--break-system-packages` 更干净，也不会污染系统包。
#   onnxruntime / numpy / Pillow 在 bookworm + cp311 上都有预编译 wheel。
COPY captcha/requirements.txt /tmp/captcha-requirements.txt
RUN python3 -m venv /opt/venv \
  && /opt/venv/bin/pip install --no-cache-dir --upgrade pip \
  && /opt/venv/bin/pip install --no-cache-dir -r /tmp/captcha-requirements.txt \
  && rm -f /tmp/captcha-requirements.txt \
  && /opt/venv/bin/python -c "import numpy, onnxruntime, PIL; print('captcha deps OK', onnxruntime.__version__)"

WORKDIR /app

# 生产依赖（stage 2）
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=prod-deps /app/duck-main/node_modules ./duck-main/node_modules
COPY --from=prod-deps /app/croxy/node_modules ./croxy/node_modules
COPY --from=prod-deps /app/package.json ./package.json

# 源码与脚本
COPY croxy/ ./croxy/
COPY duck-main/ ./duck-main/
COPY captcha/ ./captcha/
# ONNX 模型：构建上下文里有就用（离线构建），否则用 stage 0 下载的
COPY --from=captcha-model /model/ /tmp/model-from-stage/
RUN if [ -s captcha/mobilenetv2-7.onnx ]; then echo "[captcha-model] 使用构建上下文里的模型"; \
    elif [ -s /tmp/model-from-stage/mobilenetv2-7.onnx ]; then cp /tmp/model-from-stage/mobilenetv2-7.onnx captcha/mobilenetv2-7.onnx; echo "[captcha-model] 使用下载的模型"; \
    else echo "[captcha-model] WARNING: 没有模型，captcha 服务不可用"; fi; \
    rm -rf /tmp/model-from-stage
COPY start.sh ./start.sh
COPY .env.example ./env.example

# 前端构建产物（stage 1）→ /app/admin/dist（config.js: ADMIN_DIST_DIR 默认值）
COPY --from=admin-build /src/admin/dist ./admin/dist

# 运行期可写目录：SQLite / api_key / croxy 状态 + 图片输出。
# 镜像里先建好并 chown，宿主机用 bind mount 时需保证宿主目录对该 uid 可写（见 docs/OPS.md）。
RUN mkdir -p /app/data /app/duck-main/output /app/logs \
  && chown -R node:node /app /opt/venv \
  && chmod +x /app/start.sh

# 非 root 运行：node 用户（uid=1000, gid=1000，官方 node 镜像内置）。
# 需要别的 uid 时在 compose 里用 `user: "UID:GID"` 覆盖（宿主目录权限要匹配）。
USER node:node

EXPOSE 8899
STOPSIGNAL SIGTERM

# 健康检查打 /readyz（公开端点：DB 可写 + 至少一个上游 + captcha 可达）。
# 用 node 内置 fetch，不额外装 curl/wget。
# --start-period=90s：captcha 的 /readyz 探活只是一次 HTTP GET（不加载 ONNX），
# 真正的变量是"上游会话预热"（croxy 前端探测/节点 CONNECT），慢机器/慢网络下可能
# 超过 60s；90s 覆盖启动 + 预热，之后 3×15s=45s 才标 unhealthy，不会误判/误重启。
HEALTHCHECK --interval=15s --timeout=5s --start-period=90s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8899)+'/readyz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# tini 做 PID 1；start.sh 再拉起 captcha + duck-main 两个子进程并负责信号转发/回收。
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["bash", "start.sh"]

# ---------------------------------------------------------------------------
# 可选：如果一定要 node:20 + better-sqlite3，改动如下
# ---------------------------------------------------------------------------
#   ARG NODE_IMAGE=node:20-bookworm-slim
#   prod-deps 阶段：apt-get install python3 make g++（better-sqlite3 需要现场编译）
#   duck-main/package.json 增加 "better-sqlite3": "^12"
#   runtime 阶段：apt-get install libstdc++6（已有）即可
# 代价：构建多 2-3 分钟、镜像多 ~120MB、每次升级 node 都要重编原生模块。
