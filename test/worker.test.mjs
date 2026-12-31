import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

// Load the actual entry point with in-memory Workers sockets and 101 responses.
let dial;
globalThis.testConnect = target => dial(target);
registerHooks({
	resolve(specifier, context, next) {
		if (specifier !== "cloudflare:sockets") return next(specifier, context);
		return { shortCircuit: true, url: "data:text/javascript,export const connect = globalThis.testConnect" };
	},
});
const worker = (await import("../src/index.js")).default;
const NativeResponse = Response;
globalThis.Response = class extends NativeResponse {
	constructor(body, options) {
		if (options?.status === 101) return options.webSocket;
		super(body, options);
	}
};
globalThis.WebSocketPair = class {
	constructor() {
		const ws = new EventTarget();
		ws.accept = () => {};
		ws.sent = [];
		ws.send = data => ws.sent.push(data);
		ws.close = (code, reason) => { ws.closed = { code, reason }; };
		this[0] = this[1] = ws;
	}
};

const turn = () => new Promise(resolve => setImmediate(resolve));
const env = { DEFAULT_HOST: "home.example", TRACKER_HOST: "tracker.example" };
function setup() {
	const state = { writes: [], calls: [] };
	dial = target => {
		state.calls.push(target);
		return {
			opened: Promise.resolve(),
			writable: new WritableStream({ write(bytes) { state.writes.push(bytes); } }),
			readable: new ReadableStream({ start(controller) { state.tcp = controller; } }),
			close: async () => { state.tcp.close(); state.closed = true; },
		};
	};
	state.open = (query = "") => worker.fetch(new Request("https://site.example/?" + query, {
		headers: { Upgrade: "websocket" },
	}), env, { waitUntil(promise) { state.done = promise; } });
	return state;
}

test("Tracker sends the validated listing without waiting for guest data", async () => {
	const f = setup();
	const pending = f.open("host=tracker.example&port=5498");
	await turn();
	const hello = [72, 84, 82, 75, 0, 1];
	const listing = Uint8Array.of(...hello, 0, 1, 0, 4, 0, 0, 0, 0);
	f.tcp.enqueue(listing);
	const ws = await pending;
	assert.deepEqual(f.calls, [{ hostname: "tracker.example", port: 5498 }]);
	assert.deepEqual(f.writes, [Uint8Array.from(hello)]);
	assert.deepEqual(ws.sent, [listing]);
	assert.equal(ws.closed.code, 1000);
});

test("denied destinations never open a relay", async () => {
	const f = setup();
	assert.equal((await f.open("host=unlisted.example")).status, 403);
	assert.equal((await f.open("host=127.0.0.1")).status, 403);
	assert.equal(f.calls.length, 0);
	const pending = f.open("host=8.9.10.11");
	await turn();
	f.tcp.enqueue(Uint8Array.of(72, 84, 82, 75, 0, 1, 0, 1, 0, 4, 0, 0, 0, 0));
	assert.equal((await pending).status, 403);
	assert.deepEqual(f.calls, [{ hostname: "tracker.example", port: 5498 }]);
});

test("transparent relay shuts down both ends at 30 minutes", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const f = setup();
	const ws = await f.open();
	ws.dispatchEvent(new MessageEvent("message", { data: new Blob(["a"]) }));
	ws.dispatchEvent(new MessageEvent("message", { data: Uint8Array.of(0, 255).buffer }));
	f.tcp.enqueue(Uint8Array.of(3));
	await turn();
	assert.deepEqual(f.writes, [Uint8Array.of(97), Uint8Array.of(0, 255)]);
	assert.deepEqual(ws.sent, [Uint8Array.of(3)]);
	t.mock.timers.tick(1800000 - 1);
	assert.equal(ws.closed, undefined);
	t.mock.timers.tick(1);
	await f.done;
	assert.equal(ws.closed.reason, "session time limit reached");
	assert.ok(f.closed);
});

for (const direction of ["upload", "download"]) {
	test("50 MiB combined limit, excess " + direction + " is not relayed", async () => {
		const f = setup();
		const ws = await f.open("port=5501");
		const send = data => ws.dispatchEvent(new MessageEvent("message", { data }));
		const mib = new Uint8Array(1024 * 1024);
		send(mib.buffer);
		for (let i = 0; i < 49; i++) f.tcp.enqueue(mib);
		await turn();
		assert.equal(ws.closed, undefined);
		if (direction === "upload") send(new ArrayBuffer(1));
		else f.tcp.enqueue(Uint8Array.of(1));
		await f.done;
		assert.equal(ws.closed.code, 1009);
		assert.equal(f.writes.length, 1);
		assert.equal(ws.sent.length, 49);
		assert.ok(f.closed);
	});
}
