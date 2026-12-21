/**
 * Pi ↔ Antigravity Desktop 后台桥接进程。
 *
 * 只能由桌面端对话里运行的命令启动：官方文档规定 ConversationService 的地址和 CSRF 令牌
 * （ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN）只提供给桌面端智能体执行的命令。
 *
 * 处理 ~/.gemini/pi-bridge/inbox/ 里的请求：
 * - new    → ConversationService.CreateConversation 新建对话
 * - send   → 新建一个轻量中继对话，由它调用 send_message 把消息送进目标对话
 * - manage → ConversationService.UpdateConversation 改标题/归档/置顶等
 * 然后只读监听目标对话 transcript，回复完成且对话空闲后回写结果。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import {
	type DaemonStatus,
	type DesktopBridgeRequest,
	RELAY_TITLE_PREFIX,
	findFinalAssistantReply,
	findMarkerStep,
	getDaemonPidPath,
	getInboxDir,
	getPayloadDir,
	getTranscriptPath,
	isPidAlive,
	lastStepIndex,
	listDesktopBridgeRequests,
	readDesktopRequest,
	readTranscriptTail,
	updateDesktopRequest,
	writeDaemonStatus,
} from "./desktop-bridge.ts";

const IDLE_HEARTBEAT_MS = 4_000;
const ACTIVE_FALLBACK_MS = 2_000;
const HEALTH_CHECK_MS = 15_000;
const LS_FAIL_EXIT_MS = 90_000;
const RELAY_TIMEOUT_MS = 120_000;
const RELAY_MAX_ATTEMPTS = 2;
const REPLY_STABLE_FALLBACK_MS = 20_000;
const INLINE_PROMPT_MAX = 3000;
const RELAY_MODEL = process.env.PI_BRIDGE_RELAY_MODEL || "flash_lite";

class RpcError extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

class ConversationService {
	private readonly address: string;
	private readonly token: string;
	constructor(address: string, token: string) {
		this.address = address;
		this.token = token;
	}

	async call<T = Record<string, unknown>>(method: string, body: unknown): Promise<T> {
		const res = await fetch(`http://${this.address}/product.v1.ConversationService/${method}`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"Connect-Protocol-Version": "1",
				"x-antigravity-csrf-token": this.token,
			},
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(20_000),
		});
		const text = await res.text();
		if (!res.ok) throw new RpcError(res.status, `${method} HTTP ${res.status}: ${text.slice(0, 300)}`);
		return (text ? JSON.parse(text) : {}) as T;
	}
}

interface ConversationResp {
	id: string;
	metadata?: { projectId?: string };
	annotations?: { title?: string };
	state?: { runState?: string; summary?: string };
}

function log(msg: string): void {
	process.stdout.write(`[${new Date().toISOString()}] ${msg}\n`);
}

function buildPayload(req: DesktopBridgeRequest): string {
	const prompt = req.prompt ?? "";
	if (prompt.length > INLINE_PROMPT_MAX) {
		const dir = getPayloadDir();
		fs.mkdirSync(dir, { recursive: true });
		const file = path.join(dir, `${req.requestId}.md`);
		fs.writeFileSync(file, prompt, "utf8");
		return `完整请求较长，已保存在文件：${file}\n请先读取该文件，再按其中内容处理。`;
	}
	return prompt;
}

function buildRelayPrompt(targetId: string, payload: string): string {
	return [
		"你是一个消息中继，只做一件事：",
		`立即调用一次 send_message 工具，Recipient 为 ${targetId}，Message 为下方 <<<MESSAGE 与 MESSAGE>>> 之间的全部文字（逐字原样复制，不增删任何字符）。`,
		'调用完成后只回复 "SENT"，不要做任何其他事情，不要调用其他工具。',
		"",
		"<<<MESSAGE",
		payload,
		"MESSAGE>>>",
	].join("\n");
}

export async function main(): Promise<void> {
	const address = process.env.ANTIGRAVITY_LS_ADDRESS?.trim();
	const token = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim();
	if (!address || !token) {
		console.error(
			"缺少 ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN：这个进程必须从 Antigravity 桌面端对话里运行的命令启动。",
		);
		process.exit(2);
	}

	// 单实例
	const pidPath = getDaemonPidPath();
	fs.mkdirSync(path.dirname(pidPath), { recursive: true });
	try {
		const oldPid = Number(fs.readFileSync(pidPath, "utf8").trim());
		if (oldPid && oldPid !== process.pid && isPidAlive(oldPid)) {
			log(`已有实例在运行（pid ${oldPid}），退出。`);
			process.exit(0);
		}
	} catch {
		// 无旧 pid
	}
	fs.writeFileSync(pidPath, String(process.pid));

	const svc = new ConversationService(address, token);
	const startedAt = new Date().toISOString();
	let lsOk = false;
	let lastError: string | undefined;
	let lsFailSinceMs: number | undefined;
	let lastHealthMs = 0;
	let stopping = false;

	const heartbeat = () => {
		const now = Date.now();
		const status: DaemonStatus = {
			pid: process.pid,
			startedAt,
			aliveAt: new Date(now).toISOString(),
			aliveAtMs: now,
			lsOk,
			lastError,
		};
		writeDaemonStatus(status);
	};

	const markLs = (ok: boolean, err?: unknown) => {
		if (ok) {
			lsOk = true;
			lastError = undefined;
			lsFailSinceMs = undefined;
			return;
		}
		const msg = err instanceof Error ? err.message : String(err);
		// 只有连接/鉴权类错误才视为桌面端不可用
		const fatal = !(err instanceof RpcError) || err.status === 401 || err.status === 403;
		if (!fatal) return;
		lsOk = false;
		lastError = msg.slice(0, 200);
		lsFailSinceMs ??= Date.now();
	};

	const call = async <T>(method: string, body: unknown): Promise<T> => {
		try {
			const r = await svc.call<T>(method, body);
			markLs(true);
			return r;
		} catch (err) {
			markLs(false, err);
			throw err;
		}
	};

	const shutdown = () => {
		stopping = true;
		try {
			if (fs.readFileSync(pidPath, "utf8").trim() === String(process.pid)) fs.rmSync(pidPath, { force: true });
		} catch {
			// ignore
		}
		process.exit(0);
	};
	process.on("SIGTERM", shutdown);
	process.on("SIGINT", shutdown);

	const getConversation = (id: string) => call<ConversationResp>("GetConversation", { conversationId: id });

	const deleteRelayQuietly = async (id?: string) => {
		if (!id) return;
		try {
			await call("DeleteConversation", { conversationId: id });
		} catch {
			try {
				await call("UpdateConversation", { conversationId: id, annotations: { archived: true } });
			} catch {
				// ignore
			}
		}
	};

	const fail = async (req: DesktopBridgeRequest, error: string) => {
		updateDesktopRequest(req.requestId, { status: "error", error, completedAt: new Date().toISOString() });
		await deleteRelayQuietly(req.relayConversationId);
		log(`请求 ${req.requestId.slice(0, 8)} 失败：${error}`);
	};

	const startRelay = async (req: DesktopBridgeRequest, targetProjectId?: string) => {
		const payload = buildPayload(req);
		const relay = await call<{ conversation: ConversationResp }>("CreateConversation", {
			...(targetProjectId ? { projectId: targetProjectId } : {}),
			title: `${RELAY_TITLE_PREFIX} → ${req.conversationId?.slice(0, 8)}`,
			tags: ["pi", "pi-relay"],
			model: RELAY_MODEL,
			prompt: [{ text: buildRelayPrompt(req.conversationId ?? "", payload) }],
		});
		updateDesktopRequest(req.requestId, {
			status: "relaying",
			marker: `sender=${relay.conversation.id}`,
			relayConversationId: relay.conversation.id,
			relayStartedAtMs: Date.now(),
			relayAttempts: (req.relayAttempts ?? 0) + 1,
		});
	};

	const processRequest = async (req: DesktopBridgeRequest) => {
		// ---------------- pending ----------------
		if (req.status === "pending") {
			if (req.kind === "manage") {
				if (!req.conversationId) return fail(req, "manage 缺少 conversationId");
				const res = await call<ConversationResp>("UpdateConversation", {
					conversationId: req.conversationId,
					annotations: req.annotations ?? {},
				});
				updateDesktopRequest(req.requestId, {
					status: "done",
					response: `已更新：${JSON.stringify(res.annotations ?? {})}`,
					completedAt: new Date().toISOString(),
				});
				return;
			}

			if (req.kind === "new") {
				const rawPrompt = req.prompt ?? "";
				const formattedPrompt = `[Pi] ${rawPrompt}`;
				const res = await call<{ conversation: ConversationResp }>("CreateConversation", {
					...(req.projectId ? { projectId: req.projectId } : {}),
					...(req.model ? { model: req.model } : {}),
					title: req.title || `[Pi] ${rawPrompt.replace(/\s+/g, " ").slice(0, 40)}`,
					tags: ["pi"],
					prompt: [{ text: formattedPrompt }],
				});
				const now = Date.now();
				updateDesktopRequest(req.requestId, {
					status: "dispatched",
					conversationId: res.conversation.id,
					matchedStep: -1,
					dispatchedAt: new Date(now).toISOString(),
					dispatchedAtMs: now,
				});
				log(`新建对话 ${res.conversation.id} ← ${req.requestId.slice(0, 8)}`);
				return;
			}

			// send：先确认目标对话存在，记录当前最后一步作为基线
			if (!req.conversationId) return fail(req, "send 缺少 conversationId");
			let target: ConversationResp;
			try {
				target = await getConversation(req.conversationId);
			} catch (err) {
				if (err instanceof RpcError && err.status < 500) return fail(req, `目标对话不存在或不可访问：${err.message}`);
				throw err;
			}
			updateDesktopRequest(req.requestId, {
				baselineStep: lastStepIndex(readTranscriptTail(req.conversationId)),
			});
			const fresh = readDesktopRequest(req.requestId);
			if (fresh) await startRelay(fresh, target.metadata?.projectId);
			log(`中继投递 ${req.requestId.slice(0, 8)} → ${req.conversationId}`);
			return;
		}

		// ---------------- relaying ----------------
		if (req.status === "relaying") {
			const entries = readTranscriptTail(req.conversationId ?? "");
			const step = findMarkerStep(entries, req.marker ?? "", req.baselineStep ?? -1);
			if (step !== undefined) {
				const now = Date.now();
				updateDesktopRequest(req.requestId, {
					status: "dispatched",
					matchedStep: step,
					dispatchedAt: new Date(now).toISOString(),
					dispatchedAtMs: now,
				});
				await deleteRelayQuietly(req.relayConversationId);
				log(`已送达 ${req.conversationId} #${step} ← ${req.requestId.slice(0, 8)}（中继已删除）`);
				return;
			}
			if (Date.now() - (req.relayStartedAtMs ?? 0) < RELAY_TIMEOUT_MS) return;
			let relayIdle = true;
			try {
				relayIdle = !/RUNNING/.test((await getConversation(req.relayConversationId ?? "")).state?.runState ?? "");
			} catch {
				// 中继对话不见了，按空闲处理
			}
			if (!relayIdle) return;
			await deleteRelayQuietly(req.relayConversationId);
			if ((req.relayAttempts ?? 0) >= RELAY_MAX_ATTEMPTS) {
				return fail(req, "多次投递都没有送达目标对话");
			}
			log(`投递超时，重试 ${req.requestId.slice(0, 8)}`);
			const target = await getConversation(req.conversationId ?? "");
			await startRelay(req, target.metadata?.projectId);
			return;
		}

		// ---------------- dispatched ----------------
		if (req.status === "dispatched") {
			const entries = readTranscriptTail(req.conversationId ?? "");
			const reply = findFinalAssistantReply(entries, req.matchedStep ?? -1, req.relayConversationId);
			if (!reply) return;
			const now = Date.now();
			const sameCandidate = req.candidateReplyStep === reply.step;
			const stable =
				sameCandidate && req.candidateSinceMs !== undefined && now - req.candidateSinceMs >= REPLY_STABLE_FALLBACK_MS;
			const running = /RUNNING/.test((await getConversation(req.conversationId ?? "")).state?.runState ?? "");
			if (!running || stable) {
				updateDesktopRequest(req.requestId, {
					status: "done",
					response: reply.text,
					completedAt: new Date(now).toISOString(),
				});
				log(`完成 ${req.requestId.slice(0, 8)}（${req.conversationId}）`);
			} else if (!sameCandidate) {
				updateDesktopRequest(req.requestId, { candidateReplyStep: reply.step, candidateSinceMs: now });
			}
		}
	};

	// 事件驱动唤醒：监听 inbox/ 及活跃会话日志目录，文件一变动立即唤醒主循环
	const inboxDir = getInboxDir();
	fs.mkdirSync(inboxDir, { recursive: true });
	let wakeResolver: (() => void) | undefined;
	const triggerWake = () => {
		const fn = wakeResolver;
		wakeResolver = undefined;
		fn?.();
	};

	const persistentWatchers: fs.FSWatcher[] = [];
	try {
		const iw = fs.watch(inboxDir, () => triggerWake());
		iw.on("error", () => {});
		persistentWatchers.push(iw);
	} catch {
		// 降级到保底超时
	}

	const convWatchers = new Map<string, fs.FSWatcher>();
	const syncConvWatchers = (activeReqs: readonly DesktopBridgeRequest[]) => {
		const needed = new Set<string>();
		for (const r of activeReqs) {
			if (!r.conversationId) continue;
			const tp = getTranscriptPath(r.conversationId);
			if (tp) needed.add(path.dirname(tp));
		}
		for (const [dir, w] of convWatchers) {
			if (!needed.has(dir)) {
				try {
					w.close();
				} catch {
					// ignore
				}
				convWatchers.delete(dir);
			}
		}
		for (const dir of needed) {
			if (convWatchers.has(dir)) continue;
			try {
				const w = fs.watch(dir, () => triggerWake());
				w.on("error", () => {});
				convWatchers.set(dir, w);
			} catch {
				// ignore
			}
		}
	};

	const waitUntilEventOrTimeout = (ms: number) =>
		new Promise<void>((resolve) => {
			let settled = false;
			const done = () => {
				if (settled) return;
				settled = true;
				clearTimeout(t);
				if (wakeResolver === done) wakeResolver = undefined;
				resolve();
			};
			wakeResolver = done;
			const t = setTimeout(done, ms);
		});

	// 启动时先验证一次
	try {
		await call("ListConversations", { pageSize: 1 });
		log(`已连接桌面端（pid ${process.pid}，事件驱动模式）`);
	} catch (err) {
		log(`连接桌面端失败：${err instanceof Error ? err.message : String(err)}`);
	}

	while (!stopping) {
		heartbeat();
		const active = listDesktopBridgeRequests(100).filter(
			(r) => r.status === "pending" || r.status === "relaying" || r.status === "dispatched",
		);
		active.sort((a, b) => a.createdAtMs - b.createdAtMs);
		for (const req of active) {
			try {
				await processRequest(req);
			} catch (err) {
				log(`处理 ${req.requestId.slice(0, 8)} 出错（下轮重试）：${err instanceof Error ? err.message : String(err)}`);
			}
		}

		const remaining = listDesktopBridgeRequests(100).filter(
			(r) => r.status === "pending" || r.status === "relaying" || r.status === "dispatched",
		);
		syncConvWatchers(remaining);

		const now = Date.now();
		if (remaining.length === 0 && now - lastHealthMs > HEALTH_CHECK_MS) {
			lastHealthMs = now;
			try {
				await call("ListConversations", { pageSize: 1 });
			} catch {
				// markLs 已记录
			}
		}
		if (lsFailSinceMs !== undefined && now - lsFailSinceMs > LS_FAIL_EXIT_MS) {
			heartbeat();
			log(`桌面端持续不可用超过 ${LS_FAIL_EXIT_MS / 1000}s（${lastError}），令牌可能已失效，退出。`);
			shutdown();
		}
		await waitUntilEventOrTimeout(remaining.length > 0 ? ACTIVE_FALLBACK_MS : IDLE_HEARTBEAT_MS);
	}
}
