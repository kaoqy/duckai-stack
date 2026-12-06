# admin/ · DuckAI 管理后台前端

React 19 + TypeScript(strict) + Tailwind 3 + webpack 5 构建的深色管理后台，挂在 `/admin` 下，
通过同源 cookie 会话消费 `/admin/api/*`（见 `docs/CONTRACTS.md` §5）。

> 本机构建链：**webpack 5 + Babel 8**（Vite/esbuild 原生二进制在本机不可用）。
> 构建产物：`admin/dist/index.html` + `admin/dist/assets/*`，`publicPath = /admin/`。

## 命令

```bash
cd admin
pnpm install            # 本机没有 npm/npx；依赖装在 admin/node_modules
pnpm run build          # webpack production + gzip 体积报告，产物 admin/dist
pnpm run typecheck      # tsc --noEmit（0 错误）
pnpm run dev            # webpack --watch + mock-api + 静态代理（一条命令，见下）
pnpm run mock           # 只起 mock API（8788）
pnpm run serve          # 只起静态服务（8899，默认代理到 mock）
```

构建后 `node scripts/report-gzip.cjs` 会逐 chunk 报 gzip 体积并校验首屏预算（>250KB 时 exit 2）。

### 对着真实后端联调

```bash
# 本地静态服务托管 dist，把 /admin/api/* 反代到真实后端
ADMIN_API=http://127.0.0.1:8901 PORT=8897 node dev/serve.js
# 然后浏览器打开 http://127.0.0.1:8897/admin
```

`pnpm run dev` 会同时起：webpack watch、`dev/mock-api.js`(8788)、`dev/serve.js`(8899)；
想接真实后端：`ADMIN_API=http://127.0.0.1:8901 pnpm run dev`。

## 目录结构

```
admin/
  webpack.config.cjs         # 入口/分包（react-vendor / charts / ui-vendor / 路由级 page-*）
  postcss.config.cjs
  tailwind.config.cjs        # 设计系统 token（颜色/圆角/动效/keyframes）
  tsconfig.json
  scripts/report-gzip.cjs    # 构建后 gzip 实测 + 首屏预算校验
  dev/                       # 仅开发期，**不参与打包**
    mock-api.js              # 纯 node，按契约造数据（8788），含 /admin/api/dev/* 状态开关
    serve.js                 # 静态托管 dist + /admin/api 反代 + /preview 视口预览页
    preview.html             # 用 iframe 精确渲染 1440/375 视口，便于截图与响应式自检
    dev.js                   # 一条命令串起 watch + mock + serve
  src/
    App.tsx                  # 路由（React.lazy 路由级分割）+ 鉴权/初始化跳转
    index.tsx  index.html  styles.css  global.d.ts
    lib/
      api.ts                 # 契约客户端：credentials same-origin、401 广播、错误归一化
      auth.tsx               # bootstrap 会话上下文 + needsSetup
      hooks.ts               # useAsync(loading/error/refreshing/reload/polling)、媒体查询、复制等
      toast.tsx              # 全局 Toast（aria-live）
      format.ts cn.ts nav.ts
    components/
      layout/                # Shell / Sidebar / Topbar / MobileTabBar / PageHeader
      ui/                    # Button Field Surface Feedback Overlay(Dialog/Drawer/Confirm)
                             # Menu Tooltip Slider Table Segmented CopyButton
      CommandPalette.tsx PasswordStrength.tsx PasswordDialog.tsx Logo.tsx ErrorBoundary.tsx
    pages/                   # Login Setup Dashboard Keys Gallery Proxies Logs Settings
```

## 设计系统落地（提示词 §3.1）

- 颜色 token：`bg #0B0F14` / `surface #111820` / 描边 `rgba(255,255,255,.06)` / 强调色
  **只有** `#22D3A5`（主操作、选中态、健康点、图表主序列）；危险 `#F87171`、警告 `#F5B851`、
  信息 `#7DD3FC` 仅用于状态语义。
- 圆角 12/16：控件/小标签 12（`rounded-xl`），卡片/弹层 16（`rounded-2xl`）。
- 数字全部 `tabular-nums`（`.nums` 或 Tailwind `nums`），等宽字体只给密钥/日志/路径。
- 动效 150–200ms ease-out（`transitionDuration.DEFAULT=160ms`），只用于进入/状态/抽屉；
  `prefers-reduced-motion: reduce` 时全局把动画/过渡压到 0.01ms。
- 图标统一 `lucide-react`，无 emoji。
- 中文文案短句、直述；表单错误内联在字段下方（`role="alert"`），焦点统一 2px 强调色描边。
- 骨架屏 / 空状态 / 错误重试三态：所有列表页均实现；破坏性操作一律二次确认
  （删密钥、删代理、删图片、危险参数）。

## 响应式

- `≥1280px`：左侧固定 248px 导航（文字 + 图标）
- `768–1279px`：72px 图标栏（hover 显示原生 title 提示）
- `<768px`：底部 5 格标签栏（总览/密钥/画廊/代理池/更多），表格全部转卡片列表

## 页面与关键交互

| 路由 | 内容 |
|---|---|
| `/admin/login` | 居中卡片 + 细网格/光晕背景，失败抖动 + 剩余尝试次数 + 429 倒计时 |
| `/admin/setup` | 三步 stepper（欢迎 → 建管理员 → 完成），强密码实时校验（12 位 + 大小写 + 数字，符号可选） |
| `/admin` | 4 指标卡（请求/成功率/P95/在飞）、队列水位条（80%/100% 刻度 + chat/image lanes）、2 张面积图、最近请求虚拟滚动表 |
| `/admin/keys` | 表格（响应式隐藏次要列）+ 右侧抽屉新建 + 一次性明文弹窗（必须勾选已知晓才能关闭）+ 复制反馈 + 行内禁用/重置配额/删除 |
| `/admin/gallery` | CSS columns 瀑布流、IntersectionObserver 懒加载、hover prompt 摘要、lightbox ←/→/ESC/下载/删除确认、按时间/key/模型/关键词筛选 |
| `/admin/proxies` | 卡片网格、健康点脉冲、延迟 sparkline（客户端采样；mock 提供 history 便于演示）、权重滑块（松手 PATCH）、单测/批量重测、增删 |
| `/admin/logs` | 等宽字体、级别颜色+图标双编码、级别/关键词过滤、自动滚动开关（每 3s 轮询）、点击行展开 JSON |
| `/admin/settings` | 按 `GET /settings` 动态渲染（int 滑块+数字、bool 开关、enum 下拉、string 输入），显示 default/min/max/unit/source/restart，危险项保存前二次确认 |

全局 `⌘K / Ctrl+K` 命令面板：跳页面 / 搜密钥 / 搜图片 prompt（`cmdk`）。

## 认证与跳转

- 所有请求 `credentials: 'same-origin'`，后端只认 `ds_admin` cookie；401 时广播
  `admin:unauthorized` 事件并跳 `/admin/login`。
- `GET /admin/api/bootstrap`：`needsSetup=true` 时强制跳 `/admin/setup`；`authed=false` 时跳登录。

## 构建产物与体积（最近一次实测，gzip level 9）

| chunk | gzip |
|---|---|
| runtime | 1.8 KB |
| react-vendor | 79.8 KB |
| ui-vendor（radix/cmdk/lucide/clsx） | 33.5 KB |
| vendor | 28.9 KB |
| main | 13.2 KB |
| page-login（首屏） | 2.2 KB |
| CSS | 10.9 KB |
| **首屏合计（JS+CSS）** | **约 170 KB（预算 250 KB，通过）** |
| charts（仅 dashboard 懒加载） | 102.5 KB |
| page-dashboard / keys / gallery / proxies / settings / logs / setup | 6.6 / 6.6 / 5.6 / 6.3 / 5.2 / 4.0 / 3.4 KB |

## 本地 mock（不进入生产产物）

`dev/mock-api.js` 是纯 node HTTP 服务（默认 8788），按契约返回 key/图片/代理/日志/设置/统计，
并提供开发辅助端点（真实后端不存在）：

```
POST /admin/api/dev/state  {"needsSetup":bool,"authed":bool}   切换初始化/登录态
GET  /admin/api/dev/state
POST /admin/api/dev/reset
```

mock 默认管理员：`admin / Str0ng-Pass-123`。图片 `raw` 由 mock 生成 SVG 占位图。
`dev/` 只被 `node` 直接执行，webpack 入口只有 `src/index.tsx`，**不会被打进 dist**。

## 截图

`admin/screenshots/`（1440 与 375 视口；dashboard 来自真实后端 8930，其余为 mock）：

- `01-login-desktop.jpg`、`02-setup-desktop.jpg`、`15-login-mock-375.jpg`、`16-setup-mock-375.jpg`
- `03-dashboard-real-desktop.jpg`、`09-dashboard-real-375.jpg`
- `04-keys-mock-desktop.jpg`、`10-keys-mock-375.jpg`
- `05-gallery-mock-desktop.jpg`、`11-gallery-mock-375.jpg`
- `06-proxies-mock-desktop.jpg`、`12-proxies-mock-375.jpg`
- `07-logs-mock-desktop.jpg`、`13-logs-mock-375.jpg`
- `08-settings-mock-desktop.jpg`、`14-settings-mock-375.jpg`

（浏览器截图工具输出 JPEG，故扩展名为 .jpg。）

## 已知限制 / 未验证项

1. 真实后端上未逐项点验的交互：⌘K 搜真实图片 prompt 后跳转 lightbox、lightbox 下载真实 PNG、
   代理权重/启用 PATCH 的真实生效、设置页 21 个参数的逐项 PATCH、批量重测、修改密码。
   这些均已在 mock 上跑通（请求路径与 payload 与契约一致）。
2. 真实后端 `stats.series` 在旧进程（8901，改动前启动）上全为 0；前端已做空值归一化 +
   `Σseries=0 且汇总>0` 时显示黄色一致性提示。新进程（8930）上面积图正常（截图 03/09）。
3. 大图列表在 <768px 使用卡片列表（最多渲染 60 条），未做移动端虚拟滚动。
