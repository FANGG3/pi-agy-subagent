#!/usr/bin/env bash
# 启动（或重启）Pi ↔ Antigravity Desktop 后台桥接进程。
# 传 --if-needed 时：如果当前已有健康进程且连着同一个桌面端地址，直接退出（适合 SessionStart hook）。
set -euo pipefail

IF_NEEDED=0
if [[ "${1:-}" == "--if-needed" ]]; then
	IF_NEEDED=1
fi

if [[ -z "${ANTIGRAVITY_LS_ADDRESS:-}" || -z "${ANTIGRAVITY_CSRF_TOKEN:-}" ]]; then
	if [[ "$IF_NEEDED" -eq 1 ]]; then
		echo '{}'
		exit 0
	fi
	echo "ERROR: 缺少 ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN。请在 Antigravity 桌面端对话里运行此脚本。" >&2
	exit 2
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BRIDGE_DIR="${PI_AGY_GEMINI_DIR:-$HOME/.gemini}/pi-bridge"
mkdir -p "$BRIDGE_DIR"
PID_FILE="$BRIDGE_DIR/daemon.pid"
ADDR_FILE="$BRIDGE_DIR/daemon.addr"
LOG_FILE="$BRIDGE_DIR/daemon.log"

if [[ "$IF_NEEDED" -eq 1 && -f "$PID_FILE" && -f "$ADDR_FILE" ]]; then
	OLD_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
	OLD_ADDR="$(cat "$ADDR_FILE" 2>/dev/null || true)"
	if [[ -n "$OLD_PID" && "$OLD_ADDR" == "$ANTIGRAVITY_LS_ADDRESS" ]] && kill -0 "$OLD_PID" 2>/dev/null; then
		if grep -q '"lsOk": true' "$BRIDGE_DIR/daemon.json" 2>/dev/null; then
			echo '{}'
			exit 0
		fi
	fi
fi

# 停掉旧实例（桌面端重启后旧进程拿的是失效令牌）
if [[ -f "$PID_FILE" ]]; then
	OLD_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
	if [[ -n "$OLD_PID" ]] && kill -0 "$OLD_PID" 2>/dev/null; then
		kill "$OLD_PID" 2>/dev/null || true
		for _ in 1 2 3 4 5; do kill -0 "$OLD_PID" 2>/dev/null || break; sleep 0.3; done
	fi
	rm -f "$PID_FILE"
fi

# 日志超过 5MB 时轮转
if [[ -f "$LOG_FILE" ]] && [[ "$(stat -f%z "$LOG_FILE" 2>/dev/null || echo 0)" -gt 5242880 ]]; then
	mv "$LOG_FILE" "$LOG_FILE.1"
fi

printf '%s\n' "$ANTIGRAVITY_LS_ADDRESS" > "$ADDR_FILE"
NEW_PID="$(node -e '
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const out = fs.openSync(process.argv[2], "a");
const child = spawn(process.execPath, [process.argv[1]], {
  detached: true,
  stdio: ["ignore", out, out],
  env: process.env,
});
child.unref();
process.stdout.write(String(child.pid));
' "$ROOT/bin/agy-desktop-daemon.mjs" "$LOG_FILE")"

if [[ "$IF_NEEDED" -eq 1 ]]; then
	echo '{}'
	exit 0
fi

for _ in $(seq 1 20); do
	if [[ -f "$BRIDGE_DIR/daemon.json" ]] && grep -q "\"pid\": $NEW_PID" "$BRIDGE_DIR/daemon.json" 2>/dev/null; then
		if grep -q '"lsOk": true' "$BRIDGE_DIR/daemon.json"; then
			echo "OK: Pi 桥接已启动 (pid ${NEW_PID}), 日志 ${LOG_FILE}"
			exit 0
		fi
	fi
	sleep 0.5
done

echo "WARN: 进程已启动 (pid ${NEW_PID}) 但尚未确认连上桌面端，请查看日志: ${LOG_FILE}"
tail -n 5 "$LOG_FILE" || true
