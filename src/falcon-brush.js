// Falcon-style active-dimension prefix-sum brush cache.
// Supports both:
//   - 'discrete' mode (up to 2048 unique values): exact 0-boundary-row O(slots) prefix subtraction
//   - 'continuous' mode (numeric): up to 256 arithmetic or quantile bins + exact CSR boundary rows

import {
  canPlanUseComplement,
  reduceGroupedIndexed,
  reduceMultiGroupsIndexed,
  reduceScalarIndexed,
  reduceSplitDenseIndexed
} from './columnar-reduce.js';
import { numericStep } from './array.js';

var MAX_DISCRETE_BINS = 2048;
var CONTINUOUS_BINS = 256;
var MAX_CUBE_DOUBLES = 524288; // 4 MB cap per chart cube

function bisectLeftNumeric(arr, len, target) {
  var lo = 0, hi = len, mid;
  while (lo < hi) {
    mid = (lo + hi) >>> 1;
    if (arr[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function bisectLeftString(arr, len, target) {
  var lo = 0, hi = len, mid;
  while (lo < hi) {
    mid = (lo + hi) >>> 1;
    if (arr[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function discreteNumericBins(col, values, rows, count, bins, limit) {
  var range = col && col.hasBounds ? col.maxVal - col.minVal : Infinity;
  var step = numericStep(range, limit - 1);
  var i, v, code, sorted;
  if (step && Math.abs(col.minVal) <= Number.MAX_SAFE_INTEGER && Math.abs(col.maxVal) <= Number.MAX_SAFE_INTEGER) {
    sorted = new Float64Array(range / step + 1);
    for (i = 0; i < sorted.length; ++i) sorted[i] = col.minVal + i * step;
    for (i = 0; i < count; ++i) {
      v = values[rows ? rows[i] : i];
      code = Math.round((v - col.minVal) / step);
      if (sorted[code] !== v) break;
      bins[i] = code;
    }
    if (i === count) return sorted;
  }

  var codes = new Map();
  for (i = 0; i < count; ++i) {
    v = values[rows ? rows[i] : i];
    code = codes.get(v);
    if (code === undefined) {
      if (codes.size >= limit) return null;
      code = codes.size;
      codes.set(v, code);
    }
    bins[i] = code;
  }
  sorted = Float64Array.from(codes.keys()).sort();
  var ranks = new Uint16Array(codes.size);
  for (i = 0; i < sorted.length; ++i) ranks[codes.get(sorted[i])] = i;
  for (i = 0; i < count; ++i) bins[i] = ranks[bins[i]];
  return sorted;
}

function findContinuousBin(splitters, splitCount, v) {
  var lo = 0, hi = splitCount, mid;
  while (lo < hi) {
    mid = (lo + hi) >>> 1;
    if (v < splitters[mid]) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

function accumulateRowsIntoCube(cube, binCount, slotCount, stride, plan, getNumericColumn, slotArr, splitCodes, splitStride, rowIndices, rowBins, baseCount) {
  var sumFields = plan.sumFields;
  var sumFieldOffs = plan.sumFieldOffs;
  var sumFieldAvgOffs = plan.sumFieldAvgOffs;
  var avgNzFields = plan.avgNzFields;
  var avgNzPrimOffs = plan.avgNzPrimOffs;
  var avgNzSecOffs = plan.avgNzSecOffs;
  var cOff = plan.countOffset;
  var j, row, bin, s, o, f, col, vals, hasNaN, v, off, avgOff, pOff, sOff;

  // Fast fused path for <= 4 finite sum fields and no avgNonZero
  if (avgNzFields.length === 0 && sumFields.length <= 4) {
    var fLen = sumFields.length;
    var cols = new Array(fLen);
    var allFinite = true;
    for (f = 0; f < fLen; ++f) {
      col = getNumericColumn(sumFields[f]);
      if (col.hasNaN) { allFinite = false; break; }
      cols[f] = col.values;
    }
    if (allFinite) {
      var fastCOff = plan.fastCountOff;
      var hasC = fastCOff >= 0;
      if (fLen === 0 && hasC) {
        for (j = 0; j < baseCount; ++j) {
          row = rowIndices ? rowIndices[j] : j;
          bin = rowBins[j];
          s = splitCodes ? (slotArr[row] * splitStride + splitCodes[row]) : (slotArr ? slotArr[row] : 0);
          cube[((bin + 1) * slotCount + s) * stride + fastCOff] += 1;
        }
      } else if (fLen === 1) {
        var c0 = cols[0], o0 = sumFieldOffs[0];
        for (j = 0; j < baseCount; ++j) {
          row = rowIndices ? rowIndices[j] : j;
          bin = rowBins[j];
          s = splitCodes ? (slotArr[row] * splitStride + splitCodes[row]) : (slotArr ? slotArr[row] : 0);
          o = ((bin + 1) * slotCount + s) * stride;
          if (hasC) cube[o + fastCOff] += 1;
          cube[o + o0] += c0[row];
        }
      } else if (fLen === 2) {
        var a0 = cols[0], a1 = cols[1], p0 = sumFieldOffs[0], p1 = sumFieldOffs[1];
        for (j = 0; j < baseCount; ++j) {
          row = rowIndices ? rowIndices[j] : j;
          bin = rowBins[j];
          s = splitCodes ? (slotArr[row] * splitStride + splitCodes[row]) : (slotArr ? slotArr[row] : 0);
          o = ((bin + 1) * slotCount + s) * stride;
          if (hasC) cube[o + fastCOff] += 1;
          cube[o + p0] += a0[row];
          cube[o + p1] += a1[row];
        }
      } else if (fLen === 3) {
        var b0 = cols[0], b1 = cols[1], b2 = cols[2], q0 = sumFieldOffs[0], q1 = sumFieldOffs[1], q2 = sumFieldOffs[2];
        for (j = 0; j < baseCount; ++j) {
          row = rowIndices ? rowIndices[j] : j;
          bin = rowBins[j];
          s = splitCodes ? (slotArr[row] * splitStride + splitCodes[row]) : (slotArr ? slotArr[row] : 0);
          o = ((bin + 1) * slotCount + s) * stride;
          if (hasC) cube[o + fastCOff] += 1;
          cube[o + q0] += b0[row];
          cube[o + q1] += b1[row];
          cube[o + q2] += b2[row];
        }
      } else {
        var d0 = cols[0], d1 = cols[1], d2 = cols[2], d3 = cols[3];
        var r0 = sumFieldOffs[0], r1 = sumFieldOffs[1], r2 = sumFieldOffs[2], r3 = sumFieldOffs[3];
        for (j = 0; j < baseCount; ++j) {
          row = rowIndices ? rowIndices[j] : j;
          bin = rowBins[j];
          s = splitCodes ? (slotArr[row] * splitStride + splitCodes[row]) : (slotArr ? slotArr[row] : 0);
          o = ((bin + 1) * slotCount + s) * stride;
          if (hasC) cube[o + fastCOff] += 1;
          cube[o + r0] += d0[row];
          cube[o + r1] += d1[row];
          cube[o + r2] += d2[row];
          cube[o + r3] += d3[row];
        }
      }
      if (plan.extraAvgOffs.length > 0 && hasC) {
        var extra = plan.extraAvgOffs;
        var totalCells = (binCount + 1) * slotCount;
        for (var ci = 0, cb = 0; ci < totalCells; ++ci, cb += stride) {
          var cv = cube[cb + fastCOff];
          for (var ei = 0; ei < extra.length; ++ei) cube[cb + extra[ei]] = cv;
        }
      }
      return;
    }
  }

  // General fallback (NaN / avgNonZero / >4 fields)
  if (cOff >= 0) {
    for (j = 0; j < baseCount; ++j) {
      row = rowIndices ? rowIndices[j] : j;
      bin = rowBins[j];
      s = splitCodes ? (slotArr[row] * splitStride + splitCodes[row]) : (slotArr ? slotArr[row] : 0);
      cube[((bin + 1) * slotCount + s) * stride + cOff] += 1;
    }
  }
  for (f = 0; f < sumFields.length; ++f) {
    col = getNumericColumn(sumFields[f]);
    vals = col.values;
    hasNaN = col.hasNaN;
    off = sumFieldOffs[f];
    avgOff = sumFieldAvgOffs[f];
    for (j = 0; j < baseCount; ++j) {
      row = rowIndices ? rowIndices[j] : j;
      v = vals[row];
      if (!hasNaN || v === v) {
        bin = rowBins[j];
        s = splitCodes ? (slotArr[row] * splitStride + splitCodes[row]) : (slotArr ? slotArr[row] : 0);
        o = ((bin + 1) * slotCount + s) * stride;
        cube[o + off] += v;
        if (avgOff >= 0) cube[o + avgOff] += 1;
      }
    }
  }
  for (f = 0; f < avgNzFields.length; ++f) {
    col = getNumericColumn(avgNzFields[f]);
    vals = col.values;
    hasNaN = col.hasNaN;
    pOff = avgNzPrimOffs[f];
    sOff = avgNzSecOffs[f];
    for (j = 0; j < baseCount; ++j) {
      row = rowIndices ? rowIndices[j] : j;
      v = vals[row];
      if ((!hasNaN || v === v) && v !== 0) {
        bin = rowBins[j];
        s = splitCodes ? (slotArr[row] * splitStride + splitCodes[row]) : (slotArr ? slotArr[row] : 0);
        o = ((bin + 1) * slotCount + s) * stride;
        cube[o + pOff] += v;
        cube[o + sOff] += 1;
      }
    }
  }
}

function prefixSumCube(cube, binCount, rowStride) {
  var b, k, cur, prev;
  for (b = 1; b <= binCount; ++b) {
    cur = b * rowStride;
    prev = cur - rowStride;
    for (k = 0; k < rowStride; ++k) {
      cube[cur + k] += cube[prev + k];
    }
  }
}

function prefixSumUint32(arr, binCount, slotCount) {
  var b, s, cur, prev;
  for (b = 1; b <= binCount; ++b) {
    cur = b * slotCount;
    prev = cur - slotCount;
    for (s = 0; s < slotCount; ++s) {
      arr[cur + s] += arr[prev + s];
    }
  }
}

// Fast fused multi-cube build for groups sharing the exact same finite <=4-field plan!
function buildSharedCubesPass(cubeEntries, kpiCube, plan, getNumericColumn, rowIndices, rowBins, baseCount) {
  var fLen = plan.sumFields.length;
  var cols = new Array(fLen);
  for (var f = 0; f < fLen; ++f) {
    var col = getNumericColumn(plan.sumFields[f]);
    if (col.hasNaN) return false;
    cols[f] = col.values;
  }
  var stride = plan.stride;
  var cOff = plan.fastCountOff;
  var hasC = cOff >= 0;
  var offs = plan.sumFieldOffs;
  var count = cubeEntries.length;
  var cb0 = count > 0 ? cubeEntries[0].cube : null, s0 = count > 0 ? cubeEntries[0].slotArr : null, S0 = count > 0 ? cubeEntries[0].slotCount : 0;
  var cb1 = count > 1 ? cubeEntries[1].cube : null, s1 = count > 1 ? cubeEntries[1].slotArr : null, S1 = count > 1 ? cubeEntries[1].slotCount : 0;
  var cb2 = count > 2 ? cubeEntries[2].cube : null, s2 = count > 2 ? cubeEntries[2].slotArr : null, S2 = count > 2 ? cubeEntries[2].slotCount : 0;
  var cb3 = count > 3 ? cubeEntries[3].cube : null, s3 = count > 3 ? cubeEntries[3].slotArr : null, S3 = count > 3 ? cubeEntries[3].slotCount : 0;
  var cb4 = count > 4 ? cubeEntries[4].cube : null, s4 = count > 4 ? cubeEntries[4].slotArr : null, S4 = count > 4 ? cubeEntries[4].slotCount : 0;
  var j, row, bin1, o, v0, v1, v2, v3;

  if (fLen === 4) {
    var d0 = cols[0], d1 = cols[1], d2 = cols[2], d3 = cols[3];
    var r0 = offs[0], r1 = offs[1], r2 = offs[2], r3 = offs[3];
    for (j = 0; j < baseCount; ++j) {
      row = rowIndices ? rowIndices[j] : j;
      bin1 = rowBins[j] + 1;
      v0 = d0[row]; v1 = d1[row]; v2 = d2[row]; v3 = d3[row];
      if (kpiCube) {
        o = bin1 * stride;
        if (hasC) kpiCube[o + cOff] += 1;
        kpiCube[o + r0] += v0; kpiCube[o + r1] += v1; kpiCube[o + r2] += v2; kpiCube[o + r3] += v3;
      }
      if (count > 0) { o = (bin1 * S0 + s0[row]) * stride; if (hasC) cb0[o + cOff] += 1; cb0[o + r0] += v0; cb0[o + r1] += v1; cb0[o + r2] += v2; cb0[o + r3] += v3; }
      if (count > 1) { o = (bin1 * S1 + s1[row]) * stride; if (hasC) cb1[o + cOff] += 1; cb1[o + r0] += v0; cb1[o + r1] += v1; cb1[o + r2] += v2; cb1[o + r3] += v3; }
      if (count > 2) { o = (bin1 * S2 + s2[row]) * stride; if (hasC) cb2[o + cOff] += 1; cb2[o + r0] += v0; cb2[o + r1] += v1; cb2[o + r2] += v2; cb2[o + r3] += v3; }
      if (count > 3) { o = (bin1 * S3 + s3[row]) * stride; if (hasC) cb3[o + cOff] += 1; cb3[o + r0] += v0; cb3[o + r1] += v1; cb3[o + r2] += v2; cb3[o + r3] += v3; }
      if (count > 4) { o = (bin1 * S4 + s4[row]) * stride; if (hasC) cb4[o + cOff] += 1; cb4[o + r0] += v0; cb4[o + r1] += v1; cb4[o + r2] += v2; cb4[o + r3] += v3; }
    }
    return true;
  }

  if (fLen === 1) {
    var c0 = cols[0], o0 = offs[0];
    for (j = 0; j < baseCount; ++j) {
      row = rowIndices ? rowIndices[j] : j;
      bin1 = rowBins[j] + 1;
      v0 = c0[row];
      if (kpiCube) { o = bin1 * stride; if (hasC) kpiCube[o + cOff] += 1; kpiCube[o + o0] += v0; }
      if (count > 0) { o = (bin1 * S0 + s0[row]) * stride; if (hasC) cb0[o + cOff] += 1; cb0[o + o0] += v0; }
      if (count > 1) { o = (bin1 * S1 + s1[row]) * stride; if (hasC) cb1[o + cOff] += 1; cb1[o + o0] += v0; }
      if (count > 2) { o = (bin1 * S2 + s2[row]) * stride; if (hasC) cb2[o + cOff] += 1; cb2[o + o0] += v0; }
      if (count > 3) { o = (bin1 * S3 + s3[row]) * stride; if (hasC) cb3[o + cOff] += 1; cb3[o + o0] += v0; }
      if (count > 4) { o = (bin1 * S4 + s4[row]) * stride; if (hasC) cb4[o + cOff] += 1; cb4[o + o0] += v0; }
    }
    return true;
  }

  if (fLen === 2) {
    var a0 = cols[0], a1 = cols[1], p0 = offs[0], p1 = offs[1];
    for (j = 0; j < baseCount; ++j) {
      row = rowIndices ? rowIndices[j] : j;
      bin1 = rowBins[j] + 1;
      v0 = a0[row]; v1 = a1[row];
      if (kpiCube) { o = bin1 * stride; if (hasC) kpiCube[o + cOff] += 1; kpiCube[o + p0] += v0; kpiCube[o + p1] += v1; }
      if (count > 0) { o = (bin1 * S0 + s0[row]) * stride; if (hasC) cb0[o + cOff] += 1; cb0[o + p0] += v0; cb0[o + p1] += v1; }
      if (count > 1) { o = (bin1 * S1 + s1[row]) * stride; if (hasC) cb1[o + cOff] += 1; cb1[o + p0] += v0; cb1[o + p1] += v1; }
      if (count > 2) { o = (bin1 * S2 + s2[row]) * stride; if (hasC) cb2[o + cOff] += 1; cb2[o + p0] += v0; cb2[o + p1] += v1; }
      if (count > 3) { o = (bin1 * S3 + s3[row]) * stride; if (hasC) cb3[o + cOff] += 1; cb3[o + p0] += v0; cb3[o + p1] += v1; }
      if (count > 4) { o = (bin1 * S4 + s4[row]) * stride; if (hasC) cb4[o + cOff] += 1; cb4[o + p0] += v0; cb4[o + p1] += v1; }
    }
    return true;
  }

  if (fLen === 3) {
    var b0 = cols[0], b1 = cols[1], b2 = cols[2], q0 = offs[0], q1 = offs[1], q2 = offs[2];
    for (j = 0; j < baseCount; ++j) {
      row = rowIndices ? rowIndices[j] : j;
      bin1 = rowBins[j] + 1;
      v0 = b0[row]; v1 = b1[row]; v2 = b2[row];
      if (kpiCube) { o = bin1 * stride; if (hasC) kpiCube[o + cOff] += 1; kpiCube[o + q0] += v0; kpiCube[o + q1] += v1; kpiCube[o + q2] += v2; }
      if (count > 0) { o = (bin1 * S0 + s0[row]) * stride; if (hasC) cb0[o + cOff] += 1; cb0[o + q0] += v0; cb0[o + q1] += v1; cb0[o + q2] += v2; }
      if (count > 1) { o = (bin1 * S1 + s1[row]) * stride; if (hasC) cb1[o + cOff] += 1; cb1[o + q0] += v0; cb1[o + q1] += v1; cb1[o + q2] += v2; }
      if (count > 2) { o = (bin1 * S2 + s2[row]) * stride; if (hasC) cb2[o + cOff] += 1; cb2[o + q0] += v0; cb2[o + q1] += v1; cb2[o + q2] += v2; }
      if (count > 3) { o = (bin1 * S3 + s3[row]) * stride; if (hasC) cb3[o + cOff] += 1; cb3[o + q0] += v0; cb3[o + q1] += v1; cb3[o + q2] += v2; }
      if (count > 4) { o = (bin1 * S4 + s4[row]) * stride; if (hasC) cb4[o + cOff] += 1; cb4[o + q0] += v0; cb4[o + q1] += v1; cb4[o + q2] += v2; }
    }
    return true;
  }

  if (fLen === 5) {
    var e0 = cols[0], e1 = cols[1], e2 = cols[2], e3 = cols[3], e4 = cols[4];
    var t0 = offs[0], t1 = offs[1], t2 = offs[2], t3 = offs[3], t4 = offs[4];
    var v4;
    for (j = 0; j < baseCount; ++j) {
      row = rowIndices ? rowIndices[j] : j;
      bin1 = rowBins[j] + 1;
      v0 = e0[row]; v1 = e1[row]; v2 = e2[row]; v3 = e3[row]; v4 = e4[row];
      if (kpiCube) { o = bin1 * stride; if (hasC) kpiCube[o + cOff] += 1; kpiCube[o + t0] += v0; kpiCube[o + t1] += v1; kpiCube[o + t2] += v2; kpiCube[o + t3] += v3; kpiCube[o + t4] += v4; }
      if (count > 0) { o = (bin1 * S0 + s0[row]) * stride; if (hasC) cb0[o + cOff] += 1; cb0[o + t0] += v0; cb0[o + t1] += v1; cb0[o + t2] += v2; cb0[o + t3] += v3; cb0[o + t4] += v4; }
      if (count > 1) { o = (bin1 * S1 + s1[row]) * stride; if (hasC) cb1[o + cOff] += 1; cb1[o + t0] += v0; cb1[o + t1] += v1; cb1[o + t2] += v2; cb1[o + t3] += v3; cb1[o + t4] += v4; }
      if (count > 2) { o = (bin1 * S2 + s2[row]) * stride; if (hasC) cb2[o + cOff] += 1; cb2[o + t0] += v0; cb2[o + t1] += v1; cb2[o + t2] += v2; cb2[o + t3] += v3; cb2[o + t4] += v4; }
      if (count > 3) { o = (bin1 * S3 + s3[row]) * stride; if (hasC) cb3[o + cOff] += 1; cb3[o + t0] += v0; cb3[o + t1] += v1; cb3[o + t2] += v2; cb3[o + t3] += v3; cb3[o + t4] += v4; }
      if (count > 4) { o = (bin1 * S4 + s4[row]) * stride; if (hasC) cb4[o + cOff] += 1; cb4[o + t0] += v0; cb4[o + t1] += v1; cb4[o + t2] += v2; cb4[o + t3] += v3; cb4[o + t4] += v4; }
    }
    return true;
  }

  return false;
}

export function createFalconBrushCache(dimSource, baseRows, n, candidateInfos, kpiInfo, getNumericColumn, wasmEngine) {
  var rowIndices = baseRows ? (baseRows.handle && baseRows.handle.alive ? baseRows.handle.view : baseRows.indices) : null;
  var baseCount = baseRows ? baseRows.length : n;
  if (baseCount <= 0) {
    return null;
  }

  var wasm = wasmEngine || null;
  var rowIdxPtr = !rowIndices ? 0 : ((wasm && baseRows && baseRows.handle && baseRows.handle.alive) ? baseRows.handle.ptr : -1);
  var mode = null; // 'discrete' | 'continuous'
  var isNumeric = dimSource.isNumeric;
  var getRawVals = dimSource.getRawVals || null;
  var rawCol = dimSource.rawCol || null;
  var rawVals = dimSource.rawVals; // Float64Array or null
  var lazyCodes = dimSource.lazyCodes;
  var lazyCodeCounts = dimSource.lazyCodeCounts || null;
  var codesHandle = dimSource.codesHandle || null;
  var lazyCodeToValue = dimSource.lazyCodeToValue;
  var sortedVals = null;
  var binCount = 0;
  var splitters = null;
  var useArithBins = false;
  var arithOrigin = 0;
  var arithLimit = 0;
  var arithScale = 0;
  var binMin = null;
  var binMax = null;
  var binOffsets = null;
  var binRows = null;
  var binRowsHandle = null;
  var rowBinsHandle = wasm ? wasm.allocU16(baseCount, function(v) { rowBins = v; }) : null;
  var rowBins = rowBinsHandle ? rowBinsHandle.view : new Uint16Array(baseCount);
  var prefixTotalCount;
  var j, row, v, b;

  function cleanupTempBuild() {
    if (rowBinsHandle && wasm) {
      wasm.freeHandle(rowBinsHandle);
      rowBinsHandle = null;
    }
    rowBins = null;
  }

  function cleanupAllBuild() {
    cleanupTempBuild();
    if (binRowsHandle && wasm) {
      wasm.freeHandle(binRowsHandle);
      binRowsHandle = null;
    }
    binRows = null;
  }

  if (lazyCodes) {
    if (baseRows && baseRows.handle && baseRows.handle.alive) rowIndices = baseRows.handle.view;
    var codeLen = lazyCodeToValue.length;
    if (codeLen - 1 > MAX_DISCRETE_BINS) {
      cleanupAllBuild();
      return null;
    }
    var activeCodes = [];
    if (!rowIndices && lazyCodeCounts) {
      for (var lc = 1; lc < codeLen; ++lc) {
        if (lazyCodeCounts[lc] > 0) activeCodes.push(lc);
      }
    } else {
      var liveLCodes0 = (codesHandle && codesHandle._wasmHandle && codesHandle._wasmHandle.alive) ? codesHandle._wasmHandle.view : lazyCodes;
      var codeUsed = new Uint8Array(codeLen);
      for (j = 0; j < baseCount; ++j) {
        row = rowIndices ? rowIndices[j] : j;
        var c = liveLCodes0[row];
        if (!codeUsed[c]) {
          codeUsed[c] = 1;
          activeCodes.push(c);
        }
      }
    }
    if (activeCodes.length === 0 || activeCodes.length > MAX_DISCRETE_BINS) {
      cleanupAllBuild();
      return null;
    }
    activeCodes.sort(function(a, b2) {
      var va = lazyCodeToValue[a], vb = lazyCodeToValue[b2];
      return va < vb ? -1 : va > vb ? 1 : a - b2;
    });
    binCount = activeCodes.length;
    sortedVals = isNumeric ? new Float64Array(binCount) : new Array(binCount);
    var codeToBin = new Int32Array(codeLen);
    codeToBin.fill(-1);
    for (b = 0; b < binCount; ++b) {
      sortedVals[b] = lazyCodeToValue[activeCodes[b]];
      codeToBin[activeCodes[b]] = b;
    }
    prefixTotalCount = new Uint32Array(binCount + 1);

    var discWasmDone = false;
    if (wasm && rowBinsHandle && rowBinsHandle.alive && rowIdxPtr >= 0) {
      var liveCodesPtr = wasm.ensureU32Ptr(
        (codesHandle && codesHandle._wasmHandle && codesHandle._wasmHandle.alive) ? codesHandle._wasmHandle.view : lazyCodes,
        n,
        codesHandle
      );
      if (liveCodesPtr >= 0) {
        var c2bH = wasm.allocU32(codeLen);
        var pCntH = c2bH ? wasm.allocU32(binCount + 1) : null;
        if (c2bH && pCntH) {
          c2bH.view.set(codeToBin);
          pCntH.view.fill(0, 0, binCount + 1);
          wasm.falconBinDiscreteU32(liveCodesPtr, rowIdxPtr, baseCount, c2bH.ptr, rowBinsHandle.ptr, pCntH.ptr);
          prefixTotalCount.set(pCntH.view.subarray(0, binCount + 1));
          discWasmDone = true;
        }
        if (pCntH) wasm.freeHandle(pCntH);
        if (c2bH) wasm.freeHandle(c2bH);
      }
    }
    if (!discWasmDone) {
      if (baseRows && baseRows.handle && baseRows.handle.alive) rowIndices = baseRows.handle.view;
      var liveLCodes = (codesHandle && codesHandle._wasmHandle && codesHandle._wasmHandle.alive) ? codesHandle._wasmHandle.view : lazyCodes;
      for (j = 0; j < baseCount; ++j) {
        row = rowIndices ? rowIndices[j] : j;
        b = codeToBin[liveLCodes[row]];
        rowBins[j] = b;
        prefixTotalCount[b + 1] += 1;
      }
    }
    mode = 'discrete';
  } else if (rawVals) {
    var discreteLimit = MAX_DISCRETE_BINS;
    for (var candidate = 0; candidate < candidateInfos.length; ++candidate) {
      var cinfo = candidateInfos[candidate];
      if (!cinfo || !cinfo.plan) continue;
      var fits = Math.floor(MAX_CUBE_DOUBLES / (cinfo.slotCount * cinfo.plan.stride)) - 1;
      // Coarser bins only pay for large scans of a requested chart.
      if (fits < 16 || (fits < CONTINUOUS_BINS && (cinfo.primeOnly || baseCount < 131072))) continue;
      if (fits < discreteLimit && canPlanUseComplement(cinfo.plan, getNumericColumn)) discreteLimit = fits;
    }
    var continuousBins = Math.min(CONTINUOUS_BINS, discreteLimit);
    if (getRawVals) rawVals = getRawVals();
    if (baseRows && baseRows.handle && baseRows.handle.alive) rowIndices = baseRows.handle.view;
    sortedVals = discreteNumericBins(rawCol, rawVals, rowIndices, baseCount, rowBins, discreteLimit);
    if (sortedVals) {
      binCount = sortedVals.length;
      prefixTotalCount = new Uint32Array(binCount + 1);
      for (j = 0; j < baseCount; ++j) prefixTotalCount[rowBins[j] + 1] += 1;
      mode = 'discrete';
    } else {
      // Continuous histogram + CSR per-bin row lists.
      var sampleSize = baseCount < 2048 ? baseCount : 2048;
      var sample = new Float64Array(sampleSize);
      var step = baseCount / sampleSize;
      for (j = 0; j < sampleSize; ++j) {
        var idx = Math.floor(j * step);
        row = rowIndices ? rowIndices[idx] : idx;
        sample[j] = rawVals[row];
      }
      sample.sort();

      var sMin = sample[0];
      var sMax = sample[sampleSize - 1];
      var p01 = sample[Math.floor(sampleSize * 0.01)];
      var p25 = sample[sampleSize >> 2];
      var p75 = sample[(sampleSize * 3) >> 2];
      var p99 = sample[Math.floor(sampleSize * 0.99)];

      var fullSpan = sMax - sMin;
      var clipSpan = p99 - p01;
      var arithLo = fullSpan <= 2.5 * clipSpan ? sMin : p01;
      var arithHi = fullSpan <= 2.5 * clipSpan ? sMax : p99;
      var arithSpan = arithHi - arithLo;
      var iqr = p75 - p25;
      useArithBins = arithSpan > 0 && arithSpan < Infinity && Number.isFinite((continuousBins - 2) / arithSpan) && (iqr * 10 >= arithSpan);

      var binCounts;
      if (useArithBins) {
        arithOrigin = arithLo;
        arithLimit = arithHi;
        arithScale = (continuousBins - 2) / arithSpan;
        binCount = continuousBins;
        binMin = new Float64Array(binCount);
        binMax = new Float64Array(binCount);
        binMin.fill(Infinity);
        binMax.fill(-Infinity);
        binCounts = new Uint32Array(binCount);
        prefixTotalCount = new Uint32Array(binCount + 1);
        var aHiBin = continuousBins - 1;
        var aMaxMid = continuousBins - 2;

        var arithWasmDone = false;
        if (wasm && rowBinsHandle && rowBinsHandle.alive && rowIdxPtr >= 0 && rawCol) {
          var rawPtrA = wasm.ensureF64Ptr(rawCol, n);
          if (rawPtrA >= 0) {
            var bcH = wasm.allocU32(binCount);
            var bMinH = bcH ? wasm.allocF64(binCount) : null;
            var bMaxH = bMinH ? wasm.allocF64(binCount) : null;
            if (bcH && bMinH && bMaxH) {
              bcH.view.fill(0, 0, binCount);
              bMinH.view.fill(Infinity, 0, binCount);
              bMaxH.view.fill(-Infinity, 0, binCount);
              wasm.falconBinArithF64(rawPtrA, rowIdxPtr, baseCount, arithOrigin, arithLimit, arithScale, aMaxMid, rowBinsHandle.ptr, bcH.ptr, bMinH.ptr, bMaxH.ptr);
              binCounts.set(bcH.view.subarray(0, binCount));
              binMin.set(bMinH.view.subarray(0, binCount));
              binMax.set(bMaxH.view.subarray(0, binCount));
              for (b = 0; b < binCount; ++b) prefixTotalCount[b + 1] = binCounts[b];
              arithWasmDone = true;
            }
            if (bMaxH) wasm.freeHandle(bMaxH);
            if (bMinH) wasm.freeHandle(bMinH);
            if (bcH) wasm.freeHandle(bcH);
          }
        }
        if (!arithWasmDone) {
          if (getRawVals) rawVals = getRawVals();
          if (baseRows && baseRows.handle && baseRows.handle.alive) rowIndices = baseRows.handle.view;
          if (!rowIndices) {
            for (j = 0; j < baseCount; ++j) {
              v = rawVals[j];
              if (v < arithOrigin) b = 0;
              else if (v >= arithLimit) b = aHiBin;
              else {
                b = 1 + (((v - arithOrigin) * arithScale) | 0);
                if (b > aMaxMid) b = aMaxMid;
                else if (b < 1) b = 1;
              }
              rowBins[j] = b;
              binCounts[b] += 1;
              prefixTotalCount[b + 1] += 1;
              if (v < binMin[b]) binMin[b] = v;
              if (v > binMax[b]) binMax[b] = v;
            }
          } else {
            for (j = 0; j < baseCount; ++j) {
              v = rawVals[rowIndices[j]];
              if (v < arithOrigin) b = 0;
              else if (v >= arithLimit) b = aHiBin;
              else {
                b = 1 + (((v - arithOrigin) * arithScale) | 0);
                if (b > aMaxMid) b = aMaxMid;
                else if (b < 1) b = 1;
              }
              rowBins[j] = b;
              binCounts[b] += 1;
              prefixTotalCount[b + 1] += 1;
              if (v < binMin[b]) binMin[b] = v;
              if (v > binMax[b]) binMax[b] = v;
            }
          }
        }
      } else {
        var rawSplits = [];
        for (b = 1; b < continuousBins; ++b) {
          var split = sample[Math.floor((b * sampleSize) / continuousBins)];
          if (rawSplits.length === 0 || split > rawSplits[rawSplits.length - 1]) {
            rawSplits.push(split);
          }
        }
        var splitCount = rawSplits.length;
        splitters = Float64Array.from(rawSplits);
        binCount = splitCount + 1;
        binMin = new Float64Array(binCount);
        binMax = new Float64Array(binCount);
        binMin.fill(Infinity);
        binMax.fill(-Infinity);
        binCounts = new Uint32Array(binCount);
        prefixTotalCount = new Uint32Array(binCount + 1);

        for (j = 0; j < baseCount; ++j) {
          row = rowIndices ? rowIndices[j] : j;
          v = rawVals[row];
          b = findContinuousBin(splitters, splitCount, v);
          rowBins[j] = b;
          binCounts[b] += 1;
          prefixTotalCount[b + 1] += 1;
          if (v < binMin[b]) binMin[b] = v;
          if (v > binMax[b]) binMax[b] = v;
        }
      }

      binOffsets = new Uint32Array(binCount + 1);
      for (b = 0; b < binCount; ++b) {
        binOffsets[b + 1] = binOffsets[b] + binCounts[b];
      }

      var csrWasmDone = false;
      if (wasm && rowBinsHandle && rowBinsHandle.alive && rowIdxPtr >= 0) {
        binRowsHandle = wasm.allocU32(baseCount, function(vv) { binRows = vv; });
        var wpH = binRowsHandle ? wasm.allocU32(binCount) : null;
        if (binRowsHandle && wpH) {
          binRows = binRowsHandle.view;
          wpH.view.set(binOffsets.subarray(0, binCount));
          wasm.falconCsrScatter(rowBinsHandle.ptr, rowIdxPtr, baseCount, wpH.ptr, binRowsHandle.ptr);
          csrWasmDone = true;
        }
        if (wpH) wasm.freeHandle(wpH);
      }
      if (!csrWasmDone) {
        if (binRowsHandle && wasm) { wasm.freeHandle(binRowsHandle); binRowsHandle = null; }
        binRows = new Uint32Array(baseCount);
        var writePos = new Uint32Array(binOffsets.subarray(0, binCount));
        if (baseRows && baseRows.handle && baseRows.handle.alive) rowIndices = baseRows.handle.view;
        if (!rowIndices) {
          for (j = 0; j < baseCount; ++j) {
            binRows[writePos[rowBins[j]]++] = j;
          }
        } else {
          for (j = 0; j < baseCount; ++j) {
            binRows[writePos[rowBins[j]]++] = rowIndices[j];
          }
        }
      }
      mode = 'continuous';
    }
  } else {
    cleanupAllBuild();
    return null;
  }

  for (b = 1; b <= binCount; ++b) {
    prefixTotalCount[b] += prefixTotalCount[b - 1];
  }

  // Select eligible charts within memory budget & !hasExtreme
  var cubesByGroup = new Map();
  var eligibleByPlan = Object.create(null);
  var planKeys = [];
  var fallbackEntries = [];

  function allocCubeEntry(entryObj, doubles) {
    if (wasm) {
      var h = wasm.allocF64(doubles, function(vv) { entryObj.cube = vv; });
      if (h) {
        entryObj.cubeHandle = h;
        entryObj.cube = h.view;
        return;
      }
    }
    entryObj.cubeHandle = null;
    entryObj.cube = new Float64Array(doubles);
  }

  for (var gi = 0; gi < candidateInfos.length; ++gi) {
    var info = candidateInfos[gi];
    if (!info || !info.plan || !canPlanUseComplement(info.plan, getNumericColumn)) continue;
    var doubles = (binCount + 1) * info.slotCount * info.plan.stride;
    if (doubles > MAX_CUBE_DOUBLES) continue;
    var entry = {
      cube: null,
      cubeHandle: null,
      getSlotArr: info.getSlotArr || null,
      getSplitCodes: info.getSplitCodes || null,
      groupRef: info.groupRef,
      isSplitDense: !!info.isSplitDense,
      plan: info.plan,
      prefixRowCounts: info.plan.countOffset < 0 ? new Uint32Array((binCount + 1) * info.slotCount) : null,
      slotArr: info.slotArr,
      slotCache: info.slotCache || null,
      slotCount: info.slotCount,
      splitCache: info.splitCache || null,
      splitCodes: info.isSplitDense ? info.splitCodes : null,
      splitStride: info.isSplitDense ? info.splitStride : 0
    };
    allocCubeEntry(entry, doubles);
    cubesByGroup.set(info.groupRef, entry);
    var sfLen = info.plan.sumFields.length;
    if (!entry.isSplitDense && info.plan.canCoScan && (wasm ? sfLen <= 6 : (sfLen >= 1 && sfLen <= 5))) {
      var pk = info.plan.coScanKey;
      if (!eligibleByPlan[pk]) {
        eligibleByPlan[pk] = [];
        planKeys.push(pk);
      }
      eligibleByPlan[pk].push(entry);
    } else {
      fallbackEntries.push(entry);
    }
  }

  var kpiEntry = null;
  if (kpiInfo && kpiInfo.plan && canPlanUseComplement(kpiInfo.plan, getNumericColumn)) {
    var kpiDoubles = (binCount + 1) * kpiInfo.plan.stride;
    if (kpiDoubles <= MAX_CUBE_DOUBLES) {
      kpiEntry = {
        cube: null,
        cubeHandle: null,
        groupRef: kpiInfo.groupRef,
        plan: kpiInfo.plan,
        slotCount: 1
      };
      allocCubeEntry(kpiEntry, kpiDoubles);
      cubesByGroup.set(kpiInfo.groupRef, kpiEntry);
      // The WASM cube kernel also accepts a KPI plan with zero chart targets.
      if (wasm && kpiInfo.plan.canCoScan && !eligibleByPlan[kpiInfo.plan.coScanKey]) {
        eligibleByPlan[kpiInfo.plan.coScanKey] = [];
        planKeys.push(kpiInfo.plan.coScanKey);
      }
    }
  }

  if (cubesByGroup.size === 0) {
    cleanupAllBuild();
    return null;
  }

  // Refresh live WASM-backed views in case allocations or canPlanUseComplement() grew linear memory
  function refreshLiveViews() {
    if (baseRows && baseRows.handle && baseRows.handle.alive) {
      rowIndices = baseRows.handle.view;
    }
    cubesByGroup.forEach(function(ce) {
      if (ce.getSlotArr) ce.slotArr = ce.getSlotArr();
      if (ce.getSplitCodes) ce.splitCodes = ce.getSplitCodes();
    });
  }
  refreshLiveViews();

  // Build cubes in fused passes by planKey (WASM-SIMD first, JS fallback!)
  var kpiBuilt = false;
  var wColPtrs = [0, 0, 0, 0, 0, 0];
  var wCubePtrs = [0, 0, 0, 0, 0];
  var wSlotPtrs = [0, 0, 0, 0, 0];
  var wPlaneBytes = [0, 0, 0, 0, 0];

  function resolveFalconWasmCols(plan) {
    if (!wasm || !rowBinsHandle || !rowBinsHandle.alive || rowIdxPtr < 0) return -1;
    if (plan.avgNzFields.length > 0 || plan.sumFields.length > 6) return -1;
    var sf = plan.sumFields;
    for (var fi = 0; fi < sf.length; ++fi) {
      var col = getNumericColumn(sf[fi]);
      if (!col || col.hasNaN) return -1;
      var cp = wasm.ensureF64Ptr(col, n);
      if (cp < 0) return -1;
      wColPtrs[fi] = cp;
    }
    return sf.length;
  }

  for (var pki = 0; pki < planKeys.length; ++pki) {
    var pKey = planKeys[pki];
    var list = eligibleByPlan[pKey];
    var plan = list.length ? list[0].plan : kpiEntry.plan;
    var matchKpiEntry = (!kpiBuilt && kpiEntry && kpiEntry.plan.coScanKey === pKey) ? kpiEntry : null;
    var pos = 0;
    var usedFused = false;
    var wfLen = resolveFalconWasmCols(plan);
    var canWasmChunk = wfLen >= 0 && (!matchKpiEntry || (matchKpiEntry.cubeHandle && matchKpiEntry.cubeHandle.alive));
    if (canWasmChunk) {
      var allSPtrs = new Array(list.length);
      for (var wsi = 0; wsi < list.length; ++wsi) {
        var leW = list[wsi];
        if (!leW.cubeHandle || !leW.cubeHandle.alive) { canWasmChunk = false; break; }
        var liveSA = leW.getSlotArr ? leW.getSlotArr() : leW.slotArr;
        var sp = wasm.ensureU32Ptr(liveSA, n, leW.slotCache);
        if (sp < 0) { canWasmChunk = false; break; }
        allSPtrs[wsi] = sp;
      }
      if (canWasmChunk) {
        do {
          var wChunk = list.length - pos;
          if (wChunk > 5) wChunk = 5;
          for (var wc = 0; wc < wChunk; ++wc) {
            var we = list[pos + wc];
            wCubePtrs[wc] = we.cubeHandle.ptr;
            wSlotPtrs[wc] = allSPtrs[pos + wc];
            wPlaneBytes[wc] = we.slotCount * plan.stride * 8;
          }
          var kpiPtr = (pos === 0 && matchKpiEntry) ? matchKpiEntry.cubeHandle.ptr : 0;
          wasm.falconBuildCubes(
            wCubePtrs, wSlotPtrs, wPlaneBytes, wChunk, kpiPtr,
            plan.stride, plan.fastCountOff, plan.sumFieldOffs,
            wColPtrs, wfLen, rowBinsHandle.ptr, rowIdxPtr, baseCount
          );
          pos += wChunk;
        } while (pos < list.length);
        usedFused = true;
      }
    }

    if (!usedFused) {
      refreshLiveViews();
      var jsCanFused = plan.sumFields.length >= 1 && plan.sumFields.length <= 5;
      if (!jsCanFused) {
        for (var f0i = 0; f0i < list.length; ++f0i) fallbackEntries.push(list[f0i]);
      } else {
        while (pos < list.length) {
          var chunk = list.slice(pos, pos + 5);
          var ok = buildSharedCubesPass(chunk, (pos === 0 && matchKpiEntry) ? matchKpiEntry.cube : null, plan, getNumericColumn, rowIndices, rowBins, baseCount);
          if (!ok) {
            for (var fi = pos; fi < list.length; ++fi) {
              list[fi].cube.fill(0);
              fallbackEntries.push(list[fi]);
            }
            if (pos === 0 && matchKpiEntry) {
              matchKpiEntry.cube.fill(0);
              matchKpiEntry = null;
            }
            usedFused = false;
            break;
          }
          usedFused = true;
          pos += chunk.length;
        }
      }
    }

    if (usedFused) {
      if (matchKpiEntry) {
        kpiBuilt = true;
        if (plan.extraAvgOffs.length > 0 && plan.fastCountOff >= 0) {
          var kCubeLive = matchKpiEntry.cube;
          for (b = 0; b <= binCount; ++b) {
            var kv = kCubeLive[b * plan.stride + plan.fastCountOff];
            for (var ke = 0; ke < plan.extraAvgOffs.length; ++ke) kCubeLive[b * plan.stride + plan.extraAvgOffs[ke]] = kv;
          }
        }
      }
      if (plan.extraAvgOffs.length > 0 && plan.fastCountOff >= 0) {
        for (var li = 0; li < list.length; ++li) {
          var le = list[li];
          var leCube = le.cube;
          var cells = (binCount + 1) * le.slotCount;
          for (var ci = 0, cb = 0; ci < cells; ++ci, cb += plan.stride) {
            var lv = leCube[cb + plan.fastCountOff];
            for (var ee = 0; ee < plan.extraAvgOffs.length; ++ee) leCube[cb + plan.extraAvgOffs[ee]] = lv;
          }
        }
      }
    }
  }

  for (var fbi = 0; fbi < fallbackEntries.length; ++fbi) {
    var fe = fallbackEntries[fbi];
    var feWasmDone = false;
    if (fe.isSplitDense && fe.cubeHandle && fe.cubeHandle.alive) {
      var sdFLen = resolveFalconWasmCols(fe.plan);
      if (sdFLen >= 0) {
        var livePS = fe.getSlotArr ? fe.getSlotArr() : fe.slotArr;
        var liveSC = fe.getSplitCodes ? fe.getSplitCodes() : fe.splitCodes;
        var pPtr = wasm.ensureU32Ptr(livePS, n, fe.slotCache);
        var sPtr = pPtr >= 0 ? wasm.ensureU32Ptr(liveSC, n, fe.splitCache) : -1;
        if (pPtr >= 0 && sPtr >= 0) {
          wasm.falconBuildSplitCube(
            fe.cubeHandle.ptr, pPtr, sPtr, fe.splitStride, fe.slotCount * fe.plan.stride * 8,
            fe.plan.stride, fe.plan.fastCountOff, fe.plan.sumFieldOffs,
            wColPtrs, sdFLen, rowBinsHandle.ptr, rowIdxPtr, baseCount
          );
          if (fe.plan.extraAvgOffs.length > 0 && fe.plan.fastCountOff >= 0) {
            var feCube = fe.cube;
            var feCells = (binCount + 1) * fe.slotCount;
            for (var fci = 0, fcb = 0; fci < feCells; ++fci, fcb += fe.plan.stride) {
              var flv = feCube[fcb + fe.plan.fastCountOff];
              for (var fee = 0; fee < fe.plan.extraAvgOffs.length; ++fee) feCube[fcb + fe.plan.extraAvgOffs[fee]] = flv;
            }
          }
          feWasmDone = true;
        }
      }
    }
    if (!feWasmDone) {
      refreshLiveViews();
      accumulateRowsIntoCube(fe.cube, binCount, fe.slotCount, fe.plan.stride, fe.plan, getNumericColumn, fe.slotArr, fe.splitCodes, fe.splitStride, rowIndices, rowBins, baseCount);
    }
  }
  if (kpiEntry && !kpiBuilt) {
    refreshLiveViews();
    accumulateRowsIntoCube(kpiEntry.cube, binCount, 1, kpiEntry.plan.stride, kpiEntry.plan, getNumericColumn, null, null, 0, rowIndices, rowBins, baseCount);
  }

  // Populate prefixRowCounts for groups without OP_COUNT, and compute 1D prefix sums along bins!
  refreshLiveViews();
  cubesByGroup.forEach(function(ce) {
    if (ce.prefixRowCounts) {
      var prc = ce.prefixRowCounts;
      var sArr = ce.slotArr;
      var sCnt = ce.slotCount;
      if (ce.splitCodes) {
        var spC = ce.splitCodes;
        var spS = ce.splitStride;
        for (j = 0; j < baseCount; ++j) {
          row = rowIndices ? rowIndices[j] : j;
          prc[(rowBins[j] + 1) * sCnt + sArr[row] * spS + spC[row]] += 1;
        }
      } else {
        for (j = 0; j < baseCount; ++j) {
          row = rowIndices ? rowIndices[j] : j;
          prc[(rowBins[j] + 1) * sCnt + sArr[row]] += 1;
        }
      }
      prefixSumUint32(prc, binCount, sCnt);
    }
    if (wasm && ce.cubeHandle && ce.cubeHandle.alive) {
      wasm.falconPrefixSumF64(ce.cubeHandle.ptr, binCount, ce.slotCount * ce.plan.stride);
    } else {
      prefixSumCube(ce.cube, binCount, ce.slotCount * ce.plan.stride);
    }
  });

  // Free temporary rowBins handle immediately!
  cleanupTempBuild();

  var boundaryCap = Math.max(64, (baseCount >>> 6) + 64);
  var boundaryHandle = (mode === 'continuous' && wasm) ? wasm.allocU32(boundaryCap, function(vv) { boundaryBuf = vv; }) : null;
  var boundaryBuf = mode === 'continuous' ? (boundaryHandle ? boundaryHandle.view : new Uint32Array(boundaryCap)) : null;

  function ensureBoundaryCapacity(need, preserveLen) {
    if (boundaryHandle && boundaryHandle.alive) {
      if (boundaryHandle.length >= need) {
        boundaryBuf = boundaryHandle.view;
        return;
      }
      var nextCap = boundaryHandle.length;
      while (nextCap < need) nextCap <<= 1;
      var nextH = wasm.reallocU32(boundaryHandle, nextCap, preserveLen, function(vv) { boundaryBuf = vv; });
      if (nextH) {
        boundaryHandle = nextH;
        boundaryBuf = nextH.view;
        return;
      }
      var fallbackArr = new Uint32Array(nextCap);
      if (preserveLen > 0) fallbackArr.set(boundaryHandle.view.subarray(0, preserveLen));
      wasm.freeHandle(boundaryHandle);
      boundaryHandle = null;
      boundaryBuf = fallbackArr;
      return;
    }
    if (boundaryBuf.length >= need) return;
    var grown = new Uint32Array(need << 1);
    if (preserveLen > 0) grown.set(boundaryBuf.subarray(0, preserveLen));
    boundaryBuf = grown;
  }

  function resolveRangeQuery(queryKind, lo, hi) {
    var fullLo = 0, fullHi = 0, boundaryLen = 0;
    if (mode === 'discrete') {
      if (queryKind === 'exact') {
        var pos = isNumeric ? bisectLeftNumeric(sortedVals, binCount, lo) : bisectLeftString(sortedVals, binCount, lo);
        if (pos < binCount && sortedVals[pos] === lo) {
          fullLo = pos;
          fullHi = pos + 1;
        }
      } else {
        if (lo < hi) {
          fullLo = isNumeric ? bisectLeftNumeric(sortedVals, binCount, lo) : bisectLeftString(sortedVals, binCount, lo);
          fullHi = isNumeric ? bisectLeftNumeric(sortedVals, binCount, hi) : bisectLeftString(sortedVals, binCount, hi);
          if (fullHi < fullLo) fullHi = fullLo;
        }
      }
      return { boundaryLen: 0, fullHi: fullHi, fullLo: fullLo };
    }

    // Continuous mode
    var liveRawVals = getRawVals ? getRawVals() : rawVals;
    var liveBinRows = (binRowsHandle && binRowsHandle.alive) ? binRowsHandle.view : binRows;
    if (queryKind === 'exact') {
      var eb;
      if (useArithBins) {
        if (lo < arithOrigin) eb = 0;
        else if (lo >= arithLimit) eb = binCount - 1;
        else {
          eb = 1 + (((lo - arithOrigin) * arithScale) | 0);
          if (eb > binCount - 2) eb = binCount - 2;
          else if (eb < 1) eb = 1;
        }
      } else {
        eb = findContinuousBin(splitters, splitters.length, lo);
      }
      if (eb < binCount && binMin[eb] <= lo && binMax[eb] >= lo) {
        var eStart = binOffsets[eb], eEnd = binOffsets[eb + 1];
        ensureBoundaryCapacity(eEnd - eStart, 0);
        liveRawVals = getRawVals ? getRawVals() : rawVals;
        liveBinRows = (binRowsHandle && binRowsHandle.alive) ? binRowsHandle.view : binRows;
        for (var ei = eStart; ei < eEnd; ++ei) {
          var er = liveBinRows[ei];
          if (liveRawVals[er] === lo) boundaryBuf[boundaryLen++] = er;
        }
      }
      return { boundaryLen: boundaryLen, fullHi: 0, fullLo: 0 };
    }

    if (!(lo < hi)) {
      return { boundaryLen: 0, fullHi: 0, fullLo: 0 };
    }

    var rawPtrQ = (wasm && binRowsHandle && binRowsHandle.alive && boundaryHandle && boundaryHandle.alive && rawCol)
      ? wasm.ensureF64Ptr(rawCol, n)
      : -1;
    var firstFull = -1, lastFull = -1;
    var pStart, pEnd, pi, pr, pv;
    for (b = 0; b < binCount; ++b) {
      var bLo = binMin[b], bHi = binMax[b];
      if (bLo > bHi) continue; // empty bin
      if (bHi < lo) continue;
      if (bLo >= hi) break;
      if (bLo >= lo && bHi < hi) {
        if (firstFull < 0) firstFull = b;
        lastFull = b;
      } else {
        pStart = binOffsets[b];
        pEnd = binOffsets[b + 1];
        var need = boundaryLen + (pEnd - pStart);
        ensureBoundaryCapacity(need, boundaryLen);
        if (rawPtrQ >= 0 && boundaryHandle && boundaryHandle.alive) {
          boundaryLen += wasm.falconFilterBinF64(rawPtrQ, binRowsHandle.ptr, pStart, pEnd, lo, hi, boundaryHandle.ptr + (boundaryLen << 2));
        } else {
          liveRawVals = getRawVals ? getRawVals() : rawVals;
          liveBinRows = (binRowsHandle && binRowsHandle.alive) ? binRowsHandle.view : binRows;
          for (pi = pStart; pi < pEnd; ++pi) {
            pr = liveBinRows[pi];
            pv = liveRawVals[pr];
            if (pv >= lo && pv < hi) {
              boundaryBuf[boundaryLen++] = pr;
            }
          }
        }
      }
    }
    if (firstFull >= 0) {
      fullLo = firstFull;
      fullHi = lastFull + 1;
    }
    return { boundaryLen: boundaryLen, fullHi: fullHi, fullLo: fullLo };
  }

  function applyPrefixToEntry(ce, targetBuffers, fullLo, fullHi) {
    var data = targetBuffers.data;
    var stride = ce.plan.stride;
    var slotCount = ce.slotCount;
    var rowStride = slotCount * stride;
    var k;
    if (fullHi > fullLo) {
      if (slotCount === 1 && prefixTotalCount[fullHi] - prefixTotalCount[fullLo] <= 0) {
        data.fill(0, 0, stride);
        return;
      }
      var oLo = fullLo * rowStride;
      var oHi = fullHi * rowStride;
      if (wasm && ce.cubeHandle && ce.cubeHandle.alive && targetBuffers._wasmHandle && targetBuffers._wasmHandle.alive) {
        wasm.falconSliceSubF64(ce.cubeHandle.ptr, oLo << 3, oHi << 3, targetBuffers._wasmHandle.ptr, rowStride);
        data = targetBuffers.data;
      } else {
        var cube = ce.cube;
        for (k = 0; k < rowStride; ++k) {
          data[k] = cube[oHi + k] - cube[oLo + k];
        }
      }
      var cOff = ce.plan.countOffset;
      if (cOff >= 0) {
        for (var s = 0, base = 0; s < slotCount; ++s, base += stride) {
          if (data[base + cOff] <= 0) {
            for (k = 0; k < stride; ++k) data[base + k] = 0;
          }
        }
      } else if (ce.prefixRowCounts) {
        var prc = ce.prefixRowCounts;
        var cLo = fullLo * slotCount, cHi = fullHi * slotCount;
        for (var s2 = 0, base2 = 0; s2 < slotCount; ++s2, base2 += stride) {
          if (prc[cHi + s2] - prc[cLo + s2] <= 0) {
            for (k = 0; k < stride; ++k) data[base2 + k] = 0;
          }
        }
      }
    } else {
      data.fill(0, 0, rowStride);
    }
  }

  function applyQueryBatch(queryKind, lo, hi, targetInfos, kpiInfoArg) {
    var resolved = resolveRangeQuery(queryKind, lo, hi);
    var fullLo = resolved.fullLo;
    var fullHi = resolved.fullHi;
    var bLen = resolved.boundaryLen;
    var appliedCount = 0;

    // Group boundary work by planKey for co-scan!
    var bndByPlan = bLen > 0 ? Object.create(null) : null;
    var bndPlanKeys = bLen > 0 ? [] : null;
    var bndFallback = bLen > 0 ? [] : null;
    var kpiBndEntry = null;
    var i, info, ce;

    for (i = 0; i < targetInfos.length; ++i) {
      info = targetInfos[i];
      ce = cubesByGroup.get(info.groupRef);
      if (!ce) continue;
      info.ensureBuffers();
      applyPrefixToEntry(ce, info.buffers, fullLo, fullHi);
      if (bLen > 0) {
        if (!ce.isSplitDense && ce.plan.canCoScan) {
          var pk = ce.plan.coScanKey;
          if (!bndByPlan[pk]) {
            bndByPlan[pk] = [];
            bndPlanKeys.push(pk);
          }
          bndByPlan[pk].push(info);
        } else {
          bndFallback.push(info);
        }
      } else {
        info.commit(false);
      }
      appliedCount += 1;
    }

    var kpiApplied = false;
    if (kpiInfoArg && kpiEntry && kpiInfoArg.groupRef === kpiEntry.groupRef) {
      kpiInfoArg.ensureBuffers();
      applyPrefixToEntry(kpiEntry, kpiInfoArg.buffers, fullLo, fullHi);
      if (bLen > 0) {
        kpiBndEntry = kpiInfoArg;
      } else {
        kpiInfoArg.commit(false);
      }
      kpiApplied = true;
    }

    if (bLen > 0) {
      var liveBnd = (boundaryHandle && boundaryHandle.alive) ? boundaryHandle.view : boundaryBuf;
      var bndH = (wasm && boundaryHandle && boundaryHandle.alive) ? boundaryHandle : null;
      var kpiDone = false;
      for (i = 0; i < bndPlanKeys.length; ++i) {
        var bKey = bndPlanKeys[i];
        var bList = bndByPlan[bKey];
        for (var bri = 0; bri < bList.length; ++bri) {
          if (bList[bri].getSlotArr) bList[bri].slotArr = bList[bri].getSlotArr();
        }
        var matchKpi = (!kpiDone && kpiBndEntry && kpiBndEntry.plan.coScanKey === bKey) ? kpiBndEntry : null;
        if (bList.length >= 2 || matchKpi) {
          reduceMultiGroupsIndexed(bList, matchKpi ? matchKpi.buffers : null, bList[0].plan, getNumericColumn, liveBnd, bLen, 1, wasm, bndH);
          if (matchKpi) { matchKpi.commit(false); kpiDone = true; }
        } else {
          reduceGroupedIndexed(bList[0].buffers, bList[0].plan, getNumericColumn, bList[0].slotArr, liveBnd, bLen, 1, bList[0].slotCount, wasm, bndH, bList[0].slotCache, n);
        }
        for (var bi = 0; bi < bList.length; ++bi) {
          bList[bi].commit(false);
        }
      }
      for (i = 0; i < bndFallback.length; ++i) {
        var bf = bndFallback[i];
        var bfSlots = bf.getSlotArr ? bf.getSlotArr() : bf.slotArr;
        if (bf.isSplitDense) {
          var bfSplits = bf.getSplitCodes ? bf.getSplitCodes() : bf.splitCodes;
          reduceSplitDenseIndexed(bf.buffers, bf.plan, getNumericColumn, bfSlots, bfSplits, bf.splitStride, liveBnd, bLen, 1, bf.slotCount, wasm, bndH, bf.slotCache, bf.splitCache, n);
        } else {
          reduceGroupedIndexed(bf.buffers, bf.plan, getNumericColumn, bfSlots, liveBnd, bLen, 1, bf.slotCount, wasm, bndH, bf.slotCache, n);
        }
        bf.commit(false);
      }
      if (kpiBndEntry && !kpiDone) {
        reduceScalarIndexed(kpiBndEntry.buffers, kpiBndEntry.plan, getNumericColumn, liveBnd, bLen, 1, bndH);
        kpiBndEntry.commit(false);
      }
    }

    return {
      appliedCount: appliedCount,
      kpiApplied: kpiApplied,
      totalCount: (fullHi > fullLo ? prefixTotalCount[fullHi] - prefixTotalCount[fullLo] : 0) + bLen
    };
  }

  function applyQuerySingle(queryKind, lo, hi, info) {
    var ce = cubesByGroup.get(info.groupRef);
    if (!ce) return false;
    var resolved = resolveRangeQuery(queryKind, lo, hi);
    info.ensureBuffers();
    applyPrefixToEntry(ce, info.buffers, resolved.fullLo, resolved.fullHi);
    if (resolved.boundaryLen > 0) {
      var liveBndS = (boundaryHandle && boundaryHandle.alive) ? boundaryHandle.view : boundaryBuf;
      var bndHS = (wasm && boundaryHandle && boundaryHandle.alive) ? boundaryHandle : null;
      if (ce.slotCount === 1 && !info.slotArr) {
        reduceScalarIndexed(info.buffers, ce.plan, getNumericColumn, liveBndS, resolved.boundaryLen, 1, bndHS);
      } else if (ce.splitCodes) {
        var liveSingleSlots = ce.getSlotArr ? ce.getSlotArr() : ce.slotArr;
        var liveSingleSplits = ce.getSplitCodes ? ce.getSplitCodes() : ce.splitCodes;
        reduceSplitDenseIndexed(info.buffers, ce.plan, getNumericColumn, liveSingleSlots, liveSingleSplits, ce.splitStride, liveBndS, resolved.boundaryLen, 1, ce.slotCount, wasm, bndHS, ce.slotCache, ce.splitCache, n);
      } else {
        var liveSlots = ce.getSlotArr ? ce.getSlotArr() : ce.slotArr;
        reduceGroupedIndexed(info.buffers, ce.plan, getNumericColumn, liveSlots, liveBndS, resolved.boundaryLen, 1, ce.slotCount, wasm, bndHS, ce.slotCache, n);
      }
    }
    return true;
  }

  function queryCount(queryKind, lo, hi) {
    var resolved = resolveRangeQuery(queryKind, lo, hi);
    return (resolved.fullHi > resolved.fullLo ? prefixTotalCount[resolved.fullHi] - prefixTotalCount[resolved.fullLo] : 0) + resolved.boundaryLen;
  }

  function dispose() {
    if (wasm) {
      cubesByGroup.forEach(function(ce) {
        if (ce.cubeHandle) {
          wasm.freeHandle(ce.cubeHandle);
          ce.cubeHandle = null;
        }
      });
      if (binRowsHandle) {
        wasm.freeHandle(binRowsHandle);
        binRowsHandle = null;
      }
      if (boundaryHandle) {
        wasm.freeHandle(boundaryHandle);
        boundaryHandle = null;
      }
    }
    cubesByGroup.clear();
    binRows = null;
    boundaryBuf = null;
  }

  return {
    applyQueryBatch: applyQueryBatch,
    applyQuerySingle: applyQuerySingle,
    dispose: dispose,
    hasGroup: function(groupRef) { return cubesByGroup.has(groupRef); },
    mode: mode,
    queryCount: queryCount
  };
}
