/**
 * Pi ↔ Antigravity Desktop 的 RPC 传输层（纯 RPC，直连 Desktop language_server）。
 *
 * 凭据发现：
 *   1. 环境变量 ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN（若存在）；
 *   2. 定位本机 Desktop 的 language_server 进程：命令行参数找 pid，
 *      `ps eww` / `/proc/<pid>/environ` 取 ANTIGRAVITY_SERVER_CSRF_TOKEN，
 *      `lsof` 找监听端口并探活；
 *   3. 进程发现失败时，回退读 Desktop 写入的 ~/.gemini/antigravity/daemon/hub_<port>.json。
 *
 * 不需要 Desktop 插件、常驻 daemon 或本地网关端口。
 */
import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LANGUAGE_SERVER_METHODS } from "./rpc-methods.ts";

export interface BridgeDirsConfig {
	geminiDir: string;
	desktopDirName: string;
}

// ---------------------------------------------------------------------------
// RPC 服务与方法校验
// ---------------------------------------------------------------------------

export type RpcServiceKey = "conversation" | "language_server";

export const RPC_SERVICES: Record<RpcServiceKey, string> = {
	conversation: "product.v1.ConversationService",
	language_server: "exa.language_server_pb.LanguageServerService",
};

export const CONVERSATION_RPC_METHODS = [
	"CreateConversation",
	"ListConversations",
	"GetConversation",
	"UpdateConversation",
	"DeleteConversation",
] as const;

export const LANGUAGE_SERVER_RPC_METHODS = LANGUAGE_SERVER_METHODS;

export type ConversationRpcMethod = (typeof CONVERSATION_RPC_METHODS)[number];
export type LanguageServerRpcMethod = string;

const METHOD_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,127}$/;

/** 方法名只做格式校验；是否真实存在/实现由 Desktop 自己判定（404/501） */
export function isAllowedRpcMethod(service: string, method: string): boolean {
	if (service !== "conversation" && service !== "language_server") return false;
	return METHOD_NAME_RE.test(method);
}

/** 当前 Desktop language_server 的连接凭据（进程发现或环境变量） */
export interface DesktopCredentials {
	address: string;
	token: string;
	port: number;
	pid?: number;
	source: string;
}

export class DesktopRpcError extends Error {
	readonly service: RpcServiceKey;
	readonly method: string;
	readonly status?: number;
	constructor(service: RpcServiceKey, method: string, message: string, status?: number) {
		super(message);
		this.name = "DesktopRpcError";
		this.service = service;
		this.method = method;
		this.status = status;
	}
}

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

/** Desktop language_server 写入 hub_<port>.json 的目录（仅作进程发现失败时的兑底） */
export function getDesktopHubDir(dirsOverride?: Partial<BridgeDirsConfig>): string {
	return path.join(desktopAppDir(dirsOverride), "daemon");
}

export function getBridgeDir(dirsOverride?: Partial<BridgeDirsConfig>): string {
	return path.join(resolveBridgeDirs(dirsOverride).geminiDir, "pi-bridge");
}

export function getRequestsDir(dirsOverride?: Partial<BridgeDirsConfig>): string {
	return path.join(getBridgeDir(dirsOverride), "requests");
}

export function writeJsonAtomic(filePath: string, data: unknown): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 6)}.tmp`;
	fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
	fs.renameSync(tmp, filePath);
}

// ---------------------------------------------------------------------------
// 后台进程存活检测
// ---------------------------------------------------------------------------

export function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

// ---------------------------------------------------------------------------
// Desktop 凭据发现（进程发现，不读 hub_*.json）
// ---------------------------------------------------------------------------

export interface LanguageServerProcess {
	pid: number;
	args: string;
}

/** 从 `ps -axo pid=,args=` 输出里找 Desktop 的 language_server 进程 */
export function parseLanguageServerProcesses(psOutput: string, appDataDir = "antigravity"): LanguageServerProcess[] {
	const out: LanguageServerProcess[] = [];
	for (const line of psOutput.split(/\r?\n/)) {
		const m = line.match(/^\s*(\d+)\s+(.*)$/);
		if (!m) continue;
		const pid = Number(m[1]);
		const args = m[2];
		if (!Number.isFinite(pid) || !/language_server\b/.test(args)) continue;
		const tokens = args.split(/\s+/);
		const idx = tokens.indexOf("--app_data_dir");
		if (idx < 0 || tokens[idx + 1] !== appDataDir) continue;
		if (!tokens.includes("--standalone")) continue;
		out.push({ pid, args });
	}
	return out;
}

/** 从 `ps eww` 或 `/proc/<pid>/environ` 输出里提取 CSRF 令牌 */
export function parseCsrfTokenFromEnvOutput(envOutput: string): string | undefined {
	const m = envOutput.match(/(?:^|[\s\0])ANTIGRAVITY_SERVER_CSRF_TOKEN=([A-Za-z0-9_-]+)/);
	return m?.[1];
}

/** 从 `lsof -nP -a -p <pid> -iTCP -sTCP:LISTEN` 输出里解析回环监听端口 */
export function parseListenPorts(lsofOutput: string): number[] {
	const ports = new Set<number>();
	for (const m of lsofOutput.matchAll(/127\.0\.0\.1:(\d+)\s+\(LISTEN\)/g)) {
		const p = Number(m[1]);
		if (Number.isFinite(p) && p > 0) ports.add(p);
	}
	return [...ports];
}

function readPsOutput(): string {
	try {
		return execFileSync("ps", ["-axo", "pid=,args="], { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] });
	} catch {
		return "";
	}
}

function readProcessEnv(pid: number): string {
	if (process.platform === "linux") {
		try {
			return fs.readFileSync(`/proc/${pid}/environ`, "utf8");
		} catch {
			// 退化到 ps
		}
	}
	try {
		return execFileSync("ps", ["eww", "-p", String(pid)], {
			encoding: "utf8",
			timeout: 3000,
			stdio: ["ignore", "pipe", "ignore"],
		});
	} catch {
		return "";
	}
}

function readListenPorts(pid: number): number[] {
	try {
		const out = execFileSync("lsof", ["-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:LISTEN"], {
			encoding: "utf8",
			timeout: 3000,
			stdio: ["ignore", "pipe", "ignore"],
		});
		return parseListenPorts(out);
	} catch {
		return [];
	}
}

/** 探活：带 CSRF 令牌调一次 ListConversations，200 即为 Desktop RPC 端口 */
async function probeRpcPort(port: number, token: string, timeoutMs = 800): Promise<boolean> {
	try {
		const res = await fetch(`http://127.0.0.1:${port}/product.v1.ConversationService/ListConversations`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"Connect-Protocol-Version": "1",
				"x-antigravity-csrf-token": token,
			},
			body: JSON.stringify({ pageSize: 1 }),
			signal: AbortSignal.timeout(timeoutMs),
		});
		await res.text().catch(() => "");
		return res.status === 200;
	} catch {
		return false;
	}
}

/** 解析 `hub_<port>.json` 文本为凭据（不检查 pid 存活） */
export function parseHubFile(raw: string, filePath = ""): DesktopCredentials | undefined {
	try {
		const hub = JSON.parse(raw) as { pid?: number; httpPort?: number; csrfToken?: string };
		if (!hub || typeof hub.httpPort !== "number" || hub.httpPort <= 0) return undefined;
		if (typeof hub.csrfToken !== "string" || !hub.csrfToken) return undefined;
		return {
			address: `127.0.0.1:${hub.httpPort}`,
			token: hub.csrfToken,
			port: hub.httpPort,
			pid: typeof hub.pid === "number" ? hub.pid : undefined,
			source: filePath ? `hub:${path.basename(filePath)}` : "hub",
		};
	} catch {
		return undefined;
	}
}

/** 读 `~/.gemini/antigravity/daemon/hub_<port>.json`（跳过 pid 已退出的旧文件，取最新有效项） */
export function discoverDesktopHub(dirsOverride?: Partial<BridgeDirsConfig>): DesktopCredentials | undefined {
	const dir = getDesktopHubDir(dirsOverride);
	if (!fs.existsSync(dir)) return undefined;
	let names: string[];
	try {
		names = fs.readdirSync(dir).filter((f) => /^hub_\d+\.json$/.test(f));
	} catch {
		return undefined;
	}
	const candidates: Array<{ file: string; mtimeMs: number; creds: DesktopCredentials }> = [];
	for (const name of names) {
		const file = path.join(dir, name);
		try {
			const creds = parseHubFile(fs.readFileSync(file, "utf8"), file);
			if (!creds) continue;
			if (creds.pid !== undefined && !isPidAlive(creds.pid)) continue;
			candidates.push({ file, mtimeMs: fs.statSync(file).mtimeMs, creds });
		} catch {
			// 忽略写到一半或损坏的文件
		}
	}
	if (candidates.length === 0) return undefined;
	candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
	return candidates[0].creds;
}

let discoveryCache: { at: number; creds: DesktopCredentials } | undefined;
const DISCOVERY_CACHE_MS = 3000;

/** 清空进程发现缓存（测试用） */
export function resetDesktopDiscoveryCache(): void {
	discoveryCache = undefined;
}

/**
 * 不读文件发现 Desktop 凭据：环境变量优先，否则定位 language_server 进程，
 * 从进程环境取 CSRF 令牌、从监听端口逐个探活；进程发现失败时回退读 hub 文件。
 * 结果短时缓存（3s）。
 */
export async function discoverDesktopCredentials(options?: {
	appDataDir?: string;
	dirs?: Partial<BridgeDirsConfig>;
}): Promise<DesktopCredentials | undefined> {
	const envAddress = process.env.ANTIGRAVITY_LS_ADDRESS?.trim();
	const envToken = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim();
	if (envAddress && envToken) {
		const port = Number(envAddress.split(":").pop());
		return { address: envAddress, token: envToken, port: Number.isFinite(port) ? port : 0, source: "env" };
	}

	if (discoveryCache && Date.now() - discoveryCache.at < DISCOVERY_CACHE_MS) {
		return discoveryCache.creds;
	}

	const appDataDir = options?.appDataDir ?? options?.dirs?.desktopDirName ?? "antigravity";
	const procs = parseLanguageServerProcesses(readPsOutput(), appDataDir);
	for (const proc of procs) {
		const token = parseCsrfTokenFromEnvOutput(readProcessEnv(proc.pid));
		if (!token) continue;
		const ports = readListenPorts(proc.pid);
		for (const port of ports) {
			if (!(await probeRpcPort(port, token))) continue;
			const creds: DesktopCredentials = {
				address: `127.0.0.1:${port}`,
				token,
				port,
				pid: proc.pid,
				source: `ps:${proc.pid}`,
			};
			discoveryCache = { at: Date.now(), creds };
			return creds;
		}
	}

	// 进程发现失败（如权限受限/无 ps）时回退读 Desktop 自己写的 hub 文件
	const hub = discoverDesktopHub(options?.dirs ?? { desktopDirName: appDataDir });
	if (hub) {
		discoveryCache = { at: Date.now(), creds: hub };
		return hub;
	}
	return undefined;
}

/** 解析当前 Desktop 的地址与 CSRF 令牌（进程发现优先，hub 文件兑底） */
export async function resolveDesktopCredentials(options?: {
	dirs?: Partial<BridgeDirsConfig>;
}): Promise<DesktopCredentials | undefined> {
	return discoverDesktopCredentials({ appDataDir: options?.dirs?.desktopDirName, dirs: options?.dirs });
}

// ---------------------------------------------------------------------------
// 直连 Desktop RPC
// ---------------------------------------------------------------------------

/** 直接调用 Desktop RPC（默认超时 60s；长任务可传更大 timeoutMs） */
export async function callRpc<T = Record<string, unknown>>(
	service: RpcServiceKey,
	method: string,
	body: Record<string, unknown> = {},
	options?: { dirs?: Partial<BridgeDirsConfig>; timeoutMs?: number },
): Promise<T> {
	if (!isAllowedRpcMethod(service, method)) {
		throw new DesktopRpcError(service, method, `无效的 RPC 方法名：${service}/${method}`);
	}
	const creds = await resolveDesktopCredentials(options);
	if (!creds) {
		throw new DesktopRpcError(
			service,
			method,
			"未发现正在运行的 Antigravity Desktop（无法定位 language_server 进程/端口/凭据）。请先启动 Antigravity Desktop。",
		);
	}
	const fullService = RPC_SERVICES[service];
	let res: Response;
	try {
		res = await fetch(`http://${creds.address}/${fullService}/${method}`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"Connect-Protocol-Version": "1",
				"x-antigravity-csrf-token": creds.token,
			},
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(options?.timeoutMs ?? 60_000),
		});
	} catch (err) {
		discoveryCache = undefined;
		throw new DesktopRpcError(
			service,
			method,
			`无法连接 Antigravity Desktop（${creds.address}）：${err instanceof Error ? err.message : String(err)}`,
		);
	}
	const text = await res.text();
	if (!res.ok) {
		// 401/403 可能是 Desktop 刚重启令牌已变，下次调用重新发现
		if (res.status === 401 || res.status === 403) discoveryCache = undefined;
		let detail = text.slice(0, 500);
		try {
			const parsed = JSON.parse(text) as { message?: string; error?: string };
			detail = parsed.message || parsed.error || detail;
		} catch {
			// 保留原始文本
		}
		throw new DesktopRpcError(service, method, `${service}/${method} 失败（HTTP ${res.status}）：${detail}`, res.status);
	}
	return (text ? JSON.parse(text) : {}) as T;
}

export function callConversationRpc<T = Record<string, unknown>>(
	method: ConversationRpcMethod | string,
	body: Record<string, unknown> = {},
	options?: { dirs?: Partial<BridgeDirsConfig>; timeoutMs?: number },
): Promise<T> {
	return callRpc<T>("conversation", method, body, options);
}

export function callLanguageServerRpc<T = Record<string, unknown>>(
	method: LanguageServerRpcMethod | string,
	body: Record<string, unknown> = {},
	options?: { dirs?: Partial<BridgeDirsConfig>; timeoutMs?: number },
): Promise<T> {
	return callRpc<T>("language_server", method, body, options);
}

// ---------------------------------------------------------------------------
// Remote Control（rc~<instanceId>~<rawId>）
// ---------------------------------------------------------------------------

export interface RemoteControlLocation {
	instanceId: string;
	displayName?: string;
	status?: string;
	connectionType?: string;
	lsVersion?: string;
}

/** 拼装 Remote Control 会话 ID：rc~<instanceId>~<rawId> */
export function qualifyRemoteConversationId(rawId: string, instanceId: string): string {
	return `rc~${instanceId}~${rawId}`;
}

/** 解析 Remote Control 会话 ID：rc~<instanceId>~<rawId> */
export function parseRemoteConversationId(id: string): { instanceId: string; rawId: string } | undefined {
	if (!id.startsWith("rc~")) return undefined;
	const rest = id.slice(3);
	const sep = rest.indexOf("~");
	if (sep <= 0) return undefined;
	const instanceId = rest.slice(0, sep);
	const rawId = rest.slice(sep + 1);
	if (!rawId || rawId.startsWith("rc~")) return undefined;
	return { instanceId, rawId };
}

function encodeConnectFrame(obj: unknown): Buffer {
	const json = Buffer.from(JSON.stringify(obj), "utf8");
	const header = Buffer.alloc(5);
	header[0] = 0;
	header.writeUInt32BE(json.length, 1);
	return Buffer.concat([header, json]);
}

/** Connect server-stream RPC：读取前 maxFrames 个响应帧后主动断开 */
export async function callConnectStream<T = Record<string, unknown>>(
	service: RpcServiceKey,
	method: string,
	body: Record<string, unknown> = {},
	options?: { timeoutMs?: number; maxFrames?: number },
): Promise<T[]> {
	const creds = await resolveDesktopCredentials();
	if (!creds) {
		throw new DesktopRpcError(
			service,
			method,
			"未发现正在运行的 Antigravity Desktop（无法定位 language_server 进程/端口/凭据）。请先启动 Antigravity Desktop。",
		);
	}
	const maxFrames = options?.maxFrames ?? 1;
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), options?.timeoutMs ?? 3000);
	const frames: T[] = [];
	try {
		const res = await fetch(`http://${creds.address}/${RPC_SERVICES[service]}/${method}`, {
			method: "POST",
			headers: {
				"Content-Type": "application/connect+json",
				"Connect-Protocol-Version": "1",
				"x-antigravity-csrf-token": creds.token,
			},
			body: encodeConnectFrame(body),
			signal: ctrl.signal,
		});
		if (!res.ok || !res.body) {
			const text = await res.text().catch(() => "");
			throw new DesktopRpcError(
				service,
				method,
				`${service}/${method} 失败（HTTP ${res.status}）：${text.slice(0, 300)}`,
				res.status,
			);
		}
		const reader = res.body.getReader();
		let buf = Buffer.alloc(0);
		while (frames.length < maxFrames) {
			const { done, value } = await reader.read();
			if (done) break;
			buf = Buffer.concat([buf, Buffer.from(value)]);
			while (buf.length >= 5) {
				const len = buf.readUInt32BE(1);
				if (buf.length < 5 + len) break;
				const payload = buf.subarray(5, 5 + len).toString("utf8");
				buf = buf.subarray(5 + len);
				let parsed: Record<string, unknown>;
				try {
					parsed = JSON.parse(payload) as Record<string, unknown>;
				} catch {
					continue;
				}
				const err = (parsed as { error?: { code?: string; message?: string } }).error;
				if (err) {
					throw new DesktopRpcError(service, method, `${method} 失败：${err.message ?? err.code ?? "stream error"}`);
				}
				frames.push(parsed as T);
				if (frames.length >= maxFrames) {
					await reader.cancel().catch(() => {});
					break;
				}
			}
		}
		return frames;
	} catch (err) {
		if (err instanceof DesktopRpcError) throw err;
		if (frames.length > 0 || (err as { name?: string })?.name === "AbortError") return frames;
		discoveryCache = undefined;
		throw new DesktopRpcError(
			service,
			method,
			`无法连接 Antigravity Desktop（${creds.address}）：${err instanceof Error ? err.message : String(err)}`,
		);
	} finally {
		clearTimeout(timer);
	}
}

/** 当前 Remote Control 主机列表（rc~<instanceId>~ 前缀的来源） */
export async function listRemoteControlLocations(options?: { timeoutMs?: number }): Promise<RemoteControlLocation[]> {
	try {
		const frames = await callConnectStream<{ locations?: RemoteControlLocation[] }>(
			"language_server",
			"SubscribeToRemoteControlLocations",
			{},
			{ timeoutMs: options?.timeoutMs ?? 2500, maxFrames: 1 },
		);
		const locations = frames[0]?.locations ?? [];
		return locations.filter((l) => l && typeof l.instanceId === "string" && l.instanceId);
	} catch {
		return [];
	}
}

/** 把未加前缀的 remote 会话 ID 解析为 rc~<instanceId>~<rawId>；找不到返回 undefined */
export async function resolveRemoteQualifiedId(
	rawOrQualifiedId: string,
	options?: { dirs?: Partial<BridgeDirsConfig> },
): Promise<string | undefined> {
	if (rawOrQualifiedId.startsWith("rc~")) return rawOrQualifiedId;
	const locations = await listRemoteControlLocations();
	const ordered = [
		...locations.filter((l) => /CONNECTED/.test(l.status ?? "")),
		...locations.filter((l) => !/CONNECTED/.test(l.status ?? "")),
	];
	for (const loc of ordered) {
		const qualified = qualifyRemoteConversationId(rawOrQualifiedId, loc.instanceId);
		try {
			await callLanguageServerRpc(
				"GetConversationMetadata",
				{ conversationId: qualified },
				{ dirs: options?.dirs, timeoutMs: 8000 },
			);
			return qualified;
		} catch {
			// 试下一个 remote 主机
		}
	}
	return undefined;
}

// ---------------------------------------------------------------------------
// 会话（ConversationService）
// ---------------------------------------------------------------------------

export interface RawConversation {
	id: string;
	metadata?: {
		createTime?: string;
		projectId?: string;
		environmentId?: string;
		parentConversationId?: string;
		rootConversationId?: string;
		tags?: string[];
		workspaceUris?: string[];
	};
	annotations?: {
		title?: string;
		archived?: boolean;
		pinned?: boolean;
		starred?: boolean;
		tags?: string[];
		conversationGroupId?: string;
		lastUserViewTime?: string;
	};
	state?: {
		summary?: string;
		runState?: string;
		updateTime?: string;
	};
}

export interface DesktopSessionSummary {
	conversationId: string;
	title: string;
	projectId?: string;
	projectName?: string;
	workspacePath?: string;
	stepCount?: number;
	runStatus: "running" | "idle" | "unknown";
	runState?: string;
	parentConversationId?: string;
	rootConversationId?: string;
	isSubagent: boolean;
	archived: boolean;
	pinned?: boolean;
	starred?: boolean;
	tags: string[];
	summary?: string;
	createTime?: string;
	lastModifiedAt?: string;
	lastModifiedMs: number;
	remote?: boolean;
}

function parseWorkspacePath(workspaceUris?: string[]): string | undefined {
	const first = workspaceUris?.[0];
	if (!first) return undefined;
	return first.startsWith("file://") ? decodeURIComponent(new URL(first).pathname) : first;
}

export function conversationToSession(c: RawConversation): DesktopSessionSummary {
	const tags = c.annotations?.tags?.length ? c.annotations.tags : (c.metadata?.tags ?? []);
	const workspacePath = parseWorkspacePath(c.metadata?.workspaceUris);
	const projectId = c.metadata?.projectId || undefined;
	const parent = c.metadata?.parentConversationId || undefined;
	const runState = c.state?.runState ?? "";
	const summary = c.state?.summary?.trim() || undefined;
	const title = c.annotations?.title?.trim() || summary || (parent ? "(子代理)" : "(无标题)");
	const lastModified = c.state?.updateTime || c.metadata?.createTime || "";
	const lastModifiedMs = lastModified ? Date.parse(lastModified) || 0 : 0;
	return {
		conversationId: c.id,
		title,
		projectId,
		projectName: workspacePath ? path.basename(workspacePath.replace(/\/+$/, "")) : projectId,
		workspacePath,
		runStatus: /RUNNING|CANCELLING/.test(runState) ? "running" : /IDLE/.test(runState) ? "idle" : "unknown",
		runState: runState || undefined,
		parentConversationId: parent,
		rootConversationId: c.metadata?.rootConversationId,
		isSubagent: Boolean(parent),
		archived: Boolean(c.annotations?.archived),
		pinned: c.annotations?.pinned,
		starred: c.annotations?.starred,
		tags,
		summary,
		createTime: c.metadata?.createTime,
		lastModifiedAt: lastModifiedMs > 0 ? new Date(lastModifiedMs).toISOString() : undefined,
		lastModifiedMs,
	};
}

export async function getConversation(
	conversationId: string,
	options?: { dirs?: Partial<BridgeDirsConfig> },
): Promise<RawConversation> {
	const res = await callConversationRpc<{ conversation?: RawConversation } & RawConversation>(
		"GetConversation",
		{ conversationId },
		options,
	);
	const conv = (res as { conversation?: RawConversation }).conversation ?? (res as RawConversation);
	if (!conv?.id) throw new Error(`GetConversation 返回异常（缺少会话 ${conversationId}）`);
	return conv;
}

/** 列出桌面端会话（ConversationService/ListConversations，含分页、归档、子代理与过滤） */
export async function listDesktopSessions(options?: {
	limit?: number;
	includeSubagents?: boolean;
	includeArchived?: boolean;
	project?: string;
	query?: string;
	parentConversationId?: string;
	dirs?: Partial<BridgeDirsConfig>;
}): Promise<DesktopSessionSummary[]> {
	const limit = Math.max(1, Math.min(options?.limit ?? 30, 200));
	const wantArchived = Boolean(options?.includeArchived);
	const fetched: RawConversation[] = [];
	let pageToken: string | undefined;
	const maxPages = 5;
	for (let page = 0; page < maxPages; page++) {
		const body: Record<string, unknown> = {
			pageSize: 100,
			includeArchived: wantArchived,
		};
		if (options?.parentConversationId !== undefined) body.parentConversationId = options.parentConversationId;
		if (pageToken) body.pageToken = pageToken;
		const res = await callConversationRpc<{ conversations?: RawConversation[]; nextPageToken?: string }>(
			"ListConversations",
			body,
			{ dirs: options?.dirs },
		);
		fetched.push(...(res.conversations ?? []));
		pageToken = res.nextPageToken || undefined;
		if (!pageToken) break;
	}

	// ListConversations 默认不返回子代理会话；需要时对顶层会话逐个按 parentConversationId 查
	let children: RawConversation[] = [];
	if (options?.includeSubagents && options?.parentConversationId === undefined) {
		const topIds = fetched
			.filter((c) => !c.metadata?.parentConversationId)
			.slice(0, 50)
			.map((c) => c.id);
		const childLists = await Promise.all(
			topIds.map((pid) =>
				callConversationRpc<{ conversations?: RawConversation[] }>(
					"ListConversations",
					{ pageSize: 100, includeArchived: wantArchived, parentConversationId: pid },
					{ dirs: options?.dirs },
				)
					.then((r) => r.conversations ?? [])
					.catch(() => []),
			),
		);
		children = childLists.flat();
	}

	const byId = new Map<string, RawConversation>();
	for (const c of [...fetched, ...children]) {
		if (c?.id) byId.set(c.id, c);
	}

	const project = options?.project?.trim().toLowerCase();
	const query = options?.query?.trim().toLowerCase();
	const sessions = [...byId.values()]
		.map(conversationToSession)
		.filter((s) => {
			if (!wantArchived && s.archived) return false;
			if (options?.parentConversationId !== undefined) return s.parentConversationId === options.parentConversationId;
			if (s.isSubagent && !options?.includeSubagents) return false;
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

	sessions.sort((a, b) => b.lastModifiedMs - a.lastModifiedMs);
	return sessions.slice(0, limit);
}

interface RemoteConversationMetadata {
	workspaces?: Array<{ workspaceFolderAbsoluteUri?: string }>;
	createdAt?: string;
	rootConversationId?: string;
	projectId?: string;
}

export async function getDesktopSession(
	conversationId: string,
	options?: { dirs?: Partial<BridgeDirsConfig> },
): Promise<DesktopSessionSummary | undefined> {
	const id = conversationId?.trim();
	if (!id) return undefined;
	if (!id.startsWith("rc~")) {
		try {
			const conv = await getConversation(id, options);
			return conversationToSession(conv);
		} catch (err) {
			const notFound =
				(err instanceof DesktopRpcError && err.status === 404) ||
				(err instanceof Error && /not_found|not found|不存在/i.test(err.message));
			if (!notFound) throw err;
		}
	}
	// 本地找不到：尝试 Remote Control 会话（rc~<instanceId>~<rawId>）
	const qualified = await resolveRemoteQualifiedId(id, options);
	if (!qualified) return undefined;
	try {
		const res = await callLanguageServerRpc<{ metadata?: RemoteConversationMetadata }>(
			"GetConversationMetadata",
			{ conversationId: qualified },
			{ dirs: options?.dirs, timeoutMs: 15000 },
		);
		const m = res.metadata ?? {};
		const wsUri = m.workspaces?.[0]?.workspaceFolderAbsoluteUri;
		const workspacePath = wsUri?.startsWith("file://") ? decodeURIComponent(new URL(wsUri).pathname) : undefined;
		const created = m.createdAt;
		return {
			conversationId: qualified,
			title: "(remote conversation)",
			projectId: m.projectId,
			projectName: workspacePath ? path.basename(workspacePath.replace(/\/+$/, "")) : m.projectId,
			workspacePath,
			runStatus: "unknown",
			parentConversationId: undefined,
			rootConversationId: m.rootConversationId,
			isSubagent: false,
			archived: false,
			tags: [],
			createTime: created,
			lastModifiedAt: created,
			lastModifiedMs: created ? Date.parse(created) || 0 : 0,
			remote: true,
		};
	} catch {
		return undefined;
	}
}

/** 最近活动的顶层会话（未指定 conversationId 时查询类工具的默认目标） */
export async function getMostRecentDesktopSession(
	options?: { dirs?: Partial<BridgeDirsConfig> },
): Promise<DesktopSessionSummary | undefined> {
	return (await listDesktopSessions({ limit: 1, dirs: options?.dirs }))[0];
}

export async function listProjects(options?: { dirs?: Partial<BridgeDirsConfig> }): Promise<string[]> {
	try {
		const res = await callLanguageServerRpc<{ projectIds?: string[] }>("ListProjects", {}, options);
		return res.projectIds ?? [];
	} catch {
		return [];
	}
}

/**
 * 解析新建对话所属的桌面端项目：用 LanguageServerService/ListProjects 拿到 projectId 列表后按名称/ID 匹配。
 * 没有显式 project 时不强猜（CreateConversation 会落到默认项目）。
 */
export async function resolveDesktopProject(options: {
	project?: string;
	dirs?: Partial<BridgeDirsConfig>;
}): Promise<{ projectId: string; projectName?: string; workspacePath?: string } | undefined> {
	const wanted = options.project?.trim().toLowerCase();
	if (!wanted) return undefined;
	const list = await listProjects({ dirs: options.dirs });
	const hit = list.find((p) => p.toLowerCase() === wanted) ?? list.find((p) => p.toLowerCase().includes(wanted));
	if (hit) return { projectId: hit, projectName: hit };
	const sessions = await listDesktopSessions({ limit: 200, includeSubagents: true, includeArchived: true, dirs: options.dirs });
	const project = sessions.find(
		(s) =>
			(s.projectId ?? "").toLowerCase() === wanted ||
			(s.projectName ?? "").toLowerCase() === wanted ||
			(s.workspacePath ?? "").toLowerCase().includes(wanted),
	);
	if (project?.projectId) return { projectId: project.projectId, projectName: project.projectName };
	return undefined;
}

export async function createDesktopConversation(options: {
	projectId?: string;
	title?: string;
	model?: string;
	tags?: string[];
	promptText?: string;
	dirs?: Partial<BridgeDirsConfig>;
}): Promise<RawConversation> {
	const body: Record<string, unknown> = {};
	if (options.projectId) body.projectId = options.projectId;
	if (options.title) body.title = options.title;
	if (options.model) body.model = options.model;
	if (options.tags?.length) body.tags = options.tags;
	if (options.promptText) body.prompt = [{ text: options.promptText }];
	const res = await callConversationRpc<{ conversation?: RawConversation }>("CreateConversation", body, {
		dirs: options.dirs,
	});
	if (!res.conversation?.id) throw new Error("CreateConversation 未返回会话 ID");
	return res.conversation;
}

/** 向已有会话发送一条用户消息（LanguageServerService/SendUserCascadeMessage） */
export async function sendUserMessage(
	conversationId: string,
	text: string,
	options?: { dirs?: Partial<BridgeDirsConfig> },
): Promise<void> {
	await callLanguageServerRpc(
		"SendUserCascadeMessage",
		{ cascadeId: conversationId, items: [{ text }] },
		{ dirs: options?.dirs },
	);
}

// ---------------------------------------------------------------------------
// 异步请求记录（仅 Pi 侧记录 conversationId + baseline，结果实时由 RPC 查询）
// ---------------------------------------------------------------------------

export interface PendingRequest {
	requestId: string;
	kind: "new" | "send";
	conversationId: string;
	baselineStep: number;
	prompt?: string;
	cwd: string;
	createdAt: string;
	createdAtMs: number;
	status: "dispatched" | "done" | "error" | "cancelled";
	response?: string;
	error?: string;
	cancelled?: boolean;
	completedAt?: string;
}

export function getRequestPath(requestId: string, dirsOverride?: Partial<BridgeDirsConfig>): string {
	return path.join(getRequestsDir(dirsOverride), `${requestId}.json`);
}

export function createPendingRequest(
	options: Omit<PendingRequest, "requestId" | "status" | "createdAt" | "createdAtMs"> & {
		dirs?: Partial<BridgeDirsConfig>;
	},
): PendingRequest {
	const { dirs, ...fields } = options;
	const now = Date.now();
	const req: PendingRequest = {
		...fields,
		requestId: crypto.randomUUID(),
		status: "dispatched",
		createdAt: new Date(now).toISOString(),
		createdAtMs: now,
	};
	writeJsonAtomic(getRequestPath(req.requestId, dirs), req);
	return req;
}

export function readPendingRequest(
	requestId: string,
	dirsOverride?: Partial<BridgeDirsConfig>,
): PendingRequest | undefined {
	try {
		const p = getRequestPath(requestId, dirsOverride);
		if (!fs.existsSync(p)) return undefined;
		return JSON.parse(fs.readFileSync(p, "utf8")) as PendingRequest;
	} catch {
		return undefined;
	}
}

export function updatePendingRequest(
	requestId: string,
	patch: Partial<PendingRequest>,
	dirsOverride?: Partial<BridgeDirsConfig>,
): PendingRequest | undefined {
	const cur = readPendingRequest(requestId, dirsOverride);
	if (!cur) return undefined;
	if ((cur.status === "done" || cur.status === "error" || cur.status === "cancelled") && patch.status === undefined) {
		return cur;
	}
	const next: PendingRequest = { ...cur, ...patch };
	writeJsonAtomic(getRequestPath(requestId, dirsOverride), next);
	return next;
}

export function listPendingRequests(
	limit = 30,
	dirsOverride?: Partial<BridgeDirsConfig>,
): PendingRequest[] {
	const dir = getRequestsDir(dirsOverride);
	if (!fs.existsSync(dir)) return [];
	const items: PendingRequest[] = [];
	for (const f of fs.readdirSync(dir)) {
		if (!f.endsWith(".json")) continue;
		try {
			const parsed = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as PendingRequest;
			if (parsed?.requestId) items.push(parsed);
		} catch {
			// ignore
		}
	}
	items.sort((a, b) => (b.createdAtMs ?? 0) - (a.createdAtMs ?? 0));
	return items.slice(0, limit);
}

export function clearPendingRequests(dirsOverride?: Partial<BridgeDirsConfig>): number {
	const dir = getRequestsDir(dirsOverride);
	if (!fs.existsSync(dir)) return 0;
	let count = 0;
	for (const f of fs.readdirSync(dir)) {
		if (!f.endsWith(".json")) continue;
		try {
			fs.rmSync(path.join(dir, f), { force: true });
			count++;
		} catch {
			// ignore
		}
	}
	return count;
}

/** 取消：经 RPC 停掉会话运行，并标记记录为已取消 */
export async function cancelPendingRequest(
	requestId: string,
	dirsOverride?: Partial<BridgeDirsConfig>,
): Promise<{ request?: PendingRequest; note: string }> {
	const cur = readPendingRequest(requestId, dirsOverride);
	if (!cur) return { note: "请求不存在" };
	if (cur.status === "done" || cur.status === "error" || cur.status === "cancelled") {
		return { request: cur, note: `请求已结束（${cur.status}），无需取消` };
	}
	let rpcNote = "";
	try {
		await callLanguageServerRpc(
			"ForceStopCascadeTree",
			{ conversationId: cur.conversationId },
			{ dirs: dirsOverride },
		);
		rpcNote = "已通过 RPC 请求停止该会话运行。";
	} catch (err) {
		rpcNote = `停止 RPC 调用失败：${err instanceof Error ? err.message : String(err)}`;
	}
	const updated = updatePendingRequest(
		requestId,
		{
			status: "cancelled",
			cancelled: true,
			error: "Cancelled by Pi",
			completedAt: new Date().toISOString(),
		},
		dirsOverride,
	);
	return { request: updated, note: `已取消。${rpcNote}` };
}
