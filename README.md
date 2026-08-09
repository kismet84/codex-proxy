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

访问 `http://127.0.0.1:5689/`，使用启动环境中的 `TOKEN` 登录。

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
- Desktop 与网页通过本机 relay 共用同一个 App Server
- 选择会话即订阅实时事件；30 秒刷新只作断线补偿
- 单客户端接管；旧页面跳转到错误页

## 安全边界

- App Server 私有 WebSocket 地址只保存在服务端。
- 浏览器使用 30 天 HMAC 签名 HttpOnly Cookie；访问密钥不进入 HTML、URL 或服务日志。
- 公网 HTTPS Cookie 自动设置 `Secure`；登录失败按来源地址限速。
- Cloudflared 使用出站连接，不要求公网入站端口。

## Desktop 共用同一宿主

安装器为当前用户设置 `CODEX_APP_SERVER_WS_URL=ws://127.0.0.1:5691/api`
（relay 端口默认是网页端口加一）。安装完成后，完全退出 Codex Desktop，包括后台
进程，再重新打开。Desktop 与手机随后连接代理持有的同一个 App Server，无需配对。

安装器不会自动关闭或重启 Desktop，避免中断正在执行的任务。若仍看到 writer 冲突，先
确认 Desktop 已完全退出后重开。代理不会删除锁、修改会话文件、注入历史或自动创建分支。

回滚：运行 `UNINSTALL.cmd`。卸载器仅在环境变量仍指向本次安装 relay 时恢复安装前的
值，避免覆盖用户后续修改；随后完全退出并重开 Desktop。
