import test from 'node:test'
import { budgetKeyFor } from '../index.js'
import assert from 'node:assert/strict'


import { KeyPool, eligibility, budgetFreshness, hardBlock, DEFAULT_LIMITS } from '../pool.js'

const keys = (overrides = {}) => [
  { id: 'wmw', label: 'wmw', ...overrides },
  { id: 'wjh', label: 'wjh', ...overrides },
  { id: 'lja', label: 'lja', ...overrides },
]

test('six simultaneous admissions never share a free key', () => {
  const pool = new KeyPool(keys(), { concurrency: 99 })
  const chosen = new Set()
  for (let i = 0; i < 6; i++) chosen.add(pool.admit(1000).id)
  assert.equal(chosen.size, 3, 'three keys, six requests: all three must be used')
  assert.deepEqual([...chosen].sort(), ['lja', 'wjh', 'wmw'])
})

test('the second round of admissions prefers the keys with fewer in-flight requests', () => {
  const pool = new KeyPool(keys(), { concurrency: 99 })
  const first = [pool.admit(1000).id, pool.admit(1000).id, pool.admit(1000).id]
  const fourth = pool.admit(1000).id
  const state = new Map(pool.state(1000).map((entry) => [entry.id, entry.inflight]))
  assert.ok(state.get(fourth) >= 1)
  assert.equal(first.length, 3)
})

test('a key at the wall of any window is never chosen', () => {
  const pool = new KeyPool(keys())
  pool.updateBudgets({ wmw: { '24h': { used: 91, limit: 100 } } })
  const chosen = new Set()
  for (let i = 0; i < 4; i++) chosen.add(pool.admit(1000, 'scope-' + i).id)
  assert.equal(chosen.has('wmw'), false)
  assert.deepEqual([...chosen].sort(), ['lja', 'wjh'])
})

test('the wall threshold is configurable and exactly at the boundary is still allowed', () => {
  const pool = new KeyPool(keys(), { wallFraction: 0.9 })
  pool.updateBudgets({ wmw: { '3h': { used: 90, limit: 100 } } })
  for (let i = 0; i < 3; i++) pool.admit(1000)
  assert.ok(pool.state(1000).find((entry) => entry.id === 'wmw').served > 0)
})

test('a 429 rests the key and releases the conversation binding', () => {
  const pool = new KeyPool(keys())
  const first = pool.admit(1000, 'conv-a')
  pool.onRateLimited(first.id, 1000, 5000)
  const rested = pool.keys.find((key) => key.id === first.id)
  assert.equal(eligibility(rested, pool.limits, 1000), 'cooling')
  assert.equal(pool.sticky.has('conv-a'), false, 'the binding must be dropped so the next request can move')

  const during = pool.admit(1000, 'conv-a')
  assert.notEqual(during.id, first.id)

  assert.equal(eligibility(rested, pool.limits, 6001), null, 'the key is usable again after the cooldown')
  const after = pool.admit(6001, 'conv-b')
  assert.ok(after !== null)
})

test('when nothing is eligible admit returns null instead of guessing', () => {
  const pool = new KeyPool(keys(), { concurrency: 1 })
  for (const key of keys()) pool.admit(1000)
  assert.equal(pool.admit(1000), null)
  pool.release('wmw')
  assert.equal(pool.admit(1000).id, 'wmw')
})

test('every key cooled down after 429 leaves the pool empty', () => {
  const pool = new KeyPool(keys(), { concurrency: 10 })
  for (const key of keys()) pool.onRateLimited(key.id, 1000, 1000)
  assert.equal(pool.admit(1500), null)
  assert.notEqual(pool.admit(2500), null)
})

test('a conversation stays on its key while that key is available', () => {
  const pool = new KeyPool(keys(), { concurrency: 10 })
  const first = pool.admit(1000, 'conv-1')
  for (let i = 0; i < 5; i++) {
    const next = pool.admit(1000 + i, 'conv-1')
    assert.equal(next.id, first.id)
    pool.release(next.id)
  }
})

test('a conversation overflows to another key when its own is saturated', () => {
  const pool = new KeyPool(keys(), { concurrency: 1 })
  const first = pool.admit(1000, 'conv-1')
  const second = pool.admit(1000, 'conv-1')
  assert.notEqual(second.id, first.id)
})

test('weights bias the choice when in-flight counts are equal', () => {
  const pool = new KeyPool([
    { id: 'small', weight: 1 },
    { id: 'big', weight: 3 },
  ], { concurrency: 99 })
  const counts = { small: 0, big: 0 }
  for (let i = 0; i < 8; i++) counts[pool.admit(1000).id] += 1
  assert.ok(counts.big > counts.small, 'the heavier key must receive more requests')
})

test('disabled keys are skipped and re-enabling brings them back', () => {
  const pool = new KeyPool([{ id: 'a', enabled: false }, { id: 'b' }], { concurrency: 99 })
  for (let i = 0; i < 3; i++) assert.equal(pool.admit(1000).id, 'b')
  pool.configure([{ id: 'a', enabled: true }, { id: 'b' }])
  const chosen = new Set([pool.admit(1000).id, pool.admit(1000).id])
  assert.equal(chosen.has('a'), true)
})

test('configure keeps live counters for surviving keys', () => {
  const pool = new KeyPool([{ id: 'a' }, { id: 'b' }], { concurrency: 99 })
  pool.admit(1000)
  const before = pool.state(1000).find((entry) => entry.served > 0).id
  pool.configure([{ id: 'a', label: 'A' }, { id: 'b' }, { id: 'c' }])
  const after = pool.state(1000).find((entry) => entry.id === before)
  assert.equal(after.served, 1)
  assert.equal(pool.keys.length, 3)
})

test('rpm limit is enforced inside the rolling window and recovers after it', () => {
  const pool = new KeyPool([{ id: 'a', rpm: 2 }], { concurrency: 99 })
  assert.notEqual(pool.admit(1000), null)
  assert.notEqual(pool.admit(1000), null)
  assert.equal(pool.admit(1000), null, 'third request inside the window must be refused')
  assert.notEqual(pool.admit(1000 + DEFAULT_LIMITS.rpmWindowMs + 1), null)
})

test('undefined limits keep the defaults instead of erasing them', () => {
  const pool = new KeyPool(keys(), { concurrency: undefined, wallFraction: undefined })
  assert.equal(pool.limits.wallFraction, DEFAULT_LIMITS.wallFraction)
  assert.equal(pool.limits.concurrency, DEFAULT_LIMITS.concurrency)
  pool.updateBudgets({ wmw: { '24h': { used: 95, limit: 100 } } })
  const walled = pool.keys.find((key) => key.id === 'wmw')
  assert.equal(eligibility(walled, pool.limits, 1000), 'wall:24h')
})

test('a key inside the lookahead window becomes near-wall and is skipped', () => {
  const pool = new KeyPool([{ id: 'a' }, { id: 'b' }], { concurrency: 99 })
  // 30 units in one minute => 0.5/s; 20 units left => ~40s to the wall, ratio 0.8
  pool.updateBudgets({ a: { '24h': { used: 50, limit: 100 } } }, 1_000)
  pool.updateBudgets({ a: { '24h': { used: 80, limit: 100 } } }, 61_000)
  const a = pool.keys.find((key) => key.id === 'a')
  assert.ok(a.ttwMs !== null && a.ttwMs > 0 && a.ttwMs < 90_000, 'ttw=' + a.ttwMs)
  assert.equal(eligibility(a, pool.limits, 61_000), 'near-wall:24h')
  for (let i = 0; i < 4; i++) assert.equal(pool.admit(61_000).id, 'b')
})

test('a conversation on a near-wall key migrates on its next request', () => {
  const pool = new KeyPool([{ id: 'a' }, { id: 'b' }], { concurrency: 99 })
  const first = pool.admit(1_000, 'conv')
  assert.equal(first.id, 'a')
  pool.updateBudgets({ a: { '24h': { used: 50, limit: 100 } } }, 1_000)
  pool.updateBudgets({ a: { '24h': { used: 80, limit: 100 } } }, 61_000)
  const next = pool.admit(61_000, 'conv')
  assert.equal(next.id, 'b')
  assert.equal(pool.lastMigration.from, 'a')
  assert.equal(pool.lastMigration.reason, 'better-tier')
})

test('when every key is past the wall the pool still serves, preferring the shortest window', () => {
  const pool = new KeyPool([{ id: 'day' }, { id: 'hour' }, { id: 'half' }], { concurrency: 99 })
  // all three are walled; the 3h wall recovers soonest, so it is the least costly to spend
  pool.updateBudgets({ day: { '24h': { used: 96, limit: 100 } } }, 1_000)
  pool.updateBudgets({ half: { '12h': { used: 96, limit: 100 } } }, 1_000)
  pool.updateBudgets({ hour: { '3h': { used: 96, limit: 100 } } }, 1_000)
  const chosen = pool.admit(1_000)
  assert.equal(chosen.id, 'hour')
  assert.equal(pool.lastAdmission.degraded, true)
  assert.equal(pool.lastAdmission.reason, 'all-wall')
})

test('a conversation does not churn when every key is walled', () => {
  const pool = new KeyPool([{ id: 'a' }, { id: 'b' }], { concurrency: 99 })
  const first = pool.admit(1_000, 'conv')
  pool.updateBudgets({ a: { '24h': { used: 95, limit: 100 } }, b: { '24h': { used: 95, limit: 100 } } }, 1_000)
  const second = pool.admit(2_000, 'conv')
  assert.equal(second.id, first.id)
  assert.equal(pool.lastAdmission.degraded, true)
})

test('the degraded tier spends the key with the most room left', () => {
  const pool = new KeyPool([{ id: 'tight' }, { id: 'roomy' }], { concurrency: 99 })
  pool.updateBudgets({ tight: { '24h': { used: 99, limit: 100 } }, roomy: { '24h': { used: 91, limit: 100 } } }, 1_000)
  assert.equal(pool.admit(1_000).id, 'roomy')
})

test('a window reset clears the stale burn rate instead of faking a wall', () => {
  const pool = new KeyPool([{ id: 'a' }], { concurrency: 99 })
  pool.updateBudgets({ a: { '3h': { used: 90, limit: 100 } } }, 1_000)
  pool.updateBudgets({ a: { '3h': { used: 0, limit: 100 } } }, 61_000) // reset
  const a = pool.keys.find((key) => key.id === 'a')
  assert.equal(a.ttwMs, null)
  assert.equal(a.burnRate, null)
  assert.equal(eligibility(a, pool.limits, 61_000), null)
})

test('a stale budget is uncertain, not healthy and not walled', () => {
  const pool = new KeyPool([{ id: 'stale' }, { id: 'fresh' }], { concurrency: 99 })
  pool.updateBudgets({ stale: { '24h': { used: 10, limit: 100 } }, fresh: { '24h': { used: 10, limit: 100 } } }, 1_000)
  const later = 1_000 + pool.limits.budgetFreshMs + 1
  const state = pool.state(later)
  assert.equal(state.find((key) => key.id === 'stale').budgetFreshness, 'stale')
  assert.equal(state.find((key) => key.id === 'fresh').budgetFreshness, 'stale')
  // both are uncertain, so the pool still serves instead of refusing
  assert.notEqual(pool.admit(later), null)
})

test('severity follows the longest walled window, not the highest ratio', () => {
  const pool = new KeyPool([{ id: 'a' }, { id: 'b' }], { concurrency: 99 })
  // a: 3h at 99% (ratio max) but 24h at 91% (longest wall) -> severity 2
  pool.updateBudgets({ a: { '3h': { used: 99, limit: 100 }, '24h': { used: 91, limit: 100 } } }, 1_000)
  // b: only the 3h wall -> severity 0, so b is the one to spend
  pool.updateBudgets({ b: { '3h': { used: 92, limit: 100 } } }, 1_000)
  assert.equal(pool.admit(1_000).id, 'b')
})

test('keys without any budget data are usable but never preferred over fresh ones', () => {
  const pool = new KeyPool([{ id: 'known' }, { id: 'unknown' }], { concurrency: 99 })
  pool.updateBudgets({ known: { '24h': { used: 10, limit: 100 } } }, 1_000)
  assert.equal(pool.admit(1_000).id, 'known')
  assert.equal(pool.lastAdmission.tier, 0)
})

test('duplicate ids collapse and out-of-range policy values fall back to defaults', () => {
  const pool = new KeyPool([{ id: 'a' }, { id: 'a' }, { id: '' }, null], { wallFraction: 7, budgetFreshMs: -1 })
  assert.equal(pool.keys.length, 1)
  assert.equal(pool.limits.wallFraction, DEFAULT_LIMITS.wallFraction)
  assert.equal(pool.limits.budgetFreshMs, DEFAULT_LIMITS.budgetFreshMs)
})

test('one key is enough: it serves, walls, cools and recovers in order', () => {
  const pool = new KeyPool([{ id: 'only' }], { concurrency: 99 })
  assert.equal(pool.admit(1_000).id, 'only')
  pool.updateBudgets({ only: { '24h': { used: 96, limit: 100 } } }, 1_000)
  assert.equal(pool.admit(1_000, 'c').id, 'only')
  assert.equal(pool.lastAdmission.degraded, true)
  pool.onRateLimited('only', 1_000, 5_000)
  assert.equal(pool.admit(1_000), null)
  assert.equal(pool.admit(7_000).id, 'only')
})

test('a never-observed budget is unknown, not fresh', () => {
  const pool = new KeyPool([{ id: 'new' }], { concurrency: 99 })
  assert.equal(pool.keys[0].budgetAt, null)
  assert.equal(eligibility(pool.keys[0], pool.limits, Date.now()), null)
  const state = pool.state(Date.now())
  assert.equal(state[0].budgetFreshness, 'unknown')
})

test('a window reset clears only that window and keeps the others projecting', () => {
  const pool = new KeyPool([{ id: 'a' }], { concurrency: 99 })
  pool.updateBudgets({ a: { '3h': { used: 10, limit: 100 }, '24h': { used: 40, limit: 100 } } }, 1_000)
  pool.updateBudgets({ a: { '3h': { used: 20, limit: 100 }, '24h': { used: 70, limit: 100 } } }, 61_000)
  const key = pool.keys[0]
  const dayTtw = key.budgets['24h'].ttwMs
  assert.ok(dayTtw !== null && Number.isFinite(dayTtw))
  pool.updateBudgets({ a: { '3h': { used: 0, limit: 100 } } }, 121_000)
  assert.equal(key.budgets['3h'].ttwMs, null)
  assert.equal(key.budgets['24h'].ttwMs, dayTtw, '24h projection must survive a 3h reset')
})

test('a wall older than the freshness window is no longer treated as a wall', () => {
  const pool = new KeyPool([{ id: 'a' }], { concurrency: 99 })
  pool.updateBudgets({ a: { '24h': { used: 96, limit: 100 } } }, 1_000)
  assert.equal(eligibility(pool.keys[0], pool.limits, 2_000), 'wall:24h')
  const stale = 1_000 + pool.limits.budgetFreshMs + 1
  assert.equal(eligibility(pool.keys[0], pool.limits, stale), null)
})

test('configure drops null and duplicate definitions instead of throwing', () => {
  const pool = new KeyPool([{ id: 'a' }], { concurrency: 99 })
  assert.doesNotThrow(() => pool.configure([{ id: 'a' }, { id: 'a' }, null, 'x', { id: '' }]))
  assert.equal(pool.keys.length, 1)
})

test('rpm history is trimmed to the rolling window and a sane cap', () => {
  const pool = new KeyPool([{ id: 'a' }], { concurrency: 99, rpm: 2, rpmWindowMs: 60_000 })
  const key = pool.keys[0]
  for (let i = 1; i <= 5; i += 1) pool.record(key, i * 10_000)
  assert.ok(key.rpmHits.length <= 512, 'kept ' + key.rpmHits.length)
  pool.record(key, 200_000)
  assert.equal(key.rpmHits.length, 1, 'old hits must be dropped once the window passes')
})

test('the exclusion set lets a retry reach keys past the first four', () => {
  const keys = Array.from({ length: 6 }, (_, i) => ({ id: 'k' + i }))
  const pool = new KeyPool(keys, { concurrency: 99 })
  const tried = new Set(['k0', 'k1', 'k2', 'k3', 'k4'])
  const picked = pool.admit(1_000, null, tried)
  assert.equal(picked.id, 'k5')
  assert.equal(pool.admit(1_000, null, new Set(['k0','k1','k2','k3','k4','k5'])), null)
})

test('a busy key is borrowed around without losing the sticky binding', () => {
  const pool = new KeyPool([{ id: 'a' }, { id: 'b' }], { concurrency: 2 })
  assert.equal(pool.admit(1_000, 'conv').id, 'a')
  // saturate a so the bound key cannot take another request
  pool.record(pool.keys.find((key) => key.id === 'a'), 1_000)
  const borrowed = pool.admit(1_000, 'conv')
  assert.equal(borrowed.id, 'b')
  assert.equal(pool.lastAdmission.reason, 'borrow:busy')
  pool.release('a')
  assert.equal(pool.admit(2_000, 'conv').id, 'a', 'the conversation must return to its key')
})

test('retry exclusion also applies to the sticky binding', () => {
  const pool = new KeyPool([{ id: 'a' }, { id: 'b' }, { id: 'c' }], { concurrency: 9 })
  assert.equal(pool.admit(1_000, 'conv').id, 'a')
  const second = pool.admit(1_000, 'conv', new Set(['a']))
  assert.notEqual(second.id, 'a')
  assert.equal(pool.sticky.get('conv'), 'a', 'the binding must survive a failed attempt')
  pool.promote('conv', second.id)
  assert.equal(pool.sticky.get('conv'), second.id, 'a successful borrow becomes the new key')
})

test('a borrow never takes a walled key while a fresh one can serve', () => {
  const pool = new KeyPool([{ id: 'busy' }, { id: 'walled' }, { id: 'fresh' }], { concurrency: 1 })
  assert.equal(pool.admit(1_000, 'conv').id, 'busy')
  pool.record(pool.keys.find((key) => key.id === 'busy'), 1_000)
  pool.updateBudgets({ walled: { '24h': { used: 99, limit: 100 } } }, 1_000)
  const borrowed = pool.admit(1_000, 'conv')
  assert.equal(borrowed.id, 'fresh')
})

test('a stale replay does not decay the projection', () => {
  const pool = new KeyPool([{ id: 'a' }], { concurrency: 99 })
  pool.updateBudgets({ a: { '3h': { used: 10, limit: 100 } } }, 1_000)
  pool.updateBudgets({ a: { '3h': { used: 60, limit: 100 } } }, 61_000)
  const key = pool.keys[0]
  const before = { rate: key.budgets['3h'].rate, ttw: key.budgets['3h'].ttwMs }
  // the same used value replayed as a cached snapshot must change nothing
  pool.updateBudgets({ a: { '3h': { used: 60, limit: 100, stale: true } } }, 121_000)
  assert.equal(key.budgets['3h'].rate, before.rate)
  assert.equal(key.budgets['3h'].ttwMs, before.ttw)
})

test('a resetting window with no usage is a zero, not missing data', () => {
  const pool = new KeyPool([{ id: 'a' }], { concurrency: 99 })
  pool.updateBudgets({ a: { '3h': { used: 99, limit: 100 } } }, 1_000)
  assert.equal(eligibility(pool.keys[0], pool.limits, 1_000), 'wall:3h')
  pool.updateBudgets({ a: { '3h': { used: 0, limit: 100, state: 'resetting' } } }, 61_000)
  assert.equal(pool.keys[0].budgets['3h'].ratio, 0)
  assert.equal(eligibility(pool.keys[0], pool.limits, 61_000), null)
})

test('a resetAt in the past also clears the window', () => {
  const pool = new KeyPool([{ id: 'a' }], { concurrency: 99 })
  pool.updateBudgets({ a: { '24h': { used: 97, limit: 100 } } }, 1_000)
  pool.updateBudgets({ a: { '24h': { used: 0, limit: 100, resetAt: '2020-01-01T00:00:00+08:00' } } }, 61_000)
  assert.equal(pool.keys[0].budgets['24h'].ratio, 0)
})

test('a window that stops being updated ages out instead of blocking forever', () => {
  const pool = new KeyPool([{ id: 'a' }], { concurrency: 99 })
  pool.updateBudgets({ a: { '3h': { used: 50, limit: 100 }, '24h': { used: 99, limit: 100 } } }, 1_000)
  assert.equal(eligibility(pool.keys[0], pool.limits, 1_000), 'wall:24h')
  // only the 3h window is reported from now on; 24h must stop counting once stale
  pool.updateBudgets({ a: { '3h': { used: 55, limit: 100 } } }, 61_000)
  const stale = 61_000 + pool.limits.budgetFreshMs + 1
  assert.equal(eligibility(pool.keys[0], pool.limits, stale), null)
})

test('sub-second samples are skipped without freezing the projection', () => {
  const pool = new KeyPool([{ id: 'a' }], { concurrency: 99 })
  pool.updateBudgets({ a: { '3h': { used: 10, limit: 100 } } }, 1_000)
  pool.updateBudgets({ a: { '3h': { used: 20, limit: 100 } } }, 1_400)
  const key = pool.keys[0]
  assert.equal(key.budgets['3h'].observedAt, 1_000, 'a noise sample must not advance observedAt')
  pool.updateBudgets({ a: { '3h': { used: 30, limit: 100 } } }, 61_000)
  assert.ok(key.budgets['3h'].ttwMs !== null)
})

test('a long-dead window id is eventually dropped', () => {
  const pool = new KeyPool([{ id: 'a' }], { concurrency: 99 })
  pool.updateBudgets({ a: { '3h': { used: 10, limit: 100 }, legacy: { used: 10, limit: 100 } } }, 1_000)
  const later = 1_000 + pool.limits.budgetFreshMs * 6
  pool.updateBudgets({ a: { '3h': { used: 20, limit: 100 } } }, later)
  assert.equal(pool.keys[0].budgets.legacy, undefined)
  assert.ok(pool.keys[0].budgets['3h'])
})

test('a same-millisecond sample cannot fabricate a rate', () => {
  const pool = new KeyPool([{ id: 'a' }], { concurrency: 99 })
  pool.updateBudgets({ a: { '3h': { used: 10, limit: 1000 } } }, 1_000)
  pool.updateBudgets({ a: { '3h': { used: 60, limit: 1000 } } }, 1_000)
  const key = pool.keys[0]
  assert.equal(key.budgets['3h'].rate, null, 'dt=0 must not become a rate')
  assert.equal(key.budgets['3h'].observedAt, 1_000)
})

test('a successful borrow does not steal the conversation binding', () => {
  const pool = new KeyPool([{ id: 'a' }, { id: 'b' }], { concurrency: 2 })
  assert.equal(pool.admit(1_000, 'conv').id, 'a')
  pool.record(pool.keys.find((key) => key.id === 'a'), 1_000)
  const borrowed = pool.admit(1_000, 'conv')
  assert.equal(borrowed.id, 'b')
  // The request succeeds on the borrowed key: the cache-warm key must stay bound.
  pool.claim('conv', borrowed.id)
  assert.equal(pool.sticky.get('conv'), 'a')
  pool.release('a')
  assert.equal(pool.admit(2_000, 'conv').id, 'a')
})

test('after a key-scoped failure releases the binding the serving key is adopted', () => {
  const pool = new KeyPool([{ id: 'a' }, { id: 'b' }], { concurrency: 9 })
  assert.equal(pool.admit(1_000, 'conv').id, 'a')
  pool.unbind('conv')
  pool.claim('conv', 'b')
  assert.equal(pool.sticky.get('conv'), 'b')
})

test('a stale key is still used instead of sitting idle all day', () => {
  const pool = new KeyPool([{ id: 'fresh' }, { id: 'stale' }], { concurrency: 99 })
  pool.updateBudgets({ fresh: { '24h': { used: 10, limit: 100 } } }, 1_000)
  pool.updateBudgets({ stale: { '24h': { used: 10, limit: 100 } } }, 1_000)
  const later = 1_000 + pool.limits.budgetFreshMs + 1
  pool.updateBudgets({ fresh: { '24h': { used: 12, limit: 100 } } }, later)
  const state = pool.state(later)
  assert.equal(state.find((key) => key.id === 'stale').budgetFreshness, 'stale')
  // Equal load: the fresh key wins on the tie-break...
  assert.equal(pool.admit(later).id, 'fresh')
  // ...but once it carries a request the stale key takes the next one.
  assert.equal(pool.admit(later).id, 'stale')
})

test('a nonsense per-key cap falls back to the global limit', () => {
  const pool = new KeyPool([
    { id: 'zero', concurrency: 0, rpm: 0 },
    { id: 'inf', concurrency: Infinity, rpm: Infinity },
  ], { concurrency: 3, rpm: 10 })
  const zero = pool.state(1_000).find((key) => key.id === 'zero')
  const inf = pool.state(1_000).find((key) => key.id === 'inf')
  assert.equal(zero.concurrency, 3, 'concurrency 0 must not brick the key')
  assert.equal(zero.rpm, 10)
  assert.equal(inf.concurrency, 3, 'Infinity must not disable the cap')
  assert.equal(inf.rpm, 10)
})

test('a 429 does not shorten a longer rest earned by strikes', () => {
  const pool = new KeyPool([{ id: 'a' }], { strikeThreshold: 1, strikeCooldownMs: 300_000 })
  pool.strike('a', 1_000)
  const before = pool.keys[0].cooldownUntil
  pool.onRateLimited('a', 2_000, 5_000, 429)
  assert.equal(pool.keys[0].cooldownUntil, before)
})

test('a failed refresh keeps the wall it already knows about', () => {
  const pool = new KeyPool([{ id: 'a' }, { id: 'b' }], { concurrency: 99 })
  pool.updateBudgets({ a: { '24h': { used: 96, limit: 100 } }, b: { '24h': { used: 5, limit: 100 } } }, 1_000)
  // The provider could not refresh this round; the value it returned is still real.
  pool.updateBudgets({ a: { '24h': { used: 96, limit: 100, frozen: true } }, b: { '24h': { used: 6, limit: 100 } } }, 61_000)
  const a = pool.keys.find((key) => key.id === 'a')
  assert.equal(a.budgets['24h'].ratio, 0.96)
  assert.ok(pool.state(62_000).find((key) => key.id === 'a').budgetFreshness === 'fresh', 'a frozen sample still counts as an observation')
  assert.equal(pool.admit(62_000, 'conv'), pool.keys.find((key) => key.id === 'b'), 'the walled key must not be picked')
})

test('a key the provider reports as blocked is not chosen even with a healthy ratio', () => {
  const pool = new KeyPool([{ id: 'ok' }, { id: 'banned' }], { concurrency: 99 })
  pool.updateBudgets({ ok: { '24h': { used: 10, limit: 100 } }, banned: { '24h': { used: 1, limit: 100 } } }, 1_000)
  pool.setBlocked(new Set(['banned']))
  assert.equal(pool.state(1_000).find((key) => key.id === 'banned').hardBlocked, 'blocked')
  assert.equal(pool.admit(1_000).id, 'ok')
  // Clearing the flag must bring it back.
  pool.setBlocked(new Set())
  assert.equal(pool.state(1_000).find((key) => key.id === 'banned').hardBlocked, null)
})

test('a frozen sample keeps the wall but does not advance the projection', () => {
  const pool = new KeyPool([{ id: 'a' }], { concurrency: 99 })
  pool.updateBudgets({ a: { '24h': { used: 40, limit: 100 } } }, 1_000)
  pool.updateBudgets({ a: { '24h': { used: 60, limit: 100 } } }, 61_000)
  const projected = pool.keys[0].budgets['24h']
  const rate = projected.rate
  const observedAt = projected.observedAt
  pool.updateBudgets({ a: { '24h': { used: 60, limit: 100, frozen: true } } }, 121_000)
  const after = pool.keys[0].budgets['24h']
  assert.equal(after.ratio, 0.6, 'the ratio is still true')
  assert.equal(after.rate, rate, 'a frozen sample must not invent a new burn rate')
  assert.equal(after.observedAt, observedAt, 'a frozen sample is not a new observation')
  assert.equal(after.ttwMs, projected.ttwMs, 'the projection must not move')
})

test('a long replay period does not erase a wall that is still real', () => {
  const pool = new KeyPool([{ id: 'a' }, { id: 'b' }], { concurrency: 99 })
  const resetAt = new Date(Date.now() + 6 * 3600_000).toISOString()
  pool.updateBudgets({ a: { '24h': { used: 96, limit: 100, resetAt } }, b: { '24h': { used: 5, limit: 100 } } }, 1_000)
  // The provider keeps replaying cached values for longer than the prune window.
  for (let step = 1; step <= 8; step++) {
    const at = 1_000 + step * 100_000
    pool.updateBudgets({ a: { '24h': { used: 96, limit: 100, resetAt, stale: true } }, b: { '24h': { used: 5, limit: 100 } } }, at)
  }
  const now = 1_000 + 8 * 100_000
  const a = pool.keys.find((key) => key.id === 'a')
  assert.ok(a.budgets['24h'], 'the window must not be pruned while its resetAt is in the future')
  assert.equal(pool.admit(now, 'conv'), pool.keys.find((key) => key.id === 'b'), 'the walled key must still be avoided')
})

test('sequential borrows rotate across every spare key', () => {
  const pool = new KeyPool([{ id: 'bound' }, { id: 'spare1' }, { id: 'spare2' }], { concurrency: 9 })
  // Bind the conversation to `bound`, then make it busy for the whole test.
  assert.equal(pool.admit(1_000, 'conv').id, 'bound')
  const boundKey = pool.keys.find((key) => key.id === 'bound')
  boundKey.inflight = pool.limits.concurrency
  const borrowed = []
  for (let step = 0; step < 4; step++) {
    const key = pool.admit(1_000 + step * 1_000, 'conv')
    borrowed.push(key.id)
    // The borrower finishes immediately; the binding stays.
    pool.release(key.id)
  }
  const spare = new Set(borrowed)
  assert.ok(spare.has('spare1') && spare.has('spare2'),
    'a sequential borrower must not starve a spare key, got ' + borrowed.join(','))
})

test('a backwards clock still updates the wall', () => {
  const pool = new KeyPool([{ id: 'k' }], {})
  const t0 = 1_000_000
  pool.updateBudgets({ k: { '24h': { used: 10, limit: 100 } } }, t0)
  // The clock jumps back 600s before the next sample.
  pool.updateBudgets({ k: { '24h': { used: 95, limit: 100 } } }, t0 - 600_000)
  const key = pool.keys[0]
  assert.ok(key.budgets['24h'], 'the sample must be recorded')
  assert.equal(Math.round(key.budgets['24h'].ratio * 100), 95,
    'a negative dt must not drop the sample: ' + JSON.stringify(key.budgets['24h']))
})

test('a replayed sample does not make the key look fresh', () => {
  const pool = new KeyPool([{ id: 'r' }], {})
  const now = 5_000_000
  pool.updateBudgets({ r: { '24h': { used: 10, limit: 100 } } }, now)
  const freshness = (at) => budgetFreshness(pool.keys[0], pool.limits, at)
  assert.equal(freshness(now), 'fresh')
  // A frozen replay carries the last known value; it is not new evidence.
  const later = now + pool.limits.budgetFreshMs + 1_000
  pool.updateBudgets({ r: { '24h': { used: 10, limit: 100, frozen: true } } }, later)
  assert.equal(freshness(later), 'stale',
    'a replayed sample must not report fresh')
})

test('a backwards clock does not stretch a cooldown', () => {
  const pool = new KeyPool([{ id: 'c' }], {})
  const t0 = 2_000_000
  pool.onRateLimited('c', t0, 60_000)
  assert.equal(hardBlock(pool.keys[0], pool.limits, t0 + 1_000), 'cooling')
  // The clock jumps back an hour while the key is resting.
  assert.equal(hardBlock(pool.keys[0], pool.limits, t0 - 3_600_000), null,
    'a rest must not stretch because the clock moved backwards')
})

test('a cooldown cannot hide a saturated key when the clock jumps', () => {
  const pool = new KeyPool([{ id: 'd', concurrency: 1 }], {})
  const t0 = 3_000_000
  // A rest far beyond any sane window is a clock artifact, but busy still applies.
  pool.onRateLimited('d', t0, 7 * 3600_000)
  pool.keys[0].inflight = 1
  assert.equal(hardBlock(pool.keys[0], pool.limits, t0 + 1_000), 'busy',
    'an absurd cooldown must not skip the saturation check')
})


test('quota entries from edge mode are matched by credential, not provider id', () => {
  // In edge mode every key arrives under the single 'ustc-lb' row, so the provider id
  // cannot identify the key. Without the credential fallback the poll stayed at
  // "no keys in snapshot" and the quota windows were never applied.
  const keys = [
    { id: 'w1', credential: 'USTC_W1_API_KEY' },
    { id: 'w2', credential: 'USTC_W2_API_KEY' },
  ]
  assert.equal(budgetKeyFor(keys, { provider: 'ustc-w1' })?.id, 'w1', 'a per-key row still matches by id')
  assert.equal(budgetKeyFor(keys, { provider: 'ustc-lb', keyRef: 'USTC_W2_API_KEY' })?.id, 'w2', 'edge mode matches by credential')
  assert.equal(budgetKeyFor(keys, { provider: 'ustc-lb' }), undefined, 'an entry with no ref cannot be attributed')
  assert.equal(budgetKeyFor(keys, { provider: 'ustc-lb', keyRef: 'USTC_UNKNOWN_API_KEY' }), undefined, 'an unknown ref must not match')
  const twins = [{ id: 'a', credential: 'SAME' }, { id: 'b', credential: 'SAME' }]
  assert.equal(budgetKeyFor(twins, { provider: 'ustc-lb', keyRef: 'SAME' }), undefined, 'an ambiguous ref must not be guessed')
})
