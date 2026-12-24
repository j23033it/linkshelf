import type { Bindings } from '../types';
import { readLimited, type Fetcher } from '../content/http';
import { AiError, DEFAULT_THINKING_LEVEL, readUsage, SUMMARY_SCHEMA, validPrice, type CallDiagnostics, type Price, type ThinkingLevel, type Tokens } from './model';

// Cloudflare AI Gateway -> Google AI Studio native generateContent endpoint.
export const geminiGatewayPath = (model: string) => `google-ai-studio/v1beta/models/${encodeURIComponent(model)}:generateContent`;

// Summaries run in Queues: <=2 calls (primary + image-free retry) * 45s stays below the 120s item lease.
// Connection tests make one call, leaving time for settlement within 30s.
export const AI_TIMEOUT_MS = 45_000;
export const AI_TEST_TIMEOUT_MS = 25_000;
export const TEST_MAX_OUTPUT_TOKENS = 256;
export const TRANSLATION_OUTPUT_TOKENS = 3000;
export const maxOutputTokensFor = (level: ThinkingLevel) => level === 'medium' ? 4096 : 2048;

export type Message = { role: 'system' | 'user'; content: string };
export type ImagePart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };
export type ImageMessage = { role: 'user'; content: ImagePart[] };

export type GeminiPart = { text: string } | { inlineData: { mimeType: string; data: string } };
export type GeminiRequestBody = {
  systemInstruction?: { parts: { text: string }[] };
  contents: { role: 'user'; parts: GeminiPart[] }[];
  generationConfig: {
    maxOutputTokens: number;
    responseMimeType: 'application/json';
    responseJsonSchema: object;
    thinkingConfig: { thinkingLevel: ThinkingLevel };
  };
};

export function gatewayReady(env: Bindings) {
  return !!env.CF_AIG_TOKEN && !!env.CF_ACCOUNT_ID && !!env.AI_GATEWAY_ID
    && !env.CF_ACCOUNT_ID.startsWith('REPLACE_') && !env.AI_GATEWAY_ID.startsWith('REPLACE_');
}

function parseDataUrl(url: string): { mimeType: string; data: string } | null {
  const match = /^data:([^;]+);base64,(.+)$/.exec(url);
  return match ? { mimeType: match[1], data: match[2] } : null;
}

export function requestBody(
  messages: (Message | ImageMessage)[],
  maxTokens: number,
  thinkingLevel: ThinkingLevel = DEFAULT_THINKING_LEVEL,
  test = false,
  schema: object = test ? { type: 'object', additionalProperties: false, required: ['ok'], properties: { ok: { type: 'boolean' } } } : SUMMARY_SCHEMA,
): GeminiRequestBody {
  const systemTexts: string[] = [];
  const userParts: GeminiPart[] = [];
  for (const message of messages) {
    if (message.role === 'system') {
      systemTexts.push(message.content);
    } else if (typeof message.content === 'string') {
      userParts.push({ text: message.content });
    } else {
      for (const part of message.content) {
        if (part.type === 'text') userParts.push({ text: part.text });
        else {
          const parsed = parseDataUrl(part.image_url.url);
          if (parsed) userParts.push({ inlineData: parsed });
        }
      }
    }
  }
  return {
    ...(systemTexts.length ? { systemInstruction: { parts: systemTexts.map(text => ({ text })) } } : {}),
    contents: [{ role: 'user', parts: userParts }],
    generationConfig: {
      maxOutputTokens: maxTokens,
      responseMimeType: 'application/json',
      responseJsonSchema: schema,
      thinkingConfig: { thinkingLevel },
    },
  };
}

export function logAiCall(model: string, diagnostics: CallDiagnostics, reason: string) {
  // Deliberately enumerate the allowed fields; never spread a payload/error.
  console.log(JSON.stringify({
    service: 'google', model, http_status: diagnostics.http_status,
    duration_ms: diagnostics.duration_ms, reason,
  }));
}

// UTF-8 bytes overestimate text BPE tokens; include serialized schema and generous
// framing overhead. Exclude inline image base64 (accounted for separately per image).
export const estimateInputTokens = (body: unknown) => new TextEncoder().encode(JSON.stringify(body)).byteLength + 1024;

export async function gatewayCall(
  env: Bindings,
  model: string,
  key: string,
  body: GeminiRequestBody,
  price: Price,
  fetcher: Fetcher = fetch,
  purpose: 'summary' | 'test' = 'summary',
): Promise<{ content: unknown; usage: Tokens | null; complete: boolean; diagnostics: CallDiagnostics }> {
  if (!validPrice(price)) throw new AiError('invalid_model_price');
  const timeout = purpose === 'test' ? AI_TEST_TIMEOUT_MS : AI_TIMEOUT_MS;
  const started = Date.now();
  let httpStatus: number | null = null;
  const diagnostics = (): CallDiagnostics => ({ http_status: httpStatus, duration_ms: Math.max(0, Date.now() - started) });
  const signal = AbortSignal.timeout(timeout);
  try {
    const response = await fetcher(
      `https://gateway.ai.cloudflare.com/v1/${encodeURIComponent(env.CF_ACCOUNT_ID!)}/${encodeURIComponent(env.AI_GATEWAY_ID!)}/${geminiGatewayPath(model)}`,
      {
        method: 'POST', redirect: 'manual', signal,
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': key,
          'cf-aig-authorization': `Bearer ${env.CF_AIG_TOKEN}`,
          'cf-aig-collect-log-payload': 'false',
          'cf-aig-skip-cache': 'true',
          'cf-aig-max-attempts': '1',
          'cf-aig-request-timeout': String(timeout),
          'cf-aig-no-wholesale': 'true',
          'cf-aig-custom-cost': JSON.stringify({
            per_token_in: price.input_per_mtok / 1e6,
            per_token_out: price.output_per_mtok / 1e6,
            per_cache_read_token: price.cached_input_per_mtok / 1e6,
            per_cache_write_token: price.cache_write_per_mtok / 1e6,
          }),
        },
        body: JSON.stringify(body),
      },
    );
    httpStatus = response.status;
    if (!response.ok) {
      // Native Google errors can carry RESOURCE_EXHAUSTED without HTTP 429.
      // Never let the response body override explicit authentication/input errors.
      let exhausted = false;
      if (![401, 403, 413].includes(response.status)) {
        try {
          const data = JSON.parse(new TextDecoder().decode(await readLimited(response, 16 * 1024, signal)));
          const visit = (value: unknown) => {
            if (!value || typeof value !== 'object') return;
            if (Array.isArray(value)) { value.forEach(visit); return; }
            const obj = value as Record<string, unknown>;
            if (obj.status === 'RESOURCE_EXHAUSTED') exhausted = true;
            Object.values(obj).forEach(visit);
          };
          visit(data);
        } catch { /* HTTP status remains authoritative if the body is unavailable. */ }
      }
      await response.body?.cancel();
      throw new AiError(response.status === 429 || exhausted ? 'gateway_429' : `ai_http_${response.status}`);
    }
    let data;
    try { data = JSON.parse(new TextDecoder().decode(await readLimited(response, 128 * 1024, signal))); }
    catch { throw new AiError(signal.aborted ? 'ai_timeout' : 'invalid_ai_response'); }
    if (data?.error?.status === 'RESOURCE_EXHAUSTED') throw new AiError('gateway_429');
    const candidate = data?.candidates?.[0];
    const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
    const text = parts
      .filter((part: unknown): part is { text: string; thought?: boolean } =>
        !!part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' && !(part as { thought?: unknown }).thought)
      .map((part: { text: string }) => part.text)
      .join('');
    return {
      content: text || null,
      usage: readUsage(data?.usageMetadata),
      complete: candidate?.finishReason === 'STOP' && text.length > 0,
      diagnostics: diagnostics(),
    };
  } catch (error) {
    const failure = error instanceof AiError ? error : new AiError(signal.aborted ? 'ai_timeout' : 'ai_network_error');
    failure.diagnostics = diagnostics();
    throw failure;
  }
}
