/** Child-process preload: sends every external request to the local mock server. */

const mock = process.env.CRASH_MOCK_ORIGIN;
if (!mock) throw new Error("CRASH_MOCK_ORIGIN is not set");

const REROUTED = new Set(["hcservices.ecourts.gov.in", "services.ecourts.gov.in", "gateway.respan.ai", "api.exa.ai"]);
const original = globalThis.fetch.bind(globalThis);

globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === "127.0.0.1") return original(input, init);
  if (!REROUTED.has(url.host)) throw new Error(`Blocked external request to ${url.host}`);
  const target = new URL(`/${url.host}${url.pathname}${url.search}`, mock);
  if (input instanceof Request) return original(new Request(target, input), init);
  return original(target, init);
}) as typeof fetch;
