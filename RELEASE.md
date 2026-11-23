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
