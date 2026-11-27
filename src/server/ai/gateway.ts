import type { Bindings } from '../types';
import { readLimited, type Fetcher } from '../content/http';
import { AiError, isGoogleFreeTier, readUsage, SUMMARY_SCHEMA, validPrice, type CallDiagnostics, type Price, type Provider, type Tokens } from './model';

// Provider base: Cloudflare Google AI Studio docs. Suffix/Bearer: Google OpenAI
// compatibility docs. This combination still needs a real Gateway smoke test.
export const GATEWAY_ROUTES: Record<Provider, { path: string; authHeader: string; authPrefix: string }> = {
  openai: { path: 'openai/chat/completions', authHeader: 'Authorization', authPrefix: 'Bearer ' },
  deepseek: { path: 'deepseek/chat/completions', authHeader: 'Authorization', authPrefix: 'Bearer ' },
  google: { path: 'google-ai-studio/v1beta/openai/chat/completions', authHeader: 'Authorization', authPrefix: 'Bearer ' },
  engy: { path: 'custom-engy/v1/chat/completions', authHeader: 'Authorization', authPrefix: 'Bearer ' },
};
// Summaries run in Queues: <=3 calls * 30s stays below the 120s item lease.
// Connection tests make one call, leaving time for settlement within 30s.
export const AI_TIMEOUT_MS = 30_000;
export const AI_TEST_TIMEOUT_MS = 20_000;
export const MAX_OUTPUT_TOKENS = 1800;
export const MAX_OUTPUT_TOKENS_WITH_TRANSLATIONS = 4800;
export type Message = { role: 'system' | 'user'; content: string };
export type ImageMessage = { role: 'user'; content: ({ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } })[] };
export function gatewayReady(env: Bindings) {
  return !!env.CF_AIG_TOKEN && !!env.CF_ACCOUNT_ID && !!env.AI_GATEWAY_ID
    && !env.CF_ACCOUNT_ID.startsWith('REPLACE_') && !env.AI_GATEWAY_ID.startsWith('REPLACE_');
}
export function requestBody(provider: Provider, model: string, messages: (Message | ImageMessage)[], maxTokens: number, test = false,
  schema: object = test ? { type: 'object', additionalProperties: false, required: ['ok'], properties: { ok: { type: 'boolean' } } } : SUMMARY_SCHEMA,
  schemaName = test ? 'connection_test' : 'bookmark_summary') {
  return { model, messages, stream: false,
    ...(provider === 'google' ? googleThinking(model) : {}),
    ...(provider === 'deepseek' ? { thinking: { type: 'disabled' } } : {}),
    ...(provider === 'engy' ? { chat_template_kwargs: { thinking: false } } : {}),
    ...(provider === 'openai' ? { max_completion_tokens: maxTokens, ...(model.startsWith('gpt-6') ? { reasoning_effort: 'none' } : {}) } : { max_tokens: maxTokens }),
    response_format: provider === 'deepseek' || provider === 'engy' ? { type: 'json_object' }
      : { type: 'json_schema', json_schema: { name: schemaName, schema, strict: true } },
  };
}
function googleThinking(model: string) {
  // 3.x cannot disable thinking. Only opt into minimal for documented models;
  // newer 3.x models may not support minimal. 2.5 Pro cannot disable it either.
  if (/^gemini-(?:3\.5|3\.1)-flash-lite(?:$|-)/.test(model)) return { reasoning_effort: 'minimal' };
  if (/^gemini-2\.5-flash(?:$|-lite(?:$|-)|-preview(?:$|-))/.test(model)) return { reasoning_effort: 'none' };
  if (/^gemini-2\.5-pro(?:$|-)/.test(model)) return { reasoning_effort: 'low' };
  return {};
}
export function logAiCall(provider: Provider, model: string, diagnostics: CallDiagnostics, reason: string) {
  // Deliberately enumerate the five allowed fields; never spread a payload/error.
  console.log(JSON.stringify({ service: provider, model, http_status: diagnostics.http_status,
    duration_ms: diagnostics.duration_ms, reason }));
}
// UTF-8 bytes overestimate text BPE tokens; include serialized schema and generous
// framing overhead. Reserve with the more expensive input/cache price.
export const estimateInputTokens = (body: unknown) => new TextEncoder().encode(JSON.stringify(body)).byteLength + 1024;
export async function gatewayCall(env: Bindings, provider: Provider, key: string, body: unknown, price: Price,
  fetcher: Fetcher = fetch, purpose: 'summary' | 'test' = 'summary'):
  Promise<{ content: unknown; usage: Tokens | null; complete: boolean; diagnostics: CallDiagnostics }> {
  if (!validPrice(price) && !isGoogleFreeTier(provider, price)) throw new AiError('invalid_model_price');
  const timeout = purpose === 'test' ? AI_TEST_TIMEOUT_MS : AI_TIMEOUT_MS;
  const started = Date.now();
  let httpStatus: number | null = null;
  const diagnostics = (): CallDiagnostics => ({ http_status: httpStatus, duration_ms: Math.max(0, Date.now() - started) });
  const signal = AbortSignal.timeout(timeout);
  const route = GATEWAY_ROUTES[provider];
  try {
    const response = await fetcher(`https://gateway.ai.cloudflare.com/v1/${encodeURIComponent(env.CF_ACCOUNT_ID!)}/${encodeURIComponent(env.AI_GATEWAY_ID!)}/${route.path}`, {
      method: 'POST', redirect: 'manual', signal,
      headers: { 'Content-Type': 'application/json', [route.authHeader]: `${route.authPrefix}${key}`,
        'cf-aig-authorization': `Bearer ${env.CF_AIG_TOKEN}`,
        'cf-aig-collect-log-payload': 'false', 'cf-aig-skip-cache': 'true',
        'cf-aig-max-attempts': '1', 'cf-aig-request-timeout': String(timeout), 'cf-aig-no-wholesale': 'true',
        'cf-aig-custom-cost': JSON.stringify({ per_token_in: price.input_per_mtok / 1e6,
          per_token_out: price.output_per_mtok / 1e6, per_cache_read_token: price.cached_input_per_mtok / 1e6,
          per_cache_write_token: price.cache_write_per_mtok / 1e6 }),
      }, body: JSON.stringify(body),
    });
    httpStatus = response.status;
    if (!response.ok) {
      // Native Google errors can carry RESOURCE_EXHAUSTED without HTTP 429.
      // Never let the response body override explicit authentication/input errors.
      let exhausted = false;
      let retryDelayMs: number | undefined, dailyQuota = false;
      if (provider === 'google' && ![401, 403, 413].includes(response.status)) {
        try {
          const data = JSON.parse(new TextDecoder().decode(await readLimited(response, 16 * 1024, signal)));
          const visit = (value: unknown) => {
            if (!value || typeof value !== 'object') return;
            if (Array.isArray(value)) { value.forEach(visit); return; }
            const obj = value as Record<string, unknown>;
            if (obj.status === 'RESOURCE_EXHAUSTED') exhausted = true;
            if (typeof obj.retryDelay === 'string' && /^\d+(?:\.\d+)?s$/.test(obj.retryDelay)) retryDelayMs = Number(obj.retryDelay.slice(0, -1)) * 1000;
            if (['quotaId', 'quotaMetric', 'quota_id', 'quota_metric'].some(k => typeof obj[k] === 'string' && /per_?day/i.test(obj[k] as string))) dailyQuota = true;
            Object.values(obj).forEach(visit);
          };
          visit(data);
        } catch { /* HTTP status remains authoritative if the body is unavailable. */ }
      }
      await response.body?.cancel();
      const failure = new AiError(response.status === 429 || exhausted ? 'gateway_429' : `ai_http_${response.status}`);
      failure.retryDelayMs = retryDelayMs; failure.dailyQuota = dailyQuota;
      throw failure;
    }
    let data;
    try { data = JSON.parse(new TextDecoder().decode(await readLimited(response, 128 * 1024, signal))); }
    catch { throw new AiError(signal.aborted ? 'ai_timeout' : 'invalid_ai_response'); }
    if (provider === 'google' && data?.error?.status === 'RESOURCE_EXHAUSTED') throw new AiError('gateway_429');
    return { content: data?.choices?.[0]?.message?.content, usage: readUsage(provider, data?.usage),
      complete: data?.choices?.[0]?.finish_reason === 'stop' && !data?.choices?.[0]?.message?.refusal,
      diagnostics: diagnostics() };
  } catch (error) {
    const failure = error instanceof AiError ? error : new AiError(signal.aborted ? 'ai_timeout' : 'ai_network_error');
    failure.diagnostics = diagnostics();
    throw failure;
  }
}
