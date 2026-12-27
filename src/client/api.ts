import { useRef, useState } from 'preact/hooks';
import { strings as s } from './strings';
import { latestRead } from './reads';
export type AiTestResult = { ok: boolean; reason: string; http_status: number | null; duration_ms: number; unknown_usage_paths: string[] };
export function readAiTestResult(data: unknown): AiTestResult | undefined {
  if (!data || typeof data !== 'object') return;
  const d = data as Record<string, unknown>;
  if (typeof d.ok !== 'boolean' || typeof d.reason !== 'string' || !/^[a-z0-9_]{1,64}$/.test(d.reason)
    || !(d.http_status === null || (Number.isInteger(d.http_status) && Number(d.http_status) >= 100 && Number(d.http_status) <= 599))
    || typeof d.duration_ms !== 'number' || !Number.isSafeInteger(d.duration_ms) || d.duration_ms < 0
    || !Array.isArray(d.unknown_usage_paths)) return;
  return { ok: d.ok, reason: d.reason, http_status: d.http_status as number | null, duration_ms: d.duration_ms,
    unknown_usage_paths: d.unknown_usage_paths.filter((p): p is string => typeof p === 'string' && p.length <= 128
      && /^(?:usage|usageMetadata)(?:\.[a-zA-Z_][a-zA-Z0-9_]{0,63})+$/.test(p)).slice(0, 16) };
}
export class ApiError extends Error {
  constructor(readonly code: string, readonly status: number, readonly aiTestResult?: AiTestResult,
    readonly mergedInto?: string) { super(code); }
}
export function errorMessage(error: unknown) {
  return error instanceof ApiError ? s.errors[error.code] ?? s.error : s.error;
}
export async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(path, { method, credentials: 'same-origin', cache: 'no-store',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await response.json();
  if (!response.ok) {
    if (response.status === 401) window.dispatchEvent(new Event('session-expired'));
    const body = data as { error: string; merged_into?: unknown };
    throw new ApiError(body.error, response.status,
      path.startsWith('/api/settings/ai/test') ? readAiTestResult(data) : undefined,
      typeof body.merged_into === 'string' && body.merged_into.length <= 200 ? body.merged_into : undefined);
  }
  return data as T;
}
export function useAction() {
  const locked = useRef(false), [busy, setBusy] = useState(false), [error, setError] = useState('');
  async function run(task: () => Promise<void>) {
    if (locked.current) return;
    locked.current = true; setBusy(true); setError('');
    try { await task(); } catch (err) { setError(errorMessage(err)); }
    finally { locked.current = false; setBusy(false); }
  }
  return { busy, error, run };
}
export function useRead() {
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const reader = useRef<ReturnType<typeof latestRead> | null>(null);
  reader.current ??= latestRead((busy, error) => { setBusy(busy); setError(error === undefined ? '' : errorMessage(error)); });
  return { busy, error, ...reader.current };
}
export type TagRef = { id: string; name: string };
export type Tag = TagRef & { count: number };
export type TagSuggestion = {
  merges: { target: { id: string | null; name: string; count: number }; sources: Tag[] }[];
  renames: { from: Tag; to: string }[];
};
export type ListRef = { id: string; name: string; icon: string; added_by?: 'ai' | 'user' };
export type List = ListRef & { description: string; count: number };
export type CardItem = { id: string; kind: 'x' | 'web'; title_summary: string | null; source_title: string | null; author: string | null;
  canonical_url: string; created_at: number; hook?: string | null; thumbnail?: string | null; status: string; error: string | null; fetch_status: string; fetch_error: string | null;
  archived: boolean; read: boolean; favorite: boolean; has_unread_addenda: boolean; tags: TagRef[] };
export type Item = Omit<CardItem, 'read' | 'favorite' | 'archived' | 'has_unread_addenda'> & { image_urls?: string[]; url: string; content_text: string | null;
  detail_summary: { points: string[]; summary: string; quote_translations?: { id: string; text: string }[] } | null;
  linked_content: { url: string; title: string; site: string }[];
  quoted_content: { post_id: string; url: string; author: { name: string; screen_name: string }; text: string }[];
  thread_partial: boolean; lists: ListRef[]; published_at: number | null; tags_manual: boolean; lists_manual: boolean;
  archived_at: number | null; read_at: number | null; favorited_at: number | null; addenda_watermark: { from: [number, string]; to: [number, string]; ids: string[] } | null; addenda: { id: string; text: string; source_url: string; author: string | null; created_at: number; unread: boolean }[] };
export type Usage = { ai_paused: boolean; pause_reason: string | null; daily_limit_reached: boolean; failed_items?: number };
export const date = (value: number, full = false) => new Date(value).toLocaleDateString('ja-JP', full ? { year: 'numeric', month: 'numeric', day: 'numeric' } : { month: 'numeric', day: 'numeric' });
export function safeUrl(value: string) { try { const url = new URL(value); return ['https:', 'http:'].includes(url.protocol) ? url.href : undefined; } catch { return undefined; } }
export function domain(value: string) { try { return new URL(value).hostname; } catch { return ''; } }
