# Contributing to crossfilter3

Pull requests and bug reports are welcome on the [smartdataHQ/crossfilter](https://github.com/smartdataHQ/crossfilter) repository.

## Development setup

```bash
npm install
npm run build   # Rollup -> crossfilter.js, crossfilter.cjs, crossfilter.min.js
npm test        # Vitest suite + ESLint on src/
```

## Guidelines

- **ES5 syntax in `src/`:** Source files use ES module `import`/`export`, but stick to ES5 inside modules (`var`, `function`, no `let`/`const`, no arrow functions, no classes, no BigInt literals) — enforced by `eslint src/`.
- **Minimal runtime dependencies:** Keep external runtime dependencies limited to `@ranfdev/deepobj`. Do not add build-time or external `.wasm` fetch requirements.
- **JS/WASM parity:** Any change affecting filtering, reductions, brushing, streaming appends, or removals must maintain exact parity between pure JS (`wasm: false`) and the WASM-SIMD engine (`wasm: 'auto'` / `wasm: true`). Add or update tests in `test/` (including differential tests where appropriate).
- **TypeScript & docs:** Update [index.d.ts](index.d.ts) and [README.md](README.md) whenever public options, return shapes, or runtime behavior change.
- **PRs:** Include tests for new behavior or bug fixes; regenerate built bundles (`npm run build`) when releasing.

## Issues & documentation

- API reference and usage guides live in [README.md](README.md) and [index.d.ts](index.d.ts).
- File bug reports and feature requests on the [GitHub issue tracker](https://github.com/smartdataHQ/crossfilter/issues).

## License

`crossfilter3` is available under the [Apache-2.0 License](LICENSE). Based on [square/crossfilter](https://github.com/square/crossfilter) and [crossfilter2](https://github.com/crossfilter/crossfilter).


