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

test('the uninstall cleanup never removes a user provider', async () => {
  // Two shapes broke the first version: a comment mentioning a pool ref (its indentation
  // pointed at providers:) and a flow mapping (everything on one line). Both must be left
  // alone, and the script must say so rather than guess.
  const { execFileSync } = await import('node:child_process')
  const { mkdtempSync, writeFileSync, readFileSync, mkdirSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')
  const root = path.dirname(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')))
  const home = mkdtempSync(path.join(tmpdir(), 'cleanup2-'))
  mkdirSync(path.join(home, 'profiles', 'desktop'), { recursive: true })
  const patch = path.join(home, 'profiles', 'desktop', 'cordis.patch.yml')
  writeFileSync(patch, [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      ustc-mine:',
    '        displayName: mine',
    '        # was apiKeyEnv: USTC_POOL_OLD_API_KEY',
    '        apiKeyEnv: USTC_API_KEY',
    '      ustc-flow: { displayName: flow, apiKeyEnv: USTC_POOL_FLOW_API_KEY }',
    '      ustc-k1:',
    '        apiKeyEnv: USTC_POOL_K1_API_KEY',
    '        models:',
    '          - deepseek-flash',
    '      ustc-tail:',
    '        apiKeyEnv: USTC_OTHER_API_KEY',
  ].join('\n'))
  let status = 0
  try {
    execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts', 'cleanup-uninstall.ps1'), '-Profile', 'desktop', '-DeleteUnusedCredentials'], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' })
  } catch (error) { status = error.status }
  const after = readFileSync(patch, 'utf8')
  assert.ok(after.includes('ustc-mine:'), 'a comment mentioning a pool ref must not cost the user row')
  assert.ok(after.includes('USTC_API_KEY'), 'the user credential line must survive')
  assert.ok(after.includes('ustc-flow:'), 'a flow mapping cannot be delimited; leave it alone')
  assert.ok(after.includes('ustc-tail:'), 'an unrelated provider must survive')
  assert.equal(after.includes('ustc-k1:'), false, 'the pool block must be removed')
  assert.equal(after.includes('deepseek-flash'), false, 'the whole pool block must go')
  assert.equal(status, 4, 'manual cleanup must be reported through the exit code')
})

test('an emptied credential mapping stays a mapping', async () => {
  // Removing every ref left a bare `refs:`, which YAML reads as null: afterwards every
  // credential write failed with "Expected YAML collection at refs".
  const { execFileSync } = await import('node:child_process')
  const { mkdtempSync, writeFileSync, readFileSync, mkdirSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')
  const root = path.dirname(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')))
  const home = mkdtempSync(path.join(tmpdir(), 'cleanup3-'))
  mkdirSync(path.join(home, 'profiles', 'desktop'), { recursive: true })
  writeFileSync(path.join(home, 'profiles', 'desktop', 'cordis.patch.yml'), '- id: dsh-llm-pi-ai\n  config:\n    providers:\n      ustc-k1:\n        apiKeyEnv: USTC_POOL_K1_API_KEY\n')
  const creds = path.join(home, '.credentials.yaml')
  writeFileSync(creds, 'refs:\n  USTC_POOL_K1_API_KEY: sk-k1\n')
  execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts', 'cleanup-uninstall.ps1'), '-Profile', 'desktop', '-DeleteUnusedCredentials'], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' })
  const after = readFileSync(creds, 'utf8')
  assert.ok(after.includes('refs: {}'), 'an emptied mapping must stay a mapping, got: ' + JSON.stringify(after))
  assert.equal(after.includes('USTC_POOL_K1_API_KEY'), false)
})

test('the rollback script leaves other profiles byte-identical', async () => {
  // The rollback edits a real config file. Twice it changed more than the target: once
  // every profile that mentioned the block, once a profile whose edit could not take
  // effect. This pins the narrow behaviour on a fixture.
  const { execFileSync } = await import('node:child_process')
  const { mkdtempSync, writeFileSync, readFileSync, mkdirSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')
  const root = path.dirname(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')))
  const home = mkdtempSync(path.join(tmpdir(), 'rollback-'))
  for (const profile of ['desktop', 'other']) mkdirSync(path.join(home, 'profiles', profile), { recursive: true })
  const block = (provider) => ['- id: agent-default-model', '  config:', '    provider: ' + provider, '    model: keep-me', ''].join('\n')
  const patch = path.join(home, 'profiles', 'desktop', 'cordis.patch.yml')
  writeFileSync(patch, block('ustc-lb') + ['- id: llm-pi-ai', '  config:', '    providers:', '      ustc-direct:', '        apiKeyEnv: USTC_API_KEY', ''].join('\n'))
  const other = path.join(home, 'profiles', 'other', 'cordis.patch.yml')
  writeFileSync(other, block('ustc-lb'))
  const otherBefore = readFileSync(other, 'utf8')
  execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts', 'rollback-default-model.ps1'), '-Profile', 'desktop', '-Provider', 'ustc-direct'], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' })
  const after = readFileSync(patch, 'utf8')
  assert.ok(after.includes('provider: ustc-direct'), 'the target profile must be rolled back: ' + after)
  assert.ok(after.includes('model: keep-me'), 'the model line must be preserved')
  assert.equal(readFileSync(other, 'utf8'), otherBefore, 'an unnamed profile must not be touched')
  // A bare run used to rewrite every profile that mentions the block.
  let bareStatus = 0
  const before2 = readFileSync(patch, 'utf8')
  try {
    execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts', 'rollback-default-model.ps1'), '-Provider', 'ustc-direct'], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' })
  } catch (error) { bareStatus = error.status }
  assert.equal(bareStatus, 2, 'a run without -Profile must refuse')
  assert.equal(readFileSync(patch, 'utf8'), before2, 'the refusal must not change anything')
})

test('the cleanup keeps a credential another profile still uses', async () => {
  // The credential store is shared by every profile under one DSH_HOME. Deleting a ref
  // another profile references turns that profile into MISSING_CREDENTIAL on every
  // request, with nothing on screen to explain why.
  const { execFileSync } = await import('node:child_process')
  const { mkdtempSync, writeFileSync, readFileSync, mkdirSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')
  const root = path.dirname(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')))
  const home = mkdtempSync(path.join(tmpdir(), 'cleanup4-'))
  for (const profile of ['desktop', 'web']) mkdirSync(path.join(home, 'profiles', profile), { recursive: true })
  writeFileSync(path.join(home, 'profiles', 'desktop', 'cordis.patch.yml'), [
    '- id: dsh-ustc-provider-manager',
    '  config:',
    '    keys:',
    '      - id: k1',
    '        credential: USTC_POOL_K1_API_KEY',
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      ustc-k1:',
    '        apiKeyEnv: USTC_POOL_K1_API_KEY',
    '      ustc-shared:',
    '        apiKeyEnv: USTC_POOL_SHARED_API_KEY',
  ].join('\n'))
  const web = path.join(home, 'profiles', 'web', 'cordis.patch.yml')
  writeFileSync(web, '- id: llm-pi-ai\n  config:\n    providers:\n      ustc-shared:\n        apiKeyEnv: USTC_POOL_SHARED_API_KEY\n')
  const webBefore = readFileSync(web, 'utf8')
  const creds = path.join(home, '.credentials.yaml')
  writeFileSync(creds, 'refs:\n  USTC_POOL_K1_API_KEY: sk-1\n  USTC_POOL_SHARED_API_KEY: sk-shared\n')
  execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts', 'cleanup-uninstall.ps1'), '-Profile', 'desktop', '-DeleteUnusedCredentials'], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' })
  const rest = readFileSync(creds, 'utf8')
  assert.ok(rest.includes('USTC_POOL_SHARED_API_KEY'), 'a ref another profile uses must survive: ' + rest)
  assert.equal(rest.includes('USTC_POOL_K1_API_KEY'), false, 'the unused pool ref must go')
  assert.equal(readFileSync(web, 'utf8'), webBefore, 'the other profile must not be touched')
  const patch = readFileSync(path.join(home, 'profiles', 'desktop', 'cordis.patch.yml'), 'utf8')
  assert.ok(patch.includes('keys: []'), 'an emptied key list must stay a list: ' + patch)
  assert.ok(patch.includes('providers: {}'), 'an emptied provider table must stay a mapping')
  assert.equal(patch.includes('- id: k1'), false, 'a ghost key must not survive the cleanup')
})

test('a bare profile name never resolves against the working directory', async () => {
  // Resolving -Profile against the cwd first meant a folder named "desktop" in the cwd was
  // edited instead of the real profile, and the script reported success.
  const { execFileSync } = await import('node:child_process')
  const { mkdtempSync, writeFileSync, readFileSync, mkdirSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')
  const root = path.dirname(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')))
  const home = mkdtempSync(path.join(tmpdir(), 'profres-'))
  const cwd = mkdtempSync(path.join(tmpdir(), 'profres-cwd-'))
  mkdirSync(path.join(home, 'profiles', 'desktop'), { recursive: true })
  mkdirSync(path.join(cwd, 'desktop'), { recursive: true })
  const block = ['- id: agent-default-model', '  config:', '    provider: ustc-lb', '    model: m', ''].join('\n')
  const pi = ['- id: llm-pi-ai', '  config:', '    providers:', '      ustc-direct:', '        apiKeyEnv: USTC_API_KEY', ''].join('\n')
  writeFileSync(path.join(home, 'profiles', 'desktop', 'cordis.patch.yml'), block + pi)
  const decoy = path.join(cwd, 'desktop', 'cordis.patch.yml')
  writeFileSync(decoy, block)
  execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts', 'rollback-default-model.ps1'), '-Profile', 'desktop', '-Provider', 'ustc-direct'], { cwd, env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' })
  assert.ok(readFileSync(path.join(home, 'profiles', 'desktop', 'cordis.patch.yml'), 'utf8').includes('provider: ustc-direct'), 'the real profile must be rolled back')
  assert.ok(readFileSync(decoy, 'utf8').includes('provider: ustc-lb'), 'a same-named directory in the cwd must not be touched')
})

test('every provider with a models list can be rolled back to', async () => {
  // The scanner treated a models: list item ("- id: deepseek-flash") as the end of the
  // llm block, so only the table's FIRST provider was ever recognized and rolling back to
  // any other one exited 6 on a real profile.
  const { execFileSync } = await import('node:child_process')
  const { mkdtempSync, writeFileSync, mkdirSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')
  const root = path.dirname(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')))
  const home = mkdtempSync(path.join(tmpdir(), 'rbtiers-'))
  mkdirSync(path.join(home, 'profiles', 'desktop'), { recursive: true })
  writeFileSync(path.join(home, 'profiles', 'desktop', 'cordis.patch.yml'), [
    '- id: agent-default-model',
    '  config:',
    '    provider: ustc-lb',
    '    model: deepseek-flash',
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      ustc-wmw:',
    '        apiKeyEnv: USTC_POOL_WMW_API_KEY',
    '        models:',
    '          - id: deepseek-flash',
    '            maxTokens: 8192',
    '      ustc-wjh:',
    '        apiKeyEnv: USTC_POOL_WJH_API_KEY',
    '        models:',
    '          - id: deepseek-flash',
  ].join('\n'))
  for (const provider of ['ustc-wmw', 'ustc-wjh']) {
    let status = 0
    try {
      execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts', 'rollback-default-model.ps1'), '-Profile', 'desktop', '-Provider', provider, '-DryRun'], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' })
    } catch (error) { status = error.status }
    assert.equal(status, 0, 'rolling back to ' + provider + ' must be accepted, got exit ' + status)
  }
})

test('a flow-style credential map is cleaned as well', async () => {
  // The host sometimes writes the store as one line: "refs: { K: v, K2: v2 }". The first
  // cleanup only matched block lines, so it reported "0 refs" and left every pool secret
  // behind while the README promised deletion.
  const { execFileSync } = await import('node:child_process')
  const { mkdtempSync, writeFileSync, readFileSync, mkdirSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')
  const root = path.dirname(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')))
  const home = mkdtempSync(path.join(tmpdir(), 'cleanup-flow-'))
  mkdirSync(path.join(home, 'profiles', 'desktop'), { recursive: true })
  writeFileSync(path.join(home, 'profiles', 'desktop', 'cordis.patch.yml'), [
    '- id: dsh-ustc-provider-manager',
    '  config:',
    '    keys:',
    '      - id: k1',
    '        credential: USTC_POOL_K1_API_KEY',
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      ustc-k1:',
    '        apiKeyEnv: USTC_POOL_K1_API_KEY',
  ].join('\n'))
  const creds = path.join(home, '.credentials.yaml')
  writeFileSync(creds, 'refs: { USTC_POOL_K1_API_KEY: sk-1, USTC_MINE: sk-mine }\n')
  execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts', 'cleanup-uninstall.ps1'), '-Profile', 'desktop', '-DeleteUnusedCredentials'], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' })
  const after = readFileSync(creds, 'utf8')
  assert.equal(after.includes('USTC_POOL_K1_API_KEY'), false, 'the pool ref must be removed from a flow map: ' + after)
  assert.ok(after.includes('USTC_MINE'), 'a user ref in the same flow map must survive: ' + after)
})

test('omitting -Provider is refused instead of defaulting', async () => {
  // The script had a hardcoded ustc-flh default, so "-Profile desktop" alone silently
  // rewrote the user's default model to a provider they never named.
  const { execFileSync } = await import('node:child_process')
  const { mkdtempSync, writeFileSync, readFileSync, mkdirSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')
  const root = path.dirname(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')))
  const home = mkdtempSync(path.join(tmpdir(), 'rbprovider-'))
  mkdirSync(path.join(home, 'profiles', 'desktop'), { recursive: true })
  const patch = path.join(home, 'profiles', 'desktop', 'cordis.patch.yml')
  writeFileSync(patch, ['- id: agent-default-model', '  config:', '    provider: ustc-wjh', ''].join('\n'))
  const before = readFileSync(patch, 'utf8')
  let status = 0
  try {
    execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts', 'rollback-default-model.ps1'), '-Profile', 'desktop', '-DeleteUnusedCredentials'], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' })
  } catch (error) { status = error.status }
  assert.equal(status, 2, 'a run without -Provider must refuse, got ' + status)
  assert.equal(readFileSync(patch, 'utf8'), before, 'the refusal must not change the file')
})

test('a ref another profile quotes is still a reference', async () => {
  // Checking only for a bare apiKeyEnv line missed quoted refs, flow maps and keys: entries,
  // so a credential another profile still used was deleted and that profile then failed
  // every request with MISSING_CREDENTIAL.
  const { execFileSync } = await import('node:child_process')
  const { mkdtempSync, writeFileSync, readFileSync, mkdirSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')
  const root = path.dirname(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')))
  const home = mkdtempSync(path.join(tmpdir(), 'cleanup-quoted-'))
  for (const profile of ['desktop', 'web']) mkdirSync(path.join(home, 'profiles', profile), { recursive: true })
  writeFileSync(path.join(home, 'profiles', 'desktop', 'cordis.patch.yml'), [
    '- id: some-other-plugin',
    '  config:',
    '    keys:',
    '      - id: other1',
    '        credential: OTHER_API_KEY',
    '- id: dsh-ustc-provider-manager',
    '  config:',
    '    keys:',
    '      - id: k1',
    '        credential: USTC_POOL_K1_API_KEY',
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      ustc-k1:',
    '        apiKeyEnv: USTC_POOL_K1_API_KEY',
  ].join('\n'))
  writeFileSync(path.join(home, 'profiles', 'web', 'cordis.patch.yml'), ['- id: llm-pi-ai', '  config:', '    providers:', '      ustc-q:', '        apiKeyEnv: "USTC_POOL_QUOTED_API_KEY"'].join('\n'))
  writeFileSync(path.join(home, 'cordis.patch.yml'), ['- id: llm-pi-ai', '  config:', '    providers:', '      ustc-h:', '        apiKeyEnv: USTC_POOL_HOME_API_KEY'].join('\n'))
  const creds = path.join(home, '.credentials.yaml')
  writeFileSync(creds, 'refs:\n  USTC_POOL_K1_API_KEY: sk-1\n  USTC_POOL_QUOTED_API_KEY: sk-q\n  USTC_POOL_HOME_API_KEY: sk-h\n')
  execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts', 'cleanup-uninstall.ps1'), '-Profile', 'desktop', '-DeleteUnusedCredentials'], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' })
  const rest = readFileSync(creds, 'utf8')
  assert.ok(rest.includes('USTC_POOL_QUOTED_API_KEY'), 'a quoted ref elsewhere must survive: ' + rest)
  assert.ok(rest.includes('USTC_POOL_HOME_API_KEY'), 'a home-layer ref must survive: ' + rest)
  assert.equal(rest.includes('USTC_POOL_K1_API_KEY'), false, 'the unused ref must go')
  const patch = readFileSync(path.join(home, 'profiles', 'desktop', 'cordis.patch.yml'), 'utf8')
  assert.ok(patch.includes('OTHER_API_KEY'), "another plugin's key list must be untouched")
  assert.ok(patch.includes('keys: []'), 'the pool key list must be emptied, not left as null')
})

test('the default cleanup leaves the credential store alone', async () => {
  // The store is shared by every profile and by the home layer; a wrong guess breaks a
  // profile with MISSING_CREDENTIAL. Deleting is therefore opt-in.
  const { execFileSync } = await import('node:child_process')
  const { mkdtempSync, writeFileSync, readFileSync, mkdirSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')
  const root = path.dirname(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')))
  const home = mkdtempSync(path.join(tmpdir(), 'cleanup-default-'))
  mkdirSync(path.join(home, 'profiles', 'desktop'), { recursive: true })
  writeFileSync(path.join(home, 'profiles', 'desktop', 'cordis.patch.yml'), [
    '- id: dsh-ustc-provider-manager',
    '  config:',
    '    keys:',
    '      - id: k1',
    '        credential: USTC_POOL_K1_API_KEY',
  ].join('\n'))
  const creds = path.join(home, '.credentials.yaml')
  const original = 'refs:\n  USTC_POOL_K1_API_KEY: sk-1\n'
  writeFileSync(creds, original)
  execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts', 'cleanup-uninstall.ps1'), '-Profile', 'desktop'], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' })
  assert.equal(readFileSync(creds, 'utf8'), original, 'the default run must not touch the credential store')
  const patch = readFileSync(path.join(home, 'profiles', 'desktop', 'cordis.patch.yml'), 'utf8')
  assert.ok(patch.includes('keys: []'), 'the key list is still cleaned by default')
})

test('a provider declared only in the home layer is accepted', async () => {
  // The home layer applies to every profile; a provider declared there is inherited, so
  // requiring every profile to declare it as well rejected a perfectly valid rollback.
  const { execFileSync } = await import('node:child_process')
  const { mkdtempSync, writeFileSync, readFileSync, mkdirSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')
  const root = path.dirname(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')))
  const home = mkdtempSync(path.join(tmpdir(), 'rbhome-'))
  for (const profile of ['desktop', 'web']) mkdirSync(path.join(home, 'profiles', profile), { recursive: true })
  writeFileSync(path.join(home, 'cordis.patch.yml'), [
    '- id: agent-default-model',
    '  config:',
    '    provider: ustc-lb',
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      direct-one:',
    '        apiKeyEnv: USTC_DIRECT_API_KEY',
  ].join('\n'))
  const patch = path.join(home, 'profiles', 'desktop', 'cordis.patch.yml')
  writeFileSync(patch, ['- id: agent-default-model', '  config:', '    provider: ustc-lb', ''].join('\n'))
  let status = 0
  try {
    execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts', 'rollback-default-model.ps1'), '-Profile', 'desktop', '-Provider', 'direct-one', '-DryRun'], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' })
  } catch (error) { status = error.status }
  assert.equal(status, 0, 'a provider the home layer declares is inherited by every profile, got exit ' + status)
})

test('a rollback with no declaration anywhere is refused', async () => {
  // With no profile patch present the "undeclared" list was empty, so pointing the home
  // layer at a provider nothing declares passed the guard and reported "would change".
  const { execFileSync } = await import('node:child_process')
  const { mkdtempSync, writeFileSync, mkdirSync, readFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')
  const root = path.dirname(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')))
  const home = mkdtempSync(path.join(tmpdir(), 'rbnone-'))
  mkdirSync(path.join(home, 'profiles', 'desktop'), { recursive: true })
  writeFileSync(path.join(home, 'profiles', 'desktop', '.keep'), '')
  const homePatch = path.join(home, 'cordis.patch.yml')
  writeFileSync(homePatch, ['- id: agent-default-model', '  config:', '    provider: ustc-lb', ''].join('\n'))
  const before = readFileSync(homePatch, 'utf8')
  let status = 0
  try {
    execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts', 'rollback-default-model.ps1'), '-AllProfiles', '-Provider', 'ghost-provider', '-DryRun'], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' })
  } catch (error) { status = error.status }
  assert.equal(status, 6, 'nothing declares ghost-provider, so the rollback must fail, got ' + status)
  assert.equal(readFileSync(homePatch, 'utf8'), before, 'the refusal must not change the file')
})

test('a rollback never keeps a model the target does not declare', async () => {
  // Switching provider while keeping the old model leaves the app failing with UNKNOWN_MODEL
  // and making no upstream call; by then the plugin (and this script) is already gone.
  const { execFileSync } = await import('node:child_process')
  const { mkdtempSync, writeFileSync, readFileSync, mkdirSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')
  const root = path.dirname(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')))
  const home = mkdtempSync(path.join(tmpdir(), 'rbmodel-'))
  mkdirSync(path.join(home, 'profiles', 'desktop'), { recursive: true })
  const patch = path.join(home, 'profiles', 'desktop', 'cordis.patch.yml')
  writeFileSync(patch, [
    '- id: agent-default-model',
    '  config:',
    '    provider: ustc-lb',
    '    model: deepseek-flash',
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      direct-one:',
    '        apiKeyEnv: USTC_DIRECT_API_KEY',
    '        models:',
    '          - id: mock-1',
  ].join('\n'))
  const before = readFileSync(patch, 'utf8')
  let status = 0
  try {
    execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts', 'rollback-default-model.ps1'), '-Profile', 'desktop', '-Provider', 'direct-one'], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' })
  } catch (error) { status = error.status }
  assert.equal(status, 6, 'keeping an undeclared model must fail, got exit ' + status)
  assert.equal(readFileSync(patch, 'utf8'), before, 'the refusal must not change the file')
  // With -Model the same rollback succeeds.
  let okStatus = 0
  try {
    execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts', 'rollback-default-model.ps1'), '-Profile', 'desktop', '-Provider', 'direct-one', '-Model', 'mock-1'], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' })
  } catch (error) { okStatus = error.status }
  assert.equal(okStatus, 0, 'passing a declared model must succeed, got exit ' + okStatus)
  const after = readFileSync(patch, 'utf8')
  assert.ok(after.includes('provider: direct-one'))
  assert.ok(after.includes('model: mock-1'))
})
