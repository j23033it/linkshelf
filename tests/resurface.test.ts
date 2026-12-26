import { expect, it } from 'vitest';
import type { CardItem } from '../src/client/api';
import { adjustedScroll, dailyCard, hiddenDay, hideDay } from '../src/client/resurface';

it('hides only the response day except while the opened item remains selected', () => {
  const data = { day: '2026-12-26', item: { id: 'a' } as CardItem };
  expect(dailyCard(data, '2026-12-25', null, null)).toBe(data.item);
  expect(dailyCard(data, data.day, null, 'a')).toBeNull();
  expect(dailyCard(data, data.day, data.item, 'a')).toBe(data.item);
  expect(dailyCard(data, data.day, data.item, 'b')).toBeNull();
  expect(dailyCard(data, data.day, data.item, null)).toBeNull();
  expect(dailyCard({ ...data, item: null }, data.day, data.item, 'a')).toBe(data.item);
  expect(() => hideDay(data.day)).not.toThrow();
  expect(hiddenDay()).toBeNull();
});

it('compensates for slot height changes only below the top and after initial measurement', () => {
  expect(adjustedScroll(0, 0, 140)).toBe(0);
  expect(adjustedScroll(500, null, 140)).toBe(500);
  expect(adjustedScroll(500, 0, 140)).toBe(640);
  expect(adjustedScroll(640, 140, 160)).toBe(660);
  expect(adjustedScroll(660, 160, 0)).toBe(500);
  expect(adjustedScroll(50, 160, 0)).toBe(0);
});
