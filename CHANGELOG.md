# Changelog

## 0.3.0

- **Pure direct RPC**: read Antigravity Desktop hub credentials from
  `~/.gemini/antigravity/daemon/hub_<port>.json` (written by Desktop at startup, mode `0600`)
  before every call; no companion desktop plugin, no daemon, no local gateway port,
  no inbox queue, no relay conversations, no SQLite/transcript scanning.
- `agy_agent` now sends to existing conversations via `LanguageServerService/SendUserCascadeMessage`
  and waits for replies via `GetConversation` + `GetCascadeTrajectorySteps`.
- `agy_sessions` uses `ListConversations` / `GetConversation` / `UpdateConversation` (including
  child/subagent lookup via `parentConversationId`).
- `agy_history` reads `GetCascadeTrajectorySteps` and searches via `SearchConversations`.
- `agy_artifacts` lists and reads files via `ReadDir` / `ReadFile`.
- `agy_rpc` accepts any valid RPC method name (Desktop returns 404/501 for unknown/unimplemented)
  and `action="list"` exposes the catalog of 418 known `LanguageServerService` methods
  (`src/rpc-methods.ts`, merged from public proto schemas + verified against Desktop 2.42.0).
- `agy_bridge` reports direct connection status and manages async requests (`ForceStopCascadeTree`).
- **Credential discovery**: process-based discovery is primary — locate the Desktop `language_server` process
  (`ps`), read `ANTIGRAVITY_SERVER_CSRF_TOKEN` from its process environment (`ps eww` on macOS,
  `/proc/<pid>/environ` on Linux), and probe its `lsof` loopback ports. When process discovery finds nothing,
  it falls back to Desktop's `hub_<port>.json` (`parseHubFile` / `discoverDesktopHub`). Discovery is cached 3s
  and invalidated on connection/401 errors.
- **Remote Control support**: `SubscribeToRemoteControlLocations` (Connect server-stream) discovers remote
  hosts (`rc~<instanceId>~<rawId>` prefix source); `agy_history` / `agy_sessions info` auto-qualify raw remote
  IDs, and `agy_bridge status` lists connected remote hosts.
- Added preset tool `agy_models` (`GetAvailableModels` / `RetrieveUserQuotaSummary` / `GetUserStatus`).
- `agy_sessions` gained control actions: `stop`, `fork`, `revert`, `delete` (via `ForceStopCascadeTree`,
  `ForkConversation`, `RevertToCascadeStep`, `DeleteConversation`).
- `agy_agent` errors now include the `conversationId` and a `agy_sessions(action="stop")` hint on abort/timeout;
  unknown `project` errors list available project IDs.
- Added CI workflow, `npm run check`, and extended unit tests.

## 0.2.0

- Initial release: Pi extension + companion desktop plugin (`pi-bridge`) with daemon, inbox queue,
  relay conversations and read-only MCP App dashboard.
