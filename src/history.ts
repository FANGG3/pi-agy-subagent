/**
 * 会话历史、搜索与产出文件：全部通过 Desktop RPC 实现。
 * - 历史步骤：LanguageServerService/GetCascadeTrajectorySteps
 * - 跨会话搜索：LanguageServerService/SearchConversations（regex / 指定会话时回退到逐步过滤）
 * - 产出文件：LanguageServerService/ReadDir + ReadFile
 */
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	type BridgeDirsConfig,
	type DesktopSessionSummary,
	DesktopRpcError,
	callLanguageServerRpc,
	getConversation,
	getDesktopBrainDir,
	getDesktopSession,
	getMostRecentDesktopSession,
	listDesktopSessions,
	resolveRemoteQualifiedId,
} from "./desktop-bridge.ts";

/** 可选附加内容；默认只看用户消息和助手文字回复 */
export type IncludeKind = "tools" | "thinking" | "system" | "checkpoints" | "errors";

export type StepKind = "user" | "assistant" | "tool" | "system" | "checkpoint" | "error";

export interface HistoryStep {
	stepIndex: number;
	kind: StepKind;
	createdAt: string;
	text: string;
	thinking?: string;
	toolCalls?: Array<{ name: string; args: string }>;
	model?: string;
	exitCode?: number;
	status?: string;
}

export interface SearchMatch {
	conversationId: string;
	title: string;
	projectName?: string;
	stepIndex: number;
	kind: StepKind;
	createdAt: string;
	snippet: string;
}

export interface ConversationReply {
	stepIndex: number;
	text: string;
}

export interface ConversationProgress {
	conversationId: string;
	runState: string;
	running: boolean;
	reply?: ConversationReply;
	progress: { latestText?: string; lastTool?: string; steps: number };
	totalSteps: number;
	lastStepIndex: number;
}

// ---------------------------------------------------------------------------
// RPC 原始步骤 → HistoryStep
// ---------------------------------------------------------------------------

interface RawStep {
	type?: string;
	status?: string;
	metadata?: {
		createdAt?: string;
		source?: string;
		generatorModel?: string;
		modelUsage?: { model?: string };
		sourceTrajectoryStepInfo?: { stepIndex?: number; cascadeId?: string };
	};
	userInput?: { items?: Array<{ text?: string }>; userResponse?: string };
	plannerResponse?: {
		response?: string;
		modifiedResponse?: string;
		thinking?: string;
		toolCalls?: Array<{ name?: string; argumentsJson?: string }>;
	};
	systemMessage?: { message?: string };
	runCommand?: { commandLine?: string; combinedOutput?: { full?: string }; exitCode?: number };
	viewFile?: { content?: string; absolutePathUri?: string };
	[k: string]: unknown;
}

function rawStepIndex(raw: RawStep, fallbackIdx: number): number {
	const idx = raw.metadata?.sourceTrajectoryStepInfo?.stepIndex;
	return typeof idx === "number" && Number.isFinite(idx) ? idx : fallbackIdx;
}

function stepPayloadText(raw: RawStep): string {
	const skip = new Set(["type", "status", "metadata"]);
	const payload: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(raw)) {
		if (!skip.has(k) && v !== undefined) payload[k] = v;
	}
	try {
		return JSON.stringify(payload).slice(0, 4000);
	} catch {
		return "";
	}
}

function normalizeRawStep(raw: RawStep, fallbackIdx: number): HistoryStep {
	const stepIndex = rawStepIndex(raw, fallbackIdx);
	const createdAt = raw.metadata?.createdAt ?? "";
	const model = raw.metadata?.modelUsage?.model ?? raw.metadata?.generatorModel;
	const type = raw.type ?? "";

	if (type === "CORTEX_STEP_TYPE_USER_INPUT") {
		const items = (raw.userInput?.items ?? []).map((i) => i.text?.trim() ?? "").filter(Boolean);
		const text = items.join("\n\n") || raw.userInput?.userResponse?.trim() || "";
		return { stepIndex, kind: "user", createdAt, text, status: raw.status };
	}
	if (type === "CORTEX_STEP_TYPE_PLANNER_RESPONSE") {
		const p = raw.plannerResponse ?? {};
		const text = (p.modifiedResponse ?? p.response ?? "").trim();
		const thinking = p.thinking?.trim() || undefined;
		const toolCalls = (p.toolCalls ?? [])
			.filter((c) => c && c.name)
			.map((c) => ({
				name: c.name ?? "?",
				args: typeof c.argumentsJson === "string" ? c.argumentsJson : JSON.stringify(c.argumentsJson ?? {}),
			}));
		return {
			stepIndex,
			kind: "assistant",
			createdAt,
			text,
			thinking,
			toolCalls: toolCalls.length ? toolCalls : undefined,
			model,
			status: raw.status,
		};
	}
	if (type === "CORTEX_STEP_TYPE_SYSTEM_MESSAGE") {
		return { stepIndex, kind: "system", createdAt, text: (raw.systemMessage?.message ?? "").trim(), status: raw.status };
	}
	if (type.includes("CHECKPOINT") || type.includes("SUMMARY")) {
		return { stepIndex, kind: "checkpoint", createdAt, text: stepPayloadText(raw), status: raw.status };
	}
	if (type.includes("ERROR")) {
		const errText =
			(raw as { errorMessage?: { message?: string } }).errorMessage?.message ?? stepPayloadText(raw);
		return { stepIndex, kind: "error", createdAt, text: errText.trim(), status: raw.status };
	}
	if (type === "CORTEX_STEP_TYPE_RUN_COMMAND") {
		const rc = raw.runCommand ?? {};
		const text = `${rc.commandLine ?? ""}\n${rc.combinedOutput?.full ?? ""}`.trim();
		return { stepIndex, kind: "tool", createdAt, text, exitCode: rc.exitCode, status: raw.status };
	}
	if (type === "CORTEX_STEP_TYPE_VIEW_FILE") {
		return {
			stepIndex,
			kind: "tool",
			createdAt,
			text: (raw.viewFile?.content ?? raw.viewFile?.absolutePathUri ?? "").trim(),
			status: raw.status,
		};
	}
	const isModel = raw.metadata?.source === "CORTEX_STEP_SOURCE_MODEL";
	return { stepIndex, kind: isModel ? "tool" : "system", createdAt, text: stepPayloadText(raw), status: raw.status };
}

/** 从 RPC 读取一个会话的全部步骤（去重、按 stepIndex 排序） */
export async function loadConversationSteps(
	conversationId: string,
	options?: { dirs?: Partial<BridgeDirsConfig> },
): Promise<HistoryStep[]> {
	const res = await callLanguageServerRpc<{ steps?: RawStep[] }>(
		"GetCascadeTrajectorySteps",
		{ cascadeId: conversationId },
		{ dirs: options?.dirs },
	);
	const raw = res.steps ?? [];
	const byIndex = new Map<number, HistoryStep>();
	raw.forEach((step, i) => {
		const normalized = normalizeRawStep(step, i);
		byIndex.set(normalized.stepIndex, normalized);
	});
	return [...byIndex.values()].sort((a, b) => a.stepIndex - b.stepIndex);
}

// ---------------------------------------------------------------------------
// 可见性与渲染
// ---------------------------------------------------------------------------

function isVisible(step: HistoryStep, include: Set<IncludeKind>): boolean {
	switch (step.kind) {
		case "user":
			return step.text.length > 0;
		case "assistant":
			return (
				step.text.length > 0 ||
				(include.has("tools") && Boolean(step.toolCalls?.length)) ||
				(include.has("thinking") && Boolean(step.thinking))
			);
		case "tool":
			return include.has("tools");
		case "system":
			return include.has("system");
		case "checkpoint":
			return include.has("checkpoints");
		case "error":
			return include.has("errors");
	}
}

function truncate(s: string, max: number): string {
	if (s.length <= max) return s;
	return `${s.slice(0, max)}…（还有 ${s.length - max} 字，可用 get_step 查看全文）`;
}

function searchableText(step: HistoryStep, include: Set<IncludeKind>): string {
	const parts = [step.text];
	if (include.has("thinking") && step.thinking) parts.push(step.thinking);
	if (include.has("tools") && step.toolCalls) {
		for (const c of step.toolCalls) parts.push(`${c.name} ${c.args}`);
	}
	return parts.join("\n");
}

export function renderStep(step: HistoryStep, include: Set<IncludeKind>, maxChars: number): string {
	const meta = [
		`#${step.stepIndex}`,
		step.kind,
		step.model ? `(${step.model})` : "",
		step.createdAt,
		step.exitCode !== undefined ? `exit=${step.exitCode}` : "",
	]
		.filter(Boolean)
		.join(" ");
	const body: string[] = [];
	if (step.text) body.push(truncate(step.text, maxChars));
	if (include.has("thinking") && step.thinking) {
		body.push(`[thinking] ${truncate(step.thinking, Math.min(maxChars, 800))}`);
	}
	if (include.has("tools") && step.toolCalls) {
		for (const c of step.toolCalls) body.push(`→ ${c.name}(${truncate(c.args, 300)})`);
	}
	return `### ${meta}\n${body.join("\n")}`;
}

export function parseInclude(include?: readonly string[]): Set<IncludeKind> {
	const valid: IncludeKind[] = ["tools", "thinking", "system", "checkpoints", "errors"];
	return new Set((include ?? []).filter((k): k is IncludeKind => valid.includes(k as IncludeKind)));
}

// ---------------------------------------------------------------------------
// 查询 API
// ---------------------------------------------------------------------------

export async function resolveConversation(
	conversationId?: string,
	options?: { dirs?: Partial<BridgeDirsConfig> },
): Promise<string> {
	const id = conversationId?.trim();
	if (!id) {
		const recent = await getMostRecentDesktopSession(options);
		if (!recent) throw new Error("没有找到桌面端会话，请显式传入 conversationId。");
		return recent.conversationId;
	}
	if (id.startsWith("rc~")) return id;
	// 本地存在则直接用；本地找不到时才尝试 Remote Control 会话（补 rc~<instanceId>~ 前缀）
	try {
		await callLanguageServerRpc("GetConversationMetadata", { conversationId: id }, { dirs: options?.dirs, timeoutMs: 8000 });
		return id;
	} catch (err) {
		const notFound =
			(err instanceof DesktopRpcError && err.status === 404) ||
			(err instanceof Error && /not_found|not found/i.test(err.message));
		if (notFound) {
			const qualified = await resolveRemoteQualifiedId(id, { dirs: options?.dirs });
			if (qualified) return qualified;
		}
		return id;
	}
}

/**
 * 读取一段历史：
 * - 给 fromStep/toStep：返回该区间内的可见步骤（最多 limit 条，从 fromStep 往后）
 * - 只给 limit：返回最近 limit 条可见步骤
 */
export async function readHistory(options: {
	conversationId?: string;
	fromStep?: number;
	toStep?: number;
	limit?: number;
	include?: readonly string[];
	dirs?: Partial<BridgeDirsConfig>;
}): Promise<{ conversationId: string; totalSteps: number; lastStepIndex: number; steps: HistoryStep[] }> {
	const conversationId = await resolveConversation(options.conversationId, options);
	const include = parseInclude(options.include);
	const all = await loadConversationSteps(conversationId, options);
	const limit = Math.max(1, Math.min(options.limit ?? 20, 200));
	const hasRange = options.fromStep !== undefined || options.toStep !== undefined;
	const from = options.fromStep ?? Number.NEGATIVE_INFINITY;
	const to = options.toStep ?? Number.POSITIVE_INFINITY;

	const visible = all.filter((s) => s.stepIndex >= from && s.stepIndex <= to && isVisible(s, include));
	const steps = hasRange && options.fromStep !== undefined ? visible.slice(0, limit) : visible.slice(-limit);
	return {
		conversationId,
		totalSteps: all.length,
		lastStepIndex: all.length > 0 ? all[all.length - 1].stepIndex : -1,
		steps,
	};
}

export async function getStep(options: {
	conversationId?: string;
	stepIndex: number;
	dirs?: Partial<BridgeDirsConfig>;
}): Promise<{ conversationId: string; step?: HistoryStep }> {
	const conversationId = await resolveConversation(options.conversationId, options);
	const steps = await loadConversationSteps(conversationId, options);
	const step = steps.find((s) => s.stepIndex === options.stepIndex);
	return { conversationId, step };
}

function buildSnippet(text: string, index: number, matchLen: number): string {
	const start = Math.max(0, index - 160);
	const end = Math.min(text.length, index + matchLen + 160);
	return `${start > 0 ? "…" : ""}${text.slice(start, end).replace(/\s+/g, " ")}${end < text.length ? "…" : ""}`;
}

/** 跨会话搜索：优先用 Desktop 的 SearchConversations RPC；regex / 指定会话时逐会话读步骤过滤 */
export async function searchHistory(options: {
	query: string;
	regex?: boolean;
	conversationId?: string;
	project?: string;
	includeSubagents?: boolean;
	include?: readonly string[];
	limit?: number;
	dirs?: Partial<BridgeDirsConfig>;
}): Promise<{ scanned: number; matches: SearchMatch[]; truncated: boolean }> {
	const query = options.query?.trim();
	if (!query) throw new Error("search 需要提供 query。");
	const include = parseInclude(options.include);
	const limit = Math.max(1, Math.min(options.limit ?? 20, 100));

	// 需要本地过滤的场景：正则表达式 / 指定了单个会话
	if (options.regex || options.conversationId?.trim()) {
		let pattern: RegExp;
		try {
			pattern = options.regex
				? new RegExp(query, "i")
				: new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
		} catch (err) {
			throw new Error(`正则无效：${err instanceof Error ? err.message : String(err)}`);
		}
		const sessions: DesktopSessionSummary[] = [];
		const targetId = options.conversationId?.trim();
		if (targetId) {
			const found = await getDesktopSession(targetId, { dirs: options.dirs });
			sessions.push(
				found ?? {
					conversationId: targetId,
					title: "",
					runStatus: "unknown",
					isSubagent: false,
					archived: false,
					tags: [],
					lastModifiedMs: 0,
				},
			);
		} else {
			sessions.push(
				...(await listDesktopSessions({
					limit: 200,
					includeSubagents: options.includeSubagents,
					project: options.project,
					dirs: options.dirs,
				})),
			);
		}
		const matches: SearchMatch[] = [];
		let scanned = 0;
		for (const s of sessions) {
			let steps: HistoryStep[];
			try {
				steps = await loadConversationSteps(s.conversationId, options);
			} catch {
				continue;
			}
			if (steps.length === 0) continue;
			scanned++;
			for (const step of steps) {
				if (!isVisible(step, include)) continue;
				const text = searchableText(step, include);
				const m = pattern.exec(text);
				if (!m) continue;
				matches.push({
					conversationId: s.conversationId,
					title: s.title,
					projectName: s.projectName,
					stepIndex: step.stepIndex,
					kind: step.kind,
					createdAt: step.createdAt,
					snippet: buildSnippet(text, m.index, m[0].length),
				});
			}
		}
		matches.sort((a, b) => Date.parse(b.createdAt || "0") - Date.parse(a.createdAt || "0"));
		return { scanned, matches: matches.slice(0, limit), truncated: matches.length > limit };
	}

	// 服务端搜索 RPC
	const sessions = await listDesktopSessions({ limit: 200, includeSubagents: true, includeArchived: true, dirs: options.dirs });
	const sessionMap = new Map(sessions.map((s) => [s.conversationId, s]));
	const res = await callLanguageServerRpc<{
		results?: Array<{
			cascadeId?: string;
			title?: string;
			snippet?: string;
			lastModifiedTime?: string;
			matchedStepIndex?: number;
		}>;
	}>("SearchConversations", { query, limit: 100 }, { dirs: options.dirs });

	const project = options.project?.trim().toLowerCase();
	const stepCache = new Map<string, HistoryStep[]>();
	const matches: SearchMatch[] = [];
	for (const r of res.results ?? []) {
		const id = r.cascadeId;
		if (!id) continue;
		const session = sessionMap.get(id);
		if (session?.isSubagent && !options.includeSubagents) continue;
		if (session?.archived) continue;
		if (
			project &&
			!(session?.projectName ?? "").toLowerCase().includes(project) &&
			!(session?.projectId ?? "").toLowerCase().includes(project)
		) {
			continue;
		}
		let steps = stepCache.get(id);
		if (!steps) {
			try {
				steps = await loadConversationSteps(id, options);
			} catch {
				steps = [];
			}
			stepCache.set(id, steps);
		}
		const matchedIdx = typeof r.matchedStepIndex === "number" ? r.matchedStepIndex : undefined;
		let step = matchedIdx !== undefined ? steps.find((s) => s.stepIndex === matchedIdx) : undefined;
		if (step && !isVisible(step, include)) continue;
		if (!step) {
			const q = query.toLowerCase();
			step = steps.find((s) => isVisible(s, include) && searchableText(s, include).toLowerCase().includes(q));
		}
		const trimmedSnippet = (r.snippet ?? "").trim();
		if (!step && !trimmedSnippet) continue;
		matches.push({
			conversationId: id,
			title: r.title || session?.title || "",
			projectName: session?.projectName,
			stepIndex: step?.stepIndex ?? matchedIdx ?? -1,
			kind: step?.kind ?? "assistant",
			createdAt: step?.createdAt || r.lastModifiedTime || "",
			snippet: trimmedSnippet || (step ? step.text.slice(0, 320) : ""),
		});
	}
	matches.sort((a, b) => Date.parse(b.createdAt || "0") - Date.parse(a.createdAt || "0"));
	return {
		scanned: sessions.length,
		matches: matches.slice(0, limit),
		truncated: (res.results?.length ?? 0) >= 100 || matches.length > limit,
	};
}

// ---------------------------------------------------------------------------
// 等待回复（RPC：GetConversation + GetCascadeTrajectorySteps）
// ---------------------------------------------------------------------------

export async function pollConversationProgress(
	conversationId: string,
	baselineStep: number,
	options?: { dirs?: Partial<BridgeDirsConfig> },
): Promise<ConversationProgress> {
	const conv = await getConversation(conversationId, options);
	const steps = await loadConversationSteps(conversationId, options);
	const runState = conv.state?.runState ?? "";
	const running = /RUNNING|CANCELLING/.test(runState);
	const after = steps.filter((s) => s.stepIndex > baselineStep);

	let reply: ConversationReply | undefined;
	let latestText: string | undefined;
	let lastTool: string | undefined;
	for (const s of after) {
		if (s.kind === "assistant") {
			if (s.text) {
				latestText = s.text;
				if (!s.toolCalls?.length) reply = { stepIndex: s.stepIndex, text: s.text };
			}
			const last = s.toolCalls?.[s.toolCalls.length - 1];
			if (last?.name) lastTool = last.name;
		} else if (s.kind === "tool") {
			lastTool = lastTool ?? "tool";
		}
	}

	return {
		conversationId,
		runState,
		running,
		reply,
		progress: { latestText, lastTool, steps: after.length },
		totalSteps: steps.length,
		lastStepIndex: steps.length > 0 ? steps[steps.length - 1].stepIndex : -1,
	};
}

function abortableSleep(ms: number, signal?: AbortSignal, abortMessage = "已取消等待 Antigravity 桌面端回复。"): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error(abortMessage));
			return;
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(new Error(abortMessage));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

export async function waitForConversationReply(options: {
	conversationId: string;
	baselineStep: number;
	timeoutSeconds?: number;
	signal?: AbortSignal;
	onProgress?: (msg: string) => void;
	dirs?: Partial<BridgeDirsConfig>;
}): Promise<{ conversationId: string; stepIndex: number; text: string; totalSteps: number }> {
	const timeoutSeconds = Math.max(10, Math.min(options.timeoutSeconds ?? 600, 7200));
	const deadline = Date.now() + timeoutSeconds * 1000;
	const { conversationId, baselineStep } = options;
	const abortMessage = `已取消等待；会话 ${conversationId} 可能仍在桌面端运行，可用 agy_sessions(action="stop", conversationId="${conversationId}") 停止。`;
	let candidateStep: number | undefined;
	let candidateSince = 0;
	let lastReported = "";

	while (Date.now() < deadline) {
		if (options.signal?.aborted) throw new Error(abortMessage);

		let p: ConversationProgress;
		try {
			p = await pollConversationProgress(conversationId, baselineStep, options);
		} catch (err) {
			const msg = `查询会话 ${conversationId.slice(0, 8)} 状态出错（将重试）：${err instanceof Error ? err.message : String(err)}`;
			if (msg !== lastReported) {
				lastReported = msg;
				options.onProgress?.(msg);
			}
			await abortableSleep(1500, options.signal, abortMessage);
			continue;
		}

		if (p.reply && !p.running) {
			if (candidateStep === p.reply.stepIndex) {
				if (Date.now() - candidateSince >= 1200) {
					return {
						conversationId,
						stepIndex: p.reply.stepIndex,
						text: p.reply.text,
						totalSteps: p.totalSteps,
					};
				}
			} else {
				candidateStep = p.reply.stepIndex;
				candidateSince = Date.now();
			}
		} else {
			candidateStep = undefined;
		}

		const statusText = p.running ? "执行中" : p.reply ? "收尾中" : "等待开始";
		const msg = `对话 ${conversationId.slice(0, 8)} ${statusText}：已 ${p.progress.steps} 步${
			p.progress.lastTool ? `，最近工具 ${p.progress.lastTool}` : ""
		}${p.progress.latestText ? `\n${p.progress.latestText.slice(-600)}` : ""}`;
		if (msg !== lastReported) {
			lastReported = msg;
			options.onProgress?.(msg);
		}
		await abortableSleep(1000, options.signal, abortMessage);
	}

	throw new Error(
		`等待超时（${timeoutSeconds}s），会话 ${conversationId} 可能仍在执行；可用 agy_sessions(action="info", conversationId="${conversationId}") 或 agy_history 查看后续，或用 agy_sessions(action="stop", conversationId="${conversationId}") 停止。`,
	);
}

// ---------------------------------------------------------------------------
// 产出文件（RPC：ReadDir + ReadFile）
// ---------------------------------------------------------------------------

const ARTIFACT_EXCLUDE_DIRS = new Set([".system_generated", "browser_sandbox", "node_modules", ".git"]);
const IMAGE_MIME: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
};

export interface ArtifactFile {
	relPath: string;
	sizeBytes?: number;
	modifiedAt?: string;
}

interface ReadDirEntry {
	uri?: string;
	fileType?: string;
	sizeBytes?: number;
}

async function rpcReadDir(uri: string, dirs?: Partial<BridgeDirsConfig>): Promise<ReadDirEntry[]> {
	const res = await callLanguageServerRpc<{ entries?: ReadDirEntry[] }>("ReadDir", { uri }, { dirs });
	return res.entries ?? [];
}

export async function listArtifacts(options: {
	conversationId?: string;
	limit?: number;
	dirs?: Partial<BridgeDirsConfig>;
}): Promise<{ conversationId: string; files: ArtifactFile[]; truncated: boolean }> {
	const conversationId = await resolveConversation(options.conversationId, options);
	const baseDir = path.join(getDesktopBrainDir(options.dirs), conversationId);
	const limit = Math.max(1, Math.min(options.limit ?? 100, 500));
	const files: ArtifactFile[] = [];

	const walk = async (dir: string, depth: number): Promise<void> => {
		if (depth > 4) return;
		let entries: ReadDirEntry[];
		try {
			entries = await rpcReadDir(pathToFileURL(dir).href, options.dirs);
		} catch {
			return;
		}
		for (const e of entries) {
			if (!e.uri) continue;
			let full: string;
			try {
				full = fileURLToPath(e.uri);
			} catch {
				continue;
			}
			const name = path.basename(full);
			if (e.fileType === "FILE_TYPE_DIRECTORY") {
				if (!ARTIFACT_EXCLUDE_DIRS.has(name) && !name.startsWith(".")) await walk(full, depth + 1);
			} else if (!name.startsWith(".")) {
				files.push({
					relPath: path.relative(baseDir, full),
					sizeBytes: typeof e.sizeBytes === "number" ? e.sizeBytes : undefined,
				});
				if (files.length > limit) return;
			}
		}
	};
	await walk(baseDir, 0);

	files.sort((a, b) => a.relPath.localeCompare(b.relPath));
	return { conversationId, files: files.slice(0, limit), truncated: files.length > limit };
}

export async function readArtifact(options: {
	conversationId?: string;
	relPath: string;
	offset?: number;
	maxChars?: number;
	dirs?: Partial<BridgeDirsConfig>;
}): Promise<
	| { conversationId: string; relPath: string; kind: "text"; text: string; totalChars: number; offset: number }
	| { conversationId: string; relPath: string; kind: "image"; data: string; mimeType: string }
	| { conversationId: string; relPath: string; kind: "binary"; sizeBytes: number }
> {
	const conversationId = await resolveConversation(options.conversationId, options);
	const baseDir = path.join(getDesktopBrainDir(options.dirs), conversationId);
	const full = path.resolve(baseDir, options.relPath);
	if (full !== baseDir && !full.startsWith(baseDir + path.sep)) {
		throw new Error("非法路径：只能读取该会话目录下的文件。");
	}

	const res = await callLanguageServerRpc<{
		content?: string;
		truncated?: boolean;
		metadata?: { type?: string; sizeBytes?: number };
	}>("ReadFile", { uri: pathToFileURL(full).href }, { dirs: options.dirs });

	const buf = Buffer.from(res.content ?? "", "base64");
	const ext = path.extname(full).toLowerCase();
	if (IMAGE_MIME[ext]) {
		return { conversationId, relPath: options.relPath, kind: "image", data: buf.toString("base64"), mimeType: IMAGE_MIME[ext] };
	}
	if (buf.subarray(0, 8000).includes(0)) {
		return { conversationId, relPath: options.relPath, kind: "binary", sizeBytes: res.metadata?.sizeBytes ?? buf.length };
	}
	const text = buf.toString("utf8");
	const offset = Math.max(0, options.offset ?? 0);
	const maxChars = Math.max(1000, Math.min(options.maxChars ?? 20_000, 200_000));
	return {
		conversationId,
		relPath: options.relPath,
		kind: "text",
		text: text.slice(offset, offset + maxChars),
		totalChars: text.length,
		offset,
	};
}
