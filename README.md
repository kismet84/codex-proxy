# Codex Proxy

Codex Desktop 的独立 Web 客户端。手机或其他电脑可查看、搜索和继续 Codex
会话，不依赖 ChatGPT/Codex 浏览器扩展。

## 前提

- Windows 10/11 x64
- 已安装并至少启动一次 Codex Desktop
- 无需安装 Edge/Chrome 扩展

## 克隆后一键部署

```powershell
git clone https://github.com/kismet84/codex-proxy.git
cd codex-proxy
.\DEPLOY.cmd
```

`DEPLOY.cmd` 自动准备 Node.js LTS 和 Cloudflared、校验下载、执行 `npm ci`、
构建部署包并调用 Windows 安装器。服务默认监听 `5690`，随当前用户登录启动。

固定公网域名使用 Cloudflare 远程管理 Tunnel。把 Tunnel Token 单独写入仓库根目录
的 `tunnel-token.txt` 后运行 `DEPLOY.cmd`。该文件已被 Git 忽略，不会进入部署包
的校验清单。

## 本地开发与验证

```powershell
npm ci
npm test
$env:PORT=5689
$env:TOKEN='replace-me'
npm start
```

访问 `http://127.0.0.1:5689/`。

只构建、不安装：

```powershell
.\DEPLOY.cmd -BuildOnly
.\scripts\test-windows-release.ps1
```

生成 `release/CodexProxy-0.1.0-windows-x64.zip`。也可解压后双击
`INSTALL.cmd` 安装。

## 当前能力

- App Server 连接状态
- 会话列表、搜索、读取
- 新建或继续会话、模型与权限模式选择
- 发送消息与流式增量显示
- 命令、文件修改、额外权限和用户输入提示
- 单客户端接管；旧页面跳转到错误页

## 安全边界

- App Server 私有 WebSocket 地址只保存在服务端。
- 浏览器 WebSocket 使用随机安装 Token；页面内可读，因此不是强身份认证。
- 公网建议在 Cloudflare Tunnel 前增加正式身份认证。
- Cloudflared 使用出站连接，不要求公网入站端口。

架构和验收状态见 [PLAN.md](PLAN.md)。
