import { once } from "node:events";
import { chmodSync, lstatSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RenderControlServer } from "../src/modes/interactive/render-control-server.ts";

interface ResponseMessage {
	id: string | null;
	result?: { suspended: boolean };
	error?: { message: string };
}

const tempDirectories: string[] = [];
const servers: RenderControlServer[] = [];
const foreignServers: Server[] = [];

function createSocketPath(): string {
	const directory = mkdtempSync(join("/tmp", "pi-render-control-"));
	tempDirectories.push(directory);
	return join(directory, "control.sock");
}

async function listen(server: Server, socketPath: string): Promise<void> {
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(socketPath, resolve);
	});
}

async function connect(socketPath: string): Promise<Socket> {
	const socket = createConnection(socketPath);
	await once(socket, "connect");
	return socket;
}

async function send(socket: Socket, value: unknown): Promise<ResponseMessage> {
	const response = once(socket, "data");
	socket.write(`${typeof value === "string" ? value : JSON.stringify(value)}\n`);
	const [data] = (await response) as [Buffer];
	return JSON.parse(data.toString("utf8")) as ResponseMessage;
}

function request(id: string, token: string, suspended: boolean): object {
	return {
		version: 1,
		id,
		token,
		method: "render.setSuspended",
		params: { suspended },
	};
}

afterEach(async () => {
	for (const server of servers.splice(0)) await server.close();
	for (const server of foreignServers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
	for (const directory of tempDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("RenderControlServer", () => {
	it("controls rendering over a persistent 0600 Unix socket", async () => {
		const socketPath = createSocketPath();
		let suspended = false;
		const server = new RenderControlServer(socketPath, "secret", (value) => {
			suspended = value;
		});
		servers.push(server);
		await server.start();

		expect(lstatSync(socketPath).mode & 0o777).toBe(0o600);
		const socket = await connect(socketPath);
		expect(await send(socket, request("one", "secret", true))).toEqual({
			version: 1,
			id: "one",
			result: { suspended: true },
		});
		expect(suspended).toBe(true);
		expect(await send(socket, request("two", "secret", false))).toEqual({
			version: 1,
			id: "two",
			result: { suspended: false },
		});
		expect(suspended).toBe(false);
		socket.destroy();
	});

	it("automatically resumes after the last suspension lease disconnects", async () => {
		const socketPath = createSocketPath();
		const states: boolean[] = [];
		const server = new RenderControlServer(socketPath, "secret", (value) => states.push(value));
		servers.push(server);
		await server.start();
		const first = await connect(socketPath);
		const second = await connect(socketPath);

		await send(first, request("one", "secret", true));
		await send(second, request("two", "secret", true));
		first.destroy();
		await once(first, "close");
		expect(states).toEqual([true]);
		second.destroy();
		await once(second, "close");
		expect(states).toEqual([true, false]);
	});

	it("rejects malformed, oversized, and wrong-token requests without suspending", async () => {
		const socketPath = createSocketPath();
		const states: boolean[] = [];
		const server = new RenderControlServer(socketPath, "secret", (value) => states.push(value));
		servers.push(server);
		await server.start();

		const socket = await connect(socketPath);
		expect((await send(socket, "not json")).error?.message).toBe("invalid JSON");
		expect((await send(socket, request("wrong", "not-secret", true))).error?.message).toBe("unauthorized");
		expect(
			(await send(socket, { version: 1, id: "bad", token: "secret", method: "other", params: {} })).error,
		).toBeDefined();
		expect(states).toEqual([]);

		const oversized = await connect(socketPath);
		const response = once(oversized, "data");
		oversized.write(`${"x".repeat(8193)}\n`);
		const [data] = (await response) as [Buffer];
		expect((JSON.parse(data.toString("utf8")) as ResponseMessage).error?.message).toBe("request too large");
		expect(states).toEqual([]);
		socket.destroy();
		oversized.destroy();
	});

	it("does not replace a live socket", async () => {
		const socketPath = createSocketPath();
		const foreign = createServer();
		foreignServers.push(foreign);
		await listen(foreign, socketPath);
		const server = new RenderControlServer(socketPath, "secret", () => {});
		servers.push(server);

		await expect(server.start()).rejects.toThrow("already in use");
		const client = await connect(socketPath);
		client.destroy();
	});

	it("does not replace a non-socket path", async () => {
		const socketPath = createSocketPath();
		writeFileSync(socketPath, "keep");
		chmodSync(socketPath, 0o600);
		const server = new RenderControlServer(socketPath, "secret", () => {});
		servers.push(server);
		await expect(server.start()).rejects.toThrow("not a socket");
		expect(lstatSync(socketPath).isFile()).toBe(true);
	});
});
