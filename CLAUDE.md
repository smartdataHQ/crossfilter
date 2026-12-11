# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Crossfilter3 is a streaming-first, columnar analytics and cross-filtering engine for browsers and Node.js, built on crossfilter2 with an automatic zero-copy WebAssembly 128-bit SIMD engine (`wasm: 'auto'`), declarative dashboard runtimes, and streaming Apache Arrow Web Worker support. Published as `crossfilter3` on npm.

## Commands

- **Test:** `npm test` (runs Vitest then `eslint src/`)
- **Build:** `npm run build` (rollup → `crossfilter.js`, `crossfilter.cjs`, `crossfilter.min.js`)
- **Benchmark:** `npm run benchmark` or `npm run benchmark:arrow`
- **Single test file:** `npx vitest run test/crossfilter.test.js`
- **Lint only:** `npx eslint src/`

## Architecture

**Entry points:**
- `index.js` — UMD / CJS build entry (attaches `version` from `src/version.js`)
- `main.js` — ESM entry (re-exports `src/index.js`)

**Core (`src/index.js`):** Contains the `crossfilter()` factory and the `dimension()` / `group()` / `groupAll()` inner functions. All filtering state (1-bit filter bitset store, lazy/raw columnar dimension state, CoW unfiltered metric caches, Falcon brush controller, sorted indexes, data/columnar batches) is closure-scoped inside the factory. Includes:
- **Lazy filter-only dimensions**: string-accessor dimensions on columnar datasets defer encoding (`deferredInit`) until first filter/group/bounds/sort/JS-add use.
- **Lazy encoded & raw numeric fast paths**: avoids JS-object materialization for simple property accessors (both string paths and extracted `d => d.field` / `function(d) { return d.field }` forms), with a step-aligned dense LUT + IEEE-754 bit-hashed float dictionary encoder (`tryEncodeNumericTypedArrayFast`), cached unfiltered `bounds()`, incremental ascending-order checks (`sortedLength`) for raw numeric pages, and zero-copy `Float64Array` sharing on single-batch numeric columns.
- **Copy-on-Write unfiltered cache, incremental streaming & complement subtraction**: restores unfiltered totals in `O(slots)` on clear, extends unfiltered group/KPI buffers incrementally over `[oldN..newN)` on streaming appends, and subtracts excluded rows when `> 50%` active (guarded by `hasExtreme` for `|v| > 1e12` and exact empty-slot zeroing).
- **Multi-group co-scan & Falcon brush coordination** — Each dirty dimension slot retains its own deferred predicate when the shared cache is invalidated. `_flushGroups(groups, kpiGroup)` routes brushing frames (both flat and dense `splitField` groups) through `src/falcon-brush.js` and batches remaining dirty groups by metric plan through `src/columnar-reduce.js`.
- **WASM-SIMD lifecycle**: `getActiveWasmEngine()` delegates to `runtimeController.getSimdEngine(n)`; free/cleanup paths (`_disposeWasm()`, `dispose()`, `removeData()`) use `getExistingWasmEngine()` so disposal never triggers lazy WASM initialization.

**Key internal modules:**
- `src/wasm-simd.js` — Inline zero-copy WASM-resident 128-bit SIMD engine (80 exported kernels: `packExactU32`/`packBitmask128U32` via `i8x16.swizzle`/`packMarkedU32`/`packExactF64`/`packRangeF64`, `countPop1/2/3/N` via `i8x16.popcnt`, `extractActive/Excl1/2/3/N` via `v128.any_true` + `i64.ctz`, `coRange/IdxAdd/Sub0..6` & `sdRange/IdxAdd/Sub0..6` via `f64x2`, and end-to-end Falcon kernels `falconBinDiscreteU32`/`falconBinArithF64`/`falconCsrScatter`/`falconFilterBinF64`/`falconPrefixSumF64`/`falconSliceSubF64`/`falconCube0..6`/`falconSd0..6`; linear-memory arena allocator with `reserve()` + automatic `memory.grow()` live view refresh; runtime SIMD probe + scalar fallback).
- `src/wasm.js` — Runtime policy controller (`createWasmRuntimeController`, `DEFAULT_WASM_THRESHOLD = 16384`): defaults to `wasm: 'auto'` (pure JS below 16,384 rows, latched WASM-SIMD at `>= 16,384` rows when 128-bit SIMD is supported, seamless mid-session JS → WASM promotion on streaming growth, with `wasm: true`/`false` and `wasmThreshold` overrides) plus legacy `findEncodedMatches`.
- `src/filter-bitsets.js` — Columnar 1-bit per-dimension `Uint32Array` bitset store (`createFilterBitsetStore`): unlimited dimensions (no 32-dim cap), `O(1)` deactivate, WASM-SIMD + 32-unrolled JS word packing, word-level XOR delta extraction with bailout, `v128`/`Math.clz32` sparse active/excluded row extraction, SIMD/SWAR popcount, direct forward and reverse page reads (`activePage`), and deferred bitset materialization hooks for Falcon brushing.
- `src/columnar-reduce.js` — Interleaved cache-line AoS `Float64Array` metric buffers (JS or WASM-arena backed with `prefetchPlanColumns` + `liveU32` `memory.grow()` safety), compiled metric plans, fused single-group (`ao1..ao6`, `sd1..sd6`, `*Range`) and multi-group co-scan leaf kernels (`coAll0..6`, `coRange0..6`, `coIdx0..6Add/Sub`, up to 5 groups + KPI in one pass), `canPlanUseComplement` (`|v| <= 1e12`), and exact empty-slot cleanup.
- `src/falcon-brush.js` — `createFalconBrushCache` builds prefix sums for KPI-only, flat and dense split reads. Discrete bins support up to 2,048 values. Continuous numeric bins use at most 256 bins with exact boundary scans. Large requested charts can trade bin resolution for coverage within `MAX_CUBE_DOUBLES` (524,288 doubles per chart).
- `src/dashboard.js` — Declarative `createDashboardRuntime()` (KPIs, groups, time buckets, dense/sparse split fields, `query()`, `snapshot()`, `groups()`, `rows()`, `bounds()`, `isolatedFilters`, `appendColumns()`, `removeFiltered()`, `wasm` / `wasmThreshold` forwarding, and `_disposeWasm()` cleanup).
- `src/dashboard-stream-worker.js`, `src/dashboard-worker.js` — Web Worker Arrow IPC runtimes (`createStreamingDashboardWorker()`, `createDashboardWorker()`) with batch coalescing, zero-copy Arrow Dictionary merging (`tryMergeArrowDictionaryColumn`), lookup joins, progressive snapshots, `wasm`/`wasmThreshold` pass-through, and Transferable zero-copy typed arrays.
- `src/columnar.js` — Columnar/Arrow ingest path: `rowsFromColumns()` and `rowsFromArrowTable()` create Proxy-backed lazy row arrays with a hidden `COLUMNAR_BATCH_KEY` symbol for deferred materialization.
- `src/array.js` — Typed array helpers (`array8`, `array16`, `array32`, `arrayLengthen`, `arrayWiden`).
- `src/bisect.js`, `src/heap.js`, `src/heapselect.js` — Sorted index operations and top-K selection.

**Static helpers exposed on `crossfilter`:** `crossfilter.heap`, `crossfilter.bisect`, `crossfilter.permute`, `crossfilter.fromColumns()`, `crossfilter.fromArrowTable()`, `crossfilter.rowsFromColumns()`, `crossfilter.rowsFromArrowTable()`, `crossfilter.createDashboardRuntime()`, `crossfilter.createDashboardWorker()`, `crossfilter.createStreamingDashboardWorker()`, `crossfilter.configureRuntime()`, `crossfilter.runtimeInfo()`.

**Build:** Rollup bundles `index.js` into UMD (`crossfilter.js`), CommonJS (`crossfilter.cjs`), and minified UMD (`crossfilter.min.js`). The project is `"type": "module"` in `package.json`.

**Tests:** Vitest (`test/*.test.js`, including exhaustive optimization & randomized differential fuzz suites in `test/optimizations.test.js` and `test/wasm-simd-and-phase1.test.js`). ESLint config is inline in `package.json` (`eslint:recommended`).

## Conventions

- ES module syntax (`import`/`export`) in source, but `var` declarations and ES5-style code throughout `src/` (no classes, no arrow functions, no `let`/`const`, no BigInt literals — enforced by `eslint src/`).
- No external runtime dependencies other than `@ranfdev/deepobj`.
- Active filter masks are stored as columnar 1-bit `Uint32Array` bitsets per active dimension in `src/filter-bitsets.js` — there is no 32-dimension limit.
