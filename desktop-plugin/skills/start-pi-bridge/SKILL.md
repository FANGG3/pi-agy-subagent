---
name: start-pi-bridge
description: Start, restart, check or stop the Pi ↔ Antigravity Desktop background bridge process. Use when the user says 启动 Pi 桥接 / 重启 Pi 桥接 / Pi 桥接状态 / 停止 Pi 桥接, or when Pi reports the bridge is not ready (e.g. after Antigravity Desktop restarted).
---

# Pi 桥接后台进程

Pi 通过这个后台进程在 Antigravity 桌面端新建对话、向任意对话发消息、改对话属性。它调用官方
`ConversationService`，所需的地址和令牌只提供给桌面端对话里执行的命令，所以必须由你（桌面端智能体）
用 `run_command` 启动。桌面端每次重启后令牌会变，需要重新启动。

脚本位置：`~/.gemini/config/plugins/pi-bridge/core/bin/start-daemon.sh`

## 启动 / 重启

```bash
bash ~/.gemini/config/plugins/pi-bridge/core/bin/start-daemon.sh
```

- 输出 `OK: Pi 桥接已启动` 即成功。脚本会先停掉旧实例，重复执行是安全的。
- 如果终端沙箱拦截了本地连接（连不上、HTTP 403、`Port ... not allowed`），只把这一条命令放到沙箱外重跑。
- 输出 `WARN` 时，把日志最后几行告诉用户。

## 查看状态

```bash
cat ~/.gemini/pi-bridge/daemon.json; tail -n 20 ~/.gemini/pi-bridge/daemon.log
```

`aliveAt` 在几秒内且 `lsOk` 为 `true` 表示正常。

## 停止

```bash
kill "$(cat ~/.gemini/pi-bridge/daemon.pid)"
```

## 回复用户

用一两句话说明结果即可，例如「Pi 桥接已启动，Pi 现在可以在后台操作桌面端的任意对话了。」
