Codex Proxy Windows x64 一键部署包

前提：
1. Windows 10/11 x64。
2. 目标设备已安装并至少启动一次 Codex Desktop。

安装：
1. 解压整个压缩包。
2. 双击 INSTALL.cmd，允许 UAC。
3. 安装完成后，服务随当前 Windows 用户登录自动启动。

默认地址：
- 本机：http://127.0.0.1:5690/
- 局域网：http://目标设备IP:5690/

固定公网域名（可选）：
1. 在 Cloudflare Zero Trust 创建“远程管理”的 Tunnel。
2. 把 Public Hostname 指向 http://127.0.0.1:5690。
3. 从 Cloudflare 复制 Tunnel Token，只把 Token 内容写入本目录 tunnel-token.txt。
4. 双击 INSTALL.cmd。安装器会注册 Cloudflared Windows 服务。
5. 安装后删除 tunnel-token.txt；不要分享含 Token 的文件。

安装完成后，控制台会显示 Codex Proxy Access key。浏览器首次访问时用它登录。
旧版本首次安全升级会轮换旧密钥；之后升级保持当前密钥。

安装器会让 Codex Desktop 和网页连接同一个 App Server。安装后必须完全退出
Codex Desktop（包括后台进程）并重新打开，环境变量才会生效。无需 Remote Control
配对。Desktop 与手机可打开同一会话，共享消息和事件。

若目标机已存在 Cloudflared 服务，安装器不会覆盖它。

卸载：
- 双击 UNINSTALL.cmd。
- 若安装前已配置 CODEX_APP_SERVER_WS_URL，卸载会恢复旧值；否则删除本安装值。
- 卸载后完全退出并重开 Codex Desktop，恢复其原连接方式。
- 卸载器不会删除 Cloudflared，避免影响同机其他 Tunnel。
