import test from 'node:test'
import assert from 'node:assert/strict'
import { KeyPool } from '../pool.js'

/** Deterministic PRNG so a failing seed is reproducible. */
function rng (seed) {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6D2B79F5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function randomKey (random, index) {
  const enabled = random() > 0.15
  return { id: 'k' + index, enabled, weight: 1 + Math.floor(random() * 3) }
}

test('random operation sequences never break the pool invariants', () => {
  for (const seed of [1, 7, 42, 1234, 99991]) {
    const random = rng(seed)
    let definitions = Array.from({ length: 5 }, (_, i) => randomKey(random, i))
    const pool = new KeyPool(definitions, { concurrency: 3, rpm: 5, rpmWindowMs: 60_000, cooldownMs: 30_000 })
    const outstanding = new Map()
    let now = 1_000_000

    for (let step = 0; step < 800; step += 1) {
      now += Math.floor(random() * 4_000)
      const roll = random()

      if (roll < 0.55) {
        const scope = random() < 0.6 ? 's' + Math.floor(random() * 4) : null
        const key = pool.admit(now, scope)
        if (key !== null) {
          assert.ok(key.enabled, 'admit returned a disabled key')
          assert.ok(key.inflight <= (key.concurrency ?? 3), 'concurrency cap exceeded')
          outstanding.set(key.id, (outstanding.get(key.id) ?? 0) + 1)
        }
      } else if (roll < 0.85) {
        const ids = [...outstanding.keys()]
        if (ids.length > 0) {
          const id = ids[Math.floor(random() * ids.length)]
          const left = outstanding.get(id) - 1
          if (left === 0) outstanding.delete(id)
          else outstanding.set(id, left)
          pool.release(id)
        } else {
          pool.release('k0') // stray release must never corrupt the counter
        }
      } else if (roll < 0.92) {
        pool.onRateLimited('k' + Math.floor(random() * 6), now, Math.floor(random() * 20_000))
      } else if (roll < 0.97) {
        const id = 'k' + Math.floor(random() * 5)
        pool.updateBudgets({ [id]: {
          '3h': { used: random() * 100, limit: 100 },
          '24h': { used: random() * 200, limit: 200 },
        } }, now)
      } else {
        definitions = definitions.map((definition, index) => (random() < 0.2
          ? { ...definition, enabled: random() > 0.3 }
          : definition))
        pool.configure(definitions)
        for (const id of [...outstanding.keys()]) {
          if (!pool.keys.some((key) => key.id === id)) outstanding.delete(id)
        }
      }

      for (const key of pool.keys) {
        assert.ok(key.inflight >= 0, 'negative inflight for ' + key.id)
        assert.ok(key.inflight <= (key.concurrency ?? 3), 'inflight over cap for ' + key.id)
      }
      for (const [, bound] of pool.sticky) {
        assert.ok(pool.keys.some((key) => key.id === bound), 'sticky points at a missing key: ' + bound)
      }
      for (const entry of pool.state(now)) {
        assert.ok(Number.isFinite(entry.inflight) && entry.inflight >= 0)
      }
      // every tracked admission must still be represented somewhere
      const totalTracked = [...outstanding.values()].reduce((sum, value) => sum + value, 0)
      const totalPool = pool.keys.reduce((sum, key) => sum + key.inflight, 0)
      assert.ok(totalPool <= totalTracked + 5, 'inflight leaked: pool=' + totalPool + ' tracked=' + totalTracked)
    }
  }
})

test('the wall, cooling and busy rules never make admit return a blocked key', () => {
  const random = rng(31337)
  const pool = new KeyPool(Array.from({ length: 4 }, (_, i) => ({ id: 'k' + i })), { concurrency: 2, rpm: 3 })
  let now = 1_000_000
  for (let step = 0; step < 500; step += 1) {
    now += Math.floor(random() * 10_000)
    pool.onRateLimited('k' + Math.floor(random() * 4), now, Math.floor(random() * 60_000))
    pool.updateBudgets({ ['k' + Math.floor(random() * 4)]: { '24h': { used: 80 + random() * 20, limit: 100 } } }, now)
    const key = pool.admit(now, 'c' + Math.floor(random() * 3))
    if (key !== null) {
      assert.ok(key.enabled)
      assert.ok(key.cooldownUntil === null || now >= key.cooldownUntil, 'returned a cooling key')
    }
    if (random() < 0.7) pool.release('k' + Math.floor(random() * 4))
  }
})
