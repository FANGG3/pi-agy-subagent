# pi-agy-subagent

Use **Google Antigravity Desktop** as a background subagent from [Pi](https://github.com/earendil-works/pi) (`@earendil-works/pi-coding-agent`) — **pure direct RPC**: no CLI wrapper, no desktop plugin, no daemon, no local gateway, no inbox queue, no relay conversations, no SQLite/transcript copying.

## Architecture

```text
Pi tools (agy_agent / agy_models / agy_sessions / agy_history / agy_artifacts / agy_bridge / agy_rpc)
  └─ credentials discovered WITHOUT reading any files:
       ├─ locate the Desktop `language_server` process via `ps` (`--app_data_dir antigravity --standalone`)
       ├─ read `ANTIGRAVITY_SERVER_CSRF_TOKEN` from the process environment (`ps eww` on macOS,
       │  `/proc/<pid>/environ` on Linux)
       └─ find its loopback port via `lsof` and probe `ConversationService/ListConversations`
       └─ fallback: if process discovery finds nothing, read `~/.gemini/antigravity/daemon/hub_<port>.json`
            └─ direct POST http://127.0.0.1:<port>/<Service>/<Method>
                 headers: Connect-Protocol-Version: 1, x-antigravity-csrf-token: <token>
                   ├─ product.v1.ConversationService
                   │    CreateConversation / ListConversations / GetConversation /
                   │    UpdateConversation / DeleteConversation
                   └─ exa.language_server_pb.LanguageServerService
                        SendUserCascadeMessage / GetCascadeTrajectorySteps / SearchConversations /
                        GetConversationMetadata / ReadDir / ReadFile / ForceStopCascadeTree /
                        SubscribeToRemoteControlLocations (Connect stream) / ...
```

Discovery is cached for 3 seconds and re-probed on connection/401 errors, so restarting Antigravity Desktop
(new pid / new port / new CSRF token) works automatically. Process discovery is primary (no file reads); the
`hub_*.json` file written by Desktop is only used as a fallback when process discovery yields nothing
(e.g. restricted `ps`/`lsof`). No background process and no extra listening port are involved.

## Requirements

- Node.js `>= 22.5.0`
- [Pi](https://github.com/earendil-works/pi) (`@earendil-works/pi-coding-agent`)
- Google Antigravity Desktop (macOS / Linux) running locally
- Standard OS utilities `ps` + `lsof` (already installed on macOS; `lsof` may need installation on Linux)

## Installation

```bash
pi install https://github.com/FANGG3/pi-agy-subagent.git
```

That's it — no companion plugin or install script needed. Tools work as soon as Antigravity Desktop is running. Credentials are discovered from the Desktop process (with `hub_*.json` fallback if process discovery fails).

## Exposed Pi Tools

| Tool | Purpose | RPC |
| --- | --- | --- |
| `agy_agent` | Start a new Desktop conversation or send a follow-up to **any existing `conversationId`** (sync wait or `wait=false` async) | `CreateConversation` / `SendUserCascadeMessage` + `GetConversation` + `GetCascadeTrajectorySteps` |
| `agy_models` | Inspect available models (IDs, thinking levels, context/output limits, remaining quota), quota buckets, or account plan status — pick valid `agy_agent(model=...)` values | `GetAvailableModels` / `RetrieveUserQuotaSummary` / `GetUserStatus` |
| `agy_sessions` | List/filter Desktop conversations, inspect details, or control them: `rename` / `archive` / `unarchive` / `pin` / `unpin` / `star` / `unstar` / `stop` / `fork` / `revert` / `delete` (`delete` is permanent). Auto-resolves Remote Control sessions from raw remote IDs via `rc~<instanceId>~<rawId>` | `ListConversations` / `GetConversation` / `UpdateConversation` / `ForceStopCascadeTree` / `ForkConversation` / `RevertToCascadeStep` / `DeleteConversation` / `GetConversationMetadata` |
| `agy_history` | Read recent turns or step ranges (`read`), search across conversations (`search` keyword/regex), or inspect a single step in full (`get_step`). Works with local and Remote Control conversations (`rc~...` IDs are auto-qualified) | `GetCascadeTrajectorySteps` / `SearchConversations` / `GetConversationMetadata` |
| `agy_artifacts` | List and read reports, scripts, dumps, and images produced inside a Desktop conversation | `ReadDir` / `ReadFile` |
| `agy_bridge` | Connection status (incl. Remote Control hosts), list async requests, fetch live result by `requestId`, or cancel a request | direct RPC + `ForceStopCascadeTree` + `SubscribeToRemoteControlLocations` |
| `agy_rpc` | Raw RPC call to **any** method (`service` = `conversation` \| `language_server`, `method`, JSON `params`); `action='list'` shows the known 418-method LanguageServerService catalog (with optional `filter`) | any method (Desktop returns 404/501 for unknown/unimplemented) |

### Why only these 7 preset tools?

The preset tools cover what Pi actually needs to **drive** Desktop: talk to conversations (`agy_agent`),
pick models/quota (`agy_models`), inspect/control conversations (`agy_sessions`), read/search history
(`agy_history`), read artifacts (`agy_artifacts`), track connection/async requests (`agy_bridge`), plus
`agy_rpc` as the full-power escape hatch.

Deliberately **not** preset: terminal control, filesystem writes, git/VCS, browser control, native
memory, settings, triggers, sidecars. Pi already has equivalent local tools (bash/read/write/edit/revert)
or they are low-frequency/risky; reach them via `agy_rpc(service="language_server", method=...)` when needed.

### Remote Control conversations

Remote Control peer hosts are discovered via `SubscribeToRemoteControlLocations` (Connect server-stream), which
returns entries like `{instanceId: "<uuid>-v2", displayName, status: "STATUS_CONNECTED"}`. A Remote Control
conversation ID is qualified as `rc~<instanceId>~<rawId>`.

`agy_history` and `agy_sessions(action="info")` accept either the qualified ID or the raw remote ID (the
extension resolves the prefix through that RPC and `GetConversationMetadata`). Remote reads are served from the
local trajectory cache when the remote host tunnel is offline (`GetCascadeTrajectory` may return 503
`tunnel unavailable`); local-only RPCs (`ListConversations`, `WaitForConversationFullyIdle`,
`ListAgentRemoteSessions`) do not list or control remote sessions.

### Capability coverage

Because `agy_rpc` accepts any valid method name, the full Antigravity Desktop RPC surface is reachable — for example:

- **Models & quota**: `GetAvailableModels`, `GetCascadeModelConfigData`, `RetrieveUserQuotaSummary`, `GetUserStatus`
- **Projects & workspaces**: `ListProjects`, `CreateProject`, `UpdateProject`, `DeleteProject`, `AddTrackedWorkspace`, `GetWorkingDirectories`
- **Skills / plugins / MCP / sidecars**: `GetAllSkills`, `GetAllWorkflows`, `GetAllRules`, `GetAllPlugins`, `RefreshMcpServers`, `GetMcpServerStates`, `ToggleMcpServer`, `GetSidecars`, `GetSidecarLogs`
- **Conversation control**: `ForkConversation`, `RevertToCascadeStep`, `CancelCascadeSteps`, `CancelCascadeInvocation`, `WaitForConversationFullyIdle`, `GetCascadeTrajectory`, `GetChapterTitles`, `GetTrajectoryFileDiffs`
- **Terminals / files / memory / diagnostics**: `CreateTerminal`, `ListTerminals`, `SendTerminalInput`, `WriteFile`, `DeleteFileOrDirectory`, `ListNativeMemories`, `PutNativeMemory`, `GetDebugDiagnostics`, `CaptureScreenshot`

Not included: running Antigravity LS as a Pi **LLM model provider** (streaming chat, MCP tool round-trip, rewind). That is a separate integration pattern implemented by `Masterisk-F/pi-antigravity-ls-provider`.

## Troubleshooting

- **`未发现正在运行的 Antigravity Desktop`**: Antigravity Desktop is not running (or has not finished starting), or its
  `language_server` process has no `ANTIGRAVITY_SERVER_CSRF_TOKEN` env visible to your user. Make sure Desktop is
  running as the same OS user; setting `ANTIGRAVITY_LS_ADDRESS` + `ANTIGRAVITY_CSRF_TOKEN` overrides discovery.
- **`HTTP 404` / `501`**: the method name does not exist or is unimplemented in this Desktop build.
  Use `agy_rpc(action="list")` to see the known catalog, or `agy_rpc(action="list", filter="...")`.
- **`HTTP 401/403`**: the cached discovery is stale after a Desktop restart; the cache is invalidated on 401/403
  and re-probed on the next call.
- Only loopback (`127.0.0.1`) requests are made; no local listening port is opened by this extension. Credential files
  (`hub_*.json`) are only read as a fallback when process-based discovery (`ps`/`lsof`/env) fails.

## Development

```bash
# Syntax check all TypeScript sources
npm run check

# Run unit tests
npm test
```

See [CHANGELOG.md](./CHANGELOG.md) for the 0.3.0 direct-RPC migration notes.

## License

[MIT](./LICENSE)
