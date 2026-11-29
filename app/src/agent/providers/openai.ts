import type { LLMProvider, ChatParams, StreamChunk, Message, ProviderId } from '../types';
import { buildOpenAIMessages, parseSSEStream, resolveModel } from './base';
import { getApiBase } from '../../lib/apiBase';

export interface OpenAICompatibleOptions {
  /**
   * Relay requests through the local engine. This exists only for NVIDIA,
   * whose API sends no CORS headers to the desktop WebView. Other providers
   * are reached directly.
   */
  nvidiaProxy?: boolean;
}

/**
 * Reduce a base URL entered in the settings panel to the root the client
 * appends API paths to.
 *
 * Provider dashboards usually show the base URL ending in `/v1`, and some
 * documentation gives the full chat endpoint. Appending `/v1/chat/completions`
 * to either produced `/v1/v1/chat/completions`, which the provider rejected
 * with a 404. A path that merely contains `/v1` (for example OpenRouter's
 * `/api`) is left intact because the version segment is not at the end.
 */
export function normalizeOpenAIBaseUrl(raw: string): string {
  let url = raw.trim().replace(/\/+$/, '');
  url = url.replace(/\/chat\/completions$/i, '');
  url = url.replace(/\/v1$/i, '');
  return url.replace(/\/+$/, '');
}

/** Read the message a provider put in an error body instead of showing raw
 *  JSON in the chat transcript. */
async function describeError(response: Response, providerId: string): Promise<string> {
  const text = await response.text();
  let message = text;
  try {
    const parsed = JSON.parse(text);
    message =
      parsed?.error?.message ??
      parsed?.error ??
      parsed?.message ??
      parsed?.detail ??
      text;
    if (typeof message !== 'string') message = JSON.stringify(message);
  } catch {
    // Not JSON; keep the body as sent.
  }
  return `${providerId} API error ${response.status}: ${message}`;
}

export class OpenAICompatibleProvider implements LLMProvider {
  id: ProviderId;
  private baseUrl: string;
  private apiKey: string;
  private nvidiaProxy: boolean;

  constructor(
    id: ProviderId,
    baseUrl: string,
    apiKey: string,
    options: OpenAICompatibleOptions = {},
  ) {
    this.id = id;
    this.baseUrl = normalizeOpenAIBaseUrl(baseUrl);
    this.apiKey = apiKey;
    this.nvidiaProxy = options.nvidiaProxy === true;
  }

  private proxyEndpoint(kind: 'models' | 'chat'): string {
    return `${getApiBase()}/ai/nvidia/${kind}`;
  }

  async *chatStream(params: ChatParams): AsyncGenerator<StreamChunk> {
    const model = await resolveModel(this, params.model);
    const body = {
      model,
      messages: buildOpenAIMessages(params.messages),
      stream: true,
      ...(params.tools && { tools: params.tools }),
      ...(params.temperature != null && { temperature: params.temperature }),
      ...(params.maxTokens != null && { max_tokens: params.maxTokens }),
    };

    const target = `${this.baseUrl}/v1/chat/completions`;
    const response = this.nvidiaProxy
      ? await fetch(this.proxyEndpoint('chat'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: target, api_key: this.apiKey, body }),
          signal: params.signal,
        })
      : await fetch(target, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify(body),
          signal: params.signal,
        });

    if (!response.ok) {
      throw new Error(await describeError(response, this.id));
    }
    if (!response.body) {
      throw new Error(`${this.id} returned an empty response body`);
    }

    const reader = response.body.getReader();
    const toolCallBuffers = new Map<number, { id: string; name: string; arguments: string }>();

    for await (const line of parseSSEStream(reader)) {
      try {
        const parsed = JSON.parse(line);
        const choice = parsed.choices?.[0];
        if (!choice) continue;

        const delta = choice.delta;
        if (!delta) continue;

        const chunk: StreamChunk = { done: choice.finish_reason === 'stop' };

        // NVIDIA reasoning models put chain-of-thought in reasoning_content.
        // It is not assistant output, so it is deliberately not forwarded.
        if (typeof delta.content === 'string' && delta.content) {
          chunk.content = delta.content;
        }

        if (delta.tool_calls) {
          chunk.toolCalls = delta.tool_calls.map((tc: any) => {
            const idx = tc.index ?? 0;
            const existing = toolCallBuffers.get(idx);
            const id = tc.id || existing?.id || '';
            const name = tc.function?.name || existing?.name || '';
            const args = tc.function?.arguments || '';
            toolCallBuffers.set(idx, {
              id,
              name,
              arguments: (existing?.arguments ?? '') + args,
            });
            const buf = toolCallBuffers.get(idx)!;
            return {
              id: buf.id,
              type: 'function' as const,
              function: { name: buf.name, arguments: buf.arguments },
            };
          });
        }

        if (parsed.usage) {
          chunk.usage = {
            promptTokens: parsed.usage.prompt_tokens,
            completionTokens: parsed.usage.completion_tokens,
          };
        }

        yield chunk;
      } catch {
        // skip malformed lines
      }
    }
  }

  async chat(params: ChatParams): Promise<Message> {
    const chunks: string[] = [];
    let toolCalls: any[] = [];
    for await (const chunk of this.chatStream(params)) {
      if (chunk.content) chunks.push(chunk.content);
      if (chunk.toolCalls) toolCalls = chunk.toolCalls;
    }
    return {
      id: crypto.randomUUID(),
      role: 'assistant',
      content: chunks.join(''),
      toolCalls: toolCalls.length > 0 ? (toolCalls as any[]) : undefined,
      timestamp: Date.now(),
      providerId: this.id,
    };
  }

  async listModels(): Promise<string[]> {
    const target = `${this.baseUrl}/v1/models`;
    try {
      const response = this.nvidiaProxy
        ? await fetch(this.proxyEndpoint('models'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url: target, api_key: this.apiKey }),
          })
        : await fetch(target, {
            headers: { 'Authorization': `Bearer ${this.apiKey}` },
          });
      if (!response.ok) return [];
      const data = await response.json();
      return sortChatModels(data.data || []);
    } catch {
      return [];
    }
  }
}

/** Models that cannot hold a chat with tool calls. */
const NON_CHAT_MODEL = /(embed|whisper|tts|dall-e|davinci|babbage|moderation|transcribe|image|audio|realtime|search-preview|sora|rerank)/i;

/** Chat models newest first. OpenAI-compatible APIs return models in no useful
 *  order and mix in embedding, speech and image models; the first entry is
 *  used when the user has not picked a model. */
export function sortChatModels(models: Array<{ id?: string; created?: number }>): string[] {
  return models
    .filter((m) => typeof m.id === 'string' && m.id && !NON_CHAT_MODEL.test(m.id))
    .sort((a, b) => (b.created ?? 0) - (a.created ?? 0) || String(a.id).localeCompare(String(b.id)))
    .map((m) => String(m.id));
}
