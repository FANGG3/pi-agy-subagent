import {
	App,
	applyDocumentTheme,
	applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod";

interface DaemonInfo {
	online: boolean;
	reason?: string;
	status?: { pid: number; startedAt: string; aliveAt: string; lsOk: boolean };
}

interface BridgeRequestItem {
	requestId: string;
	kind: "new" | "send" | "manage";
	status: "pending" | "relaying" | "dispatched" | "done" | "error";
	prompt?: string;
	conversationId?: string;
	sessionTitle?: string;
	projectName?: string;
	transcriptUri?: string;
	createdAt: string;
	completedAt?: string;
	response?: string;
	error?: string;
	progress?: { latestText?: string; lastTool?: string; steps: number };
}

interface SessionItem {
	conversationId: string;
	title: string;
	projectName?: string;
	stepCount: number;
	runStatus: "running" | "idle" | "unknown";
	lastModifiedAt?: string;
	transcriptUri?: string;
	piRequestCount: number;
}

interface DashboardData {
	version?: number;
	updatedAt: string;
	daemon: DaemonInfo;
	requests: BridgeRequestItem[];
	sessions: SessionItem[];
}

interface HistoryTurn {
	stepIndex: number;
	role: "user" | "assistant" | "pi";
	createdAt: string;
	text: string;
}

interface SessionHistoryData {
	conversationId: string;
	totalSteps: number;
	transcriptUri?: string;
	turns: HistoryTurn[];
}

const app = new App({ name: "Pi Bridge", version: "0.2.0" }, {});

let data: DashboardData | undefined;
let currentVersion = 0;
let lastDataSignature = "";
let selectedSessionId: string | null = null;
let sessionHistory: SessionHistoryData | undefined;
let loadingHistory = false;
let filterStatus: "all" | "active" | "done" = "all";
let toast = "";
let toastTimer: ReturnType<typeof setTimeout> | undefined;

function showToast(msg: string) {
	toast = msg;
	render();
	if (toastTimer) clearTimeout(toastTimer);
	toastTimer = setTimeout(() => {
		toast = "";
		render();
	}, 2600);
}

function esc(s: string): string {
	return s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

function renderSimpleMarkdown(raw: string): string {
	const escaped = esc(raw);
	return escaped
		.replace(/```[\w-]*\n([\s\S]*?)```/g, '<pre class="code-block"><code>$1</code></pre>')
		.replace(/`([^`\n]+)`/g, '<code class="inline-code">$1</code>')
		.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
		.replace(/^### (.+)$/gm, "<h4>$1</h4>")
		.replace(/^## (.+)$/gm, "<h3>$1</h3>")
		.replace(/\n/g, "<br/>");
}

function fmtTime(iso?: string): string {
	if (!iso) return "";
	try {
		const d = new Date(iso);
		return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
	} catch {
		return "";
	}
}

async function copyText(text: string, label: string) {
	try {
		await navigator.clipboard.writeText(text);
		showToast(`已复制${label}`);
	} catch {
		showToast(text);
	}
}

async function openTranscriptInSidePane(uri?: string) {
	if (!uri) {
		showToast("该会话暂无日志文件");
		return;
	}
	try {
		const res = await app.request(
			{
				method: "com.google.antigravity/toggle-aux-pane",
				params: { tabType: "fileView", uri },
			},
			z.object({ isError: z.boolean().optional() }).passthrough(),
		);
		if (res?.isError) {
			showToast("当前全屏视图不支持侧栏打开文件，已复制日志路径");
			await copyText(uri.replace(/^file:\/\//, ""), "日志路径");
		}
	} catch {
		await copyText(uri.replace(/^file:\/\//, ""), "日志路径");
	}
}

async function loadHistory(convId: string) {
	loadingHistory = true;
	render();
	try {
		const res = await app.callServerTool({
			name: "app_read_session_history",
			arguments: { conversationId: convId, limit: 30 },
		});
		const sc = (res as { structuredContent?: SessionHistoryData }).structuredContent;
		if (sc && selectedSessionId === convId) {
			sessionHistory = sc;
		}
	} catch {
		// ignore
	} finally {
		loadingHistory = false;
		render();
	}
}

async function selectSession(convId: string | null) {
	selectedSessionId = convId;
	sessionHistory = undefined;
	render();
	if (convId) {
		await loadHistory(convId);
	}
}

function computeDataSignature(d: DashboardData): string {
	return JSON.stringify({
		online: d.daemon.online,
		pid: d.daemon.status?.pid,
		requests: d.requests,
		sessions: d.sessions,
	});
}

async function refresh() {
	try {
		const res = await app.callServerTool({ name: "app_get_dashboard", arguments: {} });
		const sc = (res as { structuredContent?: DashboardData }).structuredContent;
		if (sc) {
			if (typeof sc.version === "number") currentVersion = sc.version;
			const sig = computeDataSignature(sc);
			if (sig !== lastDataSignature) {
				lastDataSignature = sig;
				data = sc;
				render();
			}
		}
	} catch {
		// ignore transient errors
	}
}

async function eventStreamLoop() {
	while (true) {
		try {
			const res = await app.callServerTool({
				name: "app_wait_update",
				arguments: { sinceVersion: currentVersion, timeoutMs: 25_000 },
			});
			const sc = (res as { structuredContent?: DashboardData & { changed?: boolean } })
				.structuredContent;
			if (sc && typeof sc.version === "number") {
				currentVersion = sc.version;
			}
			if (sc?.changed && Array.isArray(sc.requests)) {
				const sig = computeDataSignature(sc);
				if (sig !== lastDataSignature) {
					lastDataSignature = sig;
					data = sc;
					render();
					if (selectedSessionId) void loadHistory(selectedSessionId);
				}
			}
		} catch {
			await new Promise((r) => setTimeout(r, 2000));
		}
	}
}

async function clearRequests() {
	try {
		const res = await app.callServerTool({ name: "app_clear_requests", arguments: {} });
		const sc = (res as { structuredContent?: DashboardData }).structuredContent;
		if (sc) data = sc;
		showToast("已清空请求记录");
		render();
	} catch {
		// ignore
	}
}

function renderRequestPairs(reqs: BridgeRequestItem[]): string {
	if (reqs.length === 0) {
		return `<div class="empty-state">
			<div class="empty-title">暂无 Pi 派单记录</div>
			<div class="empty-sub">在 Pi 里调用 <code>agy_agent</code> 后，这里的左右对话气泡会实时同步更新。</div>
		</div>`;
	}

	return reqs
		.map((r) => {
			const isActive = r.status === "pending" || r.status === "relaying" || r.status === "dispatched";
			const kindLabel = r.kind === "new" ? "新建" : r.kind === "manage" ? "管理" : "追问";
			const convLabel = r.sessionTitle
				? `${r.projectName ? `[${r.projectName}] ` : ""}${r.sessionTitle}`
				: r.conversationId
					? r.conversationId.slice(0, 8)
					: "新对话";

			let replyHtml = "";
			if (r.status === "done") {
				replyHtml = `<div class="bubble-text">${renderSimpleMarkdown(r.response || "(无正文)")}</div>`;
			} else if (r.status === "error") {
				replyHtml = `<div class="bubble-error">${esc(r.error || "执行失败")}</div>`;
			} else {
				const stepNote =
					r.status === "pending"
						? "等待后台进程接单…"
						: r.status === "relaying"
							? "正在投递到目标对话…"
							: `执行中 · 已 ${r.progress?.steps ?? 0} 步${r.progress?.lastTool ? ` (${esc(r.progress.lastTool)})` : ""}`;
				replyHtml = `<div class="live-status"><span class="pulse"></span>${stepNote}</div>${
					r.progress?.latestText ? `<div class="bubble-preview">${esc(r.progress.latestText.slice(-300))}</div>` : ""
				}`;
			}

			return `<section class="exchange ${isActive ? "is-active" : ""}">
				<div class="exchange-meta">
					<button class="conv-jump" data-jump-session="${esc(r.conversationId || "")}" title="点击查看该会话完整上下文">
						<span class="pill-kind">${kindLabel}</span>
						<span class="conv-name">${esc(convLabel)}</span>
					</button>
					<div class="exchange-actions">
						<span class="ts">${fmtTime(r.completedAt || r.createdAt)}</span>
						${
							r.conversationId
								? `<button class="icon-btn" data-copy-link="${esc(r.conversationId)}" title="复制 conversation:// 跳转链接">链接</button>
								   <button class="icon-btn" data-open-log="${esc(r.transcriptUri || "")}" title="在侧栏打开完整日志">日志</button>`
								: ""
						}
					</div>
				</div>
				<div class="row-right">
					<div class="bubble pi-bubble">
						<div class="bubble-label">Pi</div>
						<div class="bubble-text">${esc(r.prompt || "(管理操作)")}</div>
					</div>
				</div>
				<div class="row-left">
					<div class="bubble agy-bubble">
						<div class="bubble-label">Antigravity</div>
						${replyHtml}
					</div>
				</div>
			</section>`;
		})
		.join("");
}

function renderSessionDetail(sess: SessionItem): string {
	const turns = sessionHistory?.turns ?? [];
	const turnsHtml = loadingHistory
		? `<div class="empty-state"><div class="live-status"><span class="pulse"></span>加载会话历史中…</div></div>`
		: turns.length === 0
			? `<div class="empty-state"><div class="empty-title">暂无可读记录</div></div>`
			: turns
					.map((t) => {
						const isRight = t.role === "user" || t.role === "pi";
						const label = t.role === "pi" ? "Pi 追问" : t.role === "user" ? "用户" : "Antigravity";
						return `<div class="${isRight ? "row-right" : "row-left"}">
							<div class="bubble ${t.role === "pi" ? "pi-bubble" : isRight ? "user-bubble" : "agy-bubble"}">
								<div class="bubble-label">${label} <span class="ts">#${t.stepIndex} · ${fmtTime(t.createdAt)}</span></div>
								<div class="bubble-text">${isRight ? esc(t.text) : renderSimpleMarkdown(t.text)}</div>
							</div>
						</div>`;
					})
					.join("");

	return `<div class="detail-head">
		<div class="detail-title-group">
			<button class="ghost-btn" data-back-all>← 返回全部</button>
			<div>
				<div class="detail-title">${esc(sess.title)}</div>
				<div class="detail-sub">${sess.projectName ? `[${esc(sess.projectName)}] · ` : ""}<code>${esc(sess.conversationId)}</code> · ${sess.stepCount} 步</div>
			</div>
		</div>
		<div class="detail-actions">
			<button class="ghost-btn" data-copy-id="${esc(sess.conversationId)}">复制 ID</button>
			<button class="ghost-btn" data-copy-link="${esc(sess.conversationId)}">复制链接</button>
			<button class="ghost-btn" data-open-log="${esc(sess.transcriptUri || "")}">打开日志</button>
		</div>
	</div>
	<div class="chat-stream">${turnsHtml}</div>`;
}

function render() {
	const root = document.getElementById("root");
	if (!root) return;

	// 保存当前滚动位置，避免重绘时弹回顶部
	const prevStreamScroll = root.querySelector<HTMLElement>(".chat-stream")?.scrollTop ?? 0;
	const prevSideScroll = root.querySelector<HTMLElement>(".sidebar")?.scrollTop ?? 0;

	const daemon = data?.daemon;
	const online = Boolean(daemon?.online);
	const allReqs = data?.requests ?? [];
	const sessions = data?.sessions ?? [];
	const activeCount = allReqs.filter(
		(r) => r.status === "pending" || r.status === "relaying" || r.status === "dispatched",
	).length;
	const doneCount = allReqs.filter((r) => r.status === "done").length;

	const filteredReqs = allReqs.filter((r) => {
		if (filterStatus === "active") return r.status === "pending" || r.status === "relaying" || r.status === "dispatched";
		if (filterStatus === "done") return r.status === "done" || r.status === "error";
		return true;
	});

	const selectedSess = selectedSessionId
		? sessions.find((s) => s.conversationId === selectedSessionId)
		: undefined;

	const sidebarHtml = sessions
		.map((s) => {
			const isSelected = s.conversationId === selectedSessionId;
			return `<button class="sess-item ${isSelected ? "selected" : ""}" data-select-session="${esc(s.conversationId)}">
				<div class="sess-top">
					<span class="sess-title">${esc(s.title)}</span>
					${s.runStatus === "running" ? `<span class="pulse mini-pulse"></span>` : ""}
				</div>
				<div class="sess-meta">
					${s.projectName ? `<span class="proj-tag">${esc(s.projectName)}</span>` : ""}
					<span>${s.stepCount} 步</span>
					${s.piRequestCount > 0 ? `<span class="pi-count">Pi ×${s.piRequestCount}</span>` : ""}
				</div>
			</button>`;
		})
		.join("");

	root.innerHTML = `<div class="shell">
		<header class="header">
			<div class="brand">
				<span class="status-dot ${online ? "on" : "off"}"></span>
				<h1>Pi Bridge</h1>
				<span class="status-text">${online ? `在线 · pid ${daemon?.status?.pid ?? ""}` : "后台未启动（在任意对话说「启动 Pi 桥接」）"}</span>
			</div>
			<div class="header-right">
				<div class="seg">
					<button class="seg-btn ${!selectedSessionId && filterStatus === "all" ? "active" : ""}" data-filter="all">全部 (${allReqs.length})</button>
					<button class="seg-btn ${!selectedSessionId && filterStatus === "active" ? "active" : ""}" data-filter="active">进行中 (${activeCount})</button>
					<button class="seg-btn ${!selectedSessionId && filterStatus === "done" ? "active" : ""}" data-filter="done">已完成 (${doneCount})</button>
				</div>
				<button class="ghost-btn" data-refresh>刷新</button>
				${allReqs.length > 0 ? `<button class="ghost-btn" data-clear>清空</button>` : ""}
			</div>
		</header>
		${toast ? `<div class="toast">${esc(toast)}</div>` : ""}
		<div class="body">
			<aside class="sidebar">
				<div class="side-label">桌面端会话 (${sessions.length})</div>
				<button class="sess-item ${!selectedSessionId ? "selected" : ""}" data-back-all>
					<div class="sess-top"><span class="sess-title">全部 Pi 派单流</span></div>
					<div class="sess-meta"><span>跨会话实时总览</span></div>
				</button>
				${sidebarHtml}
			</aside>
			<main class="main">
				${selectedSess ? renderSessionDetail(selectedSess) : `<div class="chat-stream">${renderRequestPairs(filteredReqs)}</div>`}
			</main>
		</div>
	</div>`;

	root.querySelectorAll<HTMLButtonElement>("[data-filter]").forEach((btn) => {
		btn.onclick = () => {
			selectedSessionId = null;
			filterStatus = (btn.dataset.filter as "all" | "active" | "done") || "all";
			render();
		};
	});
	root.querySelectorAll<HTMLButtonElement>("[data-select-session]").forEach((btn) => {
		btn.onclick = () => void selectSession(btn.dataset.selectSession || null);
	});
	root.querySelectorAll<HTMLButtonElement>("[data-jump-session]").forEach((btn) => {
		btn.onclick = () => {
			const id = btn.dataset.jumpSession;
			if (id) void selectSession(id);
		};
	});
	root.querySelectorAll<HTMLButtonElement>("[data-back-all]").forEach((btn) => {
		btn.onclick = () => void selectSession(null);
	});
	root.querySelectorAll<HTMLButtonElement>("[data-copy-id]").forEach((btn) => {
		btn.onclick = () => btn.dataset.copyId && void copyText(btn.dataset.copyId, "会话 ID");
	});
	root.querySelectorAll<HTMLButtonElement>("[data-copy-link]").forEach((btn) => {
		btn.onclick = () =>
			btn.dataset.copyLink &&
			void copyText(`conversation://${btn.dataset.copyLink}`, "跳转链接");
	});
	root.querySelectorAll<HTMLButtonElement>("[data-open-log]").forEach((btn) => {
		btn.onclick = () => void openTranscriptInSidePane(btn.dataset.openLog);
	});
	const refBtn = root.querySelector<HTMLButtonElement>("[data-refresh]");
	if (refBtn) {
		refBtn.onclick = () => {
			void refresh();
			if (selectedSessionId) void loadHistory(selectedSessionId);
		};
	}
	const clrBtn = root.querySelector<HTMLButtonElement>("[data-clear]");
	if (clrBtn) clrBtn.onclick = () => void clearRequests();

	// 恢复滚动位置
	const nextStream = root.querySelector<HTMLElement>(".chat-stream");
	if (nextStream && prevStreamScroll > 0) nextStream.scrollTop = prevStreamScroll;
	const nextSide = root.querySelector<HTMLElement>(".sidebar");
	if (nextSide && prevSideScroll > 0) nextSide.scrollTop = prevSideScroll;
}

app.ontoolresult = (result) => {
	const sc = (result as { structuredContent?: DashboardData }).structuredContent;
	if (sc && Array.isArray(sc.requests)) {
		data = sc;
		render();
	}
};

app.onhostcontextchanged = (ctx) => {
	if (ctx.theme) applyDocumentTheme(ctx.theme);
	if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function init() {
	await app.connect();
	const ctx = app.getHostContext();
	if (ctx?.theme) applyDocumentTheme(ctx.theme);
	if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
	render();
	await refresh();
	void eventStreamLoop();
}

void init();
