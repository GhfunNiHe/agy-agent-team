import {
  normalizeContext, type Api, type FetchFunction, type Model, type SimpleStreamOptions, type Usage,
} from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExternalProtocol } from '../src/external/config.js';
import { createExternalModel } from '../src/external/model-factory.js';

// Reserved domain and fictional inputs only. This probes SDK serialization and
// parsing, not actual cache hits, minimum prefix length, retention or billing.
const ORIGIN = 'https://cache-probe.example.test';
const MODEL_ID = 'fictional-model';
const SESSION_ID = 'offline-probe-session';
const ANSWER = 'The lantern is amber.';
const SYSTEM = 'Describe the imaginary lantern exhibit.';
const TURNS = ['What is on display?', 'A paper lantern.', 'What color is it?', ANSWER, 'What shape is it?'];
const TOOLS = ['lookup_color', 'lookup_shape'].map((name) => ({
  name,
  description: 'Look up a property of the fictional exhibit.',
  parameters: {
    type: 'object',
    properties: { exhibit: { type: 'string' } },
    required: ['exhibit'],
  },
}));

type ProbeOptions = Pick<SimpleStreamOptions, 'cacheRetention' | 'sessionId'>;

function transcript(model: Model<Api>, turnCount: number) {
  return normalizeContext({
    systemPrompt: SYSTEM,
    tools: TOOLS,
    messages: TURNS.slice(0, turnCount).map((text, index) => index % 2 === 0
      ? { role: 'user', content: text, timestamp: index }
      : {
          role: 'assistant', content: [{ type: 'text', text }], timestamp: index,
          api: model.api, provider: model.provider, model: model.id, stopReason: 'stop',
          usage: { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0, cost: ZERO_COST },
        }),
  });
}

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, totalFromProvider: false };

type Event = { type: string } & Record<string, unknown>;
const data = (value: object) => `data: ${JSON.stringify(value)}\n\n`;
const namedEvent = (event: Event) => `event: ${event.type}\n${data(event)}`;

function fixture(protocol: ExternalProtocol, options: ProbeOptions): Response {
  let frames: string[];
  switch (protocol) {
    case 'anthropic-messages': {
      const uncached = options.cacheRetention === 'none';
      frames = [
        { type: 'message_start', message: {
          id: 'msg_fixture', type: 'message', role: 'assistant', model: MODEL_ID,
          content: [], stop_reason: null, stop_sequence: null,
          usage: {
            input_tokens: uncached ? 42 : 12, output_tokens: 0,
            cache_read_input_tokens: uncached ? null : 20,
            cache_creation_input_tokens: uncached ? null : 10,
            cache_creation: uncached ? null : {
              ephemeral_1h_input_tokens: options.cacheRetention === 'long' ? 10 : 0,
              ephemeral_5m_input_tokens: options.cacheRetention === 'long' ? 0 : 10,
            },
          },
        } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: ANSWER } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 8 } },
        { type: 'message_stop' },
      ].map(namedEvent);
      break;
    }
    case 'openai-responses': {
      // cache_write_tokens is a compatible-proxy extension, not an assertion
      // that the upstream OpenAI service emits write counts.
      const proxyWrite = options.cacheRetention === 'long';
      const textPart = { type: 'output_text', text: ANSWER, annotations: [], logprobs: [] };
      const item = { id: 'msg_fixture', type: 'message', role: 'assistant' };
      const completeItem = { ...item, status: 'completed', content: [textPart] };
      const response = {
        id: 'resp_fixture', object: 'response', created_at: 0, model: MODEL_ID,
        error: null, incomplete_details: null, tools: [], parallel_tool_calls: false,
      };
      frames = ([
        { type: 'response.created', response: { ...response, status: 'in_progress', output: [], usage: null } },
        { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
        { type: 'response.content_part.added', item_id: item.id, output_index: 0, content_index: 0, part: { ...textPart, text: '' } },
        { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: ANSWER, logprobs: [] },
        { type: 'response.output_text.done', item_id: item.id, output_index: 0, content_index: 0, text: ANSWER, logprobs: [] },
        { type: 'response.content_part.done', item_id: item.id, output_index: 0, content_index: 0, part: textPart },
        { type: 'response.output_item.done', output_index: 0, item: completeItem },
        { type: 'response.completed', response: {
          ...response, status: 'completed', output: [completeItem],
          usage: {
            input_tokens: 42, output_tokens: 8, total_tokens: 50,
            input_tokens_details: { cached_tokens: 20, ...(proxyWrite ? { cache_write_tokens: 10 } : {}) },
            output_tokens_details: { reasoning_tokens: 0 },
          },
        } },
      ] satisfies Event[]).map((event, sequence_number) => namedEvent({ ...event, sequence_number }));
      break;
    }
    case 'openai-completions': {
      const chunk = { id: 'chatcmpl_fixture', object: 'chat.completion.chunk', model: MODEL_ID, created: 0 };
      frames = [
        data({ ...chunk, choices: [{ index: 0, delta: { role: 'assistant', content: ANSWER }, finish_reason: null }], usage: null }),
        data({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: null }),
        data({ ...chunk, choices: [], usage: {
          prompt_tokens: 42, completion_tokens: 8, total_tokens: 50,
          // Same compatible-proxy extension as the Responses fixture.
          prompt_tokens_details: {
            cached_tokens: 20, ...(options.cacheRetention === 'long' ? { cache_write_tokens: 10 } : {}),
          },
          completion_tokens_details: { reasoning_tokens: 0 },
        } }),
        'data: [DONE]\n\n',
      ];
      break;
    }
    case 'google-generative-ai':
      frames = [
        data({ candidates: [{ index: 0, content: { role: 'model', parts: [{ text: ANSWER }] } }] }),
        data({ candidates: [{ index: 0, finishReason: 'STOP' }], usageMetadata: {
          promptTokenCount: 42, candidatesTokenCount: 8, cachedContentTokenCount: 20, totalTokenCount: 50,
        } }),
      ];
      break;
  }
  const encoder = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      controller.close();
    },
  }), { headers: { 'content-type': 'text/event-stream' } });
}

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Expected a fixture request object');
  }
  return value as Record<string, unknown>;
}

function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('Expected a fixture request array');
  return value;
}

function summarizeContent(content: unknown, expectedText: string) {
  if (typeof content === 'string') return { kind: 'string', matchesFixture: content === expectedText };
  return array(content).map((entry) => {
    const block = object(entry);
    const kind = [undefined, 'text', 'input_text', 'output_text'].includes(block.type as string | undefined)
      ? block.type : 'unexpected';
    return { fields: Object.keys(block).filter((key) => key !== 'cache_control'), kind, matchesFixture: block.text === expectedText };
  });
}

function cacheMarkers(value: unknown, path = ''): { path: string; fields: string[]; ephemeral: boolean; ttl: string }[] {
  if (Array.isArray(value)) return value.flatMap((item, index) => cacheMarkers(item, `${path}[${index}]`));
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, child]) => {
    const next = path ? `${path}.${key}` : key;
    if (key !== 'cache_control') return cacheMarkers(child, next);
    const marker = object(child);
    return [{ path: next, fields: Object.keys(marker), ephemeral: marker.type === 'ephemeral',
      ttl: marker.ttl === undefined ? 'absent' : marker.ttl === '1h' ? '1h' : 'unexpected' }];
  });
}

// Keep only ordered fields, counts, structural tags and fixture-equality flags.
// Never retain the serialized request, the parsed body or any header values.
function summarizeRequest(protocol: ExternalProtocol, input: Parameters<FetchFunction>[0], init: Parameters<FetchFunction>[1]) {
  const url = new URL(input instanceof Request ? input.url : input);
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  const wire = init?.body;
  if (typeof wire !== 'string') throw new Error('Expected a JSON string from the fixture SDK');
  let body: Record<string, unknown>;
  try { body = object(JSON.parse(wire)); } catch { throw new Error('Could not parse fixture request JSON'); }
  const anthropic = protocol === 'anthropic-messages';
  const responses = protocol === 'openai-responses';
  const google = protocol === 'google-generative-ai';
  const messages = array(body[google ? 'contents' : responses ? 'input' : 'messages']).map(object);
  const inlineSystem = !anthropic && !google ? messages.shift() : undefined;
  const instruction = google ? object(body.systemInstruction).parts : anthropic ? body.system : inlineSystem?.content;
  const wrappedTools = array(body.tools).map(object);
  const declarations = google ? array(wrappedTools[0]?.functionDeclarations).map(object) : wrappedTools;
  const tools = declarations.map((entry, index) => {
    const definition = !anthropic && !responses && !google ? object(entry.function) : entry;
    const schema = object(definition[anthropic ? 'input_schema' : google ? 'parametersJsonSchema' : 'parameters']);
    return {
      fields: Object.keys(entry).filter((key) => key !== 'cache_control'),
      schemaFields: Object.keys(schema), propertyFields: Object.keys(object(schema.properties)),
      matchesFixture: definition.name === TOOLS[index]?.name && definition.description === TOOLS[index]?.description,
    };
  });
  return {
    expectedOrigin: url.origin === ORIGIN && !url.username && !url.password && !url.hash,
    path: url.pathname,
    queryKeys: [...url.searchParams.keys()],
    method: init?.method,
    redirect: init?.redirect,
    headerNames: [...headers.keys()], // Fetch Headers iteration order, not HTTP wire order.
    jsonContentType: headers.get('content-type')?.startsWith('application/json'),
    bodyKeys: Object.keys(body),
    promptKey: body.prompt_cache_key === undefined ? 'absent' : body.prompt_cache_key === SESSION_ID ? 'session' : 'unexpected',
    retention: body.prompt_cache_retention === undefined ? 'absent' : body.prompt_cache_retention === '24h' ? '24h' : 'unexpected',
    markers: cacheMarkers(body),
    system: summarizeContent(instruction, SYSTEM),
    inlineSystemRole: inlineSystem === undefined ? 'separate' : inlineSystem.role === 'system' ? 'system' : 'unexpected',
    toolGroupCount: wrappedTools.length,
    tools,
    messages: messages.map((item, index) => ({
      role: ['user', 'assistant', 'model'].includes(String(item.role)) ? item.role : 'unexpected',
      fields: Object.keys(item),
      content: summarizeContent(item[google ? 'parts' : 'content'], TURNS[index]!),
    })),
  };
}

const PROBES = [
  {
    protocol: 'anthropic-messages', endpoint: '/v1/messages', query: ['beta'],
    headers: ['accept', 'anthropic-version', 'content-type', 'x-api-key'], auth: 'x-api-key',
    body: ['model', 'messages', 'max_tokens', 'stream', 'system', 'tools'],
    toolFields: ['name', 'description', 'eager_input_streaming', 'input_schema'], assistantRole: 'assistant',
    systemKind: 'text', userKind: 'text', assistantKind: 'text',
  },
  {
    protocol: 'openai-responses', endpoint: '/v1/responses', query: [],
    headers: ['accept', 'authorization', 'content-type'], auth: 'authorization',
    body: ['model', 'input', 'stream', 'store', 'max_output_tokens', 'tools'],
    toolFields: ['type', 'name', 'description', 'parameters'], assistantRole: 'assistant',
    systemKind: 'string', userKind: 'input_text', assistantKind: 'output_text',
  },
  {
    protocol: 'openai-completions', endpoint: '/v1/chat/completions', query: [],
    headers: ['accept', 'authorization', 'content-type'], auth: 'authorization',
    body: ['model', 'messages', 'stream', 'stream_options', 'store', 'max_completion_tokens', 'tools'],
    toolFields: ['type', 'function'], assistantRole: 'assistant',
    systemKind: 'string', userKind: 'string', assistantKind: 'string',
  },
  {
    protocol: 'google-generative-ai', endpoint: `/v1beta/models/${MODEL_ID}:streamGenerateContent`, query: ['alt'],
    headers: ['content-type', 'x-goog-api-client', 'x-goog-api-key'], auth: 'x-goog-api-key',
    body: ['contents', 'systemInstruction', 'tools', 'generationConfig'],
    toolFields: ['name', 'description', 'parametersJsonSchema'], assistantRole: 'model',
    systemKind: undefined, userKind: undefined, assistantKind: undefined,
  },
] as const;

function expectedContent(kind: string | undefined) {
  if (kind === 'string') return { kind, matchesFixture: true };
  const fields = kind === undefined ? ['text'] : kind === 'output_text' ? ['type', 'text', 'annotations'] : ['type', 'text'];
  return [{ kind, fields, matchesFixture: true }];
}

function expectedUsage(protocol: ExternalProtocol, options: ProbeOptions): Usage {
  const anthropic = protocol === 'anthropic-messages';
  const openai = protocol === 'openai-completions' || protocol === 'openai-responses';
  const long = options.cacheRetention === 'long';
  const noAnthropicCache = anthropic && options.cacheRetention === 'none';
  const cacheRead = noAnthropicCache ? 0 : 20;
  const cacheWrite = (anthropic && !noAnthropicCache) || (openai && long) ? 10 : 0;
  return {
    input: 42 - cacheRead - cacheWrite, output: 8, cacheRead, cacheWrite, totalTokens: 50, cost: ZERO_COST,
    ...(anthropic ? { cacheWrite1h: long ? 10 : 0 } : { reasoning: 0 }),
  };
}

describe('prompt caching protocol probe (local mock, pi-ai 1.8)', () => {
  beforeEach(() => {
    // Fail closed even if an adapter unexpectedly omits the injected fetch.
    vi.stubGlobal('fetch', async () => { throw new Error('Global fetch is forbidden in this probe'); });
    for (const name of [
      'PI_CACHE_RETENTION', 'OPENAI_CUSTOM_HEADERS', 'OPENAI_ORG_ID', 'OPENAI_PROJECT_ID',
      'ANTHROPIC_CUSTOM_HEADERS', 'GOOGLE_GENAI_DEBUG', 'GOOGLE_API_KEY', 'GEMINI_API_KEY',
    ]) vi.stubEnv(name, undefined);
    vi.stubEnv('OPENAI_LOG', 'off');
    vi.stubEnv('ANTHROPIC_LOG', 'off');
    vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', 'false');
    vi.stubEnv('GOOGLE_GENAI_USE_ENTERPRISE', 'false');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it.each(PROBES)('$protocol: wire structure, cache options and final usage', async (probe) => {
    const { protocol } = probe;
    const runtime = createExternalModel({
      alias: 'cache-probe', protocol, modelId: MODEL_ID, contextWindow: 32_000,
      maxTokens: 256, maxTurns: 3, allowedTools: [],
      baseUrl: protocol.startsWith('openai') ? `${ORIGIN}/v1` : ORIGIN,
    }, ['local', 'fixture', 'only'].join('-'));

    async function run(options: ProbeOptions = {}, turnCount = 3) {
      const requests: ReturnType<typeof summarizeRequest>[] = [];
      const fetch: FetchFunction = async (input, init) => {
        requests.push(summarizeRequest(protocol, input, init));
        return fixture(protocol, options);
      };
      const stream = await runtime.streamFn(runtime.model, transcript(runtime.model, turnCount), {
        ...options, fetch, maxRetries: 0,
      });
      const events: string[] = [];
      for await (const event of stream) events.push(event.type);
      // Assert only event types before inspecting the final result, never dump SDK errors.
      expect(events).toEqual(['start', 'text_start', 'text_delta', 'text_end', 'done']);
      const result = await stream.result();
      expect(result.content.some((block) => block.type === 'text' && block.text === ANSWER)).toBe(true);
      expect(result.usage).toEqual(expectedUsage(protocol, options));
      expect(requests).toHaveLength(1);
      const request = requests[0]!;
      expect(request.expectedOrigin).toBe(true);
      expect(request.path).toBe(probe.endpoint);
      expect(request.queryKeys).toEqual(probe.query);
      expect(request.method).toBe('POST');
      expect(request.redirect).toBe('manual');
      expect(request.jsonContentType).toBe(true);
      const observedAuth = request.headerNames.filter((name) => ['authorization', 'x-api-key', 'x-goog-api-key'].includes(name));
      expect(observedAuth).toEqual([probe.auth]);
      expect(request.headerNames.filter((name) => probe.headers.some((header) => header === name))).toEqual(probe.headers);
      return request;
    }

    const initial = await run();
    const extended = await run({}, 5);
    const session = await run({ sessionId: SESSION_ID });
    expect(await run({ cacheRetention: 'short', sessionId: SESSION_ID })).toEqual(session);
    const long = await run({ cacheRetention: 'long', sessionId: SESSION_ID });
    const none = await run({ cacheRetention: 'none', sessionId: SESSION_ID });
    const anthropic = protocol === 'anthropic-messages';
    const responses = protocol === 'openai-responses';
    const openai = responses || protocol === 'openai-completions';

    for (const request of [initial, extended, session, long, none]) {
      const turnCount = request === extended ? 5 : 3;
      const extraKeys = request === long && openai ? ['prompt_cache_key', 'prompt_cache_retention']
        : request === session && responses ? ['prompt_cache_key'] : [];
      // OpenAI cache hints, when present, sit immediately after stream.
      expect(request.bodyKeys).toEqual([...probe.body.slice(0, 3), ...extraKeys, ...probe.body.slice(3)]);
      expect(request.promptKey).toBe(extraKeys.includes('prompt_cache_key') ? 'session' : 'absent');
      expect(request.retention).toBe(extraKeys.includes('prompt_cache_retention') ? '24h' : 'absent');
      const affinity = request.headerNames.filter((name) => ['session-id', 'session_id', 'x-client-request-id', 'x-session-id', 'x-session-affinity'].includes(name));
      expect(affinity).toEqual(responses && (request === session || request === long) ? ['session-id', 'x-client-request-id'] : []);

      const markerPaths = anthropic && request !== none ? [
        `messages[${turnCount - 1}].content[0].cache_control`, 'system[0].cache_control', 'tools[1].cache_control',
      ] : [];
      expect(request.markers).toEqual(markerPaths.map((path) => ({
        path, ephemeral: true, fields: request === long ? ['type', 'ttl'] : ['type'], ttl: request === long ? '1h' : 'absent',
      })));
      expect(request.inlineSystemRole).toBe(openai ? 'system' : 'separate');
      expect(request.system).toEqual(expectedContent(probe.systemKind));
      expect(request.toolGroupCount).toBe(protocol === 'google-generative-ai' ? 1 : 2);
      expect(request.tools).toEqual(Array.from({ length: 2 }, () => expect.objectContaining({
        fields: probe.toolFields, propertyFields: ['exhibit'], matchesFixture: true,
      })));
      expect(request.messages).toHaveLength(turnCount);
      request.messages.forEach((message, index) => {
        const user = index % 2 === 0;
        expect(message.role).toBe(user ? 'user' : probe.assistantRole);
        // Anthropic wraps the final user string in a text block to carry its marker.
        const kind = anthropic && user && (request === none || index !== turnCount - 1)
          ? 'string' : user ? probe.userKind : probe.assistantKind;
        expect(message.content).toEqual(expectedContent(kind));
      });
    }
    expect(extended.system).toEqual(initial.system);
    expect(extended.tools).toEqual(initial.tools);
    if (anthropic) {
      // The old tail loses cache_control and reverts to a string on extension;
      // only the first two conversation items keep the identical wire shape.
      expect(extended.messages.slice(0, 2)).toEqual(initial.messages.slice(0, 2));
      expect(extended.messages[2]?.content).toEqual(expectedContent('string'));
      expect(initial.messages[2]?.content).toEqual(expectedContent('text'));
    } else {
      expect(extended.messages.slice(0, initial.messages.length)).toEqual(initial.messages);
    }
  });
});
