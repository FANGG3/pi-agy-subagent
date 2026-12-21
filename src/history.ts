import * as fs from "node:fs";
import * as path from "node:path";
import {
	type BridgeDirsConfig,
	type DesktopSessionSummary,
	type RawTranscriptEntry,
	getDesktopBrainDir,
	getMostRecentDesktopSession,
	getTranscriptPath,
	listDesktopSessions,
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

// ---------------------------------------------------------------------------
// 解析与缓存
// ---------------------------------------------------------------------------

const cache = new Map<string, { mtimeMs: number; size: number; steps: HistoryStep[] }>();
const CACHE_MAX = 6;

function extractUserText(content: string): string {
	const blocks = [...content.matchAll(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/g)].map((m) => m[1]);
	if (blocks.length > 0) return blocks.join("\n\n").trim();
	return content.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "").trim();
}

function parseToolCalls(raw: unknown): Array<{ name: string; args: string }> | undefined {
	if (raw === undefined || raw === null) return undefined;
	let list: unknown = raw;
	if (typeof raw === "string") {
		try {
			list = JSON.parse(raw);
		} catch {
			return raw.trim() ? [{ name: "?", args: raw }] : undefined;
		}
	}
	if (!Array.isArray(list) || list.length === 0) return undefined;
	return list.map((c) => {
		const call = c as { name?: string; args?: unknown };
		return {
			name: call?.name ?? "?",
			args: typeof call?.args === "string" ? call.args : JSON.stringify(call?.args ?? {}),
		};
	});
}

function normalizeStep(e: RawTranscriptEntry, fallbackIdx: number): HistoryStep {
	const n = Number(e.step_index);
	const stepIndex = Number.isFinite(n) ? n : fallbackIdx;
	const createdAt = e.created_at ?? "";
	const content = typeof e.content === "string" ? e.content : "";
	const exitN = Number(e.exit_code);
	const exitCode = e.exit_code !== undefined && Number.isFinite(exitN) ? exitN : undefined;

	switch (e.type) {
		case "USER_INPUT":
			return { stepIndex, kind: "user", createdAt, text: extractUserText(content) };
		case "PLANNER_RESPONSE":
			return {
				stepIndex,
				kind: "assistant",
				createdAt,
				text: content.trim(),
				thinking: e.thinking?.trim() || undefined,
				toolCalls: parseToolCalls(e.tool_calls),
				model: e.model,
			};
		case "CHECKPOINT":
			return { stepIndex, kind: "checkpoint", createdAt, text: content.trim() };
		case "ERROR_MESSAGE":
			return { stepIndex, kind: "error", createdAt, text: (e.error ?? content).trim() };
		case "SYSTEM_MESSAGE":
			return { stepIndex, kind: "system", createdAt, text: content.trim() };
		default:
			return {
				stepIndex,
				kind: e.source === "MODEL" ? "tool" : "system",
				createdAt,
				text: content.trim(),
				exitCode,
			};
	}
}

export function loadConversationSteps(
	conversationId: string,
	dirsOverride?: Partial<BridgeDirsConfig>,
): HistoryStep[] {
	const tp = getTranscriptPath(conversationId, dirsOverride);
	if (!tp) return [];
	let st: fs.Stats;
	try {
		st = fs.statSync(tp);
	} catch {
		return [];
	}
	const cached = cache.get(tp);
	if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.steps;

	// 撤回/重试会让后续步骤复用编号，后出现的覆盖旧分支，与桌面端当前状态保持一致
	const byIndex = new Map<number, HistoryStep>();
	const raw = fs.readFileSync(tp, "utf8");
	let i = 0;
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const step = normalizeStep(JSON.parse(trimmed) as RawTranscriptEntry, i);
			byIndex.set(step.stepIndex, step);
		} catch {
			// ignore partial line
		}
		i++;
	}
	const steps = [...byIndex.values()].sort((a, b) => a.stepIndex - b.stepIndex);

	cache.set(tp, { mtimeMs: st.mtimeMs, size: st.size, steps });
	if (cache.size > CACHE_MAX) {
		const firstKey = cache.keys().next().value;
		if (firstKey) cache.delete(firstKey);
	}
	return steps;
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
	dirsOverride?: Partial<BridgeDirsConfig>,
): Promise<string> {
	const id = conversationId?.trim();
	if (id) {
		if (!getTranscriptPath(id, dirsOverride)) {
			throw new Error(`会话 ${id} 没有可读的 transcript（ID 不对或该会话尚无内容）。`);
		}
		return id;
	}
	const recent = await getMostRecentDesktopSession(dirsOverride);
	if (!recent) throw new Error("没有找到桌面端会话，请显式传入 conversationId。");
	return recent.conversationId;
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
	const conversationId = await resolveConversation(options.conversationId, options.dirs);
	const include = parseInclude(options.include);
	const all = loadConversationSteps(conversationId, options.dirs);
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
	const conversationId = await resolveConversation(options.conversationId, options.dirs);
	const step = loadConversationSteps(conversationId, options.dirs).find((s) => s.stepIndex === options.stepIndex);
	return { conversationId, step };
}

/**
 * 跨会话搜索历史。默认范围：全部顶层桌面端会话；可按 conversationId / project 缩小，或包含子代理会话。
 */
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
	let pattern: RegExp;
	try {
		pattern = options.regex
			? new RegExp(query, "i")
			: new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
	} catch (err) {
		throw new Error(`正则无效：${err instanceof Error ? err.message : String(err)}`);
	}

	const include = parseInclude(options.include);
	const limit = Math.max(1, Math.min(options.limit ?? 20, 100));

	let sessions: DesktopSessionSummary[];
	if (options.conversationId?.trim()) {
		const id = options.conversationId.trim();
		const all = await listDesktopSessions({
			limit: 500,
			includeSubagents: true,
			includeArchived: true,
			dirs: options.dirs,
		});
		const found = all.find((s) => s.conversationId === id);
		sessions = [
			found ?? {
				conversationId: id,
				title: "",
				stepCount: 0,
				runStatus: "unknown",
				isSubagent: false,
				archived: false,
				lastViewedMs: 0,
				lastModifiedMs: 0,
			},
		];
	} else {
		sessions = await listDesktopSessions({
			limit: 200,
			includeSubagents: options.includeSubagents,
			project: options.project,
			dirs: options.dirs,
		});
	}

	const matches: SearchMatch[] = [];
	let scanned = 0;
	for (const s of sessions) {
		const steps = loadConversationSteps(s.conversationId, options.dirs);
		if (steps.length === 0) continue;
		scanned++;
		for (const step of steps) {
			if (!isVisible(step, include)) continue;
			const text = searchableText(step, include);
			const m = pattern.exec(text);
			if (!m) continue;
			const start = Math.max(0, m.index - 160);
			const end = Math.min(text.length, m.index + m[0].length + 160);
			matches.push({
				conversationId: s.conversationId,
				title: s.title,
				projectName: s.projectName,
				stepIndex: step.stepIndex,
				kind: step.kind,
				createdAt: step.createdAt,
				snippet: `${start > 0 ? "…" : ""}${text.slice(start, end).replace(/\s+/g, " ")}${end < text.length ? "…" : ""}`,
			});
		}
	}

	matches.sort((a, b) => Date.parse(b.createdAt || "0") - Date.parse(a.createdAt || "0"));
	return { scanned, matches: matches.slice(0, limit), truncated: matches.length > limit };
}

// ---------------------------------------------------------------------------
// 产出文件（brain/<id> 下的 artifact / scratch 等）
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
	sizeBytes: number;
	modifiedAt: string;
}

function conversationDir(conversationId: string, dirsOverride?: Partial<BridgeDirsConfig>): string {
	return path.join(getDesktopBrainDir(dirsOverride), conversationId);
}

export async function listArtifacts(options: {
	conversationId?: string;
	limit?: number;
	dirs?: Partial<BridgeDirsConfig>;
}): Promise<{ conversationId: string; files: ArtifactFile[]; truncated: boolean }> {
	const conversationId = await resolveConversation(options.conversationId, options.dirs);
	const base = conversationDir(conversationId, options.dirs);
	const limit = Math.max(1, Math.min(options.limit ?? 100, 500));
	const files: ArtifactFile[] = [];

	const walk = (dir: string, depth: number) => {
		if (depth > 4) return;
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of entries) {
			const full = path.join(dir, e.name);
			if (e.isDirectory()) {
				if (!ARTIFACT_EXCLUDE_DIRS.has(e.name)) walk(full, depth + 1);
			} else if (e.isFile() && !e.name.startsWith(".")) {
				try {
					const st = fs.statSync(full);
					files.push({
						relPath: path.relative(base, full),
						sizeBytes: st.size,
						modifiedAt: new Date(st.mtimeMs).toISOString(),
					});
				} catch {
					// ignore
				}
			}
		}
	};
	walk(base, 0);

	files.sort((a, b) => Date.parse(b.modifiedAt) - Date.parse(a.modifiedAt));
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
	const conversationId = await resolveConversation(options.conversationId, options.dirs);
	const base = conversationDir(conversationId, options.dirs);
	const full = path.resolve(base, options.relPath);
	if (!full.startsWith(base + path.sep)) throw new Error("非法路径：只能读取该会话目录下的文件。");
	if (!fs.existsSync(full) || !fs.statSync(full).isFile()) throw new Error(`文件不存在：${options.relPath}`);

	const ext = path.extname(full).toLowerCase();
	if (IMAGE_MIME[ext]) {
		return {
			conversationId,
			relPath: options.relPath,
			kind: "image",
			data: fs.readFileSync(full).toString("base64"),
			mimeType: IMAGE_MIME[ext],
		};
	}

	const buf = fs.readFileSync(full);
	if (buf.subarray(0, 8000).includes(0)) {
		return { conversationId, relPath: options.relPath, kind: "binary", sizeBytes: buf.length };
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
