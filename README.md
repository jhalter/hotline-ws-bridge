# hotline-ws-bridge

A small Cloudflare Worker that bridges browser **WebSockets** to **Hotline TCP** — so a
Hotline client running in a web page (for example a classic Mac emulator) can reach real
Hotline servers and trackers.

Browsers can't open raw TCP sockets. This Worker relays authorized Hotline sessions and
file transfers from Cloudflare's edge. It also queries one trusted Tracker on port **5498**
and serves the resulting directory to the original client.

## How it works

```
  browser tab                     Cloudflare Worker                Hotline server / tracker
 ┌────────────┐   WebSocket      ┌──────────────────┐   TCP        ┌────────────────────────┐
 │ Hotline    │ ───────────────▶ │ hotline-ws-bridge│ ───────────▶ │ 5500 session           │
 │ client     │ ◀─────────────── │ (cloudflare:     │ ◀─────────── │ 5501 transfer          │
 │ (in JS)    │   raw bytes      │  sockets connect)│   raw bytes  │ 5498 tracker           │
 └────────────┘                  └──────────────────┘              └────────────────────────┘
```

- Each session or file transfer gets its own WebSocket and TCP socket. The standard ports
  are 5500 and 5501. The bridge relays bytes transparently in both directions, leaving
  uploads, downloads, previews, folders and banners subject to server permissions.
- A Tracker WebSocket returns one validated directory and closes. The Worker sends the
  six-byte `HTRK` v1 request upstream itself. This also works with Infinite Mac's login
  rewriter, which can buffer a guest request shorter than 12 bytes.

## Using it from a browser

Open a WebSocket to the Worker's `/connect` endpoint with the destination as query params:

```js
const ws = new WebSocket(
  "wss://your-bridge.example.com/connect?host=hotline.example.org&port=5500"
);
ws.binaryType = "arraybuffer";

ws.onopen = () => {
  // Send the raw Hotline protocol bytes your client would have written to the TCP socket.
  ws.send(new Uint8Array([0x54, 0x52, 0x54, 0x50, 0x48, 0x4f, 0x54, 0x4c, 0, 1, 0, 2])); // "TRTPHOTL" handshake
};
ws.onmessage = (event) => {
  const bytes = new Uint8Array(event.data); // the server's reply, verbatim
  // …feed bytes into your Hotline protocol parser…
};
```

Query parameters:

| Param  | Meaning                                        | Default                               |
| ------ | ---------------------------------------------- | ------------------------------------- |
| `host` | Configured host, Tracker alias or listed IPv4 address | `DEFAULT_HOST` |
| `port` | Decimal session, transfer or Tracker port | `5500` |

An unauthorized destination gets HTTP 403. A failed directory lookup gets HTTP 503.
A plain HTTP GET returns a short usage line.

To browse, open a WebSocket to the configured Tracker or its alias on port 5498 and
read the binary `HTRK` response:

```js
const ws = new WebSocket("wss://your-bridge.example.com/connect?host=hltracker.com&port=5498");
ws.binaryType = "arraybuffer";
ws.onmessage = (event) => { /* server list bytes */ };
```

## Integrating with Infinite Mac

[Infinite Mac](https://github.com/mihaip/infinite-mac) runs a real classic Mac OS — with a
period Hotline client — in the browser via a WebAssembly emulator. The client inside the guest
speaks Hotline over TCP, but the emulator only exposes the Mac's **ethernet**, not sockets.
Connecting it to this Worker takes one piece in between: an in-page TCP/IP stack that turns the
guest's ethernet frames into terminated TCP connections you can forward over a WebSocket.

```
 emulated Mac (Open Transport)         in-page JavaScript                    this Worker
 ┌──────────────────────┐   ethernet  ┌───────────────────────┐  WebSocket  ┌──────────────┐   TCP
 │ Hotline client       │   frames    │ EmulatorEthernet-     │             │ hotline-ws-  │ ──────▶ server
 │ (TCP over OT)        │ ──────────▶ │ Provider → fake router│ ──────────▶ │ bridge       │        /tracker
 │                      │ ◀────────── │ + TCP/IP stack        │ ◀────────── │              │ ◀──────
 └──────────────────────┘             └───────────────────────┘             └──────────────┘
```

The pieces you supply on the page:

1. **An `EmulatorEthernetProvider`.** Infinite Mac lets you plug one in: it hands you the
   guest's outgoing ethernet frames through `send(destination, packet)` and delivers frames
   back to the guest through a delegate's `receive(packet)`. Feed every guest frame into your
   in-page stack, and push the stack's replies back through the delegate.

2. **An in-page TCP/IP stack.** The guest runs Open Transport and expects a real network — ARP,
   DHCP, DNS, then TCP. [v86's `fake_network.js`](https://github.com/copy/v86) is a good fit: a
   masquerading fake router that answers ARP/DHCP/DNS/ICMP for you and surfaces each guest TCP
   connection as an object with `write()` and an `on("data")` callback. Run its DHCP server so
   the guest auto-configures with no manual TCP/IP setup.

3. **Route Hotline connections to this bridge.** For each guest TCP connection to a Hotline
   port, open a WebSocket to the bridge (`?host=…&port=…`) and splice the two
   together: bytes the guest sends go out over the WebSocket, and messages from the WebSocket
   get written back into the guest connection.

DNS ties it together. Resolve the hostnames the guest looks up to synthetic IPs, remember the
mapping, and call the bridge with the real hostname (`?host=hltracker.com`). Servers a user
picks from a tracker arrive as raw IPs and are bridged directly by IP.

One emulator-specific gotcha: Infinite Mac's guest ethernet driver drops unicast frames whose
destination MAC does not start with `0xb2`, so give your in-page router a MAC beginning with
`0xb2` — otherwise the guest's frames to your gateway are silently discarded.

The result is that the Hotline client believes it's on a LAN, the fake router terminates its
TCP in JavaScript, and this Worker carries each connection out to the real Hotline network.

### Reference implementation

A working end-to-end integration lives in a fork of Infinite Mac. The links below are pinned
to commit
[`6ffc4d4`](https://github.com/jhalter/infinite-mac/commit/6ffc4d466d5e53194c8c1c41446e0f4a038a9655)
so they don't drift:

- [`src/net/tcp-bridge/tcp-bridge-network.mjs`](https://github.com/jhalter/infinite-mac/blob/6ffc4d466d5e53194c8c1c41446e0f4a038a9655/src/net/tcp-bridge/tcp-bridge-network.mjs)
  — the in-page TCP/IP stack: the fake-router adapter, the dynamic-DNS pool, and the
  WebSocket splice (`acceptBridge`) that opens `?host=&port=` connections to this bridge.
- [`src/net/tcp-bridge/fake_network.js`](https://github.com/jhalter/infinite-mac/blob/6ffc4d466d5e53194c8c1c41446e0f4a038a9655/src/net/tcp-bridge/fake_network.js)
  — the vendored v86 fake router (BSD-2-Clause), patched only to expose a DNS hook.
- [`src/net/HotlineEthernetProvider.ts`](https://github.com/jhalter/infinite-mac/blob/6ffc4d466d5e53194c8c1c41446e0f4a038a9655/src/net/HotlineEthernetProvider.ts)
  — the `EmulatorEthernetProvider` that feeds guest frames into the stack and points it at a
  specific bridge URL.
- [`src/defs/run-def.ts`](https://github.com/jhalter/infinite-mac/blob/6ffc4d466d5e53194c8c1c41446e0f4a038a9655/src/defs/run-def.ts)
  — activates the provider via a `?hotline=true` URL parameter.

The netstack itself is protocol-agnostic (it bridges *any* guest TCP connection), so it's
reusable beyond Hotline; only the provider and the URL parameter are Hotline-specific.

## Security model

- The configured home server is always available on 5500 and 5501.
- The Tracker and alias on 5498 only serve the directory. Guest bytes never reach the Tracker.
- Other connections require an exact public IPv4 address and base port (1024–65535)
  advertised by the Tracker, or the same address and the next port up to 65535.
  The bridge ignores advertised TLS ports. Only use a Tracker whose registrations
  and adjacent transfer ports you trust. The bridge does not inspect relay traffic.
- **`cloudflare:sockets` refuses** connections to Cloudflare's own IPs, to private and
  loopback ranges, and to port 25. Connections that fail those checks simply error and close.
- **Per-connection caps** bound the resource use of any single accepted connection:
  - it is closed after **30 minutes** (`MAX_CONNECTION_MS`), and
  - aborted once **50 MiB** total has been relayed (`MAX_BYTES`).
- **Connection-rate limiting per IP** is *not* built into the Worker — add it at the edge with
  a WAF rate-limiting rule (see below). It belongs there, not in the Worker: the Workers
  rate-limit binding uses best-effort, per-isolate counters, and each long-lived WebSocket
  upgrade lands on a fresh isolate, so the count never converges for a socket proxy.

The Worker fetches listings on demand with a five-second timeout, validates batch sizes,
counts and strings, and removes disallowed endpoints. The same binary listing feeds the
browser and authorization checks. Cloudflare's Cache API stores it for two minutes per
location and Tracker. A malformed or incomplete listing, more than 4,096 records, or a
Tracker outage on a cache miss blocks new community connections. Expired entries are
never used. Existing sessions continue within their normal limits.

## Setup

### Prerequisites

- A [Cloudflare account](https://dash.cloudflare.com/sign-up) — the **free plan is enough**.
- Node.js and [Wrangler](https://developers.cloudflare.com/workers/wrangler/) (`npx wrangler`
  works without a global install).
- `npx wrangler login` (or a `CLOUDFLARE_API_TOKEN` with Workers edit permission).

### Configure

Edit `wrangler.jsonc`:

- Set **`name`** to whatever you want the Worker called.
- Choose how it's reachable — one of:
  - **No domain (default):** keep `"workers_dev": true` to get a
    `https://<name>.<subdomain>.workers.dev` URL for free.
  - **Your own domain:** replace `workers_dev` with a `routes` entry like
    `{ "pattern": "your-domain.com/hotline-bridge*", "zone_name": "your-domain.com" }`, and make
    sure a **proxied** DNS record exists for that hostname (a route needs one).
- Set **`vars.DEFAULT_HOST`** to your home server's hostname.
- Set **`vars.TRACKER_HOST`** to the trusted Tracker. To lock down the bridge immediately
  on redeployment, set it to an empty string or remove it. This also disables the alias
  and cached community entries.
- Optionally set **`vars.TRACKER_ALIAS`** to a legacy Tracker bookmark such as `hltracker.com`.

### Deploy

```sh
npx wrangler deploy
```

Verify it's live by opening the endpoint in a browser (a plain `GET` returns the usage line),
then point a WebSocket client at `/connect?host=…&port=5500` — or run the example client:

```sh
node examples/bridge-check.mjs wss://<your-worker>/connect <your-hotline-server>
```

### Add rate limiting (recommended before exposing it)

Cap how many connections a single IP can open, at the edge. (WAF rules apply to zones, so
this needs the bridge routed on your own domain — `*.workers.dev` URLs can't carry one.) In
the Cloudflare dashboard, go to **Security → WAF → Rate limiting rules** and add one that
matches your bridge's route path (e.g. `URI Path contains "/hotline-bridge"`),
**5 requests / 10 seconds** per IP, action **Block**. The free plan allows exactly one
rate-limiting rule, and restricts the period to 10 seconds (the API rejects 60 with
"can only use a period among [10]").

As Terraform (`http_ratelimit` ruleset on your zone):

```hcl
resource "cloudflare_ruleset" "hotline_bridge_ratelimit" {
  zone_id = var.zone_id
  name    = "default"
  kind    = "zone"
  phase   = "http_ratelimit"
  rules = [{
    ref         = "hotline_bridge_per_ip"
    description = "Throttle Hotline bridge connections per client IP"
    expression  = "(starts_with(http.request.uri.path, \"/hotline-bridge\"))"
    action      = "block"
    enabled     = true
    ratelimit = {
      characteristics     = ["ip.src", "cf.colo.id"]
      period              = 10 # free plan allows only 10 s
      requests_per_period = 5
      mitigation_timeout  = 10
    }
  }]
}
```

## Configuration reference

`src/index.js`:

| Constant             | Purpose                                          | Default                       |
| -------------------- | ------------------------------------------------ | ----------------------------- |
| `MAX_CONNECTION_MS`  | Max lifetime of a single connection.             | `1800000` (30 min)            |
| `MAX_BYTES`          | Max total bytes relayed per connection.          | `52428800` (50 MiB)            |

`wrangler.jsonc`:

| Field                | Notes                                                                    |
| -------------------- | ------------------------------------------------------------------------ |
| `name`               | Worker name.                                                             |
| `workers_dev`        | A free `*.workers.dev` URL (the default).                                |
| `routes`             | Alternative: a route on your own zone; needs a proxied DNS record.       |
| `vars.DEFAULT_HOST` | Home server and default destination when `host` is omitted. |
| `vars.TRACKER_HOST` | Trusted Tracker. Empty or absent disables community access. |
| `vars.TRACKER_ALIAS` | Optional alternate name for Tracker browsing. |
| `account_id`         | Optional; inferred from your Wrangler login when omitted.                |
| `compatibility_date` | Must be recent enough for `cloudflare:sockets` (any 2023+ date is fine). |

No `nodejs_compat` flag is required — `cloudflare:sockets` is a built-in Workers API.

## Cost

Fits the **Cloudflare Workers free plan**. Each bridged connection is one WebSocket request
(the initial upgrade; relayed messages don't count as requests), well within the free
100,000 requests/day. `cloudflare:sockets` and a single WAF rate-limiting rule are both free.

## Local development

Run `node --test` with Node 24 or later for offline protocol, policy and relay tests.

`cloudflare:sockets` opens real outbound connections, so use remote dev:

```sh
npx wrangler dev --remote
```

Then drive it with a WebSocket client that speaks a little Hotline — connect, send the
`TRTPHOTL` handshake, and read the reply — to confirm the relay works end to end.

## License

MIT.

## Related

- [Infinite Mac](https://github.com/mihaip/infinite-mac) — the browser-based classic Mac
  emulator that runs the Hotline client on the other end of the bridge.
- [Infinite Mac fork with this bridge wired in](https://github.com/jhalter/infinite-mac/tree/6ffc4d466d5e53194c8c1c41446e0f4a038a9655)
  — the reference integration (in-page TCP/IP stack + `EmulatorEthernetProvider`), pinned to
  commit `6ffc4d4`.
