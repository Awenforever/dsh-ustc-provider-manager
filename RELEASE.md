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
