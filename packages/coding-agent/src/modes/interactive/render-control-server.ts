import { timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { dirname, isAbsolute } from "node:path";

const MAX_REQUEST_BYTES = 8 * 1024;

interface ClientState {
	socket: Socket;
	buffer: Buffer;
	suspendsRendering: boolean;
}

interface ControlRequest {
	version: number;
	id: string;
	token: string;
	method: string;
	params: { suspended: boolean };
}

export class RenderControlServer {
	private readonly socketPath: string;
	private readonly token: string;
	private readonly setSuspended: (suspended: boolean) => void;
	private readonly clients = new Set<ClientState>();
	private server: Server | undefined;
	private socketIdentity: { device: number; inode: number } | undefined;
	private suspended = false;
	private readonly exitCleanup = (): void => this.removeSocketFile();

	constructor(socketPath: string, token: string, setSuspended: (suspended: boolean) => void) {
		this.socketPath = socketPath;
		this.token = token;
		this.setSuspended = setSuspended;
	}

	async start(): Promise<void> {
		if (this.server) return;
		if (!isAbsolute(this.socketPath)) throw new Error("render control socket path must be absolute");
		mkdirSync(dirname(this.socketPath), { recursive: true, mode: 0o700 });
		chmodSync(dirname(this.socketPath), 0o700);
		if (existsSync(this.socketPath)) {
			const existing = lstatSync(this.socketPath);
			if (!existing.isSocket()) throw new Error("render control path exists and is not a socket");
			if (await this.socketAcceptsConnections()) throw new Error("render control socket is already in use");
			const current = lstatSync(this.socketPath);
			if (current.dev !== existing.dev || current.ino !== existing.ino) {
				throw new Error("render control socket changed during startup");
			}
			unlinkSync(this.socketPath);
		}

		const server = createServer((socket) => this.accept(socket));
		this.server = server;
		await new Promise<void>((resolve, reject) => {
			const onError = (error: Error) => {
				server.off("listening", onListening);
				reject(error);
			};
			const onListening = () => {
				server.off("error", onError);
				resolve();
			};
			server.once("error", onError);
			server.once("listening", onListening);
			server.listen(this.socketPath);
		});
		chmodSync(this.socketPath, 0o600);
		const identity = lstatSync(this.socketPath);
		this.socketIdentity = { device: identity.dev, inode: identity.ino };
		process.once("exit", this.exitCleanup);
	}

	async close(): Promise<void> {
		const server = this.server;
		this.server = undefined;
		process.off("exit", this.exitCleanup);
		for (const client of this.clients) client.socket.destroy();
		this.clients.clear();
		this.applySuspended(false);
		if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
		this.removeSocketFile();
	}

	private accept(socket: Socket): void {
		const client: ClientState = { socket, buffer: Buffer.alloc(0), suspendsRendering: false };
		this.clients.add(client);
		socket.on("data", (chunk: Buffer) => this.receive(client, chunk));
		const disconnect = () => this.disconnect(client);
		socket.once("close", disconnect);
		socket.once("error", () => socket.destroy());
	}

	private receive(client: ClientState, chunk: Buffer): void {
		client.buffer = Buffer.concat([client.buffer, chunk]);
		while (true) {
			const newline = client.buffer.indexOf(0x0a);
			if (newline === -1) {
				if (client.buffer.length > MAX_REQUEST_BYTES) {
					this.sendError(client.socket, null, "request too large");
					client.buffer = Buffer.alloc(0);
				}
				return;
			}
			const line = client.buffer.subarray(0, newline);
			client.buffer = client.buffer.subarray(newline + 1);
			if (line.length > MAX_REQUEST_BYTES) {
				this.sendError(client.socket, null, "request too large");
				continue;
			}
			this.handleLine(client, line.toString("utf8"));
		}
	}

	private handleLine(client: ClientState, line: string): void {
		let value: unknown;
		try {
			value = JSON.parse(line);
		} catch {
			this.sendError(client.socket, null, "invalid JSON");
			return;
		}
		const id = this.requestId(value);
		if (!this.isAuthorizedRequest(value)) {
			this.sendError(client.socket, id, this.hasValidToken(value) ? "invalid request" : "unauthorized");
			return;
		}
		const request = value;
		client.suspendsRendering = request.params.suspended;
		this.recomputeSuspension();
		this.send(client.socket, {
			version: 1,
			id: request.id,
			result: { suspended: this.suspended },
		});
	}

	private requestId(value: unknown): string | null {
		if (typeof value !== "object" || value === null || !("id" in value)) return null;
		return typeof value.id === "string" ? value.id : null;
	}

	private hasValidToken(value: unknown): boolean {
		if (typeof value !== "object" || value === null || !("token" in value) || typeof value.token !== "string") {
			return false;
		}
		const actual = Buffer.from(value.token);
		const expected = Buffer.from(this.token);
		return actual.length === expected.length && timingSafeEqual(actual, expected);
	}

	private isAuthorizedRequest(value: unknown): value is ControlRequest {
		if (!this.hasValidToken(value) || typeof value !== "object" || value === null) return false;
		if (!("version" in value) || value.version !== 1) return false;
		if (!("id" in value) || typeof value.id !== "string") return false;
		if (!("method" in value) || value.method !== "render.setSuspended") return false;
		if (!("params" in value) || typeof value.params !== "object" || value.params === null) return false;
		return "suspended" in value.params && typeof value.params.suspended === "boolean";
	}

	private disconnect(client: ClientState): void {
		if (!this.clients.delete(client)) return;
		this.recomputeSuspension();
	}

	private recomputeSuspension(): void {
		this.applySuspended([...this.clients].some((client) => client.suspendsRendering));
	}

	private applySuspended(suspended: boolean): void {
		if (this.suspended === suspended) return;
		this.suspended = suspended;
		this.setSuspended(suspended);
	}

	private sendError(socket: Socket, id: string | null, message: string): void {
		this.send(socket, { version: 1, id, error: { message } });
	}

	private send(socket: Socket, value: object): void {
		if (!socket.destroyed) socket.write(`${JSON.stringify(value)}\n`);
	}

	private async socketAcceptsConnections(): Promise<boolean> {
		return new Promise<boolean>((resolve) => {
			const socket = createConnection(this.socketPath);
			let settled = false;
			const finish = (active: boolean) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				socket.destroy();
				resolve(active);
			};
			const timer = setTimeout(() => finish(false), 100);
			socket.once("connect", () => finish(true));
			socket.once("error", () => finish(false));
		});
	}

	private removeSocketFile(): void {
		const expected = this.socketIdentity;
		this.socketIdentity = undefined;
		if (!expected) return;
		try {
			const current = lstatSync(this.socketPath);
			if (current.isSocket() && current.dev === expected.device && current.ino === expected.inode) {
				unlinkSync(this.socketPath);
			}
		} catch {}
	}
}
