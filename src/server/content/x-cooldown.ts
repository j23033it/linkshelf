import { FetchError, type Fetcher } from './http';

export const FX_COOLDOWN_SECONDS = 15 * 60;
export class FxCooldownError extends FetchError {
  constructor(readonly until: number) { super('fx_cooldown'); }
}

// D1 shares the stop across saves, Queue deliveries and Cron invocations. Check
// every Fx request, including thread/ancestor calls made by an in-flight job.
export function withFxCooldown(db: D1Database, fetcher: Fetcher): Fetcher {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== 'api.fxtwitter.com') return fetcher(input, init);
    let until: number;
    try {
      const settings = await db.prepare('SELECT fx_cooldown_until FROM settings WHERE id=1').first<{ fx_cooldown_until: number }>();
      if (!settings) throw new Error('settings_missing');
      until = settings.fx_cooldown_until;
    } catch {
      // An unavailable guard must not fall through to another X provider.
      throw new FxCooldownError(Date.now() + FX_COOLDOWN_SECONDS * 1000);
    }
    if (until > Date.now()) throw new FxCooldownError(until);
    const response = await fetcher(input, init);
    if (response.status === 429 || response.status >= 500 && response.status <= 599) {
      await response.body?.cancel().catch(() => {});
      until = Date.now() + FX_COOLDOWN_SECONDS * 1000;
      try {
        const stored = await db.prepare(`UPDATE settings SET fx_cooldown_until=MAX(fx_cooldown_until,?) WHERE id=1 RETURNING fx_cooldown_until`)
          .bind(until).first<number>('fx_cooldown_until');
        if (stored !== null) until = stored;
      } catch { /* Keep this job stopped even if the shared write fails. */ }
      throw new FxCooldownError(until);
    }
    return response;
  };
}
