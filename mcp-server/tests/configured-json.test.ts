import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, type ClientRequest, type IncomingHttpHeaders, type IncomingMessage, type RequestListener, type Server } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { connect, type AddressInfo, type Socket } from "node:net";
import { Readable } from "node:stream";
import { getCACertificates, setDefaultCACertificates, type TLSSocket } from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createConfiguredJsonRequest, isLoopbackHost, parseConfiguredEndpoint, validatePublicTarget } from "../src/external/configured-json.js";
import type { PublicFetchDependencies } from "../src/external/public-fetch.js";
import { TeamError } from "../src/types.js";

const HOST = "provider.fixture.test";
const CRLF = String.fromCharCode(13, 10);
const PUBLIC_V4 = { address: "93.184.216.34", family: 4 }; // Injected only; never dialed.
const FAKE_V4 = { address: "198.18.0.10", family: 4 };
const FAKE_V6 = { address: "fc00::1", family: 6 };
const UPSTREAM_BEARER = "fixture-bearer-not-a-secret";
const UPSTREAM_KEY = "fixture-api-key-not-a-secret";
const UPSTREAM_BODY = "fixture-sensitive-response";
const PROXY_USER = "proxy@fixture";
const PROXY_PASSWORD = "only:test";
const PROXY_BASIC = `Basic ${Buffer.from(`${PROXY_USER}:${PROXY_PASSWORD}`).toString("base64")}`;
const PROXY_URI_USERINFO = `${encodeURIComponent(PROXY_USER)}:${encodeURIComponent(PROXY_PASSWORD)}`;
const CA = readFileSync(new URL("./fixtures/provider-proxy/ca.pem", import.meta.url), "utf8");
const TLS = {
  key: readFileSync(new URL("./fixtures/provider-proxy/server-key.pem", import.meta.url)),
  cert: readFileSync(new URL("./fixtures/provider-proxy/server-cert.pem", import.meta.url)),
};

const servers: (Server | HttpsServer)[] = [];
const sockets = new Set<Socket>();
let previousCAs: string[] | undefined;
function trustFixtureCA() {
  previousCAs ??= getCACertificates();
  setDefaultCACertificates([CA]);
}
function track(socket: Socket) {
  sockets.add(socket);
  socket.once("close", () => sockets.delete(socket));
}
async function listenServer(server: Server | HttpsServer): Promise<number> {
  servers.push(server);
  server.on("connection", track);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return (server.address() as AddressInfo).port;
}
async function listen(handler: RequestListener): Promise<URL> {
  return new URL(`http://127.0.0.1:${await listenServer(createServer(handler))}/`);
}
afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  })));
  if (previousCAs) setDefaultCACertificates(previousCAs);
  previousCAs = undefined;
});

function mockedDirect(...answers: Awaited<ReturnType<PublicFetchDependencies["lookup"]>>) {
  const lookup = vi.fn<PublicFetchDependencies["lookup"]>().mockResolvedValue(answers);
  const request = vi.fn<PublicFetchDependencies["request"]>((_protocol, _options, onResponse) => {
    const response = Object.assign(Readable.from([Buffer.from('{"ok":true}')]), { statusCode: 200, headers: {} });
    return Object.assign(new EventEmitter(), { end: () => onResponse(response as unknown as IncomingMessage) }) as unknown as ClientRequest;
  });
  return { lookup, request };
}

interface ProxyCall { method?: string; path?: string; headers: IncomingHttpHeaders }
async function listenProxy(options: { tls?: boolean; providerPort?: number; status?: number; closeOnConnect?: boolean } = {}) {
  const calls: ProxyCall[] = [];
  const ordinaryRequests: string[] = [];
  const tunnelClosed = vi.fn();
  const onRequest: RequestListener = (request, response) => {
    ordinaryRequests.push(request.url ?? "");
    response.writeHead(405).end();
  };
  const server = options.tls ? createHttpsServer(TLS, onRequest) : createServer(onRequest);
  server.on("connect", (request, client, head) => {
    calls.push({ method: request.method, path: request.url, headers: request.headers });
    client.once("close", tunnelClosed);
    if (options.closeOnConnect) { client.destroy(); return; }
    // Every CONNECT target is redirected to a fixed local fixture, never resolved or dialed.
    if (options.providerPort !== undefined) {
      const upstream = connect({ host: "127.0.0.1", port: options.providerPort });
      track(upstream);
      upstream.once("error", () => client.destroy());
      client.once("error", () => upstream.destroy());
      upstream.once("close", () => client.destroy());
      client.once("close", () => upstream.destroy());
      upstream.once("connect", () => {
        client.write("HTTP/1.1 200 Connection Established" + CRLF + CRLF);
        if (head.length) upstream.write(head);
        client.pipe(upstream).pipe(client);
      });
    } else if (options.status !== undefined) {
      client.end([`HTTP/1.1 ${options.status} Fixture`, `Content-Length: ${Buffer.byteLength(UPSTREAM_BODY)}`,
        "", UPSTREAM_BODY].join(CRLF));
    } else {
      // The upgraded socket is paused by Node; resume it to observe a peer hang-up.
      client.once("end", () => client.end());
      client.resume();
    }
  });
  const port = await listenServer(server);
  return { calls, ordinaryRequests, tunnelClosed, url: `${options.tls ? "https" : "http"}://${PROXY_URI_USERINFO}@127.0.0.1:${port}` };
}

async function expectFailure(pending: Promise<unknown>, category: string, status?: number) {
  const error: unknown = await pending.catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(TeamError);
  if (!(error instanceof TeamError)) throw new Error("Expected a classified provider error.");
  expect(error.code).toBe("TEAM_PROVIDER_REQUEST_FAILED");
  expect(error.details).toEqual(status === undefined ? { category } : { category, http_status: status });
  const output = JSON.stringify({ message: error.message, details: error.details });
  for (const value of [HOST, UPSTREAM_BEARER, UPSTREAM_KEY, UPSTREAM_BODY, PROXY_USER, PROXY_PASSWORD, PROXY_URI_USERINFO, PROXY_BASIC]) {
    expect(output).not.toContain(value);
  }
  return error;
}

describe("configured JSON transport", () => {
  it("recognizes literal loopback and rejects disguised or credentialed endpoints", () => {
    for (const host of ["localhost", "127.0.1.4", "[::1]", "[::ffff:127.0.0.1]"]) expect(isLoopbackHost(host)).toBe(true);
    for (const host of ["0x7f000001", "localhost.example.com", "192.168.1.1", "169.254.169.254"]) expect(isLoopbackHost(host)).toBe(false);
    for (const url of ["http://127.1/v1", "http://2130706433/v1", "http://example.com/", "https://user:secret@example.com/", "https://example.com/#", "https://example.com/?"]) {
      expect(() => parseConfiguredEndpoint(url)).toThrow("absolute HTTPS provider endpoint");
    }
    expect(parseConfiguredEndpoint("http://LOCALHOST:1234/search?format=json", { query: true }).hostname).toBe("localhost");
  });

  it("always bypasses proxies and DNS for explicit loopback, and never follows a redirect", async () => {
    const proxy = await listenProxy({ status: 407 });
    const requests: { path?: string; body: string; host?: string }[] = [];
    const endpoint = await listen(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request as AsyncIterable<Buffer>) chunks.push(chunk);
      requests.push({ path: request.url, body: Buffer.concat(chunks).toString("utf8"), host: request.headers.host });
      if (request.url === "/redirect") {
        response.writeHead(307, { Location: "/never-called" }).end(UPSTREAM_BODY);
      } else {
        response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true }));
      }
    });
    const { lookup } = mockedDirect();
    const send = createConfiguredJsonRequest({ lookup, env: { HTTP_PROXY: proxy.url, HTTPS_PROXY: proxy.url } });
    const local = new URL(`http://localhost:${endpoint.port}/search`);
    expect(await send(local, { method: "POST", body: { query: "fixture" } })).toEqual({ ok: true });
    await expectFailure(send(new URL("/redirect", endpoint)), "http", 307);
    await expectFailure(send(new URL("/no", endpoint), { headers: { Host: HOST } }), "request");
    expect(requests).toEqual([{ path: "/search", body: '{"query":"fixture"}', host: local.host },
      { path: "/redirect", body: "", host: endpoint.host }]);
    expect(lookup).not.toHaveBeenCalled();
    expect(proxy.calls).toEqual([]);
    expect(proxy.ordinaryRequests).toEqual([]);
  });

  it("bypasses HTTPS_PROXY for a verified literal loopback TLS endpoint", async () => {
    trustFixtureCA();
    const requests = vi.fn<RequestListener>((_request, response) => response.writeHead(200).end('{"local":true}'));
    const port = await listenServer(createHttpsServer(TLS, requests));
    const proxy = await listenProxy({ status: 407 });
    const { lookup } = mockedDirect();
    const send = createConfiguredJsonRequest({ lookup, env: { HTTPS_PROXY: proxy.url } });
    expect(await send(new URL(`https://127.0.0.1:${port}/v1/models`))).toEqual({ local: true });
    expect(lookup).not.toHaveBeenCalled();
    expect(requests).toHaveBeenCalledTimes(1);
    expect(proxy.calls).toEqual([]);
    expect(proxy.ordinaryRequests).toEqual([]);
  });

  it("rejects public-validation results with a private address and never connects during preflight", async () => {
    const deps = mockedDirect(PUBLIC_V4, { address: "127.0.0.1", family: 4 });
    await expect(validatePublicTarget(`https://${HOST}/`, (text) => text, undefined, deps)).rejects.toThrow("only connects to public");
    expect(deps.lookup.mock.calls).toEqual([[`${HOST}.`]]);
    await expect(validatePublicTarget("http://127.0.0.1/", (text) => text, undefined, deps)).rejects.toThrow("only connects to public");
    expect(deps.lookup).toHaveBeenCalledTimes(1);
    expect(deps.request).not.toHaveBeenCalled();
  });

  it.each([
    { answers: [FAKE_V4], selected: FAKE_V4 },
    { answers: [FAKE_V6, FAKE_V4], selected: FAKE_V4 },
    { answers: [PUBLIC_V4, FAKE_V6, FAKE_V4], selected: FAKE_V4 },
    { answers: [PUBLIC_V4], selected: PUBLIC_V4 },
  ])("pins the vetted configured-provider address $selected.address while preserving HTTPS identity", async ({ answers, selected }) => {
    const deps = mockedDirect(...answers);
    const send = createConfiguredJsonRequest({ ...deps, env: {} });
    expect(await send(new URL(`https://${HOST}:8443/v1/models?limit=2`))).toEqual({ ok: true });
    expect(deps.lookup.mock.calls).toEqual([[`${HOST}.`]]);
    expect(deps.request).toHaveBeenCalledTimes(1);
    expect(deps.request.mock.calls[0]).toEqual(["https:", expect.objectContaining({
      hostname: selected.address, family: selected.family, servername: HOST, rejectUnauthorized: true,
      agent: false, path: "/v1/models?limit=2", headers: expect.objectContaining({ host: `${HOST}:8443` }),
    }), expect.any(Function)]);
    expect(deps.request.mock.calls[0]![1].lookup).toBeUndefined();
  });

  it.each([
    { address: "127.0.0.1", family: 4 }, { address: "10.0.0.1", family: 4 },
    { address: "192.168.1.1", family: 4 }, { address: "169.254.169.254", family: 4 },
    { address: "100.100.100.200", family: 4 }, { address: "168.63.129.16", family: 4 },
    { address: "fd00:ec2::254", family: 6 }, { address: "fc00:4000::1", family: 6 },
    { address: "::ffff:198.18.0.10", family: 6 }, { address: "198.18.0.10", family: 6 },
  ])("fails closed on a mixed answer containing $address on direct/TUN transport", async (blocked) => {
    const deps = mockedDirect(FAKE_V4, blocked);
    const send = createConfiguredJsonRequest({ ...deps, env: {} });
    await expectFailure(send(new URL(`https://${HOST}/v1/models`)), "blocked");
    expect(deps.lookup.mock.calls).toEqual([[`${HOST}.`]]);
    expect(deps.request).not.toHaveBeenCalled();
  });

  it("does not turn unpaired IPv6 Fake-IP answers, literal Fake-IP, or forbidden names into targets", async () => {
    const deps = mockedDirect(PUBLIC_V4, FAKE_V6);
    const send = createConfiguredJsonRequest({ ...deps, env: {} });
    await expectFailure(send(new URL(`https://${HOST}/`)), "blocked");
    for (const host of ["198.18.0.10", "[fc00::1]", "provider.local", "provider.internal", "provider.onion", "provider.home.arpa"]) {
      await expectFailure(send(new URL(`https://${host}/`)), "blocked");
    }
    expect(deps.lookup.mock.calls).toEqual([[`${HOST}.`]]);
    expect(deps.request).not.toHaveBeenCalled();
  });

  it("resolves proxy before local DNS so ENOTFOUND or polluted 127.0.0.1 does not block public domains while still rejecting .local and private literals", async () => {
    trustFixtureCA();
    const port = await listenServer(createHttpsServer(TLS, (_request, response) => {
      response.writeHead(200, { "Content-Type": "application/json" }).end('{"proxied":true}');
    }));
    const proxy = await listenProxy({ providerPort: port });

    // Case 1: local DNS throws ENOTFOUND — public domain still succeeds via proxy without local lookup.
    const enotfoundDeps = mockedDirect();
    enotfoundDeps.lookup.mockRejectedValue(Object.assign(new Error(`ENOTFOUND ${HOST} ${UPSTREAM_BEARER}`), { code: "ENOTFOUND" }));
    const sendEnotfound = createConfiguredJsonRequest({ ...enotfoundDeps, env: { HTTPS_PROXY: proxy.url } });
    expect(await sendEnotfound(new URL(`https://${HOST}/v1/models`))).toEqual({ proxied: true });
    expect(enotfoundDeps.lookup).not.toHaveBeenCalled();

    // Case 2: local DNS returns polluted 127.0.0.1 — public domain still succeeds via proxy without local lookup.
    const pollutedDeps = mockedDirect({ address: "127.0.0.1", family: 4 });
    const sendPolluted = createConfiguredJsonRequest({ ...pollutedDeps, env: { HTTPS_PROXY: proxy.url } });
    expect(await sendPolluted(new URL(`https://${HOST}/v1/models`))).toEqual({ proxied: true });
    expect(pollutedDeps.lookup).not.toHaveBeenCalled();

    // Case 3: forbidden domains and non-public literal IPs are still blocked before touching the proxy.
    const callsBefore = proxy.calls.length;
    for (const forbidden of ["provider.local", "provider.internal", "192.168.1.1", "198.18.0.10", "[fc00::1]"]) {
      await expectFailure(sendPolluted(new URL(`https://${forbidden}/v1/models`)), "blocked");
    }
    expect(proxy.calls).toHaveLength(callsBefore);
    expect(pollutedDeps.lookup).not.toHaveBeenCalled();
  });

  it("reports dns failure on direct transport when local lookup rejects", async () => {
    const deps = mockedDirect();
    deps.lookup.mockRejectedValueOnce(new Error(`${HOST} ${UPSTREAM_BEARER}`));
    const send = createConfiguredJsonRequest({ ...deps, env: {} });
    await expectFailure(send(new URL(`https://${HOST}/v1/models`)), "dns");
    expect(deps.lookup.mock.calls).toEqual([[`${HOST}.`]]);
    expect(deps.request).not.toHaveBeenCalled();
  });

  it.each([
    { tls: false, variable: "HTTPS_PROXY" },
    { tls: true, variable: "https_proxy" },
    { tls: false, variable: "HTTP_PROXY" },
  ])("returns provider JSON through a verified CONNECT tunnel selected by $variable (proxy TLS: $tls)", async ({ tls, variable }) => {
    trustFixtureCA();
    const upstreamRequests: (ProxyCall & { sni: TLSSocket["servername"]; body: string })[] = [];
    const port = await listenServer(createHttpsServer(TLS, async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request as AsyncIterable<Buffer>) chunks.push(chunk);
      upstreamRequests.push({ method: request.method, path: request.url, headers: request.headers,
        sni: (request.socket as TLSSocket).servername, body: Buffer.concat(chunks).toString("utf8") });
      response.writeHead(200, { "Content-Type": "application/json" }).end('{"models":["local-fixture"]}');
    }));
    const proxy = await listenProxy({ tls, providerPort: port });
    const deps = mockedDirect(FAKE_V6, FAKE_V4);
    const send = createConfiguredJsonRequest({ ...deps, env: { [variable]: proxy.url } });
    // The fixture always dials the explicit local port, regardless of the authority.
    const authority = `${HOST}:8443`;
    const url = new URL(`https://${authority}/v1/models?q=fixture-only`);
    expect(await send(url, { method: "POST", headers: { Authorization: `Bearer ${UPSTREAM_BEARER}`, "x-api-key": UPSTREAM_KEY },
      body: { operation: "list" } })).toEqual({ models: ["local-fixture"] });
    expect(deps.lookup).not.toHaveBeenCalled();
    expect(deps.request).not.toHaveBeenCalled();
    expect(proxy.ordinaryRequests).toEqual([]);
    expect(proxy.calls).toEqual([{ method: "CONNECT", path: authority, headers: expect.objectContaining({
      host: authority, "proxy-authorization": PROXY_BASIC,
    }) }]);
    const connectHeaders = proxy.calls[0]!.headers;
    expect(connectHeaders.authorization).toBeUndefined();
    expect(connectHeaders["x-api-key"]).toBeUndefined();
    expect(JSON.stringify(proxy.calls)).not.toContain("fixture-only");
    expect(upstreamRequests).toEqual([{ method: "POST", path: "/v1/models?q=fixture-only", body: '{"operation":"list"}',
      sni: HOST, headers: expect.objectContaining({ host: authority, authorization: `Bearer ${UPSTREAM_BEARER}`, "x-api-key": UPSTREAM_KEY }) }]);
    expect(upstreamRequests[0]!.headers["proxy-authorization"]).toBeUndefined();
  });

  it.each(["*", HOST, ".fixture.test", "fixture.test", `${HOST}:8443`])("uses pinned direct transport when NO_PROXY matches %s", async (noProxy) => {
    const proxy = await listenProxy({ status: 407 });
    const deps = mockedDirect(FAKE_V4);
    const send = createConfiguredJsonRequest({ ...deps, env: { HTTPS_PROXY: proxy.url, no_proxy: noProxy } });
    expect(await send(new URL(`https://${HOST}:8443/v1/models`))).toEqual({ ok: true });
    expect(deps.lookup.mock.calls).toEqual([[`${HOST}.`]]);
    expect(deps.request.mock.calls[0]?.[1]).toMatchObject({ hostname: FAKE_V4.address, servername: HOST });
    deps.lookup.mockResolvedValueOnce([{ address: "10.0.0.2", family: 4 }]);
    await expectFailure(send(new URL(`https://${HOST}:8443/v1/models`)), "blocked");
    expect(deps.request).toHaveBeenCalledTimes(1);
    expect(proxy.calls).toEqual([]);
  });

  it("preserves hostname verification on the target TLS session", async () => {
    trustFixtureCA();
    const upstream = vi.fn<RequestListener>((_request, response) => response.writeHead(200).end("{}"));
    const proxy = await listenProxy({ providerPort: await listenServer(createHttpsServer(TLS, upstream)) });
    const deps = mockedDirect(PUBLIC_V4);
    const send = createConfiguredJsonRequest({ ...deps, env: { HTTPS_PROXY: proxy.url } });
    const wrongHost = "wrong-name.fixture.test";
    const error = await expectFailure(send(new URL(`https://${wrongHost}/v1/models`), {
      headers: { Authorization: `Bearer ${UPSTREAM_BEARER}` },
    }), "tls");
    expect(error.message).toBe("TLS certificate verification failed for the provider endpoint.");
    expect(error.message).not.toContain(wrongHost);
    expect(proxy.calls.map(({ path }) => path)).toEqual([`${wrongHost}:443`]);
    expect(deps.request).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
  });

  it("classifies an untrusted HTTPS proxy certificate as proxy rather than provider tls", async () => {
    previousCAs = getCACertificates();
    setDefaultCACertificates([]);
    const proxy = await listenProxy({ tls: true, status: 407 });
    const deps = mockedDirect(PUBLIC_V4);
    const send = createConfiguredJsonRequest({ ...deps, env: { HTTPS_PROXY: proxy.url } });
    const error = await expectFailure(send(new URL(`https://${HOST}/`)), "proxy");
    expect(error.message).toBe("Failed to connect via configured HTTP(S) proxy.");
    expect(deps.lookup).not.toHaveBeenCalled();
    expect(deps.request).not.toHaveBeenCalled();
    expect(proxy.calls).toEqual([]);
  });

  it("classifies an untrusted target certificate inside a CONNECT tunnel as tls", async () => {
    previousCAs = getCACertificates();
    setDefaultCACertificates([]);
    const upstream = vi.fn<RequestListener>((_request, response) => response.writeHead(200).end("{}"));
    const proxy = await listenProxy({ providerPort: await listenServer(createHttpsServer(TLS, upstream)) });
    const deps = mockedDirect(PUBLIC_V4);
    const send = createConfiguredJsonRequest({ ...deps, env: { HTTPS_PROXY: proxy.url } });
    const error = await expectFailure(send(new URL(`https://${HOST}/v1/models`)), "tls");
    expect(error.message).toBe("TLS certificate verification failed for the provider endpoint.");
    expect(proxy.calls.map(({ path }) => path)).toEqual([`${HOST}:443`]);
    expect(deps.lookup).not.toHaveBeenCalled();
    expect(deps.request).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each([
    { proxyOptions: { status: 407 }, noProxy: `not-${HOST}` },
    { proxyOptions: { closeOnConnect: true }, noProxy: `${HOST}:8443` },
  ])("reports CONNECT failure without falling back when NO_PROXY does not match $noProxy", async ({ proxyOptions, noProxy }) => {
    const proxy = await listenProxy(proxyOptions);
    const deps = mockedDirect(PUBLIC_V4);
    const send = createConfiguredJsonRequest({ ...deps, env: { HTTPS_PROXY: proxy.url, NO_PROXY: noProxy } });
    const failed = await expectFailure(send(new URL(`https://${HOST}/v1/models`), {
      headers: { Authorization: `Bearer ${UPSTREAM_BEARER}`, "x-api-key": UPSTREAM_KEY },
    }), "proxy");
    expect(failed.message).toBe("Failed to connect via configured HTTP(S) proxy.");
    expect(proxy.calls.map(({ path }) => path)).toEqual([`${HOST}:443`]);
    expect(deps.request).not.toHaveBeenCalled();
  });

  it("cancels a hanging CONNECT with the transport deadline without exposing raw causes", async () => {
    const proxy = await listenProxy();
    const deps = mockedDirect(FAKE_V4);
    const timer = new AbortController();
    const clock = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timer.signal);
    try {
      const send = createConfiguredJsonRequest({ ...deps, env: { HTTPS_PROXY: proxy.url } });
      const failed = expectFailure(send(new URL(`https://${HOST}/`)), "timeout");
      await vi.waitFor(() => expect(proxy.calls).toHaveLength(1));
      timer.abort(new Error(`${proxy.url} ${UPSTREAM_BEARER}`));
      expect((await failed).message).toBe("Provider request timed out or was cancelled.");
      await vi.waitFor(() => expect(proxy.tunnelClosed).toHaveBeenCalledTimes(1));
      expect(clock.mock.calls).toEqual([[8000]]);
      expect(deps.request).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it.each([401, 403, 404, 503])("reports only a safe classification and status for upstream HTTP %i", async (status) => {
    const url = await listen((_request, response) => response.writeHead(status).end(UPSTREAM_BODY));
    const send = createConfiguredJsonRequest({ env: {} });
    const category = status === 401 || status === 403 ? "credentials" : "http";
    const error = await expectFailure(send(url, { headers: { Authorization: `Bearer ${UPSTREAM_BEARER}` } }),
      category, category === "http" ? status : undefined);
    expect(error.message).toBe(category === "credentials" ? "Provider rejected the credentials (HTTP 401/403)."
      : `Provider returned HTTP ${status}. Check the base URL and protocol.`);
  });

  it("classifies invalid or oversized provider JSON without revealing response content", async () => {
    const url = await listen((request, response) => {
      if (request.url === "/oversized") {
        response.writeHead(200, { "Content-Length": String(2 * 1024 * 1024 + 1) }).end(UPSTREAM_BODY);
      } else {
        response.writeHead(200).end(UPSTREAM_BODY);
      }
    });
    const send = createConfiguredJsonRequest({ env: {} });
    for (const target of [url, new URL("/oversized", url)]) {
      expect((await expectFailure(send(target), "json")).message).toBe("Provider returned an invalid or oversized JSON response.");
    }
  });
});
