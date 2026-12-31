import assert from "node:assert/strict";
import { test } from "node:test";
import { authorize } from "../src/policy.js";
import { parseDirectory } from "../src/tracker.js";

const hello = [72, 84, 82, 75, 0, 1];
const u16 = n => [n >> 8, n & 255];
const record = (ip, port, tls = 0) => [
	...ip.split(".").map(Number), ...u16(port), 0, 2, ...u16(tls),
	2, 0x8d, 65, 1, 66,
];
function batch(total, ...records) {
	const body = records.flat();
	return [0, 1, ...u16(body.length + 4), ...u16(total), ...u16(records.length), ...body];
}
const host = "8.9.10.11";
const ordinary = record(host, 5500);
const single = [...hello, ...batch(1, ordinary)];
const stream = bytes => new Response(Uint8Array.from(bytes)).body;

test("handles every byte fragmented, drops unsafe records, and rebuilds batch counts", async () => {
	const bytes = [...hello, ...batch(4, record("10.0.0.1", 5500)),
		...batch(4, record(host, 5500, 6000), record(host, 1023)),
		...batch(4, record(host, 65535))];
	const result = await parseDirectory(new ReadableStream({
		start(controller) {
			for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
			controller.close();
		},
	}));
	assert.deepEqual([...result.listing], [...hello, ...batch(2, ordinary), ...batch(2, record(host, 65535))]);
	assert.deepEqual([...result.destinations], [host + ":5500", host + ":5501", host + ":65535"]);
	assert.deepEqual(await parseDirectory(stream(result.listing)), result);
});

test("empty and wholly filtered directories have a valid zero-count batch", async () => {
	for (const body of [batch(0), batch(1, record(host, 0))]) {
		const result = await parseDirectory(stream([...hello, ...body]));
		assert.deepEqual([...result.listing], [...hello, ...batch(0)]);
		assert.equal(result.destinations.size, 0);
	}
});

test("rejects malformed handshakes, sizes, counts, strings and partial listings", async () => {
	for (let n = 0; n < single.length; n++) {
		await assert.rejects(parseDirectory(stream(single.slice(0, n))));
	}
	for (const [index, value] of [[0, 0], [5, 2], [7, 0], [9, 3], [9, 18], [11, 0],
		[13, 2], [24, 255], [27, 255]]) {
		await assert.rejects(parseDirectory(stream(single.with(index, value))));
	}
	for (const body of [batch(1), batch(4097, ordinary), batch(1, [...ordinary, 0]),
		[...batch(2, ordinary), ...batch(3, ordinary)], [...batch(1, ordinary), 1]]) {
		await assert.rejects(parseDirectory(stream([...hello, ...body])));
	}
});

const env = { DEFAULT_HOST: "home.example", TRACKER_HOST: "tracker.example", TRACKER_ALIAS: "alias.example" };
function fixture() {
	const cache = new Map();
	globalThis.caches = { open: async () => ({
		match: async key => cache.get(key)?.clone(),
		put: async (key, value) => cache.set(key, value),
	}) };
	const state = { calls: [], closed: 0, bytes: single, cache };
	function connect(target) {
		state.calls.push(target);
		if (!state.bytes) throw new Error("offline");
		return {
			opened: Promise.resolve(),
			writable: new WritableStream({ write(data) { assert.deepEqual([...data], hello); } }),
			readable: stream(state.bytes),
			close: async () => { state.closed++; },
		};
	}
	state.request = (query, config = env) =>
		authorize(new URL("https://site.example/connect?" + query), config, connect);
	return state;
}

test("Tracker alias and numeric connections share the same two-minute directory", async t => {
	t.mock.timers.enable({ apis: ["Date"], now: 1000 });
	const f = fixture();
	const alias = await f.request("host=ALIAS.example&port=5498");
	assert.deepEqual([...alias.listing], single);
	assert.equal([...f.cache.values()][0].headers.get("cache-control"), "public, max-age=120");
	f.bytes = null;
	t.mock.timers.tick(119999);
	assert.deepEqual(await f.request("host=tracker.example&port=5498"), alias);
	assert.deepEqual(await f.request("host=" + host), { hostname: host, port: 5500 });
	assert.deepEqual(f.calls, [{ hostname: env.TRACKER_HOST, port: 5498 }]);
	assert.equal(f.closed, 1);
	t.mock.timers.tick(1);
	await assert.rejects(f.request("host=" + host), /offline/);
	await assert.rejects(f.request("host=alias.example&port=5498"), /offline/);
	f.bytes = [...hello, ...batch(0)];
	assert.equal(await f.request("host=" + host), null);
	assert.equal(f.closed, 2);
});

test("never authorizes from a malformed refresh or a different Tracker", async () => {
	const f = fixture();
	f.bytes = single.slice(0, -1);
	await assert.rejects(f.request("host=" + host));
	assert.equal(f.cache.size, 0);
	f.bytes = single;
	assert.ok(await f.request("host=" + host));
	f.bytes = null;
	await assert.rejects(f.request("host=" + host, { ...env, TRACKER_HOST: "other.example" }));
	assert.equal(f.calls.at(-1).hostname, "other.example");
});

test("accepts only exact advertised endpoints and adjacent transfers", async () => {
	const f = fixture();
	f.bytes = [...hello, ...batch(4, ordinary, record(host, 8000, 8500),
		record(host, 65534), record(host, 1024))];
	for (const port of [5500, 5501, 8000, 8001, 65534, 65535, 1024, 1025]) {
		assert.deepEqual(await f.request("host=" + host + "&port=" + port), { hostname: host, port });
	}
	for (const port of ["5498", "7999", "8002", "8500", "1023", "65536", "05500", "5500.0",
		"5.5e3", "0x157c", "5500%20", "5500&port=5501", ""]) {
		assert.equal(await f.request("host=" + host + "&port=" + port), null);
	}
	for (const bad of ["8.9.10.12", "08.9.10.11", "8.9.10.11.", "8.9.10.11&host=x", "8.9.10.11:5500",
		"::ffff:8.9.10.11", "tracker.example", "alias.example", "other.example", ""]) {
		assert.equal(await f.request("host=" + bad), null);
	}
});

test("non-public registrations are neither listed nor dialed", async () => {
	const f = fixture();
	const ips = ["0.0.0.0", "10.1.2.3", "100.64.0.1", "100.127.1.2", "127.0.0.1",
		"169.254.1.2", "172.16.0.1", "172.31.255.255", "192.0.0.8", "192.0.2.9",
		"192.88.99.2", "192.168.1.1", "198.18.1.1", "198.19.1.2", "198.51.100.1",
		"203.0.113.5", "224.1.2.3", "240.1.2.3", "255.255.255.255"];
	f.bytes = [...hello, ...batch(ips.length, ...ips.map(ip => record(ip, 5500)))];
	for (const ip of ips) assert.equal(await f.request("host=" + ip), null);
	assert.equal(f.calls.length, 0);
	assert.deepEqual([...(await f.request("host=alias.example&port=5498")).listing], [...hello, ...batch(0)]);
});

test("lockdown bypasses even warm entries and home stays available during outages", async () => {
	const f = fixture();
	await f.request("host=" + host);
	f.bytes = null;
	for (const TRACKER_HOST of ["", undefined, "   "]) {
		const config = { ...env, TRACKER_HOST };
		assert.equal(await f.request("host=" + host, config), null);
		assert.equal(await f.request("host=alias.example&port=5498", config), null);
		assert.equal(await f.request("host=tracker.example&port=5498", config), null);
		assert.deepEqual(await f.request("", config), { hostname: env.DEFAULT_HOST, port: 5500 });
	}
	f.cache.clear();
	assert.deepEqual(await f.request("host=HOME.example&port=5501"), { hostname: env.DEFAULT_HOST, port: 5501 });
	assert.equal(await f.request("host=home.example&port=5498"), null);
	assert.equal(f.calls.length, 1);
	await assert.rejects(f.request("host=" + host));
});

test("timeout closes a stalled Tracker socket after five seconds", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	fixture();
	let closed = false;
	const result = authorize(new URL("https://site.example/?host=" + host), env, () => ({
		opened: new Promise(() => {}),
		close: async () => { closed = true; },
	}));
	await new Promise(resolve => setImmediate(resolve));
	t.mock.timers.tick(4999);
	assert.equal(closed, false);
	t.mock.timers.tick(1);
	await assert.rejects(result, /timed out/);
	assert.equal(closed, true);
});
