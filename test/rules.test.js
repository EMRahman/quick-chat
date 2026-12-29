import { test } from 'node:test';
import assert from 'node:assert/strict';
import { claimRoom, clean, cleanText, freshBucket, isCode, labelDue, limitsFrom, neuronsLeft, neuronsLeftToday, newCode, ownerKeyMatches, roomPath, roomsLeft, slug, spendNeurons, takeToken } from '../src/rules.js';

test('codes are valid, and paths keep the code last', () => {
  for (let i = 0; i < 200; i++) assert.ok(isCode(newCode()));
  assert.ok(!isCode('abc') && !isCode('ABCDEFGH') && !isCode('abcdefg0'));
  assert.equal(roomPath('Coffee orders', 'x7k2m9qp'), '/coffee-orders-x7k2m9qp');
  assert.equal(roomPath('コーヒー', 'x7k2m9qp'), '/x7k2m9qp');
  assert.equal(slug('  Où va-t-on déjeuner?! '), 'ou-va-t-on-dejeuner');
});

test('text is one line, trimmed, and cut without splitting an emoji', () => {
  assert.equal(clean(' a\n\tb\u202e c ', 50), 'a b c');
  assert.equal(clean('☕🍵🍵', 2), '☕🍵');
  assert.equal(clean(42, 5), '');
});

test('frames are limited after a burst, and recover', () => {
  let b = freshBucket(0);
  for (let i = 0; i < 12; i++) b = takeToken(b, 0);
  assert.equal(takeToken(b, 0), null);
  assert.ok(takeToken(b, 1000));
});

test('the label is checked at message 1, then 3, then every 4', () => {
  assert.deepEqual([0, 1].map((n) => labelDue(n, 0)), [false, true]);
  assert.deepEqual([2, 3].map((n) => labelDue(n, 1)), [false, true]);
  assert.deepEqual([4, 6, 7].map((n) => labelDue(n, 3)), [false, false, true]);
});

test('rooms are limited per day and per network, and reset', () => {
  const limits = { daily: 3, hourly: 2 };
  const noon = Date.UTC(2026, 11, 29, 12);
  let l = null;
  for (const [net, want] of [['a', undefined], ['a', undefined], ['a', 'network'], ['b', undefined], ['c', 'day']]) {
    const r = claimRoom(l, noon, net, limits);
    assert.equal(r.reason, want);
    l = r.ledger;
  }
  assert.ok(claimRoom(l, noon + 864e5, 'a', limits).ok);
  const { daily, hourly, neurons, roomNeurons } = limitsFrom({ DAILY_ROOM_LIMIT: 'lots', ROOM_NEURONS: '250' });
  assert.deepEqual([daily, hourly, neurons, roomNeurons], [10, 5, 10000, 250]);
  assert.equal(limitsFrom({ DAILY_ROOM_LIMIT: '0' }).daily, 0);
});

test('only the exact owner key works, and a short one never does', () => {
  const key = 'a-test-key-of-24-letters';
  assert.ok(ownerKeyMatches(key, key + '\n'));
  for (const bad of [key + 'x', key.slice(1), '', undefined, 7]) assert.ok(!ownerKeyMatches(bad, key));
  assert.ok(!ownerKeyMatches('short', 'short'));
  assert.ok(!ownerKeyMatches(undefined, undefined));
});

test('rooms left counts down, never below zero, and resets at midnight UTC', () => {
  const now = Date.UTC(2026, 11, 29, 23, 59);
  const limits = { daily: 10, hourly: 5 };
  const used = (rooms) => ({ day: '2026-12-29', rooms });
  assert.deepEqual([undefined, used(3), used(12)].map((l) => roomsLeft(l, now, limits)), [10, 7, 0]);
  assert.equal(roomsLeft(used(10), now + 120000, limits), 10);
});

test('a pasted message keeps its lines but not control characters', () => {
  assert.equal(cleanText('\r\n One  \r\n\r\n\r\n\r\n  - two\u202e\u0007\n', 100), 'One\n\n  - two');
  assert.equal([...cleanText('x'.repeat(9000), 8000)].length, 8000);
});

test('neurons add up over the day, never go below zero, and reset at midnight UTC', () => {
  const now = Date.UTC(2026, 11, 29, 23, 59);
  let l = spendNeurons(undefined, now, 4.4);
  l = spendNeurons(l, now, 4.4);
  assert.equal(neuronsLeftToday(l, now, 100), 91);
  assert.equal(neuronsLeftToday(spendNeurons(l, now, 500), now, 100), 0);
  assert.equal(neuronsLeftToday(l, now + 120000, 100), 100);
  assert.deepEqual([undefined, 99.5, 120].map((used) => neuronsLeft(used, 100)), [100, 0, 0]);
});

test("Cloudflare saying there are none left is believed for an hour", () => {
  const now = Date.UTC(2026, 11, 29, 9);
  const l = spendNeurons(spendNeurons(undefined, now, 10, true), now + 1000, 0);
  assert.deepEqual([0, 59, 61].map((min) => neuronsLeftToday(l, now + min * 60000, 100)), [0, 0, 90]);
});
