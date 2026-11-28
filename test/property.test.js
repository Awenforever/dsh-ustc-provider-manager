import test from 'node:test'
import assert from 'node:assert/strict'
import { KeyPool, eligibility as poolEligibility } from '../pool.js'

// Seeded so a failure is reproducible: the point is to explore many states, not to be random.
function rng (seed) {
  let state = seed
  return () => { state = (state * 1103515245 + 12345) & 0x7fffffff; return state / 0x7fffffff }
}
const NOW = 1_800_000_000_000
const WINDOW_ORDER = ["3h", "12h", "24h"]

test('admission invariants hold across random pool states', () => {
  const random = rng(20261128)
  const pick = (list) => list[Math.floor(random() * list.length)]
  const int = (lo, hi) => lo + Math.floor(random() * (hi - lo + 1))
  for (let iter = 0; iter < 1500; iter++) {
    const count = int(1, 5)
    const keys = []
    for (let i = 0; i < count; i += 1) {
      const key = { id: "k" + i }
      if (random() < 0.2) key.enabled = false
      if (random() < 0.2) key.cooldownUntil = NOW + int(1, 600) * 1000
      if (random() < 0.15) key.concurrency = int(1, 2)
      keys.push(key)
    }
    const pool = new KeyPool(keys, { concurrency: int(1, 4), wallFraction: 0.9 })
    const observations = {}
    for (const key of keys) {
      if (random() < 0.5) observations[key.id] = { [pick(WINDOW_ORDER)]: { used: int(0, 100), limit: 100 } }
    }
    try { pool.updateBudgets(observations, NOW) } catch { /* a malformed snapshot must not crash admission */ }

    const eligible = pool.keys.some((key) => poolEligibility(key, pool.limits, NOW) === null)
    const chosen = pool.admit(NOW, "s" + iter)
    // I1: a disabled key is never handed out.
    if (chosen !== null) assert.equal(chosen.enabled === false, false, "iter " + iter + ": disabled key chosen " + chosen.id)
    // I2: an eligible key exists => admission must succeed.
    if (eligible) assert.notEqual(chosen, null, "iter " + iter + ": eligible key existed but admission returned null")

    if (chosen !== null) {
      // I3: admission and release are symmetric — no slot leaks.
      const before = pool.keys.reduce((sum, key) => sum + (key.inflight || 0), 0)
      pool.release(chosen.id)
      const after = pool.keys.reduce((sum, key) => sum + (key.inflight || 0), 0)
      assert.equal(after, before - 1, "iter " + iter + ": release did not return the slot")
    }
  }
})

test('a walled pool prefers the window that recovers soonest', () => {
  const random = rng(777)
  for (let iter = 0; iter < 300; iter += 1) {
    const windows = ["3h", "12h", "24h"].slice(0, 2 + Math.floor(random() * 2))
    const keys = windows.map((win) => ({ id: win }))
    const pool = new KeyPool(keys, { concurrency: 99, wallFraction: 0.9 })
    const observations = {}
    for (const win of windows) observations[win] = { [win]: { used: 96, limit: 100 } }
    pool.updateBudgets(observations, NOW)
    const chosen = pool.admit(NOW, "wall" + iter)
    assert.notEqual(chosen, null, "iter " + iter + ": a walled pool must still serve")
    // The shortest window resets first, so it is the cheapest to spend.
    assert.equal(chosen.id, "3h", "iter " + iter + ": expected the 3h wall, got " + chosen.id)
  }
})