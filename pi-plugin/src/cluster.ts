import WebSocket from "ws";
import { randomUUID } from "node:crypto";
import type { Plan, PiToCluster, ClusterToPi, TaskOfferMsg, TaskGoMsg } from "./protocol.js";
import type { Config } from "./config.js";
import { runSingleTask } from "./local.js";

const HEARTBEAT_INTERVAL = 3_000;
const BACKOFF_STEPS = [1_000, 2_000, 5_000, 10_000, 30_000];
const MAX_INITIAL_ATTEMPTS = 3;

export interface ClusterConnection {
	agentId: string;
	disconnect(): void;
	send(msg: PiToCluster): void;
}

export async function connectCluster(
	config: Config,
	onMessage: (msg: ClusterToPi) => void,
): Promise<ClusterConnection> {
	const url = config.cluster_url!;
	const agentId = randomUUID();

	let ws: WebSocket | null = null;
	let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
	let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	let activeTasks = 0;
	let dead = false;
	let backoffIndex = 0;
	const messageQueue: string[] = [];
	const cancelledTasks = new Set<string>();

	function rawSend(data: string) {
		if (ws && ws.readyState === WebSocket.OPEN) {
			ws.send(data);
		} else {
			messageQueue.push(data);
		}
	}

	function send(msg: PiToCluster) {
		rawSend(JSON.stringify(msg));
	}

	function startHeartbeat() {
		heartbeatTimer = setInterval(() => {
			const load = Math.min(activeTasks / (config.concurrency || 4), 1);
			send({ type: "heartbeat", agent_id: agentId, load, ts: Date.now() });
		}, HEARTBEAT_INTERVAL);
	}

	function stopHeartbeat() {
		if (heartbeatTimer !== null) {
			clearInterval(heartbeatTimer);
			heartbeatTimer = null;
		}
	}

	function drainQueue() {
		while (messageQueue.length > 0 && ws && ws.readyState === WebSocket.OPEN) {
			ws.send(messageQueue.shift()!);
		}
	}

	function handleMessage(data: WebSocket.RawData) {
		let msg: ClusterToPi;
		try {
			msg = JSON.parse(data.toString()) as ClusterToPi;
		} catch {
			return;
		}

		if (msg.type === "task.cancel") {
			cancelledTasks.add(msg.task_id);
			activeTasks = Math.max(0, activeTasks - 1);
			onMessage(msg);
			return;
		}

		if (msg.type === "task.offer") {
			send({ type: "accept", agent_id: agentId, task_id: (msg as TaskOfferMsg).task.id });
			onMessage(msg);
			return;
		}

		if (msg.type === "task.go") {
			const task = (msg as TaskGoMsg).task;
			activeTasks++;
			onMessage(msg);

			if (cancelledTasks.has(task.id)) {
				cancelledTasks.delete(task.id);
				activeTasks = Math.max(0, activeTasks - 1);
				send({ type: "error", agent_id: agentId, task_id: task.id, reason: "task cancelled" });
				return;
			}

			runSingleTask(task, config, (taskId, status, progressMsg) => {
				if (status === "started" || status === "retrying") {
					onMessage({ type: "task.progress", task_id: taskId, message: progressMsg ?? status });
				}
			})
				.then((report) => {
					activeTasks = Math.max(0, activeTasks - 1);
					send({ type: "complete", agent_id: agentId, task_id: task.id, report });
				})
				.catch((err: unknown) => {
					activeTasks = Math.max(0, activeTasks - 1);
					const reason = err instanceof Error ? err.message : String(err);
					send({ type: "error", agent_id: agentId, task_id: task.id, reason });
				});
			return;
		}

		if (msg.type === "plan.complete" || msg.type === "plan.failed") {
			activeTasks = 0;
		}

		onMessage(msg);
	}

	function connect(): Promise<void> {
		return new Promise((resolve, reject) => {
			const socket = new WebSocket(url);
			ws = socket;

			socket.once("open", () => {
				backoffIndex = 0;
				send({ type: "register", agent_id: agentId, capabilities: config.capabilities });
				startHeartbeat();
				drainQueue();
				resolve();
			});

			socket.on("message", handleMessage);

			socket.once("close", () => {
				stopHeartbeat();
				if (!dead) {
					const delay = BACKOFF_STEPS[Math.min(backoffIndex, BACKOFF_STEPS.length - 1)];
					backoffIndex++;
					reconnectTimer = setTimeout(async () => {
						try {
							await connect();
						} catch {
							// reconnect loop continues silently
						}
					}, delay);
				}
			});

			socket.once("error", (err) => {
				socket.close();
				reject(err);
			});
		});
	}

	let lastErr: unknown;
	for (let attempt = 0; attempt < MAX_INITIAL_ATTEMPTS; attempt++) {
		try {
			await connect();
			lastErr = undefined;
			break;
		} catch (err) {
			lastErr = err;
			if (attempt < MAX_INITIAL_ATTEMPTS - 1) {
				await new Promise((r) =>
					setTimeout(r, BACKOFF_STEPS[Math.min(attempt, BACKOFF_STEPS.length - 1)]),
				);
			}
		}
	}

	if (lastErr !== undefined) {
		dead = true;
		throw lastErr;
	}

	return {
		agentId,

		disconnect() {
			dead = true;
			stopHeartbeat();
			if (reconnectTimer !== null) {
				clearTimeout(reconnectTimer);
				reconnectTimer = null;
			}
			if (ws) {
				ws.close();
				ws = null;
			}
		},

		send(msg: PiToCluster) {
			if (msg.type === "complete" || msg.type === "error" || msg.type === "decline") {
				activeTasks = Math.max(0, activeTasks - 1);
			}
			rawSend(JSON.stringify(msg));
		},
	};
}
