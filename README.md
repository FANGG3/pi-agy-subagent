# pi-agy-subagent

Use **Google Antigravity Desktop** as a background subagent from [Pi](https://github.com/earendil-works/pi) (`@earendil-works/pi-coding-agent`) — **no CLI wrapper, no SQLite database copying, no foreground window lock-in**.

Includes a companion Antigravity Desktop plugin (`desktop-plugin/`, installed as `pi-bridge`) with:
- Automatic `SessionStart` daemon startup hook
- Event-driven `fs.watch` background bridge daemon (zero polling)
- Read-only **Pi Bridge** MCP App dashboard (chat-bubble timeline + session switcher)

## Architecture

```text
Pi (agy_agent / agy_sessions / agy_history / agy_artifacts)
  └─ writes ~/.gemini/pi-bridge/inbox/<requestId>.json
       └─ Background Daemon (agy-desktop-daemon.mjs, fs.watch event-driven)
            ├─ new    → ConversationService.CreateConversation
            ├─ send   → Lightweight flash_lite relay → send_message → auto-delete relay
            ├─ manage → ConversationService.UpdateConversation (rename / archive / pin / star)
            └─ watches target transcript_full.jsonl → writes reply back to Pi
```

## Requirements

- Node.js `>= 22.5.0`
- [Pi](https://github.com/earendil-works/pi) (`@earendil-works/pi-coding-agent`)
- Google Antigravity Desktop (macOS / Linux)

## Installation

### 1. Install the Pi extension

```bash
pi install https://github.com/FANGG3/pi-agy-subagent.git
```

### 2. Install the Antigravity Desktop companion plugin (`pi-bridge`)

```bash
git clone https://github.com/FANGG3/pi-agy-subagent.git /tmp/pi-agy-subagent
bash /tmp/pi-agy-subagent/install.sh
rm -rf /tmp/pi-agy-subagent
```

Then open (or start) any conversation in Antigravity Desktop — the `SessionStart` hook will automatically start the background bridge daemon. You can also say **"启动 Pi 桥接"** in any Desktop conversation at any time.

## Exposed Pi Tools

| Tool | Purpose |
| --- | --- |
| `agy_agent` | Start a new Desktop conversation or send a follow-up to **any existing `conversationId`** (supports `wait=false` async mode) |
| `agy_bridge` | Check background daemon status, list requests, fetch results by `requestId`, or cancel a request |
| `agy_sessions` | List/filter Desktop conversations (with project name, step count, running state, subagents), inspect details, or `rename` / `archive` / `unarchive` / `pin` / `unpin` / `star` / `unstar` |
| `agy_history` | Read recent turns or step ranges (`read`), search across conversations (`search` with keyword/regex), or inspect a single step in full (`get_step`) |
| `agy_artifacts` | List and read reports, scripts, dumps, and images produced inside a Desktop conversation |

## Development

```bash
# Run unit tests
npm test

# Rebuild the Antigravity Desktop MCP App UI bundle (optional; prebuilt dist/app.html is included)
cd desktop-plugin && npm install && npm run build:ui
```

## License

[MIT](./LICENSE)
