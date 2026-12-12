import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import * as Arrow from "apache-arrow";
import crossfilter from "../main.js";
import { createWasmSimdEngine, isWasmSimdSupported } from "../src/wasm-simd.js";
import { describe, expect, it } from "vitest";

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function assertSnapshotsEqual(jsSnap, wasmSnap, label) {
  expect(wasmSnap.kpis.count, `${label} kpi.count`).toBe(jsSnap.kpis.count);
  for (const metricId of Object.keys(jsSnap.kpis)) {
    const a = jsSnap.kpis[metricId];
    const b = wasmSnap.kpis[metricId];
    if (Number.isNaN(a)) {
      expect(Number.isNaN(b), `${label} kpi.${metricId} NaN`).toBe(true);
    } else if (typeof a === "number") {
      const tol = Math.max(1e-7, Math.abs(a) * 1e-9);
      expect(Math.abs(a - b), `${label} kpi.${metricId}: ${a} vs ${b}`).toBeLessThanOrEqual(tol);
    } else {
      expect(b, `${label} kpi.${metricId}`).toEqual(a);
    }
  }

  const groupIds = Object.keys(jsSnap.groups).sort();
  expect(Object.keys(wasmSnap.groups).sort(), `${label} group keys`).toEqual(groupIds);
  for (const gId of groupIds) {
    const jsRows = jsSnap.groups[gId];
    const wasmRows = wasmSnap.groups[gId];
    expect(wasmRows.length, `${label} ${gId}.length`).toBe(jsRows.length);
    for (let i = 0; i < jsRows.length; ++i) {
      expect(wasmRows[i].key, `${label} ${gId}[${i}].key`).toEqual(jsRows[i].key);
      const jv = jsRows[i].value;
      const wv = wasmRows[i].value;
      if (jv && typeof jv === "object" && !Array.isArray(jv)) {
        const subKeys = Object.keys(jv).sort();
        expect(Object.keys(wv).sort(), `${label} ${gId}[${i}] keys`).toEqual(subKeys);
        for (const sk of subKeys) {
          const ja = jv[sk];
          const wb = wv[sk];
          if (ja && typeof ja === "object") {
            const mKeys = Object.keys(ja).sort();
            expect(Object.keys(wb).sort(), `${label} ${gId}[${i}].${sk}`).toEqual(mKeys);
            for (const mk of mKeys) {
              const x = ja[mk];
              const y = wb[mk];
              if (typeof x === "number") {
                const tol = Math.max(1e-7, Math.abs(x) * 1e-9);
                expect(Math.abs(x - y), `${label} ${gId}[${i}].${sk}.${mk}`).toBeLessThanOrEqual(tol);
              } else {
                expect(y).toEqual(x);
              }
            }
          } else if (typeof ja === "number") {
            const tol = Math.max(1e-7, Math.abs(ja) * 1e-9);
            expect(Math.abs(ja - wb), `${label} ${gId}[${i}].${sk}`).toBeLessThanOrEqual(tol);
          } else {
            expect(wb).toEqual(ja);
          }
        }
      } else if (typeof jv === "number") {
        const tol = Math.max(1e-7, Math.abs(jv) * 1e-9);
        expect(Math.abs(jv - wv), `${label} ${gId}[${i}].value`).toBeLessThanOrEqual(tol);
      } else {
        expect(wv).toEqual(jv);
      }
    }
  }
}

describe("Phase 1 pure-JS optimizations", () => {
  it("encodes numeric TypedArrays accurately across LUT steps, float hash table, -0/+0, huge spans, NaN, and >32K unique fallback", () => {
    // 1. Dense LUT with negative ints + non-UTC timezone daily timestamps (min % 86400000 !== 0)
    const n = 2000;
    const tzOffset = 5 * 3600000; // UTC+5 offset
    const dayBase = Date.UTC(2024, 0, 1) + tzOffset;
    const tzDay = new Float64Array(n);
    const negInt = new Int32Array(n);
    const arbFloat = new Float64Array(n);
    const extremeFloat = new Float64Array(n);
    const withNaN = new Float64Array(n);
    const rev = new Float64Array(n);

    for (let i = 0; i < n; ++i) {
      tzDay[i] = dayBase + (i % 30) * 86400000;
      negInt[i] = -50 + (i % 101);
      // Include -0 and +0 (must collapse to single 0 bucket like JS Map)
      arbFloat[i] = i % 17 === 0 ? -0 : i % 17 === 1 ? 0 : Math.round(((i % 50) * 1.37 - 12.5) * 100) / 100;
      // Extreme span where max - min === Infinity (exercises bit-hashed float table!)
      extremeFloat[i] = i % 3 === 0 ? -1e308 : i % 3 === 1 ? 1e308 : 42.5;
      withNaN[i] = i % 50 === 0 ? NaN : (i % 10) * 1.5;
      rev[i] = (i % 25) + 1;
    }

    const cf = crossfilter.fromColumns({ tzDay, negInt, arbFloat, extremeFloat, withNaN, rev });

    const gTz = cf.dimension("tzDay").group().all();
    expect(gTz.length).toBe(30);
    expect(gTz[0].key).toBe(dayBase);
    expect(gTz[29].key).toBe(dayBase + 29 * 86400000);
    expect(gTz.reduce((s, d) => s + d.value, 0)).toBe(n);

    const gNeg = cf.dimension("negInt").group().all();
    expect(gNeg.length).toBe(101);
    expect(gNeg[0].key).toBe(-50);
    expect(gNeg[100].key).toBe(50);

    const gFloat = cf.dimension("arbFloat").group().all();
    const zeroEntries = gFloat.filter((d) => d.key === 0);
    expect(zeroEntries.length).toBe(1);
    expect(gFloat.reduce((s, d) => s + d.value, 0)).toBe(n);

    const gExt = cf.dimension("extremeFloat").group().all();
    expect(gExt.map((d) => d.key)).toEqual([-1e308, 42.5, 1e308]);
    expect(gExt.reduce((s, d) => s + d.value, 0)).toBe(n);

    const gNaN = cf.dimension("withNaN").group().all();
    expect(gNaN.reduce((s, d) => s + d.value, 0)).toBe(n);

    // 2. High-cardinality > 32,768 unique floats falls back cleanly to Map
    const bigN = 35000;
    const uniqueFloats = new Float64Array(bigN);
    for (let i = 0; i < bigN; ++i) uniqueFloats[i] = i * 0.125 + 0.003;
    const cfBig = crossfilter.fromColumns({ u: uniqueFloats });
    const gBig = cfBig.dimension("u").group().all();
    expect(gBig.length).toBe(bigN);
    expect(gBig[0].key).toBeCloseTo(0.003, 10);
    expect(gBig[bigN - 1].key).toBeCloseTo((bigN - 1) * 0.125 + 0.003, 10);
  });

  it("groups second-aligned timestamps and handles misaligned values and hash collisions", () => {
    const base = Date.UTC(2025, 0, 1) + 123;
    for (const step of [1000, 250]) {
      const ts = Float64Array.from({ length: 8192 }, (_, i) => base + (i % 4096) * step);
      ts[4101] += 1;
      const cf = crossfilter.fromColumns({ ts, seconds: Float64Array.from(ts, t => t - (t - base) % 1000) });
      const seconds = cf.dimension("seconds").group().all();
      expect(seconds.length).toBe(4096 * step / 1000);
      expect(seconds.every(d => d.value === 2000 / step)).toBe(true);
      const dim = cf.dimension("ts");
      expect(dim.group().all().length).toBe(4097);
      dim.filterExact(ts[4101]);
      expect(cf.allFilteredIndexes()).toEqual([4101]);
    }
    // These doubles have the same XOR of their two 32-bit words.
    const colliding = Float64Array.from({ length: 256 }, (_, i) => 1 + (i % 64) * (2 ** -20 + 2 ** -52));
    const grouped = crossfilter.fromColumns({ colliding }).dimension("colliding").group().all();
    expect(grouped.length).toBe(64);
    expect(grouped.every((d, i) => d.key === colliding[i] && d.value === 4)).toBe(true);
  });

  it("pages ordered numeric columns across ties, filter words, appends and removals", () => {
    for (const wasm of [false, true]) {
      const n = 8195;
      const id = Uint32Array.from({ length: n }, (_, i) => i);
      const ts = Float64Array.from(id, i => Math.floor(i / 4));
      const rt = crossfilter.createDashboardRuntime({
        columns: { id, ts, a: id.map(i => i % 3), b: id.map(i => i % 5) },
        dimensions: ["ts", "a", "b"], wasm
      });
      const page = (direction, offset, sortBy = "ts") => Array.from(rt.rows({
        sortBy, direction, offset, fields: ["id"], limit: 37, columnar: true
      }).columns.id);
      expect(page("top", 4999)).toEqual(Array.from(id.slice().reverse().slice(4999, 5036)));
      rt.updateFilters({ a: { type: "range", range: [1, 3] }, b: { type: "exact", value: 2 } });
      const matches = Array.from(id).filter(i => i % 3 && i % 5 === 2);
      expect(rt.bounds({ fields: ["ts"] }).ts).toEqual({ min: ts[matches[0]], max: ts[matches[matches.length - 1]] });
      for (const offset of [0, 31, matches.length - 3, matches.length]) {
        expect(page("bottom", offset)).toEqual(matches.slice(offset, offset + 37));
        expect(page("top", offset)).toEqual(matches.slice().reverse().slice(offset, offset + 37));
        expect(page("bottom", offset, null)).toEqual(matches.slice(offset, offset + 37));
      }
      rt.reset();
      rt.appendColumns({ id: Uint32Array.of(n), ts: Float64Array.of(ts[n - 1]) });
      expect(page("top", 0)[0]).toBe(n);
      rt.appendColumns({ id: Uint32Array.of(n + 1), ts: Float64Array.of(-1) });
      expect(page("bottom", 0)[0]).toBe(n + 1);
      rt.updateFilters({ ts: { type: "exact", value: -1 } });
      rt.removeFiltered();
      rt.reset();
      expect(page("top", 1)[0]).toBe(n - 1);
      rt.dispose();
    }
  });

  it("reads live numeric and dictionary bounds when allocating filtered rows grows WASM memory", () => {
    const x = Uint32Array.from({ length: 19000 }, (_, i) => i);
    for (const target of [x, Array.from(x, i => i % 2 ? "B" : "A")]) {
      const columns = { x, a: x, b: x, c: x, d: x, e: x, f: x, target };
      const fields = Object.keys(columns);
      const rt = crossfilter.createDashboardRuntime({ columns, dimensions: fields, wasm: true });
      rt.bounds({ fields });
      rt.updateFilters({ x: { type: "range", range: [2, 1337] } });
      expect(rt.bounds({ fields: ["target"] }).target).toEqual(
        target === x ? { min: 2, max: 1336 } : { min: "A", max: "B" }
      );
      rt.dispose();
    }
  });

  it("tracks dictVersion across streaming chunks, remove()-to-zero, and reappearing keys", () => {
    const cf = crossfilter.fromColumns({
      cat: ["A", "B", "C", "A", "B"],
      val: new Float64Array([10, 20, 30, 40, 50]),
    });
    const dCat = cf.dimension("cat");
    const gCat = dCat.group().reduceSum((d) => d.val);

    expect(gCat.all()).toEqual([
      { key: "A", value: 50 },
      { key: "B", value: 70 },
      { key: "C", value: 30 },
    ]);

    // Append with no new keys (dictVersion unchanged)
    cf.add(crossfilter.rowsFromColumns({ cat: ["A", "B"], val: new Float64Array([5, 15]) }));
    expect(gCat.all()).toEqual([
      { key: "A", value: 55 },
      { key: "B", value: 85 },
      { key: "C", value: 30 },
    ]);

    // Remove all "C" rows so code count hits 0
    dCat.filterExact("C");
    cf.remove();
    dCat.filterAll();
    expect(gCat.all()).toEqual([
      { key: "A", value: 55 },
      { key: "B", value: 85 },
    ]);

    // Re-introduce "C" via streaming append -> dictVersion must bump and restore "C"
    cf.add(crossfilter.rowsFromColumns({ cat: ["C", "D"], val: new Float64Array([100, 200]) }));
    expect(gCat.all()).toEqual([
      { key: "A", value: 55 },
      { key: "B", value: 85 },
      { key: "C", value: 100 },
      { key: "D", value: 200 },
    ]);
  });

  it("preserves multi-chunk Arrow Dictionary columns zero-copy across batches with nulls and grouping", () => {
    const t1 = Arrow.tableFromArrays({
      country: Arrow.vectorFromArray(["US", "DE", "US", null, "JP"], new Arrow.Dictionary(new Arrow.Utf8(), new Arrow.Int32())),
      revenue: new Float64Array([10, 20, 30, 40, 50]),
    });
    const t2 = Arrow.tableFromArrays({
      country: Arrow.vectorFromArray(["FR", "US", "DE", "BR"], new Arrow.Dictionary(new Arrow.Utf8(), new Arrow.Int32())),
      revenue: new Float64Array([60, 70, 80, 90]),
    });
    const combined = Arrow.tableFromIPC(Arrow.tableToIPC(t1));
    const rt = crossfilter.createDashboardRuntime({
      table: combined,
      dimensions: ["country"],
      kpis: [
        { id: "count", op: "count" },
        { id: "revenue", op: "sum", field: "revenue" },
      ],
      groups: [
        {
          id: "byCountry",
          field: "country",
          metrics: [
            { id: "count", op: "count" },
            { id: "revenue", op: "sum", field: "revenue" },
          ],
        },
      ],
    });
    rt.appendArrowTable(t2);
    const snap = rt.snapshot();
    expect(snap.kpis.count).toBe(9);
    expect(snap.kpis.revenue).toBe(450);
    const map = new Map(snap.groups.byCountry.map((r) => [r.key, r.value]));
    expect(map.get("US")).toEqual({ count: 3, revenue: 110 });
    expect(map.get("DE")).toEqual({ count: 2, revenue: 100 });
    expect(map.get("FR")).toEqual({ count: 1, revenue: 60 });
    expect(map.get("BR")).toEqual({ count: 1, revenue: 90 });
    expect(map.get("JP")).toEqual({ count: 1, revenue: 50 });
    rt.dispose();
  });

  it("incrementally extends unfiltered groups across streaming chunks (flat, dense split + stride growth, rawBucket, KPI, NaN chunk)", () => {
    const dayBase = Date.UTC(2025, 0, 1);
    const metrics = [
      { id: "count", op: "count" },
      { id: "rev", op: "sum", field: "revenue" },
      { id: "avgRev", op: "avg", field: "revenue" },
      { id: "avgDisc", op: "avgNonZero", field: "discount" },
      { id: "margin", op: "ratio", field: "cost", denominator: "revenue" },
    ];
    const groups = [
      { id: "byCountry", field: "country", metrics },
      { id: "byCat", field: "category", metrics },
      { id: "catByChannel", field: "category", splitField: "channel", metrics },
      { id: "byDay", field: "ts", bucket: { type: "timeBucket", granularity: "day" }, metrics },
    ];

    const chunks = [
      {
        country: ["US", "UK", "US", "DE"],
        category: ["Elec", "Home", "Elec", "Home"],
        channel: ["Web", "App", "Web", "App"],
        ts: new Float64Array([dayBase, dayBase + 86400000, dayBase + 3600000, dayBase + 2 * 86400000]),
        revenue: new Float64Array([100, 200, 150, 50]),
        cost: new Float64Array([60, 100, 75, 25]),
        discount: new Float64Array([10, 0, 15, 5]),
      },
      {
        // Introduces new split key "Store" (forces dense splitStride growth!) and new country "FR"
        country: ["FR", "US", "UK", "DE"],
        category: ["Elec", "Toys", "Home", "Elec"],
        channel: ["Store", "Web", "Store", "App"],
        ts: new Float64Array([dayBase + 86400000, dayBase + 3 * 86400000, dayBase, dayBase + 2 * 86400000]),
        revenue: new Float64Array([300, 400, 50, 100]),
        cost: new Float64Array([150, 200, 20, 40]),
        discount: new Float64Array([0, 20, 5, 0]),
      },
      {
        // Introduces NaN in revenue and discount in chunk 3
        country: ["US", "FR"],
        category: ["Elec", "Toys"],
        channel: ["Partner", "Web"],
        ts: new Float64Array([dayBase + 4 * 86400000, dayBase + 86400000]),
        revenue: new Float64Array([NaN, 250]),
        cost: new Float64Array([10, 125]),
        discount: new Float64Array([NaN, 25]),
      },
    ];

    const streamRt = crossfilter.createDashboardRuntime({
      columns: chunks[0],
      dimensions: ["country", "category", "channel", "ts"],
      kpis: metrics,
      groups,
    });
    streamRt.snapshot(); // populate unfiltered buffers for chunk 0

    // Append chunk 1 and snapshot (incremental extension + splitStride growth)
    streamRt.appendColumns(chunks[1]);
    const snap1 = streamRt.snapshot();

    // Interleave filter -> snapshot -> clear -> append chunk 2 -> snapshot
    streamRt.updateFilters({ country: { type: "exact", value: "US" } });
    streamRt.snapshot();
    streamRt.updateFilters({ country: null });
    streamRt.snapshot();
    streamRt.appendColumns(chunks[2]);
    const snap2 = streamRt.snapshot();

    // Compare against fresh one-shot reference builds for chunks 0..1 and chunks 0..2
    function concatCols(list) {
      const total = list.reduce((s, c) => s + c.country.length, 0);
      const out = {
        country: [],
        category: [],
        channel: [],
        ts: new Float64Array(total),
        revenue: new Float64Array(total),
        cost: new Float64Array(total),
        discount: new Float64Array(total),
      };
      let off = 0;
      for (const c of list) {
        for (let i = 0; i < c.country.length; ++i) {
          out.country.push(c.country[i]);
          out.category.push(c.category[i]);
          out.channel.push(c.channel[i]);
        }
        out.ts.set(c.ts, off);
        out.revenue.set(c.revenue, off);
        out.cost.set(c.cost, off);
        out.discount.set(c.discount, off);
        off += c.country.length;
      }
      return out;
    }

    const ref1 = crossfilter.createDashboardRuntime({
      columns: concatCols(chunks.slice(0, 2)),
      dimensions: ["country", "category", "channel", "ts"],
      kpis: metrics,
      groups,
    });
    assertSnapshotsEqual(ref1.snapshot(), snap1, "incremental chunk 0..1");
    ref1.dispose();

    const ref2 = crossfilter.createDashboardRuntime({
      columns: concatCols(chunks),
      dimensions: ["country", "category", "channel", "ts"],
      kpis: metrics,
      groups,
    });
    assertSnapshotsEqual(ref2.snapshot(), snap2, "incremental chunk 0..2 with NaN");
    ref2.dispose();
    streamRt.dispose();
  });

  it("supports Falcon brush on dense splitMetricSpec and continuous O(1) arithmetic + IQR-fallback distributions", () => {
    const N = 4000;
    const rng = makeRng(1234);
    const dayBase = Date.UTC(2024, 0, 1);
    const cats = ["A", "B", "C", "D", "E", "F"];
    const countries = ["US", "UK", "DE", "FR", "JP"];
    const channels = ["Web", "App", "Store"];

    const category = new Array(N);
    const country = new Array(N);
    const channel = new Array(N);
    const day = new Float64Array(N);
    const uniformVal = new Float64Array(N);
    const outlierVal = new Float64Array(N);
    const powerLawVal = new Float64Array(N);
    const constantVal = new Float64Array(N);
    const rev = new Float64Array(N);

    for (let i = 0; i < N; ++i) {
      category[i] = cats[(rng() * cats.length) | 0];
      country[i] = countries[(rng() * countries.length) | 0];
      channel[i] = channels[(rng() * channels.length) | 0];
      day[i] = dayBase + ((rng() * 90) | 0) * 86400000;
      uniformVal[i] = rng() * 1000;
      outlierVal[i] = i < 10 ? 1e7 + i : rng() * 500;
      powerLawVal[i] = i < N * 0.9 ? rng() * 1 : Math.pow(10, 2 + rng() * 5);
      constantVal[i] = 42;
      rev[i] = Math.round((5 + rng() * 200) * 100) / 100;
    }

    const cols = { category, country, channel, day, uniformVal, outlierVal, powerLawVal, constantVal, rev };
    const metrics = [
      { id: "count", op: "count" },
      { id: "revenue", op: "sum", field: "rev" },
      { id: "avgRev", op: "avg", field: "rev" },
    ];
    const groups = [
      { id: "byCat", field: "category", metrics },
      { id: "catByCountry", field: "category", splitField: "country", metrics },
      { id: "dayByChannel", field: "day", splitField: "channel", metrics },
    ];
    const dims = ["category", "country", "channel", "day", "uniformVal", "outlierVal", "powerLawVal", "constantVal"];

    const rt = crossfilter.createDashboardRuntime({ columns: cols, dimensions: dims, kpis: metrics, groups });
    rt.snapshot();

    // Helper to compute exact brute-force KPI + split sums for any row predicate
    function bruteCheck(snap, pred, label) {
      let count = 0;
      let revSum = 0;
      const catCountry = new Map();
      for (let i = 0; i < N; ++i) {
        if (!pred(i)) continue;
        count += 1;
        revSum += rev[i];
        const k = category[i] + "|" + country[i];
        catCountry.set(k, (catCountry.get(k) || 0) + rev[i]);
      }
      expect(snap.kpis.count, `${label} count`).toBe(count);
      expect(Math.abs(snap.kpis.revenue - revSum), `${label} revenue`).toBeLessThan(1e-5);
      for (const row of snap.groups.catByCountry) {
        for (const spKey of Object.keys(row.value)) {
          const expected = catCountry.get(row.key + "|" + spKey) || 0;
          expect(Math.abs(row.value[spKey].revenue - expected), `${label} ${row.key}|${spKey}`).toBeLessThan(1e-5);
        }
      }
    }

    // Prior filter + clear must NOT block Falcon entry on subsequent brush
    rt.updateFilters({ country: { type: "exact", value: "US" } });
    rt.snapshot();
    rt.updateFilters({ country: null });
    rt.snapshot();

    // 1. Discrete brush on `day` across dense split groups
    for (let f = 0; f < 5; ++f) {
      const lo = dayBase + f * 5 * 86400000;
      const hi = lo + 30 * 86400000;
      rt.updateFilters({ day: { type: "range", range: [lo, hi] } });
      bruteCheck(rt.snapshot(), (i) => day[i] >= lo && day[i] < hi, `day brush f=${f}`);
    }
    rt.updateFilters({ day: null });
    rt.snapshot();

    // 2. Continuous uniform, outlier-skewed, heavy power-law, and constant brush sweeps
    const sweeps = [
      ["uniformVal", uniformVal, [[100, 400], [150, 450], [200, 600], [0, 1001]]],
      ["outlierVal", outlierVal, [[50, 250], [100, 400], [0, 1e7 + 5], [1e7, 1e7 + 10]]],
      ["powerLawVal", powerLawVal, [[0.1, 0.8], [0.2, 500], [100, 50000], [0, 0.5]]],
      ["constantVal", constantVal, [[40, 45], [42, 43], [43, 50]]],
    ];
    for (const [field, arr, ranges] of sweeps) {
      for (let r = 0; r < ranges.length; ++r) {
        const [lo, hi] = ranges[r];
        rt.updateFilters({ [field]: { type: "range", range: [lo, hi] } });
        bruteCheck(rt.snapshot(), (i) => arr[i] >= lo && arr[i] < hi, `${field}[${r}]`);
      }
      // Exact query on raw numeric dim after brush
      const targetVal = arr[10];
      rt.updateFilters({ [field]: { type: "exact", value: targetVal } });
      bruteCheck(rt.snapshot(), (i) => arr[i] === targetVal, `${field} exact`);
      rt.updateFilters({ [field]: null });
      rt.snapshot();
    }
    rt.dispose();
  });

  it("caches unfiltered bounds() and invalidates cleanly on append, remove, and active filters", () => {
    const rt = crossfilter.createDashboardRuntime({
      columns: {
        x: new Float64Array([10, 20, 30, 40]),
        cat: ["A", "A", "B", "B"],
      },
      dimensions: ["x", "cat"],
      kpis: [{ id: "count", op: "count" }],
      groups: [{ id: "byCat", field: "cat", metrics: [{ id: "count", op: "count" }] }],
    });

    expect(rt.bounds({ fields: ["x"] }).x).toEqual({ min: 10, max: 40 });
    expect(rt.bounds({ fields: ["x"] }).x).toEqual({ min: 10, max: 40 }); // cached hit

    // Append widens min and max -> cache must invalidate
    rt.appendColumns({ x: new Float64Array([-5, 100]), cat: ["A", "B"] });
    expect(rt.bounds({ fields: ["x"] }).x).toEqual({ min: -5, max: 100 });

    // Active filter computes filtered bounds without corrupting unfiltered cache
    rt.updateFilters({ cat: { type: "exact", value: "A" } });
    expect(rt.bounds({ fields: ["x"] }).x).toEqual({ min: -5, max: 20 });

    // Remove all "A" rows (deletes min -5) -> unfiltered bounds must update to [30, 100]
    rt.removeFiltered();
    rt.updateFilters({ cat: null });
    expect(rt.bounds({ fields: ["x"] }).x).toEqual({ min: 30, max: 100 });
    rt.dispose();
  });
});

describe("Phase 2 zero-copy WASM-SIMD engine (auto default & explicit overrides) vs. pure-JS", () => {
  it("defaults to wasm: 'auto' (JS below 16,384 rows, WASM-SIMD at >= 16,384 rows) with per-instance overrides", () => {
    const globalInfo = crossfilter.runtimeInfo();
    expect(globalInfo.wasmMode).toBe("auto");
    expect(globalInfo.wasmThreshold).toBe(16384);
    expect(globalInfo.wasmEnabled).toBe(true);
    expect(globalInfo.active).toBe("js");

    const cols = {
      cat: ["A", "B", "C", "A", "B"],
      val: new Float64Array([1, 2, 3, 4, 5]),
    };
    const autoSmallRt = crossfilter.createDashboardRuntime({
      columns: cols,
      dimensions: ["cat"],
      kpis: [{ id: "count", op: "count" }, { id: "sum", op: "sum", field: "val" }],
      groups: [{ id: "byCat", field: "cat", metrics: [{ id: "count", op: "count" }, { id: "sum", op: "sum", field: "val" }] }],
    });
    const wasmRt = crossfilter.createDashboardRuntime({
      columns: cols,
      dimensions: ["cat"],
      kpis: [{ id: "count", op: "count" }, { id: "sum", op: "sum", field: "val" }],
      groups: [{ id: "byCat", field: "cat", metrics: [{ id: "count", op: "count" }, { id: "sum", op: "sum", field: "val" }] }],
      wasm: true,
    });
    const jsForcedRt = crossfilter.createDashboardRuntime({
      columns: cols,
      dimensions: ["cat"],
      kpis: [{ id: "count", op: "count" }, { id: "sum", op: "sum", field: "val" }],
      groups: [{ id: "byCat", field: "cat", metrics: [{ id: "count", op: "count" }, { id: "sum", op: "sum", field: "val" }] }],
      wasm: false,
    });

    // Small dataset under 'auto' stays pure JS (no WASM arena overhead)
    expect(autoSmallRt.runtimeInfo().active).toBe("js");
    expect(autoSmallRt.runtimeInfo().wasmMode).toBe("auto");
    expect(autoSmallRt.runtimeInfo().wasmEnabled).toBe(true);

    // Explicit wasm: true forces WASM even for 5 rows
    expect(wasmRt.runtimeInfo().active).toBe("wasm");
    expect(wasmRt.runtimeInfo().wasmMode).toBe("on");
    expect(wasmRt.runtimeInfo().wasmEnabled).toBe(true);
    expect(wasmRt.runtimeInfo().simdSupported).toBe(isWasmSimdSupported());

    // Explicit wasm: false forces pure JS
    expect(jsForcedRt.runtimeInfo().active).toBe("js");
    expect(jsForcedRt.runtimeInfo().wasmMode).toBe("off");
    expect(jsForcedRt.runtimeInfo().wasmEnabled).toBe(false);

    // Isolated per-instance: enabling/disabling wasm did NOT affect siblings or global default
    expect(autoSmallRt.runtimeInfo().active).toBe("js");
    expect(crossfilter.runtimeInfo().wasmMode).toBe("auto");
    expect(crossfilter.runtimeInfo().active).toBe("js");

    assertSnapshotsEqual(autoSmallRt.snapshot(), wasmRt.snapshot(), "auto small vs wasm:true");
    assertSnapshotsEqual(jsForcedRt.snapshot(), wasmRt.snapshot(), "wasm:false vs wasm:true");
    autoSmallRt.dispose();
    wasmRt.dispose();
    jsForcedRt.dispose();
  });

  it("auto-activates WASM-SIMD at >= 16,384 rows, promotes seamlessly on streaming growth, and latches on shrink", () => {
    const rng = makeRng(2026);
    const countries = ["US", "UK", "DE", "FR", "JP", "CA"];
    const channels = ["Web", "App", "Store"];

    function genChunk(count) {
      const country = new Array(count);
      const channel = new Array(count);
      const revenue = new Float64Array(count);
      const cost = new Float64Array(count);
      for (let i = 0; i < count; ++i) {
        country[i] = countries[(rng() * countries.length) | 0];
        channel[i] = channels[(rng() * channels.length) | 0];
        revenue[i] = Math.round((rng() * 500 + 10) * 100) / 100;
        cost[i] = Math.round((revenue[i] * (0.3 + rng() * 0.4)) * 100) / 100;
      }
      return { country, channel, revenue, cost };
    }

    const baseOpts = {
      dimensions: ["country", "channel", "revenue"],
      kpis: [
        { id: "count", op: "count" },
        { id: "rev", op: "sum", field: "revenue" },
        { id: "avgRev", op: "avg", field: "revenue" },
        { id: "margin", op: "ratio", field: "cost", denominator: "revenue" },
      ],
      groups: [
        {
          id: "byCountry",
          field: "country",
          metrics: [
            { id: "count", op: "count" },
            { id: "rev", op: "sum", field: "revenue" },
            { id: "avgCost", op: "avg", field: "cost" },
          ],
        },
        {
          id: "byCountrySplit",
          field: "country",
          splitField: "channel",
          metrics: [
            { id: "count", op: "count" },
            { id: "rev", op: "sum", field: "revenue" },
          ],
        },
      ],
    };

    // 1. Direct load >= 16,384 rows with default wasm: 'auto' activates WASM immediately
    const chunk20k = genChunk(20000);
    const auto20k = crossfilter.createDashboardRuntime({ ...baseOpts, columns: chunk20k });
    const js20k = crossfilter.createDashboardRuntime({ ...baseOpts, columns: chunk20k, wasm: false });
    expect(auto20k.runtimeInfo().wasmMode).toBe("auto");
    expect(auto20k.runtimeInfo().active).toBe(isWasmSimdSupported() ? "wasm" : "js");
    expect(js20k.runtimeInfo().active).toBe("js");

    assertSnapshotsEqual(js20k.snapshot(), auto20k.snapshot(), "auto20k initial");
    assertSnapshotsEqual(
      js20k.snapshot({ country: { type: "in", values: ["US", "DE"] } }),
      auto20k.snapshot({ country: { type: "in", values: ["US", "DE"] } }),
      "auto20k filtered"
    );
    expect(auto20k.rowCount()).toBe(js20k.rowCount());
    auto20k.dispose();
    js20k.dispose();

    // 2. Streaming growth across threshold (5,000 -> 12,000 -> 20,000) with active filters!
    const c1 = genChunk(5000);
    const c2 = genChunk(7000);
    const c3 = genChunk(8000);
    const autoStream = crossfilter.createDashboardRuntime({ ...baseOpts, columns: c1 });
    const jsStream = crossfilter.createDashboardRuntime({ ...baseOpts, columns: c1, wasm: false });

    expect(autoStream.runtimeInfo().active).toBe("js");
    autoStream.updateFilters({ country: { type: "in", values: ["US", "UK"] } });
    jsStream.updateFilters({ country: { type: "in", values: ["US", "UK"] } });
    assertSnapshotsEqual(jsStream.snapshot(), autoStream.snapshot(), "stream 5k filtered");

    autoStream.appendColumns(c2);
    jsStream.appendColumns(c2);
    expect(autoStream.runtimeInfo().active).toBe("js"); // 12,000 < 16,384
    assertSnapshotsEqual(jsStream.snapshot(), autoStream.snapshot(), "stream 12k filtered");

    // Crossing 16,384 promotes existing filter bitsets, codes, numeric cols & metric buffers to WASM!
    autoStream.appendColumns(c3);
    jsStream.appendColumns(c3);
    expect(autoStream.runtimeInfo().active).toBe(isWasmSimdSupported() ? "wasm" : "js");
    assertSnapshotsEqual(jsStream.snapshot(), autoStream.snapshot(), "stream 20k promoted filtered");

    // Continuous brush after promotion exercises WASM Falcon + range filter
    for (let step = 0; step < 5; ++step) {
      const f = { country: { type: "in", values: ["US", "UK"] }, revenue: { type: "range", range: [50 + step * 40, 260 + step * 40] } };
      assertSnapshotsEqual(jsStream.snapshot(f), autoStream.snapshot(f), `stream promoted brush ${step}`);
    }

    // 3. Removing rows below threshold stays latched on WASM (hysteresis prevents thrashing)
    autoStream.updateFilters({ country: { type: "in", values: ["US", "UK", "DE", "FR"] }, revenue: null });
    jsStream.updateFilters({ country: { type: "in", values: ["US", "UK", "DE", "FR"] }, revenue: null });
    autoStream.removeFiltered();
    jsStream.removeFiltered();
    expect(autoStream.size()).toBeLessThan(16384);
    expect(autoStream.size()).toBe(jsStream.size());
    expect(autoStream.runtimeInfo().active).toBe(isWasmSimdSupported() ? "wasm" : "js");
    assertSnapshotsEqual(jsStream.snapshot({ country: null }), autoStream.snapshot({ country: null }), "stream after shrink");

    autoStream.dispose();
    jsStream.dispose();

    // 4. Custom wasmThreshold override
    const c300 = genChunk(300);
    const customRt = crossfilter.createDashboardRuntime({ ...baseOpts, columns: c300, wasmThreshold: 500 });
    expect(customRt.runtimeInfo().wasmThreshold).toBe(500);
    expect(customRt.runtimeInfo().active).toBe("js");
    customRt.appendColumns(c300); // 600 >= 500
    expect(customRt.runtimeInfo().active).toBe(isWasmSimdSupported() ? "wasm" : "js");
    customRt.dispose();
  });

  it("validates all WASM-SIMD arena kernels and memory.grow() live view refresh directly", () => {
    const engine = createWasmSimdEngine();
    expect(engine).not.toBeNull();

    const N = 4099; // non-multiple of 4/16/32 to test scalar tail loops!
    const words = (N + 31) >>> 5;
    const hCodes = engine.allocU32(N);
    const hVals = engine.allocF64(N);
    const hMarks = engine.allocU32(32);
    const hOut1 = engine.allocU32(words);
    const hOut2 = engine.allocU32(words);
    const hOut3 = engine.allocU32(words);
    const hOut4 = engine.allocU32(words);
    const hIdx = engine.allocU32(N);

    for (let i = 0; i < N; ++i) {
      hCodes.view[i] = i % 17;
      hVals.view[i] = i % 97 === 0 ? NaN : (i % 200) * 0.5 - 25;
    }
    hMarks.view.fill(0);
    hMarks.view[2] = 7;
    hMarks.view[5] = 7;
    hMarks.view[11] = 7;

    // 1. Pack exact u32
    engine.packExactU32(hCodes.ptr, hOut1.ptr, N, 3);
    const cExactU32 = engine.countPop1(hOut1.ptr, words);
    let expExactU32 = 0;
    for (let i = 0; i < N; ++i) if (hCodes.view[i] === 3) expExactU32++;
    expect(cExactU32).toBe(expExactU32);

    // 2. Pack marked u32
    engine.packMarkedU32(hCodes.ptr, hMarks.ptr, 7, hOut2.ptr, N);
    const cMarked = engine.countPop1(hOut2.ptr, words);
    let expMarked = 0;
    for (let i = 0; i < N; ++i) {
      const c = hCodes.view[i];
      if (c === 2 || c === 5 || c === 11) expMarked++;
    }
    expect(cMarked).toBe(expMarked);

    // 3. Pack range f64 (must reject NaN)
    const cRangeF64 = engine.packRangeF64(hVals.ptr, hOut3.ptr, N, -5.0, 20.0);
    let expRange = 0;
    for (let i = 0; i < N; ++i) {
      const v = hVals.view[i];
      if (v >= -5.0 && v < 20.0) expRange++;
    }
    expect(cRangeF64).toBe(expRange);

    // 4. Pack exact f64
    const cExactF64 = engine.packExactF64(hVals.ptr, hOut4.ptr, N, 0.0);
    let expExactF64 = 0;
    for (let i = 0; i < N; ++i) if (hVals.view[i] === 0.0) expExactF64++;
    expect(cExactF64).toBe(expExactF64);

    // 5. countPop & extractActive & extractExcl for 1, 2, 3, 4 bitsets
    const tailBits = N & 31;
    const tailMask = tailBits === 0 ? 0xffffffff : ((1 << tailBits) - 1);
    expect(engine.countPop1(hOut1.ptr, words)).toBe(engine.extractActive1(hOut1.ptr, words, hIdx.ptr));
    expect(engine.extractExcl1(hOut1.ptr, words, tailMask, hIdx.ptr)).toBe(N - cExactU32);

    const cnt2 = engine.countPop2(hOut2.ptr, hOut3.ptr, words);
    expect(engine.extractActive2(hOut2.ptr, hOut3.ptr, words, hIdx.ptr)).toBe(cnt2);
    expect(engine.extractExcl2(hOut2.ptr, hOut3.ptr, words, tailMask, hIdx.ptr)).toBe(N - cnt2);

    const cnt3 = engine.countPop3(hOut1.ptr, hOut3.ptr, hOut4.ptr, words);
    expect(engine.extractActive3(hOut1.ptr, hOut3.ptr, hOut4.ptr, words, hIdx.ptr)).toBe(cnt3);
    expect(engine.extractExcl3(hOut1.ptr, hOut3.ptr, hOut4.ptr, words, tailMask, hIdx.ptr)).toBe(N - cnt3);

    const ptrs4 = [hOut1.ptr, hOut2.ptr, hOut3.ptr, hOut4.ptr];
    const cnt4 = engine.countPopN(ptrs4, 4, words);
    expect(engine.extractActiveN(ptrs4, 4, words, hIdx.ptr)).toBe(cnt4);
    expect(engine.extractExclN(ptrs4, 4, words, tailMask, hIdx.ptr)).toBe(N - cnt4);

    // 6. Force WebAssembly.Memory.grow() via large allocation and verify earlier handles auto-refresh!
    let refreshedCount = 0;
    const hTrack = engine.allocF64(16, () => { refreshedCount += 1; });
    hTrack.view[0] = 987.654;
    const initialBytes = engine.memory.buffer.byteLength;
    const hBig = engine.allocF64(300000); // > 2.4 MB forces memory.grow() from 1 MB initial
    expect(engine.memory.buffer.byteLength).toBeGreaterThan(initialBytes);
    expect(refreshedCount).toBeGreaterThanOrEqual(1);
    expect(hTrack.view[0]).toBe(987.654); // refreshed view still intact
    expect(hCodes.view[100]).toBe(100 % 17);

    // 7. scalarSumF64 SIMD
    hBig.view.fill(1.5, 0, 10003);
    expect(engine.scalarSumF64(hBig.ptr, 0, 10003)).toBeCloseTo(15004.5, 6);

    engine.freeHandle(hBig);
    engine.freeHandle(hTrack);
    engine.freeHandle(hCodes);
    engine.freeHandle(hVals);
    engine.freeHandle(hMarks);
    engine.freeHandle(hOut1);
    engine.freeHandle(hOut2);
    engine.freeHandle(hOut3);
    engine.freeHandle(hOut4);
    engine.freeHandle(hIdx);
  });

  it("validates WASM-SIMD v2 kernels (packBitmask128U32, f64x2 coScan/sdScan 0..6x1..5, and Falcon WASM kernels)", () => {
    const engine = createWasmSimdEngine();
    expect(engine).not.toBeNull();

    const N = 4099;
    const words = (N + 31) >>> 5;
    const hCodes = engine.allocU32(N);
    const hBits = engine.allocU32(words);
    const hIdx = engine.allocU32(N);
    for (let i = 0; i < N; ++i) hCodes.view[i] = i % 128;

    // 1. packBitmask128U32 (SIMD i8x16.swizzle)
    const marks = new Uint32Array(128);
    const wanted = new Set([0, 1, 7, 8, 31, 32, 63, 64, 95, 126, 127]);
    for (const c of wanted) marks[c] = 9;
    engine.packBitmask128U32(hCodes.ptr, marks, 9, hBits.ptr, N);
    const cnt128 = engine.extractActive1(hBits.ptr, words, hIdx.ptr);
    let exp128 = 0;
    for (let i = 0; i < N; ++i) if (wanted.has(hCodes.view[i])) exp128++;
    expect(cnt128).toBe(exp128);

    // 2. Contiguous f64x2 SIMD coScan (fLen=0..6, groupCount=1..5) + non-contiguous dynamic fallback
    const hCols = Array.from({ length: 6 }, () => engine.allocF64(N));
    for (let f = 0; f < 6; ++f) {
      for (let i = 0; i < N; ++i) hCols[f].view[i] = (i % 40) * 0.5 + f + 1;
    }
    const hSlots = Array.from({ length: 5 }, (_, g) => {
      const h = engine.allocU32(N);
      for (let i = 0; i < N; ++i) h.view[i] = i % (4 + g * 2);
      return h;
    });
    for (let fLen = 0; fLen <= 6; ++fLen) {
      const stride = fLen + 1;
      const offs = Array.from({ length: fLen }, (_, k) => k + 1);
      for (let gc = 1; gc <= 5; ++gc) {
        const hDsts = Array.from({ length: gc }, (_, g) => engine.allocF64((4 + g * 2) * stride));
        const hKpi = engine.allocF64(stride);
        engine.coScanRange(hDsts.map((h) => h.ptr), hSlots.slice(0, gc).map((h) => h.ptr), gc, hKpi.ptr, stride, 0, offs, hCols.slice(0, fLen).map((h) => h.ptr), fLen, 0, N);
        expect(hKpi.view[0]).toBe(N);
        engine.coScanIdx(hDsts.map((h) => h.ptr), hSlots.slice(0, gc).map((h) => h.ptr), gc, hKpi.ptr, stride, 0, offs, hCols.slice(0, fLen).map((h) => h.ptr), fLen, hIdx.ptr, cnt128, false);
        expect(hKpi.view[0]).toBe(N - cnt128);
        engine.coScanIdx(hDsts.map((h) => h.ptr), hSlots.slice(0, gc).map((h) => h.ptr), gc, hKpi.ptr, stride, 0, offs, hCols.slice(0, fLen).map((h) => h.ptr), fLen, hIdx.ptr, cnt128, true);
        expect(hKpi.view[0]).toBe(N);
        for (const h of hDsts) engine.freeHandle(h);
        engine.freeHandle(hKpi);
      }
    }

    // 3. Non-contiguous dynamic coScan (cOff = -1, no count)
    const hDynDst = engine.allocF64(4 * 2);
    const hDynKpi = engine.allocF64(2);
    engine.coScanRange([hDynDst.ptr], [hSlots[0].ptr], 1, hDynKpi.ptr, 2, -1, [0, 1], [hCols[0].ptr, hCols[1].ptr], 2, 0, N);
    let expSum0 = 0;
    for (let i = 0; i < N; ++i) expSum0 += hCols[0].view[i];
    expect(hDynKpi.view[0]).toBeCloseTo(expSum0, 4);
    engine.freeHandle(hDynDst);
    engine.freeHandle(hDynKpi);

    // 4. Falcon WASM-SIMD kernels: binArith, csrScatter, filterBin, buildCubes, buildSplitCube, prefixSum, sliceSub
    const B = 16;
    const hRowBins = engine.allocU16(N);
    const hBinCounts = engine.allocU32(B);
    const hBinMin = engine.allocF64(B);
    const hBinMax = engine.allocF64(B);
    hBinMin.view.fill(Infinity);
    hBinMax.view.fill(-Infinity);
    engine.falconBinArithF64(hCols[0].ptr, 0, N, 1.0, 21.0, (B - 2) / 20.0, B - 2, hRowBins.ptr, hBinCounts.ptr, hBinMin.ptr, hBinMax.ptr);
    let bSum = 0;
    for (let b = 0; b < B; ++b) bSum += hBinCounts.view[b];
    expect(bSum).toBe(N);

    const hWritePos = engine.allocU32(B);
    const hBinRows = engine.allocU32(N);
    let acc = 0;
    for (let b = 0; b < B; ++b) { hWritePos.view[b] = acc; acc += hBinCounts.view[b]; }
    engine.falconCsrScatter(hRowBins.ptr, 0, N, hWritePos.ptr, hBinRows.ptr);

    const hFltOut = engine.allocU32(N);
    const fCnt = engine.falconFilterBinF64(hCols[0].ptr, hBinRows.ptr, 0, N, 5.0, 12.0, hFltOut.ptr);
    let expFlt = 0;
    for (let i = 0; i < N; ++i) if (hCols[0].view[i] >= 5.0 && hCols[0].view[i] < 12.0) expFlt++;
    expect(fCnt).toBe(expFlt);

    const stride = 4;
    const hCubes = [engine.allocF64((B + 1) * 4 * stride), engine.allocF64((B + 1) * 6 * stride)];
    const hKpiCube = engine.allocF64((B + 1) * stride);
    engine.falconBuildCubes(
      [hCubes[0].ptr, hCubes[1].ptr], [hSlots[0].ptr, hSlots[1].ptr], [4 * stride * 8, 6 * stride * 8],
      2, hKpiCube.ptr, stride, 0, [1, 2, 3], [hCols[0].ptr, hCols[1].ptr, hCols[2].ptr], 3, hRowBins.ptr, 0, N
    );
    engine.falconPrefixSumF64(hKpiCube.ptr, B, stride);
    expect(hKpiCube.view[B * stride]).toBe(N);
    const hSub = engine.allocF64(stride);
    engine.falconSliceSubF64(hKpiCube.ptr, 0, B * stride * 8, hSub.ptr, stride);
    expect(hSub.view[0]).toBe(N);
    expect(hSub.view[1]).toBeCloseTo(expSum0, 4);

    // Dense split Falcon cube build
    const hSdCube = engine.allocF64((B + 1) * 4 * 6 * stride);
    engine.falconBuildSplitCube(hSdCube.ptr, hSlots[0].ptr, hSlots[1].ptr, 6, 4 * 6 * stride * 8, stride, 0, [1, 2, 3], [hCols[0].ptr, hCols[1].ptr, hCols[2].ptr], 3, hRowBins.ptr, 0, N);
    engine.falconPrefixSumF64(hSdCube.ptr, B, 4 * 6 * stride);
    let sdTotalCnt = 0;
    for (let s = 0; s < 24; ++s) sdTotalCnt += hSdCube.view[(B * 24 + s) * stride];
    expect(sdTotalCnt).toBe(N);

    for (const h of [hCodes, hBits, hIdx, ...hCols, ...hSlots, hRowBins, hBinCounts, hBinMin, hBinMax, hWritePos, hBinRows, hFltOut, ...hCubes, hKpiCube, hSub, hSdCube]) {
      engine.freeHandle(h);
    }
  });

  it("achieves exact JS vs. WASM-SIMD parity across multi-dim filters, splits, singleton groups, complement, NaN, Falcon, streaming, and remove()", () => {
    const N = 6000;
    const rng = makeRng(2026);
    const countries = ["US", "UK", "DE", "FR", "JP", "CA"];
    const categories = ["Elec", "Home", "Cloth", "Sport", "Books"];
    const regions = ["NA", "EU", "APAC", "LATAM"];
    const channels = ["Web", "App", "Store"];
    const dayBase = Date.UTC(2025, 0, 1);

    function makeChunk(len) {
      const country = new Array(len);
      const category = new Array(len);
      const region = new Array(len);
      const channel = new Array(len);
      const singleton = new Array(len);
      const day = new Float64Array(len);
      const revenue = new Float64Array(len);
      const cost = new Float64Array(len);
      const qty = new Float64Array(len);
      const discount = new Float64Array(len);
      for (let i = 0; i < len; ++i) {
        country[i] = countries[(rng() * countries.length) | 0];
        category[i] = categories[(rng() * categories.length) | 0];
        region[i] = regions[(rng() * regions.length) | 0];
        channel[i] = channels[(rng() * channels.length) | 0];
        singleton[i] = "ONLY";
        day[i] = dayBase + ((rng() * 60) | 0) * 86400000;
        const rev = i % 113 === 0 ? NaN : Math.round((10 + rng() * 990) * 100) / 100;
        revenue[i] = rev;
        cost[i] = Number.isNaN(rev) ? 0 : Math.round(rev * 0.55 * 100) / 100;
        qty[i] = 1 + ((rng() * 8) | 0);
        discount[i] = i % 4 === 0 ? 0 : Math.round(rng() * 20 * 100) / 100;
      }
      return { country, category, region, channel, singleton, day, revenue, cost, qty, discount };
    }

    const chunk0 = makeChunk(N);
    const chunk1 = makeChunk(4000);
    const metrics = [
      { id: "count", op: "count" },
      { id: "revenue", op: "sum", field: "revenue" },
      { id: "cost", op: "sum", field: "cost" },
      { id: "qty", op: "sum", field: "qty" },
      { id: "avgDisc", op: "avgNonZero", field: "discount" },
      { id: "margin", op: "ratio", field: "cost", denominator: "revenue" },
    ];
    const groups = [
      { id: "byCountry", field: "country", metrics },
      { id: "byCategory", field: "category", metrics },
      { id: "byRegion", field: "region", metrics },
      { id: "byChannel", field: "channel", metrics },
      { id: "bySingleton", field: "singleton", metrics },
      { id: "singletonSplit", field: "singleton", splitField: "channel", metrics },
      { id: "catByCountry", field: "category", splitField: "country", metrics },
      { id: "byWeek", field: "day", bucket: { type: "timeBucket", granularity: "week" }, metrics },
    ];
    const dims = ["country", "category", "region", "channel", "singleton", "day", "revenue"];

    const jsRt = crossfilter.createDashboardRuntime({ columns: chunk0, dimensions: dims, kpis: metrics, groups, wasm: false });
    const wasmRt = crossfilter.createDashboardRuntime({ columns: chunk0, dimensions: dims, kpis: metrics, groups, wasm: true });

    assertSnapshotsEqual(jsRt.snapshot(), wasmRt.snapshot(), "initial unfiltered");

    const filterSequence = [
      { country: { type: "exact", value: "US" } },
      { country: { type: "in", values: ["US", "UK", "DE", "FR"] } }, // >50% complement subtraction
      { country: { type: "in", values: ["US", "UK"] }, region: { type: "exact", value: "EU" } }, // 2 dims
      { country: { type: "in", values: ["US", "UK"] }, region: { type: "exact", value: "EU" }, channel: { type: "exact", value: "Web" } }, // 3 dims
      {
        country: { type: "in", values: ["US", "UK"] },
        region: { type: "exact", value: "EU" },
        channel: { type: "exact", value: "Web" },
        day: { type: "range", range: [dayBase + 5 * 86400000, dayBase + 40 * 86400000] },
      }, // 4 dims (countPopN / extractActiveN / extractExclN)
      { country: { type: "exact", value: "NON_EXISTENT" } }, // 0 active rows
      {}, // clear all
      { revenue: { type: "range", range: [100, 500] } }, // continuous f0
      { revenue: { type: "range", range: [150, 550] } }, // continuous f1 -> Falcon
      { revenue: { type: "range", range: [200, 600] } }, // continuous f2 -> Falcon warm
      { day: { type: "range", range: [dayBase + 2 * 86400000, dayBase + 25 * 86400000] } }, // switch to discrete brush
      { day: { type: "range", range: [dayBase + 4 * 86400000, dayBase + 27 * 86400000] } },
      {},
    ];

    for (let s = 0; s < filterSequence.length; ++s) {
      jsRt.updateFilters(filterSequence[s]);
      wasmRt.updateFilters(filterSequence[s]);
      assertSnapshotsEqual(jsRt.snapshot(), wasmRt.snapshot(), `step ${s}`);
      expect(wasmRt.rowCount(), `step ${s} rowCount`).toBe(jsRt.rowCount());
      expect(wasmRt.bounds({ fields: ["day", "revenue", "country"] })).toEqual(jsRt.bounds({ fields: ["day", "revenue", "country"] }));
    }

    // Streaming append chunk1 (triggers WASM arena growth) + re-filter + remove()
    jsRt.appendColumns(chunk1);
    wasmRt.appendColumns(chunk1);
    assertSnapshotsEqual(jsRt.snapshot(), wasmRt.snapshot(), "after streaming append");

    jsRt.updateFilters({ country: { type: "exact", value: "JP" }, category: { type: "exact", value: "Books" } });
    wasmRt.updateFilters({ country: { type: "exact", value: "JP" }, category: { type: "exact", value: "Books" } });
    assertSnapshotsEqual(jsRt.snapshot(), wasmRt.snapshot(), "before remove");

    jsRt.removeFiltered();
    wasmRt.removeFiltered();
    jsRt.updateFilters({});
    wasmRt.updateFilters({});
    assertSnapshotsEqual(jsRt.snapshot(), wasmRt.snapshot(), "after remove");

    const jsRows = jsRt.rows({ columnar: true, fields: ["country", "revenue"], sortBy: "revenue", direction: "top", limit: 25 });
    const wasmRows = wasmRt.rows({ columnar: true, fields: ["country", "revenue"], sortBy: "revenue", direction: "top", limit: 25 });
    expect(wasmRows.length).toBe(jsRows.length);
    expect(Array.from(wasmRows.columns.revenue)).toEqual(Array.from(jsRows.columns.revenue));

    jsRt.dispose();
    wasmRt.dispose();
  });

  it("handles mid-session configureRuntime({ wasm: true/false }) toggling safely", () => {
    const N = 1500;
    const cat = new Array(N);
    const rev = new Float64Array(N);
    for (let i = 0; i < N; ++i) {
      cat[i] = ["A", "B", "C", "D"][i % 4];
      rev[i] = (i % 50) + 1;
    }

    const cf = crossfilter.fromColumns({ cat, rev });
    const dCat = cf.dimension("cat");
    const dRev = cf.dimension("rev");
    const gCat = dCat.group().reduceSum((d) => d.rev);
    const refCf = crossfilter.fromColumns({ cat, rev });
    const rCat = refCf.dimension("cat");
    const rRev = refCf.dimension("rev");
    const rgCat = rCat.group().reduceSum((d) => d.rev);

    expect(cf.runtimeInfo().active).toBe("js");

    // Toggle JS -> WASM mid-session
    cf.configureRuntime({ wasm: true });
    expect(cf.runtimeInfo().active).toBe("wasm");
    dRev.filterRange([10, 35]);
    rRev.filterRange([10, 35]);
    expect(gCat.all()).toEqual(rgCat.all());

    // Toggle WASM -> JS mid-session
    cf.configureRuntime({ wasm: false });
    expect(cf.runtimeInfo().active).toBe("js");
    dCat.filterExact("B");
    rCat.filterExact("B");
    expect(gCat.all()).toEqual(rgCat.all());
    expect(cf.allFiltered().length).toBe(refCf.allFiltered().length);

    // Toggle back JS -> WASM and append
    cf.configureRuntime({ wasm: true });
    expect(cf.runtimeInfo().active).toBe("wasm");
    cf.add(crossfilter.rowsFromColumns({ cat: ["A", "B", "E"], rev: new Float64Array([15, 25, 30]) }));
    refCf.add(crossfilter.rowsFromColumns({ cat: ["A", "B", "E"], rev: new Float64Array([15, 25, 30]) }));
    dCat.filterAll();
    rCat.filterAll();
    expect(gCat.all()).toEqual(rgCat.all());
  });

  it("passes a 200-step randomized differential fuzz test (JS vs. WASM-SIMD) with appends, memory.grow(), remove(), splits, and Falcon brushes", () => {
    const rng = makeRng(9001);
    const countries = ["US", "UK", "DE", "FR", "JP", "CA", "AU", "BR"];
    const categories = ["Elec", "Home", "Cloth", "Sport", "Books", "Toys"];
    const channels = ["Web", "App", "Store", "Partner"];
    const dayBase = Date.UTC(2024, 0, 1);

    function genRows(count) {
      const country = new Array(count);
      const category = new Array(count);
      const channel = new Array(count);
      const day = new Float64Array(count);
      const revenue = new Float64Array(count);
      const cost = new Float64Array(count);
      const qty = new Float64Array(count);
      for (let i = 0; i < count; ++i) {
        country[i] = countries[(rng() * countries.length) | 0];
        category[i] = categories[(rng() * categories.length) | 0];
        channel[i] = channels[(rng() * channels.length) | 0];
        day[i] = dayBase + ((rng() * 45) | 0) * 86400000;
        const r = Math.round((1 + rng() * 500) * 100) / 100;
        revenue[i] = r;
        cost[i] = Math.round(r * (0.3 + rng() * 0.5) * 100) / 100;
        qty[i] = 1 + ((rng() * 5) | 0);
      }
      return { country, category, channel, day, revenue, cost, qty };
    }

    const metrics = [
      { id: "count", op: "count" },
      { id: "revenue", op: "sum", field: "revenue" },
      { id: "cost", op: "sum", field: "cost" },
      { id: "qty", op: "sum", field: "qty" },
      { id: "avgRev", op: "avg", field: "revenue" },
      { id: "margin", op: "ratio", field: "cost", denominator: "revenue" },
    ];
    const groups = [
      { id: "byCountry", field: "country", metrics },
      { id: "byCategory", field: "category", metrics },
      { id: "byChannel", field: "channel", metrics },
      { id: "catByChannel", field: "category", splitField: "channel", metrics },
      { id: "byDay", field: "day", metrics },
    ];
    const dims = ["country", "category", "channel", "day", "revenue"];

    const init = genRows(2500);
    const jsRt = crossfilter.createDashboardRuntime({ columns: init, dimensions: dims, kpis: metrics, groups, wasm: false });
    const wasmRt = crossfilter.createDashboardRuntime({ columns: init, dimensions: dims, kpis: metrics, groups, wasm: true });

    let activeFilters = {};

    for (let step = 0; step < 200; ++step) {
      const roll = rng();

      if (roll < 0.06 && jsRt.size() < 45000) {
        // Streaming append (grows WASM memory several times over 200 steps!)
        const chunk = genRows(1500 + ((rng() * 2500) | 0));
        jsRt.appendColumns(chunk);
        wasmRt.appendColumns(chunk);
      } else if (roll < 0.10 && jsRt.size() > 1500 && jsRt.rowCount() > 0 && jsRt.rowCount() < jsRt.size() * 0.3) {
        // Remove currently filtered subset
        jsRt.removeFiltered();
        wasmRt.removeFiltered();
        activeFilters = {};
        jsRt.updateFilters(activeFilters);
        wasmRt.updateFilters(activeFilters);
      } else if (roll < 0.35) {
        // Continuous revenue brush step
        const lo = Math.round(rng() * 350);
        const hi = lo + 50 + Math.round(rng() * 150);
        activeFilters = { ...activeFilters, revenue: { type: "range", range: [lo, hi] } };
        jsRt.updateFilters(activeFilters);
        wasmRt.updateFilters(activeFilters);
      } else if (roll < 0.55) {
        // Discrete day range brush step
        const dLo = (rng() * 30) | 0;
        const dHi = dLo + 5 + ((rng() * 15) | 0);
        activeFilters = { ...activeFilters, day: { type: "range", range: [dayBase + dLo * 86400000, dayBase + dHi * 86400000] } };
        jsRt.updateFilters(activeFilters);
        wasmRt.updateFilters(activeFilters);
      } else if (roll < 0.72) {
        // Categorical exact or multi-select `in`
        const dimName = rng() < 0.4 ? "country" : rng() < 0.7 ? "category" : "channel";
        const pool = dimName === "country" ? countries : dimName === "category" ? categories : channels;
        if (rng() < 0.5) {
          activeFilters = { ...activeFilters, [dimName]: { type: "exact", value: pool[(rng() * pool.length) | 0] } };
        } else {
          const k = 1 + ((rng() * Math.min(4, pool.length)) | 0);
          const vals = [];
          for (let j = 0; j < k; ++j) vals.push(pool[(rng() * pool.length) | 0]);
          activeFilters = { ...activeFilters, [dimName]: { type: "in", values: vals } };
        }
        jsRt.updateFilters(activeFilters);
        wasmRt.updateFilters(activeFilters);
      } else if (roll < 0.88) {
        // Clear one random filter
        const keys = Object.keys(activeFilters);
        if (keys.length) {
          const drop = keys[(rng() * keys.length) | 0];
          const next = { ...activeFilters };
          delete next[drop];
          activeFilters = next;
          jsRt.updateFilters(activeFilters);
          wasmRt.updateFilters(activeFilters);
        }
      } else {
        // Clear all filters
        activeFilters = {};
        jsRt.updateFilters(activeFilters);
        wasmRt.updateFilters(activeFilters);
      }

      const jsSnap = jsRt.snapshot();
      const wasmSnap = wasmRt.snapshot();
      assertSnapshotsEqual(jsSnap, wasmSnap, `fuzz step ${step}`);
      expect(wasmRt.rowCount(), `fuzz step ${step} rowCount`).toBe(jsRt.rowCount());
      if (step % 25 === 0) {
        expect(wasmRt.bounds({ fields: ["day", "revenue"] })).toEqual(jsRt.bounds({ fields: ["day", "revenue"] }));
      }
    }

    jsRt.dispose();
    wasmRt.dispose();
  });

  it("propagates wasm: 'auto' and wasmThreshold cleanly through the streaming dashboard worker", async () => {
    const src = readFileSync(new URL("../src/dashboard-stream-worker.js", import.meta.url), "utf8");
    const factory = src.slice(src.indexOf("function createWorkerSource("), src.indexOf("export function createStreamingDashboardWorker("));
    const workerSource = runInNewContext(factory + '; createWorkerSource("crossfilter", "arrow");');

    async function runWorker(rows, extraPayload) {
      const cat = new Array(rows);
      const val = new Float64Array(rows);
      for (let i = 0; i < rows; ++i) {
        cat[i] = i % 3 === 0 ? "A" : i % 3 === 1 ? "B" : "C";
        val[i] = i + 1;
      }
      const bytes = Arrow.tableToIPC(Arrow.tableFromArrays({ cat, val }), "stream");
      let finish;
      const terminal = new Promise((resolve) => { finish = resolve; });
      const self = {
        Arrow,
        crossfilter,
        postMessage(message) {
          if (message.eventType === "ready" || message.eventType === "error") finish(message);
        },
      };
      runInNewContext(workerSource, { self, importScripts() {}, fetch() {}, AbortController, setTimeout, clearTimeout });
      await self.onmessage({
        data: {
          id: 1,
          type: "initStreaming",
          payload: {
            arrowBuffer: bytes,
            dimensions: ["cat"],
            groups: [{ id: "byCat", field: "cat", metrics: [{ id: "sum", op: "sum", field: "val" }] }],
            kpis: [{ id: "count", op: "count" }],
            wasm: "auto",
            ...extraPayload,
          },
        },
      });
      return terminal;
    }

    const smallRes = await runWorker(50, {});
    expect(smallRes.eventType).toBe("ready");
    expect(smallRes.payload.runtime.wasmMode).toBe("auto");
    expect(smallRes.payload.runtime.active).toBe("js");

    const customRes = await runWorker(600, { wasmThreshold: 500 });
    expect(customRes.eventType).toBe("ready");
    expect(customRes.payload.runtime.wasmMode).toBe("auto");
    expect(customRes.payload.runtime.wasmThreshold).toBe(500);
    expect(customRes.payload.runtime.active).toBe(isWasmSimdSupported() ? "wasm" : "js");

    const forcedOffRes = await runWorker(600, { wasm: false, wasmThreshold: 500 });
    expect(forcedOffRes.eventType).toBe("ready");
    expect(forcedOffRes.payload.runtime.wasmMode).toBe("off");
    expect(forcedOffRes.payload.runtime.active).toBe("js");
  });

  it("matches JS exactly on 64-bit epoch-ms timestamps sharing high 32-bit IEEE-754 words (f64x2 SIMD opcodes)", () => {
    // Regression test: packExactF64/packRangeF64 previously emitted f32x4.eq/ge/lt
    // (0x41/0x46/0x43) instead of f64x2.eq/ge/lt (0x47/0x4c/0x49), comparing only
    // the upper 32 bits of Float64 epoch-ms values (~17.5-minute quantization).
    const baseMs = Date.parse("2026-11-24T15:00:00.000Z");
    const minutes = 60;
    const locations = 320; // 19,200 rows >= 16,384 wasm:'auto' threshold
    const n = minutes * locations;
    const ts = new Float64Array(n);
    const loc = new Int32Array(n);
    const qty = new Float64Array(n);
    for (let m = 0; m < minutes; ++m) {
      const t = baseMs + m * 60_000;
      for (let l = 0; l < locations; ++l) {
        const idx = m * locations + l;
        ts[idx] = t;
        loc[idx] = l;
        qty[idx] = ((m + 1) * 1000 + l) / 100;
      }
    }

    // 1. Direct WASM kernel verification for packRangeF64 and packExactF64
    if (isWasmSimdSupported()) {
      const engine = createWasmSimdEngine();
      const hVals = engine.allocF64(n);
      const hBits = engine.allocU32((n + 31) >>> 5);
      hVals.view.set(ts);

      const lo = Date.parse("2026-11-24T15:37:00.000Z");
      const hi = Date.parse("2026-11-24T15:57:00.000Z");
      const rangeMatched = engine.packRangeF64(hVals.ptr, hBits.ptr, n, lo, hi);
      expect(rangeMatched).toBe(20 * locations);

      const oneMinHi = Date.parse("2026-11-24T15:38:00.000Z");
      const oneMinMatched = engine.packRangeF64(hVals.ptr, hBits.ptr, n, lo, oneMinHi);
      expect(oneMinMatched).toBe(locations);

      const exactMatched = engine.packExactF64(hVals.ptr, hBits.ptr, n, lo);
      expect(exactMatched).toBe(locations);
    }

    // 2. End-to-end DashboardRuntime parity on the very first filter call (pre-Falcon)
    const makeRt = (wasm) =>
      crossfilter.createDashboardRuntime({
        columns: { ts, loc, qty },
        dimensions: ["ts", "loc"],
        groups: [{ id: "byLoc", field: "loc", metrics: [{ id: "qty", op: "sum", field: "qty" }] }],
        kpis: [{ id: "count", op: "count" }, { id: "qty", op: "sum", field: "qty" }],
        wasm,
      });

    const jsRt = makeRt(false);
    const autoRt = makeRt("auto");
    const wasmRt = makeRt(true);

    const lo = Date.parse("2026-11-24T15:37:00.000Z");
    const hi = Date.parse("2026-11-24T15:57:00.000Z");

    // First range filter (exercises packRangeF64 directly before Falcon brush engages)
    jsRt.updateFilters({ ts: { type: "range", range: [lo, hi] } });
    autoRt.updateFilters({ ts: { type: "range", range: [lo, hi] } });
    wasmRt.updateFilters({ ts: { type: "range", range: [lo, hi] } });
    expect(jsRt.snapshot().kpis.count).toBe(20 * locations);
    assertSnapshotsEqual(jsRt.snapshot(), autoRt.snapshot(), "epoch-ms first range (auto)");
    assertSnapshotsEqual(jsRt.snapshot(), wasmRt.snapshot(), "epoch-ms first range (wasm)");

    // Fresh runtime: first single-minute exact filter (exercises packExactF64 directly)
    const jsExact = makeRt(false);
    const wasmExact = makeRt(true);
    jsExact.updateFilters({ ts: { type: "exact", value: lo } });
    wasmExact.updateFilters({ ts: { type: "exact", value: lo } });
    expect(jsExact.snapshot().kpis.count).toBe(locations);
    assertSnapshotsEqual(jsExact.snapshot(), wasmExact.snapshot(), "epoch-ms first exact (wasm)");

    // Fresh runtime: 1-minute range [15:37, 15:38) where lo and hi share hi32
    const jsOneMin = makeRt(false);
    const wasmOneMin = makeRt(true);
    jsOneMin.updateFilters({ ts: { type: "range", range: [lo, lo + 60_000] } });
    wasmOneMin.updateFilters({ ts: { type: "range", range: [lo, lo + 60_000] } });
    expect(jsOneMin.snapshot().kpis.count).toBe(locations);
    assertSnapshotsEqual(jsOneMin.snapshot(), wasmOneMin.snapshot(), "epoch-ms 1-min range (wasm)");

    jsRt.dispose();
    autoRt.dispose();
    wasmRt.dispose();
    jsExact.dispose();
    wasmExact.dispose();
    jsOneMin.dispose();
    wasmOneMin.dispose();
  });

  it("retains numeric multi-select matches when allocating the filter grows WASM memory", () => {
    for (const wasm of [false, true, "auto"]) {
      const fields = Array.from({ length: 8 }, (_, i) => "x" + i);
      const columns = Object.fromEntries(fields.map((field, j) => [
        field, Uint32Array.from({ length: 22500 }, (_, i) => (i + j) % 10)
      ]));
      const rt = crossfilter.createDashboardRuntime({ columns, dimensions: fields, wasm });
      rt.bounds({ fields });
      const filters = { x7: { type: "in", values: [0, 1, 2] } };
      expect(rt.rowCount({ filters })).toBe(6750);
      expect(rt.removeFiltered("excluded")).toBe(6750);
      rt.dispose();
    }
  });

  it("feeds live column values to custom reducers when a new filter grows WASM memory", () => {
    const n = 22500;
    const fields = Array.from({ length: 8 }, (_, i) => "x" + i);
    const columns = Object.fromEntries(fields.map((field, j) => [
      field, Uint32Array.from({ length: n }, (_, i) => (i + j) % 10)
    ]));
    for (const filter of ["exact", "range", "in"]) {
      const cf = crossfilter.fromColumns(columns);
      cf.configureRuntime({ wasm: true });
      const dims = fields.map(field => cf.dimension(field));
      dims.forEach(dim => dim.topIndex(1));
      const count = cf.groupAll().reduce(v => v + 1, v => v - 1, () => 0);
      expect(count.value()).toBe(n);
      if (filter === "exact") dims[7].filterExact(1);
      else if (filter === "range") dims[7].filterRange([0, 3]);
      else dims[7].filterIn([0, 1, 2]);
      expect(count.value()).toBe(filter === "exact" ? 2250 : 6750);
      expect(cf.allFilteredIndexes().length).toBe(count.value());
      cf._disposeWasm();
    }
  });

  it("keeps deferred exact selections through appends, intersections and pruning", () => {
    const y = Uint32Array.from({ length: 20000 }, (_, i) => i % 5);
    for (const wasm of [false, true]) {
      for (const x of [y.map((_, i) => i % 4), Array.from(y, (_, i) => "x" + (i % 4))]) {
        const rt = crossfilter.createDashboardRuntime({
          columns: { x, y }, dimensions: ["x", "y"], kpis: [{ id: "n", op: "count" }], wasm
        });
        const select = i => ({ x: { type: "exact", value: x[i] } });
        rt.snapshot(select(0));
        expect(rt.snapshot(select(1)).kpis.n).toBe(5000);
        rt.appendColumns({ x: x.slice(1, 2), y: y.slice(1, 2) });
        expect(rt.rowCount()).toBe(5001);

        rt.snapshot(select(2));
        rt.snapshot(select(1));
        rt.updateFilters({ ...select(1), y: { type: "exact", value: 1 } });
        expect(rt.snapshot().kpis.n).toBe(1001);
        expect(rt.removeFiltered("excluded")).toBe(1001);
        expect(rt.rows({ fields: ["x", "y"], limit: 1 })).toEqual([{ x: x[1], y: 1 }]);
        rt.dispose();
      }
    }
  });

  it("keeps KPI-only brushes exact for gapped and irregular timestamps", () => {
    const start = 1700000000000;
    const amount = Float64Array.from({ length: 20000 }, (_, i) => i % 97);
    for (const wasm of [false, true]) for (const offset of [0, 125]) {
      const times = [0, 1000, 3000 + offset, 4000];
      const ts = amount.map((_, i) => start + times[i % times.length]);
      const rt = crossfilter.createDashboardRuntime({
        columns: { ts, amount }, dimensions: ["ts"], wasm,
        kpis: [{ id: "n", op: "count" }, { id: "sum", op: "sum", field: "amount" },
          { id: "mean", op: "avg", field: "amount" }]
      });
      for (const [lo, hi] of [[0, 2000], [1000, 4001], [3001, 4000], [2000, 3000], [0, 5000]]) {
        const filters = { ts: { type: "range", range: [start + lo, start + hi] } };
        const snap = rt.query({ filters, snapshot: { groups: false } }).snapshot;
        const selected = amount.filter((_, i) => ts[i] >= start + lo && ts[i] < start + hi);
        const sum = selected.reduce((a, b) => a + b, 0);
        expect(snap.groups).toEqual({});
        expect(snap.kpis).toEqual({ n: selected.length, sum, mean: selected.length ? sum / selected.length : null });
      }
      rt.dispose();
    }
  });

  it("keeps adaptive Falcon bins exact on large charts with uniform and skewed filters", () => {
    const n = 150000, keys = 5000;
    const sku = Uint32Array.from({ length: n }, (_, i) => i % keys);
    const amount = Float64Array.from(sku, (_, i) => i % 97);
    const metrics = [{ id: "count", op: "count" }, { id: "sum", op: "sum", field: "amount" }];
    for (const wasm of [false, true]) for (const power of [1, 12]) {
      const x = Float64Array.from(sku, (_, i) => (i / n) ** power);
      const rt = crossfilter.createDashboardRuntime({
        columns: { x, sku, amount }, dimensions: ["x"], wasm,
        kpis: metrics, groups: [{ id: "sku", field: "sku", metrics }]
      });
      for (const range of [[0, 0.1], [0.00001, 0.87], [0.5, 0.51], [0.999, 1], [1, 1]]) {
        const snap = rt.snapshot({ x: { type: "range", range } });
        const expected = new Float64Array(keys);
        let count = 0;
        for (let i = 0; i < n; i++) {
          if (x[i] >= range[0] && x[i] < range[1]) {
            expected[sku[i]] += amount[i];
            count++;
          }
        }
        expect(snap.kpis.count).toBe(count);
        expect(rt.rowCount()).toBe(count);
        expect(snap.groups.sku.every(row => row.value.sum === expected[row.key])).toBe(true);
        expect(snap.groups.sku.length).toBe(keys);
      }
      rt.dispose();
    }
  });

  it("handles NaN/subnormal Falcon binning, slot-0 count SIMD layout, subset-flush Falcon priming, and discrete->continuous Falcon fallback", () => {
    // 1. Direct WASM falconBinArithF64 must never trap on NaN
    if (isWasmSimdSupported()) {
      const engine = createWasmSimdEngine();
      const hV = engine.allocF64(4);
      const hB = engine.allocU16(4);
      const hC = engine.allocU32(256);
      const hMin = engine.allocF64(256);
      const hMax = engine.allocF64(256);
      hV.view.set([10, NaN, 20, 30]);
      hC.view.fill(0);
      hMin.view.fill(Infinity);
      hMax.view.fill(-Infinity);
      expect(() =>
        engine.falconBinArithF64(hV.ptr, 0, 4, 0, 100, 254 / 100, 254, hB.ptr, hC.ptr, hMin.ptr, hMax.ptr),
      ).not.toThrow();
      expect(hB.view[1]).toBe(1);
    }

    // 2. Subset-flush Falcon priming (KPI-only read first, then individual group reads) +
    //    slot-0 hidden __rows layout + minute-grain 828-brand discrete->continuous fallback +
    //    createGroup/disposeGroup allRawGroups maintenance
    const baseMs = Date.parse("2026-11-24T08:00:00.000Z");
    const minutes = 600; // > 256 discrete bins -> discrete cube for 828 brands exceeds 4MB, 256-bin continuous fits!
    const brandsPerMin = 40;
    const totalBrands = 828;
    const n = minutes * brandsPerMin; // 24,000 rows >= 16,384 wasm:'auto' threshold
    const ts = new Float64Array(n);
    const brand = new Uint32Array(n);
    const loc = new Uint32Array(n);
    const qty = new Float64Array(n);
    const rev = new Float64Array(n);
    for (let m = 0; m < minutes; ++m) {
      const t = baseMs + m * 60_000;
      for (let b = 0; b < brandsPerMin; ++b) {
        const idx = m * brandsPerMin + b;
        ts[idx] = t;
        brand[idx] = (m * 7 + b * 19) % totalBrands;
        loc[idx] = (m + b) % 33;
        qty[idx] = (b % 5) + 1.25;
        rev[idx] = qty[idx] * 100;
      }
    }

    const opts = {
      columns: { ts, brand, loc, qty, rev },
      dimensions: ["ts", "brand", "loc"],
      groups: [
        { id: "byBrand", field: "brand", metrics: [{ id: "qty", op: "sum", field: "qty" }] },
        { id: "byLoc", field: "loc", metrics: [{ id: "qty", op: "sum", field: "qty" }, { id: "rev", op: "sum", field: "rev" }] },
      ],
      kpis: [
        { id: "count", op: "count" },
        { id: "qty", op: "sum", field: "qty" },
        { id: "rev", op: "sum", field: "rev" },
      ],
    };
    const jsRt = crossfilter.createDashboardRuntime({ ...opts, wasm: false });
    const wasmRt = crossfilter.createDashboardRuntime({ ...opts, wasm: true });

    // Scrub 4 ranges reading KPIs first (groups: {}), then each group individually via groups()
    const ranges = [
      [baseMs + 60 * 60_000, baseMs + 120 * 60_000],
      [baseMs + 100 * 60_000, baseMs + 180 * 60_000],
      [baseMs + 250 * 60_000, baseMs + 310 * 60_000],
      [baseMs + 400 * 60_000, baseMs + 420 * 60_000],
    ];
    for (let r = 0; r < ranges.length; ++r) {
      const f = { ts: { type: "range", range: ranges[r] } };
      jsRt.updateFilters(f);
      wasmRt.updateFilters(f);
      const jsKpi = jsRt.query({ snapshot: { groups: {} } }).snapshot.kpis;
      const wSnapshot = wasmRt.query({ snapshot: { groups: false } }).snapshot;
      expect(wSnapshot.groups).toEqual({});
      const wKpi = wSnapshot.kpis;
      expect(wKpi.count).toBe(jsKpi.count);
      expect(Math.abs(wKpi.qty - jsKpi.qty)).toBeLessThan(1e-6);
      expect(Math.abs(wKpi.rev - jsKpi.rev)).toBeLessThan(1e-4);

      const jsBrand = jsRt.groups({ groups: { byBrand: { limit: 15, sort: "desc", sortMetric: "qty" } } }).byBrand;
      const wBrand = wasmRt.groups({ groups: { byBrand: { limit: 15, sort: "desc", sortMetric: "qty" } } }).byBrand;
      expect(wBrand.entries).toEqual(jsBrand.entries);

      const jsLoc = jsRt.groups({ groups: { byLoc: { limit: 15, sort: "desc", sortMetric: "rev" } } }).byLoc;
      const wLoc = wasmRt.groups({ groups: { byLoc: { limit: 15, sort: "desc", sortMetric: "rev" } } }).byLoc;
      expect(wLoc.entries).toEqual(jsLoc.entries);
    }

    // Dynamic createGroup + disposeGroup stays tracked in allRawGroups and matches JS even mid-Falcon brush
    const dynSpec = { id: "dynLoc", field: "loc", metrics: [{ id: "qty", op: "sum", field: "qty" }] };
    jsRt.createGroup(dynSpec);
    const dynId = wasmRt.createGroup(dynSpec);
    const jsDyn = jsRt.groups({ groups: { dynLoc: { limit: 15, sort: "desc", sortMetric: "qty" } } }).dynLoc;
    const wDyn = wasmRt.groups({ groups: { dynLoc: { limit: 15, sort: "desc", sortMetric: "qty" } } }).dynLoc;
    expect(wDyn.entries.length).toBe(15);
    expect(wDyn.entries).toEqual(jsDyn.entries);
    wasmRt.disposeGroup(dynId);
    expect(wasmRt.groups().dynLoc).toBeUndefined();

    jsRt.dispose();
    wasmRt.dispose();
  });
});
