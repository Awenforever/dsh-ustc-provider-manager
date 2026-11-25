import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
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

test('the release package is complete and the versions agree', async () => {
  // The version story has drifted twice and shipped install docs pointing at an older
  // build. This runs the same preflight a human would run before tagging.
  const { execFileSync } = await import('node:child_process')
  const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
  const out = execFileSync(process.execPath, ['scripts/preflight-release.mjs'], { cwd: root, encoding: 'utf8' })
  const report = JSON.parse(out)
  assert.equal(report.version, JSON.parse((await import('node:fs')).readFileSync(root + 'package.json', 'utf8')).version)
  assert.ok(report.files.includes('index.js'))
})
