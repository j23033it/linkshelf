import type { Bindings } from '../types';
import { readLimited, type Fetcher } from '../content/http';
import { AiError, readUsage, SUMMARY_SCHEMA, validPrice, type Price, type Provider, type Tokens } from './model';

// Google is UNVERIFIED. Path and provider authentication are configured together.
// The documented native Google route also needs native request/response adapters.
export const GATEWAY_ROUTES: Record<Provider, { path: string; authHeader: string; authPrefix: string }> = {
  openai: { path: 'openai/chat/completions', authHeader: 'Authorization', authPrefix: 'Bearer ' },
  deepseek: { path: 'deepseek/chat/completions', authHeader: 'Authorization', authPrefix: 'Bearer ' },
  google: { path: 'google-ai-studio/v1beta/openai/chat/completions', authHeader: 'Authorization', authPrefix: 'Bearer ' },
  engy: { path: 'custom-engy/v1/chat/completions', authHeader: 'Authorization', authPrefix: 'Bearer ' },
};
export const AI_TIMEOUT_MS = 8000;
export const MAX_OUTPUT_TOKENS = 1800;
export type Message = { role: 'system' | 'user'; content: string };
export function gatewayReady(env: Bindings) {
  return !!env.CF_AIG_TOKEN && !!env.CF_ACCOUNT_ID && !!env.AI_GATEWAY_ID
    && !env.CF_ACCOUNT_ID.startsWith('REPLACE_') && !env.AI_GATEWAY_ID.startsWith('REPLACE_');
}
export function requestBody(provider: Provider, model: string, messages: Message[], maxTokens: number, test = false) {
  const schema = test ? { type: 'object', additionalProperties: false, required: ['ok'], properties: { ok: { type: 'boolean' } } } : SUMMARY_SCHEMA;
  return { model, messages, stream: false,
    ...(provider === 'deepseek' ? { thinking: { type: 'disabled' } } : {}),
    ...(provider === 'engy' ? { chat_template_kwargs: { thinking: false } } : {}),
    ...(provider === 'openai' ? { max_completion_tokens: maxTokens, ...(model.startsWith('gpt-6') ? { reasoning_effort: 'none' } : {}) } : { max_tokens: maxTokens }),
    response_format: provider === 'deepseek' || provider === 'engy' ? { type: 'json_object' }
      : { type: 'json_schema', json_schema: { name: test ? 'connection_test' : 'bookmark_summary', schema, strict: true } },
  };
}
// UTF-8 bytes overestimate text BPE tokens; include serialized schema and generous
// framing overhead. Reserve with the more expensive input/cache price.
export const estimateInputTokens = (body: unknown) => new TextEncoder().encode(JSON.stringify(body)).byteLength + 1024;
export async function gatewayCall(env: Bindings, provider: Provider, key: string, body: unknown, price: Price,
  fetcher: Fetcher = fetch): Promise<{ content: unknown; usage: Tokens | null; complete: boolean }> {
  if (!validPrice(price)) throw new AiError('invalid_model_price');
  const timeout = AI_TIMEOUT_MS;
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
    if (!response.ok) {
      // Native Google errors can carry RESOURCE_EXHAUSTED without HTTP 429.
      // Never let the response body override explicit authentication/input errors.
      let exhausted = false;
      if (provider === 'google' && ![401, 403, 413].includes(response.status)) {
        try {
          const data = JSON.parse(new TextDecoder().decode(await readLimited(response, 16 * 1024, signal)));
          exhausted = data?.error?.status === 'RESOURCE_EXHAUSTED';
        } catch { /* HTTP status remains authoritative if the body is unavailable. */ }
      }
      await response.body?.cancel();
      throw new AiError(response.status === 429 || exhausted ? 'gateway_429' : `ai_http_${response.status}`);
    }
    let data;
    try { data = JSON.parse(new TextDecoder().decode(await readLimited(response, 128 * 1024, signal))); }
    catch { throw new AiError(signal.aborted ? 'ai_timeout' : 'invalid_ai_response'); }
    if (provider === 'google' && data?.error?.status === 'RESOURCE_EXHAUSTED') throw new AiError('gateway_429');
    return { content: data?.choices?.[0]?.message?.content, usage: readUsage(provider, data?.usage),
      complete: data?.choices?.[0]?.finish_reason === 'stop' && !data?.choices?.[0]?.message?.refusal };
  } catch (error) {
    if (error instanceof AiError) throw error;
    throw new AiError(signal.aborted ? 'ai_timeout' : 'ai_network_error');
  }
}
