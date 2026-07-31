# Codex Proxy — 项目计划书

## 1. 项目目标

将 Edge 浏览器中的 **ChatGPT / Codex 扩展侧边栏** 暴露到局域网，使得 **手机浏览器** 能够连接并使用该侧边栏的功能，包括：

- 查看 Codex 会话列表和消息
- 向 Codex 发送指令（如控制浏览器、操作文件、搜索代码等）
- 接收 Codex 的实时响应（流式文本、代码片段等）
- 远程调用桌面端 Codex 原生 App 的能力

---

## 2. 架构概览

```
┌─────────────────────────────────────────────────────┐
│                    桌面机器 (Windows)                  │
│                                                      │
│  ┌─────────────┐   WebSocket    ┌────────────────┐   │
│  │ 手机浏览器     │◄─────────────►│  Codex Proxy    │   │
│  │ (Chrome/Safari)│              │  (Node.js)      │   │
│  │  http://lan_ip │              │  :5689          │   │
│  │  :5689         │              │                  │   │
│  └─────────────┘                │  ┌────────────┐  │   │
│                                  │  │ polyfill.js │  │   │
│                                  │  │ (注入)       │  │   │
│                                  │  └────────────┘  │   │
│                                  │                  │   │
│                                  │  ┌────────────┐  │   │
│                                  │  │ CodexBridge │◄─┼──►│ Native Host
│                                  │  │ (协议代理)    │  │   │ (stdio JSON-RPC)
│                                  │  └────────────┘  │   │
│                                  └────────────────┘  │   │
│                                        │              │   │
│                                        ▼              │   │
│                                  ┌────────────────┐   │   │
│                                  │ Codex 原生 App  │   │   │
│                                  │ (临时私有 WS)    │   │   │
│                                  └────────────────┘   │   │
└───────────────────────────────────────────────────────┘
```

### 2.1 核心组件

| 组件 | 文件 | 职责 |
|------|------|------|
| **静态服务** | `server/index.js` | 提供打包内置的 sidepanel 静态资源，注入 polyfill |
| **RPC 网关** | `server/index.js` (wss) | 处理 `chrome.runtime.*` 的远程调用请求，返回模拟数据 |
| **Codex 桥接** | `server/codex-bridge.js` | 通过 Native Messaging 启动/复用运行时，维护单条 App WS；代理入口仅允许最后连接的浏览器客户端 |
| **Polyfill** | `public/polyfill.js` | 在浏览器端替换 `chrome.*` API 为 WebSocket 调用 |
| **配置入口** | `public/index.html` (自动生成) | 原始 sidepanel HTML + 注入的 polyfill 脚本标签 |

### 2.2 数据流

```
手机浏览器                          Codex Proxy                     Codex App
    │                                   │                              │
    │ 1. 打开 http://lan_ip:5689         │                              │
    │──────────────────────────────────►│                              │
    │                                   │                              │
    │ 2. 返回 sidepanel HTML + polyfill  │                              │
    │◄──────────────────────────────────│                              │
    │                                   │                              │
    │ 3. polyfill 建立 WebSocket RPC 连接│                              │
    │══════════════════════════════════►│                              │
    │                                   │                              │
    │ 4. chrome.runtime.sendMessage(     │                              │
    │    {type:"ensure_codex_app_server"})│                              │
    │══════════════════════════════════►│                              │
    │                                   │ 5. Native Host hello/ensure │
    │                                   │════════════════════════════►│
    │                                   │◄─ 返回临时私有 App WS URL ─│
    │ 6. 返回 localAppServerUrl 指向     │                              │
    │    ws://lan_ip:5689/codex-bridge   │                              │
    │◄══════════════════════════════════│                              │
    │                                   │                              │
    │ 7. 建立 Codex Bridge WS 连接       │                              │
    │══════════════════════════════════►│                              │
    │                                   │ 8. 复用单条 App WS，改写并   │
    │                                   │    路由 JSON-RPC 请求 ID     │
    │                                   │════════════════════════════►│
    │                                   │◄════════════════════════════│
    │ 9. 转发 Codex App 响应             │                              │
    │◄══════════════════════════════════│                              │
```

---

## 3. Polyfill 设计

### 3.1 必须替换的 `chrome.*` API

| API | 使用方 | 替换策略 |
|-----|--------|----------|
| `chrome.runtime.sendMessage` | sidepanel 主逻辑 | WebSocket RPC `method: "runtime.sendMessage"` |
| `chrome.runtime.getManifest` | sidepanel 初始化 | 返回固定 manifest 对象 |
| `chrome.runtime.getURL` | 资源路径解析 | 同步返回当前 HTTP Origin 下的资源 URL |
| `chrome.runtime.getPlatformInfo` | 平台检测 | 返回 `{os:"win", arch:"x86-64"}` |
| `chrome.runtime.id` | 扩展身份 | 返回固定扩展 ID |
| `chrome.runtime.connect` | 长连接 | WebSocket 桥接 |
| `chrome.runtime.onMessage` | 事件监听 | 空实现（无后台脚本事件） |
| `chrome.storage.session.get/set` | 会话状态 | 服务端内存存储；路由会话键固定 |
| `chrome.storage.local.get/set` | 持久化状态 | 服务端内存存储并发送 `storage.onChanged` |
| `chrome.tabs.query/get` | 标签页搜索 | 本地返回稳定活动虚拟标签；其他查询仍为空 |
| `chrome.windows.getCurrent` | 窗口信息 | 返回模拟窗口 `{id:1}` |
| `chrome.sidePanel.getOptions` | 侧边栏配置 | 返回 `{enabled:true}` |
| `chrome.action.*` | 工具栏图标操作 | 空操作 |
| `chrome.permissions.request` | 权限请求 | 返回 `granted:true` |
| `chrome.downloads.*` | 下载操作 | 返回模拟结果 |
| `chrome.i18n.getMessage` | 国际化 | 返回必要内置文案，其余回退空字符串 |

### 3.2 回调兼容性

sidepanel 同时使用两种调用风格：
1. **Promise 风格**（webextension-polyfill `browser.*`）：polyfill 的 `chrome.*` 方法自动返回 Promise
2. **Callback 风格**（原生 `chrome.*`）：检测最后一个参数是否为函数，若是则调用回调并返回 `undefined`

### 3.3 关键消息类型

| 消息类型 | 处理方式 | 返回内容 |
|----------|----------|----------|
| `ensure_codex_app_server` | 连接本地 Codex App WS | `{ localAppServerUrl, nativeHostStatus }` |
| `GET_CHATGPT_EXTENSION_STATUS` | 返回扩展状态快照 | `{ state: { browserControl, capabilities, ... } }` |
| `GET_NATIVE_HOST_STATUS` | 返回本地连接状态 | `{ status: { state: "connected" } }` |
| `search_browser_tab_mentions` | 标签页搜索 | `{ candidates: [] }` |

---

## 4. 服务端设计

### 4.1 HTTP 服务

- **框架**: Express.js
- **端口**: 5689（默认，可配置 `PORT` 环境变量）
- **绑定地址**: `0.0.0.0`（允许局域网访问）
- **路由**:
  - `GET /` → 返回注入 polyfill 后的 sidepanel HTML
  - `GET /assets/*` → sidepanel 静态资源
  - `GET /polyfill.js` → polyfill 脚本
  - `GET /apps/*` → sidepanel 子应用资源

### 4.2 WebSocket RPC（路径 `/`）

接收 polyfill 的 RPC 请求，格式：
```json
{ "id": 1, "method": "runtime.sendMessage", "data": { "message": {...} } }
```

响应格式：
```json
{ "id": 1, "data": { "ok": true, ... } }
```

错误响应：
```json
{ "id": 1, "error": "error message" }
```

### 4.3 Codex Bridge WebSocket（路径 `/codex-bridge`）

- Native Messaging 使用 4 字节小端长度帧 + JSON-RPC，调用 `codexRuntime/hello` 和 `codexRuntime/ensure`
- Native runtime clientId 按代理端口与窗口命名，避免并行代理实例争用同一 App Server
- 临时私有 App WS URL 只保留在服务端，不返回给浏览器
- 浏览器端使用标签页级 client ID（保存在 `sessionStorage`，刷新不变）；新主连接同时关闭旧主连接与旧桥接，服务端持续拒绝已被替换的 client ID，旧页面跳转到 `/connection-replaced` 且无法回抢
- 单个活动客户端复用一条 App WS；请求 ID 改写后精确回送
- App Server 主动 JSON-RPC 请求由一个可用客户端处理，响应保留原始 ID 回送
- 并发 `initialize` 合并为一次；初始化请求归 Bridge，页面被替换时只移除订阅者，不丢失上游响应
- 上游连接建立前短暂缓存消息；断连后由 sidepanel 重试流程恢复

### 4.4 安全

- 所有 WebSocket 连接需携带 `token` 查询参数
- 默认 Token: `codex-proxy-dev`（可通过 `TOKEN` 环境变量配置）
- 无身份认证时关闭连接（4001）
- 当前 HTML 会向前端注入 Token，因此该 Token 仅防误连，不构成局域网强认证

---

## 5. 实施路线

### Phase 1: MVP（当前）

- [x] 项目初始化（package.json, 依赖安装）
- [x] sidepanel 资源路径确认
- [x] chrome.* API 使用模式分析
- [x] Polyfill 核心实现（runtime, storage, tabs 等）
- [x] WebSocket RPC 网关
- [x] Codex Bridge 代理（连接本地 Codex App）
- [ ] 功能验证：手机浏览器打开页面
- [x] 功能验证：sidepanel UI 正常渲染（Edge 与 390×844 模拟视口）
- [ ] 功能验证：向 Codex 发送消息并接收响应

### Phase 2: 稳定性

- [ ] 自动发现扩展版本与 Native Host manifest
- [x] 单客户端会话接管（最后连接优先）
- [x] 初始化请求跨页面接管
- [x] 稳定虚拟标签与上次会话路由恢复
- [x] 版本化 Polyfill/扩展资源长期缓存
- [ ] 连接状态 UI 指示器
- [ ] 日志和错误上报
- [x] Windows x64 自包含部署包、登录自启动与异常重启

### Phase 3: 增强功能

- [ ] OAuth 认证（验证 chatgpt.com session cookie）
- [ ] 标签页搜索真实代理（连接到真实浏览器 CDP）
- [ ] 文件下载代理（通过服务端中转）
- [ ] 剪贴板共享（手机 ↔ 桌面）
- [ ] 手机传感器集成（语音输入、相机）

---

## 6. 已知限制

1. **`chrome.runtime.onMessage` 事件**：sidepanel 监听的后台事件无法触发（无真正的 background.js 运行），不影响核心功能
2. **标签页搜索**：仅提供一个用于路由恢复的虚拟活动标签，Codex 无法搜索用户真实浏览器标签页
3. **`chrome.storage`**：仅内存存储，服务重启后丢失
4. **文件系统操作**：`open_local_file` 等操作需 sidepanel 直接与 Codex App 通信（通过 bridge），不经代理处理
5. **认证**：当前代理 Token 会注入页面，未达到不可信局域网的强认证要求
6. **Codex App 可用性**：需本机已安装可用的 Codex Desktop、浏览器扩展和 Native Host manifest
7. **资源版本**：部署包内置当前 sidepanel 资源与扩展版本；扩展协议升级后需重新构建部署包
8. **Web API CORS**：sidepanel 对 `chatgpt.com` 的部分统计/账户辅助请求会被浏览器 CORS 拦截；核心 App Server 链路不受影响
9. **单客户端限制**：同一时刻仅允许一个浏览器页面；新页面连接后，旧页面主连接与桥接连接均以 `4002` 关闭，不支持多设备并发
10. **公网冷启动**：Cloudflare Tunnel 的两条 WebSocket 握手及 Sidepanel 串行初始化仍会造成约 25–50 秒冷启动；同页会话切换已降至约 9 秒

---

## 7. 目录结构

```
codex-proxy/
├── package.json
├── PLAN.md
├── public/
│   └── polyfill.js          # Chrome API polyfill（浏览器端）
├── vendor/                  # 本机构建生成，不提交 Git
│   └── codex-sidepanel/     # 随部署包分发的 sidepanel 静态资源
├── deploy/windows/          # 一键安装、卸载与登录启动脚本
├── scripts/                 # Windows 部署包构建和隔离验证脚本
├── server/
│   ├── index.js             # HTTP + WebSocket 服务入口
│   └── codex-bridge.js      # Codex 原生 App WS 桥接
├── test/
│   └── smoke.test.js        # HTTP、鉴权、存储、桥接与多客户端路由检查
└── node_modules/
```

### 当前验证证据（2026-07-31）

- `npm test`：12 项通过，覆盖 HTTP、鉴权、RPC、存储、单客户端接管、共享上游、初始化跨页面接管、会话恢复合并与回放、待处理请求交接、非核心资源裁剪、稳定读取缓存、重复初始化恢复、delta 合并、重启失败和 Native Host 失效清理
- 真实 Native Host/App Server：`initialize`、配置、账户状态、插件、模型和会话读取链路成功
- `initialize` 接管：初始化归 Bridge 所有；页面替换不会丢失请求，且能用最后一次成功响应恢复上游 `Already initialized`
- Statsig：`initialize` 与 `ces/v1/rgstr` 均由页面本地快速返回；分页历史开关开启，不再代理 ChatGPT Cookie
- 历史负载：移除重复工具截图、MCP 详细输出和文件 diff，保留用户/助手正文及用户图片；`Review codex-proxy plan` 恢复响应由约 3.1 MB 降至约 88 KB
- 流式负载：同一条目的连续 `*Delta` 以 16ms 合并，完成事件前强制刷新，避免活跃会话数百个小帧堵塞公网 WSS
- 公网入口：`https://codex.bzywc.cn/` 经 Cloudflare Tunnel 返回 200 并显示可用界面；同页实测会话切换约 9.1 秒，原约 32.7 秒且偶发长期停留在加载遮罩
- 单客户端接管：旧页跳转 `/connection-replaced`，新页恢复同一会话且无加载状态残留
- 会话菜单：最近任务即时显示；输入 `codex-proxy` 后 100ms 内只保留匹配项
- 390×844 模拟视口：主界面、权限、模型、语音和发送控件可访问
- 控制台复核：Statsig `userID` 告警被过滤，遥测不再访问外网；未见核心 App Server/界面运行时异常
- 未验证：物理手机、真实发送消息、生产级身份认证；公网冷启动仍需继续优化

---

## 8. 启动方式

```bash
cd codex-proxy

# 默认启动
node server/index.js

# 自定义端口和 Token
$env:PORT=5689; $env:TOKEN="my-secret"; node server/index.js

# 手机访问
http://<电脑局域网IP>:5689
```

### Windows x64 一键部署包

```powershell
.\scripts\sync-sidepanel.ps1
.\scripts\build-windows-release.ps1
.\scripts\test-windows-release.ps1
```

生成文件：`release/CodexProxy-0.1.0-windows-x64.zip`。目标机解压后双击
`INSTALL.cmd`；安装器自带 Node.js 和 sidepanel 资源，注册当前用户登录启动，
并为专用网络开放 TCP 5690。固定公网域名需另行提供 Cloudflare 远程管理
Tunnel Token，部署包不包含任何 Tunnel 凭据。
