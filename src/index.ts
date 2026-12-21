import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	type DesktopBridgeRequest,
	type DesktopSessionSummary,
	cancelDesktopRequest,
	enqueueDesktopRequest,
	getDesktopSession,
	getMostRecentDesktopSession,
	listDesktopBridgeRequests,
	listDesktopSessions,
	readDaemonStatus,
	readDesktopRequest,
	resolveDesktopProject,
	waitForDesktopRequest,
} from "./desktop-bridge.ts";
import {
	getStep,
	listArtifacts,
	parseInclude,
	readArtifact,
	readHistory,
	renderStep,
	searchHistory,
} from "./history.ts";

/** 单次工具输出总字数上限，避免撑爆 Pi 上下文 */
const MAX_OUTPUT_CHARS = 60_000;

function capOutput(t: string): string {
	if (t.length <= MAX_OUTPUT_CHARS) return t;
	return `${t.slice(0, MAX_OUTPUT_CHARS)}\n\n…（输出过长已截断，请缩小范围：减少 limit、指定 fromStep/toStep，或用 get_step 看单步）`;
}

function text(t: string) {
	return [{ type: "text" as const, text: capOutput(t) }];
}

function formatSession(s: DesktopSessionSummary): string {
	const tags = [
		`[${s.projectName ?? "-"}]`,
		s.runStatus === "running" ? "[运行中]" : "",
		s.archived ? "[已归档]" : "",
		s.isSubagent ? `[子代理 ← ${s.parentConversationId?.slice(0, 8)}]` : "",
	]
		.filter(Boolean)
		.join(" ");
	return `${tags} ${s.conversationId} | ${s.title} | ${s.stepCount} 步 | 最近活动 ${s.lastModifiedAt ?? "-"}`;
}

function formatRequest(r: DesktopBridgeRequest): string {
	const what = r.kind === "manage" ? `manage ${JSON.stringify(r.annotations ?? {})}` : (r.prompt ?? "").replace(/\s+/g, " ").slice(0, 80);
	return `[${r.status}${r.cancelled ? "/cancelled" : ""}] ${r.requestId} | ${r.kind}${r.conversationId ? ` → ${r.conversationId.slice(0, 8)}` : ""} | ${r.createdAt} | ${what}`;
}

const START_HINT =
	"请在 Antigravity 桌面端任意对话里说「启动 Pi 桥接」（桌面端每次重启后需要启动一次）。只读查询类工具（agy_sessions list/info、agy_history、agy_artifacts）不受影响。";

function requireDaemon(): void {
	const d = readDaemonStatus();
	if (!d.online) throw new Error(`后台桥接未就绪：${d.reason ?? "未知原因"}。${START_HINT}`);
}

// ---------------------------------------------------------------------------
// agy_agent
// ---------------------------------------------------------------------------

const agyAgentTool = defineTool({
	name: "agy_agent",
	label: "Antigravity Desktop",
	description:
		"Send a message to ANY Antigravity Desktop conversation (by conversationId), or start a new Desktop conversation, and get the reply back. Runs in the background inside Antigravity Desktop with its own model, tools and history — it does not need the conversation to be open, and the user can keep working in Desktop at the same time.",
	promptSnippet: "Send a message to any Antigravity Desktop conversation, or start a new one",
	promptGuidelines: [
		"Use agy_agent without conversationId to start a new Desktop conversation (it lands in the project matching Pi's cwd unless project is given); the reply includes its conversationId for follow-ups.",
		"Use agy_agent with conversationId to send a follow-up into any existing Desktop conversation; find IDs with agy_sessions or agy_history(action='search').",
		"For long tasks use wait=false and check later with agy_bridge(action='get_request').",
	],
	parameters: Type.Object({
		prompt: Type.String({ description: "Message to send." }),
		conversationId: Type.Optional(
			Type.String({ description: "Existing Desktop conversation to send to. Omit to start a new conversation." }),
		),
		project: Type.Optional(
			Type.String({
				description: "New conversation only: Desktop project name/ID/path. Defaults to the project whose workspace contains Pi's cwd.",
			}),
		),
		title: Type.Optional(Type.String({ description: "New conversation only: title. Defaults to '[Pi] <prompt>'." })),
		model: Type.Optional(
			Type.String({ description: "New conversation only: model alias (flash_lite / flash / pro) or model ID." }),
		),
		wait: Type.Optional(
			Type.Boolean({ description: "true (default) = wait for the reply; false = return a requestId immediately." }),
		),
		timeoutSeconds: Type.Optional(Type.Number({ description: "Max wait when wait=true (10-7200s). Default 600." })),
	}),
	async execute(_toolCallId, params, signal, onUpdate, ctx) {
		requireDaemon();

		let req: DesktopBridgeRequest;
		let label: string;
		const targetId = params.conversationId?.trim();
		if (targetId) {
			const target = await getDesktopSession(targetId);
			if (!target) throw new Error(`未找到桌面端对话 ${targetId}，请先用 agy_sessions 或 agy_history(action="search") 确认 ID。`);
			req = enqueueDesktopRequest({ kind: "send", prompt: params.prompt, conversationId: targetId, cwd: ctx.cwd });
			label = `→ [${target.projectName ?? "-"}] ${target.title}`;
		} else {
			const proj = await resolveDesktopProject({ project: params.project, cwd: ctx.cwd });
			if (params.project && !proj) throw new Error(`未找到桌面端项目「${params.project}」。`);
			req = enqueueDesktopRequest({
				kind: "new",
				prompt: params.prompt,
				projectId: proj?.projectId,
				title: params.title,
				model: params.model,
				cwd: ctx.cwd,
			});
			label = `新对话 @ ${proj?.projectName ?? "默认项目"}`;
		}

		if (params.wait === false) {
			return {
				content: text(
					`已提交（${label}），requestId=${req.requestId}。\n稍后用 agy_bridge(action="get_request", requestId="${req.requestId}") 查结果。`,
				),
				details: req,
			};
		}

		const t0 = Date.now();
		const res = await waitForDesktopRequest({
			requestId: req.requestId,
			timeoutSeconds: params.timeoutSeconds,
			signal,
			onProgress: (msg) => onUpdate?.({ content: [{ type: "text", text: msg }], details: { status: "running" } }),
		});
		const header = `[Antigravity Desktop] ${label} | conversationId=${res.conversationId} | ${((Date.now() - t0) / 1000).toFixed(1)}s`;
		return { content: text(`${header}\n\n${res.response ?? ""}`), details: res };
	},
});

// ---------------------------------------------------------------------------
// agy_bridge
// ---------------------------------------------------------------------------

const agyBridgeTool = defineTool({
	name: "agy_bridge",
	label: "Antigravity Bridge",
	description:
		"Background bridge status and request management: whether the Pi ↔ Antigravity Desktop bridge is running, recent requests, a request's result, or cancel a request.",
	promptSnippet: "Check the Antigravity Desktop bridge or manage its requests",
	promptGuidelines: [
		"Use agy_bridge(action='get_request', requestId=...) to fetch the result of an agy_agent call made with wait=false.",
	],
	parameters: Type.Object({
		action: Type.Optional(
			Type.Union(
				[
					Type.Literal("status"),
					Type.Literal("list_requests"),
					Type.Literal("get_request"),
					Type.Literal("cancel_request"),
				],
				{ description: "status (default) | list_requests | get_request | cancel_request" },
			),
		),
		requestId: Type.Optional(Type.String({ description: "Required for get_request / cancel_request." })),
		limit: Type.Optional(Type.Number({ description: "Max requests for list_requests. Default 10." })),
	}),
	async execute(_toolCallId, params) {
		const action = params.action ?? "status";

		if (action === "get_request" || action === "cancel_request") {
			const id = params.requestId?.trim();
			if (!id) throw new Error(`${action} 需要 requestId。`);
			if (action === "cancel_request") {
				const r = cancelDesktopRequest(id);
				return { content: text(`${r.note}${r.request ? `\n${formatRequest(r.request)}` : ""}`), details: r };
			}
			const r = readDesktopRequest(id);
			if (!r) throw new Error(`请求 ${id} 不存在（可能已被清空）。`);
			const body =
				r.status === "done"
					? `\n\n${r.response ?? ""}`
					: r.status === "error"
						? `\n\n错误：${r.error ?? "未知"}`
						: "\n\n尚未完成，稍后再查。";
			return { content: text(`${formatRequest(r)}${body}`), details: r };
		}

		if (action === "list_requests") {
			const list = listDesktopBridgeRequests(params.limit ?? 10);
			return { content: text(list.length ? list.map(formatRequest).join("\n") : "暂无请求。"), details: { requests: list } };
		}

		const d = readDaemonStatus();
		const recent = listDesktopBridgeRequests(5);
		const lines = [
			`后台桥接：${d.online ? `运行中（pid ${d.status?.pid}，启动于 ${d.status?.startedAt}）` : `未就绪 — ${d.reason}`}`,
			d.online ? "" : START_HINT,
			`最近请求：${recent.length ? `\n${recent.map(formatRequest).join("\n")}` : "无"}`,
		].filter(Boolean);
		return { content: text(lines.join("\n")), details: { ...d, recent } };
	},
});

// ---------------------------------------------------------------------------
// agy_sessions
// ---------------------------------------------------------------------------

const MANAGE_ACTIONS = ["rename", "archive", "unarchive", "pin", "unpin", "star", "unstar"] as const;

const agySessionsTool = defineTool({
	name: "agy_sessions",
	label: "Antigravity Sessions",
	description:
		"List and inspect Antigravity Desktop conversations (project, title, step count, running/archived state, subagents), and manage them: rename, archive/unarchive, pin/unpin, star/unstar.",
	promptSnippet: "List, inspect or manage Antigravity Desktop conversations",
	promptGuidelines: [
		"Use agy_sessions(action='list') to find conversation IDs; filter with project or query.",
		"Use agy_sessions(action='info', conversationId=...) for subagents, files and the last exchange.",
	],
	parameters: Type.Object({
		action: Type.Optional(
			Type.Union(
				[Type.Literal("list"), Type.Literal("info"), ...MANAGE_ACTIONS.map((a) => Type.Literal(a))],
				{ description: "list (default) | info | rename | archive | unarchive | pin | unpin | star | unstar" },
			),
		),
		conversationId: Type.Optional(
			Type.String({ description: "Target conversation (info defaults to the most recently active one; required for manage actions)." }),
		),
		title: Type.Optional(Type.String({ description: "New title for rename." })),
		project: Type.Optional(Type.String({ description: "list filter: project name / workspace path substring." })),
		query: Type.Optional(Type.String({ description: "list filter: title substring or ID prefix." })),
		includeSubagents: Type.Optional(Type.Boolean({ description: "list: include subagent conversations." })),
		includeArchived: Type.Optional(Type.Boolean({ description: "list: include archived conversations." })),
		limit: Type.Optional(Type.Number({ description: "list: max conversations. Default 30." })),
	}),
	async execute(_toolCallId, params, signal, _onUpdate, ctx) {
		const action = params.action ?? "list";

		if (action === "list") {
			const sessions = await listDesktopSessions({
				limit: params.limit ?? 30,
				project: params.project,
				query: params.query,
				includeSubagents: params.includeSubagents,
				includeArchived: params.includeArchived,
			});
			return {
				content: text(sessions.length ? sessions.map(formatSession).join("\n") : "没有符合条件的桌面端对话。"),
				details: { sessions },
			};
		}

		if (action === "info") {
			const id = params.conversationId?.trim() || (await getMostRecentDesktopSession())?.conversationId;
			if (!id) throw new Error("没有找到桌面端对话，请传入 conversationId。");
			const s = await getDesktopSession(id);
			if (!s) throw new Error(`未找到桌面端对话 ${id}。`);
			const children = await listDesktopSessions({ parentConversationId: id, limit: 100 });
			const files = await listArtifacts({ conversationId: id, limit: 500 }).catch(() => undefined);
			const tail = await readHistory({ conversationId: id, limit: 2 }).catch(() => undefined);
			const lines = [
				formatSession(s),
				`工作区：${s.workspacePath ?? "-"}`,
				`transcript 步数：${tail?.totalSteps ?? "-"}（最后一步 #${tail?.lastStepIndex ?? "-"}）`,
				`子代理：${children.length}${children.length ? `\n${children.map((c) => `  - ${c.conversationId} | ${c.stepCount} 步 | ${c.runStatus}`).join("\n")}` : ""}`,
				`产出文件：${files ? `${files.files.length}${files.truncated ? "+" : ""} 个（用 agy_artifacts 查看）` : "-"}`,
			];
			if (tail?.steps.length) lines.push("", "最近对话：", ...tail.steps.map((st) => renderStep(st, new Set(), 800)));
			return { content: text(lines.join("\n")), details: { session: s, children, files: files?.files } };
		}

		// 管理类操作：经后台桥接调用官方 UpdateConversation
		requireDaemon();
		const id = params.conversationId?.trim();
		if (!id) throw new Error(`${action} 需要 conversationId。`);
		const annotations: Record<string, unknown> = {
			rename: { title: params.title?.trim() },
			archive: { archived: true },
			unarchive: { archived: false },
			pin: { pinned: true },
			unpin: { pinned: false },
			star: { starred: true },
			unstar: { starred: false },
		}[action] as Record<string, unknown>;
		if (action === "rename" && !params.title?.trim()) throw new Error("rename 需要 title。");
		const req = enqueueDesktopRequest({ kind: "manage", conversationId: id, annotations, cwd: ctx.cwd });
		const res = await waitForDesktopRequest({ requestId: req.requestId, timeoutSeconds: 30, signal });
		return { content: text(`${action} 完成：${id}\n${res.response ?? ""}`), details: res };
	},
});

// ---------------------------------------------------------------------------
// agy_history
// ---------------------------------------------------------------------------

const IncludeSchema = Type.Optional(
	Type.Array(
		Type.Union([
			Type.Literal("tools"),
			Type.Literal("thinking"),
			Type.Literal("system"),
			Type.Literal("checkpoints"),
			Type.Literal("errors"),
		]),
		{
			description:
				"Extra content beyond user messages and assistant replies: tools (tool calls + outputs), thinking, system (system/agent messages), checkpoints (context-compaction summaries), errors.",
		},
	),
);

const agyHistoryTool = defineTool({
	name: "agy_history",
	label: "Antigravity History",
	description:
		"Query Antigravity Desktop conversation history (read-only): read a range or the latest turns, keyword/regex search across conversations, or fetch one step in full.",
	promptSnippet: "Read, search, or fetch steps from Antigravity Desktop conversation history",
	promptGuidelines: [
		"Use agy_history(action='search', query=...) to find where something was discussed, then action='read' with fromStep/toStep around the hit, or action='get_step' for full content.",
		"By default only user messages and assistant replies are shown; add include=['tools'] for tool calls and outputs, ['checkpoints'] for compaction summaries.",
	],
	parameters: Type.Object({
		action: Type.Optional(
			Type.Union([Type.Literal("read"), Type.Literal("search"), Type.Literal("get_step")], {
				description: "read (default) | search | get_step",
			}),
		),
		conversationId: Type.Optional(
			Type.String({
				description: "read/get_step default to the most recently active conversation; search defaults to all conversations.",
			}),
		),
		query: Type.Optional(Type.String({ description: "search: keyword (case-insensitive) or regex." })),
		regex: Type.Optional(Type.Boolean({ description: "search: treat query as a regular expression." })),
		project: Type.Optional(Type.String({ description: "search: limit to one project." })),
		includeSubagents: Type.Optional(Type.Boolean({ description: "search: also search subagent conversations." })),
		fromStep: Type.Optional(Type.Number({ description: "read: first step index (inclusive)." })),
		toStep: Type.Optional(Type.Number({ description: "read: last step index (inclusive)." })),
		stepIndex: Type.Optional(Type.Number({ description: "get_step: the step index." })),
		include: IncludeSchema,
		limit: Type.Optional(Type.Number({ description: "read: max steps (default 20). search: max hits (default 20)." })),
		maxChars: Type.Optional(Type.Number({ description: "Max chars per step: read default 1500, get_step default 20000." })),
	}),
	async execute(_toolCallId, params) {
		const action = params.action ?? "read";
		const include = parseInclude(params.include);

		if (action === "search") {
			const res = await searchHistory({
				query: params.query ?? "",
				regex: params.regex,
				conversationId: params.conversationId,
				project: params.project,
				includeSubagents: params.includeSubagents,
				include: params.include,
				limit: params.limit,
			});
			if (res.matches.length === 0) {
				return { content: text(`在 ${res.scanned} 个对话中未找到「${params.query}」。`), details: res };
			}
			const lines = res.matches.map(
				(m) => `- [${m.projectName ?? "-"}] ${m.conversationId} #${m.stepIndex} ${m.kind} ${m.createdAt}（${m.title}）\n  ${m.snippet}`,
			);
			return {
				content: text(`在 ${res.scanned} 个对话中找到 ${res.matches.length}${res.truncated ? "+" : ""} 处：\n${lines.join("\n")}`),
				details: res,
			};
		}

		if (action === "get_step") {
			if (params.stepIndex === undefined) throw new Error("get_step 需要 stepIndex。");
			const { conversationId, step } = await getStep({ conversationId: params.conversationId, stepIndex: params.stepIndex });
			if (!step) throw new Error(`对话 ${conversationId} 中没有 #${params.stepIndex}。`);
			const body = renderStep(step, parseInclude(["tools", "thinking"]), params.maxChars ?? 20_000);
			return { content: text(`[${conversationId}]\n${body}`), details: { conversationId, step } };
		}

		const res = await readHistory({
			conversationId: params.conversationId,
			fromStep: params.fromStep,
			toStep: params.toStep,
			limit: params.limit,
			include: params.include,
		});
		if (res.steps.length === 0) {
			return { content: text(`对话 ${res.conversationId} 在该范围内没有可显示的内容。`), details: res };
		}
		const first = res.steps[0].stepIndex;
		const last = res.steps[res.steps.length - 1].stepIndex;
		const body = res.steps.map((s) => renderStep(s, include, params.maxChars ?? 1500)).join("\n\n");
		return {
			content: text(`[${res.conversationId}] #${first}–#${last}（共 ${res.totalSteps} 步，最后一步 #${res.lastStepIndex}）\n\n${body}`),
			details: { conversationId: res.conversationId, totalSteps: res.totalSteps, steps: res.steps },
		};
	},
});

// ---------------------------------------------------------------------------
// agy_artifacts
// ---------------------------------------------------------------------------

const agyArtifactsTool = defineTool({
	name: "agy_artifacts",
	label: "Antigravity Artifacts",
	description:
		"List or read files an Antigravity Desktop conversation produced in its working directory (reports, plans, scratch scripts, dumps, images). Read-only.",
	promptSnippet: "List or read files produced by an Antigravity Desktop conversation",
	promptGuidelines: ["Use agy_artifacts(action='list') to see a conversation's files, then action='read' with the relative path."],
	parameters: Type.Object({
		action: Type.Optional(Type.Union([Type.Literal("list"), Type.Literal("read")], { description: "list (default) | read" })),
		conversationId: Type.Optional(Type.String({ description: "Defaults to the most recently active conversation." })),
		path: Type.Optional(Type.String({ description: "read: path relative to the conversation directory (from list)." })),
		offset: Type.Optional(Type.Number({ description: "read: character offset. Default 0." })),
		maxChars: Type.Optional(Type.Number({ description: "read: max characters. Default 20000." })),
		limit: Type.Optional(Type.Number({ description: "list: max files. Default 100." })),
	}),
	async execute(_toolCallId, params) {
		if ((params.action ?? "list") === "list") {
			const res = await listArtifacts({ conversationId: params.conversationId, limit: params.limit });
			if (res.files.length === 0) return { content: text(`对话 ${res.conversationId} 没有产出文件。`), details: res };
			const lines = res.files.map((f) => `- ${f.relPath} | ${f.sizeBytes} B | ${f.modifiedAt}`);
			return {
				content: text(`[${res.conversationId}] ${res.files.length}${res.truncated ? "+" : ""} 个文件：\n${lines.join("\n")}`),
				details: res,
			};
		}

		if (!params.path?.trim()) throw new Error("read 需要 path（来自 list 的相对路径）。");
		const res = await readArtifact({
			conversationId: params.conversationId,
			relPath: params.path.trim(),
			offset: params.offset,
			maxChars: params.maxChars,
		});
		if (res.kind === "image") {
			return {
				content: [
					{ type: "text" as const, text: `[${res.conversationId}] ${res.relPath}` },
					{ type: "image" as const, data: res.data, mimeType: res.mimeType },
				],
				details: { conversationId: res.conversationId, relPath: res.relPath, mimeType: res.mimeType },
			};
		}
		if (res.kind === "binary") {
			return { content: text(`${res.relPath} 是二进制文件（${res.sizeBytes} B），无法以文本显示。`), details: res };
		}
		const end = res.offset + res.text.length;
		const more = end < res.totalChars ? `\n\n…（共 ${res.totalChars} 字，继续读请传 offset=${end}）` : "";
		return {
			content: text(`[${res.conversationId}] ${res.relPath}（${res.offset}–${end}/${res.totalChars}）\n\n${res.text}${more}`),
			details: { conversationId: res.conversationId, relPath: res.relPath, totalChars: res.totalChars },
		};
	},
});

export default function agyDesktopBridgeExtension(pi: ExtensionAPI): void {
	pi.registerTool(agyAgentTool);
	pi.registerTool(agyBridgeTool);
	pi.registerTool(agySessionsTool);
	pi.registerTool(agyHistoryTool);
	pi.registerTool(agyArtifactsTool);
}
