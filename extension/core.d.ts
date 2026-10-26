export type Result = { state: 'success' | 'duplicate' | 'error'; reason?: string; status?: number; id?: string; origin?: string };
export type Badge = { textKey: string; color: string };
export const TARGETS: Readonly<{ production: string; local: string }>;
export const LOCAL_PERMISSION: string;
export const BADGE_DURATION_MS: number;
export const REQUEST_TIMEOUT_MS: number;
export function failure(reason: string, status?: number): Result;
export function validToken(value: unknown): boolean;
export function pageError(value: unknown): string | null;
export function connection(settings: Record<string, unknown>): { target: 'production' | 'local'; origin: string; token: unknown } | null;
export function interpretResponse(status: number, body: unknown): Result;
export function badgeState(state: string): Badge;
export function singleFlight<T extends unknown[], R>(task: (...args: T) => Promise<R>): (key: string, ...args: T) => Promise<R | Result>;
export function saveCurrentTab(deps: {
  readSettings: () => Promise<Record<string, unknown>>;
  currentTab: () => Promise<{ url?: string } | undefined>;
  hasPermission: (origin: string) => Promise<boolean>;
  fetcher: typeof fetch;
}): Promise<Result>;
export function createBadgePresenter(deps: {
  write: (badge: Badge, title: string) => Promise<unknown>;
  schedule?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  cancel?: (timer: ReturnType<typeof setTimeout> | undefined) => void;
}): (state: string, title: string) => Promise<unknown>;
