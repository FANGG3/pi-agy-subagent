import * as assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import {
	callRpc,
	clearPendingRequests,
	conversationToSession,
	createPendingRequest,
	discoverDesktopCredentials,
	discoverDesktopHub,
	listDesktopSessions,
	listPendingRequests,
	listProjects,
	parseCsrfTokenFromEnvOutput,
	parseHubFile,
	parseLanguageServerProcesses,
	parseListenPorts,
	parseRemoteConversationId,
	qualifyRemoteConversationId,
	readPendingRequest,
	resetDesktopDiscoveryCache,
	resolveDesktopProject,
	updatePendingRequest,
} from "../src/desktop-bridge.ts";
import { listArtifacts, readArtifact, readHistory } from "../src/history.ts";

type MockResult = { status?: number; body: unknown };

async function startMockDesktop(
	handler: (method: string, service: string, body: Record<string, unknown>, headers: http.IncomingHttpHeaders) => MockResult,
): Promise<{ port: number; close: () => Promise<void> }> {
	const server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			const raw = Buffer.concat(chunks).toString("utf8");
			const body = raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {};
			const [, service = "", method = ""] = (req.url ?? "").split("/");
			const result = handler(method, service, body, req.headers);
			const out = JSON.stringify(result.body ?? {});
			res.writeHead(result.status ?? 200, { "Content-Type": "application/json" });
			res.end(out);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("mock listen failed");
	return {
		port: address.port,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

/** 测试期间用环境变量注入凭据（跳过进程发现），返回恢复函数 */
function setEnvCreds(port: number, token = "csrf-test-token"): () => void {
	const prevAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
	const prevToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
	process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${port}`;
	process.env.ANTIGRAVITY_CSRF_TOKEN = token;
	resetDesktopDiscoveryCache();
	return () => {
		if (prevAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
		else process.env.ANTIGRAVITY_LS_ADDRESS = prevAddr;
		if (prevToken === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
		else process.env.ANTIGRAVITY_CSRF_TOKEN = prevToken;
		resetDesktopDiscoveryCache();
	};
}

describe("pi-agy-subagent", () => {
	it("parses Desktop process discovery outputs and remote control ids", async () => {
		const psOutput = [
			"  1234 /Applications/Antigravity.app/Contents/Resources/bin/language_server --standalone --override_ide_name antigravity --http_server_port 0 --app_data_dir antigravity --host_bridge_url=http://127.0.0.1:51759",
			"  2345 /Users/fangg3/.local/bin/agy language_server --standalone --app_data_dir antigravity-cli",
			"  3456 /usr/bin/something-else --app_data_dir antigravity",
		].join("\n");
		const procs = parseLanguageServerProcesses(psOutput);
		assert.deepEqual(
			procs.map((p) => p.pid),
			[1234],
		);

		assert.equal(
			parseCsrfTokenFromEnvOutput("SHELL=/bin/zsh ANTIGRAVITY_SERVER_CSRF_TOKEN=tok-123 other=1"),
			"tok-123",
		);
		assert.equal(parseCsrfTokenFromEnvOutput("PATH=/usr/bin\0ANTIGRAVITY_SERVER_CSRF_TOKEN=tok-456\0HOME=/tmp"), "tok-456");
		assert.equal(parseCsrfTokenFromEnvOutput("NO_TOKEN=1"), undefined);

		const lsofOutput = [
			"COMMAND     PID   USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME",
			"language_ 1234 fangg3    7u  IPv4 0x1      0t0       TCP 127.0.0.1:51760 (LISTEN)",
			"language_ 1234 fangg3  103u  IPv4 0x2      0t0       TCP 127.0.0.1:51785 (LISTEN)",
		].join("\n");
		assert.deepEqual(parseListenPorts(lsofOutput), [51760, 51785]);

		// Remote Control 会话 ID：rc~<instanceId>~<rawId>
		const instanceId = "90bef491-6c51-410c-a20f-6e4005ebd3b4-v2";
		const rawId = crypto.randomUUID();
		const qualified = qualifyRemoteConversationId(rawId, instanceId);
		assert.equal(qualified, `rc~${instanceId}~${rawId}`);
		assert.deepEqual(parseRemoteConversationId(qualified), { instanceId, rawId });
		assert.equal(parseRemoteConversationId(rawId), undefined);
		assert.equal(parseRemoteConversationId("rc~inst~"), undefined);
		assert.equal(parseRemoteConversationId("rc~inst~rc~nested~x"), undefined);

		// 环境变量凭据优先
		const restore = setEnvCreds(4321, "env-token");
		try {
			const creds = await discoverDesktopCredentials();
			assert.deepEqual(creds, { address: "127.0.0.1:4321", token: "env-token", port: 4321, source: "env" });
		} finally {
			restore();
		}

		// hub 文件解析
		assert.deepEqual(parseHubFile(JSON.stringify({ pid: 42, httpPort: 51462, csrfToken: "tok" }), "/x/hub_51462.json"), {
			address: "127.0.0.1:51462",
			token: "tok",
			port: 51462,
			pid: 42,
			source: "hub:hub_51462.json",
		});
		assert.equal(parseHubFile("not json"), undefined);
		assert.equal(parseHubFile(JSON.stringify({ httpPort: 0, csrfToken: "tok" })), undefined);
		assert.equal(parseHubFile(JSON.stringify({ httpPort: 51462 })), undefined);
	});

	it("falls back to hub file when process discovery finds nothing", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-hubfallback-"));
		const prevAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
		const prevToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
		delete process.env.ANTIGRAVITY_LS_ADDRESS;
		delete process.env.ANTIGRAVITY_CSRF_TOKEN;
		resetDesktopDiscoveryCache();
		let mock: Awaited<ReturnType<typeof startMockDesktop>> | undefined;
		try {
			const seenTokens: Array<string | undefined> = [];
			mock = await startMockDesktop((method, _service, _body, headers) => {
				seenTokens.push(headers["x-antigravity-csrf-token"] as string | undefined);
				return { body: { ok: true, method } };
			});
			const dirs = { geminiDir: root, desktopDirName: "antigravity-hubtest" };
			const hubDir = path.join(root, "antigravity-hubtest", "daemon");
			fs.mkdirSync(hubDir, { recursive: true });
			// 已退出进程的旧文件应被跳过
			fs.writeFileSync(
				path.join(hubDir, "hub_11111.json"),
				JSON.stringify({ pid: 999999, httpPort: 11111, csrfToken: "stale" }),
			);
			assert.equal(discoverDesktopHub(dirs), undefined);

			fs.writeFileSync(
				path.join(hubDir, `hub_${mock.port}.json`),
				JSON.stringify({ pid: process.pid, httpPort: mock.port, csrfToken: "hub-token", lsVersion: "2.42.0" }),
			);
			const creds = await discoverDesktopCredentials({ dirs });
			assert.equal(creds?.address, `127.0.0.1:${mock.port}`);
			assert.equal(creds?.token, "hub-token");
			assert.equal(creds?.source, `hub:hub_${mock.port}.json`);

			const res = await callRpc<{ ok: boolean; method: string }>("conversation", "ListConversations", {}, { dirs });
			assert.equal(res.method, "ListConversations");
			assert.equal(seenTokens[0], "hub-token");
		} finally {
			if (prevAddr !== undefined) process.env.ANTIGRAVITY_LS_ADDRESS = prevAddr;
			if (prevToken !== undefined) process.env.ANTIGRAVITY_CSRF_TOKEN = prevToken;
			resetDesktopDiscoveryCache();
			if (mock) await mock.close();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("calls Desktop RPC directly with discovered credentials", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-direct-"));
		const seen: Array<{ service: string; method: string; body: unknown; token: string | undefined }> = [];
		const mock = await startMockDesktop((method, service, body, headers) => {
			seen.push({ service, method, body, token: headers["x-antigravity-csrf-token"] as string | undefined });
			if (method === "GetConversationMetadata") return { status: 404, body: { message: "not found" } };
			if (method === "ListProjects") return { body: { projectIds: ["outside-of-project", "proj-alpha"] } };
			return { body: { ok: true, service, method } };
		});
		const restore = setEnvCreds(mock.port);
		try {
			const listed = await callRpc<{ ok: boolean; service: string }>("conversation", "ListConversations", {
				pageSize: 50,
			});
			assert.equal(listed.service, "product.v1.ConversationService");
			assert.deepEqual(seen[0], {
				service: "product.v1.ConversationService",
				method: "ListConversations",
				body: { pageSize: 50 },
				token: "csrf-test-token",
			});

			const sent = await callRpc<{ ok: boolean; service: string }>(
				"language_server",
				"SendUserCascadeMessage",
				{ cascadeId: "conv-x", items: [{ text: "hi" }] },
			);
			assert.equal(sent.service, "exa.language_server_pb.LanguageServerService");

			// 项目列表与项目匹配
			assert.deepEqual(await listProjects(), ["outside-of-project", "proj-alpha"]);
			const proj = await resolveDesktopProject({ project: "alpha" });
			assert.equal(proj?.projectId, "proj-alpha");
			assert.equal(await resolveDesktopProject({ project: "does-not-exist" }), undefined);

			// 非法方法名（含空格/路径穿越）在客户端侧直接拒绝
			await assert.rejects(() => callRpc("language_server", "../bad method", {}), /无效的 RPC 方法名/);
			// 合法但 Desktop 未知/未实现的方法会直接透传，由 Desktop 返回状态
			const forwarded = await callRpc<{ ok: boolean; method: string }>("language_server", "MadeUpMethod", {});
			assert.equal(forwarded.method, "MadeUpMethod");
			// 上游错误状态透传
			await assert.rejects(
				() => callRpc("language_server", "GetConversationMetadata", { conversationId: "x" }),
				/HTTP 404/,
			);

			// 找不到 Desktop 进程（appDataDir 不存在）时给出清晰错误
			delete process.env.ANTIGRAVITY_LS_ADDRESS;
			delete process.env.ANTIGRAVITY_CSRF_TOKEN;
			resetDesktopDiscoveryCache();
			await assert.rejects(
				() =>
					callRpc(
						"conversation",
						"ListConversations",
						{},
						{ dirs: { geminiDir: root, desktopDirName: "no-such-app-data-dir" } },
					),
				/请先启动 Antigravity Desktop/,
			);
		} finally {
			restore();
			await mock.close();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("maps conversations to sessions, filters via ListConversations, and stores pending requests", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-sess-"));
		const mock = await startMockDesktop((method, _service, body) => {
			if (method === "ListConversations") {
				if ((body as { parentConversationId?: string }).parentConversationId === "conv-1") {
					return {
						body: {
							conversations: [
								{
									id: "conv-child",
									metadata: { parentConversationId: "conv-1", projectId: "proj-a" },
									annotations: { title: "Subagent" },
									state: { runState: "RUN_STATE_IDLE", updateTime: "2026-12-21T04:30:00Z" },
								},
							],
						},
					};
				}
				return {
					body: {
						conversations: [
							{
								id: "conv-1",
								metadata: { createTime: "2026-12-21T04:00:00Z", projectId: "proj-a", tags: ["pi"] },
								annotations: { title: "Hello", starred: true },
								state: { summary: "s", runState: "RUN_STATE_RUNNING", updateTime: "2026-12-21T05:00:00Z" },
							},
							{
								id: "conv-2",
								metadata: { createTime: "2026-12-21T03:00:00Z", projectId: "proj-b" },
								annotations: { title: "Archived chat", archived: true },
								state: { runState: "RUN_STATE_IDLE", updateTime: "2026-12-21T03:30:00Z" },
							},
						],
					},
				};
			}
			return { body: {} };
		});
		const restore = setEnvCreds(mock.port);
		try {
			const session = conversationToSession({
				id: "conv-x",
				metadata: { projectId: "proj-a", tags: ["pi"] },
				annotations: { title: "T", starred: true },
				state: { runState: "RUN_STATE_RUNNING", updateTime: "2026-12-21T05:00:00Z" },
			});
			assert.equal(session.runStatus, "running");
			assert.equal(session.projectName, "proj-a");
			assert.equal(session.starred, true);
			assert.equal(session.lastModifiedAt, "2026-12-21T05:00:00.000Z");

			const defaultList = await listDesktopSessions();
			assert.deepEqual(
				defaultList.map((s) => s.conversationId),
				["conv-1"],
			);
			const all = await listDesktopSessions({ includeArchived: true });
			assert.deepEqual(
				all.map((s) => s.conversationId),
				["conv-1", "conv-2"],
			);
			const withSubagents = await listDesktopSessions({ includeArchived: true, includeSubagents: true });
			assert.deepEqual(
				withSubagents.map((s) => s.conversationId),
				["conv-1", "conv-child", "conv-2"],
			);
			const children = await listDesktopSessions({ parentConversationId: "conv-1", includeSubagents: true });
			assert.deepEqual(
				children.map((s) => s.conversationId),
				["conv-child"],
			);
			assert.equal((await listDesktopSessions({ project: "proj-b", includeArchived: true })).length, 1);

			const req = createPendingRequest({
				kind: "send",
				conversationId: "conv-1",
				baselineStep: 3,
				prompt: "hi",
				cwd: "/tmp",
				dirs: { geminiDir: root },
			});
			assert.equal(readPendingRequest(req.requestId, { geminiDir: root })?.status, "dispatched");
			updatePendingRequest(req.requestId, { status: "done", response: "pong" }, { geminiDir: root });
			assert.equal(readPendingRequest(req.requestId, { geminiDir: root })?.response, "pong");
			assert.equal(listPendingRequests(10, { geminiDir: root }).length, 1);
			assert.equal(clearPendingRequests({ geminiDir: root }), 1);
		} finally {
			restore();
			await mock.close();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("maps RPC trajectory steps to history and reads artifacts over RPC", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-hist-"));
		const dirs = { geminiDir: root, desktopDirName: "antigravity" };
		const convId = crypto.randomUUID();
		const brainDir = path.join(root, "antigravity", "brain", convId);
		const scratch = path.join(brainDir, "scratch");
		fs.mkdirSync(scratch, { recursive: true });
		fs.writeFileSync(path.join(scratch, "report.md"), "# Report\nok");

		const steps = [
			{
				type: "CORTEX_STEP_TYPE_USER_INPUT",
				status: "CORTEX_STEP_STATUS_DONE",
				metadata: { createdAt: "2026-12-21T04:00:00Z", sourceTrajectoryStepInfo: { stepIndex: 0 } },
				userInput: { items: [{ text: "find the CRC routine" }] },
			},
			{
				type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
				status: "CORTEX_STEP_STATUS_DONE",
				metadata: {
					createdAt: "2026-12-21T04:00:01Z",
					modelUsage: { model: "MODEL_PLACEHOLDER_M532" },
					sourceTrajectoryStepInfo: { stepIndex: 1 },
				},
				plannerResponse: {
					thinking: "plan it",
					toolCalls: [{ name: "read_file", argumentsJson: '{"Path":"a.c"}' }],
				},
			},
			{
				type: "CORTEX_STEP_TYPE_RUN_COMMAND",
				status: "CORTEX_STEP_STATUS_DONE",
				metadata: { createdAt: "2026-12-21T04:00:02Z", sourceTrajectoryStepInfo: { stepIndex: 2 } },
				runCommand: { commandLine: "ls", combinedOutput: { full: "a.c" }, exitCode: 0 },
			},
			{
				type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
				status: "CORTEX_STEP_STATUS_DONE",
				metadata: { createdAt: "2026-12-21T04:00:03Z", sourceTrajectoryStepInfo: { stepIndex: 3 } },
				plannerResponse: { response: "CRC routine is at 0x1234." },
			},
		];

		const mock = await startMockDesktop((method, _service, body) => {
			if (method === "GetConversationMetadata") return { body: { metadata: { createdAt: "2026-12-21T04:00:00Z" } } };
			if (method === "GetConversation") return { body: { id: convId, state: { runState: "RUN_STATE_IDLE" } } };
			if (method === "GetCascadeTrajectorySteps") return { body: { steps } };
			if (method === "ReadDir") {
				const uri = String((body as { uri?: string }).uri ?? "");
				const dir = fileURLToPath(uri);
				const entries = fs.readdirSync(dir, { withFileTypes: true }).map((e) => ({
					uri: pathToFileURL(path.join(dir, e.name)).href,
					fileType: e.isDirectory() ? "FILE_TYPE_DIRECTORY" : "FILE_TYPE_FILE",
				}));
				return { body: { entries } };
			}
			if (method === "ReadFile") {
				const uri = String((body as { uri?: string }).uri ?? "");
				const buf = fs.readFileSync(fileURLToPath(uri));
				return { body: { content: buf.toString("base64"), metadata: { sizeBytes: buf.length } } };
			}
			throw new Error(`unexpected rpc ${method}`);
		});
		const restore = setEnvCreds(mock.port);
		try {
			const history = await readHistory({
				conversationId: convId,
				include: ["tools", "thinking"],
				dirs,
			});
			assert.deepEqual(
				history.steps.map((s) => [s.stepIndex, s.kind]),
				[
					[0, "user"],
					[1, "assistant"],
					[2, "tool"],
					[3, "assistant"],
				],
			);
			const assistant = history.steps[1];
			assert.equal(assistant.thinking, "plan it");
			assert.equal(assistant.toolCalls?.[0]?.name, "read_file");
			assert.equal(assistant.model, "MODEL_PLACEHOLDER_M532");
			const tool = history.steps[2];
			assert.equal(tool.exitCode, 0);
			assert.match(tool.text, /a\.c/);

			const listed = await listArtifacts({ conversationId: convId, dirs });
			assert.deepEqual(
				listed.files.map((f) => f.relPath),
				[path.join("scratch", "report.md")],
			);
			const art = await readArtifact({ conversationId: convId, relPath: "scratch/report.md", dirs });
			assert.equal(art.kind, "text");
			if (art.kind === "text") assert.equal(art.text, "# Report\nok");
		} finally {
			restore();
			await mock.close();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
