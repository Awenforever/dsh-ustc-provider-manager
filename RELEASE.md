# Release checklist

Every line must be re-verified, not assumed.

## 0. The gate (run first)

```
node scripts/preflight-release.mjs
```

It checks: the version agrees in `package.json` / `version.js` / `client.js`; the README pins no
other release and its "archive contains" sentence matches the real package; every runtime module
(derived from the import graph) ships; no tests or dev-only files ship. Any failure exits 1.
The quota plugin runs the same gate before publishing (see its `publish.yml`).

## 1. Tests and artifact

1. `node --test --test-force-exit test/*.test.js` — 0 fail.
2. `npm pack` — the file count printed by the gate; no `test/`, no `*.tgz`.
3. Clean tree: `git status --porcelain` empty.

## 2. Tag, release, document

4. `git tag v<version>`, push the tag, create the GitHub release with user-facing notes
   (changes, compatibility, what the user must do) — no machine names, no test-profile details.
5. Confirm the published artifact resolves: the tarball URL and the tag both exist. The README
   install examples must point at something that actually resolves; npm is stale (1.1.59), so the
   GitHub tag is the primary instruction for the quota plugin.

## 3. Verify on a throwaway profile

6. Install the packaged tarball into a profile created with `--from-default-profile web`; start it;
   confirm the settings page reports the new version and `/selftest` passes.
7. Uninstall and confirm the README's uninstall order works (rollback the default model first).

## 4. Pilot (only after the audit gate)

8. Install on the pilot machine with the default model unchanged; drive it by hand; run the fuse
   and rollback drills; switch the default only after the operator approves.

## Notes

- The repository is public: no secrets, machine names or test-profile details.
- `STATUS.md` and `poolcheck.mjs` are local scratch and gitignored.

## Released artifacts

Built from the tagged commits on 2026-11-27. Local tags only: the pool repository has no
git remote, so no tag was pushed and no GitHub release was created for it.

| Artifact | Bytes | SHA-256 | Tag |
|---|---|---|---|
| `dsh-ustc-provider-manager-0.4.124.tgz` | 80017 | `E7F10E682C2B6A9E689DEE2EE161DDA844FA4F2801141DFED3AAB0C72FF95610` | `v0.4.124` |
| `dsh-ustc-quota-1.3.35.tgz` | 53733 | `E9024CC7C7A7F51B233EDE45517AE2EE51BF0368522A12E883BF3B15F6EAB323` | `v1.3.35` |

Copies live in `.scratch/release-final/`. Verify with `Get-FileHash -Algorithm SHA256` before installing.
## Pilot status (invictus, isolated profile `pilot`)

Verified on 2026-11-27 with the packaged artifacts:

- both plugins installed through `dsh plugin --profile pilot add <tgz>`; versions report 0.4.124 / 1.3.35;
- `/state` and `/snapshot` answer; a real model request succeeds (`selftest n=2` → 2/2, dispatched to the pool key);
- fuse drill: 5 trips → blocked; the next request is refused in 250 ms with 0 upstream calls; `/reset` restores pass and requests succeed again.

Rollback drill: done. `-Provider pilot-direct` switched the default and kept the model line, a `.bak-rollback-*`
backup was written, the instance stayed healthy (`selftest 1/1`), and `-Provider ustc-lb -Force` switched it back
(`selftest 2/2`). Still open: the desktop-window visual check, and switching the *desktop* default model (needs
operator approval).

## 0.6.x release candidate

The product shape changed in this line: the pool is now **one normal provider** (`ustc-lb`) that
appears in Settings - Models like any other, with its keys managed on a separate
Settings - USTC 号池 page. pi-ai owns the route and speaks OpenAI to an endpoint inside the
plugin, which picks the key.

What a user does: install, open Settings - Models, pick `ustc-lb`, add keys on the pool page
(or press 从 provider 导入 to adopt keys the profile already declares). No manual token setup:
the endpoint token mints itself and is stored in the credential store.

Migration: per-key provider rows (`ustc-<id>`) written by 0.4.x/0.5.x are withdrawn on first
boot of this line, so Settings - Models shows exactly one pool provider.

Known limits: the endpoint token lives in the shared credential file (plaintext, like every
other credential DSH stores). `edgeMode: false` keeps the old adapter path for one release.

## 0.6.19 artifacts (built 2026-11-28)

| Artifact | Bytes | SHA-256 | Tag |
|---|---|---|---|
| `dsh-ustc-provider-manager-0.6.19.tgz` | 87774 | `3579B4808859338C96273F4FF00F5A1E4EEFD33C063B25E3F3329913D2825C78` | `v0.6.19` |

Published: `https://github.com/Awenforever/dsh-ustc-provider-manager/releases/tag/v0.6.19`

Verify with `Get-FileHash -Algorithm SHA256` before installing. The package is 14 files /
297928 bytes unpacked; `node scripts/preflight-release.mjs` exits 0 on the tagged commit.

## 0.6.20 artifacts (built 2026-11-28) — final state of this line

| Artifact | Bytes | SHA-256 | Tag |
|---|---|---|---|
| `dsh-ustc-provider-manager-0.6.20.tgz` | 88045 | `8165032BB4BA4DD9AFAB1665F25B91516A3429687879A5686C58050E2F82156A` | `v0.6.20` |

This is the last build of the audit effort. The audit stop condition (three consecutive
rounds with no high-severity finding) was **not reached**; see the final section of AUDIT.md
for the per-round verdicts and the open list. Ship only with that known.

## 0.6.27 artifacts (built 2026-11-28) — audit stop condition reached

| Artifact | Bytes | SHA-256 | Tag |
|---|---|---|---|
| `dsh-ustc-provider-manager-0.6.27.tgz` | 88680 | `CD7C16AE4D58CB0B64BB245A83C862766D3DB102B6A7D51DD47E8727E3005630` | `v0.6.27` |

Audit stop condition (three consecutive rounds with no high-severity finding) was reached at
rounds 56, 57 and 58. The three rounds used independent methods: configuration lifecycle,
panel rendering, and randomised invariants over the admission algorithm.

Published: `https://github.com/Awenforever/dsh-ustc-provider-manager/releases/tag/v0.6.27`
release. Verify with `Get-FileHash -Algorithm SHA256` before installing.
