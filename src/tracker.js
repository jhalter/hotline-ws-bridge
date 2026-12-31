// Hotline Tracker v1. Keep the Pascal strings in their original Mac encoding.
const HTRK = Uint8Array.of(0x48, 0x54, 0x52, 0x4b, 0, 1);
const MAX_SERVERS = 4096; // At most 522 bytes per record, plus batch headers.
const CACHE_SECONDS = 120;
const TIMEOUT_MS = 5000;

// Tracker records carry IPv4 only. Exclude private, shared, link-local,
// documentation, benchmarking, multicast and reserved address space.
function publicAddress([a, b, c]) {
	return !(
		a === 0 || a === 10 || a === 127 || a >= 224 ||
		(a === 100 && b >= 64 && b <= 127) ||
		(a === 169 && b === 254) ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) ||
		(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
		(a === 203 && b === 0 && c === 113)
	);
}

export function publicIPv4(host) {
	const octets = host.split(".").map(Number);
	return octets.length === 4 && octets.every(n => Number.isInteger(n) && n >= 0 && n <= 255)
		&& octets.join(".") === host && publicAddress(octets);
}

function check(ok) {
	if (!ok) throw new Error("invalid Tracker listing");
}

export async function parseDirectory(stream) {
	const reader = stream.getReader();
	let pending = new Uint8Array();
	async function read(size) {
		const bytes = new Uint8Array(size);
		let offset = 0;
		while (offset < size) {
			if (!pending.length) {
				const { done, value } = await reader.read();
				check(!done);
				pending = value;
			}
			const length = Math.min(pending.length, size - offset);
			bytes.set(pending.subarray(0, length), offset);
			pending = pending.subarray(length);
			offset += length;
		}
		return bytes;
	}

	const hello = await read(HTRK.length);
	check(HTRK.every((byte, i) => byte === hello[i]));
	const destinations = new Set();
	const batches = [];
	let total, seen = 0, kept = 0;
	do {
		const header = new DataView((await read(8)).buffer);
		const size = header.getUint16(2);
		total ??= header.getUint16(4);
		const count = header.getUint16(6);
		check(header.getUint16(0) === 1 && header.getUint16(4) === total);
		check(total <= MAX_SERVERS && seen + count <= total && (count > 0 || total === 0));
		check(size >= 4 + 12 * count && size <= 4 + 522 * count);

		const body = await read(size - 4);
		const view = new DataView(body.buffer);
		let offset = 0, length = 0, accepted = 0;
		for (let i = 0; i < count; i++) {
			const start = offset;
			check(start + 12 <= body.length);
			offset += 11 + body[start + 10]; // fixed fields and name
			check(offset < body.length);
			offset += 1 + body[offset]; // description
			check(offset <= body.length);

			const ip = body.subarray(start, start + 4);
			const port = view.getUint16(start + 4);
			if (!publicAddress(ip) || port <= 1023) continue;
			const host = ip.join(".");
			destinations.add(host + ":" + port);
			if (port < 65535) destinations.add(host + ":" + (port + 1));

			view.setUint16(start + 8, 0); // ignore TLS ports
			body.copyWithin(length, start, offset);
			length += offset - start;
			accepted++;
		}
		check(offset === body.length);
		seen += count;
		kept += accepted;
		if (accepted) batches.push({ body: body.subarray(0, length), count: accepted });
	} while (seen < total);
	check(!pending.length);

	// Rebuild counts and sizes after filtering. Even an empty list has one header.
	if (!kept) batches.push({ body: new Uint8Array(), count: 0 });
	const listing = new Uint8Array(batches.reduce((n, b) => n + 8 + b.body.length, HTRK.length));
	listing.set(HTRK);
	const view = new DataView(listing.buffer);
	let pos = HTRK.length;
	for (const { body, count } of batches) {
		view.setUint16(pos, 1);
		view.setUint16(pos + 2, body.length + 4);
		view.setUint16(pos + 4, kept);
		view.setUint16(pos + 6, count);
		listing.set(body, pos + 8);
		pos += body.length + 8;
	}
	return { listing, destinations };
}

async function fetchDirectory(hostname, connect) {
	const socket = connect({ hostname, port: 5498 });
	let timer;
	async function request() {
		await socket.opened;
		await socket.writable.getWriter().write(HTRK);
		return parseDirectory(socket.readable);
	}
	try {
		return await Promise.race([
			request(),
			new Promise((_, reject) => {
				timer = setTimeout(() => reject(new Error("Tracker timed out")), TIMEOUT_MS);
			}),
		]);
	} finally {
		clearTimeout(timer);
		socket.close().catch(() => {});
	}
}

export async function directory(origin, hostname, connect) {
	const key = origin + "/hotline-bridge/directory/v1/" + encodeURIComponent(hostname);
	let cache;
	try {
		cache = await caches.open("hotline-tracker");
		const hit = await cache.match(key);
		if (hit && Number(hit.headers.get("x-valid-until")) > Date.now()) {
			return await parseDirectory(hit.body);
		}
	} catch {
		// A missing or damaged cache entry must go through a fresh Tracker query.
	}
	const result = await fetchDirectory(hostname, connect);
	if (cache) {
		const response = new Response(result.listing, {
			headers: {
				"Cache-Control": "public, max-age=" + CACHE_SECONDS,
				"x-valid-until": String(Date.now() + CACHE_SECONDS * 1000),
			},
		});
		await cache.put(key, response).catch(() => {});
	}
	return result;
}
