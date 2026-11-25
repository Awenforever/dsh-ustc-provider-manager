# Release checklist

## 自动门（先跑这个）

```
node scripts/preflight-release.mjs
```

它会检查：三处版本号一致、README 不 pin 旧版本、包里含必需文件、包里不含测试。任一不满足即 exit 1。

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

## 安装路径验证（2026-11-25 实测）

**干净 profile：已验证可用。** 两个 tarball 用宿主接口安装，版本精确匹配：

```
dsh plugin --profile <p> add pool-0.4.90.tgz    → dsh-ustc-provider-manager 0.4.90
dsh plugin --profile <p> add quota-1.3.19.tgz   → dsh-ustc-quota 1.3.19
```

**覆盖式升级：必须先移除再安装。** 若目标目录已存在（尤其是手工拷贝或 junction 部署留下的），
`dsh plugin add` 会回 `Already up to date` 而不重建目录，导致 `package.json` 与实际代码版本不一致。
正确做法：先 `dsh plugin --profile <p> remove <name>`，再 `add <tgz>`。

**不要用「覆盖 node_modules 里的文件」方式升级。** 那样会留下运行代码与包元数据版本不一致的混合状态。
