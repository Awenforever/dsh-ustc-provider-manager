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

## Before you start: the network must reach the USTC gateway

Every key in the pool talks to `api.llm.ustc.edu.cn`. That host is only reachable
from inside the campus network or through the school VPN (iWAN). **If the tunnel is
down, every key fails the same way and the pool looks broken**: each attempt ends as
`TRANSPORT` after the connect timeout, five of those trip the fuse, and the quota card
reports a timeout of its own.

So before blaming the pool, check that `https://api.llm.ustc.edu.cn` answers from this
machine. A quick test that does not need a key: open that URL in a browser, or run
`curl -s -o NUL -w "%{http_code}" https://api.llm.ustc.edu.cn/v1/models` — `401` means
the route is fine and the pool can work.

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
`cordis.patch.yml`, `package.json`, `README.md`, `LICENSE`, `docs-*.md`, `scripts/rollback-default-model.ps1`
and `scripts/cleanup-uninstall.ps1` — no tests.
After installing, open **Settings → USTC 号池**: the header shows the running version, which
must match the tarball you installed.

Restart the app once after installing a host plugin. Then pick `USTC 号池` as the
provider for the model you want, or keep your existing provider as the default and
select the pool per conversation.

## Manage keys

Settings → **USTC 号池** lists every key with its enabled state, concurrency, credential ref and the three window ratios (3h/12h/24h). Add a key by name + secret; the secret is written to the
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

Plugin routes are only reachable from the local machine: the request Host must be one of this machine's own addresses (loopback, LAN or tailnet) AND the socket peer must be local too. If the app is opened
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
powershell -File scripts/rollback-default-model.ps1 -Profile desktop -Provider <你的直连 provider> [-DryRun]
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

## 卸载与回滚顺序（重要）

**卸载插件前必须先回滚默认模型**，否则新会话会以 `NO_ADAPTER: no adapter registered for provider "ustc-lb"` 失败——默认模型仍指向号池，而号池已经不在。

```
# 1) 先把默认模型恢复成直连 provider（脚本在安装目录内，卸载后就没有了）
powershell -ExecutionPolicy Bypass -File scripts/rollback-default-model.ps1 -Profile desktop -Provider <你的直连 provider>

# 2) 再卸载
dsh plugin --profile desktop remove dsh-ustc-provider-manager
```

`-Profile` 现在是**必填**的。省略它不会「自动猜一个」，而是直接拒绝运行（exit 2）：早先的版本会改写所有声明了 `agent-default-model` 的 profile，在有多套 profile 的机器上会波及无关配置。确实要全部处理时显式传 `-AllProfiles`。

### 卸载后仍会保留的东西

`dsh plugin remove` 会卸载代码、注销 adapter，但**不会**删除：

- `.credentials.yaml` 里由本插件创建的 `USTC_POOL_<SLUG>_API_KEY` 凭据（明文文件）；
- profile `cordis.patch.yml` 里本插件写的 provider 行与 Key 列表（含停用状态）。

插件**不会**在卸载时删除 provider 行或凭据（卸载期间宿主拒绝配置写入，实测即使 30 秒后仍被拒）。插件在下次启动时会清掉「不在当前 key 列表里」的残留行；凭据与 key 列表必须显式清理：

```
# 1) 卸载前先把脚本复制出来（它随包安装，remove 后会一并消失）
copy node_modules\dsh-ustc-provider-manager\scripts\cleanup-uninstall.ps1 %TEMP%

# 2) 卸载、回滚默认模型之后，再运行它
powershell -ExecutionPolicy Bypass -File %TEMP%\cleanup-uninstall.ps1 -Profile desktop -DryRun
powershell -ExecutionPolicy Bypass -File %TEMP%\cleanup-uninstall.ps1 -Profile desktop
```

该脚本默认只删除两样东西：`apiKeyEnv: USTC_POOL_*` 的 provider 行，以及插件自己持久化的 key 列表。
**凭据默认不动**——凭据库由同一 `DSH_HOME` 下所有 profile 与 home 层共享，误删会让别的 profile 全线失败。
脚本会列出「已无任何引用」的 `USTC_POOL_*` 凭据；确认后再加 `-DeleteUnusedCredentials` 删除它们。
写入前一律生成 `.bak-cleanup-<时间戳>` 备份。
重装插件时，残留的 Key 列表会被继承（包括停用状态），这也是要清理的原因。

## 已知限制

- **手工改 `.credentials.yaml` 后需要重启实例**：凭据库在启动时读入并缓存，直接编辑文件不会被运行中的实例看到。
  （在设置页添加/删除 Key 走的是插件自身接口，立即生效，不需要重启。）
- **一把 Key 报 `MISSING_CREDENTIAL` 会被冷却 60 秒**：这期间该 Key 不参与调度；补齐凭据并重启后立即恢复。
- **单把 Key 时熔断仍会触发，只是更慢**：唯一的 Key 连续失败后会被 strike 冷却 60 秒，冷却内的请求在准入处直接返回「冷却中」而不计入熔断；但每次真正发到上游的尝试都会计数，累计到阈值（默认 5 次）仍会熔断 60 秒。
- **无 webServer 的环境（headless CLI）不会激活**：插件声明依赖 `webServer`，该服务不存在时会一直等待，进程挂起。桌面版不受影响。
- 设置页表格里，空闲的 Key 使用主题次要色，不是固定的灰色。

这些是**已知且接受**的边界，不是待修的 bug。超出它们的问题不在本插件的支持范围内：

- 只支持 DSH 桌面版 0.2.x / Windows x64 / `desktop` profile 的形态；其它 DSH 大版本或纯 Web、CLI 形态未验证。
- 额度数据依赖 `dsh-ustc-quota` 插件。没装或版本过旧时，号池只做并发与 RPM 限制，撞墙防护不可用（界面会写明）。
- 凭据库按 `$DSH_HOME` 共享：同一台机器上多个 profile 共用一份凭据。跨 profile 同时改动同一凭据是尽力而为，不是事务。
- 号池缓存按 baseURL 区分，一个进程内只支持一个 profile 的号池配置。
- 手写 provider 行并复用号池的 `USTC_POOL_*` 凭据名，属于未声明的用法；号池可能不再管理该行。
- 第三方反向代理改写响应（压缩、剥离 SSE 帧、注入 HTML 错误页）未适配。
- 平台侧配额策略与封禁规则变化不在控制范围内；插件按快照与 429 反馈自适应。
- 能读写 `$DSH_HOME` 的本机用户本就等价于管理员，本插件不做进程内隔离。
