import { KeyPool, eligibility } from './pool.js'
const pool = new KeyPool([{ id: 'lja' }, { id: 'wmw' }])
pool.updateWindows({ lja: { '24h': { ratio: 0.95 } } })
const k = pool.keys.find((x) => x.id === 'lja')
console.log('wallFraction=' + pool.limits.wallFraction)
console.log('windows=' + JSON.stringify(k.windows))
console.log('eligible=' + String(eligibility(k, pool.limits, Date.now())))