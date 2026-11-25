# Release checklist

Run in this order; every line must be re-verified, not assumed.

1. `node --test --test-force-exit test/*.test.js` — expect 83 pass, 0 fail.
2. `npm pack` — expect 12 files, no `test/`, no `*.tgz`, no scratch files.
3. Confirm the version agrees in `package.json`, `version.js` and `client.js` (a unit test asserts this).
4. `git tag v<version>` on a clean tree; confirm `git status --porcelain` is empty.
5. Push the tag and create the GitHub release with the user-facing notes (changes, compatibility, required actions).
6. Install the tarball into the test profile and confirm the settings page reports the new version.
7. Only after the audit gate passes: install on the pilot machine with the default model unchanged.

Notes

- The repository is public; never commit secrets, machine names, or test-profile details.
- `STATUS.md` and `poolcheck.mjs` are local scratch and are gitignored.

## 打包已验证（0.4.75）

`npm pack --dry-run` 输出：12 个文件 / 67.5 kB（解包 226.2 kB），包含 `index.js`、`pool.js`、`upstream.js`、`client.js`、`version.js`、`cordis.patch.yml`、`scripts/rollback-default-model.ps1`、`README.md`、`LICENSE`、`docs-policy.md`、`docs-matrix.md`。

发布前仍受审计门约束：**连续三轮无「边界内高危」**（见 `AUDIT.md` 的「验收边界」）。
当前计数以 `AUDIT.md` 末尾为准，不以本文件为准。

## 发布步骤（门后执行）

1. `npm pack`，记录 tgz 名与 sha256。
2. `git tag v<version>` 并推送。
3. GitHub release，正文只写：变更、兼容性、用户需要做的动作；不写机器名、profile、部署路径。
4. 用 tgz 在测试 profile 安装，核对 `client.js` 的 `VERSION` 与 `/state.version`。
5. 在 VM 上跑 `selftest` 与一次真实工具调用。
