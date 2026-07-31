# Codex Proxy

把 Windows 上的 Codex 浏览器侧边栏通过 HTTP/WebSocket 暴露给手机或其他设备。
同一时刻只允许最后连接的浏览器页面使用 Codex 会话。

## 前提

- Windows 10/11 x64
- 已安装并至少启动一次 Codex Desktop
- Node.js 22（仅源码运行需要）

## 本地开发

```powershell
npm ci
.\scripts\sync-sidepanel.ps1
npm test
$env:PORT=5689
$env:TOKEN='replace-me'
npm start
```

访问 `http://127.0.0.1:5689/`。

## Windows 一键部署包

```powershell
.\scripts\build-windows-release.ps1
.\scripts\test-windows-release.ps1
```

同步脚本从本机已安装的 ChatGPT/Codex 浏览器扩展提取 sidepanel 资源；这些第三方
编译资源不会提交到仓库。生成的 ZIP 自带 Node.js、sidepanel 静态资源、安装器和 Cloudflared。
目标设备解压后双击 `INSTALL.cmd`，默认监听 `5690` 并注册当前用户登录启动。

固定公网域名需要 Cloudflare 远程管理 Tunnel。把 Tunnel Token 单独写入解压目录的
`tunnel-token.txt` 后执行安装；仓库和部署包不保存 Tunnel 凭据。

## 安全边界

- 页面注入的代理 Token 只用于防止误连，不是强身份认证。
- 默认仅为 Windows“专用网络”开放局域网端口。
- Cloudflared 使用出站连接，不要求公网入站端口。

实现状态、架构和已知限制见 [PLAN.md](PLAN.md)。
