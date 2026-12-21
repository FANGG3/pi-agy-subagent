import * as assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
	cancelDesktopRequest,
	clearDesktopBridgeInbox,
	enqueueDesktopRequest,
	findFinalAssistantReply,
	findMarkerStep,
	getMostRecentDesktopSession,
	listDesktopSessions,
	readDaemonStatus,
	readDesktopRequest,
	readTranscriptTail,
	writeDaemonStatus,
} from "../src/desktop-bridge.ts";
import { getStep, listArtifacts, readArtifact, readHistory, searchHistory } from "../src/history.ts";

function writeTranscript(root: string, convId: string, lines: object[]): void {
	const logDir = path.join(root, "antigravity", "brain", convId, ".system_generated", "logs");
	fs.mkdirSync(logDir, { recursive: true });
	fs.writeFileSync(path.join(logDir, "transcript_full.jsonl"), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
}

function writeAnnotation(root: string, convId: string, title: string, viewSec: number): void {
	const annDir = path.join(root, "antigravity", "annotations");
	fs.mkdirSync(annDir, { recursive: true });
	fs.writeFileSync(
		path.join(annDir, `${convId}.pbtxt`),
		`title:${JSON.stringify(title)} last_user_view_time:{seconds:${viewSec} nanos:0}\n`,
	);
}

describe("pi-agy-subagent", () => {
	it("tracks daemon status, relay marker matching, and cancellation", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-bridge-"));
		try {
			const dirs = { geminiDir: root, desktopDirName: "antigravity" };
			assert.equal(readDaemonStatus(dirs).online, false);

			const now = Date.now();
			writeDaemonStatus(
				{
					pid: process.pid,
					startedAt: new Date(now).toISOString(),
					aliveAt: new Date(now).toISOString(),
					aliveAtMs: now,
					lsOk: true,
				},
				dirs,
			);
			assert.equal(readDaemonStatus(dirs).online, true);

			const convId = crypto.randomUUID();
			const relayId = crypto.randomUUID();
			writeTranscript(root, convId, [
				{ step_index: 0, type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>\nhi\n</USER_REQUEST>" },
				{ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "hello" },
				{
					step_index: 2,
					type: "SYSTEM_MESSAGE",
					status: "DONE",
					content: `[Message] timestamp=2026-12-20T00:00:00Z sender=${relayId} content=Analyze sub_1234`,
				},
				{
					step_index: 3,
					type: "PLANNER_RESPONSE",
					status: "DONE",
					content: "",
					tool_calls: [{ name: "send_message", args: { Recipient: relayId, Message: "sub_1234 computes CRC32." } }],
				},
			]);

			const entries = readTranscriptTail(convId, dirs);
			const mStep = findMarkerStep(entries, `sender=${relayId}`, 1);
			assert.equal(mStep, 2);
			// 即使模型没有输出普通文本而是调用了 send_message，仍能确定性提取回复
			const reply = findFinalAssistantReply(entries, mStep, relayId);
			assert.equal(reply?.step, 3);
			assert.equal(reply?.text, "sub_1234 computes CRC32.");

			const req = enqueueDesktopRequest({ kind: "send", prompt: "later", conversationId: convId, cwd: "/tmp", dirs });
			assert.match(cancelDesktopRequest(req.requestId, dirs).note, /已取消/);
			assert.equal(readDesktopRequest(req.requestId, dirs)?.cancelled, true);
			assert.equal(clearDesktopBridgeInbox(dirs), 1);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("sessions, history read/search/get_step and artifacts", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-history-"));
		try {
			const dirs = { geminiDir: root, desktopDirName: "antigravity" };
			const idOld = crypto.randomUUID();
			const idCur = crypto.randomUUID();
			writeAnnotation(root, idOld, "Old Chat", 1700000100);
			writeAnnotation(root, idCur, "Active Chat", 1700000999);
			writeTranscript(root, idOld, [
				{ step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>\nfind the CRC routine\n</USER_REQUEST>" },
				{ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "CRC routine is at 0x1234." },
			]);
			writeTranscript(root, idCur, [
				{ step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>\nhello\n</USER_REQUEST>" },
				{
					step_index: 1,
					type: "PLANNER_RESPONSE",
					status: "DONE",
					content: "",
					thinking: "plan it",
					tool_calls: [{ name: "run_command", args: { CommandLine: "ls" } }],
				},
				{ step_index: 2, source: "MODEL", type: "GENERIC", content: "a.txt" },
				{ step_index: 3, type: "CHECKPOINT", content: "summary of earlier work" },
				{ step_index: 4, type: "PLANNER_RESPONSE", status: "DONE", content: "hi there" },
			]);

			const sessions = await listDesktopSessions({ dirs });
			assert.equal(sessions.length, 2);
			assert.ok(await getMostRecentDesktopSession(dirs));
			assert.equal((await listDesktopSessions({ query: "old", dirs })).length, 1);

			const r1 = await readHistory({ conversationId: idCur, dirs });
			assert.deepEqual(
				r1.steps.map((s) => s.stepIndex),
				[0, 4],
			);
			const r2 = await readHistory({ conversationId: idCur, dirs, include: ["tools", "checkpoints"] });
			assert.deepEqual(
				r2.steps.map((s) => s.stepIndex),
				[0, 1, 2, 3, 4],
			);

			const s1 = await searchHistory({ query: "crc", dirs });
			assert.equal(s1.matches.length, 2);
			assert.ok(s1.matches.every((m) => m.conversationId === idOld));

			const g = await getStep({ conversationId: idCur, stepIndex: 1, dirs });
			assert.equal(g.step?.toolCalls?.[0]?.name, "run_command");

			const scratch = path.join(root, "antigravity", "brain", idCur, "scratch");
			fs.mkdirSync(scratch, { recursive: true });
			fs.writeFileSync(path.join(scratch, "report.md"), "# Report\nok");
			const list = await listArtifacts({ conversationId: idCur, dirs });
			assert.deepEqual(
				list.files.map((f) => f.relPath),
				[path.join("scratch", "report.md")],
			);
			const art = await readArtifact({ conversationId: idCur, relPath: "scratch/report.md", dirs });
			assert.equal(art.kind, "text");
			if (art.kind === "text") assert.equal(art.text, "# Report\nok");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
