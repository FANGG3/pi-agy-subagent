#!/usr/bin/env bash
# Install the companion Antigravity Desktop plugin (pi-bridge) into ~/.gemini/config/plugins/pi-bridge
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_DIR="${PI_AGY_GEMINI_DIR:-$HOME/.gemini}/config/plugins/pi-bridge"

mkdir -p "$TARGET_DIR/core/src" "$TARGET_DIR/core/bin"
cp -R "$ROOT/desktop-plugin/." "$TARGET_DIR/"
cp "$ROOT/src/desktop-bridge.ts" "$ROOT/src/history.ts" "$ROOT/src/daemon.ts" "$TARGET_DIR/core/src/"
cp "$ROOT/bin/agy-desktop-daemon.mjs" "$ROOT/bin/start-daemon.sh" "$TARGET_DIR/core/bin/"
chmod +x "$TARGET_DIR/core/bin/agy-desktop-daemon.mjs" "$TARGET_DIR/core/bin/start-daemon.sh" "$TARGET_DIR/server/index.mjs"

echo "Installed Antigravity Desktop plugin to: $TARGET_DIR"
echo "Next steps:"
echo "  1. Open Antigravity Desktop (or restart if already open)."
echo "  2. Open any conversation so the SessionStart hook starts the background bridge,"
echo "     or say '启动 Pi 桥接' in any Desktop conversation."
echo "  3. Open 'Pi Bridge' from the left sidebar to view the live read-only dashboard."
