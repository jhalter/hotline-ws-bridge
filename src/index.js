import { connect } from "cloudflare:sockets";
import { authorize } from "./policy.js";

// Per-connection abuse guards. Connection *count* per IP belongs at the edge
// (a WAF rate-limiting rule — see the README); these bound the resource use of
// any single accepted connection.
const MAX_CONNECTION_MS = 30 * 60 * 1000; // close a held connection after 30 min
const MAX_BYTES = 50 * 1024 * 1024; // cap total bytes relayed per connection

export default {
	async fetch(request, env, ctx) {
		const url = new URL(request.url);

		if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
			return new Response(
				"hotline-ws-bridge. Open a WebSocket to /connect?host=<server>&port=<port>\n",
				{ status: 200, headers: { "content-type": "text/plain" } }
			);
		}

		let target;
		try {
			target = await authorize(url, env, connect);
		} catch (error) {
			console.log(JSON.stringify({ event: "tracker_error", error: String(error) }));
			return new Response("Tracker unavailable", { status: 503 });
		}
		if (!target) return new Response("destination not allowed", { status: 403 });

		const pair = new WebSocketPair();
		const client = pair[0];
		const ws = pair[1];
		ws.accept();

		if (target.listing) {
			// Infinite Mac's login rewriter buffers 12 bytes. The 6-byte HTRK
			// request may never arrive, so answer on open and never forward input.
			ws.send(target.listing);
			ws.close(1000, "end of listing");
			return new Response(null, { status: 101, webSocket: client });
		}

		const { hostname: host, port } = target;
		const socket = connect(target);
		const writer = socket.writable.getWriter();

		// Serialize guest->server writes: message events fire unthrottled, and
		// interleaved writer.write() calls would corrupt the byte stream.
		let writeChain = Promise.resolve();
		let closedByPeer = false;
		let bytesRelayed = 0;
		let lifetimeTimer;

		// Single teardown path: close both ends once, and stop the lifetime timer.
		const shutdown = (code, reason) => {
			if (closedByPeer) return;
			closedByPeer = true;
			clearTimeout(lifetimeTimer);
			try {
				ws.close(code, reason);
			} catch {}
			socket.close().catch(() => {});
		};

		// Bound how long any single connection can be held open.
		lifetimeTimer = setTimeout(
			() => shutdown(1000, "session time limit reached"),
			MAX_CONNECTION_MS
		);

		// Listeners are registered synchronously, before the 101 is returned, so
		// no early client bytes are dropped.
		// Depending on compatibility date, binary messages arrive as ArrayBuffer or
		// Blob (the spec's default binaryType); handle all three shapes.
		ws.addEventListener("message", (event) => {
			writeChain = writeChain
				.then(async () => {
					if (closedByPeer) return;
					const data = event.data;
					const bytes =
						typeof data === "string"
							? new TextEncoder().encode(data)
							: data instanceof Blob
								? new Uint8Array(await data.arrayBuffer())
								: new Uint8Array(data);
					bytesRelayed += bytes.length;
					if (bytesRelayed > MAX_BYTES) {
						shutdown(1009, "transfer limit reached");
						return;
					}
					await writer.write(bytes);
				})
				.catch(() => shutdown(1011, "tcp write failed"));
		});
		ws.addEventListener("close", () => shutdown(1000, "client closed"));

		ctx.waitUntil(
			(async () => {
				try {
					await socket.opened;
					for await (const chunk of socket.readable) {
						bytesRelayed += chunk.byteLength;
						if (bytesRelayed > MAX_BYTES) {
							shutdown(1009, "transfer limit reached");
							break;
						}
						ws.send(chunk);
					}
					shutdown(1000, "upstream EOF");
				} catch (err) {
					console.log(
						JSON.stringify({ event: "bridge_error", host, port, error: String(err) })
					);
					shutdown(1011, "upstream error");
				}
			})()
		);

		return new Response(null, { status: 101, webSocket: client });
	},
};
