import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface BridgeDirsConfig {
	geminiDir: string;
	desktopDirName: string;
}

/** new = 新建桌面端对话；send = 发到任意已有对话；manage = 改对话属性（标题/归档/置顶等） */
export type RequestKind = "new" | "send" | "manage";

export type RequestStatus = "pending" | "relaying" | "dispatched" | "done" | "error";

export interface DesktopBridgeRequest {
	requestId: string;
	kind: RequestKind;
	status: RequestStatus;
	prompt?: string;
	conversationId?: string;
	projectId?: string;
	title?: string;
	model?: string;
	annotations?: Record<string, unknown>;
	cwd: string;
	createdAt: string;
	createdAtMs: number;
	// send：中继投递
	relayConversationId?: string;
	relayStartedAtMs?: number;
	relayAttempts?: number;
	baselineStep?: number;
	marker?: string;
	// 已送达，等待回复
	dispatchedAt?: string;
	dispatchedAtMs?: number;
	matchedStep?: number;
	candidateReplyStep?: number;
	candidateSinceMs?: number;
	// 结果
	response?: string;
	error?: string;
	cancelled?: boolean;
	completedAt?: string;
}

export interface DaemonStatus {
	pid: number;
	startedAt: string;
	aliveAt: string;
	aliveAtMs: number;
	lsOk: boolean;
	lastError?: string;
}

export interface DesktopSessionSummary {
	conversationId: string;
	title: string;
	projectId?: string;
	projectName?: string;
	workspacePath?: string;
	stepCount: number;
	runStatus: "running" | "idle" | "unknown";
	parentConversationId?: string;
	isSubagent: boolean;
	archived: boolean;
	lastViewedAt?: string;
	lastViewedMs: number;
	lastModifiedAt?: string;
	lastModifiedMs: number;
}

const DAEMON_TTL_MS = 8_000;
const POLL_TAIL_BYTES = 4 * 1024 * 1024;
export const RELAY_TITLE_PREFIX = "[Pi relay]";

// ---------------------------------------------------------------------------
// 路径
// ---------------------------------------------------------------------------

export function resolveBridgeDirs(overrides?: Partial<BridgeDirsConfig>): BridgeDirsConfig {
	const geminiDir =
		overrides?.geminiDir || process.env.PI_AGY_GEMINI_DIR?.trim() || path.join(os.homedir(), ".gemini");
	return {
		geminiDir: path.resolve(geminiDir),
		desktopDirName: overrides?.desktopDirName || "antigravity",
	};
}

function desktopAppDir(dirsOverride?: Partial<BridgeDirsConfig>): string {
	const dirs = resolveBridgeDirs(dirsOverride);
	return path.join(dirs.geminiDir, dirs.desktopDirName);
}

export function getDesktopBrainDir(dirsOverride?: Partial<BridgeDirsConfig>): string {
	return path.join(desktopAppDir(dirsOverride), "brain");
}

export function getDesktopAnnotationsDir(dirsOverride?: Partial<BridgeDirsConfig>): string {
	return path.join(desktopAppDir(dirsOverride), "annotations");
}

export function getBridgeDir(dirsOverride?: Partial<BridgeDirsConfig>): string {
	return path.join(resolveBridgeDirs(dirsOverride).geminiDir, "pi-bridge");
}

export function getDaemonStatusPath(dirsOverride?: Partial<BridgeDirsConfig>): string {
	return path.join(getBridgeDir(dirsOverride), "daemon.json");
}

export function getDaemonPidPath(dirsOverride?: Partial<BridgeDirsConfig>): string {
	return path.join(getBridgeDir(dirsOverride), "daemon.pid");
}

export function getInboxDir(dirsOverride?: Partial<BridgeDirsConfig>): string {
	return path.join(getBridgeDir(dirsOverride), "inbox");
}

export function getPayloadDir(dirsOverride?: Partial<BridgeDirsConfig>): string {
	return path.join(getBridgeDir(dirsOverride), "payloads");
}

export function getRequestPath(requestId: string, dirsOverride?: Partial<BridgeDirsConfig>): string {
	return path.join(getInboxDir(dirsOverride), `${requestId}.json`);
}

/** 会话 transcript 路径：优先未截断的 transcript_full.jsonl */
export function getTranscriptPath(
	conversationId: string,
	dirsOverride?: Partial<BridgeDirsConfig>,
): string | undefined {
	const logDir = path.join(getDesktopBrainDir(dirsOverride), conversationId, ".system_generated", "logs");
	const full = path.join(logDir, "transcript_full.jsonl");
	if (fs.existsSync(full)) return full;
	const compact = path.join(logDir, "transcript.jsonl");
	return fs.existsSync(compact) ? compact : undefined;
}

export function writeJsonAtomic(filePath: string, data: unknown): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 6)}.tmp`;
	fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
	fs.renameSync(tmp, filePath);
}

// ---------------------------------------------------------------------------
// 后台进程状态
// ---------------------------------------------------------------------------

export function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

export function writeDaemonStatus(status: DaemonStatus, dirsOverride?: Partial<BridgeDirsConfig>): void {
	writeJsonAtomic(getDaemonStatusPath(dirsOverride), status);
}

export function readDaemonStatus(
	dirsOverride?: Partial<BridgeDirsConfig>,
): { online: boolean; status?: DaemonStatus; reason?: string } {
	try {
		const p = getDaemonStatusPath(dirsOverride);
		if (!fs.existsSync(p)) return { online: false, reason: "后台桥接进程从未启动过" };
		const status = JSON.parse(fs.readFileSync(p, "utf8")) as DaemonStatus;
		if (!isPidAlive(status.pid)) return { online: false, status, reason: "后台桥接进程已退出" };
		if (Date.now() - status.aliveAtMs > DAEMON_TTL_MS) {
			return { online: false, status, reason: "后台桥接进程无响应（可能刚从睡眠中恢复，稍等几秒）" };
		}
		if (!status.lsOk) {
			return {
				online: false,
				status,
				reason: `后台桥接进程连不上桌面端（${status.lastError ?? "未知错误"}），桌面端可能已重启`,
			};
		}
		return { online: true, status };
	} catch {
		return { online: false, reason: "无法读取后台桥接进程状态" };
	}
}

// ---------------------------------------------------------------------------
// 请求队列
// ---------------------------------------------------------------------------

export function enqueueDesktopRequest(
	options: Omit<DesktopBridgeRequest, "requestId" | "status" | "createdAt" | "createdAtMs"> & {
		dirs?: Partial<BridgeDirsConfig>;
	},
): DesktopBridgeRequest {
	const { dirs, ...fields } = options;
	const now = Date.now();
	const req: DesktopBridgeRequest = {
		...fields,
		requestId: crypto.randomUUID(),
		status: "pending",
		createdAt: new Date(now).toISOString(),
		createdAtMs: now,
	};
	writeJsonAtomic(getRequestPath(req.requestId, dirs), req);
	return req;
}

export function readDesktopRequest(
	requestId: string,
	dirsOverride?: Partial<BridgeDirsConfig>,
): DesktopBridgeRequest | undefined {
	try {
		const p = getRequestPath(requestId, dirsOverride);
		if (!fs.existsSync(p)) return undefined;
		return JSON.parse(fs.readFileSync(p, "utf8")) as DesktopBridgeRequest;
	} catch {
		return undefined;
	}
}

export function updateDesktopRequest(
	requestId: string,
	patch: Partial<DesktopBridgeRequest>,
	dirsOverride?: Partial<BridgeDirsConfig>,
): DesktopBridgeRequest | undefined {
	const cur = readDesktopRequest(requestId, dirsOverride);
	if (!cur) return undefined;
	// 已结束（含被取消）的请求不再被后台进程改写
	if ((cur.status === "done" || cur.status === "error") && patch.status !== undefined && !patch.cancelled) {
		return cur;
	}
	const next: DesktopBridgeRequest = { ...cur, ...patch };
	writeJsonAtomic(getRequestPath(requestId, dirsOverride), next);
	return next;
}

export function listDesktopBridgeRequests(
	limit = 30,
	dirsOverride?: Partial<BridgeDirsConfig>,
): DesktopBridgeRequest[] {
	const inbox = getInboxDir(dirsOverride);
	if (!fs.existsSync(inbox)) return [];
	const items: DesktopBridgeRequest[] = [];
	for (const f of fs.readdirSync(inbox)) {
		if (!f.endsWith(".json")) continue;
		try {
			const parsed = JSON.parse(fs.readFileSync(path.join(inbox, f), "utf8")) as DesktopBridgeRequest;
			if (parsed?.requestId) items.push(parsed);
		} catch {
			// ignore
		}
	}
	items.sort((a, b) => (b.createdAtMs ?? 0) - (a.createdAtMs ?? 0));
	return items.slice(0, limit);
}

export function clearDesktopBridgeInbox(dirsOverride?: Partial<BridgeDirsConfig>): number {
	const inbox = getInboxDir(dirsOverride);
	if (!fs.existsSync(inbox)) return 0;
	let count = 0;
	for (const f of fs.readdirSync(inbox)) {
		if (!f.endsWith(".json")) continue;
		try {
			fs.rmSync(path.join(inbox, f), { force: true });
			count++;
		} catch {
			// ignore
		}
	}
	return count;
}

export function cancelDesktopRequest(
	requestId: string,
	dirsOverride?: Partial<BridgeDirsConfig>,
): { request?: DesktopBridgeRequest; note: string } {
	const cur = readDesktopRequest(requestId, dirsOverride);
	if (!cur) return { note: "请求不存在" };
	if (cur.status === "done" || cur.status === "error") {
		return { request: cur, note: `请求已结束（${cur.status}），无需取消` };
	}
	const delivered = cur.status === "dispatched";
	const updated = updateDesktopRequest(
		requestId,
		{ status: "error", cancelled: true, error: "Cancelled by Pi", completedAt: new Date().toISOString() },
		dirsOverride,
	);
	return {
		request: updated,
		note: delivered
			? "已停止等待；消息已送达桌面端对话，那一轮仍会继续执行"
			: "已取消，桌面端不会收到这条消息",
	};
}

// ---------------------------------------------------------------------------
// 会话列表（只读：annotations/*.pbtxt + conversation_summaries.db）
// ---------------------------------------------------------------------------

interface SummaryRow {
	conversation_id: string;
	title?: string;
	step_count?: number;
	last_modified_time?: string;
	project_id?: string;
	workspace_uris?: string;
	parent_conversation_id?: string;
	status?: string;
	app_data_dir?: string;
}

async function readDesktopSummaryRows(dirsOverride?: Partial<BridgeDirsConfig>): Promise<Map<string, SummaryRow>> {
	const map = new Map<string, SummaryRow>();
	const dirs = resolveBridgeDirs(dirsOverride);
	const dbPath = path.join(desktopAppDir(dirsOverride), "conversation_summaries.db");
	if (!fs.existsSync(dbPath)) return map;

	let db: import("node:sqlite").DatabaseSync | undefined;
	try {
		const sqlite = await import("node:sqlite");
		db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
		try {
			db.exec("PRAGMA busy_timeout = 300");
		} catch {
			// ignore
		}
		const rows = db
			.prepare(
				"SELECT conversation_id, title, step_count, last_modified_time, project_id, workspace_uris, parent_conversation_id, status, app_data_dir FROM conversation_summaries",
			)
			.all() as unknown as SummaryRow[];
		for (const row of rows) {
			if (!row.conversation_id) continue;
			if (row.app_data_dir && row.app_data_dir !== dirs.desktopDirName) continue;
			map.set(row.conversation_id, row);
		}
	} catch {
		// 只读失败静默降级
	} finally {
		try {
			db?.close();
		} catch {
			// ignore
		}
	}
	return map;
}

function parseWorkspacePath(workspaceUris?: string): string | undefined {
	if (!workspaceUris) return undefined;
	try {
		const uris = JSON.parse(workspaceUris) as unknown;
		if (Array.isArray(uris) && typeof uris[0] === "string" && uris[0]) {
			return uris[0].startsWith("file://") ? decodeURIComponent(new URL(uris[0]).pathname) : uris[0];
		}
	} catch {
		// ignore
	}
	return undefined;
}

function readAnnotation(
	annDir: string,
	conversationId: string,
): { title: string; lastViewedMs: number; archived: boolean } {
	try {
		const raw = fs.readFileSync(path.join(annDir, `${conversationId}.pbtxt`), "utf8");
		let title = "";
		const titleMatch = raw.match(/(?:^|\s)title\s*:\s*"((?:[^"\\]|\\.)*)"/);
		if (titleMatch?.[1]) {
			try {
				title = JSON.parse(`"${titleMatch[1]}"`) as string;
			} catch {
				title = titleMatch[1];
			}
		}
		const viewMatch = raw.match(/last_user_view_time\s*:\s*\{\s*seconds\s*:\s*(\d+)/);
		return {
			title,
			lastViewedMs: viewMatch?.[1] ? Number(viewMatch[1]) * 1000 : 0,
			archived: /(?:^|\s)archived\s*:\s*true/.test(raw),
		};
	} catch {
		return { title: "", lastViewedMs: 0, archived: false };
	}
}

/**
 * 列出桌面端会话（项目、步数、运行状态、子代理关系、是否归档），按最近活动排序。
 * 中继对话（[Pi relay]）始终隐藏。
 */
export async function listDesktopSessions(options?: {
	limit?: number;
	includeSubagents?: boolean;
	includeArchived?: boolean;
	project?: string;
	query?: string;
	parentConversationId?: string;
	dirs?: Partial<BridgeDirsConfig>;
}): Promise<DesktopSessionSummary[]> {
	const dirs = options?.dirs;
	const annDir = getDesktopAnnotationsDir(dirs);
	const limit = Math.max(1, Math.min(options?.limit ?? 30, 500));
	const summaries = await readDesktopSummaryRows(dirs);

	const ids = new Set<string>(summaries.keys());
	if (fs.existsSync(annDir)) {
		for (const f of fs.readdirSync(annDir)) {
			if (f.endsWith(".pbtxt")) ids.add(f.slice(0, -6));
		}
	}

	const all: DesktopSessionSummary[] = [];
	for (const conversationId of ids) {
		if (!/^[0-9a-f-]{36}$/i.test(conversationId)) continue;
		const row = summaries.get(conversationId);
		const ann = readAnnotation(annDir, conversationId);
		const transcriptPath = getTranscriptPath(conversationId, dirs);

		let lastModifiedMs = ann.lastViewedMs;
		if (row?.last_modified_time) {
			const t = Date.parse(row.last_modified_time);
			if (!Number.isNaN(t) && t > lastModifiedMs) lastModifiedMs = t;
		}
		if (transcriptPath) {
			try {
				const st = fs.statSync(transcriptPath);
				if (st.mtimeMs > lastModifiedMs) lastModifiedMs = st.mtimeMs;
			} catch {
				// ignore
			}
		}

		const stepCount = row?.step_count ?? 0;
		const title = ann.title || row?.title?.trim() || "";
		if (stepCount === 0 && !transcriptPath && !title) continue;
		if (title.startsWith(RELAY_TITLE_PREFIX)) continue;

		const workspacePath = parseWorkspacePath(row?.workspace_uris);
		const projectId = row?.project_id || undefined;
		const parent = row?.parent_conversation_id || undefined;
		const status = row?.status ?? "";

		all.push({
			conversationId,
			title: title || (parent ? "(子代理)" : "(无标题)"),
			projectId,
			projectName: workspacePath ? path.basename(workspacePath.replace(/\/+$/, "")) : projectId,
			workspacePath,
			stepCount,
			runStatus: /RUNNING/.test(status) ? "running" : /IDLE/.test(status) ? "idle" : "unknown",
			parentConversationId: parent,
			isSubagent: Boolean(parent),
			archived: ann.archived,
			lastViewedAt: ann.lastViewedMs > 0 ? new Date(ann.lastViewedMs).toISOString() : undefined,
			lastViewedMs: ann.lastViewedMs,
			lastModifiedAt: lastModifiedMs > 0 ? new Date(lastModifiedMs).toISOString() : undefined,
			lastModifiedMs,
		});
	}

	const project = options?.project?.trim().toLowerCase();
	const query = options?.query?.trim().toLowerCase();
	const filtered = all.filter((s) => {
		if (options?.parentConversationId) return s.parentConversationId === options.parentConversationId;
		if (s.isSubagent && !options?.includeSubagents) return false;
		if (s.archived && !options?.includeArchived) return false;
		if (
			project &&
			!(s.projectName ?? "").toLowerCase().includes(project) &&
			!(s.projectId ?? "").toLowerCase().includes(project) &&
			!(s.workspacePath ?? "").toLowerCase().includes(project)
		) {
			return false;
		}
		if (query && !s.title.toLowerCase().includes(query) && !s.conversationId.startsWith(query)) return false;
		return true;
	});

	filtered.sort((a, b) => b.lastModifiedMs - a.lastModifiedMs);
	return filtered.slice(0, limit);
}

export async function getDesktopSession(
	conversationId: string,
	dirsOverride?: Partial<BridgeDirsConfig>,
): Promise<DesktopSessionSummary | undefined> {
	const sessions = await listDesktopSessions({
		limit: 500,
		includeSubagents: true,
		includeArchived: true,
		dirs: dirsOverride,
	});
	return sessions.find((s) => s.conversationId === conversationId);
}

/** 最近活动的顶层会话（未指定 conversationId 时查询类工具的默认目标） */
export async function getMostRecentDesktopSession(
	dirsOverride?: Partial<BridgeDirsConfig>,
): Promise<DesktopSessionSummary | undefined> {
	return (await listDesktopSessions({ limit: 1, dirs: dirsOverride }))[0];
}

/**
 * 解析新建对话所属的桌面端项目：优先用 project（名称/ID/路径片段），否则按 Pi 工作目录匹配项目工作区。
 */
export async function resolveDesktopProject(
	options: { project?: string; cwd?: string; dirs?: Partial<BridgeDirsConfig> },
): Promise<{ projectId: string; projectName?: string; workspacePath?: string } | undefined> {
	const sessions = await listDesktopSessions({
		limit: 500,
		includeSubagents: true,
		includeArchived: true,
		dirs: options.dirs,
	});
	const projects = new Map<string, { projectId: string; projectName?: string; workspacePath?: string }>();
	for (const s of sessions) {
		if (s.projectId && !projects.has(s.projectId)) {
			projects.set(s.projectId, { projectId: s.projectId, projectName: s.projectName, workspacePath: s.workspacePath });
		}
	}
	const list = [...projects.values()];

	const wanted = options.project?.trim().toLowerCase();
	if (wanted) {
		return (
			list.find((p) => p.projectId.toLowerCase() === wanted) ??
			list.find((p) => (p.projectName ?? "").toLowerCase() === wanted) ??
			list.find((p) => (p.workspacePath ?? "").toLowerCase().includes(wanted))
		);
	}

	const cwd = options.cwd ? path.resolve(options.cwd) : undefined;
	if (!cwd) return undefined;
	let best: (typeof list)[number] | undefined;
	for (const p of list) {
		const wp = p.workspacePath?.replace(/\/+$/, "");
		if (!wp) continue;
		if ((cwd === wp || cwd.startsWith(`${wp}/`)) && (!best || wp.length > (best.workspacePath?.length ?? 0))) {
			best = p;
		}
	}
	return best;
}

// ---------------------------------------------------------------------------
// transcript 尾部读取（后台进程与进度显示用）
// ---------------------------------------------------------------------------

export interface RawTranscriptEntry {
	step_index?: number | string;
	source?: string;
	type?: string;
	status?: string;
	created_at?: string;
	content?: string;
	thinking?: string;
	tool_calls?: unknown;
	model?: string;
	exit_code?: number | string;
	error?: string;
}

function parseJsonLines(raw: string): RawTranscriptEntry[] {
	const out: RawTranscriptEntry[] = [];
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			out.push(JSON.parse(trimmed) as RawTranscriptEntry);
		} catch {
			// 忽略写到一半的行
		}
	}
	return out;
}

export function readTranscriptTail(
	conversationId: string,
	dirsOverride?: Partial<BridgeDirsConfig>,
	maxBytes = POLL_TAIL_BYTES,
): RawTranscriptEntry[] {
	const filePath = getTranscriptPath(conversationId, dirsOverride);
	if (!filePath) return [];
	let fd: number | undefined;
	try {
		const size = fs.statSync(filePath).size;
		const start = Math.max(0, size - maxBytes);
		const len = size - start;
		const buf = Buffer.alloc(len);
		fd = fs.openSync(filePath, "r");
		fs.readSync(fd, buf, 0, len, start);
		let text = buf.toString("utf8");
		if (start > 0) {
			const nl = text.indexOf("\n");
			text = nl >= 0 ? text.slice(nl + 1) : "";
		}
		return parseJsonLines(text);
	} catch {
		return [];
	} finally {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				// ignore
			}
		}
	}
}

export function stepIndexOf(e: RawTranscriptEntry, fallback: number): number {
	const n = Number(e.step_index);
	return Number.isFinite(n) ? n : fallback;
}

export function lastStepIndex(entries: RawTranscriptEntry[]): number {
	let max = -1;
	entries.forEach((e, i) => {
		max = Math.max(max, stepIndexOf(e, i));
	});
	return max;
}

function hasToolCalls(e: RawTranscriptEntry): boolean {
	if (Array.isArray(e.tool_calls)) return e.tool_calls.length > 0;
	return typeof e.tool_calls === "string" && e.tool_calls.trim().length > 2;
}

/** 找到 afterStep 之后、由指定中继对话（sender=<relayId>）送达的 SYSTEM_MESSAGE，兼容旧 marker 匹配 */
export function findMarkerStep(entries: RawTranscriptEntry[], marker: string, afterStep: number): number | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i];
		const idx = stepIndexOf(e, i);
		if (idx <= afterStep) break;
		if ((e.type === "SYSTEM_MESSAGE" || e.type === "USER_INPUT") && (e.content ?? "").includes(marker)) {
			return idx;
		}
	}
	return undefined;
}

/**
 * 提取 afterStep 之后的最终回复：
 * 1. 优先取不带工具调用的最终 PLANNER_RESPONSE.content；
 * 2. 若模型没直接输出正文、而是调用 send_message(Recipient=relayId, Message=...) 回复了中继，则从参数中兜底捞出 Message。
 */
export function findFinalAssistantReply(
	entries: RawTranscriptEntry[],
	afterStep: number,
	relayConversationId?: string,
): { step: number; text: string } | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i];
		const idx = stepIndexOf(e, i);
		if (idx <= afterStep) break;
		if (
			e.type === "PLANNER_RESPONSE" &&
			e.status === "DONE" &&
			typeof e.content === "string" &&
			e.content.trim().length > 0 &&
			!hasToolCalls(e)
		) {
			return { step: idx, text: e.content.trim() };
		}
	}

	if (!relayConversationId) return undefined;
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i];
		const idx = stepIndexOf(e, i);
		if (idx <= afterStep) break;
		if (e.type !== "PLANNER_RESPONSE" || !Array.isArray(e.tool_calls)) continue;
		for (let j = e.tool_calls.length - 1; j >= 0; j--) {
			const call = e.tool_calls[j] as { name?: string; args?: Record<string, unknown> };
			if (call?.name !== "send_message") continue;
			const recipient = typeof call.args?.Recipient === "string" ? call.args.Recipient.replace(/^"|"$/g, "") : "";
			const msg = typeof call.args?.Message === "string" ? call.args.Message.replace(/^"|"$/g, "").trim() : "";
			if (recipient === relayConversationId && msg.length > 0) {
				return { step: idx, text: msg };
			}
		}
	}
	return undefined;
}

export function peekProgress(
	conversationId: string,
	afterStep: number,
	dirsOverride?: Partial<BridgeDirsConfig>,
): { latestText?: string; lastTool?: string; steps: number } {
	const entries = readTranscriptTail(conversationId, dirsOverride);
	let latestText: string | undefined;
	let lastTool: string | undefined;
	let steps = 0;
	entries.forEach((e, i) => {
		if (stepIndexOf(e, i) <= afterStep) return;
		steps++;
		if (e.type !== "PLANNER_RESPONSE") return;
		if (typeof e.content === "string" && e.content.trim()) latestText = e.content.trim();
		if (Array.isArray(e.tool_calls) && e.tool_calls.length > 0) {
			const last = e.tool_calls[e.tool_calls.length - 1] as { name?: string };
			if (last?.name) lastTool = last.name;
		}
	});
	return { latestText, lastTool, steps };
}

// ---------------------------------------------------------------------------
// Pi 侧等待（fs.watch 事件驱动，文件一变立刻唤醒；保底 5s 兜底）
// ---------------------------------------------------------------------------

function waitForFsChange(
	watchPaths: readonly string[],
	maxWaitMs: number,
	signal?: AbortSignal,
): Promise<void> {
	return new Promise((resolve) => {
		let settled = false;
		const watchers: fs.FSWatcher[] = [];
		const done = () => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			for (const w of watchers) {
				try {
					w.close();
				} catch {
					// ignore
				}
			}
			resolve();
		};

		const timer = setTimeout(done, Math.max(50, maxWaitMs));
		if (signal) {
			if (signal.aborted) {
				done();
				return;
			}
			signal.addEventListener("abort", done, { once: true });
		}

		for (const p of new Set(watchPaths)) {
			if (!p || !fs.existsSync(p)) continue;
			try {
				const w = fs.watch(p, () => done());
				w.on("error", () => {});
				watchers.push(w);
			} catch {
				// 忽略不支持监听的路径，靠保底 timer 兜底
			}
		}
	});
}

export async function waitForDesktopRequest(options: {
	requestId: string;
	timeoutSeconds?: number;
	signal?: AbortSignal;
	dirs?: Partial<BridgeDirsConfig>;
	onProgress?: (statusText: string) => void;
}): Promise<DesktopBridgeRequest> {
	const timeoutMs = Math.max(10, Math.min(options.timeoutSeconds ?? 600, 7200)) * 1000;
	const deadline = Date.now() + timeoutMs;
	const inboxDir = getInboxDir(options.dirs);
	fs.mkdirSync(inboxDir, { recursive: true });
	let lastReported = "";

	while (Date.now() < deadline) {
		if (options.signal?.aborted) {
			cancelDesktopRequest(options.requestId, options.dirs);
			throw new Error("已取消等待 Antigravity 桌面端回复。");
		}

		const latest = readDesktopRequest(options.requestId, options.dirs);
		if (!latest) throw new Error(`请求 ${options.requestId} 不存在（可能已被清空）`);
		if (latest.status === "done") return latest;
		if (latest.status === "error") throw new Error(latest.error || "Antigravity 桌面端执行失败");

		const conv = latest.conversationId ? latest.conversationId.slice(0, 8) : "";
		let msg: string;
		if (latest.status === "pending") {
			msg = "等待后台桥接进程处理...";
		} else if (latest.status === "relaying") {
			msg = `正在把消息投递到对话 ${conv}...`;
		} else {
			const p = peekProgress(latest.conversationId ?? "", latest.matchedStep ?? -1, options.dirs);
			msg = `对话 ${conv} 执行中：已 ${p.steps} 步${p.lastTool ? `，最近工具 ${p.lastTool}` : ""}${p.latestText ? `\n${p.latestText.slice(-600)}` : ""}`;
		}
		if (msg !== lastReported) {
			lastReported = msg;
			options.onProgress?.(msg);
		}

		const watchTargets = [inboxDir];
		if (latest.conversationId) {
			const tp = getTranscriptPath(latest.conversationId, options.dirs);
			if (tp) watchTargets.push(path.dirname(tp));
		}
		const remaining = Math.min(5000, Math.max(100, deadline - Date.now()));
		await waitForFsChange(watchTargets, remaining, options.signal);
	}

	throw new Error(
		`等待超时（${Math.round(timeoutMs / 1000)}s），请求 ${options.requestId} 仍在进行，可稍后用 agy_bridge(action="get_request") 查结果。`,
	);
}
