import type { CardItem } from './api';

export type Resurface = { day: string; item: CardItem | null };
export const resurfaceKey = 'linkshelf.resurfaceDay';
export function hiddenDay() {
  try { return localStorage.getItem(resurfaceKey); } catch { return null; }
}
export function hideDay(day: string) {
  try { localStorage.setItem(resurfaceKey, day); } catch { /* App keeps the day in memory. */ }
}
export function dailyCard(data: Resurface | null, hidden: string | null, opened: CardItem | null, selected: string | null) {
  if (opened && selected === opened.id) return opened;
  return data && hidden !== data.day ? data.item : null;
}
export function adjustedScroll(scroll: number, previous: number | null, height: number) {
  return scroll > 0 && previous !== null ? Math.max(0, scroll + height - previous) : scroll;
}
