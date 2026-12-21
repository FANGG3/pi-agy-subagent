import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	CONVERSATION_RPC_METHODS,
	type DesktopSessionSummary,
	LANGUAGE_SERVER_RPC_METHODS,
	type PendingRequest,
	type RpcServiceKey,
	callRpc,
	cancelPendingRequest,
	callConversationRpc,
	callLanguageServerRpc,
	createDesktopConversation,
	createPendingRequest,
	discoverDesktopCredentials,
	getDesktopSession,
	getMostRecentDesktopSession,
	listDesktopSessions,
	listPendingRequests,
	listProjects,
	listRemoteControlLocations,
	readPendingRequest,
	resolveDesktopProject,
	sendUserMessage,
	updatePendingRequest,
} from "./desktop-bridge.ts";
import {
	getStep,
	listArtifacts,
	loadConversationSteps,
	parseInclude,
	pollConversationProgress,
	readArtifact,
	readHistory,
	renderStep,
	searchHistory,
	waitForConversationReply,
} from "./history.ts";

/** 单次工具输出总字数上限，避免撑爆 Pi 上下文 */
const MAX_OUTPUT_CHARS = 60_000;

function capOutput(t: string): string {
	if (t.length <= MAX_OUTPUT_CHARS) return t;
	return `${t.slice(0, MAX_OUTPUT_CHARS)}\n\n…（输出过长已截断，请缩小范围：减少 limit、指定 fromStep/toStep，或缩小 params）`;
}

function text(t: string) {
	return [{ type: "text" as const, text: capOutput(t) }];
}

function formatSession(s: DesktopSessionSummary): string {
	const tags = [
		`[${s.projectName ?? "-"}]`,
		s.remote ? "[remote]" : "",
		s.runStatus === "running" ? "[运行中]" : "",
		s.archived ? "[已归档]" : "",
		s.isSubagent ? `[子代理 ← ${s.parentConversationId?.slice(0, 8)}]` : "",
	]
		.filter(Boolean)
		.join(" ");
	return `${tags} ${s.conversationId} | ${s.title} | 最近活动 ${s.lastModifiedAt ?? "-"}`;
}

function formatRequest(r: PendingRequest): string {
	const what = (r.prompt ?? "").replace(/\s+/g, " ").slice(0, 80);
	return `[${r.status}${r.cancelled ? "/cancelled" : ""}] ${r.requestId} | ${r.kind} → ${r.conversationId.slice(0, 8)} | ${r.createdAt} | ${what}`;
}

const CONNECT_HINT =
	"Pi 会定位本机 Antigravity Desktop 的 language_server 进程（ps/lsof，不读 hub 文件），从其进程环境取 CSRF 令牌并直连；请先启动 Antigravity Desktop。";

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
		"Use agy_agent without conversationId to start a new Desktop conversation (it lands in the default project unless project is given); the reply includes its conversationId for follow-ups.",
		"Use agy_agent with conversationId to send a follow-up into any existing Desktop conversation; find IDs with agy_sessions or agy_history(action='search').",
		"For long tasks use wait=false and check later with agy_bridge(action='get_request').",
	],
	parameters: Type.Object({
		prompt: Type.String({ description: "Message to send." }),
		conversationId: Type.Optional(
			Type.String({ description: "Existing Desktop conversation to send to. Omit to start a new conversation." }),
		),
		project: Type.Optional(
			Type.String({ description: "New conversation only: Desktop project ID (or substring) to create the conversation in." }),
		),
		title: Type.Optional(Type.String({ description: "New conversation only: title. Defaults to '[Pi] <prompt>'." })),
		model: Type.Optional(
			Type.String({
				description:
					"New conversation only: model alias (flash_lite / flash / pro) or a model ID from agy_models(action='list').",
			}),
		),
		wait: Type.Optional(
			Type.Boolean({ description: "true (default) = wait for the reply; false = return a requestId immediately." }),
		),
		timeoutSeconds: Type.Optional(Type.Number({ description: "Max wait when wait=true (10-7200s). Default 600." })),
	}),
	async execute(_toolCallId, params, signal, onUpdate, ctx) {
		const prompt = params.prompt ?? "";
		if (!prompt.trim()) throw new Error("prompt 不能为空。");
		const targetId = params.conversationId?.trim();
		let conversationId: string;
		let baselineStep: number;
		let label: string;

		if (targetId) {
			const target = await getDesktopSession(targetId);
			if (!target) {
				throw new Error(`未找到桌面端对话 ${targetId}，请先用 agy_sessions(list) 或 agy_history(search) 确认 ID。`);
			}
			const resolvedTargetId = target.conversationId;
			const before = await loadConversationSteps(resolvedTargetId);
			baselineStep = before.length > 0 ? before[before.length - 1].stepIndex : -1;
			await sendUserMessage(resolvedTargetId, prompt);
			conversationId = resolvedTargetId;
			label = `→ [${target.projectName ?? "-"}] ${target.title}${target.remote ? " (remote)" : ""}`;
		} else {
			const proj = params.project ? await resolveDesktopProject({ project: params.project }) : undefined;
			if (params.project && !proj) {
				const available = await listProjects();
				throw new Error(
					`未找到桌面端项目「${params.project}」。可用项目：${available.length ? available.join(", ") : "（未能获取项目列表）"}`,
				);
			}
			const conv = await createDesktopConversation({
				projectId: proj?.projectId,
				title: params.title || `[Pi] ${prompt.replace(/\s+/g, " ").slice(0, 40)}`,
				model: params.model,
				tags: ["pi"],
				promptText: `[Pi] ${prompt}`,
			});
			conversationId = conv.id;
			baselineStep = -1;
			label = `新对话 @ ${proj?.projectName ?? "默认项目"}`;
		}

		if (params.wait === false) {
			const req = createPendingRequest({
				kind: targetId ? "send" : "new",
				conversationId,
				baselineStep,
				prompt,
				cwd: ctx.cwd,
			});
			return {
				content: text(
					`已通过 RPC 发送（${label}），conversationId=${conversationId}，requestId=${req.requestId}。\n稍后用 agy_bridge(action="get_request", requestId="${req.requestId}") 查结果。`,
				),
				details: req,
			};
		}

		const t0 = Date.now();
		const res = await waitForConversationReply({
			conversationId,
			baselineStep,
			timeoutSeconds: params.timeoutSeconds,
			signal,
			onProgress: (msg) => onUpdate?.({ content: [{ type: "text", text: msg }], details: { status: "running" } }),
		});
		const header = `[Antigravity Desktop] ${label} | conversationId=${res.conversationId} | ${((Date.now() - t0) / 1000).toFixed(1)}s`;
		return { content: text(`${header}\n\n${res.text}`), details: res };
	},
});

// ---------------------------------------------------------------------------
// agy_models
// ---------------------------------------------------------------------------

function fmtTokens(n: number): string {
	if (n >= 1_000_000) return `${Math.round(n / 100_000) / 10}M`;
	if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
	return String(n);
}

interface ModelInfo {
	displayName?: string;
	recommended?: boolean;
	supportsImages?: boolean;
	supportsThinking?: boolean;
	maxTokens?: number;
	maxOutputTokens?: number;
	thinkingLevel?: number;
	quotaInfo?: { remainingFraction?: number; resetTime?: string };
}

const agyModelsTool = defineTool({
	name: "agy_models",
	label: "Antigravity Models",
	description:
		"Inspect Antigravity Desktop model catalog, quota buckets and account plan status over RPC. Use it to pick a valid model/tier for agy_agent(model=...).",
	promptSnippet: "List Antigravity Desktop models, quota buckets, or account plan status",
	promptGuidelines: [
		"Use agy_models(action='list') before setting agy_agent(model=...) — aliases are flash_lite / flash / pro, or pass any model ID shown here.",
		"Use agy_models(action='quota') to check remaining 5h/weekly limits before launching long Desktop tasks.",
	],
	parameters: Type.Object({
		action: Type.Optional(
			Type.Union([Type.Literal("list"), Type.Literal("quota"), Type.Literal("user")], {
				description: "list (default) | quota | user",
			}),
		),
		filter: Type.Optional(Type.String({ description: "list: case-insensitive substring filter on model id or display name." })),
		limit: Type.Optional(Type.Number({ description: "list: max models to show. Default 40." })),
	}),
	async execute(_toolCallId, params) {
		const action = params.action ?? "list";

		if (action === "quota") {
			const res = await callLanguageServerRpc<{
				response?: {
					groups?: Array<{
						displayName?: string;
						description?: string;
						buckets?: Array<{
							displayName?: string;
							window?: string;
							remainingFraction?: number;
							resetTime?: string;
							description?: string;
						}>;
					}>;
				};
			}>("RetrieveUserQuotaSummary", {});
			const groups = res.response?.groups ?? [];
			const lines: string[] = [];
			for (const g of groups) {
				lines.push(`[${g.displayName ?? "-"}]${g.description ? ` ${g.description}` : ""}`);
				for (const b of g.buckets ?? []) {
					const pct =
						typeof b.remainingFraction === "number" ? `${Math.round(b.remainingFraction * 100)}%` : "-";
					lines.push(
						`  - ${b.displayName ?? b.window ?? "limit"}: ${pct}${b.resetTime ? ` | reset ${b.resetTime}` : ""}${b.description ? ` | ${b.description}` : ""}`,
					);
				}
			}
			return { content: text(lines.length ? lines.join("\n") : "没有配额信息。"), details: res };
		}

		if (action === "user") {
			const res = await callLanguageServerRpc<{ userStatus?: Record<string, unknown> }>("GetUserStatus", {});
			const u = res.userStatus ?? {};
			const tier = (u.userTier as { id?: string; name?: string; description?: string } | undefined) ?? {};
			const planStatus = (u.planStatus as { planInfo?: Record<string, unknown>; availablePromptCredits?: number; availableFlowCredits?: number } | undefined) ?? {};
			const plan = planStatus.planInfo ?? {};
			const planName = tier.name ?? (plan.planName as string | undefined) ?? (plan.teamsTier as string | undefined) ?? "-";
			const lines = [
				`name: ${typeof u.name === "string" ? u.name : "-"}`,
				`email: ${typeof u.email === "string" ? u.email : "-"}`,
				`plan: ${planName}${tier.id ? ` (${tier.id})` : ""}`,
			];
			if (tier.description && tier.description !== planName) lines.push(`tier: ${tier.description}`);
			if (planStatus.availablePromptCredits !== undefined || plan.monthlyPromptCredits !== undefined) {
				lines.push(
					`credits: prompt ${planStatus.availablePromptCredits ?? "-"}/${plan.monthlyPromptCredits ?? "-"} · flow ${planStatus.availableFlowCredits ?? "-"}/${plan.monthlyFlowCredits ?? "-"}`,
				);
			}
			return { content: text(lines.join("\n")), details: res };
		}

		const res = await callLanguageServerRpc<{ response?: { models?: Record<string, ModelInfo> } }>(
			"GetAvailableModels",
			{},
		);
		const models = Object.entries(res.response?.models ?? {});
		const filter = params.filter?.trim().toLowerCase();
		const filtered = models.filter(
			([id, m]) =>
				!filter || id.toLowerCase().includes(filter) || (m.displayName ?? "").toLowerCase().includes(filter),
		);
		filtered.sort(
			(a, b) =>
				Number(Boolean(b[1].recommended)) - Number(Boolean(a[1].recommended)) || a[0].localeCompare(b[0]),
		);
		const limit = Math.max(1, Math.min(params.limit ?? 40, 200));
		const lines = filtered.slice(0, limit).map(([id, m]) => {
			const tags = [
				m.recommended ? "recommended" : "",
				m.supportsThinking ? "thinking" : "",
				m.supportsImages ? "images" : "",
				typeof m.maxTokens === "number" ? `ctx ${fmtTokens(m.maxTokens)}` : "",
				typeof m.maxOutputTokens === "number" ? `out ${fmtTokens(m.maxOutputTokens)}` : "",
				typeof m.thinkingLevel === "number" ? `thinkingLevel ${m.thinkingLevel}` : "",
				typeof m.quotaInfo?.remainingFraction === "number"
					? `remaining ${Math.round(m.quotaInfo.remainingFraction * 100)}%`
					: "",
			]
				.filter(Boolean)
				.join(" · ");
			return `- ${id} | ${m.displayName ?? ""}${tags ? ` | ${tags}` : ""}`;
		});
		const head = `可用模型 ${filtered.length}${filtered.length > limit ? `（显示前 ${limit}）` : ""}；agy_agent(model=...) 可传别名 flash_lite/flash/pro 或上面的 id：`;
		return {
			content: text([head, ...lines].join("\n")),
			details: { total: models.length, models: filtered.slice(0, limit).map(([id, m]) => ({ id, ...m })) },
		};
	},
});

// ---------------------------------------------------------------------------
// agy_rpc
// ---------------------------------------------------------------------------

const agyRpcTool = defineTool({
	name: "agy_rpc",
	label: "Antigravity RPC",
	description:
		"Call any Antigravity Desktop RPC method directly (services: conversation = product.v1.ConversationService, language_server = exa.language_server_pb.LanguageServerService). Also lists the known LanguageServerService method catalog when action='list'.",
	promptSnippet: "Call any Antigravity Desktop RPC method directly, or list known methods",
	promptGuidelines: [
		"Use agy_rpc(action='list') or agy_rpc(action='list', filter='Quota') to discover available method names.",
		"Use agy_rpc(service='conversation', method='ListConversations', params='{\"pageSize\":20}') for raw ConversationService calls.",
		"Use agy_rpc(service='language_server', method='GetAvailableModels') / 'RetrieveUserQuotaSummary' / 'GetAllSkills' / 'GetMcpServerStates' / 'GetUserStatus' / 'ListProjects' / 'GetSidecars' / 'GetDebugDiagnostics' etc. for internal LanguageServerService calls.",
	],
	parameters: Type.Object({
		action: Type.Optional(
			Type.Union([Type.Literal("call"), Type.Literal("list")], {
				description: "call (default) | list known LanguageServerService methods.",
			}),
		),
		service: Type.Optional(
			Type.Union([Type.Literal("conversation"), Type.Literal("language_server")], {
				description: "conversation (default) = product.v1.ConversationService | language_server = exa.language_server_pb.LanguageServerService.",
			}),
		),
		method: Type.Optional(
			Type.String({
				description:
					"call: RPC method name (any valid identifier; unknown/unimplemented methods return Desktop's own 404/501).",
			}),
		),
		params: Type.Optional(Type.String({ description: "call: JSON object string passed as the request body. Default {}." })),
		filter: Type.Optional(Type.String({ description: "list: case-insensitive substring filter on method names." })),
	}),
	async execute(_toolCallId, params) {
		if ((params.action ?? "call") === "list") {
			const filter = params.filter?.trim().toLowerCase() ?? "";
			const lsMethods = filter
				? LANGUAGE_SERVER_RPC_METHODS.filter((m) => m.toLowerCase().includes(filter))
				: [...LANGUAGE_SERVER_RPC_METHODS];
			const lines = [
				`conversation (${CONVERSATION_RPC_METHODS.length}): ${CONVERSATION_RPC_METHODS.join(", ")}`,
				`language_server (${lsMethods.length}/${LANGUAGE_SERVER_RPC_METHODS.length}${filter ? `, filter="${filter}"` : ""}):`,
				lsMethods.join(", "),
			];
			return {
				content: text(lines.join("\n")),
				details: { conversationMethods: CONVERSATION_RPC_METHODS, languageServerMethods: lsMethods },
			};
		}
		const service = (params.service ?? "conversation") as RpcServiceKey;
		const method = params.method?.trim();
		if (!method) throw new Error("call 需要 method（用 agy_rpc(action='list') 查看已知方法）。");
		let body: Record<string, unknown> = {};
		const raw = params.params?.trim();
		if (raw) {
			try {
				const parsed = JSON.parse(raw) as unknown;
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("必须是 JSON 对象");
				body = parsed as Record<string, unknown>;
			} catch (err) {
				throw new Error(`params 不是合法的 JSON 对象：${err instanceof Error ? err.message : String(err)}`);
			}
		}
		const result = await callRpc<Record<string, unknown>>(service, method, body);
		return {
			content: text(`${service}/${method} →\n${JSON.stringify(result, null, 2)}`),
			details: { service, method, result },
		};
	},
});

// ---------------------------------------------------------------------------
// agy_bridge
// ---------------------------------------------------------------------------

const agyBridgeTool = defineTool({
	name: "agy_bridge",
	label: "Antigravity Bridge",
	description:
		"Direct connection status to Antigravity Desktop (discovered from the running language_server process — no credential files read) and remote control hosts, plus async request management.",
	promptSnippet: "Check the Antigravity Desktop connection or manage async requests",
	promptGuidelines: [
		"Use agy_bridge(action='get_request', requestId=...) to fetch the result of an agy_agent call made with wait=false.",
		"Use agy_rpc for raw RPC calls; use agy_bridge only for connection status and async request tracking.",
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
				const r = await cancelPendingRequest(id);
				return { content: text(`${r.note}${r.request ? `\n${formatRequest(r.request)}` : ""}`), details: r };
			}
			const r = readPendingRequest(id);
			if (!r) throw new Error(`请求 ${id} 不存在（可能已被清空）。`);
			if (r.status === "dispatched") {
				try {
					const p = await pollConversationProgress(r.conversationId, r.baselineStep);
					if (p.reply && !p.running) {
						const updated = updatePendingRequest(id, {
							status: "done",
							response: p.reply.text,
							completedAt: new Date().toISOString(),
						});
						return {
							content: text(`${formatRequest(updated ?? r)}\n\n${p.reply.text}`),
							details: updated ?? r,
						};
					}
					const statusText = p.running ? "执行中" : "等待开始";
					const progress =
						`${statusText}：已 ${p.progress.steps} 步${p.progress.lastTool ? `，最近工具 ${p.progress.lastTool}` : ""}` +
						(p.progress.latestText ? `\n${p.progress.latestText.slice(-600)}` : "");
					return {
						content: text(`${formatRequest(r)}\n${progress}\n\n尚未完成，稍后再查。`),
						details: { request: r, progress: p },
					};
				} catch (err) {
					return {
						content: text(`${formatRequest(r)}\n查询进度失败：${err instanceof Error ? err.message : String(err)}`),
						details: r,
					};
				}
			}
			const body =
				r.status === "done"
					? `\n\n${r.response ?? ""}`
					: r.status === "error" || r.status === "cancelled"
						? `\n\n${r.error ?? (r.cancelled ? "已取消" : "未知错误")}`
						: "";
			return { content: text(`${formatRequest(r)}${body}`), details: r };
		}

		if (action === "list_requests") {
			const list = listPendingRequests(params.limit ?? 10);
			return {
				content: text(list.length ? list.map(formatRequest).join("\n") : "暂无请求。"),
				details: { requests: list },
			};
		}

		const creds = await discoverDesktopCredentials();
		let connected = false;
		let connectError: string | undefined;
		try {
			await callConversationRpc("ListConversations", { pageSize: 1 });
			connected = true;
		} catch (err) {
			connectError = err instanceof Error ? err.message : String(err);
		}
		const remoteHosts = await listRemoteControlLocations();
		const recent = listPendingRequests(5);
		const lines = [
			`Desktop 连接：${connected ? "已连接" : `未连接 — ${connectError}`}`,
			`凭据来源：${creds ? `${creds.address}（${creds.source}）` : "未发现（Desktop 未启动？）"}`,
			`远程控制主机：${
				remoteHosts.length
					? remoteHosts
							.map((h) => `${h.instanceId}${h.displayName ? `（${h.displayName}）` : ""}${h.status ? ` [${h.status}]` : ""}`)
							.join("; ")
					: "无"
			}`,
			connected ? "" : CONNECT_HINT,
			`最近请求：${recent.length ? `\n${recent.map(formatRequest).join("\n")}` : "无"}`,
		].filter(Boolean);
		return {
			content: text(lines.join("\n")),
			details: { connected, address: creds?.address, source: creds?.source, connectError, remoteHosts, recent },
		};
	},
});

// ---------------------------------------------------------------------------
// agy_sessions
// ---------------------------------------------------------------------------

const MANAGE_ACTIONS = [
	"rename",
	"archive",
	"unarchive",
	"pin",
	"unpin",
	"star",
	"unstar",
	"stop",
	"fork",
	"revert",
	"delete",
] as const;

const agySessionsTool = defineTool({
	name: "agy_sessions",
	label: "Antigravity Sessions",
	description:
		"List and inspect Antigravity Desktop conversations (project, title, running/archived state, subagents), and control them via RPC: rename, archive/unarchive, pin/unpin, star/unstar, stop (cancel running turn), fork, revert (rewind to a step), delete.",
	promptSnippet: "List, inspect, control or manage Antigravity Desktop conversations",
	promptGuidelines: [
		"Use agy_sessions(action='list') to find conversation IDs; filter with project or query.",
		"Use agy_sessions(action='info', conversationId=...) for subagents, files and the last exchange.",
		"Use agy_sessions(action='stop', conversationId=...) to cancel a running Desktop turn; 'delete' is permanent.",
	],
	parameters: Type.Object({
		action: Type.Optional(
			Type.Union(
				[Type.Literal("list"), Type.Literal("info"), ...MANAGE_ACTIONS.map((a) => Type.Literal(a))],
				{ description: `list (default) | info | ${MANAGE_ACTIONS.join(" | ")}` },
			),
		),
		conversationId: Type.Optional(
			Type.String({ description: "Target conversation (info defaults to the most recently active one; required for manage actions)." }),
		),
		title: Type.Optional(Type.String({ description: "New title for rename." })),
		stepIndex: Type.Optional(
			Type.Number({ description: "fork: forkStepIndex (assistant step); revert: target step index to keep up to." }),
		),
		prompt: Type.Optional(Type.String({ description: "fork: optional message to send in the forked conversation." })),
		project: Type.Optional(Type.String({ description: "list filter: project name / ID / workspace substring." })),
		query: Type.Optional(Type.String({ description: "list filter: title substring or ID prefix." })),
		includeSubagents: Type.Optional(Type.Boolean({ description: "list: include subagent conversations." })),
		includeArchived: Type.Optional(Type.Boolean({ description: "list: include archived conversations." })),
		limit: Type.Optional(Type.Number({ description: "list: max conversations. Default 30." })),
	}),
	async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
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
			const resolvedId = s.conversationId;
			const children = await listDesktopSessions({
				parentConversationId: resolvedId,
				limit: 100,
				includeArchived: true,
				includeSubagents: true,
			});
			const files = s.remote ? undefined : await listArtifacts({ conversationId: resolvedId, limit: 500 }).catch(() => undefined);
			const tail = await readHistory({ conversationId: resolvedId, limit: 2 }).catch(() => undefined);
			const lines = [
				formatSession(s),
				`工作区：${s.workspacePath ?? "-"}`,
				`会话状态：runState=${s.runState ?? "-"}${s.parentConversationId ? ` | parent=${s.parentConversationId}` : ""}`,
				`trajectory 步数：${tail?.totalSteps ?? "-"}（最后一步 #${tail?.lastStepIndex ?? "-"}）`,
				`子代理：${children.length}${children.length ? `\n${children.map((c) => `  - ${c.conversationId} | ${c.runStatus} | ${c.title}`).join("\n")}` : ""}`,
				`产出文件：${files ? `${files.files.length}${files.truncated ? "+" : ""} 个（用 agy_artifacts 查看）` : "-"}`,
			];
			if (tail?.steps.length) lines.push("", "最近对话：", ...tail.steps.map((st) => renderStep(st, new Set(), 800)));
			return { content: text(lines.join("\n")), details: { session: s, children, files: files?.files } };
		}

		// 控制类操作：直接走对应 RPC
		const id = params.conversationId?.trim();
		if (!id) throw new Error(`${action} 需要 conversationId。`);

		if (action === "stop") {
			const res = await callLanguageServerRpc<{ stoppedConversationIds?: string[] }>("ForceStopCascadeTree", {
				conversationId: id,
			});
			const stopped = res.stoppedConversationIds ?? [];
			return {
				content: text(`已请求停止：${id}${stopped.length ? `\n停止的会话：${stopped.join(", ")}` : ""}`),
				details: res,
			};
		}

		if (action === "fork") {
			const body: Record<string, unknown> = { sourceCascadeId: id };
			if (params.stepIndex !== undefined) body.forkStepIndex = params.stepIndex;
			if (params.prompt?.trim()) body.items = [{ text: params.prompt }];
			const res = await callLanguageServerRpc<{ newConversationId?: string }>("ForkConversation", body);
			return {
				content: text(`fork 完成：${id} → ${res.newConversationId ?? "-"}`),
				details: { sourceConversationId: id, ...res },
			};
		}

		if (action === "revert") {
			if (params.stepIndex === undefined) throw new Error("revert 需要 stepIndex。");
			const res = await callLanguageServerRpc("RevertToCascadeStep", { cascadeId: id, stepIndex: params.stepIndex });
			return {
				content: text(`已回退 ${id} 到 step #${params.stepIndex}（之后的步骤已丢弃）。`),
				details: res,
			};
		}

		if (action === "delete") {
			await callConversationRpc("DeleteConversation", { conversationId: id });
			return {
				content: text(`已永久删除会话：${id}`),
				details: { conversationId: id, deleted: true },
			};
		}

		// 元数据操作：RPC UpdateConversation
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
		const res = await callRpc<Record<string, unknown>>("conversation", "UpdateConversation", {
			conversationId: id,
			annotations,
		});
		return {
			content: text(`${action} 完成：${id}\n${JSON.stringify(res.annotations ?? res, null, 2)}`),
			details: res,
		};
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
		"Query Antigravity Desktop conversation history through RPC (read-only): read a range or the latest turns, keyword/regex search across conversations, or fetch one step in full.",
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
				(m) =>
					`- [${m.projectName ?? "-"}] ${m.conversationId} #${m.stepIndex} ${m.kind} ${m.createdAt}（${m.title}）\n  ${m.snippet}`,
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
		"List or read files an Antigravity Desktop conversation produced in its working directory (reports, plans, scratch scripts, dumps, images) via RPC ReadDir/ReadFile. Read-only.",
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
			const lines = res.files.map(
				(f) => `- ${f.relPath}${f.sizeBytes !== undefined ? ` | ${f.sizeBytes} B` : ""}${f.modifiedAt ? ` | ${f.modifiedAt}` : ""}`,
			);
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
			return {
				content: text(`${res.relPath} 是二进制文件（${res.sizeBytes} B），无法以文本显示。`),
				details: res,
			};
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
	pi.registerTool(agyModelsTool);
	pi.registerTool(agyRpcTool);
	pi.registerTool(agyBridgeTool);
	pi.registerTool(agySessionsTool);
	pi.registerTool(agyHistoryTool);
	pi.registerTool(agyArtifactsTool);
}
