import { directory, publicIPv4 } from "./tracker.js";

// Only operator-configured DNS names can bypass numeric directory matching.
function configured(value) {
	const host = value?.trim().toLowerCase();
	if (!host) return;
	if (publicIPv4(host) || /^[a-z0-9.-]+\.[a-z][a-z0-9-]*$/.test(host)) return host;
}

export async function authorize(url, env, connect) {
	const params = url.searchParams;
	const home = configured(env.DEFAULT_HOST);
	const host = params.get("host")?.toLowerCase() ?? home;
	const rawPort = params.get("port") ?? "5500";
	const port = Number(rawPort);
	if (!host || params.getAll("host").length > 1 || params.getAll("port").length > 1 ||
		!Number.isInteger(port) || port <= 1023 || port > 65535 || String(port) !== rawPort) {
		return null;
	}

	if (host === home && (port === 5500 || port === 5501)) return { hostname: home, port };

	const tracker = configured(env.TRACKER_HOST);
	if (!tracker) return null;
	const browse = port === 5498 && (host === tracker || host === configured(env.TRACKER_ALIAS));
	if (!browse && !publicIPv4(host)) return null;

	const { listing, destinations } = await directory(url.origin, tracker, connect);
	if (browse) return { listing };
	return destinations.has(host + ":" + port) ? { hostname: host, port } : null;
}
