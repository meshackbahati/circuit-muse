/**
 * The agent must never ship a bundled model catalogue. Model identifiers are
 * either chosen by the user or discovered from the configured provider API at
 * runtime, so these tests exercise resolution and discovery rather than a
 * fixed list of names that would go stale.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildOpenAIMessages, resolveModel } from '../agent/providers/base';
import { createProvider, listProviderModels, PROVIDER_DEFAULTS } from '../agent/providers/registry';
import { AnthropicProvider } from '../agent/providers/anthropic';
import { OpenAICompatibleProvider } from '../agent/providers/openai';
import { buildGeminiContents, GeminiProvider } from '../agent/providers/gemini';
import type { LLMProvider, Message, ProviderConfig } from '../agent/types';

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubProvider(models: string[]): LLMProvider {
  return {
    id: 'custom',
    chatStream: async function* () {},
    chat: async () => ({
      id: 'stub',
      role: 'assistant',
      content: '',
      timestamp: 0,
    }),
    listModels: async () => models,
  };
}

describe('model resolution', () => {
  it('uses the explicitly configured model and does not query the API', async () => {
    const provider = stubProvider(['api-first']);
    const listModels = vi.spyOn(provider, 'listModels');
    await expect(resolveModel(provider, '  user-typed-model  ')).resolves.toBe('user-typed-model');
    expect(listModels).not.toHaveBeenCalled();
  });

  it('falls back to the first model advertised by the API', async () => {
    await expect(resolveModel(stubProvider(['api-first', 'api-second']))).resolves.toBe('api-first');
  });

  it('fails with an actionable message when neither source supplies a model', async () => {
    await expect(resolveModel(stubProvider([]))).rejects.toThrow(/AI Provider Settings/);
  });
});

describe('provider configuration', () => {
  it('does not hardcode model defaults for any provider', () => {
    for (const defaults of Object.values(PROVIDER_DEFAULTS)) {
      expect(defaults).not.toHaveProperty('model');
    }
  });

  it('deduplicates and sorts models returned by an OpenAI-compatible API', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ id: 'zeta' }, { id: 'alpha' }, { id: 'alpha' }] }),
    }));
    const config: ProviderConfig = {
      id: 'openai',
      name: 'OpenAI',
      apiKey: 'sk-test',
      baseUrl: 'https://api.openai.com',
      enabled: false,
    };
    await expect(listProviderModels(config)).resolves.toEqual(['alpha', 'zeta']);
  });

  it('reads installed tags from the Ollama API', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ models: [{ name: 'qwen:7b' }, { name: 'llama:latest' }] }),
    }));
    const config: ProviderConfig = {
      id: 'ollama',
      name: 'Ollama',
      baseUrl: 'http://localhost:11434',
      enabled: false,
    };
    await expect(listProviderModels(config)).resolves.toEqual(['llama:latest', 'qwen:7b']);
  });

  it('returns an empty catalogue when the API request fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    const config: ProviderConfig = {
      id: 'anthropic',
      name: 'Anthropic',
      apiKey: 'sk-test',
      enabled: false,
    };
    await expect(listProviderModels(config)).resolves.toEqual([]);
  });
});

describe('provider API model endpoints', () => {
  it('sends the Anthropic headers when listing models', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ id: 'claude-x' }] }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const provider = new AnthropicProvider('sk-test');
    await expect(provider.listModels()).resolves.toEqual(['claude-x']);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.anthropic.com/v1/models',
      expect.objectContaining({
        headers: expect.objectContaining({
          'x-api-key': 'sk-test',
          'anthropic-dangerous-direct-browser-access': 'true',
        }),
      })
    );
  });

  it('authenticates the OpenAI-compatible model endpoint', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ id: 'gpt-x' }] }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const provider = new OpenAICompatibleProvider('openai', 'https://api.openai.com', 'sk-test');
    await expect(provider.listModels()).resolves.toEqual(['gpt-x']);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.openai.com/v1/models',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer sk-test' }),
      })
    );
  });

  it('lists only chat-capable Gemini models returned by the API', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        models: [
          { name: 'models/gemini-4-argon', supportedActions: ['generateContent'] },
          { name: 'models/gemini-embedding-2', supportedActions: ['embedContent'] },
        ],
      }),
    }));
    await expect(new GeminiProvider('key').listModels()).resolves.toEqual(['gemini-4-argon']);
  });
});

describe('cross-provider tool history', () => {
  function message(role: Message['role'], content: string, extra: Partial<Message> = {}): Message {
    return { id: 'm', role, content, timestamp: 0, ...extra };
  }

  it('keeps tool results whose call id matches an assistant turn', () => {
    const history = buildOpenAIMessages([
      message('assistant', '', {
        toolCalls: [{ id: 'call-1', type: 'function', function: { name: 'read_code', arguments: '{}' } }],
      }),
      message('tool', '{"files":[]}', { toolCallId: 'call-1' }),
    ]);
    expect(history[0].tool_calls[0].id).toBe('call-1');
    expect(history[1]).toMatchObject({ role: 'tool', tool_call_id: 'call-1' });
  });

  it('relabels an orphaned tool result instead of sending an invalid call id', () => {
    const history = buildOpenAIMessages([
      message('tool', 'orphan result', { toolCallId: 'missing' }),
    ]);
    expect(history).toEqual([{ role: 'user', content: 'orphan result' }]);
  });
});

describe('Gemini history', () => {
  it('replies to function calls with native function response parts', () => {
    const history = buildGeminiContents([
      {
        id: '1', role: 'assistant', content: '', timestamp: 0,
        toolCalls: [{ id: 'call-1', type: 'function', function: { name: 'read_code', arguments: '{"board":"b1"}' } }],
      },
      { id: '2', role: 'tool', content: '{"files":[]}', toolCallId: 'call-1', timestamp: 0 },
    ]);
    expect(history[0].role).toBe('model');
    expect(history[0].parts[0].functionCall.name).toBe('read_code');
    expect(history[0].parts[0].functionCall.args).toEqual({ board: 'b1' });
    expect(history[1].role).toBe('user');
    expect(history[1].parts[0].functionResponse.id).toBe('call-1');
    expect(history[1].parts[0].functionResponse.name).toBe('read_code');
    expect(history[1].parts[0].functionResponse.response.result).toContain('files');
  });

  it('never sends more function responses than function calls', () => {
    const history = buildGeminiContents([
      {
        id: '1', role: 'assistant', content: '', timestamp: 0,
        toolCalls: [
          { id: 'same', type: 'function', function: { name: 'read_code', arguments: '{}' } },
          { id: 'same', type: 'function', function: { name: 'read_code', arguments: '{}' } },
        ],
      },
      { id: '2', role: 'tool', content: 'first', toolCallId: 'same', timestamp: 0 },
      { id: '3', role: 'tool', content: 'second', toolCallId: 'same', timestamp: 0 },
      { id: '4', role: 'assistant', content: '', timestamp: 0,
        toolCalls: [{ id: 'no-result', type: 'function', function: { name: 'check_wiring', arguments: '{}' } }] },
    ]);
    const calls = history.flatMap((c) => c.parts.filter((p: any) => p.functionCall));
    const responses = history.flatMap((c) => c.parts.filter((p: any) => p.functionResponse));
    expect(responses).toHaveLength(calls.length);
    expect(calls).toHaveLength(1);
  });

  it('keeps orphan tool results as text', () => {
    const history = buildGeminiContents([
      { id: '1', role: 'tool', content: 'orphan', toolCallId: 'missing', timestamp: 0 },
    ]);
    expect(history[0].parts[0].text).toContain('orphan');
  });
});

describe('NVIDIA NIM provider', () => {
  it('routes through the OpenAI-compatible endpoint without a bundled model', () => {
    const provider = createProvider({
      id: 'nvidia',
      name: 'NVIDIA NIM',
      apiKey: 'nvapi-test',
      enabled: true,
    });
    expect(provider).not.toBeNull();
    expect(provider?.id).toBe('nvidia');
    expect(PROVIDER_DEFAULTS.nvidia).not.toHaveProperty('model');
  });

  it('discovers models through the local engine because NVIDIA sends no CORS headers', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ id: 'nvidia/model-b' }, { id: 'nvidia/model-a' }] }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const provider = new OpenAICompatibleProvider(
      'nvidia', 'https://integrate.api.nvidia.com', 'nvapi-test', { nvidiaProxy: true },
    );
    await expect(provider.listModels()).resolves.toEqual(['nvidia/model-a', 'nvidia/model-b']);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toMatch(/\/api\/ai\/nvidia\/models$/);
    expect(JSON.parse(String(init?.body))).toEqual({
      url: 'https://integrate.api.nvidia.com/v1/models',
      api_key: 'nvapi-test',
    });
  });

  it('streams tool calls back through the proxy unchanged', async () => {
    const sse = [
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call-1","type":"function","function":{"name":"add_board","arguments":"{\\"board_type\\":"}}]},"finish_reason":null}]}',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"arduino-uno\\"}"}}]},"finish_reason":"tool_calls"}]}',
      'data: [DONE]',
      '',
    ].join('\n\n');
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(sse));
          controller.close();
        },
      }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const provider = new OpenAICompatibleProvider(
      'nvidia', 'https://integrate.api.nvidia.com', 'nvapi-test', { nvidiaProxy: true },
    );
    const reply = await provider.chat({
      model: 'nvidia/model-a',
      messages: [{ id: 'u', role: 'user', content: 'Add an Uno', timestamp: 0 }],
    });
    expect(reply.toolCalls?.[0].function).toEqual({
      name: 'add_board',
      arguments: '{"board_type":"arduino-uno"}',
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toMatch(/\/api\/ai\/nvidia\/chat$/);
    expect(JSON.parse(String(init?.body)).url).toBe(
      'https://integrate.api.nvidia.com/v1/chat/completions',
    );
  });

  it('keeps every other OpenAI-compatible provider on the direct endpoint', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ id: 'gpt-x' }] }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const provider = new OpenAICompatibleProvider('openai', 'https://api.openai.com', 'sk-test');
    await provider.listModels();
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.openai.com/v1/models');
  });
});

describe('custom OpenAI-compatible base URLs', () => {
  it('does not repeat /v1 when the settings value already ends with it', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ id: 'model-a' }] }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const provider = new OpenAICompatibleProvider(
      'custom', 'https://apihub.agnes-ai.com/v1', 'sk-test',
    );
    await provider.listModels();
    expect(fetchMock.mock.calls[0][0]).toBe('https://apihub.agnes-ai.com/v1/models');
  });

  it('accepts a full chat endpoint pasted from provider documentation', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ id: 'model-a' }] }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const provider = new OpenAICompatibleProvider(
      'custom', 'https://api.example.com/v1/chat/completions/', 'sk-test',
    );
    await provider.listModels();
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.example.com/v1/models');
  });

  it('keeps a version segment that is not at the end of the path', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ id: 'model-a' }] }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const provider = new OpenAICompatibleProvider(
      'openrouter', 'https://openrouter.ai/api', 'sk-test',
    );
    await provider.listModels();
    expect(fetchMock.mock.calls[0][0]).toBe('https://openrouter.ai/api/v1/models');
  });

  it('reports the provider message from a JSON error body', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      text: async () => JSON.stringify({
        error: { message: 'Invalid URL (POST /v1/v1/chat/completions)' },
      }),
    }));
    const provider = new OpenAICompatibleProvider(
      'custom', 'https://apihub.agnes-ai.com/v1', 'sk-test',
    );
    await expect(provider.chat({
      model: 'model-a',
      messages: [{ id: 'u', role: 'user', content: 'hello', timestamp: 0 }],
    })).rejects.toThrow('custom API error 404: Invalid URL');
  });
});
