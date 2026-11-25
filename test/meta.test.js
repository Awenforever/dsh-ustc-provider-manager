import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { VERSION } from '../version.js'

const here = new URL('..', import.meta.url)

test('the version is identical in package.json, version.js and the web client', () => {
  const pkg = JSON.parse(readFileSync(new URL('package.json', here), 'utf8'))
  const client = readFileSync(new URL('client.js', here), 'utf8')
  const upstream = readFileSync(new URL('upstream.js', here), 'utf8')
  assert.equal(pkg.version, VERSION)
  assert.match(client, new RegExp("const VERSION = '" + VERSION.replace(/\./g, '\\.') + "'"))
  // The User-Agent must not be a second hardcoded number again.
  assert.match(upstream, /'user-agent': 'dsh-ustc-provider-manager\/' \+ VERSION/)
})

test('the tarball ships everything the README tells the user to run', () => {
  const pkg = JSON.parse(readFileSync(new URL('package.json', here), 'utf8'))
  for (const required of ['index.js', 'pool.js', 'upstream.js', 'client.js', 'version.js', 'cordis.patch.yml', 'README.md', 'LICENSE', 'scripts/rollback-default-model.ps1']) {
    assert.ok(pkg.files.includes(required), 'files is missing ' + required)
  }
  assert.ok(!pkg.files.some((entry) => entry === 'test' || entry.endsWith('.tgz')))
})

test('the release gate passes on a clean tree', async () => {
  // A gate that only reports is not a gate: an earlier version printed the failure and
  // still exited 0, and the file-list test beside it compared strings to strings.
  const { execFileSync } = await import('node:child_process')
  const { fileURLToPath } = await import('node:url')
  const root = fileURLToPath(new URL('..', import.meta.url))
  const out = execFileSync(process.execPath, [path.join(root, 'scripts', 'preflight-release.mjs')], { cwd: root, encoding: 'utf8' })
  const report = JSON.parse(out)
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
  assert.equal(report.version, pkg.version)
  for (const entry of pkg.files) {
    if (entry.includes('*') || entry.includes('/')) continue
    assert.ok(report.files.includes(entry), 'the package must contain ' + entry)
  }
  assert.equal(report.files.some((file) => file.startsWith('test/')), false, 'the package must not ship tests')
})

test('the uninstall cleanup removes whole provider blocks and spares user rows', async () => {
  // Deleting only the apiKeyEnv line leaves a provider block with no credential: invalid
  // YAML instead of a removed entry. The script removes whole blocks by indentation.
  const { execFileSync } = await import('node:child_process')
  const { mkdtempSync, writeFileSync, readFileSync, mkdirSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')
  const root = path.dirname(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')))
  const home = mkdtempSync(path.join(tmpdir(), 'cleanup-'))
  mkdirSync(path.join(home, 'profiles', 'desktop'), { recursive: true })
  const patch = path.join(home, 'profiles', 'desktop', 'cordis.patch.yml')
  writeFileSync(patch, [
    '- id: dsh-llm-pi-ai',
    '  config:',
    '    providers:',
    '      ustc-mine:',
    '        apiKeyEnv: USTC_API_KEY',
    '      ustc-k1:',
    '        displayName: k1',
    '        apiKeyEnv: USTC_POOL_K1_API_KEY',
    '        models:',
    '          - deepseek-flash',
    '      ustc-tail:',
    '        apiKeyEnv: USTC_OTHER_API_KEY',
  ].join('\n'))
  const creds = path.join(home, '.credentials.yaml')
  writeFileSync(creds, 'USTC_API_KEY: sk-user\nUSTC_POOL_K1_API_KEY: sk-k1\n')
  execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts', 'cleanup-uninstall.ps1'), '-Profile', 'desktop'], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' })
  const after = readFileSync(patch, 'utf8')
  assert.equal(after.includes('USTC_POOL_K1_API_KEY'), false, 'the pool block must be gone')
  assert.equal(after.includes('deepseek-flash'), false, 'the whole block must go, not just one line')
  assert.ok(after.includes('ustc-mine'), 'a user-declared provider must survive')
  assert.ok(after.includes('ustc-tail'), 'an unrelated provider must survive')
  const afterCreds = readFileSync(creds, 'utf8')
  assert.equal(afterCreds.includes('USTC_POOL_K1_API_KEY'), false, 'the pool credential must be gone')
  assert.ok(afterCreds.includes('USTC_API_KEY: sk-user'), 'a user credential must survive')
})
