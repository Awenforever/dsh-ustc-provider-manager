# dsh-ustc-provider-manager

One model provider in front of **N USTC API keys**. DeepSeek Harness sees a single
provider (`USTC 号池`); inside, the plugin picks the least-loaded key for every new
conversation, keeps a conversation on the same key while it is healthy, and moves it
before the key runs out of quota.

## What it does

- **Load balancing** — a new conversation, subagent, scheduled task or goal gets the
  least-loaded eligible key. Conversations already running keep their key.
- **Three quota windows** — `3h`, `12h` and `24h` are tracked separately. A key is
  avoided once any window passes 90%, and is migrated when its projected time-to-wall
  falls inside the lookahead.
- **Never refuses while a key is usable** — if every key is past the wall, the pool
  keeps serving and prefers the key whose wall recovers soonest (3h before 12h before
  24h) instead of wasting the last of the budget.
- **Waits instead of failing** — when every key is momentarily at its concurrency or
  rate limit, a request queues for a slot (default 20s) rather than erroring.
- **Fuse** — after repeated adapter failures the pool stops dispatching for a minute
  and then lets one probe through, so a broken adapter cannot take every call down.

## Install

This package is distributed as a local tarball (`dsh-ustc-provider-manager-<version>.tgz`)
built from this repository, not from the npm registry. Install it with the Harness CLI,
pointing at the file you built or downloaded:

```
dsh plugin --profile desktop add <path-to>/dsh-ustc-provider-manager-<version>.tgz
```

If `dsh` is not on your PATH, call the CLI inside the app installation:
`<app>/resources/runtime/cli/bin/dsh.cmd`. You can also use
**Settings → Plugins → add from a local package** and pick the same tarball.

Build the tarball yourself with `npm pack` in this directory; the archive contains
`index.js`, `pool.js`, `upstream.js`, `client.js`, `version.js`,
`cordis.patch.yml`, `README.md`, `LICENSE`, `docs-*.md` and `scripts/` — no tests.
After installing, open **Settings → USTC 号池**: the header shows the running version, which
must match the tarball you installed.

Restart the app once after installing a host plugin. Then pick `USTC 号池` as the
provider for the model you want, or keep your existing provider as the default and
select the pool per conversation.

## Manage keys

Settings → **USTC 号池** lists every key with its in-flight count, served count, wall
state and time-to-wall. Add a key by name + secret; the secret is written to the
credential service (`USTC_POOL_<NAME>_API_KEY`) and never displayed again.

Existing installations need no manual key list: on first start the plugin discovers the
`ustc-*` providers already declared in the profile and seeds the pool from them. Keys added
before 0.3.0 used `USTC_<LABEL>_API_KEY`; they keep working, and the pool only removes
`USTC_POOL_*` secrets when you delete a key.

## Budget data (optional)

Quota windows come from the `dsh-ustc-quota` plugin's snapshot route. Without it the pool
still balances by concurrency and still honours 429/QUOTA from the gateway, but the 3h/12h/24h
walls and the time-to-wall projection stay unknown — the card and settings show "未知".

## Managed keys

Once you add, remove or toggle a key from the settings page, the plugin writes
`managed: true` next to the key list. That marker matters: an *explicitly emptied* list then
stays empty across restarts instead of re-discovering the profile's providers.

## Colour semantics

The sidebar card shows one chip per key, coloured by **concurrency pressure** (conversations
in flight against that key's cap): grey idle, green below half, amber below full, red at the
cap. Quota pressure is not encoded here — the quota card's progress bars own that.

## Remote access

Plugin routes are only reachable when the request host is loopback. If the app is opened
through a tailnet address or a reverse proxy, add the host there (port optional, the name is
compared without it):

```yaml
- id: ustc-provider-manager
  config:
    trustedHosts: ['192.0.2.10']   # the machine you open the app from
```

Administration from another machine also needs a token, because a `Host` header proves
nothing:

```yaml
- id: ustc-provider-manager
  config:
    adminToken: '<at least 16 characters>'
```

The page sends `x-dsh-pool-token` from `window.__DSH_POOL_TOKEN__` when it is set; without the
token a remote caller is refused with `untrusted-peer` and the settings section says so.

Writes from a browser page additionally require the `x-dsh-pool-write: 1` header, which a
cross-origin page cannot send without a CORS preflight this plugin never grants. Local
scripts (no `Origin`) only need JSON.

## Debug routes

`/selftest`, `/budget`, `/cool`, `/trip`, `/reset`, `/tooltest`, `/longtest`, `/rawtest`,
`/aborttest`, `/diag`, `/hold` and `/poll` exist for acceptance tests and are **disabled
unless the plugin config sets `debug: true`**. Leave it off in production: those routes can
burn quota, rest keys or pause the budget poller.

## Upgrading

A local tarball upgrade must refresh `node_modules`, not just the manifest:

```
dsh plugin --profile desktop remove dsh-ustc-provider-manager
dsh plugin --profile desktop add <path-to>/dsh-ustc-provider-manager-<version>.tgz
```

Re-running `add` over an already-installed `file:` package updates
`package.json`/`package-lock` but can leave the old files in `node_modules`; removing first
avoids that. After installing, confirm the settings section shows the new version.

## Rollback

```
cd <plugin-dir>   # the installed package, e.g. $DSH_HOME/profiles/desktop/node_modules/dsh-ustc-provider-manager
powershell -File scripts/rollback-default-model.ps1 -Provider ustc-<key> [-DryRun] [-Profile desktop]
```

DSH composes patches last-wins, so the script edits the **highest-precedence** occurrence:
the home layer (`$DSH_HOME/cordis.patch.yml`) when it defines the entry, otherwise the last
`agent-default-model` block in the profile. It keeps your existing model unless you pass
`-Model`, verifies by re-reading the block that actually applies, and exits non-zero when a
target is missing, the provider is not declared (`-Force` overrides), or verification fails
(backup restored). Profile patches apply on the next reconcile; restart only if the host says
it is required.

## License

MIT
