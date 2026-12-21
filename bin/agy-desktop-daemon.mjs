#!/usr/bin/env node
// Pi ↔ Antigravity Desktop 后台桥接进程入口（必须从桌面端对话里运行的命令启动）
import { main } from "../src/daemon.ts";

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
