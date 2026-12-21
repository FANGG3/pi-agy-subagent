#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");
const APP_URI = "ui://pi-bridge/dashboard.html";
const APP_HTML_PATH =
	process.env.PI_BRIDGE_UI_HTML || path.join(PLUGIN_ROOT, "dist", "app.html");
const SUBAGENT_DIR =
	process.env.PI_AGY_SUBAGENT_DIR ||
	(fs.existsSync(path.join(PLUGIN_ROOT, "core", "src", "desktop-bridge.ts"))
		? path.join(PLUGIN_ROOT, "core")
		: path.resolve(PLUGIN_ROOT, ".."));

const bridge = await import(
	pathToFileURL(path.join(SUBAGENT_DIR, "src", "desktop-bridge.ts")).href
);
const history = await import(
	pathToFileURL(path.join(SUBAGENT_DIR, "src", "history.ts")).href
);

// ---------------------------------------------------------------------------
// fs.watch 事件驱动版本推进（零轮询空转，变化时毫秒级唤醒挂起的 UI 长连接）
// ---------------------------------------------------------------------------
let stateVersion = 1;
const waiters = new Set();
const activeConvWatchers = new Map();
let bumpDebounce;

function bumpVersion() {
	if (bumpDebounce) clearTimeout(bumpDebounce);
	bumpDebounce = setTimeout(() => {
		bumpDebounce = undefined;
		stateVersion++;
		for (const fn of [...waiters]) {
			waiters.delete(fn);
			fn();
		}
	}, 40);
}

function setupPersistentWatchers() {
	const dirsToWatch = [
		bridge.getBridgeDir(),
		bridge.getInboxDir(),
		bridge.getDesktopAnnotationsDir(),
	];
	for (const dir of dirsToWatch) {
		try {
			fs.mkdirSync(dir, { recursive: true });
			const w = fs.watch(dir, (_ev, filename) => {
				// 忽略 daemon.json 每 4 秒的心跳写入，避免无意义唤醒
				if (filename === "daemon.json") return;
				bumpVersion();
			});
			w.on("error", () => {});
		} catch {
			// ignore
		}
	}
}

function syncActiveTranscriptWatchers(requests) {
	const needed = new Set();
	for (const r of requests) {
		if (r.status !== "dispatched" || !r.conversationId) continue;
		const tp = bridge.getTranscriptPath(r.conversationId);
		if (tp) needed.add(path.dirname(tp));
	}
	for (const [dir, w] of activeConvWatchers) {
		if (!needed.has(dir)) {
			try {
				w.close();
			} catch {
				// ignore
			}
			activeConvWatchers.delete(dir);
		}
	}
	for (const dir of needed) {
		if (activeConvWatchers.has(dir)) continue;
		try {
			const w = fs.watch(dir, () => bumpVersion());
			w.on("error", () => {});
			activeConvWatchers.set(dir, w);
		} catch {
			// ignore
		}
	}
}

function waitForVersionChange(sinceVersion, timeoutMs) {
	if (stateVersion > sinceVersion) return Promise.resolve(true);
	return new Promise((resolve) => {
		const done = (changed) => {
			clearTimeout(timer);
			waiters.delete(onWake);
			resolve(changed);
		};
		const onWake = () => done(true);
		const timer = setTimeout(() => done(false), Math.max(1000, Math.min(timeoutMs || 25_000, 30_000)));
		waiters.add(onWake);
	});
}

setupPersistentWatchers();

async function buildDashboardData() {
	const daemon = bridge.readDaemonStatus();
	const sessions = await bridge.listDesktopSessions({ limit: 40 });
	const sessionMap = new Map(sessions.map((s) => [s.conversationId, s]));

	const rawRequests = bridge.listDesktopBridgeRequests(60);
	const requests = rawRequests.map((r) => {
		const sess = r.conversationId ? sessionMap.get(r.conversationId) : undefined;
		let progress;
		if (r.status === "dispatched" && r.conversationId) {
			progress = bridge.peekProgress(r.conversationId, r.matchedStep ?? -1);
		}
		const tp = r.conversationId ? bridge.getTranscriptPath(r.conversationId) : undefined;
		return {
			...r,
			sessionTitle: sess?.title || r.title || "",
			projectName: sess?.projectName || "",
			transcriptUri: tp ? pathToFileURL(tp).href : undefined,
			progress,
		};
	});

	const enrichedSessions = sessions.map((s) => {
		const tp = bridge.getTranscriptPath(s.conversationId);
		const reqCount = requests.filter((r) => r.conversationId === s.conversationId).length;
		return {
			...s,
			transcriptUri: tp ? pathToFileURL(tp).href : undefined,
			piRequestCount: reqCount,
		};
	});

	syncActiveTranscriptWatchers(rawRequests);

	return {
		version: stateVersion,
		updatedAt: new Date().toISOString(),
		daemon,
		requests,
		sessions: enrichedSessions,
	};
}

const TOOLS = [
	{
		name: "open_pi_bridge",
		title: "Pi Bridge",
		description:
			"Open the read-only Pi Bridge dashboard to view Pi <-> Antigravity Desktop requests, replies, and jump across Desktop conversations.",
		inputSchema: { type: "object", properties: {}, additionalProperties: false },
		_meta: {
			ui: { resourceUri: APP_URI },
			"com.google.antigravity/ui": {
				entrypoints: [
					{ type: "global", title: "Pi Bridge" },
					{ type: "aux_pane", title: "Pi Bridge" },
				],
			},
		},
	},
	{
		name: "app_get_dashboard",
		title: "Get Pi Bridge dashboard data",
		description: "App-only read-only tool returning daemon status, Pi requests, and Desktop sessions.",
		inputSchema: { type: "object", properties: {}, additionalProperties: false },
		_meta: { ui: { visibility: ["app"] } },
	},
	{
		name: "app_wait_update",
		title: "Wait for Pi Bridge file-system update",
		description: "App-only event-driven long-poll backed by fs.watch; resolves immediately when inbox/transcript changes.",
		inputSchema: {
			type: "object",
			properties: {
				sinceVersion: { type: "number" },
				timeoutMs: { type: "number" },
			},
			additionalProperties: false,
		},
		_meta: { ui: { visibility: ["app"] } },
	},
	{
		name: "app_read_session_history",
		title: "Read Desktop session history",
		description: "App-only read-only tool returning recent conversation turns for a Desktop session.",
		inputSchema: {
			type: "object",
			properties: {
				conversationId: { type: "string" },
				limit: { type: "number" },
			},
			required: ["conversationId"],
			additionalProperties: false,
		},
		_meta: { ui: { visibility: ["app"] } },
	},
	{
		name: "app_clear_requests",
		title: "Clear finished Pi bridge requests",
		description: "App-only tool to clear completed/errored request records from inbox.",
		inputSchema: { type: "object", properties: {}, additionalProperties: false },
		_meta: { ui: { visibility: ["app"] } },
	},
];

function sendMessage(msg) {
	process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handleRequest(req) {
	const { method, params } = req;

	if (method === "initialize") {
		return {
			protocolVersion: params?.protocolVersion || "2024-11-05",
			capabilities: { tools: {}, resources: {} },
			serverInfo: { name: "pi-bridge-monitor", version: "0.2.0" },
		};
	}

	if (method === "notifications/initialized" || method === "ping") {
		return {};
	}

	if (method === "tools/list") {
		return { tools: TOOLS };
	}

	if (method === "resources/list") {
		return {
			resources: [
				{
					uri: APP_URI,
					name: "Pi Bridge Dashboard",
					description: "Read-only Pi <-> Antigravity Desktop monitor & conversation viewer",
					mimeType: "text/html;profile=mcp-app",
					_meta: { ui: { prefersBorder: false } },
				},
			],
		};
	}

	if (method === "resources/read") {
		if (params?.uri !== APP_URI) {
			throw Object.assign(new Error(`Unknown resource URI: ${params?.uri}`), { code: -32602 });
		}
		const html = fs.existsSync(APP_HTML_PATH)
			? fs.readFileSync(APP_HTML_PATH, "utf8")
			: "<!doctype html><html><body><p>Build missing: run npm run build:ui</p></body></html>";
		return {
			contents: [
				{
					uri: APP_URI,
					mimeType: "text/html;profile=mcp-app",
					text: html,
					_meta: { ui: { prefersBorder: false } },
				},
			],
		};
	}

	if (method === "tools/call") {
		const name = params?.name;
		const args = params?.arguments || {};

		if (name === "open_pi_bridge" || name === "app_get_dashboard") {
			const data = await buildDashboardData();
			return {
				content: [
					{
						type: "text",
						text: `Pi Bridge: daemon=${data.daemon.online ? "ONLINE" : "OFFLINE"}, requests=${data.requests.length}, sessions=${data.sessions.length}`,
					},
				],
				structuredContent: data,
			};
		}

		if (name === "app_wait_update") {
			const since = Number(args.sinceVersion || 0);
			const timeoutMs = Number(args.timeoutMs || 25_000);
			const changed = await waitForVersionChange(since, timeoutMs);
			if (!changed) {
				return {
					content: [{ type: "text", text: "no-change" }],
					structuredContent: { changed: false, version: stateVersion },
				};
			}
			const data = await buildDashboardData();
			return {
				content: [{ type: "text", text: `updated v${data.version}` }],
				structuredContent: { changed: true, ...data },
			};
		}

		if (name === "app_read_session_history") {
			const conversationId = String(args.conversationId || "").trim();
			const limit = Number(args.limit || 24);
			const res = await history.readHistory({
				conversationId,
				limit,
				include: ["system"],
			});
			// 只保留用户、助手正文和来自外部智能体（Pi 中继）的消息
			const turns = res.steps
				.filter((s) => {
					if (s.kind === "user" || s.kind === "assistant") return Boolean(s.text);
					if (s.kind === "system" && s.text.includes("[Message]")) return true;
					return false;
				})
				.map((s) => {
					let text = s.text;
					let role = s.kind;
					if (s.kind === "system") {
						const m = text.match(/content=([\s\S]*?)(?:<\/SYSTEM_MESSAGE>|$)/);
						text = m?.[1]?.trim() || text;
						role = "pi";
					}
					return {
						stepIndex: s.stepIndex,
						role,
						createdAt: s.createdAt,
						text: text.slice(0, 6000),
					};
				});
			const tp = bridge.getTranscriptPath(conversationId);
			return {
				content: [{ type: "text", text: `${turns.length} turns` }],
				structuredContent: {
					conversationId,
					totalSteps: res.totalSteps,
					transcriptUri: tp ? pathToFileURL(tp).href : undefined,
					turns,
				},
			};
		}

		if (name === "app_clear_requests") {
			bridge.clearDesktopBridgeInbox();
			const data = await buildDashboardData();
			return {
				content: [{ type: "text", text: "Cleared" }],
				structuredContent: data,
			};
		}

		throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32601 });
	}

	throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
	const trimmed = line.trim();
	if (!trimmed) return;
	let req;
	try {
		req = JSON.parse(trimmed);
	} catch {
		return;
	}
	if (req.id === undefined || req.id === null) {
		try {
			await handleRequest(req);
		} catch {
			// ignore
		}
		return;
	}
	try {
		const result = await handleRequest(req);
		sendMessage({ jsonrpc: "2.0", id: req.id, result });
	} catch (err) {
		sendMessage({
			jsonrpc: "2.0",
			id: req.id,
			error: {
				code: typeof err?.code === "number" ? err.code : -32603,
				message: err instanceof Error ? err.message : String(err),
			},
		});
	}
});
