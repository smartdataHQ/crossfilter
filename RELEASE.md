# Release checklist

1. Update public API docs ([README.md](README.md), [index.d.ts](index.d.ts), and [CLAUDE.md](CLAUDE.md) if architecture changed).
2. Bump the version in all three places:
   - `package.json` (`"version"`)
   - `src/version.js` (`export const version = "..."`)
   - `test/package-entry.test.js` (ESM & CJS version assertions)
3. Rebuild all bundles:
   ```bash
   npm run clean && npm run build
   ```
4. Verify tests, linter, and package contents:
   ```bash
   npm test
   npm pack --dry-run
   ```
   *(Run `npm run build` before `npm test` so `test/package-entry.test.js` verifies the newly built `crossfilter.cjs`.)*
5. Commit and push to `origin/master`:
   ```bash
   git commit -am "vX.Y.Z: <summary>"
   git push origin master
   ```
6. Publish to npm (authenticate via `npm login` if your session has expired):
   ```bash
   npm publish
   ```
7. Optionally tag the release and create GitHub release notes:
   ```bash
   git tag -am "vX.Y.Z" vX.Y.Z && git push origin vX.Y.Z
   ```
