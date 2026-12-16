import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type ClientRequest, type IncomingMessage, type IncomingHttpHeaders, type Server } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { connect, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { getCACertificates, setDefaultCACertificates, type TLSSocket } from "node:tls";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ConfiguredJsonRequest } from "../src/external/configured-json.js";
import { MAX_FETCH_BODY_BYTES, MAX_FETCH_OUTPUT_BYTES, type PublicFetchDependencies } from "../src/external/public-fetch.js";
import { saveWebConfig, type WebContext } from "../src/external/web-config.js";
import { createWebTools, type WebToolsOptions } from "../src/external/web-tools.js";

const PUBLIC_V4 = { address: "93.184.216.34", family: 4 };
const PUBLIC_V6 = { address: "2606:4700:4700::1111", family: 6 };
const FAKE_V4 = { address: "198.18.0.10", family: 4 };
const FAKE_V6 = { address: "fc00::1", family: 6 };
const OFFLINE_PROXY = "http://127.0.0.1:1";
const SECRET = "demo-model-key-123";
const REDACTED = "[redacted]";
const REDACT = (value: string) => value.replaceAll(SECRET, REDACTED);
const PROXY_HOST = "provider.fixture.test";
const CRLF = String.fromCharCode(13, 10);
const FIXTURE_CA = readFileSync(new URL("./fixtures/provider-proxy/ca.pem", import.meta.url), "utf8");
const FIXTURE_TLS = {
  key: readFileSync(new URL("./fixtures/provider-proxy/server-key.pem", import.meta.url)),
  cert: readFileSync(new URL("./fixtures/provider-proxy/server-cert.pem", import.meta.url)),
};

const localServers: (Server | HttpsServer)[] = [];
const localSockets = new Set<Socket>();
let previousCAs: string[] | undefined;

function trustFixtureCA(): void {
  previousCAs ??= getCACertificates();
  setDefaultCACertificates([FIXTURE_CA]);
}

async function listenLocal(server: Server | HttpsServer): Promise<number> {
  localServers.push(server);
  server.on("connection", (socket) => {
    localSockets.add(socket);
    socket.once("close", () => localSockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return (server.address() as AddressInfo).port;
}

interface Reply { status?: number; headers?: IncomingHttpHeaders; chunks?: Buffer[]; stream?: Readable }
function mockedNetwork(...replies: Reply[]) {
  const lookup = vi.fn<PublicFetchDependencies["lookup"]>().mockResolvedValue([PUBLIC_V4]);
  const streams: Readable[] = [];
  const request = vi.fn<PublicFetchDependencies["request"]>((_protocol, { signal }, onResponse) => {
    const reply = replies.shift();
    if (!reply) throw new Error("No mock response for unexpected request");
    const req = new EventEmitter();
    const res = Object.assign(reply.stream ?? Readable.from(reply.chunks ?? [Buffer.from("page")]), {
      headers: reply.headers ?? { "content-type": "text/plain" }, statusCode: reply.status ?? 200,
    });
    streams.push(res);
    signal?.addEventListener("abort", () => {
      req.emit("error", new Error("mock aborted"));
      res.destroy(new Error("mock aborted"));
    }, { once: true });
    return Object.assign(req, { end: () => onResponse(res as unknown as IncomingMessage) }) as unknown as ClientRequest;
  });
  return { lookup, request, streams };
}

let fixtureRoot: string;
let context: WebContext;
beforeEach(() => {
  fixtureRoot = mkdtempSync(join(tmpdir(), "agent-team-web-tools-"));
  const workspaceRoot = join(fixtureRoot, "workspace");
  const home = join(fixtureRoot, "home");
  mkdirSync(workspaceRoot);
  mkdirSync(home);
  const env = { DEEPSEEK_API_KEY: SECRET };
  context = { workspaceRoot, home, env };
  // Keep unit tests isolated from real machine proxy variables.
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"]) {
    vi.stubEnv(key, "");
  }
});
afterEach(async () => {
  for (const socket of localSockets) socket.destroy();
  await Promise.all(localServers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  })));
  if (previousCAs) setDefaultCACertificates(previousCAs);
  previousCAs = undefined;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(fixtureRoot, { recursive: true, force: true });
});

function mount(network: PublicFetchDependencies, allowedTools: WebToolsOptions["allowedTools"] = ["web_fetch"],
  requestConfiguredJson?: ConfiguredJsonRequest) {
  return createWebTools({ ...context, allowedTools, redact: REDACT, requestConfiguredJson }, network);
}

function fetchTool(network: PublicFetchDependencies) {
  return mount(network)[0]!;
}

describe("web_tools", () => {
  it("mounts only allowed tools and does not infer a search endpoint from credentials", async () => {
    const network = mockedNetwork();
    expect(mount(network, ["read_file"])).toEqual([]);
    expect(mount(network, ["web_fetch"]).map((tool) => tool.name)).toEqual(["web_fetch"]);
    expect(mount(network, ["web_fetch", "web_search"]).map((tool) => tool.name)).toEqual(["web_fetch", "web_search"]);
    const [search] = mount(network, ["web_search"]);
    const result = await search!.execute("id", { query: "news" });
    expect(result.isError).toBe(true);
    expect(result.details.error.code).toBe("web_search_unconfigured");
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining("no search provider route") });
    expect(network.lookup).not.toHaveBeenCalled();
    expect(network.request).not.toHaveBeenCalled();
  });

  it("connects to an approved address with original TLS identity and no credentials", async () => {
    const network = mockedNetwork({
      headers: { "content-type": "text/html; charset=utf-8", "set-cookie": ["still-private"] },
      chunks: [Buffer.from(`<html><head><title>Hidden</title></head><body><script>unsafe</script><p data-x=">">A &amp; ${SECRET} &#x1f642;</p></body></html>`)],
    });
    const result = await fetchTool(network).execute("id", { url: "https://www.example.com/page?q=ok#ignored" });
    expect(result).toMatchObject({
      content: [{ type: "text", text: `A & ${REDACTED} 🙂` }],
      details: { url: "https://www.example.com/page?q=ok", content_type: "text/html", truncated: false },
    });
    expect(network.lookup.mock.calls).toEqual([["www.example.com."]]);
    const [protocol, options] = network.request.mock.calls[0]!;
    expect(protocol).toBe("https:");
    expect(options).toMatchObject({ hostname: PUBLIC_V4.address, family: 4, agent: false, method: "GET",
      path: "/page?q=ok", servername: "www.example.com", rejectUnauthorized: true });
    expect(Object.keys(options.headers ?? {}).sort()).toEqual(["Accept", "Accept-Encoding", "Host"]);
    expect(options.headers).toMatchObject({ Host: "www.example.com", "Accept-Encoding": "identity" });
    expect(options.auth).toBeUndefined();
    expect(options.lookup).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(JSON.stringify(result)).not.toContain("still-private");
  });

  it.each([
    "file:///some/path", "ftp://www.example.com/file", "https://user:pass@www.example.com/",
    "https://@www.example.com/", "https://www.example.com:8443/", " https://www.example.com/",
    "https://www.example.com/" + "a".repeat(4096),
  ])("rejects invalid URL %s before making a request", async (url) => {
    const network = mockedNetwork();
    const result = await fetchTool(network).execute("id", { url });
    expect(result.details.error.code).toBe("web_fetch_invalid_url");
    expect(network.lookup).not.toHaveBeenCalled();
    expect(network.request).not.toHaveBeenCalled();
  });

  it.each([
    "http://127.1/", "http://2130706433/", "http://0x7f000001/", "http://10.0.0.1/",
    "http://172.16.0.1/", "http://192.168.0.1/", "http://100.100.100.200/", "http://169.254.169.254/",
    "http://168.63.129.16/", "http://0.0.0.0/", "http://224.0.0.1/", "http://192.0.2.1/",
    "https://198.18.0.10/", "https://198.19.255.254/", "https://[fc00::1]/",
    "http://[::1]/", "http://[fe80::1]/", "http://[fd00:ec2::254]/", "http://[::ffff:127.0.0.1]/",
    "http://[64:ff9b::a00:1]/", "http://[2002:7f00:1::1]/", "http://[2001::1]/", "http://[2001:db8::1]/",
    "http://[2606:4700:4700:0:200:5efe:7f00:1]/", "http://[2606:4700:4700::5efe:7f00:1]/",
    "http://localhost/", "http://metadata.google.internal/", "http://a.localhost./", "http://a.home.arpa/",
  ])("rejects non-public destination %s before making a request", async (url) => {
    const network = mockedNetwork();
    const result = await fetchTool(network).execute("id", { url });
    expect(result.details.error.code).toBe("web_fetch_blocked_destination");
    expect(network.lookup).not.toHaveBeenCalled();
    expect(network.request).not.toHaveBeenCalled();
  });

  it("does not transmit known secrets in URL query, path, or redirects", async () => {
    const network = mockedNetwork({ status: 302, headers: { location: `/next/${SECRET}` } });
    const tool = fetchTool(network);
    expect((await tool.execute("id", { url: `https://www.example.com/?q=${SECRET}` })).details.error.code).toBe("web_fetch_credentials");
    const encoded = Buffer.from(SECRET).toString("hex").replace(/../gu, "%$&");
    expect((await tool.execute("id", { url: `https://www.example.com/${encoded}` })).details.error.code).toBe("web_fetch_credentials");
    expect(network.request).not.toHaveBeenCalled();
    expect((await tool.execute("id", { url: "https://www.example.com/" })).details.error.code).toBe("web_fetch_credentials");
    expect(network.request).toHaveBeenCalledTimes(1);
  });

  it("fails closed when any returned DNS address is blocked or does not match its family", async () => {
    const network = mockedNetwork();
    network.lookup.mockResolvedValueOnce([PUBLIC_V4, { address: "::ffff:127.0.0.1", family: 6 }]);
    network.lookup.mockResolvedValueOnce([{ ...PUBLIC_V6, family: 4 }]);
    network.lookup.mockResolvedValueOnce([]);
    const tool = fetchTool(network);
    for (let i = 0; i < 3; i++) {
      const result = await tool.execute("id", { url: "https://www.example.com/" });
      expect(result.details.error.code).toBe("web_fetch_blocked_destination");
    }
    expect(network.request).not.toHaveBeenCalled();
  });

  it.each([{ answers: [FAKE_V4] }, { answers: [FAKE_V6, FAKE_V4] }, { answers: [PUBLIC_V4, FAKE_V6, FAKE_V4] }])(
    "allows TUN Fake-IP DNS for public domains by default (allowProxyFakeIpWebFetch: true) ($answers)", async ({ answers }) => {
      const network = mockedNetwork({ chunks: [Buffer.from("tun ok")] });
      network.lookup.mockResolvedValue(answers);
      const result = await fetchTool(network).execute("id", { url: "https://fake-ip.fixture.test/doc" });
      expect(result.isError).toBeFalsy();
      expect(result.content[0]).toMatchObject({ text: "tun ok" });
      expect(network.lookup.mock.calls).toEqual([["fake-ip.fixture.test."]]);
      expect(network.request.mock.calls[0]?.[1]).toMatchObject({
        hostname: FAKE_V4.address,
        family: 4,
        servername: "fake-ip.fixture.test",
        rejectUnauthorized: true,
      });
    });

  it("still blocks unpaired IPv6 Fake-IP and mixed private DNS answers even when allowProxyFakeIpWebFetch is true", async () => {
    const network = mockedNetwork();
    network.lookup.mockResolvedValueOnce([PUBLIC_V4, FAKE_V6]);
    network.lookup.mockResolvedValueOnce([FAKE_V4, { address: "127.0.0.1", family: 4 }]);
    network.lookup.mockResolvedValueOnce([FAKE_V4, { address: "169.254.169.254", family: 4 }]);
    const tool = fetchTool(network);
    for (let i = 0; i < 3; i++) {
      const result = await tool.execute("id", { url: "https://fake-ip.fixture.test/" });
      expect(result.details.error.code).toBe("web_fetch_blocked_destination");
    }
    expect(network.request).not.toHaveBeenCalled();
  });

  it("routes HTTPS and HTTP web_fetch through loopback proxy preserving CONNECT hostname and NO_PROXY when allowProxyFakeIpWebFetch is true", async () => {
    trustFixtureCA();
    const sniObserved: (string | false | null | undefined)[] = [];
    const upstreamHttpsPort = await listenLocal(createHttpsServer(FIXTURE_TLS, (req, res) => {
      sniObserved.push((req.socket as TLSSocket).servername);
      res.writeHead(200, { "content-type": "text/plain" }).end("https via proxy");
    }));

    const connectTargets: string[] = [];
    const httpProxyUrls: string[] = [];
    const proxyServer = createServer((req, res) => {
      httpProxyUrls.push(req.url ?? "");
      res.writeHead(200, { "content-type": "text/plain" }).end("http via proxy");
    });
    proxyServer.on("connect", (req, client, head) => {
      connectTargets.push(req.url ?? "");
      const upstream = connect({ host: "127.0.0.1", port: upstreamHttpsPort });
      localSockets.add(upstream);
      upstream.once("close", () => localSockets.delete(upstream));
      upstream.once("error", () => client.destroy());
      client.once("error", () => upstream.destroy());
      upstream.once("connect", () => {
        client.write("HTTP/1.1 200 Connection Established" + CRLF + CRLF);
        if (head.length) upstream.write(head);
        client.pipe(upstream).pipe(client);
      });
    });
    const proxyPort = await listenLocal(proxyServer);
    const proxyUrl = `http://127.0.0.1:${proxyPort}`;

    const network = mockedNetwork({ chunks: [Buffer.from("direct bypassed")] });
    const proxyTools = createWebTools({
      ...context,
      env: { ...context.env, HTTPS_PROXY: proxyUrl, HTTP_PROXY: proxyUrl, NO_PROXY: "bypass.fixture.test" },
      allowedTools: ["web_fetch"],
      redact: REDACT,
    }, network);
    const tool = proxyTools[0]!;

    // HTTPS via CONNECT keeps original domain and verifies target TLS
    const httpsRes = await tool.execute("id", { url: `https://${PROXY_HOST}/page` });
    expect(httpsRes.isError).toBeFalsy();
    expect(httpsRes.content[0]).toMatchObject({ text: "https via proxy" });
    expect(connectTargets).toEqual([`${PROXY_HOST}:443`]);
    expect(sniObserved).toEqual([PROXY_HOST]);
    expect(network.lookup.mock.calls).toEqual([[`${PROXY_HOST}.`]]);
    expect(network.request).not.toHaveBeenCalled();

    // HTTP via HTTP_PROXY uses absolute-form request
    const httpRes = await tool.execute("id", { url: `http://${PROXY_HOST}/plain` });
    expect(httpRes.isError).toBeFalsy();
    expect(httpRes.content[0]).toMatchObject({ text: "http via proxy" });
    expect(httpProxyUrls).toEqual([`http://${PROXY_HOST}/plain`]);
    expect(network.lookup.mock.calls).toEqual([[`${PROXY_HOST}.`], [`${PROXY_HOST}.`]]);
    expect(network.request).not.toHaveBeenCalled();

    // NO_PROXY bypasses proxy and uses pinned direct fetch
    const bypassRes = await tool.execute("id", { url: "https://bypass.fixture.test/direct" });
    expect(bypassRes.isError).toBeFalsy();
    expect(bypassRes.content[0]).toMatchObject({ text: "direct bypassed" });
    expect(network.lookup.mock.calls).toEqual([[`${PROXY_HOST}.`], [`${PROXY_HOST}.`], ["bypass.fixture.test."]]);
    expect(network.request).toHaveBeenCalledTimes(1);

    // Private literals & .local remain blocked even with proxy configured
    for (const blocked of ["https://198.18.0.10/", "https://127.0.0.1/", "https://169.254.169.254/", "https://intranet.local/"]) {
      expect((await tool.execute("id", { url: blocked })).details.error.code).toBe("web_fetch_blocked_destination");
    }
    expect(connectTargets).toEqual([`${PROXY_HOST}:443`]);
  });

  it.each([{ answers: [FAKE_V4] }, { answers: [FAKE_V6, FAKE_V4] }, { answers: [PUBLIC_V4, FAKE_V4] }])(
    "fails closed on Fake-IP DNS and ignores proxy env when allowProxyFakeIpWebFetch is false ($answers)", async ({ answers }) => {
      await saveWebConfig(context, "workspace", { routes: { allowProxyFakeIpWebFetch: false } });
      const network = mockedNetwork({ chunks: [Buffer.from("strict direct ok")] });
      const strictTools = createWebTools({
        ...context,
        env: { ...context.env, HTTPS_PROXY: OFFLINE_PROXY, HTTP_PROXY: OFFLINE_PROXY },
        allowedTools: ["web_fetch"],
        redact: REDACT,
      }, network);
      const tool = strictTools[0]!;

      network.lookup.mockResolvedValueOnce(answers);
      const blocked = await tool.execute("id", { url: "https://fake-ip.fixture.test/" });
      expect(blocked.details.error.code).toBe("web_fetch_blocked_destination");
      expect(network.request).not.toHaveBeenCalled();

      // Public IP succeeds directly even with OFFLINE_PROXY in env because proxy is ignored when switch is false.
      network.lookup.mockResolvedValueOnce([PUBLIC_V4]);
      const direct = await tool.execute("id", { url: "https://public.fixture.test/" });
      expect(direct.isError).toBeFalsy();
      expect(direct.content[0]).toMatchObject({ text: "strict direct ok" });
    });

  it("blocks a redirect to a DNS Fake-IP when allowProxyFakeIpWebFetch is false without attempting a second connection", async () => {
    await saveWebConfig(context, "workspace", { routes: { allowProxyFakeIpWebFetch: false } });
    const network = mockedNetwork({ status: 302, headers: { location: "https://redirect.fixture.test/next" } });
    network.lookup.mockResolvedValueOnce([PUBLIC_V4]).mockResolvedValueOnce([FAKE_V4]);
    const result = await fetchTool(network).execute("id", { url: "https://initial.fixture.test/" });
    expect(result.details.error.code).toBe("web_fetch_blocked_destination");
    expect(network.lookup.mock.calls).toEqual([["initial.fixture.test."], ["redirect.fixture.test."]]);
    expect(network.request).toHaveBeenCalledTimes(1);
    expect(network.request.mock.calls[0]?.[1]).toMatchObject({ hostname: PUBLIC_V4.address, agent: false });
    expect(network.streams[0]?.destroyed).toBe(true);
  });

  it("applies allowProxyFakeIpWebFetch to configured fetch reader preflight (false blocks Fake-IP, true allows Fake-IP)", async () => {
    await saveWebConfig(context, "workspace", {
      provider: { kind: "fetch", id: "reader", displayName: "Fixture reader", endpoint: "https://reader.fixture.test/read",
        method: "POST", authType: "none", contentPath: "text" },
      routes: { fetch: "reader", fallback: true, allowProxyFakeIpWebFetch: false },
    });
    const network = mockedNetwork();
    const reader = vi.fn<ConfiguredJsonRequest>().mockResolvedValue({ text: "local mock content" });
    const [tool] = mount(network, ["web_fetch"], reader);
    network.lookup.mockResolvedValueOnce([FAKE_V4, FAKE_V6]);
    const blocked = await tool!.execute("id", { url: "https://fake-ip.fixture.test/" });
    expect(blocked.details.error.code).toBe("web_fetch_blocked_destination");
    expect(reader).not.toHaveBeenCalled();
    expect(network.request).not.toHaveBeenCalled();

    // Turning allowProxyFakeIpWebFetch back to true allows Fake-IP domain through reader preflight
    await saveWebConfig(context, "workspace", { routes: { allowProxyFakeIpWebFetch: true } });
    network.lookup.mockResolvedValueOnce([FAKE_V4, FAKE_V6]);
    const approvedFake = await tool!.execute("id", { url: "https://fake-ip.fixture.test/" });
    expect(approvedFake).toMatchObject({ content: [{ type: "text", text: "local mock content" }], details: { provider: "reader" } });
    expect(reader).toHaveBeenCalledTimes(1);

    const approved = await tool!.execute("id", { url: "https://public.fixture.test/" });
    expect(approved).toMatchObject({ content: [{ type: "text", text: "local mock content" }], details: { provider: "reader" } });
    expect(reader).toHaveBeenCalledTimes(2);
    expect(network.request).not.toHaveBeenCalled();
  });

  it("revalidates a same-host redirect instead of trusting an earlier DNS result", async () => {
    const network = mockedNetwork({ status: 302, headers: { location: "/other" } });
    network.lookup.mockResolvedValueOnce([PUBLIC_V4]).mockResolvedValueOnce([{ address: "10.0.0.20", family: 4 }]);
    const result = await fetchTool(network).execute("id", { url: "https://www.example.com/" });
    expect(result.details.error.code).toBe("web_fetch_blocked_destination");
    expect(network.lookup.mock.calls).toEqual([["www.example.com."], ["www.example.com."]]);
    expect(network.request).toHaveBeenCalledTimes(1);
    expect(network.streams[0]?.destroyed).toBe(true);
  });

  it("pins public cross-host redirects separately and never carries a response cookie forward", async () => {
    const network = mockedNetwork({ status: 307, headers: { location: "https://other.example.org/page", "set-cookie": ["private"] } }, {});
    network.lookup.mockResolvedValueOnce([PUBLIC_V4]).mockResolvedValueOnce([PUBLIC_V6]);
    const result = await fetchTool(network).execute("id", { url: "http://www.example.com/" });
    expect(result.details.url).toBe("https://other.example.org/page");
    expect(network.lookup.mock.calls).toEqual([["www.example.com."], ["other.example.org."]]);
    const options = network.request.mock.calls[1]![1];
    expect(options).toMatchObject({ hostname: PUBLIC_V6.address, family: 6, servername: "other.example.org" });
    expect(options.headers).not.toHaveProperty("Cookie");
  });

  it("limits redirects and refuses non-UTF-8, binary, or compressed bodies", async () => {
    const redirect = { status: 302, headers: { location: "/loop" } };
    const network = mockedNetwork(redirect, redirect, redirect, redirect,
      { headers: { "content-type": "image/png" } },
      { headers: { "content-type": "text/plain", "content-encoding": "gzip" } },
      { chunks: [Buffer.from([0xC0, 0xAF])] }, { chunks: [Buffer.from([0])] });
    const tool = fetchTool(network);
    const params = { url: "http://www.example.com/" };
    expect((await tool.execute("id", params)).details.error.code).toBe("web_fetch_redirect");
    expect(network.request).toHaveBeenCalledTimes(4);
    for (let i = 0; i < 4; i++) {
      expect((await tool.execute("id", params)).details.error.code).toBe("web_fetch_unsupported_content");
    }
    expect(network.streams.every((stream) => stream.destroyed)).toBe(true);
  });

  it("bounds declared and streamed bodies and UTF-8 output after redaction", async () => {
    const bytes = Buffer.from("界".repeat(MAX_FETCH_OUTPUT_BYTES));
    const network = mockedNetwork(
      { headers: { "content-type": "text/plain", "content-length": String(MAX_FETCH_BODY_BYTES + 1) } },
      { chunks: [Buffer.alloc(MAX_FETCH_BODY_BYTES), Buffer.from("x")] },
      { chunks: [bytes] },
    );
    const tool = fetchTool(network);
    const params = { url: "http://www.example.com/" };
    for (let i = 0; i < 2; i++) {
      expect((await tool.execute("id", params)).details.error.code).toBe("web_fetch_body_too_large");
    }
    const result = await tool.execute("id", params);
    const item = result.content[0];
    expect(item?.type).toBe("text");
    const text = item?.type === "text" ? item.text : "";
    expect(result.details).toMatchObject({ bytes_read: bytes.length, truncated: true });
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_FETCH_OUTPUT_BYTES);
    expect(text).toMatch(/^界+\n\[truncated\]$/u);
  });

  it("cancels a pending lookup and masks raw resolver errors", async () => {
    const network = mockedNetwork();
    network.lookup.mockImplementationOnce(() => new Promise(() => {})).mockRejectedValueOnce(new Error(SECRET));
    const tool = fetchTool(network);
    const params = { url: "http://www.example.com/" };
    const abort = new AbortController();
    const pending = tool.execute("id", params, abort.signal);
    await Promise.resolve();
    abort.abort(new Error(SECRET));
    expect((await pending).details.error.code).toBe("web_tool_aborted");
    const failed = await tool.execute("id", params);
    expect(failed.details.error.code).toBe("web_fetch_network_error");
    expect(JSON.stringify(failed)).not.toContain(SECRET);
    expect(network.request).not.toHaveBeenCalled();
  });

  it("enforces one deadline across redirects and body streaming", async () => {
    const timeout = new AbortController();
    const clock = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
    const stream = new Readable({ read() {} });
    const network = mockedNetwork({ status: 302, headers: { location: "/body" } }, { stream });
    const pending = fetchTool(network).execute("id", { url: "http://www.example.com/" });
    await vi.waitFor(() => expect(network.request).toHaveBeenCalledTimes(2), { timeout: 500 });
    timeout.abort();
    expect(clock.mock.calls).toEqual([[8000]]);
    expect(network.request.mock.calls.map(([, options]) => options.signal)).toEqual([timeout.signal, timeout.signal]);
    expect((await pending).details.error.code).toBe("web_fetch_timeout");
    expect(stream.destroyed).toBe(true);
  });
});
