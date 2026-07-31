# Codex Proxy — 实施与验收

## 目标

提供不依赖浏览器扩展的 Codex Web 客户端。目标机只需 Codex Desktop；
代理通过 Native Host 获取私有 App Server WebSocket，再向一个受控浏览器客户端
提供 JSON-RPC。

## 架构

```text
手机/电脑浏览器
  └─ HTTP + WSS /api
       └─ Codex Proxy
            ├─ 独立 Web UI（public/）
            ├─ Token 鉴权与单客户端接管
            └─ CodexBridge
                 └─ Native Host → Codex Desktop App Server
```

| 组件 | 职责 |
| --- | --- |
| `public/api.js` | 明确的 App Server JSON-RPC 前端适配层 |
| `public/app.js` | 会话、消息、流式增量、模型、权限和审批 UI |
| `server/index.js` | HTTP、Token 鉴权、单客户端接管和错误页 |
| `server/codex-bridge.js` | Native Host、私有上游 WS、ID 路由、缓存和 Delta 合并 |
| `DEPLOY.cmd` | 克隆后的 Windows 一键构建与安装入口 |

浏览器不会获得 Native Host 返回的私有 App Server URL。服务端保留一条上游连接，
合并重复 `initialize`，改写并恢复请求 ID，缓存稳定读取，按 16 ms 合并连续文本
增量。新浏览器连接会关闭旧连接，旧页面进入 `/connection-replaced`，不能回抢。

## 已实现

- [x] 连接状态
- [x] 会话列表和即时搜索
- [x] `thread/read` 与分页最近消息
- [x] `thread/start`、`thread/resume`、`turn/start`
- [x] 流式消息增量和完成事件
- [x] 模型与权限模式选择
- [x] 命令、文件、权限和用户输入请求
- [x] Token 鉴权和单客户端接管
- [x] Windows 登录自启动、局域网防火墙和可选 Cloudflare Tunnel
- [x] 克隆后自动准备 Node.js/Cloudflared、校验并构建
- [x] 删除第三方 sidepanel、Chrome API 模拟层和扩展同步脚本

## 验收命令

```powershell
npm test
.\DEPLOY.cmd -BuildOnly
.\scripts\test-windows-release.ps1
```

验收标准：

1. 未安装浏览器扩展的全新 clone 可完成 BuildOnly。
2. 隔离安装后的首页返回 HTTP 200。
3. 真实 Native Host 完成初始化、会话列表/读取、发送和流式响应。
4. 桌面及手机宽度下可搜索、阅读、发送和处理接管。
5. 仓库不包含扩展编译资源、同步脚本或凭据。
6. 自动测试全部通过。

### 当前验证证据（2026-07-31）

- `npm test`：11/11 通过。
- `npm audit --omit=dev`：0 个漏洞。
- `DEPLOY.cmd -BuildOnly`：成功生成 Windows x64 ZIP。
- 隔离包安装：HTTP 200，内置 Node.js `v22.23.1`。
- 真实 Native Host：`initialize`、模型/权限列表、`thread/list`、
  `thread/read`、`thread/turns/list`、临时线程发送、流式 Delta 和
  `turn/completed` 全部成功。
- 浏览器：桌面与 390×844 视口可连接、搜索和读取；历史只显示会话正文；
  新页面接管后旧页进入错误页；控制台无 warning/error。
- 工作区和部署 ZIP 均无 sidepanel、polyfill、同步脚本或 Tunnel 凭据。

## 约束

- Codex Desktop 和其 Native Host manifest 仍是必要前提。
- 同一代理只允许最后连接的一个页面，不支持并发多设备。
- 当前 Token 注入页面，只防误连；不替代公网身份认证。
- 浏览器控制等桌面扩展专属能力不在首期范围。
- Cloudflare Tunnel Token 必须通过独立 `tunnel-token.txt` 提供，禁止提交。
