// https://github.com/smartdataHQ/crossfilter v3.3.4 Copyright 2026 Mike Bostock
(function (global, factory) {
  typeof exports === 'object' && typeof module !== 'undefined' ? module.exports = factory() :
  typeof define === 'function' && define.amd ? define(factory) :
  (global = typeof globalThis !== 'undefined' ? globalThis : global || self, global.crossfilter = factory());
})(this, (function () { 'use strict';

  var array8 = arrayUntyped,
      array16 = arrayUntyped,
      array32 = arrayUntyped,
      arrayLengthen = arrayLengthenUntyped,
      arrayWiden = arrayWidenUntyped;
  if (typeof Uint8Array !== "undefined") {
    array8 = function(n) { return new Uint8Array(n); };
    array16 = function(n) { return new Uint16Array(n); };
    array32 = function(n) { return new Uint32Array(n); };

    arrayLengthen = function(array, length) {
      if (array.length >= length) return array;
      var copy = new array.constructor(length);
      copy.set(array);
      return copy;
    };

    arrayWiden = function(array, width) {
      var copy;
      switch (width) {
        case 16: copy = array16(array.length); break;
        case 32: copy = array32(array.length); break;
        default: throw new Error("invalid array width!");
      }
      copy.set(array);
      return copy;
    };
  }

  function arrayUntyped(n) {
    var array = new Array(n), i = -1;
    while (++i < n) array[i] = 0;
    return array;
  }

  function arrayLengthenUntyped(array, length) {
    var n = array.length;
    while (n < length) array[n++] = 0;
    return array;
  }

  function arrayWidenUntyped(array, width) {
    if (width > 32) throw new Error("invalid array width!");
    return array;
  }

  // Candidate spacing only. Callers verify every value before using the dense layout.
  function numericStep(range, maxSpan) {
    if (range <= maxSpan && Number.isInteger(range)) return 1;
    if (range <= maxSpan * 86400000 && range % 86400000 === 0) return 86400000;
    if (range <= maxSpan * 3600000 && range % 3600000 === 0) return 3600000;
    if (range <= maxSpan * 60000 && range % 60000 === 0) return 60000;
    if (range <= maxSpan * 1000 && range % 1000 === 0) return 1000;
    return 0;
  }

  var xfilterArray = {
    array8: array8,
    array16: array16,
    array32: array32,
    arrayLengthen: arrayLengthen,
    arrayWiden: arrayWiden
  };

  const filterExact = (bisect, value) => {
    return function(values) {
      var n = values.length;
      return [bisect.left(values, value, 0, n), bisect.right(values, value, 0, n)];
    };
  };

  const filterRange = (bisect, range) => {
    var min = range[0],
        max = range[1];
    return function(values) {
      var n = values.length;
      return [bisect.left(values, min, 0, n), bisect.left(values, max, 0, n)];
    };
  };

  const filterAll = values => {
    return [0, values.length];
  };

  var xfilterFilter = {
    filterExact,
    filterRange,
    filterAll
  };

  // Compact 1-bit-per-row per-dimension filter bitset store.
  // Convention: bit 1 = row INCLUDED by this dimension, bit 0 = row EXCLUDED.
  // Trailing bits beyond `length` are always 0.
  // Unfiltered dimensions are not present in `active` (0 memory traffic, O(1) clear).

  function popcount32(x) {
    x = x - ((x >>> 1) & 0x55555555);
    x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
    return Math.imul((x + (x >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
  }

  function tailMaskFor(n) {
    var rem = n & 31;
    return rem === 0 ? 0xffffffff : (0xffffffff >>> (32 - rem));
  }

  function ensureWordCapacity(arr, neededWords) {
    if (arr && arr.length >= neededWords) {
      return arr;
    }
    var cap = arr && arr.length ? arr.length : 2;
    while (cap < neededWords) cap <<= 1;
    var next = new Uint32Array(cap);
    if (arr) next.set(arr);
    return next;
  }

  function fillBitsOnes(bits, n) {
    var fullWords = n >>> 5;
    if (fullWords > 0) {
      bits.fill(0xffffffff, 0, fullWords);
    }
    var rem = n & 31;
    if (rem > 0) {
      bits[fullWords] = 0xffffffff >>> (32 - rem);
    }
  }

  function setBitsOnesRange(bits, startRow, endRow) {
    if (startRow >= endRow) return;
    var startWord = startRow >>> 5;
    var startBit = startRow & 31;
    var lastRow = endRow - 1;
    var endWord = lastRow >>> 5;
    var endBit = lastRow & 31;
    var keepLowMask = startBit === 0 ? 0 : (0xffffffff >>> (32 - startBit));

    if (startWord === endWord) {
      var span = endBit - startBit + 1;
      var mask = span === 32 ? 0xffffffff : (((0xffffffff >>> (32 - span)) << startBit) >>> 0);
      bits[startWord] = ((bits[startWord] & keepLowMask) | mask) >>> 0;
      return;
    }

    if (startBit > 0) {
      bits[startWord] = ((bits[startWord] & keepLowMask) | ((0xffffffff << startBit) >>> 0)) >>> 0;
      startWord += 1;
    }
    if (startWord < endWord) {
      bits.fill(0xffffffff, startWord, endWord);
    }
    var endMask = endBit === 31 ? 0xffffffff : (0xffffffff >>> (31 - endBit));
    bits[endWord] = endMask >>> 0;
  }

  function extractClz1(b0, wordCount, out) {
    var count = 0, j, w, base, lsb;
    for (j = 0; j < wordCount; ++j) {
      w = b0[j];
      if (w === 0) continue;
      base = j << 5;
      while (w !== 0) {
        lsb = w & -w;
        out[count++] = base + (31 - Math.clz32(lsb));
        w ^= lsb;
      }
    }
    return count;
  }

  function extractClz2(b0, b1, wordCount, out) {
    var count = 0, j, w, base, lsb;
    for (j = 0; j < wordCount; ++j) {
      w = b0[j] & b1[j];
      if (w === 0) continue;
      base = j << 5;
      while (w !== 0) {
        lsb = w & -w;
        out[count++] = base + (31 - Math.clz32(lsb));
        w ^= lsb;
      }
    }
    return count;
  }

  function extractClz3(b0, b1, b2, wordCount, out) {
    var count = 0, j, w, base, lsb;
    for (j = 0; j < wordCount; ++j) {
      w = b0[j] & b1[j] & b2[j];
      if (w === 0) continue;
      base = j << 5;
      while (w !== 0) {
        lsb = w & -w;
        out[count++] = base + (31 - Math.clz32(lsb));
        w ^= lsb;
      }
    }
    return count;
  }

  function extractClzN(bitsets, bitsetCount, wordCount, out) {
    var count = 0, j, k, w, base, lsb;
    var b0 = bitsets[0];
    for (j = 0; j < wordCount; ++j) {
      w = b0[j];
      for (k = 1; w !== 0 && k < bitsetCount; ++k) {
        w &= bitsets[k][j];
      }
      if (w === 0) continue;
      base = j << 5;
      while (w !== 0) {
        lsb = w & -w;
        out[count++] = base + (31 - Math.clz32(lsb));
        w ^= lsb;
      }
    }
    return count;
  }

  function extractExclClz1(b0, wordCount, tailMask, out) {
    var count = 0, last = wordCount - 1, j, w, base, lsb;
    if (last < 0) return 0;
    for (j = 0; j < last; ++j) {
      w = (~b0[j]) | 0;
      if (w === 0) continue;
      base = j << 5;
      while (w !== 0) {
        lsb = w & -w;
        out[count++] = base + (31 - Math.clz32(lsb));
        w ^= lsb;
      }
    }
    w = (~b0[last]) & tailMask;
    if (w !== 0) {
      base = last << 5;
      while (w !== 0) {
        lsb = w & -w;
        out[count++] = base + (31 - Math.clz32(lsb));
        w ^= lsb;
      }
    }
    return count;
  }

  function extractExclClz2(b0, b1, wordCount, tailMask, out) {
    var count = 0, last = wordCount - 1, j, w, base, lsb;
    if (last < 0) return 0;
    for (j = 0; j < last; ++j) {
      w = (~(b0[j] & b1[j])) | 0;
      if (w === 0) continue;
      base = j << 5;
      while (w !== 0) {
        lsb = w & -w;
        out[count++] = base + (31 - Math.clz32(lsb));
        w ^= lsb;
      }
    }
    w = (~(b0[last] & b1[last])) & tailMask;
    if (w !== 0) {
      base = last << 5;
      while (w !== 0) {
        lsb = w & -w;
        out[count++] = base + (31 - Math.clz32(lsb));
        w ^= lsb;
      }
    }
    return count;
  }

  function extractExclClz3(b0, b1, b2, wordCount, tailMask, out) {
    var count = 0, last = wordCount - 1, j, w, base, lsb;
    if (last < 0) return 0;
    for (j = 0; j < last; ++j) {
      w = (~(b0[j] & b1[j] & b2[j])) | 0;
      if (w === 0) continue;
      base = j << 5;
      while (w !== 0) {
        lsb = w & -w;
        out[count++] = base + (31 - Math.clz32(lsb));
        w ^= lsb;
      }
    }
    w = (~(b0[last] & b1[last] & b2[last])) & tailMask;
    if (w !== 0) {
      base = last << 5;
      while (w !== 0) {
        lsb = w & -w;
        out[count++] = base + (31 - Math.clz32(lsb));
        w ^= lsb;
      }
    }
    return count;
  }

  function extractExclClzN(bitsets, bitsetCount, wordCount, tailMask, out) {
    var count = 0, last = wordCount - 1, j, k, w, base, lsb;
    if (last < 0) return 0;
    var b0 = bitsets[0];
    for (j = 0; j < wordCount; ++j) {
      w = b0[j];
      for (k = 1; w !== 0 && k < bitsetCount; ++k) {
        w &= bitsets[k][j];
      }
      w = j === last ? ((~w) & tailMask) : ((~w) | 0);
      if (w === 0) continue;
      base = j << 5;
      while (w !== 0) {
        lsb = w & -w;
        out[count++] = base + (31 - Math.clz32(lsb));
        w ^= lsb;
      }
    }
    return count;
  }

  function countPop1(b0, wordCount) {
    var total = 0, j, w;
    for (j = 0; j < wordCount; ++j) {
      w = b0[j];
      if (w !== 0) total += popcount32(w);
    }
    return total;
  }

  function countPop2(b0, b1, wordCount) {
    var total = 0, j, w;
    for (j = 0; j < wordCount; ++j) {
      w = b0[j] & b1[j];
      if (w !== 0) total += popcount32(w);
    }
    return total;
  }

  function countPop3(b0, b1, b2, wordCount) {
    var total = 0, j, w;
    for (j = 0; j < wordCount; ++j) {
      w = b0[j] & b1[j] & b2[j];
      if (w !== 0) total += popcount32(w);
    }
    return total;
  }

  function countPopN(bitsets, bitsetCount, wordCount) {
    var total = 0, j, k, w;
    var b0 = bitsets[0];
    for (j = 0; j < wordCount; ++j) {
      w = b0[j];
      for (k = 1; w !== 0 && k < bitsetCount; ++k) {
        w &= bitsets[k][j];
      }
      if (w !== 0) total += popcount32(w);
    }
    return total;
  }

  // Fast 32-unrolled word builders (bit 1 = matches filter / included)

  function packExactWord(codes, base, target) {
    var word = 0;
    if (codes[base] === target) word |= 1;
    if (codes[base + 1] === target) word |= 2;
    if (codes[base + 2] === target) word |= 4;
    if (codes[base + 3] === target) word |= 8;
    if (codes[base + 4] === target) word |= 16;
    if (codes[base + 5] === target) word |= 32;
    if (codes[base + 6] === target) word |= 64;
    if (codes[base + 7] === target) word |= 128;
    if (codes[base + 8] === target) word |= 256;
    if (codes[base + 9] === target) word |= 512;
    if (codes[base + 10] === target) word |= 1024;
    if (codes[base + 11] === target) word |= 2048;
    if (codes[base + 12] === target) word |= 4096;
    if (codes[base + 13] === target) word |= 8192;
    if (codes[base + 14] === target) word |= 16384;
    if (codes[base + 15] === target) word |= 32768;
    if (codes[base + 16] === target) word |= 65536;
    if (codes[base + 17] === target) word |= 131072;
    if (codes[base + 18] === target) word |= 262144;
    if (codes[base + 19] === target) word |= 524288;
    if (codes[base + 20] === target) word |= 1048576;
    if (codes[base + 21] === target) word |= 2097152;
    if (codes[base + 22] === target) word |= 4194304;
    if (codes[base + 23] === target) word |= 8388608;
    if (codes[base + 24] === target) word |= 16777216;
    if (codes[base + 25] === target) word |= 33554432;
    if (codes[base + 26] === target) word |= 67108864;
    if (codes[base + 27] === target) word |= 134217728;
    if (codes[base + 28] === target) word |= 268435456;
    if (codes[base + 29] === target) word |= 536870912;
    if (codes[base + 30] === target) word |= 1073741824;
    if (codes[base + 31] === target) word |= -2147483648;
    return word >>> 0;
  }

  function packMarkedWord(codes, base, marks, markVersion) {
    var word = 0;
    if (marks[codes[base]] === markVersion) word |= 1;
    if (marks[codes[base + 1]] === markVersion) word |= 2;
    if (marks[codes[base + 2]] === markVersion) word |= 4;
    if (marks[codes[base + 3]] === markVersion) word |= 8;
    if (marks[codes[base + 4]] === markVersion) word |= 16;
    if (marks[codes[base + 5]] === markVersion) word |= 32;
    if (marks[codes[base + 6]] === markVersion) word |= 64;
    if (marks[codes[base + 7]] === markVersion) word |= 128;
    if (marks[codes[base + 8]] === markVersion) word |= 256;
    if (marks[codes[base + 9]] === markVersion) word |= 512;
    if (marks[codes[base + 10]] === markVersion) word |= 1024;
    if (marks[codes[base + 11]] === markVersion) word |= 2048;
    if (marks[codes[base + 12]] === markVersion) word |= 4096;
    if (marks[codes[base + 13]] === markVersion) word |= 8192;
    if (marks[codes[base + 14]] === markVersion) word |= 16384;
    if (marks[codes[base + 15]] === markVersion) word |= 32768;
    if (marks[codes[base + 16]] === markVersion) word |= 65536;
    if (marks[codes[base + 17]] === markVersion) word |= 131072;
    if (marks[codes[base + 18]] === markVersion) word |= 262144;
    if (marks[codes[base + 19]] === markVersion) word |= 524288;
    if (marks[codes[base + 20]] === markVersion) word |= 1048576;
    if (marks[codes[base + 21]] === markVersion) word |= 2097152;
    if (marks[codes[base + 22]] === markVersion) word |= 4194304;
    if (marks[codes[base + 23]] === markVersion) word |= 8388608;
    if (marks[codes[base + 24]] === markVersion) word |= 16777216;
    if (marks[codes[base + 25]] === markVersion) word |= 33554432;
    if (marks[codes[base + 26]] === markVersion) word |= 67108864;
    if (marks[codes[base + 27]] === markVersion) word |= 134217728;
    if (marks[codes[base + 28]] === markVersion) word |= 268435456;
    if (marks[codes[base + 29]] === markVersion) word |= 536870912;
    if (marks[codes[base + 30]] === markVersion) word |= 1073741824;
    if (marks[codes[base + 31]] === markVersion) word |= -2147483648;
    return word >>> 0;
  }

  function packRangeWord(vals, base, lo, hi) {
    var word = 0, v;
    v = vals[base]; if (v >= lo && v < hi) word |= 1;
    v = vals[base + 1]; if (v >= lo && v < hi) word |= 2;
    v = vals[base + 2]; if (v >= lo && v < hi) word |= 4;
    v = vals[base + 3]; if (v >= lo && v < hi) word |= 8;
    v = vals[base + 4]; if (v >= lo && v < hi) word |= 16;
    v = vals[base + 5]; if (v >= lo && v < hi) word |= 32;
    v = vals[base + 6]; if (v >= lo && v < hi) word |= 64;
    v = vals[base + 7]; if (v >= lo && v < hi) word |= 128;
    v = vals[base + 8]; if (v >= lo && v < hi) word |= 256;
    v = vals[base + 9]; if (v >= lo && v < hi) word |= 512;
    v = vals[base + 10]; if (v >= lo && v < hi) word |= 1024;
    v = vals[base + 11]; if (v >= lo && v < hi) word |= 2048;
    v = vals[base + 12]; if (v >= lo && v < hi) word |= 4096;
    v = vals[base + 13]; if (v >= lo && v < hi) word |= 8192;
    v = vals[base + 14]; if (v >= lo && v < hi) word |= 16384;
    v = vals[base + 15]; if (v >= lo && v < hi) word |= 32768;
    v = vals[base + 16]; if (v >= lo && v < hi) word |= 65536;
    v = vals[base + 17]; if (v >= lo && v < hi) word |= 131072;
    v = vals[base + 18]; if (v >= lo && v < hi) word |= 262144;
    v = vals[base + 19]; if (v >= lo && v < hi) word |= 524288;
    v = vals[base + 20]; if (v >= lo && v < hi) word |= 1048576;
    v = vals[base + 21]; if (v >= lo && v < hi) word |= 2097152;
    v = vals[base + 22]; if (v >= lo && v < hi) word |= 4194304;
    v = vals[base + 23]; if (v >= lo && v < hi) word |= 8388608;
    v = vals[base + 24]; if (v >= lo && v < hi) word |= 16777216;
    v = vals[base + 25]; if (v >= lo && v < hi) word |= 33554432;
    v = vals[base + 26]; if (v >= lo && v < hi) word |= 67108864;
    v = vals[base + 27]; if (v >= lo && v < hi) word |= 134217728;
    v = vals[base + 28]; if (v >= lo && v < hi) word |= 268435456;
    v = vals[base + 29]; if (v >= lo && v < hi) word |= 536870912;
    v = vals[base + 30]; if (v >= lo && v < hi) word |= 1073741824;
    v = vals[base + 31]; if (v >= lo && v < hi) word |= -2147483648;
    return word >>> 0;
  }

  function packSetWord(vals, base, valSet) {
    var word = 0, b;
    for (b = 0; b < 32; ++b) {
      if (valSet.has(vals[base + b])) word |= (1 << b);
    }
    return word >>> 0;
  }

  function createFilterBitsetStore(getWasmEngine, getExistingWasmEngine) {
    var length = 0;
    var wordCount = 0;
    var active = [];
    var nextId = 0;
    var freeIds = [];
    var dirtyCount = 0;
    var scratchBitsets = [];
    var scratchWasmPtrs = [];

    function ensureSlotBitset(slot, neededWords) {
      var req = neededWords < 2 ? 2 : neededWords;
      var wasm = getWasmEngine ? getWasmEngine() : null;
      if (wasm) {
        if (slot._wasmHandle && slot._wasmHandle.alive && slot.bitset && slot.bitset.length >= req) {
          return slot.bitset;
        }
        var nextCap = slot.bitset && slot.bitset.length ? slot.bitset.length : 2;
        while (nextCap < req) nextCap <<= 1;
        var onRef = function(v) { slot.bitset = v; };
        if (slot._wasmHandle && slot._wasmHandle.alive) {
          var grownH = wasm.reallocU32(slot._wasmHandle, nextCap, slot.bitset ? slot.bitset.length : 0, onRef);
          if (grownH) {
            slot._wasmHandle = grownH;
            slot.bitset = grownH.view;
            return slot.bitset;
          }
        } else {
          var oldBits = slot.bitset;
          var freshH = wasm.allocU32(nextCap, onRef);
          if (freshH) {
            if (oldBits) {
              var copyLen = oldBits.length < nextCap ? oldBits.length : nextCap;
              freshH.view.set(oldBits.subarray(0, copyLen));
            }
            slot._wasmHandle = freshH;
            slot.bitset = freshH.view;
            return slot.bitset;
          }
        }
      }
      slot.bitset = ensureWordCapacity(slot.bitset, req);
      return slot.bitset;
    }

    function allocSlot() {
      var id = freeIds.length ? freeIds.pop() : nextId++;
      return {
        _wasmHandle: null,
        active: false,
        bitset: null,
        bitsetDirty: false,
        id: id,
        materialize: null
      };
    }

    function freeSlot(slot) {
      deactivate(slot);
      if (slot._wasmHandle) {
        var wasm = getExistingWasmEngine
          ? getExistingWasmEngine()
          : (getWasmEngine ? getWasmEngine() : null);
        if (wasm) wasm.freeHandle(slot._wasmHandle);
        slot._wasmHandle = null;
      }
      slot.bitset = null;
      slot.materialize = null;
      freeIds.push(slot.id);
    }

    function markDirty(slot) {
      if (!slot.active) {
        slot.active = true;
        active.push(slot);
      }
      if (!slot.bitsetDirty) {
        slot.bitsetDirty = true;
        dirtyCount += 1;
      }
    }

    function clearDirty(slot) {
      if (slot.bitsetDirty) {
        slot.bitsetDirty = false;
        dirtyCount -= 1;
      }
    }

    function ensureMaterialized(ignoreSlot) {
      if (dirtyCount === 0) return;
      for (var i = active.length - 1; i >= 0; --i) {
        var s = active[i];
        if (s.bitsetDirty && s !== ignoreSlot) {
          s.bitsetDirty = false;
          dirtyCount -= 1;
          if (s.materialize) {
            s.materialize();
          }
        }
      }
    }

    function ensureSlotMaterialized(slot) {
      if (slot.bitsetDirty) {
        slot.bitsetDirty = false;
        dirtyCount -= 1;
        if (slot.materialize) {
          slot.materialize();
        }
      }
    }

    function activateForOverwrite(slot) {
      clearDirty(slot);
      ensureSlotBitset(slot, wordCount);
      if (!slot.active) {
        slot.active = true;
        active.push(slot);
      }
      return slot.bitset;
    }

    function activateAllOnes(slot) {
      clearDirty(slot);
      ensureSlotBitset(slot, wordCount);
      if (wordCount > 0) {
        fillBitsOnes(slot.bitset, length);
      }
      if (!slot.active) {
        slot.active = true;
        active.push(slot);
      }
      return slot.bitset;
    }

    function deactivate(slot) {
      clearDirty(slot);
      if (!slot.active) return;
      slot.active = false;
      var idx = active.indexOf(slot);
      if (idx >= 0) {
        active.splice(idx, 1);
      }
    }

    function lengthen(newN) {
      ensureMaterialized(null);
      var oldN = length;
      var newWordCount = (newN + 31) >>> 5;
      var i, slot;
      for (i = 0; i < active.length; ++i) {
        slot = active[i];
        ensureSlotBitset(slot, newWordCount);
        if (newN > oldN) {
          setBitsOnesRange(slot.bitset, oldN, newN);
        }
      }
      length = newN;
      wordCount = newWordCount;
    }

    function compact(reIndex, newN, removedSentinel) {
      ensureMaterialized(null);
      var oldN = length;
      var oldWordCount = wordCount;
      var newWordCount = (newN + 31) >>> 5;
      var aIdx, slot, bits, fi, outW, outBit, outWord;

      for (aIdx = 0; aIdx < active.length; ++aIdx) {
        slot = active[aIdx];
        bits = slot.bitset;
        if (!bits) continue;
        outW = 0;
        outBit = 0;
        outWord = 0;
        for (fi = 0; fi < oldN; ++fi) {
          if (reIndex[fi] === removedSentinel) continue;
          if (bits[fi >>> 5] & (1 << (fi & 31))) {
            outWord |= (1 << outBit);
          }
          if (++outBit === 32) {
            bits[outW++] = outWord >>> 0;
            outBit = 0;
            outWord = 0;
          }
        }
        if (outBit > 0) {
          bits[outW++] = outWord >>> 0;
        }
        if (outW < oldWordCount) {
          bits.fill(0, outW, oldWordCount);
        }
      }
      length = newN;
      wordCount = newWordCount;
    }

    function collectOtherBitsets(ignoreSlot) {
      var count = 0, i, s;
      for (i = 0; i < active.length; ++i) {
        s = active[i];
        if (s === ignoreSlot) continue;
        scratchBitsets[count++] = s.bitset;
      }
      return count;
    }

    function collectOtherBitsetPtrs(ignoreSlot) {
      var count = 0, i, s;
      for (i = 0; i < active.length; ++i) {
        s = active[i];
        if (s === ignoreSlot) continue;
        ensureSlotBitset(s, wordCount);
        if (!s._wasmHandle || !s._wasmHandle.alive) return -1;
        scratchWasmPtrs[count++] = s._wasmHandle.ptr;
      }
      return count;
    }

    // Returns -1 if no active filters apply (all rows active), otherwise number of active rows written to out.
    function extractActive(out, ignoreSlot, outHandle) {
      ensureMaterialized(ignoreSlot);
      var activeLen = active.length;
      if (activeLen === 0) return -1;
      var wasm = getWasmEngine ? getWasmEngine() : null;
      if (wasm && wordCount > 0 && outHandle && outHandle.alive) {
        var pCount = collectOtherBitsetPtrs(ignoreSlot);
        if (pCount === 0) return -1;
        if (pCount > 0) {
          var outPtr = outHandle.ptr;
          if (pCount === 1) return wasm.extractActive1(scratchWasmPtrs[0], wordCount, outPtr);
          if (pCount === 2) return wasm.extractActive2(scratchWasmPtrs[0], scratchWasmPtrs[1], wordCount, outPtr);
          if (pCount === 3) return wasm.extractActive3(scratchWasmPtrs[0], scratchWasmPtrs[1], scratchWasmPtrs[2], wordCount, outPtr);
          var wRes = wasm.extractActiveN(scratchWasmPtrs, pCount, wordCount, outPtr);
          if (wRes >= 0) return wRes;
        }
      }
      if (ignoreSlot == null) {
        if (wordCount === 0) return 0;
        if (activeLen === 1) return extractClz1(active[0].bitset, wordCount, out);
        if (activeLen === 2) return extractClz2(active[0].bitset, active[1].bitset, wordCount, out);
        if (activeLen === 3) return extractClz3(active[0].bitset, active[1].bitset, active[2].bitset, wordCount, out);
        var k = collectOtherBitsets(null);
        return extractClzN(scratchBitsets, k, wordCount, out);
      }
      var otherCount = collectOtherBitsets(ignoreSlot);
      if (otherCount === 0) return -1;
      if (wordCount === 0) return 0;
      if (otherCount === 1) return extractClz1(scratchBitsets[0], wordCount, out);
      if (otherCount === 2) return extractClz2(scratchBitsets[0], scratchBitsets[1], wordCount, out);
      if (otherCount === 3) return extractClz3(scratchBitsets[0], scratchBitsets[1], scratchBitsets[2], wordCount, out);
      return extractClzN(scratchBitsets, otherCount, wordCount, out);
    }

    // A small page need not allocate or fill a row index for the entire dataset.
    function activePage(skip, limit, reverse) {
      ensureMaterialized(null);
      if (!active.length) return null;
      var rows = [];
      for (var w = reverse ? wordCount - 1 : 0; w >= 0 && w < wordCount; w += reverse ? -1 : 1) {
        var bits = active[0].bitset[w];
        for (var i = 1; bits && i < active.length; ++i) bits &= active[i].bitset[w];
        if (!bits) continue;
        if (skip) {
          var count = popcount32(bits);
          if (skip >= count) {
            skip -= count;
            continue;
          }
        }
        while (bits) {
          var bit = 31 - Math.clz32(reverse ? bits : bits & -bits);
          bits ^= 1 << bit;
          if (skip) --skip;
          else rows.push(w * 32 + bit);
          if (rows.length === limit) return rows;
        }
      }
      return rows;
    }

    // Writes excluded row indices to `out` and returns excluded count (0 if no active filters).
    function extractExcluded(out, ignoreSlot, outHandle) {
      ensureMaterialized(ignoreSlot);
      var activeLen = active.length;
      if (activeLen === 0 || wordCount === 0) return 0;
      var tMask = tailMaskFor(length);
      var wasm = getWasmEngine ? getWasmEngine() : null;
      if (wasm && outHandle && outHandle.alive) {
        var pCount = collectOtherBitsetPtrs(ignoreSlot);
        if (pCount === 0) return 0;
        if (pCount > 0) {
          var outPtr = outHandle.ptr;
          if (pCount === 1) return wasm.extractExcl1(scratchWasmPtrs[0], wordCount, tMask, outPtr);
          if (pCount === 2) return wasm.extractExcl2(scratchWasmPtrs[0], scratchWasmPtrs[1], wordCount, tMask, outPtr);
          if (pCount === 3) return wasm.extractExcl3(scratchWasmPtrs[0], scratchWasmPtrs[1], scratchWasmPtrs[2], wordCount, tMask, outPtr);
          var wRes = wasm.extractExclN(scratchWasmPtrs, pCount, wordCount, tMask, outPtr);
          if (wRes >= 0) return wRes;
        }
      }
      if (ignoreSlot == null) {
        if (activeLen === 1) return extractExclClz1(active[0].bitset, wordCount, tMask, out);
        if (activeLen === 2) return extractExclClz2(active[0].bitset, active[1].bitset, wordCount, tMask, out);
        if (activeLen === 3) return extractExclClz3(active[0].bitset, active[1].bitset, active[2].bitset, wordCount, tMask, out);
        var k = collectOtherBitsets(null);
        return extractExclClzN(scratchBitsets, k, wordCount, tMask, out);
      }
      var otherCount = collectOtherBitsets(ignoreSlot);
      if (otherCount === 0) return 0;
      if (otherCount === 1) return extractExclClz1(scratchBitsets[0], wordCount, tMask, out);
      if (otherCount === 2) return extractExclClz2(scratchBitsets[0], scratchBitsets[1], wordCount, tMask, out);
      if (otherCount === 3) return extractExclClz3(scratchBitsets[0], scratchBitsets[1], scratchBitsets[2], wordCount, tMask, out);
      return extractExclClzN(scratchBitsets, otherCount, wordCount, tMask, out);
    }

    function countActive(ignoreSlot) {
      ensureMaterialized(ignoreSlot);
      var activeLen = active.length;
      if (activeLen === 0) return length;
      if (wordCount === 0) return 0;
      var wasm = getWasmEngine ? getWasmEngine() : null;
      if (wasm) {
        var pCount = collectOtherBitsetPtrs(ignoreSlot);
        if (pCount === 0) return length;
        if (pCount > 0) {
          if (pCount === 1) return wasm.countPop1(scratchWasmPtrs[0], wordCount);
          if (pCount === 2) return wasm.countPop2(scratchWasmPtrs[0], scratchWasmPtrs[1], wordCount);
          if (pCount === 3) return wasm.countPop3(scratchWasmPtrs[0], scratchWasmPtrs[1], scratchWasmPtrs[2], wordCount);
          var wRes = wasm.countPopN(scratchWasmPtrs, pCount, wordCount);
          if (wRes >= 0) return wRes;
        }
      }
      if (ignoreSlot == null) {
        if (activeLen === 1) return countPop1(active[0].bitset, wordCount);
        if (activeLen === 2) return countPop2(active[0].bitset, active[1].bitset, wordCount);
        if (activeLen === 3) return countPop3(active[0].bitset, active[1].bitset, active[2].bitset, wordCount);
        var k = collectOtherBitsets(null);
        return countPopN(scratchBitsets, k, wordCount);
      }
      var otherCount = collectOtherBitsets(ignoreSlot);
      if (otherCount === 0) return length;
      if (otherCount === 1) return countPop1(scratchBitsets[0], wordCount);
      if (otherCount === 2) return countPop2(scratchBitsets[0], scratchBitsets[1], wordCount);
      if (otherCount === 3) return countPop3(scratchBitsets[0], scratchBitsets[1], scratchBitsets[2], wordCount);
      return countPopN(scratchBitsets, otherCount, wordCount);
    }

    function isActive(row) {
      if (dirtyCount > 0) ensureMaterialized(null);
      var activeLen = active.length;
      if (activeLen === 0) return true;
      var w = row >>> 5;
      var bit = 1 << (row & 31);
      if (activeLen === 1) return (active[0].bitset[w] & bit) !== 0;
      if (activeLen === 2) return ((active[0].bitset[w] & active[1].bitset[w]) & bit) !== 0;
      for (var i = 0; i < activeLen; ++i) {
        if (!(active[i].bitset[w] & bit)) return false;
      }
      return true;
    }

    function isActiveExcept(row, selfSlot) {
      if (dirtyCount > 0) ensureMaterialized(selfSlot);
      var activeLen = active.length;
      if (activeLen === 0) return true;
      var w = row >>> 5;
      var bit = 1 << (row & 31);
      if (activeLen === 1) {
        return active[0] === selfSlot ? true : (active[0].bitset[w] & bit) !== 0;
      }
      for (var i = 0; i < activeLen; ++i) {
        var s = active[i];
        if (s === selfSlot) continue;
        if (!(s.bitset[w] & bit)) return false;
      }
      return true;
    }

    function isOnlyExcludedBy(row, excludedSlot) {
      if (excludedSlot == null) return isActive(row);
      if (dirtyCount > 0) ensureMaterialized(null);
      if (!excludedSlot.active) return false;
      var w = row >>> 5;
      var bit = 1 << (row & 31);
      if (excludedSlot.bitset[w] & bit) return false;
      var activeLen = active.length;
      if (activeLen === 1) return true;
      for (var i = 0; i < activeLen; ++i) {
        var s = active[i];
        if (s === excludedSlot) continue;
        if (!(s.bitset[w] & bit)) return false;
      }
      return true;
    }

    function isOnlyExcludedByExcept(row, selfSlot, excludedSlot) {
      if (excludedSlot == null) return isActiveExcept(row, selfSlot);
      if (dirtyCount > 0) ensureMaterialized(selfSlot);
      if (!excludedSlot.active) return false;
      var w = row >>> 5;
      var bit = 1 << (row & 31);
      if (excludedSlot.bitset[w] & bit) return false;
      var activeLen = active.length;
      for (var i = 0; i < activeLen; ++i) {
        var s = active[i];
        if (s === selfSlot || s === excludedSlot) continue;
        if (!(s.bitset[w] & bit)) return false;
      }
      return true;
    }

    function isActiveIgnoring(row, ignoreIdMap) {
      if (dirtyCount > 0) ensureMaterialized(null);
      var activeLen = active.length;
      if (activeLen === 0) return true;
      var w = row >>> 5;
      var bit = 1 << (row & 31);
      for (var i = 0; i < activeLen; ++i) {
        var s = active[i];
        if (ignoreIdMap && ignoreIdMap[s.id]) continue;
        if (!(s.bitset[w] & bit)) return false;
      }
      return true;
    }

    function isSlotExcluded(slot, row) {
      if (!slot.active) return false;
      ensureSlotMaterialized(slot);
      if (!slot.active) return false;
      return (slot.bitset[row >>> 5] & (1 << (row & 31))) === 0;
    }

    function setSlotIncluded(slot, row) {
      if (!slot.active) return;
      ensureSlotMaterialized(slot);
      if (!slot.active) return;
      slot.bitset[row >>> 5] |= (1 << (row & 31));
    }

    function setSlotExcluded(slot, row) {
      if (slot.active) {
        ensureSlotMaterialized(slot);
      }
      if (!slot.active) {
        activateAllOnes(slot);
      }
      slot.bitset[row >>> 5] &= ~(1 << (row & 31));
    }

    function toggleSlotRow(slot, row) {
      if (slot.active) {
        ensureSlotMaterialized(slot);
      }
      if (!slot.active) {
        activateAllOnes(slot);
      }
      slot.bitset[row >>> 5] ^= (1 << (row & 31));
    }

    function slotHasAnyExcluded(slot) {
      if (!slot.active || length === 0) return false;
      ensureSlotMaterialized(slot);
      if (!slot.active) return false;
      return countPop1(slot.bitset, wordCount) < length;
    }

    // Clear filter on `slot` and optionally extract added (previously excluded) rows.
    function clearSlotWithDeltas(slot, added, useScratch) {
      if (!slot.active) return 0;
      ensureSlotMaterialized(slot);
      if (!slot.active) return 0;
      var bits = slot.bitset;
      var tMask = tailMaskFor(length);
      var last = wordCount - 1;
      var count = 0, j, w, base, lsb;
      if (last >= 0) {
        for (j = 0; j < last; ++j) {
          w = (~bits[j]) | 0;
          if (w === 0) continue;
          base = j << 5;
          while (w !== 0) {
            lsb = w & -w;
            if (useScratch) added[count++] = base + (31 - Math.clz32(lsb));
            else added.push(base + (31 - Math.clz32(lsb)));
            w ^= lsb;
          }
        }
        w = (~bits[last]) & tMask;
        if (w !== 0) {
          base = last << 5;
          while (w !== 0) {
            lsb = w & -w;
            if (useScratch) added[count++] = base + (31 - Math.clz32(lsb));
            else added.push(base + (31 - Math.clz32(lsb)));
            w ^= lsb;
          }
        }
      }
      deactivate(slot);
      return useScratch ? count : added.length;
    }

    // Fast overwrite writers (no deltas required).
    // mode: 0=allZero, 1=exactCode(argA), 2=markedCodes(argA=marks, argB=markVersion),
    //       3=numExact(argA), 4=numRange(argA=lo, argB=hi), 5=numSet(argA=Set)
    function writePredicateNoDelta(slot, mode, source, argA, argB, sourceCache) {
      var bits = activateForOverwrite(slot);
      var n = length;
      var fullWords = n >>> 5;
      var w, base, word, i, b, v;
      var matchedCount = 0;

      if (mode === 0) {
        if (wordCount > 0) bits.fill(0, 0, wordCount);
        return 0;
      }

      var wasm = getWasmEngine ? getWasmEngine() : null;
      if (wasm && n > 0 && slot._wasmHandle && slot._wasmHandle.alive) {
        var bitsPtr = slot._wasmHandle.ptr;
        if (mode === 1) {
          var cPtr1 = wasm.ensureU32Ptr(source, n, sourceCache);
          if (cPtr1 >= 0) {
            wasm.packExactU32(cPtr1, bitsPtr, n, argA);
            return -1;
          }
        } else if (mode === 2) {
          var cPtr2 = wasm.ensureU32Ptr(source, n, sourceCache);
          if (cPtr2 >= 0) {
            var maxCodes = (sourceCache && sourceCache.codeToValue) ? sourceCache.codeToValue.length : argA.length;
            if (maxCodes <= 128) {
              wasm.packBitmask128U32(cPtr2, argA, argB, bitsPtr, n);
              return -1;
            }
            var mPtr2 = wasm.ensureMarksPtr(argA);
            if (mPtr2 >= 0) {
              wasm.packMarkedU32(cPtr2, mPtr2, argB, bitsPtr, n);
              return -1;
            }
          }
        } else if (mode === 3 && sourceCache) {
          var vPtr3 = wasm.ensureF64Ptr(sourceCache, n);
          if (vPtr3 >= 0) {
            return wasm.packExactF64(vPtr3, bitsPtr, n, argA);
          }
        } else if (mode === 4 && sourceCache) {
          var vPtr4 = wasm.ensureF64Ptr(sourceCache, n);
          if (vPtr4 >= 0) {
            return wasm.packRangeF64(vPtr4, bitsPtr, n, argA, argB);
          }
        }
        // Refresh bits in case ensure* grew memory before falling back to JS
        bits = slot.bitset;
      }

      // Allocating a bitset can detach the source view before a JS fallback.
      if (sourceCache && sourceCache._wasmHandle && sourceCache._wasmHandle.alive) {
        source = sourceCache._wasmHandle.view;
      }
      if (mode === 1) {
        for (w = 0, base = 0; w < fullWords; ++w, base += 32) {
          bits[w] = packExactWord(source, base, argA);
        }
        if (base < n) {
          word = 0;
          for (i = base, b = 0; i < n; ++i, ++b) {
            if (source[i] === argA) word |= (1 << b);
          }
          bits[fullWords] = word >>> 0;
        }
        return -1;
      }

      if (mode === 2) {
        for (w = 0, base = 0; w < fullWords; ++w, base += 32) {
          bits[w] = packMarkedWord(source, base, argA, argB);
        }
        if (base < n) {
          word = 0;
          for (i = base, b = 0; i < n; ++i, ++b) {
            if (argA[source[i]] === argB) word |= (1 << b);
          }
          bits[fullWords] = word >>> 0;
        }
        return -1;
      }

      if (mode === 3) {
        for (w = 0, base = 0; w < fullWords; ++w, base += 32) {
          word = packExactWord(source, base, argA);
          bits[w] = word;
          if (word !== 0) matchedCount += popcount32(word);
        }
        if (base < n) {
          word = 0;
          for (i = base, b = 0; i < n; ++i, ++b) {
            if (source[i] === argA) word |= (1 << b);
          }
          word = word >>> 0;
          bits[fullWords] = word;
          if (word !== 0) matchedCount += popcount32(word);
        }
        return matchedCount;
      }

      if (mode === 4) {
        for (w = 0, base = 0; w < fullWords; ++w, base += 32) {
          word = packRangeWord(source, base, argA, argB);
          bits[w] = word;
          if (word !== 0) matchedCount += popcount32(word);
        }
        if (base < n) {
          word = 0;
          for (i = base, b = 0; i < n; ++i, ++b) {
            v = source[i];
            if (v >= argA && v < argB) word |= (1 << b);
          }
          word = word >>> 0;
          bits[fullWords] = word;
          if (word !== 0) matchedCount += popcount32(word);
        }
        return matchedCount;
      }

      // mode === 5: Set membership
      for (w = 0, base = 0; w < fullWords; ++w, base += 32) {
        word = packSetWord(source, base, argA);
        bits[w] = word;
        if (word !== 0) matchedCount += popcount32(word);
      }
      if (base < n) {
        word = 0;
        for (i = base, b = 0; i < n; ++i, ++b) {
          if (argA.has(source[i])) word |= (1 << b);
        }
        word = word >>> 0;
        bits[fullWords] = word;
        if (word !== 0) matchedCount += popcount32(word);
      }
      return matchedCount;
    }

    // Word-level XOR delta writer with optional bailout!
    function writePredicateWithDeltas(slot, mode, source, argA, argB, added, removed, useScratch, canBail, bailLimit, sourceCache) {
      if (slot.active) ensureSlotMaterialized(slot);
      var hadMask = slot.active;
      var bits = activateForOverwrite(slot);
      if (sourceCache && sourceCache._wasmHandle && sourceCache._wasmHandle.alive) {
        source = sourceCache._wasmHandle.view;
      }
      var n = length;
      var fullWords = n >>> 5;
      var tMask = tailMaskFor(n);
      var addedCount = 0;
      var removedCount = 0;
      var matchedCount = 0;
      var bailed = false;
      var w, base, newWord, oldWord, diff, addBits, remBits, lsb, i, b, v;
      var countMatches = mode >= 3;

      for (w = 0, base = 0; w < wordCount; ++w, base += 32) {
        if (w < fullWords) {
          if (mode === 0) newWord = 0;
          else if (mode === 1 || mode === 3) newWord = packExactWord(source, base, argA);
          else if (mode === 2) newWord = packMarkedWord(source, base, argA, argB);
          else if (mode === 4) newWord = packRangeWord(source, base, argA, argB);
          else newWord = packSetWord(source, base, argA);
          oldWord = hadMask ? bits[w] : 0xffffffff;
        } else {
          newWord = 0;
          if (mode === 1 || mode === 3) {
            for (i = base, b = 0; i < n; ++i, ++b) if (source[i] === argA) newWord |= (1 << b);
          } else if (mode === 2) {
            for (i = base, b = 0; i < n; ++i, ++b) if (argA[source[i]] === argB) newWord |= (1 << b);
          } else if (mode === 4) {
            for (i = base, b = 0; i < n; ++i, ++b) { v = source[i]; if (v >= argA && v < argB) newWord |= (1 << b); }
          } else if (mode === 5) {
            for (i = base, b = 0; i < n; ++i, ++b) if (argA.has(source[i])) newWord |= (1 << b);
          }
          newWord = newWord >>> 0;
          oldWord = hadMask ? bits[w] : tMask;
        }

        bits[w] = newWord;
        if (countMatches && newWord !== 0) {
          matchedCount += popcount32(newWord);
        }

        if (bailed) continue;

        diff = (oldWord ^ newWord) >>> 0;
        if (diff === 0) continue;

        addBits = diff & newWord;
        if (addBits !== 0) {
          while (addBits !== 0) {
            lsb = addBits & -addBits;
            if (useScratch) added[addedCount++] = base + (31 - Math.clz32(lsb));
            else { added.push(base + (31 - Math.clz32(lsb))); ++addedCount; }
            addBits ^= lsb;
          }
        }

        remBits = diff & oldWord;
        if (remBits !== 0) {
          while (remBits !== 0) {
            lsb = remBits & -remBits;
            if (useScratch) removed[removedCount++] = base + (31 - Math.clz32(lsb));
            else { removed.push(base + (31 - Math.clz32(lsb))); ++removedCount; }
            remBits ^= lsb;
          }
        }

        if (canBail && addedCount + removedCount > bailLimit) {
          bailed = true;
        }
      }

      return {
        addedCount: addedCount,
        bailed: bailed,
        matchedCount: countMatches ? matchedCount : -1,
        removedCount: removedCount
      };
    }

    return {
      activateAllOnes: activateAllOnes,
      activateForOverwrite: activateForOverwrite,
      active: active,
      activePage: activePage,
      allocSlot: allocSlot,
      clearDirty: clearDirty,
      clearSlotWithDeltas: clearSlotWithDeltas,
      compact: compact,
      countActive: countActive,
      deactivate: deactivate,
      ensureMaterialized: ensureMaterialized,
      ensureSlotMaterialized: ensureSlotMaterialized,
      extractActive: extractActive,
      extractExcluded: extractExcluded,
      freeSlot: freeSlot,
      hasAnyActive: function() { return active.length > 0; },
      hasOtherActive: function(selfSlot) {
        return active.length > (selfSlot && selfSlot.active ? 1 : 0);
      },
      isActive: isActive,
      isActiveExcept: isActiveExcept,
      isActiveIgnoring: isActiveIgnoring,
      isOnlyExcludedBy: isOnlyExcludedBy,
      isOnlyExcludedByExcept: isOnlyExcludedByExcept,
      isSlotExcluded: isSlotExcluded,
      lengthen: lengthen,
      markDirty: markDirty,
      setSlotExcluded: setSlotExcluded,
      setSlotIncluded: setSlotIncluded,
      slotHasAnyExcluded: slotHasAnyExcluded,
      toggleSlotRow: toggleSlotRow,
      writePredicateNoDelta: writePredicateNoDelta,
      writePredicateWithDeltas: writePredicateWithDeltas
    };
  }

  var OP_COUNT = 0;
  var OP_SUM = 1;
  var OP_AVG = 2;
  var OP_AVG_NON_ZERO = 3;
  var OP_RATIO = 4;

  function compileMetricPlan(metricSpec) {
    var count = metricSpec.length;
    var ops = new Uint8Array(count);
    var ids = new Array(count);
    var fields = new Array(count);
    var denominators = new Array(count);
    var hidden = new Uint8Array(count);
    var primOff = new Int32Array(count);
    var secOff = new Int32Array(count);
    var sumOffByField = Object.create(null);
    var avgCountOffByField = Object.create(null);
    var sumFields = [];
    var sumFieldOffs = [];
    var sumFieldAvgOffs = [];
    var avgNzFields = [];
    var avgNzPrimOffs = [];
    var avgNzSecOffs = [];
    var countOffset = -1;
    var firstCountIndex = -1;
    var stride = 0;
    var i, metric, op, field, denom, off, idx;

    primOff.fill(-1);
    secOff.fill(-1);

    // Always reserve slot 0 for row count whenever any OP_COUNT metric exists in the plan.
    // This guarantees the contiguous (count=0, sums=1..k) layout required by WASM f64x2 SIMD,
    // specialized unrolled group loops, and KPI/group co-scan key sharing.
    for (i = 0; i < count; ++i) {
      op = metricSpec[i].op;
      if (op === 'count' || (op !== 'sum' && op !== 'avg' && op !== 'avgNonZero' && op !== 'ratio')) {
        countOffset = 0;
        stride = 1;
        break;
      }
    }

    function ensureSumField(fieldName) {
      if (sumOffByField[fieldName] !== undefined) {
        return sumOffByField[fieldName];
      }
      var assigned = stride++;
      sumOffByField[fieldName] = assigned;
      sumFields.push(fieldName);
      sumFieldOffs.push(assigned);
      sumFieldAvgOffs.push(-1);
      return assigned;
    }

    for (i = 0; i < count; ++i) {
      metric = metricSpec[i];
      ids[i] = metric.id;
      field = metric.field || null;
      denom = metric.denominator || null;
      fields[i] = field;
      denominators[i] = denom;
      hidden[i] = metric.hidden ? 1 : 0;
      switch (metric.op) {
        case 'count':
          op = OP_COUNT;
          if (firstCountIndex < 0) firstCountIndex = i;
          if (countOffset < 0) countOffset = stride++;
          primOff[i] = countOffset;
          break;
        case 'sum':
          op = OP_SUM;
          if (field) {
            primOff[i] = ensureSumField(field);
          }
          break;
        case 'avg':
          op = OP_AVG;
          if (field) {
            primOff[i] = ensureSumField(field);
            if (avgCountOffByField[field] !== undefined) {
              secOff[i] = avgCountOffByField[field];
            } else {
              off = stride++;
              avgCountOffByField[field] = off;
              secOff[i] = off;
              idx = sumFields.indexOf(field);
              if (idx >= 0) sumFieldAvgOffs[idx] = off;
            }
          }
          break;
        case 'avgNonZero':
          op = OP_AVG_NON_ZERO;
          if (field) {
            primOff[i] = stride++;
            secOff[i] = stride++;
            avgNzFields.push(field);
            avgNzPrimOffs.push(primOff[i]);
            avgNzSecOffs.push(secOff[i]);
          }
          break;
        case 'ratio':
          op = OP_RATIO;
          if (field) {
            primOff[i] = ensureSumField(field);
          }
          if (denom) {
            secOff[i] = ensureSumField(denom);
          }
          break;
        default:
          op = OP_COUNT;
          if (firstCountIndex < 0) firstCountIndex = i;
          if (countOffset < 0) countOffset = stride++;
          primOff[i] = countOffset;
      }
      ops[i] = op;
    }

    if (stride === 0) stride = 1;

    // Collect all unique avgCountOffs and unique referenced numeric fields
    var avgCountOffs = [];
    var allUniqueFields = [];
    var seenFields = Object.create(null);
    for (i = 0; i < sumFields.length; ++i) {
      if (!seenFields[sumFields[i]]) {
        seenFields[sumFields[i]] = true;
        allUniqueFields.push(sumFields[i]);
      }
      if (sumFieldAvgOffs[i] >= 0) {
        avgCountOffs.push(sumFieldAvgOffs[i]);
      }
    }
    for (i = 0; i < avgNzFields.length; ++i) {
      if (!seenFields[avgNzFields[i]]) {
        seenFields[avgNzFields[i]] = true;
        allUniqueFields.push(avgNzFields[i]);
      }
    }

    // Primary row-count slot used by fast finite kernels (either OP_COUNT or first OP_AVG secOff)
    var fastCountOff = countOffset >= 0 ? countOffset : (avgCountOffs.length > 0 ? avgCountOffs[0] : -1);
    var fastCountField = null;
    if (countOffset < 0 && fastCountOff >= 0) {
      for (i = 0; i < sumFields.length; ++i) {
        if (sumFieldAvgOffs[i] === fastCountOff) {
          fastCountField = sumFields[i];
          break;
        }
      }
    }
    var extraAvgOffs = [];
    for (i = 0; i < avgCountOffs.length; ++i) {
      if (avgCountOffs[i] !== fastCountOff) {
        extraAvgOffs.push(avgCountOffs[i]);
      }
    }

    // Co-scan eligibility: no avgNonZero, 0..6 unique sum fields
    var canCoScan = avgNzFields.length === 0 && sumFields.length <= 6;
    var coScanKey = null;
    if (canCoScan) {
      coScanKey = stride + '|' + fastCountOff + '|' + sumFields.join(',') + '|' + sumFieldOffs.join(',') + '|' + extraAvgOffs.join(',');
    }

    return {
      allUniqueFields: allUniqueFields,
      avgCountOffs: avgCountOffs,
      avgNzFields: avgNzFields,
      avgNzPrimOffs: avgNzPrimOffs,
      avgNzSecOffs: avgNzSecOffs,
      canCoScan: canCoScan,
      coScanKey: coScanKey,
      count: count,
      countOffset: countOffset,
      denominators: denominators,
      extraAvgOffs: extraAvgOffs,
      fastCountField: fastCountField,
      fastCountOff: fastCountOff,
      fields: fields,
      firstCountIndex: firstCountIndex,
      hidden: hidden,
      ids: ids,
      ops: ops,
      primOff: primOff,
      secOff: secOff,
      spec: metricSpec,
      stride: stride,
      sumFieldAvgOffs: sumFieldAvgOffs,
      sumFieldOffs: sumFieldOffs,
      sumFields: sumFields
    };
  }

  function ensureMetricBuffers(buffers, plan, required, preserve, wasmEngine) {
    var stride = plan.stride;
    var nextCap, nextData, copyLen;

    if (wasmEngine) {
      if (
        buffers
        && buffers.stride === stride
        && buffers.capacity >= required
        && buffers._wasmHandle
        && buffers._wasmHandle.alive
        && buffers.data.buffer === wasmEngine.memory.buffer
      ) {
        return buffers;
      }
      if (buffers && buffers.stride === stride && buffers.capacity > 0) {
        nextCap = buffers.capacity;
        while (nextCap < required) {
          nextCap = nextCap < 65536 ? nextCap * 2 : required;
        }
      } else {
        nextCap = required < 64 ? 64 : required;
      }
      var outBuf = {
        _wasmHandle: null,
        capacity: nextCap,
        data: null,
        stride: stride
      };
      var onRef = function(v) { outBuf.data = v; };
      var nextH;
      if (buffers && buffers._wasmHandle && buffers._wasmHandle.alive) {
        copyLen = (preserve && buffers.stride === stride && buffers.capacity > 0) ? buffers.capacity * stride : 0;
        nextH = wasmEngine.reallocF64(buffers._wasmHandle, nextCap * stride, copyLen, onRef);
      } else {
        nextH = wasmEngine.allocF64(nextCap * stride, onRef);
        if (nextH && preserve && buffers && buffers.stride === stride && buffers.capacity > 0) {
          copyLen = buffers.capacity * stride;
          nextH.view.set(buffers.data.subarray(0, copyLen));
        }
      }
      if (nextH) {
        outBuf._wasmHandle = nextH;
        outBuf.data = nextH.view;
        return outBuf;
      }
    }

    if (buffers && buffers.stride === stride && buffers.capacity >= required) {
      return buffers;
    }

    if (buffers && buffers.stride === stride && buffers.capacity > 0) {
      nextCap = buffers.capacity;
      while (nextCap < required) {
        nextCap = nextCap < 65536 ? nextCap * 2 : required;
      }
    } else {
      nextCap = required < 64 ? 64 : required;
    }

    nextData = new Float64Array(nextCap * stride);
    if (preserve && buffers && buffers.stride === stride && buffers.capacity > 0) {
      copyLen = buffers.capacity * stride;
      nextData.set(buffers.data.subarray(0, copyLen));
    }

    return {
      _wasmHandle: null,
      capacity: nextCap,
      data: nextData,
      stride: stride
    };
  }

  function freeMetricBuffers(buffers, wasmEngine) {
    if (buffers && buffers._wasmHandle && wasmEngine) {
      wasmEngine.freeHandle(buffers._wasmHandle);
      buffers._wasmHandle = null;
    }
  }

  function zeroMetricBuffers(buffers, slotCount) {
    if (slotCount > 0) {
      buffers.data.fill(0, 0, slotCount * buffers.stride);
    }
  }

  function zeroMetricBuffersRange(buffers, startSlot, endSlot) {
    if (endSlot > startSlot) {
      buffers.data.fill(0, startSlot * buffers.stride, endSlot * buffers.stride);
    }
  }

  function canPlanUseComplement(plan, getNumericColumn) {
    var fields = plan.allUniqueFields;
    for (var i = 0; i < fields.length; ++i) {
      var col = getNumericColumn(fields[i]);
      if (col && col.hasExtreme) {
        return false;
      }
    }
    return true;
  }

  function getExactCountOffset(plan, getNumericColumn) {
    if (plan.countOffset >= 0) return plan.countOffset;
    if (plan.fastCountOff >= 0 && plan.fastCountField) {
      var col = getNumericColumn(plan.fastCountField);
      if (col && !col.hasNaN) return plan.fastCountOff;
    }
    return -1;
  }

  function mirrorExtraAvgCounts(data, stride, slotCount, srcOff, extraAvgOffs) {
    var extraLen = extraAvgOffs.length;
    if (!extraLen || srcOff < 0 || slotCount <= 0) return;
    var s, base, val, e;
    if (extraLen === 1) {
      var e0 = extraAvgOffs[0];
      for (s = 0, base = 0; s < slotCount; ++s, base += stride) {
        data[base + e0] = data[base + srcOff];
      }
      return;
    }
    for (s = 0, base = 0; s < slotCount; ++s, base += stride) {
      val = data[base + srcOff];
      for (e = 0; e < extraLen; ++e) {
        data[base + extraAvgOffs[e]] = val;
      }
    }
  }

  // ============================================================================
  // Single-group interleaved AoS leaf kernels (CONTIGUOUS range startRow..endRow-1)
  // ============================================================================

  function aoCountRange(data, stride, cOff, groupIds, startRow, endRow) {
    for (var i = startRow; i < endRow; ++i) data[groupIds[i] * stride + cOff] += 1;
  }

  function ao1Range(data, stride, cOff, o0, groupIds, v0, startRow, endRow) {
    var i, o;
    if (cOff >= 0) {
      for (i = startRow; i < endRow; ++i) {
        o = groupIds[i] * stride;
        data[o + cOff] += 1;
        data[o + o0] += v0[i];
      }
    } else if (stride === 1 && o0 === 0) {
      for (i = startRow; i < endRow; ++i) data[groupIds[i]] += v0[i];
    } else {
      for (i = startRow; i < endRow; ++i) data[groupIds[i] * stride + o0] += v0[i];
    }
  }

  function ao2Range(data, stride, cOff, o0, o1, groupIds, v0, v1, startRow, endRow) {
    var i, o;
    if (cOff >= 0) {
      for (i = startRow; i < endRow; ++i) {
        o = groupIds[i] * stride;
        data[o + cOff] += 1;
        data[o + o0] += v0[i];
        data[o + o1] += v1[i];
      }
    } else {
      for (i = startRow; i < endRow; ++i) {
        o = groupIds[i] * stride;
        data[o + o0] += v0[i];
        data[o + o1] += v1[i];
      }
    }
  }

  function ao3Range(data, stride, cOff, o0, o1, o2, groupIds, v0, v1, v2, startRow, endRow) {
    var i, o;
    if (cOff >= 0) {
      for (i = startRow; i < endRow; ++i) {
        o = groupIds[i] * stride;
        data[o + cOff] += 1;
        data[o + o0] += v0[i];
        data[o + o1] += v1[i];
        data[o + o2] += v2[i];
      }
    } else {
      for (i = startRow; i < endRow; ++i) {
        o = groupIds[i] * stride;
        data[o + o0] += v0[i];
        data[o + o1] += v1[i];
        data[o + o2] += v2[i];
      }
    }
  }

  function ao4Range(data, stride, cOff, o0, o1, o2, o3, groupIds, v0, v1, v2, v3, startRow, endRow) {
    var i, o;
    if (cOff >= 0) {
      for (i = startRow; i < endRow; ++i) {
        o = groupIds[i] * stride;
        data[o + cOff] += 1;
        data[o + o0] += v0[i];
        data[o + o1] += v1[i];
        data[o + o2] += v2[i];
        data[o + o3] += v3[i];
      }
    } else {
      for (i = startRow; i < endRow; ++i) {
        o = groupIds[i] * stride;
        data[o + o0] += v0[i];
        data[o + o1] += v1[i];
        data[o + o2] += v2[i];
        data[o + o3] += v3[i];
      }
    }
  }

  function ao5Range(data, stride, cOff, o0, o1, o2, o3, o4, groupIds, v0, v1, v2, v3, v4, startRow, endRow) {
    var i, o;
    if (cOff >= 0) {
      for (i = startRow; i < endRow; ++i) {
        o = groupIds[i] * stride;
        data[o + cOff] += 1;
        data[o + o0] += v0[i];
        data[o + o1] += v1[i];
        data[o + o2] += v2[i];
        data[o + o3] += v3[i];
        data[o + o4] += v4[i];
      }
    } else {
      for (i = startRow; i < endRow; ++i) {
        o = groupIds[i] * stride;
        data[o + o0] += v0[i];
        data[o + o1] += v1[i];
        data[o + o2] += v2[i];
        data[o + o3] += v3[i];
        data[o + o4] += v4[i];
      }
    }
  }

  function ao6Range(data, stride, cOff, o0, o1, o2, o3, o4, o5, groupIds, v0, v1, v2, v3, v4, v5, startRow, endRow) {
    var i, o;
    for (i = startRow; i < endRow; ++i) {
      o = groupIds[i] * stride;
      if (cOff >= 0) data[o + cOff] += 1;
      data[o + o0] += v0[i];
      data[o + o1] += v1[i];
      data[o + o2] += v2[i];
      data[o + o3] += v3[i];
      data[o + o4] += v4[i];
      data[o + o5] += v5[i];
    }
  }

  // ============================================================================
  // Single-group interleaved AoS leaf kernels (INDEXED rows, add or sub)
  // ============================================================================

  function aoCountIdx(data, stride, cOff, groupIds, rowIndexes, rowCount, add) {
    var j;
    if (add) {
      for (j = 0; j < rowCount; ++j) data[groupIds[rowIndexes[j]] * stride + cOff] += 1;
    } else {
      for (j = 0; j < rowCount; ++j) data[groupIds[rowIndexes[j]] * stride + cOff] -= 1;
    }
  }

  function ao1Idx(data, stride, cOff, o0, groupIds, v0, rowIndexes, rowCount, add) {
    var j, idx, o;
    if (add) {
      if (cOff >= 0) {
        for (j = 0; j < rowCount; ++j) {
          idx = rowIndexes[j];
          o = groupIds[idx] * stride;
          data[o + cOff] += 1;
          data[o + o0] += v0[idx];
        }
      } else if (stride === 1 && o0 === 0) {
        for (j = 0; j < rowCount; ++j) {
          idx = rowIndexes[j];
          data[groupIds[idx]] += v0[idx];
        }
      } else {
        for (j = 0; j < rowCount; ++j) {
          idx = rowIndexes[j];
          data[groupIds[idx] * stride + o0] += v0[idx];
        }
      }
    } else if (cOff >= 0) {
      for (j = 0; j < rowCount; ++j) {
        idx = rowIndexes[j];
        o = groupIds[idx] * stride;
        data[o + cOff] -= 1;
        data[o + o0] -= v0[idx];
      }
    } else if (stride === 1 && o0 === 0) {
      for (j = 0; j < rowCount; ++j) {
        idx = rowIndexes[j];
        data[groupIds[idx]] -= v0[idx];
      }
    } else {
      for (j = 0; j < rowCount; ++j) {
        idx = rowIndexes[j];
        data[groupIds[idx] * stride + o0] -= v0[idx];
      }
    }
  }

  function ao2Idx(data, stride, cOff, o0, o1, groupIds, v0, v1, rowIndexes, rowCount, add) {
    var j, idx, o;
    if (add) {
      if (cOff >= 0) {
        for (j = 0; j < rowCount; ++j) {
          idx = rowIndexes[j];
          o = groupIds[idx] * stride;
          data[o + cOff] += 1;
          data[o + o0] += v0[idx];
          data[o + o1] += v1[idx];
        }
      } else {
        for (j = 0; j < rowCount; ++j) {
          idx = rowIndexes[j];
          o = groupIds[idx] * stride;
          data[o + o0] += v0[idx];
          data[o + o1] += v1[idx];
        }
      }
    } else if (cOff >= 0) {
      for (j = 0; j < rowCount; ++j) {
        idx = rowIndexes[j];
        o = groupIds[idx] * stride;
        data[o + cOff] -= 1;
        data[o + o0] -= v0[idx];
        data[o + o1] -= v1[idx];
      }
    } else {
      for (j = 0; j < rowCount; ++j) {
        idx = rowIndexes[j];
        o = groupIds[idx] * stride;
        data[o + o0] -= v0[idx];
        data[o + o1] -= v1[idx];
      }
    }
  }

  function ao3Idx(data, stride, cOff, o0, o1, o2, groupIds, v0, v1, v2, rowIndexes, rowCount, add) {
    var j, idx, o;
    if (add) {
      if (cOff >= 0) {
        for (j = 0; j < rowCount; ++j) {
          idx = rowIndexes[j];
          o = groupIds[idx] * stride;
          data[o + cOff] += 1;
          data[o + o0] += v0[idx];
          data[o + o1] += v1[idx];
          data[o + o2] += v2[idx];
        }
      } else {
        for (j = 0; j < rowCount; ++j) {
          idx = rowIndexes[j];
          o = groupIds[idx] * stride;
          data[o + o0] += v0[idx];
          data[o + o1] += v1[idx];
          data[o + o2] += v2[idx];
        }
      }
    } else if (cOff >= 0) {
      for (j = 0; j < rowCount; ++j) {
        idx = rowIndexes[j];
        o = groupIds[idx] * stride;
        data[o + cOff] -= 1;
        data[o + o0] -= v0[idx];
        data[o + o1] -= v1[idx];
        data[o + o2] -= v2[idx];
      }
    } else {
      for (j = 0; j < rowCount; ++j) {
        idx = rowIndexes[j];
        o = groupIds[idx] * stride;
        data[o + o0] -= v0[idx];
        data[o + o1] -= v1[idx];
        data[o + o2] -= v2[idx];
      }
    }
  }

  function ao4Idx(data, stride, cOff, o0, o1, o2, o3, groupIds, v0, v1, v2, v3, rowIndexes, rowCount, add) {
    var j, idx, o;
    if (add) {
      if (cOff >= 0) {
        for (j = 0; j < rowCount; ++j) {
          idx = rowIndexes[j];
          o = groupIds[idx] * stride;
          data[o + cOff] += 1;
          data[o + o0] += v0[idx];
          data[o + o1] += v1[idx];
          data[o + o2] += v2[idx];
          data[o + o3] += v3[idx];
        }
      } else {
        for (j = 0; j < rowCount; ++j) {
          idx = rowIndexes[j];
          o = groupIds[idx] * stride;
          data[o + o0] += v0[idx];
          data[o + o1] += v1[idx];
          data[o + o2] += v2[idx];
          data[o + o3] += v3[idx];
        }
      }
    } else if (cOff >= 0) {
      for (j = 0; j < rowCount; ++j) {
        idx = rowIndexes[j];
        o = groupIds[idx] * stride;
        data[o + cOff] -= 1;
        data[o + o0] -= v0[idx];
        data[o + o1] -= v1[idx];
        data[o + o2] -= v2[idx];
        data[o + o3] -= v3[idx];
      }
    } else {
      for (j = 0; j < rowCount; ++j) {
        idx = rowIndexes[j];
        o = groupIds[idx] * stride;
        data[o + o0] -= v0[idx];
        data[o + o1] -= v1[idx];
        data[o + o2] -= v2[idx];
        data[o + o3] -= v3[idx];
      }
    }
  }

  function ao5Idx(data, stride, cOff, o0, o1, o2, o3, o4, groupIds, v0, v1, v2, v3, v4, rowIndexes, rowCount, add) {
    var j, idx, o;
    if (add) {
      if (cOff >= 0) {
        for (j = 0; j < rowCount; ++j) {
          idx = rowIndexes[j];
          o = groupIds[idx] * stride;
          data[o + cOff] += 1;
          data[o + o0] += v0[idx];
          data[o + o1] += v1[idx];
          data[o + o2] += v2[idx];
          data[o + o3] += v3[idx];
          data[o + o4] += v4[idx];
        }
      } else {
        for (j = 0; j < rowCount; ++j) {
          idx = rowIndexes[j];
          o = groupIds[idx] * stride;
          data[o + o0] += v0[idx];
          data[o + o1] += v1[idx];
          data[o + o2] += v2[idx];
          data[o + o3] += v3[idx];
          data[o + o4] += v4[idx];
        }
      }
    } else if (cOff >= 0) {
      for (j = 0; j < rowCount; ++j) {
        idx = rowIndexes[j];
        o = groupIds[idx] * stride;
        data[o + cOff] -= 1;
        data[o + o0] -= v0[idx];
        data[o + o1] -= v1[idx];
        data[o + o2] -= v2[idx];
        data[o + o3] -= v3[idx];
        data[o + o4] -= v4[idx];
      }
    } else {
      for (j = 0; j < rowCount; ++j) {
        idx = rowIndexes[j];
        o = groupIds[idx] * stride;
        data[o + o0] -= v0[idx];
        data[o + o1] -= v1[idx];
        data[o + o2] -= v2[idx];
        data[o + o3] -= v3[idx];
        data[o + o4] -= v4[idx];
      }
    }
  }

  function ao6Idx(data, stride, cOff, o0, o1, o2, o3, o4, o5, groupIds, v0, v1, v2, v3, v4, v5, rowIndexes, rowCount, add) {
    var j, idx, o;
    if (add) {
      for (j = 0; j < rowCount; ++j) {
        idx = rowIndexes[j];
        o = groupIds[idx] * stride;
        if (cOff >= 0) data[o + cOff] += 1;
        data[o + o0] += v0[idx];
        data[o + o1] += v1[idx];
        data[o + o2] += v2[idx];
        data[o + o3] += v3[idx];
        data[o + o4] += v4[idx];
        data[o + o5] += v5[idx];
      }
    } else {
      for (j = 0; j < rowCount; ++j) {
        idx = rowIndexes[j];
        o = groupIds[idx] * stride;
        if (cOff >= 0) data[o + cOff] -= 1;
        data[o + o0] -= v0[idx];
        data[o + o1] -= v1[idx];
        data[o + o2] -= v2[idx];
        data[o + o3] -= v3[idx];
        data[o + o4] -= v4[idx];
        data[o + o5] -= v5[idx];
      }
    }
  }

  // ============================================================================
  // Split-Dense interleaved AoS leaf kernels (ALL & INDEXED)
  // ============================================================================

  function sd1Range(data, stride, cOff, o0, pSlots, sCodes, sStride, v0, startRow, endRow) {
    var i, o;
    if (cOff >= 0) {
      for (i = startRow; i < endRow; ++i) {
        o = (pSlots[i] * sStride + sCodes[i]) * stride;
        data[o + cOff] += 1;
        data[o + o0] += v0[i];
      }
    } else if (stride === 1 && o0 === 0) {
      for (i = startRow; i < endRow; ++i) data[pSlots[i] * sStride + sCodes[i]] += v0[i];
    } else {
      for (i = startRow; i < endRow; ++i) data[(pSlots[i] * sStride + sCodes[i]) * stride + o0] += v0[i];
    }
  }

  function sd2Range(data, stride, cOff, o0, o1, pSlots, sCodes, sStride, v0, v1, startRow, endRow) {
    var i, o;
    if (cOff >= 0) {
      for (i = startRow; i < endRow; ++i) {
        o = (pSlots[i] * sStride + sCodes[i]) * stride;
        data[o + cOff] += 1;
        data[o + o0] += v0[i];
        data[o + o1] += v1[i];
      }
    } else {
      for (i = startRow; i < endRow; ++i) {
        o = (pSlots[i] * sStride + sCodes[i]) * stride;
        data[o + o0] += v0[i];
        data[o + o1] += v1[i];
      }
    }
  }

  function sd3Range(data, stride, cOff, o0, o1, o2, pSlots, sCodes, sStride, v0, v1, v2, startRow, endRow) {
    var i, o;
    if (cOff >= 0) {
      for (i = startRow; i < endRow; ++i) {
        o = (pSlots[i] * sStride + sCodes[i]) * stride;
        data[o + cOff] += 1;
        data[o + o0] += v0[i];
        data[o + o1] += v1[i];
        data[o + o2] += v2[i];
      }
    } else {
      for (i = startRow; i < endRow; ++i) {
        o = (pSlots[i] * sStride + sCodes[i]) * stride;
        data[o + o0] += v0[i];
        data[o + o1] += v1[i];
        data[o + o2] += v2[i];
      }
    }
  }

  function sd4Range(data, stride, cOff, o0, o1, o2, o3, pSlots, sCodes, sStride, v0, v1, v2, v3, startRow, endRow) {
    var i, o;
    if (cOff >= 0) {
      for (i = startRow; i < endRow; ++i) {
        o = (pSlots[i] * sStride + sCodes[i]) * stride;
        data[o + cOff] += 1;
        data[o + o0] += v0[i];
        data[o + o1] += v1[i];
        data[o + o2] += v2[i];
        data[o + o3] += v3[i];
      }
    } else {
      for (i = startRow; i < endRow; ++i) {
        o = (pSlots[i] * sStride + sCodes[i]) * stride;
        data[o + o0] += v0[i];
        data[o + o1] += v1[i];
        data[o + o2] += v2[i];
        data[o + o3] += v3[i];
      }
    }
  }

  function sd5Range(data, stride, cOff, o0, o1, o2, o3, o4, pSlots, sCodes, sStride, v0, v1, v2, v3, v4, startRow, endRow) {
    var i, o;
    for (i = startRow; i < endRow; ++i) {
      o = (pSlots[i] * sStride + sCodes[i]) * stride;
      if (cOff >= 0) data[o + cOff] += 1;
      data[o + o0] += v0[i];
      data[o + o1] += v1[i];
      data[o + o2] += v2[i];
      data[o + o3] += v3[i];
      data[o + o4] += v4[i];
    }
  }

  function sd6Range(data, stride, cOff, o0, o1, o2, o3, o4, o5, pSlots, sCodes, sStride, v0, v1, v2, v3, v4, v5, startRow, endRow) {
    var i, o;
    for (i = startRow; i < endRow; ++i) {
      o = (pSlots[i] * sStride + sCodes[i]) * stride;
      if (cOff >= 0) data[o + cOff] += 1;
      data[o + o0] += v0[i];
      data[o + o1] += v1[i];
      data[o + o2] += v2[i];
      data[o + o3] += v3[i];
      data[o + o4] += v4[i];
      data[o + o5] += v5[i];
    }
  }

  function sd1Idx(data, stride, cOff, o0, pSlots, sCodes, sStride, v0, rowIndexes, rowCount, add) {
    var j, idx, o;
    if (add) {
      if (cOff >= 0) {
        for (j = 0; j < rowCount; ++j) {
          idx = rowIndexes[j];
          o = (pSlots[idx] * sStride + sCodes[idx]) * stride;
          data[o + cOff] += 1;
          data[o + o0] += v0[idx];
        }
      } else if (stride === 1 && o0 === 0) {
        for (j = 0; j < rowCount; ++j) {
          idx = rowIndexes[j];
          data[pSlots[idx] * sStride + sCodes[idx]] += v0[idx];
        }
      } else {
        for (j = 0; j < rowCount; ++j) {
          idx = rowIndexes[j];
          data[(pSlots[idx] * sStride + sCodes[idx]) * stride + o0] += v0[idx];
        }
      }
    } else if (cOff >= 0) {
      for (j = 0; j < rowCount; ++j) {
        idx = rowIndexes[j];
        o = (pSlots[idx] * sStride + sCodes[idx]) * stride;
        data[o + cOff] -= 1;
        data[o + o0] -= v0[idx];
      }
    } else if (stride === 1 && o0 === 0) {
      for (j = 0; j < rowCount; ++j) {
        idx = rowIndexes[j];
        data[pSlots[idx] * sStride + sCodes[idx]] -= v0[idx];
      }
    } else {
      for (j = 0; j < rowCount; ++j) {
        idx = rowIndexes[j];
        data[(pSlots[idx] * sStride + sCodes[idx]) * stride + o0] -= v0[idx];
      }
    }
  }

  function sd2Idx(data, stride, cOff, o0, o1, pSlots, sCodes, sStride, v0, v1, rowIndexes, rowCount, add) {
    var j, idx, o;
    if (add) {
      if (cOff >= 0) {
        for (j = 0; j < rowCount; ++j) {
          idx = rowIndexes[j];
          o = (pSlots[idx] * sStride + sCodes[idx]) * stride;
          data[o + cOff] += 1;
          data[o + o0] += v0[idx];
          data[o + o1] += v1[idx];
        }
      } else {
        for (j = 0; j < rowCount; ++j) {
          idx = rowIndexes[j];
          o = (pSlots[idx] * sStride + sCodes[idx]) * stride;
          data[o + o0] += v0[idx];
          data[o + o1] += v1[idx];
        }
      }
    } else if (cOff >= 0) {
      for (j = 0; j < rowCount; ++j) {
        idx = rowIndexes[j];
        o = (pSlots[idx] * sStride + sCodes[idx]) * stride;
        data[o + cOff] -= 1;
        data[o + o0] -= v0[idx];
        data[o + o1] -= v1[idx];
      }
    } else {
      for (j = 0; j < rowCount; ++j) {
        idx = rowIndexes[j];
        o = (pSlots[idx] * sStride + sCodes[idx]) * stride;
        data[o + o0] -= v0[idx];
        data[o + o1] -= v1[idx];
      }
    }
  }

  function sd3Idx(data, stride, cOff, o0, o1, o2, pSlots, sCodes, sStride, v0, v1, v2, rowIndexes, rowCount, add) {
    var j, idx, o;
    if (add) {
      if (cOff >= 0) {
        for (j = 0; j < rowCount; ++j) {
          idx = rowIndexes[j];
          o = (pSlots[idx] * sStride + sCodes[idx]) * stride;
          data[o + cOff] += 1;
          data[o + o0] += v0[idx];
          data[o + o1] += v1[idx];
          data[o + o2] += v2[idx];
        }
      } else {
        for (j = 0; j < rowCount; ++j) {
          idx = rowIndexes[j];
          o = (pSlots[idx] * sStride + sCodes[idx]) * stride;
          data[o + o0] += v0[idx];
          data[o + o1] += v1[idx];
          data[o + o2] += v2[idx];
        }
      }
    } else if (cOff >= 0) {
      for (j = 0; j < rowCount; ++j) {
        idx = rowIndexes[j];
        o = (pSlots[idx] * sStride + sCodes[idx]) * stride;
        data[o + cOff] -= 1;
        data[o + o0] -= v0[idx];
        data[o + o1] -= v1[idx];
        data[o + o2] -= v2[idx];
      }
    } else {
      for (j = 0; j < rowCount; ++j) {
        idx = rowIndexes[j];
        o = (pSlots[idx] * sStride + sCodes[idx]) * stride;
        data[o + o0] -= v0[idx];
        data[o + o1] -= v1[idx];
        data[o + o2] -= v2[idx];
      }
    }
  }

  function sd4Idx(data, stride, cOff, o0, o1, o2, o3, pSlots, sCodes, sStride, v0, v1, v2, v3, rowIndexes, rowCount, add) {
    var j, idx, o;
    if (add) {
      if (cOff >= 0) {
        for (j = 0; j < rowCount; ++j) {
          idx = rowIndexes[j];
          o = (pSlots[idx] * sStride + sCodes[idx]) * stride;
          data[o + cOff] += 1;
          data[o + o0] += v0[idx];
          data[o + o1] += v1[idx];
          data[o + o2] += v2[idx];
          data[o + o3] += v3[idx];
        }
      } else {
        for (j = 0; j < rowCount; ++j) {
          idx = rowIndexes[j];
          o = (pSlots[idx] * sStride + sCodes[idx]) * stride;
          data[o + o0] += v0[idx];
          data[o + o1] += v1[idx];
          data[o + o2] += v2[idx];
          data[o + o3] += v3[idx];
        }
      }
    } else if (cOff >= 0) {
      for (j = 0; j < rowCount; ++j) {
        idx = rowIndexes[j];
        o = (pSlots[idx] * sStride + sCodes[idx]) * stride;
        data[o + cOff] -= 1;
        data[o + o0] -= v0[idx];
        data[o + o1] -= v1[idx];
        data[o + o2] -= v2[idx];
        data[o + o3] -= v3[idx];
      }
    } else {
      for (j = 0; j < rowCount; ++j) {
        idx = rowIndexes[j];
        o = (pSlots[idx] * sStride + sCodes[idx]) * stride;
        data[o + o0] -= v0[idx];
        data[o + o1] -= v1[idx];
        data[o + o2] -= v2[idx];
        data[o + o3] -= v3[idx];
      }
    }
  }

  function sd5Idx(data, stride, cOff, o0, o1, o2, o3, o4, pSlots, sCodes, sStride, v0, v1, v2, v3, v4, rowIndexes, rowCount, add) {
    var j, idx, o;
    if (add) {
      for (j = 0; j < rowCount; ++j) {
        idx = rowIndexes[j];
        o = (pSlots[idx] * sStride + sCodes[idx]) * stride;
        if (cOff >= 0) data[o + cOff] += 1;
        data[o + o0] += v0[idx];
        data[o + o1] += v1[idx];
        data[o + o2] += v2[idx];
        data[o + o3] += v3[idx];
        data[o + o4] += v4[idx];
      }
    } else {
      for (j = 0; j < rowCount; ++j) {
        idx = rowIndexes[j];
        o = (pSlots[idx] * sStride + sCodes[idx]) * stride;
        if (cOff >= 0) data[o + cOff] -= 1;
        data[o + o0] -= v0[idx];
        data[o + o1] -= v1[idx];
        data[o + o2] -= v2[idx];
        data[o + o3] -= v3[idx];
        data[o + o4] -= v4[idx];
      }
    }
  }

  function sd6Idx(data, stride, cOff, o0, o1, o2, o3, o4, o5, pSlots, sCodes, sStride, v0, v1, v2, v3, v4, v5, rowIndexes, rowCount, add) {
    var j, idx, o;
    if (add) {
      for (j = 0; j < rowCount; ++j) {
        idx = rowIndexes[j];
        o = (pSlots[idx] * sStride + sCodes[idx]) * stride;
        if (cOff >= 0) data[o + cOff] += 1;
        data[o + o0] += v0[idx];
        data[o + o1] += v1[idx];
        data[o + o2] += v2[idx];
        data[o + o3] += v3[idx];
        data[o + o4] += v4[idx];
        data[o + o5] += v5[idx];
      }
    } else {
      for (j = 0; j < rowCount; ++j) {
        idx = rowIndexes[j];
        o = (pSlots[idx] * sStride + sCodes[idx]) * stride;
        if (cOff >= 0) data[o + cOff] -= 1;
        data[o + o0] -= v0[idx];
        data[o + o1] -= v1[idx];
        data[o + o2] -= v2[idx];
        data[o + o3] -= v3[idx];
        data[o + o4] -= v4[idx];
        data[o + o5] -= v5[idx];
      }
    }
  }

  // ============================================================================
  // General NaN / >4-field / avgNonZero AoS fallbacks
  // ============================================================================

  function aoGeneralRange(data, stride, plan, getNumericColumn, groupIds, startRow, endRow) {
    var i, f, col, vals, hasNaN, off, avgOff, pOff, sOff, v, o;
    var cOff = plan.countOffset;
    if (cOff >= 0) {
      for (i = startRow; i < endRow; ++i) data[groupIds[i] * stride + cOff] += 1;
    }
    var sumFields = plan.sumFields;
    var sumFieldOffs = plan.sumFieldOffs;
    var sumFieldAvgOffs = plan.sumFieldAvgOffs;
    for (f = 0; f < sumFields.length; ++f) {
      col = getNumericColumn(sumFields[f]);
      vals = col.values;
      hasNaN = col.hasNaN;
      off = sumFieldOffs[f];
      avgOff = sumFieldAvgOffs[f];
      if (avgOff >= 0) {
        if (!hasNaN) {
          for (i = startRow; i < endRow; ++i) {
            o = groupIds[i] * stride;
            data[o + off] += vals[i];
            data[o + avgOff] += 1;
          }
        } else {
          for (i = startRow; i < endRow; ++i) {
            v = vals[i];
            if (v === v) {
              o = groupIds[i] * stride;
              data[o + off] += v;
              data[o + avgOff] += 1;
            }
          }
        }
      } else if (!hasNaN) {
        for (i = startRow; i < endRow; ++i) data[groupIds[i] * stride + off] += vals[i];
      } else {
        for (i = startRow; i < endRow; ++i) {
          v = vals[i];
          if (v === v) data[groupIds[i] * stride + off] += v;
        }
      }
    }
    var avgNzFields = plan.avgNzFields;
    var avgNzPrimOffs = plan.avgNzPrimOffs;
    var avgNzSecOffs = plan.avgNzSecOffs;
    for (f = 0; f < avgNzFields.length; ++f) {
      col = getNumericColumn(avgNzFields[f]);
      vals = col.values;
      hasNaN = col.hasNaN;
      pOff = avgNzPrimOffs[f];
      sOff = avgNzSecOffs[f];
      if (!hasNaN) {
        for (i = startRow; i < endRow; ++i) {
          v = vals[i];
          if (v !== 0) {
            o = groupIds[i] * stride;
            data[o + pOff] += v;
            data[o + sOff] += 1;
          }
        }
      } else {
        for (i = startRow; i < endRow; ++i) {
          v = vals[i];
          if (v === v && v !== 0) {
            o = groupIds[i] * stride;
            data[o + pOff] += v;
            data[o + sOff] += 1;
          }
        }
      }
    }
  }

  function aoGeneralIdx(data, stride, plan, getNumericColumn, groupIds, rowIndexes, rowCount, add) {
    var j, idx, f, col, vals, hasNaN, off, avgOff, pOff, sOff, v, o;
    var cOff = plan.countOffset;
    var sign = add ? 1 : -1;
    if (cOff >= 0) {
      for (j = 0; j < rowCount; ++j) data[groupIds[rowIndexes[j]] * stride + cOff] += sign;
    }
    var sumFields = plan.sumFields;
    var sumFieldOffs = plan.sumFieldOffs;
    var sumFieldAvgOffs = plan.sumFieldAvgOffs;
    for (f = 0; f < sumFields.length; ++f) {
      col = getNumericColumn(sumFields[f]);
      vals = col.values;
      hasNaN = col.hasNaN;
      off = sumFieldOffs[f];
      avgOff = sumFieldAvgOffs[f];
      if (avgOff >= 0) {
        if (!hasNaN) {
          for (j = 0; j < rowCount; ++j) {
            idx = rowIndexes[j];
            o = groupIds[idx] * stride;
            data[o + off] += sign * vals[idx];
            data[o + avgOff] += sign;
          }
        } else {
          for (j = 0; j < rowCount; ++j) {
            idx = rowIndexes[j];
            v = vals[idx];
            if (v === v) {
              o = groupIds[idx] * stride;
              data[o + off] += sign * v;
              data[o + avgOff] += sign;
            }
          }
        }
      } else if (!hasNaN) {
        for (j = 0; j < rowCount; ++j) {
          idx = rowIndexes[j];
          data[groupIds[idx] * stride + off] += sign * vals[idx];
        }
      } else {
        for (j = 0; j < rowCount; ++j) {
          idx = rowIndexes[j];
          v = vals[idx];
          if (v === v) data[groupIds[idx] * stride + off] += sign * v;
        }
      }
    }
    var avgNzFields = plan.avgNzFields;
    var avgNzPrimOffs = plan.avgNzPrimOffs;
    var avgNzSecOffs = plan.avgNzSecOffs;
    for (f = 0; f < avgNzFields.length; ++f) {
      col = getNumericColumn(avgNzFields[f]);
      vals = col.values;
      hasNaN = col.hasNaN;
      pOff = avgNzPrimOffs[f];
      sOff = avgNzSecOffs[f];
      if (!hasNaN) {
        for (j = 0; j < rowCount; ++j) {
          idx = rowIndexes[j];
          v = vals[idx];
          if (v !== 0) {
            o = groupIds[idx] * stride;
            data[o + pOff] += sign * v;
            data[o + sOff] += sign;
          }
        }
      } else {
        for (j = 0; j < rowCount; ++j) {
          idx = rowIndexes[j];
          v = vals[idx];
          if (v === v && v !== 0) {
            o = groupIds[idx] * stride;
            data[o + pOff] += sign * v;
            data[o + sOff] += sign;
          }
        }
      }
    }
  }

  function sdGeneralRange(data, stride, plan, getNumericColumn, pSlots, sCodes, sStride, startRow, endRow) {
    var i, f, col, vals, hasNaN, off, avgOff, pOff, sOff, v, o;
    var cOff = plan.countOffset;
    if (cOff >= 0) {
      for (i = startRow; i < endRow; ++i) data[(pSlots[i] * sStride + sCodes[i]) * stride + cOff] += 1;
    }
    var sumFields = plan.sumFields;
    var sumFieldOffs = plan.sumFieldOffs;
    var sumFieldAvgOffs = plan.sumFieldAvgOffs;
    for (f = 0; f < sumFields.length; ++f) {
      col = getNumericColumn(sumFields[f]);
      vals = col.values;
      hasNaN = col.hasNaN;
      off = sumFieldOffs[f];
      avgOff = sumFieldAvgOffs[f];
      if (avgOff >= 0) {
        if (!hasNaN) {
          for (i = startRow; i < endRow; ++i) {
            o = (pSlots[i] * sStride + sCodes[i]) * stride;
            data[o + off] += vals[i];
            data[o + avgOff] += 1;
          }
        } else {
          for (i = startRow; i < endRow; ++i) {
            v = vals[i];
            if (v === v) {
              o = (pSlots[i] * sStride + sCodes[i]) * stride;
              data[o + off] += v;
              data[o + avgOff] += 1;
            }
          }
        }
      } else if (!hasNaN) {
        for (i = startRow; i < endRow; ++i) data[(pSlots[i] * sStride + sCodes[i]) * stride + off] += vals[i];
      } else {
        for (i = startRow; i < endRow; ++i) {
          v = vals[i];
          if (v === v) data[(pSlots[i] * sStride + sCodes[i]) * stride + off] += v;
        }
      }
    }
    var avgNzFields = plan.avgNzFields;
    var avgNzPrimOffs = plan.avgNzPrimOffs;
    var avgNzSecOffs = plan.avgNzSecOffs;
    for (f = 0; f < avgNzFields.length; ++f) {
      col = getNumericColumn(avgNzFields[f]);
      vals = col.values;
      hasNaN = col.hasNaN;
      pOff = avgNzPrimOffs[f];
      sOff = avgNzSecOffs[f];
      if (!hasNaN) {
        for (i = startRow; i < endRow; ++i) {
          v = vals[i];
          if (v !== 0) {
            o = (pSlots[i] * sStride + sCodes[i]) * stride;
            data[o + pOff] += v;
            data[o + sOff] += 1;
          }
        }
      } else {
        for (i = startRow; i < endRow; ++i) {
          v = vals[i];
          if (v === v && v !== 0) {
            o = (pSlots[i] * sStride + sCodes[i]) * stride;
            data[o + pOff] += v;
            data[o + sOff] += 1;
          }
        }
      }
    }
  }

  function sdGeneralIdx(data, stride, plan, getNumericColumn, pSlots, sCodes, sStride, rowIndexes, rowCount, add) {
    var j, idx, f, col, vals, hasNaN, off, avgOff, pOff, sOff, v, o;
    var cOff = plan.countOffset;
    var sign = add ? 1 : -1;
    if (cOff >= 0) {
      for (j = 0; j < rowCount; ++j) {
        idx = rowIndexes[j];
        data[(pSlots[idx] * sStride + sCodes[idx]) * stride + cOff] += sign;
      }
    }
    var sumFields = plan.sumFields;
    var sumFieldOffs = plan.sumFieldOffs;
    var sumFieldAvgOffs = plan.sumFieldAvgOffs;
    for (f = 0; f < sumFields.length; ++f) {
      col = getNumericColumn(sumFields[f]);
      vals = col.values;
      hasNaN = col.hasNaN;
      off = sumFieldOffs[f];
      avgOff = sumFieldAvgOffs[f];
      if (avgOff >= 0) {
        if (!hasNaN) {
          for (j = 0; j < rowCount; ++j) {
            idx = rowIndexes[j];
            o = (pSlots[idx] * sStride + sCodes[idx]) * stride;
            data[o + off] += sign * vals[idx];
            data[o + avgOff] += sign;
          }
        } else {
          for (j = 0; j < rowCount; ++j) {
            idx = rowIndexes[j];
            v = vals[idx];
            if (v === v) {
              o = (pSlots[idx] * sStride + sCodes[idx]) * stride;
              data[o + off] += sign * v;
              data[o + avgOff] += sign;
            }
          }
        }
      } else if (!hasNaN) {
        for (j = 0; j < rowCount; ++j) {
          idx = rowIndexes[j];
          data[(pSlots[idx] * sStride + sCodes[idx]) * stride + off] += sign * vals[idx];
        }
      } else {
        for (j = 0; j < rowCount; ++j) {
          idx = rowIndexes[j];
          v = vals[idx];
          if (v === v) data[(pSlots[idx] * sStride + sCodes[idx]) * stride + off] += sign * v;
        }
      }
    }
    var avgNzFields = plan.avgNzFields;
    var avgNzPrimOffs = plan.avgNzPrimOffs;
    var avgNzSecOffs = plan.avgNzSecOffs;
    for (f = 0; f < avgNzFields.length; ++f) {
      col = getNumericColumn(avgNzFields[f]);
      vals = col.values;
      hasNaN = col.hasNaN;
      pOff = avgNzPrimOffs[f];
      sOff = avgNzSecOffs[f];
      if (!hasNaN) {
        for (j = 0; j < rowCount; ++j) {
          idx = rowIndexes[j];
          v = vals[idx];
          if (v !== 0) {
            o = (pSlots[idx] * sStride + sCodes[idx]) * stride;
            data[o + pOff] += sign * v;
            data[o + sOff] += sign;
          }
        }
      } else {
        for (j = 0; j < rowCount; ++j) {
          idx = rowIndexes[j];
          v = vals[idx];
          if (v === v && v !== 0) {
            o = (pSlots[idx] * sStride + sCodes[idx]) * stride;
            data[o + pOff] += sign * v;
            data[o + sOff] += sign;
          }
        }
      }
    }
  }

  // ============================================================================
  // Multi-group shared-scan kernels (2..5 groups + optional KPI in one pass!)
  // ============================================================================

  function resolveFastColumns(plan, getNumericColumn) {
    if (!plan.canCoScan) return null;
    var sf = plan.sumFields;
    var fLen = sf.length;
    var cols = new Array(fLen);
    for (var f = 0; f < fLen; ++f) {
      var c = getNumericColumn(sf[f]);
      if (c.hasNaN) return null;
      cols[f] = c.values;
    }
    return cols;
  }

  function coRange0(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, startRow, endRow) {
    for (var i = startRow; i < endRow; ++i) {
      d0[s0[i] * stride + cOff] += 1;
      if (count > 1) d1[s1[i] * stride + cOff] += 1;
      if (count > 2) d2[s2[i] * stride + cOff] += 1;
      if (count > 3) d3[s3[i] * stride + cOff] += 1;
      if (count > 4) d4[s4[i] * stride + cOff] += 1;
    }
    if (kpiData) kpiData[cOff] += (endRow - startRow);
  }

  function coRange1(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, o0, col0, startRow, endRow) {
    var i, o, v0, k0 = 0;
    if (cOff >= 0) {
      for (i = startRow; i < endRow; ++i) {
        v0 = col0[i]; k0 += v0;
        o = s0[i] * stride; d0[o + cOff] += 1; d0[o + o0] += v0;
        if (count > 1) { o = s1[i] * stride; d1[o + cOff] += 1; d1[o + o0] += v0; }
        if (count > 2) { o = s2[i] * stride; d2[o + cOff] += 1; d2[o + o0] += v0; }
        if (count > 3) { o = s3[i] * stride; d3[o + cOff] += 1; d3[o + o0] += v0; }
        if (count > 4) { o = s4[i] * stride; d4[o + cOff] += 1; d4[o + o0] += v0; }
      }
      if (kpiData) { kpiData[cOff] += (endRow - startRow); kpiData[o0] += k0; }
    } else if (stride === 1 && o0 === 0) {
      for (i = startRow; i < endRow; ++i) {
        v0 = col0[i]; k0 += v0;
        d0[s0[i]] += v0;
        if (count > 1) d1[s1[i]] += v0;
        if (count > 2) d2[s2[i]] += v0;
        if (count > 3) d3[s3[i]] += v0;
        if (count > 4) d4[s4[i]] += v0;
      }
      if (kpiData) kpiData[0] += k0;
    } else {
      for (i = startRow; i < endRow; ++i) {
        v0 = col0[i]; k0 += v0;
        d0[s0[i] * stride + o0] += v0;
        if (count > 1) d1[s1[i] * stride + o0] += v0;
        if (count > 2) d2[s2[i] * stride + o0] += v0;
        if (count > 3) d3[s3[i] * stride + o0] += v0;
        if (count > 4) d4[s4[i] * stride + o0] += v0;
      }
      if (kpiData) kpiData[o0] += k0;
    }
  }

  function coRange2(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, p0, p1, a0, a1, startRow, endRow) {
    var i, o, v0, v1, k0 = 0, k1 = 0, hasC = cOff >= 0;
    for (i = startRow; i < endRow; ++i) {
      v0 = a0[i]; v1 = a1[i]; k0 += v0; k1 += v1;
      o = s0[i] * stride; if (hasC) d0[o + cOff] += 1; d0[o + p0] += v0; d0[o + p1] += v1;
      if (count > 1) { o = s1[i] * stride; if (hasC) d1[o + cOff] += 1; d1[o + p0] += v0; d1[o + p1] += v1; }
      if (count > 2) { o = s2[i] * stride; if (hasC) d2[o + cOff] += 1; d2[o + p0] += v0; d2[o + p1] += v1; }
      if (count > 3) { o = s3[i] * stride; if (hasC) d3[o + cOff] += 1; d3[o + p0] += v0; d3[o + p1] += v1; }
      if (count > 4) { o = s4[i] * stride; if (hasC) d4[o + cOff] += 1; d4[o + p0] += v0; d4[o + p1] += v1; }
    }
    if (kpiData) { if (hasC) kpiData[cOff] += (endRow - startRow); kpiData[p0] += k0; kpiData[p1] += k1; }
  }

  function coRange3(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, q0, q1, q2, b0, b1, b2, startRow, endRow) {
    var i, o, v0, v1, v2, k0 = 0, k1 = 0, k2 = 0, hasC = cOff >= 0;
    for (i = startRow; i < endRow; ++i) {
      v0 = b0[i]; v1 = b1[i]; v2 = b2[i]; k0 += v0; k1 += v1; k2 += v2;
      o = s0[i] * stride; if (hasC) d0[o + cOff] += 1; d0[o + q0] += v0; d0[o + q1] += v1; d0[o + q2] += v2;
      if (count > 1) { o = s1[i] * stride; if (hasC) d1[o + cOff] += 1; d1[o + q0] += v0; d1[o + q1] += v1; d1[o + q2] += v2; }
      if (count > 2) { o = s2[i] * stride; if (hasC) d2[o + cOff] += 1; d2[o + q0] += v0; d2[o + q1] += v1; d2[o + q2] += v2; }
      if (count > 3) { o = s3[i] * stride; if (hasC) d3[o + cOff] += 1; d3[o + q0] += v0; d3[o + q1] += v1; d3[o + q2] += v2; }
      if (count > 4) { o = s4[i] * stride; if (hasC) d4[o + cOff] += 1; d4[o + q0] += v0; d4[o + q1] += v1; d4[o + q2] += v2; }
    }
    if (kpiData) { if (hasC) kpiData[cOff] += (endRow - startRow); kpiData[q0] += k0; kpiData[q1] += k1; kpiData[q2] += k2; }
  }

  function coRange4(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, r0, r1, r2, r3, c0, c1, c2, c3, startRow, endRow) {
    var i, o, v0, v1, v2, v3, k0 = 0, k1 = 0, k2 = 0, k3 = 0, hasC = cOff >= 0;
    if (hasC && count === 5) {
      for (i = startRow; i < endRow; ++i) {
        v0 = c0[i]; v1 = c1[i]; v2 = c2[i]; v3 = c3[i];
        k0 += v0; k1 += v1; k2 += v2; k3 += v3;
        o = s0[i] * stride; d0[o + cOff] += 1; d0[o + r0] += v0; d0[o + r1] += v1; d0[o + r2] += v2; d0[o + r3] += v3;
        o = s1[i] * stride; d1[o + cOff] += 1; d1[o + r0] += v0; d1[o + r1] += v1; d1[o + r2] += v2; d1[o + r3] += v3;
        o = s2[i] * stride; d2[o + cOff] += 1; d2[o + r0] += v0; d2[o + r1] += v1; d2[o + r2] += v2; d2[o + r3] += v3;
        o = s3[i] * stride; d3[o + cOff] += 1; d3[o + r0] += v0; d3[o + r1] += v1; d3[o + r2] += v2; d3[o + r3] += v3;
        o = s4[i] * stride; d4[o + cOff] += 1; d4[o + r0] += v0; d4[o + r1] += v1; d4[o + r2] += v2; d4[o + r3] += v3;
      }
    } else {
      for (i = startRow; i < endRow; ++i) {
        v0 = c0[i]; v1 = c1[i]; v2 = c2[i]; v3 = c3[i];
        k0 += v0; k1 += v1; k2 += v2; k3 += v3;
        o = s0[i] * stride; if (hasC) d0[o + cOff] += 1; d0[o + r0] += v0; d0[o + r1] += v1; d0[o + r2] += v2; d0[o + r3] += v3;
        if (count > 1) { o = s1[i] * stride; if (hasC) d1[o + cOff] += 1; d1[o + r0] += v0; d1[o + r1] += v1; d1[o + r2] += v2; d1[o + r3] += v3; }
        if (count > 2) { o = s2[i] * stride; if (hasC) d2[o + cOff] += 1; d2[o + r0] += v0; d2[o + r1] += v1; d2[o + r2] += v2; d2[o + r3] += v3; }
        if (count > 3) { o = s3[i] * stride; if (hasC) d3[o + cOff] += 1; d3[o + r0] += v0; d3[o + r1] += v1; d3[o + r2] += v2; d3[o + r3] += v3; }
        if (count > 4) { o = s4[i] * stride; if (hasC) d4[o + cOff] += 1; d4[o + r0] += v0; d4[o + r1] += v1; d4[o + r2] += v2; d4[o + r3] += v3; }
      }
    }
    if (kpiData) { if (hasC) kpiData[cOff] += (endRow - startRow); kpiData[r0] += k0; kpiData[r1] += k1; kpiData[r2] += k2; kpiData[r3] += k3; }
  }

  function coRange5(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, t0, t1, t2, t3, t4, e0, e1, e2, e3, e4, startRow, endRow) {
    var i, o, v0, v1, v2, v3, v4, k0 = 0, k1 = 0, k2 = 0, k3 = 0, k4 = 0, hasC = cOff >= 0;
    if (hasC && count === 5) {
      for (i = startRow; i < endRow; ++i) {
        v0 = e0[i]; v1 = e1[i]; v2 = e2[i]; v3 = e3[i]; v4 = e4[i];
        k0 += v0; k1 += v1; k2 += v2; k3 += v3; k4 += v4;
        o = s0[i] * stride; d0[o + cOff] += 1; d0[o + t0] += v0; d0[o + t1] += v1; d0[o + t2] += v2; d0[o + t3] += v3; d0[o + t4] += v4;
        o = s1[i] * stride; d1[o + cOff] += 1; d1[o + t0] += v0; d1[o + t1] += v1; d1[o + t2] += v2; d1[o + t3] += v3; d1[o + t4] += v4;
        o = s2[i] * stride; d2[o + cOff] += 1; d2[o + t0] += v0; d2[o + t1] += v1; d2[o + t2] += v2; d2[o + t3] += v3; d2[o + t4] += v4;
        o = s3[i] * stride; d3[o + cOff] += 1; d3[o + t0] += v0; d3[o + t1] += v1; d3[o + t2] += v2; d3[o + t3] += v3; d3[o + t4] += v4;
        o = s4[i] * stride; d4[o + cOff] += 1; d4[o + t0] += v0; d4[o + t1] += v1; d4[o + t2] += v2; d4[o + t3] += v3; d4[o + t4] += v4;
      }
    } else {
      for (i = startRow; i < endRow; ++i) {
        v0 = e0[i]; v1 = e1[i]; v2 = e2[i]; v3 = e3[i]; v4 = e4[i];
        k0 += v0; k1 += v1; k2 += v2; k3 += v3; k4 += v4;
        o = s0[i] * stride; if (hasC) d0[o + cOff] += 1; d0[o + t0] += v0; d0[o + t1] += v1; d0[o + t2] += v2; d0[o + t3] += v3; d0[o + t4] += v4;
        if (count > 1) { o = s1[i] * stride; if (hasC) d1[o + cOff] += 1; d1[o + t0] += v0; d1[o + t1] += v1; d1[o + t2] += v2; d1[o + t3] += v3; d1[o + t4] += v4; }
        if (count > 2) { o = s2[i] * stride; if (hasC) d2[o + cOff] += 1; d2[o + t0] += v0; d2[o + t1] += v1; d2[o + t2] += v2; d2[o + t3] += v3; d2[o + t4] += v4; }
        if (count > 3) { o = s3[i] * stride; if (hasC) d3[o + cOff] += 1; d3[o + t0] += v0; d3[o + t1] += v1; d3[o + t2] += v2; d3[o + t3] += v3; d3[o + t4] += v4; }
        if (count > 4) { o = s4[i] * stride; if (hasC) d4[o + cOff] += 1; d4[o + t0] += v0; d4[o + t1] += v1; d4[o + t2] += v2; d4[o + t3] += v3; d4[o + t4] += v4; }
      }
    }
    if (kpiData) { if (hasC) kpiData[cOff] += (endRow - startRow); kpiData[t0] += k0; kpiData[t1] += k1; kpiData[t2] += k2; kpiData[t3] += k3; kpiData[t4] += k4; }
  }

  function coRange6(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, t0, t1, t2, t3, t4, t5, e0, e1, e2, e3, e4, e5, startRow, endRow) {
    var i, o, v0, v1, v2, v3, v4, v5, k0 = 0, k1 = 0, k2 = 0, k3 = 0, k4 = 0, k5 = 0, hasC = cOff >= 0;
    for (i = startRow; i < endRow; ++i) {
      v0 = e0[i]; v1 = e1[i]; v2 = e2[i]; v3 = e3[i]; v4 = e4[i]; v5 = e5[i];
      k0 += v0; k1 += v1; k2 += v2; k3 += v3; k4 += v4; k5 += v5;
      o = s0[i] * stride; if (hasC) d0[o + cOff] += 1; d0[o + t0] += v0; d0[o + t1] += v1; d0[o + t2] += v2; d0[o + t3] += v3; d0[o + t4] += v4; d0[o + t5] += v5;
      if (count > 1) { o = s1[i] * stride; if (hasC) d1[o + cOff] += 1; d1[o + t0] += v0; d1[o + t1] += v1; d1[o + t2] += v2; d1[o + t3] += v3; d1[o + t4] += v4; d1[o + t5] += v5; }
      if (count > 2) { o = s2[i] * stride; if (hasC) d2[o + cOff] += 1; d2[o + t0] += v0; d2[o + t1] += v1; d2[o + t2] += v2; d2[o + t3] += v3; d2[o + t4] += v4; d2[o + t5] += v5; }
      if (count > 3) { o = s3[i] * stride; if (hasC) d3[o + cOff] += 1; d3[o + t0] += v0; d3[o + t1] += v1; d3[o + t2] += v2; d3[o + t3] += v3; d3[o + t4] += v4; d3[o + t5] += v5; }
      if (count > 4) { o = s4[i] * stride; if (hasC) d4[o + cOff] += 1; d4[o + t0] += v0; d4[o + t1] += v1; d4[o + t2] += v2; d4[o + t3] += v3; d4[o + t4] += v4; d4[o + t5] += v5; }
    }
    if (kpiData) { if (hasC) kpiData[cOff] += (endRow - startRow); kpiData[t0] += k0; kpiData[t1] += k1; kpiData[t2] += k2; kpiData[t3] += k3; kpiData[t4] += k4; kpiData[t5] += k5; }
  }

  function coScanRunRange(targets, start, count, kpiData, stride, cOff, offs, cols, startRow, endRow) {
    var fLen = cols.length;
    var d0 = targets[start].buffers.data, s0 = targets[start].slotArr;
    var d1 = count > 1 ? targets[start + 1].buffers.data : null, s1 = count > 1 ? targets[start + 1].slotArr : null;
    var d2 = count > 2 ? targets[start + 2].buffers.data : null, s2 = count > 2 ? targets[start + 2].slotArr : null;
    var d3 = count > 3 ? targets[start + 3].buffers.data : null, s3 = count > 3 ? targets[start + 3].slotArr : null;
    var d4 = count > 4 ? targets[start + 4].buffers.data : null, s4 = count > 4 ? targets[start + 4].slotArr : null;

    if (fLen === 0 && cOff >= 0) {
      coRange0(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, startRow, endRow);
    } else if (fLen === 1) {
      coRange1(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, offs[0], cols[0], startRow, endRow);
    } else if (fLen === 2) {
      coRange2(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, offs[0], offs[1], cols[0], cols[1], startRow, endRow);
    } else if (fLen === 3) {
      coRange3(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, offs[0], offs[1], offs[2], cols[0], cols[1], cols[2], startRow, endRow);
    } else if (fLen === 4) {
      coRange4(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, offs[0], offs[1], offs[2], offs[3], cols[0], cols[1], cols[2], cols[3], startRow, endRow);
    } else if (fLen === 5) {
      coRange5(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, offs[0], offs[1], offs[2], offs[3], offs[4], cols[0], cols[1], cols[2], cols[3], cols[4], startRow, endRow);
    } else if (fLen === 6) {
      coRange6(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, offs[0], offs[1], offs[2], offs[3], offs[4], offs[5], cols[0], cols[1], cols[2], cols[3], cols[4], cols[5], startRow, endRow);
    }
  }

  function coIdx0(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, rowIndexes, rowCount, sign) {
    for (var j = 0, i; j < rowCount; ++j) {
      i = rowIndexes[j];
      d0[s0[i] * stride + cOff] += sign;
      if (count > 1) d1[s1[i] * stride + cOff] += sign;
      if (count > 2) d2[s2[i] * stride + cOff] += sign;
      if (count > 3) d3[s3[i] * stride + cOff] += sign;
      if (count > 4) d4[s4[i] * stride + cOff] += sign;
    }
    if (kpiData) kpiData[cOff] += sign * rowCount;
  }

  function coIdx1Add(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, o0, col0, rowIndexes, rowCount) {
    var j, i, o, v0, k0 = 0, hasC = cOff >= 0;
    for (j = 0; j < rowCount; ++j) {
      i = rowIndexes[j]; v0 = col0[i]; k0 += v0;
      o = s0[i] * stride; if (hasC) d0[o + cOff] += 1; d0[o + o0] += v0;
      if (count > 1) { o = s1[i] * stride; if (hasC) d1[o + cOff] += 1; d1[o + o0] += v0; }
      if (count > 2) { o = s2[i] * stride; if (hasC) d2[o + cOff] += 1; d2[o + o0] += v0; }
      if (count > 3) { o = s3[i] * stride; if (hasC) d3[o + cOff] += 1; d3[o + o0] += v0; }
      if (count > 4) { o = s4[i] * stride; if (hasC) d4[o + cOff] += 1; d4[o + o0] += v0; }
    }
    if (kpiData) { if (hasC) kpiData[cOff] += rowCount; kpiData[o0] += k0; }
  }

  function coIdx1Sub(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, o0, col0, rowIndexes, rowCount) {
    var j, i, o, v0, k0 = 0, hasC = cOff >= 0;
    for (j = 0; j < rowCount; ++j) {
      i = rowIndexes[j]; v0 = col0[i]; k0 += v0;
      o = s0[i] * stride; if (hasC) d0[o + cOff] -= 1; d0[o + o0] -= v0;
      if (count > 1) { o = s1[i] * stride; if (hasC) d1[o + cOff] -= 1; d1[o + o0] -= v0; }
      if (count > 2) { o = s2[i] * stride; if (hasC) d2[o + cOff] -= 1; d2[o + o0] -= v0; }
      if (count > 3) { o = s3[i] * stride; if (hasC) d3[o + cOff] -= 1; d3[o + o0] -= v0; }
      if (count > 4) { o = s4[i] * stride; if (hasC) d4[o + cOff] -= 1; d4[o + o0] -= v0; }
    }
    if (kpiData) { if (hasC) kpiData[cOff] -= rowCount; kpiData[o0] -= k0; }
  }

  function coIdx2Add(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, p0, p1, a0, a1, rowIndexes, rowCount) {
    var j, i, o, v0, v1, k0 = 0, k1 = 0, hasC = cOff >= 0;
    for (j = 0; j < rowCount; ++j) {
      i = rowIndexes[j]; v0 = a0[i]; v1 = a1[i]; k0 += v0; k1 += v1;
      o = s0[i] * stride; if (hasC) d0[o + cOff] += 1; d0[o + p0] += v0; d0[o + p1] += v1;
      if (count > 1) { o = s1[i] * stride; if (hasC) d1[o + cOff] += 1; d1[o + p0] += v0; d1[o + p1] += v1; }
      if (count > 2) { o = s2[i] * stride; if (hasC) d2[o + cOff] += 1; d2[o + p0] += v0; d2[o + p1] += v1; }
      if (count > 3) { o = s3[i] * stride; if (hasC) d3[o + cOff] += 1; d3[o + p0] += v0; d3[o + p1] += v1; }
      if (count > 4) { o = s4[i] * stride; if (hasC) d4[o + cOff] += 1; d4[o + p0] += v0; d4[o + p1] += v1; }
    }
    if (kpiData) { if (hasC) kpiData[cOff] += rowCount; kpiData[p0] += k0; kpiData[p1] += k1; }
  }

  function coIdx2Sub(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, p0, p1, a0, a1, rowIndexes, rowCount) {
    var j, i, o, v0, v1, k0 = 0, k1 = 0, hasC = cOff >= 0;
    for (j = 0; j < rowCount; ++j) {
      i = rowIndexes[j]; v0 = a0[i]; v1 = a1[i]; k0 += v0; k1 += v1;
      o = s0[i] * stride; if (hasC) d0[o + cOff] -= 1; d0[o + p0] -= v0; d0[o + p1] -= v1;
      if (count > 1) { o = s1[i] * stride; if (hasC) d1[o + cOff] -= 1; d1[o + p0] -= v0; d1[o + p1] -= v1; }
      if (count > 2) { o = s2[i] * stride; if (hasC) d2[o + cOff] -= 1; d2[o + p0] -= v0; d2[o + p1] -= v1; }
      if (count > 3) { o = s3[i] * stride; if (hasC) d3[o + cOff] -= 1; d3[o + p0] -= v0; d3[o + p1] -= v1; }
      if (count > 4) { o = s4[i] * stride; if (hasC) d4[o + cOff] -= 1; d4[o + p0] -= v0; d4[o + p1] -= v1; }
    }
    if (kpiData) { if (hasC) kpiData[cOff] -= rowCount; kpiData[p0] -= k0; kpiData[p1] -= k1; }
  }

  function coIdx3Add(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, q0, q1, q2, b0, b1, b2, rowIndexes, rowCount) {
    var j, i, o, v0, v1, v2, k0 = 0, k1 = 0, k2 = 0, hasC = cOff >= 0;
    for (j = 0; j < rowCount; ++j) {
      i = rowIndexes[j]; v0 = b0[i]; v1 = b1[i]; v2 = b2[i]; k0 += v0; k1 += v1; k2 += v2;
      o = s0[i] * stride; if (hasC) d0[o + cOff] += 1; d0[o + q0] += v0; d0[o + q1] += v1; d0[o + q2] += v2;
      if (count > 1) { o = s1[i] * stride; if (hasC) d1[o + cOff] += 1; d1[o + q0] += v0; d1[o + q1] += v1; d1[o + q2] += v2; }
      if (count > 2) { o = s2[i] * stride; if (hasC) d2[o + cOff] += 1; d2[o + q0] += v0; d2[o + q1] += v1; d2[o + q2] += v2; }
      if (count > 3) { o = s3[i] * stride; if (hasC) d3[o + cOff] += 1; d3[o + q0] += v0; d3[o + q1] += v1; d3[o + q2] += v2; }
      if (count > 4) { o = s4[i] * stride; if (hasC) d4[o + cOff] += 1; d4[o + q0] += v0; d4[o + q1] += v1; d4[o + q2] += v2; }
    }
    if (kpiData) { if (hasC) kpiData[cOff] += rowCount; kpiData[q0] += k0; kpiData[q1] += k1; kpiData[q2] += k2; }
  }

  function coIdx3Sub(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, q0, q1, q2, b0, b1, b2, rowIndexes, rowCount) {
    var j, i, o, v0, v1, v2, k0 = 0, k1 = 0, k2 = 0, hasC = cOff >= 0;
    for (j = 0; j < rowCount; ++j) {
      i = rowIndexes[j]; v0 = b0[i]; v1 = b1[i]; v2 = b2[i]; k0 += v0; k1 += v1; k2 += v2;
      o = s0[i] * stride; if (hasC) d0[o + cOff] -= 1; d0[o + q0] -= v0; d0[o + q1] -= v1; d0[o + q2] -= v2;
      if (count > 1) { o = s1[i] * stride; if (hasC) d1[o + cOff] -= 1; d1[o + q0] -= v0; d1[o + q1] -= v1; d1[o + q2] -= v2; }
      if (count > 2) { o = s2[i] * stride; if (hasC) d2[o + cOff] -= 1; d2[o + q0] -= v0; d2[o + q1] -= v1; d2[o + q2] -= v2; }
      if (count > 3) { o = s3[i] * stride; if (hasC) d3[o + cOff] -= 1; d3[o + q0] -= v0; d3[o + q1] -= v1; d3[o + q2] -= v2; }
      if (count > 4) { o = s4[i] * stride; if (hasC) d4[o + cOff] -= 1; d4[o + q0] -= v0; d4[o + q1] -= v1; d4[o + q2] -= v2; }
    }
    if (kpiData) { if (hasC) kpiData[cOff] -= rowCount; kpiData[q0] -= k0; kpiData[q1] -= k1; kpiData[q2] -= k2; }
  }

  function coIdx4Add(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, r0, r1, r2, r3, c0, c1, c2, c3, rowIndexes, rowCount) {
    var j, i, o, v0, v1, v2, v3, k0 = 0, k1 = 0, k2 = 0, k3 = 0, hasC = cOff >= 0;
    if (hasC && count === 5) {
      for (j = 0; j < rowCount; ++j) {
        i = rowIndexes[j];
        v0 = c0[i]; v1 = c1[i]; v2 = c2[i]; v3 = c3[i];
        k0 += v0; k1 += v1; k2 += v2; k3 += v3;
        o = s0[i] * stride; d0[o + cOff] += 1; d0[o + r0] += v0; d0[o + r1] += v1; d0[o + r2] += v2; d0[o + r3] += v3;
        o = s1[i] * stride; d1[o + cOff] += 1; d1[o + r0] += v0; d1[o + r1] += v1; d1[o + r2] += v2; d1[o + r3] += v3;
        o = s2[i] * stride; d2[o + cOff] += 1; d2[o + r0] += v0; d2[o + r1] += v1; d2[o + r2] += v2; d2[o + r3] += v3;
        o = s3[i] * stride; d3[o + cOff] += 1; d3[o + r0] += v0; d3[o + r1] += v1; d3[o + r2] += v2; d3[o + r3] += v3;
        o = s4[i] * stride; d4[o + cOff] += 1; d4[o + r0] += v0; d4[o + r1] += v1; d4[o + r2] += v2; d4[o + r3] += v3;
      }
    } else {
      for (j = 0; j < rowCount; ++j) {
        i = rowIndexes[j];
        v0 = c0[i]; v1 = c1[i]; v2 = c2[i]; v3 = c3[i];
        k0 += v0; k1 += v1; k2 += v2; k3 += v3;
        o = s0[i] * stride; if (hasC) d0[o + cOff] += 1; d0[o + r0] += v0; d0[o + r1] += v1; d0[o + r2] += v2; d0[o + r3] += v3;
        if (count > 1) { o = s1[i] * stride; if (hasC) d1[o + cOff] += 1; d1[o + r0] += v0; d1[o + r1] += v1; d1[o + r2] += v2; d1[o + r3] += v3; }
        if (count > 2) { o = s2[i] * stride; if (hasC) d2[o + cOff] += 1; d2[o + r0] += v0; d2[o + r1] += v1; d2[o + r2] += v2; d2[o + r3] += v3; }
        if (count > 3) { o = s3[i] * stride; if (hasC) d3[o + cOff] += 1; d3[o + r0] += v0; d3[o + r1] += v1; d3[o + r2] += v2; d3[o + r3] += v3; }
        if (count > 4) { o = s4[i] * stride; if (hasC) d4[o + cOff] += 1; d4[o + r0] += v0; d4[o + r1] += v1; d4[o + r2] += v2; d4[o + r3] += v3; }
      }
    }
    if (kpiData) { if (hasC) kpiData[cOff] += rowCount; kpiData[r0] += k0; kpiData[r1] += k1; kpiData[r2] += k2; kpiData[r3] += k3; }
  }

  function coIdx4Sub(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, r0, r1, r2, r3, c0, c1, c2, c3, rowIndexes, rowCount) {
    var j, i, o, v0, v1, v2, v3, k0 = 0, k1 = 0, k2 = 0, k3 = 0, hasC = cOff >= 0;
    if (hasC && count === 5) {
      for (j = 0; j < rowCount; ++j) {
        i = rowIndexes[j];
        v0 = c0[i]; v1 = c1[i]; v2 = c2[i]; v3 = c3[i];
        k0 += v0; k1 += v1; k2 += v2; k3 += v3;
        o = s0[i] * stride; d0[o + cOff] -= 1; d0[o + r0] -= v0; d0[o + r1] -= v1; d0[o + r2] -= v2; d0[o + r3] -= v3;
        o = s1[i] * stride; d1[o + cOff] -= 1; d1[o + r0] -= v0; d1[o + r1] -= v1; d1[o + r2] -= v2; d1[o + r3] -= v3;
        o = s2[i] * stride; d2[o + cOff] -= 1; d2[o + r0] -= v0; d2[o + r1] -= v1; d2[o + r2] -= v2; d2[o + r3] -= v3;
        o = s3[i] * stride; d3[o + cOff] -= 1; d3[o + r0] -= v0; d3[o + r1] -= v1; d3[o + r2] -= v2; d3[o + r3] -= v3;
        o = s4[i] * stride; d4[o + cOff] -= 1; d4[o + r0] -= v0; d4[o + r1] -= v1; d4[o + r2] -= v2; d4[o + r3] -= v3;
      }
    } else {
      for (j = 0; j < rowCount; ++j) {
        i = rowIndexes[j];
        v0 = c0[i]; v1 = c1[i]; v2 = c2[i]; v3 = c3[i];
        k0 += v0; k1 += v1; k2 += v2; k3 += v3;
        o = s0[i] * stride; if (hasC) d0[o + cOff] -= 1; d0[o + r0] -= v0; d0[o + r1] -= v1; d0[o + r2] -= v2; d0[o + r3] -= v3;
        if (count > 1) { o = s1[i] * stride; if (hasC) d1[o + cOff] -= 1; d1[o + r0] -= v0; d1[o + r1] -= v1; d1[o + r2] -= v2; d1[o + r3] -= v3; }
        if (count > 2) { o = s2[i] * stride; if (hasC) d2[o + cOff] -= 1; d2[o + r0] -= v0; d2[o + r1] -= v1; d2[o + r2] -= v2; d2[o + r3] -= v3; }
        if (count > 3) { o = s3[i] * stride; if (hasC) d3[o + cOff] -= 1; d3[o + r0] -= v0; d3[o + r1] -= v1; d3[o + r2] -= v2; d3[o + r3] -= v3; }
        if (count > 4) { o = s4[i] * stride; if (hasC) d4[o + cOff] -= 1; d4[o + r0] -= v0; d4[o + r1] -= v1; d4[o + r2] -= v2; d4[o + r3] -= v3; }
      }
    }
    if (kpiData) { if (hasC) kpiData[cOff] -= rowCount; kpiData[r0] -= k0; kpiData[r1] -= k1; kpiData[r2] -= k2; kpiData[r3] -= k3; }
  }

  function coIdx5Add(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, t0, t1, t2, t3, t4, e0, e1, e2, e3, e4, rowIndexes, rowCount) {
    var j, i, o, v0, v1, v2, v3, v4, k0 = 0, k1 = 0, k2 = 0, k3 = 0, k4 = 0, hasC = cOff >= 0;
    if (hasC && count === 5) {
      for (j = 0; j < rowCount; ++j) {
        i = rowIndexes[j];
        v0 = e0[i]; v1 = e1[i]; v2 = e2[i]; v3 = e3[i]; v4 = e4[i];
        k0 += v0; k1 += v1; k2 += v2; k3 += v3; k4 += v4;
        o = s0[i] * stride; d0[o + cOff] += 1; d0[o + t0] += v0; d0[o + t1] += v1; d0[o + t2] += v2; d0[o + t3] += v3; d0[o + t4] += v4;
        o = s1[i] * stride; d1[o + cOff] += 1; d1[o + t0] += v0; d1[o + t1] += v1; d1[o + t2] += v2; d1[o + t3] += v3; d1[o + t4] += v4;
        o = s2[i] * stride; d2[o + cOff] += 1; d2[o + t0] += v0; d2[o + t1] += v1; d2[o + t2] += v2; d2[o + t3] += v3; d2[o + t4] += v4;
        o = s3[i] * stride; d3[o + cOff] += 1; d3[o + t0] += v0; d3[o + t1] += v1; d3[o + t2] += v2; d3[o + t3] += v3; d3[o + t4] += v4;
        o = s4[i] * stride; d4[o + cOff] += 1; d4[o + t0] += v0; d4[o + t1] += v1; d4[o + t2] += v2; d4[o + t3] += v3; d4[o + t4] += v4;
      }
    } else {
      for (j = 0; j < rowCount; ++j) {
        i = rowIndexes[j];
        v0 = e0[i]; v1 = e1[i]; v2 = e2[i]; v3 = e3[i]; v4 = e4[i];
        k0 += v0; k1 += v1; k2 += v2; k3 += v3; k4 += v4;
        o = s0[i] * stride; if (hasC) d0[o + cOff] += 1; d0[o + t0] += v0; d0[o + t1] += v1; d0[o + t2] += v2; d0[o + t3] += v3; d0[o + t4] += v4;
        if (count > 1) { o = s1[i] * stride; if (hasC) d1[o + cOff] += 1; d1[o + t0] += v0; d1[o + t1] += v1; d1[o + t2] += v2; d1[o + t3] += v3; d1[o + t4] += v4; }
        if (count > 2) { o = s2[i] * stride; if (hasC) d2[o + cOff] += 1; d2[o + t0] += v0; d2[o + t1] += v1; d2[o + t2] += v2; d2[o + t3] += v3; d2[o + t4] += v4; }
        if (count > 3) { o = s3[i] * stride; if (hasC) d3[o + cOff] += 1; d3[o + t0] += v0; d3[o + t1] += v1; d3[o + t2] += v2; d3[o + t3] += v3; d3[o + t4] += v4; }
        if (count > 4) { o = s4[i] * stride; if (hasC) d4[o + cOff] += 1; d4[o + t0] += v0; d4[o + t1] += v1; d4[o + t2] += v2; d4[o + t3] += v3; d4[o + t4] += v4; }
      }
    }
    if (kpiData) { if (hasC) kpiData[cOff] += rowCount; kpiData[t0] += k0; kpiData[t1] += k1; kpiData[t2] += k2; kpiData[t3] += k3; kpiData[t4] += k4; }
  }

  function coIdx5Sub(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, t0, t1, t2, t3, t4, e0, e1, e2, e3, e4, rowIndexes, rowCount) {
    var j, i, o, v0, v1, v2, v3, v4, k0 = 0, k1 = 0, k2 = 0, k3 = 0, k4 = 0, hasC = cOff >= 0;
    if (hasC && count === 5) {
      for (j = 0; j < rowCount; ++j) {
        i = rowIndexes[j];
        v0 = e0[i]; v1 = e1[i]; v2 = e2[i]; v3 = e3[i]; v4 = e4[i];
        k0 += v0; k1 += v1; k2 += v2; k3 += v3; k4 += v4;
        o = s0[i] * stride; d0[o + cOff] -= 1; d0[o + t0] -= v0; d0[o + t1] -= v1; d0[o + t2] -= v2; d0[o + t3] -= v3; d0[o + t4] -= v4;
        o = s1[i] * stride; d1[o + cOff] -= 1; d1[o + t0] -= v0; d1[o + t1] -= v1; d1[o + t2] -= v2; d1[o + t3] -= v3; d1[o + t4] -= v4;
        o = s2[i] * stride; d2[o + cOff] -= 1; d2[o + t0] -= v0; d2[o + t1] -= v1; d2[o + t2] -= v2; d2[o + t3] -= v3; d2[o + t4] -= v4;
        o = s3[i] * stride; d3[o + cOff] -= 1; d3[o + t0] -= v0; d3[o + t1] -= v1; d3[o + t2] -= v2; d3[o + t3] -= v3; d3[o + t4] -= v4;
        o = s4[i] * stride; d4[o + cOff] -= 1; d4[o + t0] -= v0; d4[o + t1] -= v1; d4[o + t2] -= v2; d4[o + t3] -= v3; d4[o + t4] -= v4;
      }
    } else {
      for (j = 0; j < rowCount; ++j) {
        i = rowIndexes[j];
        v0 = e0[i]; v1 = e1[i]; v2 = e2[i]; v3 = e3[i]; v4 = e4[i];
        k0 += v0; k1 += v1; k2 += v2; k3 += v3; k4 += v4;
        o = s0[i] * stride; if (hasC) d0[o + cOff] -= 1; d0[o + t0] -= v0; d0[o + t1] -= v1; d0[o + t2] -= v2; d0[o + t3] -= v3; d0[o + t4] -= v4;
        if (count > 1) { o = s1[i] * stride; if (hasC) d1[o + cOff] -= 1; d1[o + t0] -= v0; d1[o + t1] -= v1; d1[o + t2] -= v2; d1[o + t3] -= v3; d1[o + t4] -= v4; }
        if (count > 2) { o = s2[i] * stride; if (hasC) d2[o + cOff] -= 1; d2[o + t0] -= v0; d2[o + t1] -= v1; d2[o + t2] -= v2; d2[o + t3] -= v3; d2[o + t4] -= v4; }
        if (count > 3) { o = s3[i] * stride; if (hasC) d3[o + cOff] -= 1; d3[o + t0] -= v0; d3[o + t1] -= v1; d3[o + t2] -= v2; d3[o + t3] -= v3; d3[o + t4] -= v4; }
        if (count > 4) { o = s4[i] * stride; if (hasC) d4[o + cOff] -= 1; d4[o + t0] -= v0; d4[o + t1] -= v1; d4[o + t2] -= v2; d4[o + t3] -= v3; d4[o + t4] -= v4; }
      }
    }
    if (kpiData) { if (hasC) kpiData[cOff] -= rowCount; kpiData[t0] -= k0; kpiData[t1] -= k1; kpiData[t2] -= k2; kpiData[t3] -= k3; kpiData[t4] -= k4; }
  }

  function coIdx6Add(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, t0, t1, t2, t3, t4, t5, e0, e1, e2, e3, e4, e5, rowIndexes, rowCount) {
    var j, i, o, v0, v1, v2, v3, v4, v5, k0 = 0, k1 = 0, k2 = 0, k3 = 0, k4 = 0, k5 = 0, hasC = cOff >= 0;
    for (j = 0; j < rowCount; ++j) {
      i = rowIndexes[j];
      v0 = e0[i]; v1 = e1[i]; v2 = e2[i]; v3 = e3[i]; v4 = e4[i]; v5 = e5[i];
      k0 += v0; k1 += v1; k2 += v2; k3 += v3; k4 += v4; k5 += v5;
      o = s0[i] * stride; if (hasC) d0[o + cOff] += 1; d0[o + t0] += v0; d0[o + t1] += v1; d0[o + t2] += v2; d0[o + t3] += v3; d0[o + t4] += v4; d0[o + t5] += v5;
      if (count > 1) { o = s1[i] * stride; if (hasC) d1[o + cOff] += 1; d1[o + t0] += v0; d1[o + t1] += v1; d1[o + t2] += v2; d1[o + t3] += v3; d1[o + t4] += v4; d1[o + t5] += v5; }
      if (count > 2) { o = s2[i] * stride; if (hasC) d2[o + cOff] += 1; d2[o + t0] += v0; d2[o + t1] += v1; d2[o + t2] += v2; d2[o + t3] += v3; d2[o + t4] += v4; d2[o + t5] += v5; }
      if (count > 3) { o = s3[i] * stride; if (hasC) d3[o + cOff] += 1; d3[o + t0] += v0; d3[o + t1] += v1; d3[o + t2] += v2; d3[o + t3] += v3; d3[o + t4] += v4; d3[o + t5] += v5; }
      if (count > 4) { o = s4[i] * stride; if (hasC) d4[o + cOff] += 1; d4[o + t0] += v0; d4[o + t1] += v1; d4[o + t2] += v2; d4[o + t3] += v3; d4[o + t4] += v4; d4[o + t5] += v5; }
    }
    if (kpiData) { if (hasC) kpiData[cOff] += rowCount; kpiData[t0] += k0; kpiData[t1] += k1; kpiData[t2] += k2; kpiData[t3] += k3; kpiData[t4] += k4; kpiData[t5] += k5; }
  }

  function coIdx6Sub(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, t0, t1, t2, t3, t4, t5, e0, e1, e2, e3, e4, e5, rowIndexes, rowCount) {
    var j, i, o, v0, v1, v2, v3, v4, v5, k0 = 0, k1 = 0, k2 = 0, k3 = 0, k4 = 0, k5 = 0, hasC = cOff >= 0;
    for (j = 0; j < rowCount; ++j) {
      i = rowIndexes[j];
      v0 = e0[i]; v1 = e1[i]; v2 = e2[i]; v3 = e3[i]; v4 = e4[i]; v5 = e5[i];
      k0 += v0; k1 += v1; k2 += v2; k3 += v3; k4 += v4; k5 += v5;
      o = s0[i] * stride; if (hasC) d0[o + cOff] -= 1; d0[o + t0] -= v0; d0[o + t1] -= v1; d0[o + t2] -= v2; d0[o + t3] -= v3; d0[o + t4] -= v4; d0[o + t5] -= v5;
      if (count > 1) { o = s1[i] * stride; if (hasC) d1[o + cOff] -= 1; d1[o + t0] -= v0; d1[o + t1] -= v1; d1[o + t2] -= v2; d1[o + t3] -= v3; d1[o + t4] -= v4; d1[o + t5] -= v5; }
      if (count > 2) { o = s2[i] * stride; if (hasC) d2[o + cOff] -= 1; d2[o + t0] -= v0; d2[o + t1] -= v1; d2[o + t2] -= v2; d2[o + t3] -= v3; d2[o + t4] -= v4; d2[o + t5] -= v5; }
      if (count > 3) { o = s3[i] * stride; if (hasC) d3[o + cOff] -= 1; d3[o + t0] -= v0; d3[o + t1] -= v1; d3[o + t2] -= v2; d3[o + t3] -= v3; d3[o + t4] -= v4; d3[o + t5] -= v5; }
      if (count > 4) { o = s4[i] * stride; if (hasC) d4[o + cOff] -= 1; d4[o + t0] -= v0; d4[o + t1] -= v1; d4[o + t2] -= v2; d4[o + t3] -= v3; d4[o + t4] -= v4; d4[o + t5] -= v5; }
    }
    if (kpiData) { if (hasC) kpiData[cOff] -= rowCount; kpiData[t0] -= k0; kpiData[t1] -= k1; kpiData[t2] -= k2; kpiData[t3] -= k3; kpiData[t4] -= k4; kpiData[t5] -= k5; }
  }

  function coScanRunIdx(targets, start, count, kpiData, stride, cOff, offs, cols, rowIndexes, rowCount, add) {
    var fLen = cols.length;
    var d0 = targets[start].buffers.data, s0 = targets[start].slotArr;
    var d1 = count > 1 ? targets[start + 1].buffers.data : null, s1 = count > 1 ? targets[start + 1].slotArr : null;
    var d2 = count > 2 ? targets[start + 2].buffers.data : null, s2 = count > 2 ? targets[start + 2].slotArr : null;
    var d3 = count > 3 ? targets[start + 3].buffers.data : null, s3 = count > 3 ? targets[start + 3].slotArr : null;
    var d4 = count > 4 ? targets[start + 4].buffers.data : null, s4 = count > 4 ? targets[start + 4].slotArr : null;

    if (fLen === 0 && cOff >= 0) {
      coIdx0(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, rowIndexes, rowCount, add ? 1 : -1);
    } else if (fLen === 1) {
      if (add) coIdx1Add(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, offs[0], cols[0], rowIndexes, rowCount);
      else coIdx1Sub(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, offs[0], cols[0], rowIndexes, rowCount);
    } else if (fLen === 2) {
      if (add) coIdx2Add(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, offs[0], offs[1], cols[0], cols[1], rowIndexes, rowCount);
      else coIdx2Sub(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, offs[0], offs[1], cols[0], cols[1], rowIndexes, rowCount);
    } else if (fLen === 3) {
      if (add) coIdx3Add(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, offs[0], offs[1], offs[2], cols[0], cols[1], cols[2], rowIndexes, rowCount);
      else coIdx3Sub(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, offs[0], offs[1], offs[2], cols[0], cols[1], cols[2], rowIndexes, rowCount);
    } else if (fLen === 4) {
      if (add) coIdx4Add(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, offs[0], offs[1], offs[2], offs[3], cols[0], cols[1], cols[2], cols[3], rowIndexes, rowCount);
      else coIdx4Sub(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, offs[0], offs[1], offs[2], offs[3], cols[0], cols[1], cols[2], cols[3], rowIndexes, rowCount);
    } else if (fLen === 5) {
      if (add) coIdx5Add(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, offs[0], offs[1], offs[2], offs[3], offs[4], cols[0], cols[1], cols[2], cols[3], cols[4], rowIndexes, rowCount);
      else coIdx5Sub(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, offs[0], offs[1], offs[2], offs[3], offs[4], cols[0], cols[1], cols[2], cols[3], cols[4], rowIndexes, rowCount);
    } else if (fLen === 6) {
      if (add) coIdx6Add(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, offs[0], offs[1], offs[2], offs[3], offs[4], offs[5], cols[0], cols[1], cols[2], cols[3], cols[4], cols[5], rowIndexes, rowCount);
      else coIdx6Sub(d0, s0, d1, s1, d2, s2, d3, s3, d4, s4, count, kpiData, stride, cOff, offs[0], offs[1], offs[2], offs[3], offs[4], offs[5], cols[0], cols[1], cols[2], cols[3], cols[4], cols[5], rowIndexes, rowCount);
    }
  }

  var _wasmColPtrs = [0, 0, 0, 0, 0, 0];
  var _wasmDPtrs = [0, 0, 0, 0, 0];
  var _wasmSPtrs = [0, 0, 0, 0, 0];

  function prefetchPlanColumns(plan, getNumericColumn) {
    var i, sf = plan.sumFields, nz = plan.avgNzFields;
    for (i = 0; i < sf.length; ++i) getNumericColumn(sf[i]);
    for (i = 0; i < nz.length; ++i) getNumericColumn(nz[i]);
  }

  function liveU32(arr, handleOrCache) {
    if (!handleOrCache) return arr;
    if (handleOrCache._wasmHandle && handleOrCache._wasmHandle.alive) return handleOrCache._wasmHandle.view;
    if (handleOrCache.alive && handleOrCache.view) return handleOrCache.view;
    return arr;
  }

  function resolveWasmColPtrs(plan, getNumericColumn, wasmEngine) {
    if (plan.avgNzFields.length > 0 || plan.sumFields.length > 6) return -1;
    var sumFields = plan.sumFields;
    var fLen = sumFields.length;
    for (var i = 0; i < fLen; ++i) {
      var col = getNumericColumn(sumFields[i]);
      if (!col || col.hasNaN) return -1;
      var p = wasmEngine.ensureF64Ptr(col, col.length);
      if (p < 0) return -1;
      _wasmColPtrs[i] = p;
    }
    return fLen;
  }

  function reduceMultiGroupsRange(targets, kpiBuffers, plan, getNumericColumn, startRow, endRow, wasmEngine) {
    if (endRow <= startRow) return;
    var i, total = targets.length;
    var stride = plan.stride;
    var cOff = plan.fastCountOff;
    var offs = plan.sumFieldOffs;
    var extra = plan.extraAvgOffs;

    if (wasmEngine) {
      var wFLen = resolveWasmColPtrs(plan, getNumericColumn, wasmEngine);
      if (wFLen >= 0) {
        var allWasm = !kpiBuffers || (kpiBuffers._wasmHandle && kpiBuffers._wasmHandle.alive);
        var allSPtrs = allWasm ? new Array(total) : null;
        for (i = 0; allWasm && i < total; ++i) {
          var t = targets[i];
          if (!t.buffers || !t.buffers._wasmHandle || !t.buffers._wasmHandle.alive) {
            allWasm = false;
            break;
          }
          var sp = wasmEngine.ensureU32Ptr(t.slotArr, endRow, t.slotCache);
          if (sp < 0) {
            allWasm = false;
            break;
          }
          allSPtrs[i] = sp;
        }
        if (allWasm) {
          var kpiPtr = kpiBuffers ? kpiBuffers._wasmHandle.ptr : 0;
          var wPos = 0;
          while (wPos < total) {
            var wChunk = total - wPos;
            if (wChunk > 5) wChunk = 5;
            for (var wc = 0; wc < wChunk; ++wc) {
              _wasmDPtrs[wc] = targets[wPos + wc].buffers._wasmHandle.ptr;
              _wasmSPtrs[wc] = allSPtrs[wPos + wc];
            }
            wasmEngine.coScanRange(_wasmDPtrs, _wasmSPtrs, wChunk, wPos === 0 ? kpiPtr : 0, stride, cOff, offs, _wasmColPtrs, wFLen, startRow, endRow);
            wPos += wChunk;
          }
          if (extra.length > 0) {
            for (i = 0; i < total; ++i) {
              mirrorExtraAvgCounts(targets[i].buffers.data, stride, targets[i].slotCount, cOff, extra);
            }
            if (kpiBuffers) {
              mirrorExtraAvgCounts(kpiBuffers.data, stride, 1, cOff, extra);
            }
          }
          return;
        }
      }
    }

    prefetchPlanColumns(plan, getNumericColumn);
    for (i = 0; i < total; ++i) {
      targets[i].slotArr = liveU32(targets[i].slotArr, targets[i].slotCache);
    }
    var cols = resolveFastColumns(plan, getNumericColumn);
    if (!cols) {
      for (i = 0; i < total; ++i) {
        reduceGroupedRange(targets[i].buffers, plan, getNumericColumn, targets[i].slotArr, startRow, endRow, targets[i].slotCount, wasmEngine, targets[i].slotCache);
      }
      if (kpiBuffers) {
        reduceScalarRange(kpiBuffers, plan, getNumericColumn, startRow, endRow, wasmEngine);
      }
      return;
    }
    var kpiData = kpiBuffers ? kpiBuffers.data : null;
    var pos = 0;
    while (pos < total) {
      var chunk = total - pos;
      if (chunk > 5) chunk = 5;
      coScanRunRange(targets, pos, chunk, pos === 0 ? kpiData : null, stride, cOff, offs, cols, startRow, endRow);
      pos += chunk;
    }
    if (extra.length > 0) {
      for (i = 0; i < total; ++i) {
        mirrorExtraAvgCounts(targets[i].buffers.data, stride, targets[i].slotCount, cOff, extra);
      }
      if (kpiData) {
        mirrorExtraAvgCounts(kpiData, stride, 1, cOff, extra);
      }
    }
  }

  function reduceMultiGroupsAll(targets, kpiBuffers, plan, getNumericColumn, n, wasmEngine) {
    reduceMultiGroupsRange(targets, kpiBuffers, plan, getNumericColumn, 0, n, wasmEngine);
  }

  function reduceMultiGroupsIndexed(targets, kpiBuffers, plan, getNumericColumn, rowIndexes, rowCount, delta, wasmEngine, rowIndexesHandle) {
    if (!rowCount) return;
    var i, total = targets.length;
    var stride = plan.stride;
    var cOff = plan.fastCountOff;
    var offs = plan.sumFieldOffs;
    var extra = plan.extraAvgOffs;
    var add = delta > 0;

    if (wasmEngine && rowIndexesHandle && rowIndexesHandle.alive) {
      var wFLen = resolveWasmColPtrs(plan, getNumericColumn, wasmEngine);
      if (wFLen >= 0) {
        var allWasm = !kpiBuffers || (kpiBuffers._wasmHandle && kpiBuffers._wasmHandle.alive);
        var allSPtrs = allWasm ? new Array(total) : null;
        for (i = 0; allWasm && i < total; ++i) {
          var t = targets[i];
          if (!t.buffers || !t.buffers._wasmHandle || !t.buffers._wasmHandle.alive) {
            allWasm = false;
            break;
          }
          var sp = wasmEngine.ensureU32Ptr(t.slotArr, t.slotLen || t.slotArr.length, t.slotCache);
          if (sp < 0) {
            allWasm = false;
            break;
          }
          allSPtrs[i] = sp;
        }
        if (allWasm) {
          var kpiPtr = kpiBuffers ? kpiBuffers._wasmHandle.ptr : 0;
          var idxPtr = rowIndexesHandle.ptr;
          var wPos = 0;
          while (wPos < total) {
            var wChunk = total - wPos;
            if (wChunk > 5) wChunk = 5;
            for (var wc = 0; wc < wChunk; ++wc) {
              _wasmDPtrs[wc] = targets[wPos + wc].buffers._wasmHandle.ptr;
              _wasmSPtrs[wc] = allSPtrs[wPos + wc];
            }
            wasmEngine.coScanIdx(_wasmDPtrs, _wasmSPtrs, wChunk, wPos === 0 ? kpiPtr : 0, stride, cOff, offs, _wasmColPtrs, wFLen, idxPtr, rowCount, add);
            wPos += wChunk;
          }
          if (extra.length > 0) {
            for (i = 0; i < total; ++i) {
              mirrorExtraAvgCounts(targets[i].buffers.data, stride, targets[i].slotCount, cOff, extra);
            }
            if (kpiBuffers) {
              mirrorExtraAvgCounts(kpiBuffers.data, stride, 1, cOff, extra);
            }
          }
          return;
        }
      }
    }

    prefetchPlanColumns(plan, getNumericColumn);
    rowIndexes = liveU32(rowIndexes, rowIndexesHandle);
    for (i = 0; i < total; ++i) {
      targets[i].slotArr = liveU32(targets[i].slotArr, targets[i].slotCache);
    }
    var cols = resolveFastColumns(plan, getNumericColumn);
    if (!cols) {
      for (i = 0; i < total; ++i) {
        reduceGroupedIndexed(targets[i].buffers, plan, getNumericColumn, targets[i].slotArr, rowIndexes, rowCount, delta, targets[i].slotCount, wasmEngine, rowIndexesHandle, targets[i].slotCache, targets[i].slotLen);
      }
      if (kpiBuffers) {
        reduceScalarIndexed(kpiBuffers, plan, getNumericColumn, rowIndexes, rowCount, delta, rowIndexesHandle);
      }
      return;
    }
    var kpiData = kpiBuffers ? kpiBuffers.data : null;
    var pos = 0;
    while (pos < total) {
      var chunk = total - pos;
      if (chunk > 5) chunk = 5;
      coScanRunIdx(targets, pos, chunk, pos === 0 ? kpiData : null, stride, cOff, offs, cols, rowIndexes, rowCount, add);
      pos += chunk;
    }
    if (extra.length > 0) {
      for (i = 0; i < total; ++i) {
        mirrorExtraAvgCounts(targets[i].buffers.data, stride, targets[i].slotCount, cOff, extra);
      }
      if (kpiData) {
        mirrorExtraAvgCounts(kpiData, stride, 1, cOff, extra);
      }
    }
  }

  // ============================================================================
  // Public single-group & scalar dispatchers
  // ============================================================================

  function reduceGroupedRange(buffers, plan, getNumericColumn, groupIds, startRow, endRow, slotCount, wasmEngine, slotCache) {
    if (endRow <= startRow) return;
    var stride = plan.stride;
    if (wasmEngine && buffers._wasmHandle && buffers._wasmHandle.alive) {
      var wFLen = resolveWasmColPtrs(plan, getNumericColumn, wasmEngine);
      if (wFLen >= 0) {
        var sPtr = wasmEngine.ensureU32Ptr(liveU32(groupIds, slotCache), endRow, slotCache);
        if (sPtr >= 0) {
          _wasmDPtrs[0] = buffers._wasmHandle.ptr;
          _wasmSPtrs[0] = sPtr;
          wasmEngine.coScanRange(_wasmDPtrs, _wasmSPtrs, 1, 0, stride, plan.fastCountOff, plan.sumFieldOffs, _wasmColPtrs, wFLen, startRow, endRow);
          if (plan.extraAvgOffs.length > 0) {
            mirrorExtraAvgCounts(buffers.data, stride, slotCount, plan.fastCountOff, plan.extraAvgOffs);
          }
          return;
        }
      }
    }
    prefetchPlanColumns(plan, getNumericColumn);
    var data = buffers.data;
    groupIds = liveU32(groupIds, slotCache);
    var cols = resolveFastColumns(plan, getNumericColumn);
    if (cols) {
      var cOff = plan.fastCountOff;
      var offs = plan.sumFieldOffs;
      var fLen = cols.length;
      if (fLen === 0 && cOff >= 0) {
        aoCountRange(data, stride, cOff, groupIds, startRow, endRow);
      } else if (fLen === 1) {
        ao1Range(data, stride, cOff, offs[0], groupIds, cols[0], startRow, endRow);
      } else if (fLen === 2) {
        ao2Range(data, stride, cOff, offs[0], offs[1], groupIds, cols[0], cols[1], startRow, endRow);
      } else if (fLen === 3) {
        ao3Range(data, stride, cOff, offs[0], offs[1], offs[2], groupIds, cols[0], cols[1], cols[2], startRow, endRow);
      } else if (fLen === 4) {
        ao4Range(data, stride, cOff, offs[0], offs[1], offs[2], offs[3], groupIds, cols[0], cols[1], cols[2], cols[3], startRow, endRow);
      } else if (fLen === 5) {
        ao5Range(data, stride, cOff, offs[0], offs[1], offs[2], offs[3], offs[4], groupIds, cols[0], cols[1], cols[2], cols[3], cols[4], startRow, endRow);
      } else if (fLen === 6) {
        ao6Range(data, stride, cOff, offs[0], offs[1], offs[2], offs[3], offs[4], offs[5], groupIds, cols[0], cols[1], cols[2], cols[3], cols[4], cols[5], startRow, endRow);
      }
      if (plan.extraAvgOffs.length > 0) {
        mirrorExtraAvgCounts(data, stride, slotCount, cOff, plan.extraAvgOffs);
      }
      return;
    }
    aoGeneralRange(data, stride, plan, getNumericColumn, groupIds, startRow, endRow);
  }

  function reduceGroupedAll(buffers, plan, getNumericColumn, groupIds, n, slotCount, wasmEngine, slotCache) {
    reduceGroupedRange(buffers, plan, getNumericColumn, groupIds, 0, n, slotCount, wasmEngine, slotCache);
  }

  function reduceGroupedIndexed(buffers, plan, getNumericColumn, groupIds, rowIndexes, rowCount, delta, slotCount, wasmEngine, rowIndexesHandle, slotCache, slotLen) {
    if (!rowCount) return;
    var stride = plan.stride;
    var add = delta > 0;
    if (wasmEngine && buffers._wasmHandle && buffers._wasmHandle.alive && rowIndexesHandle && rowIndexesHandle.alive) {
      var wFLen = resolveWasmColPtrs(plan, getNumericColumn, wasmEngine);
      if (wFLen >= 0) {
        var sPtr = wasmEngine.ensureU32Ptr(liveU32(groupIds, slotCache), slotLen || groupIds.length, slotCache);
        if (sPtr >= 0) {
          _wasmDPtrs[0] = buffers._wasmHandle.ptr;
          _wasmSPtrs[0] = sPtr;
          wasmEngine.coScanIdx(_wasmDPtrs, _wasmSPtrs, 1, 0, stride, plan.fastCountOff, plan.sumFieldOffs, _wasmColPtrs, wFLen, rowIndexesHandle.ptr, rowCount, add);
          if (plan.extraAvgOffs.length > 0) {
            var wCapSlots = slotCount > 0 ? slotCount : buffers.capacity;
            mirrorExtraAvgCounts(buffers.data, stride, wCapSlots, plan.fastCountOff, plan.extraAvgOffs);
          }
          return;
        }
      }
    }
    prefetchPlanColumns(plan, getNumericColumn);
    var data = buffers.data;
    groupIds = liveU32(groupIds, slotCache);
    rowIndexes = liveU32(rowIndexes, rowIndexesHandle);
    var cols = resolveFastColumns(plan, getNumericColumn);
    if (cols) {
      var cOff = plan.fastCountOff;
      var offs = plan.sumFieldOffs;
      var fLen = cols.length;
      if (fLen === 0 && cOff >= 0) {
        aoCountIdx(data, stride, cOff, groupIds, rowIndexes, rowCount, add);
      } else if (fLen === 1) {
        ao1Idx(data, stride, cOff, offs[0], groupIds, cols[0], rowIndexes, rowCount, add);
      } else if (fLen === 2) {
        ao2Idx(data, stride, cOff, offs[0], offs[1], groupIds, cols[0], cols[1], rowIndexes, rowCount, add);
      } else if (fLen === 3) {
        ao3Idx(data, stride, cOff, offs[0], offs[1], offs[2], groupIds, cols[0], cols[1], cols[2], rowIndexes, rowCount, add);
      } else if (fLen === 4) {
        ao4Idx(data, stride, cOff, offs[0], offs[1], offs[2], offs[3], groupIds, cols[0], cols[1], cols[2], cols[3], rowIndexes, rowCount, add);
      } else if (fLen === 5) {
        ao5Idx(data, stride, cOff, offs[0], offs[1], offs[2], offs[3], offs[4], groupIds, cols[0], cols[1], cols[2], cols[3], cols[4], rowIndexes, rowCount, add);
      } else if (fLen === 6) {
        ao6Idx(data, stride, cOff, offs[0], offs[1], offs[2], offs[3], offs[4], offs[5], groupIds, cols[0], cols[1], cols[2], cols[3], cols[4], cols[5], rowIndexes, rowCount, add);
      }
      if (plan.extraAvgOffs.length > 0) {
        var capSlots = slotCount > 0 ? slotCount : buffers.capacity;
        mirrorExtraAvgCounts(data, stride, capSlots, cOff, plan.extraAvgOffs);
      }
      return;
    }
    aoGeneralIdx(data, stride, plan, getNumericColumn, groupIds, rowIndexes, rowCount, add);
  }

  function reduceSplitDenseRange(buffers, plan, getNumericColumn, primarySlotArr, splitCodes, splitStride, startRow, endRow, totalSlots, wasmEngine, slotCache, splitCache) {
    if (endRow <= startRow || !splitStride) return;
    var stride = plan.stride;
    if (wasmEngine && buffers._wasmHandle && buffers._wasmHandle.alive) {
      var wFLen = resolveWasmColPtrs(plan, getNumericColumn, wasmEngine);
      if (wFLen >= 0) {
        var pPtr = wasmEngine.ensureU32Ptr(liveU32(primarySlotArr, slotCache), endRow, slotCache);
        var sPtr = pPtr >= 0 ? wasmEngine.ensureU32Ptr(liveU32(splitCodes, splitCache), endRow, splitCache) : -1;
        if (pPtr >= 0 && sPtr >= 0) {
          wasmEngine.sdScanRange(buffers._wasmHandle.ptr, pPtr, sPtr, splitStride, stride, plan.fastCountOff, plan.sumFieldOffs, _wasmColPtrs, wFLen, startRow, endRow);
          if (plan.extraAvgOffs.length > 0) {
            mirrorExtraAvgCounts(buffers.data, stride, totalSlots, plan.fastCountOff, plan.extraAvgOffs);
          }
          return;
        }
      }
    }
    prefetchPlanColumns(plan, getNumericColumn);
    var data = buffers.data;
    primarySlotArr = liveU32(primarySlotArr, slotCache);
    splitCodes = liveU32(splitCodes, splitCache);
    var cols = resolveFastColumns(plan, getNumericColumn);
    if (cols) {
      var cOff = plan.fastCountOff;
      var offs = plan.sumFieldOffs;
      var fLen = cols.length;
      if (fLen === 0 && cOff >= 0) {
        for (var i = startRow; i < endRow; ++i) data[(primarySlotArr[i] * splitStride + splitCodes[i]) * stride + cOff] += 1;
      } else if (fLen === 1) {
        sd1Range(data, stride, cOff, offs[0], primarySlotArr, splitCodes, splitStride, cols[0], startRow, endRow);
      } else if (fLen === 2) {
        sd2Range(data, stride, cOff, offs[0], offs[1], primarySlotArr, splitCodes, splitStride, cols[0], cols[1], startRow, endRow);
      } else if (fLen === 3) {
        sd3Range(data, stride, cOff, offs[0], offs[1], offs[2], primarySlotArr, splitCodes, splitStride, cols[0], cols[1], cols[2], startRow, endRow);
      } else if (fLen === 4) {
        sd4Range(data, stride, cOff, offs[0], offs[1], offs[2], offs[3], primarySlotArr, splitCodes, splitStride, cols[0], cols[1], cols[2], cols[3], startRow, endRow);
      } else if (fLen === 5) {
        sd5Range(data, stride, cOff, offs[0], offs[1], offs[2], offs[3], offs[4], primarySlotArr, splitCodes, splitStride, cols[0], cols[1], cols[2], cols[3], cols[4], startRow, endRow);
      } else if (fLen === 6) {
        sd6Range(data, stride, cOff, offs[0], offs[1], offs[2], offs[3], offs[4], offs[5], primarySlotArr, splitCodes, splitStride, cols[0], cols[1], cols[2], cols[3], cols[4], cols[5], startRow, endRow);
      }
      if (plan.extraAvgOffs.length > 0) {
        mirrorExtraAvgCounts(data, stride, totalSlots, cOff, plan.extraAvgOffs);
      }
      return;
    }
    sdGeneralRange(data, stride, plan, getNumericColumn, primarySlotArr, splitCodes, splitStride, startRow, endRow);
  }

  function reduceSplitDenseAll(buffers, plan, getNumericColumn, primarySlotArr, splitCodes, splitStride, n, totalSlots, wasmEngine, slotCache, splitCache) {
    reduceSplitDenseRange(buffers, plan, getNumericColumn, primarySlotArr, splitCodes, splitStride, 0, n, totalSlots, wasmEngine, slotCache, splitCache);
  }

  function reduceSplitDenseIndexed(buffers, plan, getNumericColumn, primarySlotArr, splitCodes, splitStride, rowIndexes, rowCount, delta, totalSlots, wasmEngine, rowIndexesHandle, slotCache, splitCache, slotLen) {
    if (!rowCount || !splitStride) return;
    var stride = plan.stride;
    var add = delta > 0;
    if (wasmEngine && buffers._wasmHandle && buffers._wasmHandle.alive && rowIndexesHandle && rowIndexesHandle.alive) {
      var wFLen = resolveWasmColPtrs(plan, getNumericColumn, wasmEngine);
      if (wFLen >= 0) {
        var livePS = liveU32(primarySlotArr, slotCache);
        var liveSC = liveU32(splitCodes, splitCache);
        var lenHint = slotLen || livePS.length;
        var pPtr = wasmEngine.ensureU32Ptr(livePS, lenHint, slotCache);
        var sPtr = pPtr >= 0 ? wasmEngine.ensureU32Ptr(liveSC, lenHint, splitCache) : -1;
        if (pPtr >= 0 && sPtr >= 0) {
          wasmEngine.sdScanIdx(buffers._wasmHandle.ptr, pPtr, sPtr, splitStride, stride, plan.fastCountOff, plan.sumFieldOffs, _wasmColPtrs, wFLen, rowIndexesHandle.ptr, rowCount, add);
          if (plan.extraAvgOffs.length > 0) {
            var wCapSlots = totalSlots > 0 ? totalSlots : buffers.capacity;
            mirrorExtraAvgCounts(buffers.data, stride, wCapSlots, plan.fastCountOff, plan.extraAvgOffs);
          }
          return;
        }
      }
    }
    prefetchPlanColumns(plan, getNumericColumn);
    var data = buffers.data;
    primarySlotArr = liveU32(primarySlotArr, slotCache);
    splitCodes = liveU32(splitCodes, splitCache);
    rowIndexes = liveU32(rowIndexes, rowIndexesHandle);
    var cols = resolveFastColumns(plan, getNumericColumn);
    if (cols) {
      var cOff = plan.fastCountOff;
      var offs = plan.sumFieldOffs;
      var fLen = cols.length;
      if (fLen === 0 && cOff >= 0) {
        var sign = add ? 1 : -1;
        for (var j = 0; j < rowCount; ++j) {
          var idx = rowIndexes[j];
          data[(primarySlotArr[idx] * splitStride + splitCodes[idx]) * stride + cOff] += sign;
        }
      } else if (fLen === 1) {
        sd1Idx(data, stride, cOff, offs[0], primarySlotArr, splitCodes, splitStride, cols[0], rowIndexes, rowCount, add);
      } else if (fLen === 2) {
        sd2Idx(data, stride, cOff, offs[0], offs[1], primarySlotArr, splitCodes, splitStride, cols[0], cols[1], rowIndexes, rowCount, add);
      } else if (fLen === 3) {
        sd3Idx(data, stride, cOff, offs[0], offs[1], offs[2], primarySlotArr, splitCodes, splitStride, cols[0], cols[1], cols[2], rowIndexes, rowCount, add);
      } else if (fLen === 4) {
        sd4Idx(data, stride, cOff, offs[0], offs[1], offs[2], offs[3], primarySlotArr, splitCodes, splitStride, cols[0], cols[1], cols[2], cols[3], rowIndexes, rowCount, add);
      } else if (fLen === 5) {
        sd5Idx(data, stride, cOff, offs[0], offs[1], offs[2], offs[3], offs[4], primarySlotArr, splitCodes, splitStride, cols[0], cols[1], cols[2], cols[3], cols[4], rowIndexes, rowCount, add);
      } else if (fLen === 6) {
        sd6Idx(data, stride, cOff, offs[0], offs[1], offs[2], offs[3], offs[4], offs[5], primarySlotArr, splitCodes, splitStride, cols[0], cols[1], cols[2], cols[3], cols[4], cols[5], rowIndexes, rowCount, add);
      }
      if (plan.extraAvgOffs.length > 0) {
        var capSlots = totalSlots > 0 ? totalSlots : buffers.capacity;
        mirrorExtraAvgCounts(data, stride, capSlots, cOff, plan.extraAvgOffs);
      }
      return;
    }
    sdGeneralIdx(data, stride, plan, getNumericColumn, primarySlotArr, splitCodes, splitStride, rowIndexes, rowCount, add);
  }

  // ============================================================================
  // Scalar (KPI) reductions into slot 0 of buffers.data
  // ============================================================================

  function reduceScalarRange(buffers, plan, getNumericColumn, startRow, endRow, wasmEngine) {
    var rowCount = endRow - startRow;
    if (rowCount <= 0) return;
    prefetchPlanColumns(plan, getNumericColumn);
    var i, f, col, vals, hasNaN, v, s, s2;
    if (plan.countOffset >= 0) {
      buffers.data[plan.countOffset] += rowCount;
    }
    var sumFields = plan.sumFields;
    var sumFieldOffs = plan.sumFieldOffs;
    var sumFieldAvgOffs = plan.sumFieldAvgOffs;
    for (f = 0; f < sumFields.length; ++f) {
      col = getNumericColumn(sumFields[f]);
      hasNaN = col.hasNaN;
      s = 0;
      s2 = 0;
      if (!hasNaN) {
        var usedWasm = false;
        if (wasmEngine) {
          var colPtr = wasmEngine.ensureF64Ptr(col, endRow);
          if (colPtr >= 0) {
            s = wasmEngine.scalarSumF64(colPtr, startRow, endRow);
            usedWasm = true;
          }
        }
        if (!usedWasm) {
          vals = col.values;
          for (i = startRow; i < endRow; ++i) s += vals[i];
        }
        s2 = rowCount;
      } else {
        vals = col.values;
        for (i = startRow; i < endRow; ++i) {
          v = vals[i];
          if (v === v) { s += v; s2 += 1; }
        }
      }
      buffers.data[sumFieldOffs[f]] += s;
      if (sumFieldAvgOffs[f] >= 0) buffers.data[sumFieldAvgOffs[f]] += s2;
    }
    var avgNzFields = plan.avgNzFields;
    var avgNzPrimOffs = plan.avgNzPrimOffs;
    var avgNzSecOffs = plan.avgNzSecOffs;
    for (f = 0; f < avgNzFields.length; ++f) {
      col = getNumericColumn(avgNzFields[f]);
      vals = col.values;
      hasNaN = col.hasNaN;
      s = 0;
      s2 = 0;
      if (!hasNaN) {
        for (i = startRow; i < endRow; ++i) {
          v = vals[i];
          if (v !== 0) { s += v; s2 += 1; }
        }
      } else {
        for (i = startRow; i < endRow; ++i) {
          v = vals[i];
          if (v === v && v !== 0) { s += v; s2 += 1; }
        }
      }
      buffers.data[avgNzPrimOffs[f]] += s;
      buffers.data[avgNzSecOffs[f]] += s2;
    }
  }

  function reduceScalarAll(buffers, plan, getNumericColumn, n, wasmEngine) {
    reduceScalarRange(buffers, plan, getNumericColumn, 0, n, wasmEngine);
  }

  function reduceScalarIndexed(buffers, plan, getNumericColumn, rowIndexes, rowCount, delta, rowIndexesHandle) {
    if (!rowCount) return;
    prefetchPlanColumns(plan, getNumericColumn);
    var data = buffers.data;
    rowIndexes = liveU32(rowIndexes, rowIndexesHandle);
    var sign = delta > 0 ? 1 : -1;
    var j, f, col, vals, hasNaN, v, s, s2;
    if (plan.countOffset >= 0) {
      data[plan.countOffset] += sign * rowCount;
    }
    var sumFields = plan.sumFields;
    var sumFieldOffs = plan.sumFieldOffs;
    var sumFieldAvgOffs = plan.sumFieldAvgOffs;
    for (f = 0; f < sumFields.length; ++f) {
      col = getNumericColumn(sumFields[f]);
      vals = col.values;
      hasNaN = col.hasNaN;
      s = 0;
      s2 = 0;
      if (!hasNaN) {
        for (j = 0; j < rowCount; ++j) s += vals[rowIndexes[j]];
        s2 = rowCount;
      } else {
        for (j = 0; j < rowCount; ++j) {
          v = vals[rowIndexes[j]];
          if (v === v) { s += v; s2 += 1; }
        }
      }
      data[sumFieldOffs[f]] += sign * s;
      if (sumFieldAvgOffs[f] >= 0) data[sumFieldAvgOffs[f]] += sign * s2;
    }
    var avgNzFields = plan.avgNzFields;
    var avgNzPrimOffs = plan.avgNzPrimOffs;
    var avgNzSecOffs = plan.avgNzSecOffs;
    for (f = 0; f < avgNzFields.length; ++f) {
      col = getNumericColumn(avgNzFields[f]);
      vals = col.values;
      hasNaN = col.hasNaN;
      s = 0;
      s2 = 0;
      if (!hasNaN) {
        for (j = 0; j < rowCount; ++j) {
          v = vals[rowIndexes[j]];
          if (v !== 0) { s += v; s2 += 1; }
        }
      } else {
        for (j = 0; j < rowCount; ++j) {
          v = vals[rowIndexes[j]];
          if (v === v && v !== 0) { s += v; s2 += 1; }
        }
      }
      data[avgNzPrimOffs[f]] += sign * s;
      data[avgNzSecOffs[f]] += sign * s2;
    }
  }

  // ============================================================================
  // Complement subtraction exact empty-slot cleanup (eliminates FP dust!)
  // ============================================================================

  function cleanupComplementEmptySlots(buffers, plan, exactCountOff, slotArr, splitCodes, splitStride, trackedCounts, tmpCounts, rowIndexes, rowCount, totalSlots) {
    var data = buffers.data;
    var stride = plan.stride;
    var cOff = exactCountOff >= 0 ? exactCountOff : plan.countOffset;
    var j, idx, slot, base, k;

    if (cOff >= 0) {
      if (splitCodes) {
        for (j = 0; j < rowCount; ++j) {
          idx = rowIndexes[j];
          slot = slotArr[idx] * splitStride + splitCodes[idx];
          base = slot * stride;
          if (data[base + cOff] <= 0) {
            for (k = 0; k < stride; ++k) data[base + k] = 0;
          }
        }
      } else {
        for (j = 0; j < rowCount; ++j) {
          slot = slotArr[rowIndexes[j]];
          base = slot * stride;
          if (data[base + cOff] <= 0) {
            for (k = 0; k < stride; ++k) data[base + k] = 0;
          }
        }
      }
      return;
    }

    if (!trackedCounts || !tmpCounts) return;
    tmpCounts.set(trackedCounts.subarray(0, totalSlots));
    if (splitCodes) {
      for (j = 0; j < rowCount; ++j) {
        idx = rowIndexes[j];
        slot = slotArr[idx] * splitStride + splitCodes[idx];
        if (--tmpCounts[slot] === 0) {
          base = slot * stride;
          for (k = 0; k < stride; ++k) data[base + k] = 0;
        }
      }
    } else {
      for (j = 0; j < rowCount; ++j) {
        slot = slotArr[rowIndexes[j]];
        if (--tmpCounts[slot] === 0) {
          base = slot * stride;
          for (k = 0; k < stride; ++k) data[base + k] = 0;
        }
      }
    }
  }

  // ============================================================================
  // Slot materialization & visibility helpers (interleaved AoS reads)
  // ============================================================================

  function writeMetricSlotToState(state, plan, buffers, slot) {
    var ops = plan.ops;
    var ids = plan.ids;
    var primOff = plan.primOff;
    var secOff = plan.secOff;
    var data = buffers.data;
    var base = slot * buffers.stride;
    var isEmpty = plan.countOffset >= 0 && data[base + plan.countOffset] <= 0;
    var m, op, id, sub;

    for (m = 0; m < plan.count; ++m) {
      op = ops[m];
      id = ids[m];
      if (op === OP_AVG || op === OP_AVG_NON_ZERO) {
        sub = state[id];
        if (!sub) {
          state[id] = { count: isEmpty ? 0 : data[base + secOff[m]], sum: isEmpty ? 0 : data[base + primOff[m]] };
        } else {
          sub.sum = isEmpty ? 0 : data[base + primOff[m]];
          sub.count = isEmpty ? 0 : data[base + secOff[m]];
        }
      } else if (op === OP_RATIO) {
        sub = state[id];
        if (!sub) {
          state[id] = { den: isEmpty ? 0 : data[base + secOff[m]], num: isEmpty ? 0 : data[base + primOff[m]] };
        } else {
          sub.num = isEmpty ? 0 : data[base + primOff[m]];
          sub.den = isEmpty ? 0 : data[base + secOff[m]];
        }
      } else {
        state[id] = isEmpty ? 0 : data[base + primOff[m]];
      }
    }
    if (state.__version !== undefined) {
      state.__version += 1;
    }
  }

  function finalizeMetricSlot(plan, buffers, slot) {
    var ops = plan.ops;
    var ids = plan.ids;
    var hidden = plan.hidden;
    var primOff = plan.primOff;
    var secOff = plan.secOff;
    var data = buffers.data;
    var base = slot * buffers.stride;
    var isEmpty = plan.countOffset >= 0 && data[base + plan.countOffset] <= 0;
    var result = {};
    var m, op, denom;

    if (isEmpty) {
      for (m = 0; m < plan.count; ++m) {
        if (hidden[m]) continue;
        op = ops[m];
        result[ids[m]] = (op === OP_AVG || op === OP_AVG_NON_ZERO || op === OP_RATIO) ? null : 0;
      }
      return result;
    }

    for (m = 0; m < plan.count; ++m) {
      if (hidden[m]) continue;
      op = ops[m];
      if (op === OP_AVG || op === OP_AVG_NON_ZERO) {
        denom = data[base + secOff[m]];
        result[ids[m]] = denom ? data[base + primOff[m]] / denom : null;
      } else if (op === OP_RATIO) {
        denom = data[base + secOff[m]];
        result[ids[m]] = denom !== 0 ? data[base + primOff[m]] / denom : null;
      } else {
        result[ids[m]] = data[base + primOff[m]];
      }
    }
    return result;
  }

  function slotHasAnyActivity(plan, buffers, slot) {
    var data = buffers.data;
    var base = slot * buffers.stride;
    if (plan.countOffset >= 0) {
      return data[base + plan.countOffset] > 0;
    }
    var ops = plan.ops;
    var primOff = plan.primOff;
    var secOff = plan.secOff;
    var m, op;

    for (m = 0; m < plan.count; ++m) {
      op = ops[m];
      if (op === OP_COUNT) {
        if (data[base + primOff[m]] > 0) return true;
      } else if (op === OP_AVG || op === OP_AVG_NON_ZERO) {
        if (data[base + secOff[m]] > 0) return true;
      } else if (op === OP_RATIO) {
        if (data[base + primOff[m]] !== 0 || data[base + secOff[m]] !== 0) return true;
      } else {
        if (data[base + primOff[m]] !== 0) return true;
      }
    }
    return false;
  }

  // Falcon-style active-dimension prefix-sum brush cache.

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

  function createFalconBrushCache(dimSource, baseRows, n, candidateInfos, kpiInfo, getNumericColumn, wasmEngine) {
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

  var cr_identity = d => {
    return d;
  };

  var cr_null = () =>  {
    return null;
  };

  var cr_zero = () => {
    return 0;
  };

  function heap_by(f) {

    // Builds a binary heap within the specified array a[lo:hi]. The heap has the
    // property such that the parent a[lo+i] is always less than or equal to its
    // two children: a[lo+2*i+1] and a[lo+2*i+2].
    function heap(a, lo, hi) {
      var n = hi - lo,
          i = (n >>> 1) + 1;
      while (--i > 0) sift(a, i, n, lo);
      return a;
    }

    // Sorts the specified array a[lo:hi] in descending order, assuming it is
    // already a heap.
    function sort(a, lo, hi) {
      var n = hi - lo,
          t;
      while (--n > 0) t = a[lo], a[lo] = a[lo + n], a[lo + n] = t, sift(a, 1, n, lo);
      return a;
    }

    // Sifts the element a[lo+i-1] down the heap, where the heap is the contiguous
    // slice of array a[lo:lo+n]. This method can also be used to update the heap
    // incrementally, without incurring the full cost of reconstructing the heap.
    function sift(a, i, n, lo) {
      var d = a[--lo + i],
          x = f(d),
          child;
      while ((child = i << 1) <= n) {
        if (child < n && f(a[lo + child]) > f(a[lo + child + 1])) child++;
        if (x <= f(a[lo + child])) break;
        a[lo + i] = a[lo + child];
        i = child;
      }
      a[lo + i] = d;
    }

    heap.sort = sort;
    return heap;
  }

  const h$1 = heap_by(cr_identity);
  h$1.by = heap_by;

  function heapselect_by(f) {
    var heap = h$1.by(f);

    // Returns a new array containing the top k elements in the array a[lo:hi].
    // The returned array is not sorted, but maintains the heap property. If k is
    // greater than hi - lo, then fewer than k elements will be returned. The
    // order of elements in a is unchanged by this operation.
    function heapselect(a, lo, hi, k) {
      var queue = new Array(k = Math.min(hi - lo, k)),
          min,
          i,
          d;

      for (i = 0; i < k; ++i) queue[i] = a[lo++];
      heap(queue, 0, k);

      if (lo < hi) {
        min = f(queue[0]);
        do {
          if (f(d = a[lo]) > min) {
            queue[0] = d;
            min = f(heap(queue, 0, k)[0]);
          }
        } while (++lo < hi);
      }

      return queue;
    }

    return heapselect;
  }


  const h = heapselect_by(cr_identity);
  h.by = heapselect_by; // assign the raw function to the export as well

  function primitiveValue(value) {
    if (value == null || typeof value !== 'object') {
      return value;
    }

    if (typeof value.valueOf === 'function') {
      var primitive = value.valueOf();
      if (primitive !== value) {
        return primitive;
      }
    }

    if (typeof value.toString === 'function') {
      var text = value.toString();
      if (text !== value) {
        return text;
      }
    }

    return value;
  }

  function typeRank(value) {
    if (value === null) {
      return 0;
    }

    switch (typeof value) {
      case 'boolean':
        return 1;
      case 'number':
        return 2;
      case 'bigint':
        return 3;
      case 'string':
        return 4;
      case 'symbol':
        return 5;
      case 'undefined':
        return 6;
      default:
        return 7;
    }
  }

  function equivalentByNaturalCoercion(left, right) {
    if (typeof left === 'symbol' || typeof right === 'symbol') {
      return false;
    }

    var numericLeft = Number(left),
        numericRight = Number(right);

    return numericLeft === numericRight && numericLeft === numericLeft;
  }

  function compareNaturalOrder(left, right) {
    var a = primitiveValue(left),
        b = primitiveValue(right),
        rankA,
        rankB,
        descA,
        descB,
        textA,
        textB;

    if (Object.is(a, b) || a === b) {
      return 0;
    }

    if (typeof a !== 'symbol' && typeof b !== 'symbol') {
      if (a < b) {
        return -1;
      }
      if (a > b) {
        return 1;
      }
      if (equivalentByNaturalCoercion(a, b)) {
        return 0;
      }
    }

    rankA = typeRank(a);
    rankB = typeRank(b);

    if (rankA !== rankB) {
      return rankA - rankB;
    }

    if (rankA === 5) {
      descA = a.description;
      descB = b.description;
      if (descA === descB) {
        return 0;
      }
      if (descA == null) {
        return -1;
      }
      if (descB == null) {
        return 1;
      }
      return descA < descB ? -1 : 1;
    }

    textA = String(a);
    textB = String(b);
    if (textA < textB) {
      return -1;
    }
    if (textA > textB) {
      return 1;
    }

    return 0;
  }

  function isNaturallyOrderable(value) {
    var normalized = primitiveValue(value);

    if (normalized === null) {
      return true;
    }
    if (normalized === undefined) {
      return false;
    }
    if (typeof normalized === 'number') {
      return normalized === normalized;
    }

    return true;
  }

  function bisect_by(f) {

    // Locate the insertion point for x in a to maintain sorted order. The
    // arguments lo and hi may be used to specify a subset of the array which
    // should be considered; by default the entire array is used. If x is already
    // present in a, the insertion point will be before (to the left of) any
    // existing entries. The return value is suitable for use as the first
    // argument to `array.splice` assuming that a is already sorted.
    //
    // The returned insertion point i partitions the array a into two halves so
    // that all v < x for v in a[lo:i] for the left side and all v >= x for v in
    // a[i:hi] for the right side.
    function bisectLeft(a, x, lo, hi) {
      while (lo < hi) {
        var mid = lo + hi >>> 1;
        if (compareNaturalOrder(f(a[mid]), x) < 0) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    }

    // Similar to bisectLeft, but returns an insertion point which comes after (to
    // the right of) any existing entries of x in a.
    //
    // The returned insertion point i partitions the array into two halves so that
    // all v <= x for v in a[lo:i] for the left side and all v > x for v in
    // a[i:hi] for the right side.
    function bisectRight(a, x, lo, hi) {
      while (lo < hi) {
        var mid = lo + hi >>> 1;
        if (compareNaturalOrder(x, f(a[mid])) < 0) hi = mid;
        else lo = mid + 1;
      }
      return lo;
    }

    bisectRight.right = bisectRight;
    bisectRight.left = bisectLeft;
    return bisectRight;
  }

  const bisect = bisect_by(cr_identity);
  bisect.by = bisect_by; // assign the raw function to the export as well

  var permute = (array, index, deep) => {
    for (var i = 0, n = index.length, copy = deep ? JSON.parse(JSON.stringify(array)) : new Array(n); i < n; ++i) {
      copy[i] = array[index[i]];
    }
    return copy;
  };

  const reduceIncrement = p => {
    return p + 1;
  };

  const reduceDecrement = p => {
    return p - 1;
  };

  const reduceAdd = f => {
    return function(p, v) {
      return p + +f(v);
    };
  };

  const reduceSubtract = f => {
    return function(p, v) {
      return p - f(v);
    };
  };

  var xfilterReduce = {
    reduceIncrement,
    reduceDecrement,
    reduceAdd,
    reduceSubtract
  };

  function deep(t,e,i,n,r){for(r in n=(i=i.split(".")).splice(-1,1),i)e=e[i[r]]=e[i[r]]||{};return t(e,n)}

  // Note(cg): result was previsouly using lodash.result, not ESM compatible.
   
  const get = (obj, prop) => {
    const value = obj[prop];
    return (typeof value === 'function') ? value.call(obj) : value;
  };

  /**
   * get value of object at a deep path.
   * if the resolved value is a function,
   * it's invoked with the `this` binding of 
   * its parent object and its result is returned. 
   *  
   * @param  {Object} obj  the object (e.g. { 'a': [{ 'b': { 'c1': 3, 'c2': 4} }], 'd': {e:1} }; )
   * @param  {String} path deep path (e.g. `d.e`` or `a[0].b.c1`. Dot notation (a.0.b)is also supported)
   * @return {Any}      the resolved value
   */
  const reg = /\[([\w\d]+)\]/g;
  var result = (obj, path) => {
    return deep(get, obj, path.replace(reg, '.$1'))
  };

  const COLUMNAR_BATCH_KEY = typeof Symbol !== "undefined"
    ? Symbol.for("crossfilter3.columnarBatch")
    : "__crossfilter3ColumnarBatch__";

  function isArrayIndex(prop) {
    if (typeof prop === "symbol") {
      return false;
    }
    var index = Number(prop);
    return String(index) === prop && index >= 0 && Number.isInteger(index);
  }

  function getColumnAccessor(column) {
    if (column == null) {
      return function() { return undefined; };
    }
    if (Array.isArray(column) || ArrayBuffer.isView(column)) {
      return function(index) { return column[index]; };
    }
    if (typeof column.get === "function") {
      return function(index) { return column.get(index); };
    }
    if (typeof column.at === "function") {
      return function(index) { return column.at(index); };
    }
    return function(index) { return column[index]; };
  }

  function getColumnValue(column, index) {
    if (column == null) {
      return undefined;
    }
    if (Array.isArray(column) || ArrayBuffer.isView(column)) {
      return column[index];
    }
    if (typeof column.get === "function") {
      return column.get(index);
    }
    if (typeof column.at === "function") {
      return column.at(index);
    }
    return column[index];
  }

  function getColumnLength(column) {
    if (column == null) {
      return undefined;
    }
    if (typeof column.length === "number") {
      return column.length;
    }
    if (typeof column.size === "number") {
      return column.size;
    }
    return undefined;
  }

  function inferFields(columns, fields) {
    if (fields && fields.length) {
      return fields.slice();
    }
    return Object.keys(columns);
  }

  function inferLength(columns, fields, explicitLength) {
    if (typeof explicitLength === "number") {
      return explicitLength;
    }

    for (var i = 0; i < fields.length; ++i) {
      var columnLength = getColumnLength(columns[fields[i]]);
      if (typeof columnLength === "number") {
        return columnLength;
      }
    }

    return 0;
  }

  function maybeTransformColumns(columns, fields, length, transforms) {
    if (!transforms) {
      return columns;
    }

    var transformed = Object.assign({}, columns);
    for (var i = 0; i < fields.length; ++i) {
      var field = fields[i];
      var transform = transforms[field];
      if (typeof transform !== "function") {
        continue;
      }
      var values = new Array(length);
      for (var rowIndex = 0; rowIndex < length; ++rowIndex) {
        values[rowIndex] = transform(getColumnValue(columns[field], rowIndex), rowIndex);
      }
      transformed[field] = values;
    }

    return transformed;
  }

  function getColumnarBatch(records) {
    return records && records[COLUMNAR_BATCH_KEY]
      ? records[COLUMNAR_BATCH_KEY]
      : null;
  }

  function materializeColumnarRow(batch, index) {
    if (batch.materialized[index]) {
      return batch.rows[index];
    }

    var row;
    if (typeof batch.rowFactory === "function") {
      row = batch.rowFactory(index, batch.columns, batch.fields, batch.accessors);
    } else {
      row = {};
      for (var fieldIndex = 0; fieldIndex < batch.fields.length; ++fieldIndex) {
        row[batch.fields[fieldIndex]] = batch.accessors[fieldIndex](index);
      }
    }

    batch.rows[index] = row;
    batch.materialized[index] = 1;
    return row;
  }

  function createDefaultRowFactory(fields, accessors) {
    var fieldCount = fields.length;

    var factory = function(index) {
      var row = {},
          fieldIndex = 0;

      for (; fieldIndex + 3 < fieldCount; fieldIndex += 4) {
        row[fields[fieldIndex]] = accessors[fieldIndex](index);
        row[fields[fieldIndex + 1]] = accessors[fieldIndex + 1](index);
        row[fields[fieldIndex + 2]] = accessors[fieldIndex + 2](index);
        row[fields[fieldIndex + 3]] = accessors[fieldIndex + 3](index);
      }

      for (; fieldIndex < fieldCount; ++fieldIndex) {
        row[fields[fieldIndex]] = accessors[fieldIndex](index);
      }

      return row;
    };
    factory._xfilterDefaultRowFactory = true;
    return factory;
  }

  function rowsFromColumns(columns, options) {
    options = options || {};

    var fields = inferFields(columns, options.fields);
    var length = inferLength(columns, fields, options.length);
    var transformedColumns = maybeTransformColumns(columns, fields, length, options.transforms);
    var accessors = new Array(fields.length);
    var accessorsByField = {};

    for (var accessorIndex = 0; accessorIndex < fields.length; ++accessorIndex) {
      accessors[accessorIndex] = getColumnAccessor(transformedColumns[fields[accessorIndex]]);
      accessorsByField[fields[accessorIndex]] = accessors[accessorIndex];
    }

    var rows = new Array(length);
    var batch = {
      accessors: accessors,
      accessorsByField: accessorsByField,
      columns: transformedColumns,
      fields: fields,
      length: length,
      materialized: new Uint8Array(length),
      rowFactory: typeof options.rowFactory === "function"
        ? options.rowFactory
        : createDefaultRowFactory(fields, accessors),
      rows: rows
    };

    Object.defineProperty(rows, COLUMNAR_BATCH_KEY, {
      configurable: true,
      enumerable: false,
      value: batch,
      writable: false
    });

    return new Proxy(rows, {
      get: function(target, prop, receiver) {
        if (prop === COLUMNAR_BATCH_KEY) {
          return batch;
        }
        if (isArrayIndex(prop)) {
          var index = Number(prop);
          if (index < 0 || index >= batch.length) {
            return undefined;
          }
          return materializeColumnarRow(batch, index);
        }
        return Reflect.get(target, prop, receiver);
      },
      has: function(target, prop) {
        if (isArrayIndex(prop)) {
          var index = Number(prop);
          return index >= 0 && index < batch.length;
        }
        return Reflect.has(target, prop);
      }
    });
  }

  function getArrowFieldNames(table, explicitFields) {
    if (explicitFields && explicitFields.length) {
      return explicitFields.slice();
    }

    if (table && table.schema && Array.isArray(table.schema.fields)) {
      return table.schema.fields.map(function(field) {
        return field.name;
      });
    }

    if (table && Array.isArray(table.columnNames)) {
      return table.columnNames.slice();
    }

    return [];
  }

  function getArrowColumn(table, fieldName, fieldIndex) {
    if (table == null) {
      return undefined;
    }
    if (typeof table.getChild === "function") {
      var byName = table.getChild(fieldName);
      if (byName != null) {
        return byName;
      }
    }
    if (typeof table.getColumn === "function") {
      var byColumn = table.getColumn(fieldName);
      if (byColumn != null) {
        return byColumn;
      }
    }
    if (typeof table.getChildAt === "function") {
      return table.getChildAt(fieldIndex);
    }
    return table[fieldName];
  }

  function rowsFromArrowTable(table, options) {
    options = options || {};

    var fields = getArrowFieldNames(table, options.fields);
    var columns = {};
    for (var i = 0; i < fields.length; ++i) {
      columns[fields[i]] = getArrowColumn(table, fields[i], i);
    }

    return rowsFromColumns(columns, {
      fields: fields,
      length: typeof table.numRows === "number" ? table.numRows : options.length,
      rowFactory: options.rowFactory,
      transforms: options.transforms
    });
  }

  // Zero-copy WASM-resident 128-bit SIMD execution engine for Crossfilter3.
  // Opt-in alternative to the pure-JS engine: shares a single WebAssembly.Memory
  // arena via JS TypedArray views (zero per-query copies, zero duplicate RAM for
  // arena-allocated codes, bitsets, active row scratch, and metric AoS buffers).

  var I32 = 0x7f;
  var I64 = 0x7e;
  var F64 = 0x7c;
  var V128 = 0x7b;
  var VOID = 0x40;

  var PAGE_SIZE = 65536;
  var INITIAL_PAGES = 16; // 1 MB initial arena
  var MAX_PAGES = 32768;  // 2 GB max arena
  var HEAP_BASE = 1024;   // Bytes 0..1023 reserved for control block

  // Control block u32 indices (byte offset = index * 4):
  //   0..4   : dPtr[0..4] (group AoS metric buffer / Falcon cube base byte pointers)
  //   5..9   : sPtr[0..4] (group slot array byte pointers)
  //   10..15 : colPtr[0..5] (numeric Float64Array column byte pointers)
  //   16..21 : offBytes[0..5] (metric byte offsets = fieldOff * 8)
  //   22..26 : planeBytes[0..4] (Falcon per-bin plane byte size = slotCount * strideBytes)
  //   32..95 : bitsetPtr[0..63] (active bitset byte pointers for countPopN/extractN)
  //   bytes 384..399 : 16-byte SIMD i8x16.swizzle LUT for packBitmask128U32
  var CTRL_D_PTR_BASE = 0;
  var CTRL_S_PTR_BASE = 20;
  var CTRL_COL_PTR_BASE = 40;
  var CTRL_OFF_BASE = 64;
  var CTRL_PLANE_BASE = 88;
  var CTRL_BITSET_BASE = 128;
  var CTRL_BITMASK_BASE = 384;
  var MAX_CTRL_BITSETS = 64;

  function lebU(v) {
    var out = [];
    v = v >>> 0;
    do {
      var b = v & 0x7f;
      v >>>= 7;
      if (v) b |= 0x80;
      out.push(b);
    } while (v);
    return out;
  }

  function lebS(v) {
    var out = [];
    var more = true;
    while (more) {
      var b = v & 0x7f;
      v >>= 7;
      if ((v === 0 && (b & 0x40) === 0) || (v === -1 && (b & 0x40) !== 0)) {
        more = false;
      } else {
        b |= 0x80;
      }
      out.push(b);
    }
    return out;
  }

  function encodeStr(str) {
    var out = lebU(str.length);
    for (var i = 0; i < str.length; ++i) out.push(str.charCodeAt(i));
    return out;
  }

  function encodeSec(id, payload) {
    return [id].concat(lebU(payload.length), payload);
  }

  function simdOp(opcode) {
    return [0xfd].concat(lebU(opcode));
  }

  function pushBytes(dst, arr) {
    for (var i = 0; i < arr.length; ++i) dst.push(arr[i]);
  }

  function emitGet(idx) { return [0x20].concat(lebU(idx)); }
  function emitSet(idx) { return [0x21].concat(lebU(idx)); }
  function emitTee(idx) { return [0x22].concat(lebU(idx)); }
  function emitI32Const(v) { return [0x41].concat(lebS(v)); }
  function emitI64Const(v) { return [0x42].concat(lebS(v)); }
  function emitF64Const(val) {
    var buf = new ArrayBuffer(8);
    new Float64Array(buf)[0] = val;
    var u8 = new Uint8Array(buf);
    return [0x44, u8[0], u8[1], u8[2], u8[3], u8[4], u8[5], u8[6], u8[7]];
  }
  function emitV128Zero() {
    return [0xfd, 0x0c, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  }
  function emitV128Const(bytes16) {
    return [0xfd, 0x0c].concat(bytes16);
  }
  function emitI32Load8U(offset) { return [0x2d, 0x00].concat(lebU(offset || 0)); }
  function emitI32Load16U(offset) { return [0x2f, 0x01].concat(lebU(offset || 0)); }
  function emitI32Store16(offset) { return [0x3b, 0x01].concat(lebU(offset || 0)); }
  function emitI32Load(offset) { return [0x28, 0x02].concat(lebU(offset || 0)); }
  function emitI32Store(offset) { return [0x36, 0x02].concat(lebU(offset || 0)); }
  function emitF64Load(offset) { return [0x2b, 0x03].concat(lebU(offset || 0)); }
  function emitF64Store(offset) { return [0x39, 0x03].concat(lebU(offset || 0)); }
  function emitV128Load(align, offset) { return [0xfd, 0x00, align].concat(lebU(offset || 0)); }
  function emitV128Store(align, offset) { return [0xfd, 0x0b, align].concat(lebU(offset || 0)); }

  // ============================================================================
  // WASM Kernel Builders (128-bit SIMD + scalar fallback)
  // ============================================================================

  function buildPackExactU32(useSimd) {
    // params: 0=codesPtr, 1=bitsPtr, 2=n, 3=target
    // locals: 4=w, 5=fullWords, 6=p, 7=word, 8=i, 9=b, (10=vTarget:v128)
    var b = [];
    var locals = useSimd ? [[6, I32], [1, V128]] : [[6, I32]];

    // fullWords = n >>> 5
    pushBytes(b, emitGet(2));
    pushBytes(b, emitI32Const(5));
    b.push(0x76); // i32.shr_u
    pushBytes(b, emitSet(5));

    if (useSimd) {
      pushBytes(b, emitGet(3));
      pushBytes(b, simdOp(0x11)); // i32x4.splat
      pushBytes(b, emitSet(10));
    }

    // w = 0
    pushBytes(b, emitI32Const(0));
    pushBytes(b, emitSet(4));
    // block { loop {
    b.push(0x02, VOID, 0x03, VOID);
    // if (w >= fullWords) break
    pushBytes(b, emitGet(4));
    pushBytes(b, emitGet(5));
    b.push(0x4f, 0x0d, 0x01); // i32.ge_u, br_if 1

    // p = codesPtr + (w << 7)
    pushBytes(b, emitGet(0));
    pushBytes(b, emitGet(4));
    pushBytes(b, emitI32Const(7));
    b.push(0x74, 0x6a); // i32.shl, i32.add
    pushBytes(b, emitSet(6));

    // dst addr: bitsPtr + (w << 2)
    pushBytes(b, emitGet(1));
    pushBytes(b, emitGet(4));
    pushBytes(b, emitI32Const(2));
    b.push(0x74, 0x6a);

    if (useSimd) {
      for (var chunk = 0; chunk < 8; ++chunk) {
        pushBytes(b, emitGet(6));
        pushBytes(b, emitV128Load(2, chunk * 16));
        pushBytes(b, emitGet(10));
        pushBytes(b, simdOp(0x37)); // i32x4.eq
        pushBytes(b, simdOp(0xa4)); // i32x4.bitmask
        if (chunk > 0) {
          pushBytes(b, emitI32Const(chunk * 4));
          b.push(0x74, 0x72); // i32.shl, i32.or
        }
      }
    } else {
      for (var k = 0; k < 32; ++k) {
        pushBytes(b, emitGet(6));
        pushBytes(b, emitI32Load(k * 4));
        pushBytes(b, emitGet(3));
        b.push(0x46); // i32.eq
        if (k > 0) {
          pushBytes(b, emitI32Const(k));
          b.push(0x74, 0x72);
        }
      }
    }
    pushBytes(b, emitI32Store(0));

    // w += 1; continue
    pushBytes(b, emitGet(4));
    pushBytes(b, emitI32Const(1));
    b.push(0x6a);
    pushBytes(b, emitSet(4));
    b.push(0x0c, 0x00, 0x0b, 0x0b); // br 0, end loop, end block

    // Tail: i = fullWords << 5
    pushBytes(b, emitGet(5));
    pushBytes(b, emitI32Const(5));
    b.push(0x74);
    pushBytes(b, emitTee(8));
    pushBytes(b, emitGet(2));
    b.push(0x49, 0x04, VOID); // if (i < n)
    pushBytes(b, emitI32Const(0));
    pushBytes(b, emitSet(7)); // word = 0
    pushBytes(b, emitI32Const(0));
    pushBytes(b, emitSet(9)); // b = 0
    b.push(0x02, VOID, 0x03, VOID);
    pushBytes(b, emitGet(8));
    pushBytes(b, emitGet(2));
    b.push(0x4f, 0x0d, 0x01); // ge_u -> break
    pushBytes(b, emitGet(0));
    pushBytes(b, emitGet(8));
    pushBytes(b, emitI32Const(2));
    b.push(0x74, 0x6a);
    pushBytes(b, emitI32Load(0));
    pushBytes(b, emitGet(3));
    b.push(0x46); // eq
    pushBytes(b, emitGet(9));
    b.push(0x74); // shl
    pushBytes(b, emitGet(7));
    b.push(0x72); // or
    pushBytes(b, emitSet(7));
    pushBytes(b, emitGet(8));
    pushBytes(b, emitI32Const(1));
    b.push(0x6a);
    pushBytes(b, emitSet(8));
    pushBytes(b, emitGet(9));
    pushBytes(b, emitI32Const(1));
    b.push(0x6a);
    pushBytes(b, emitSet(9));
    b.push(0x0c, 0x00, 0x0b, 0x0b);
    // store tail word
    pushBytes(b, emitGet(1));
    pushBytes(b, emitGet(5));
    pushBytes(b, emitI32Const(2));
    b.push(0x74, 0x6a);
    pushBytes(b, emitGet(7));
    pushBytes(b, emitI32Store(0));
    b.push(0x0b); // end if

    return { locals: locals, body: b };
  }

  function buildPackMarkedU32() {
    // params: 0=codesPtr, 1=marksPtr, 2=markVer, 3=bitsPtr, 4=n
    // locals: 5=w, 6=fullWords, 7=p, 8=word, 9=i, 10=b
    var b = [];
    var locals = [[6, I32]];

    pushBytes(b, emitGet(4));
    pushBytes(b, emitI32Const(5));
    b.push(0x76);
    pushBytes(b, emitSet(6));

    pushBytes(b, emitI32Const(0));
    pushBytes(b, emitSet(5));
    b.push(0x02, VOID, 0x03, VOID);
    pushBytes(b, emitGet(5));
    pushBytes(b, emitGet(6));
    b.push(0x4f, 0x0d, 0x01);

    pushBytes(b, emitGet(0));
    pushBytes(b, emitGet(5));
    pushBytes(b, emitI32Const(7));
    b.push(0x74, 0x6a);
    pushBytes(b, emitSet(7));

    pushBytes(b, emitGet(3));
    pushBytes(b, emitGet(5));
    pushBytes(b, emitI32Const(2));
    b.push(0x74, 0x6a);

    for (var k = 0; k < 32; ++k) {
      pushBytes(b, emitGet(1));
      pushBytes(b, emitGet(7));
      pushBytes(b, emitI32Load(k * 4));
      pushBytes(b, emitI32Const(2));
      b.push(0x74, 0x6a);
      pushBytes(b, emitI32Load(0));
      pushBytes(b, emitGet(2));
      b.push(0x46);
      if (k > 0) {
        pushBytes(b, emitI32Const(k));
        b.push(0x74, 0x72);
      }
    }
    pushBytes(b, emitI32Store(0));

    pushBytes(b, emitGet(5));
    pushBytes(b, emitI32Const(1));
    b.push(0x6a);
    pushBytes(b, emitSet(5));
    b.push(0x0c, 0x00, 0x0b, 0x0b);

    // Tail
    pushBytes(b, emitGet(6));
    pushBytes(b, emitI32Const(5));
    b.push(0x74);
    pushBytes(b, emitTee(9));
    pushBytes(b, emitGet(4));
    b.push(0x49, 0x04, VOID);
    pushBytes(b, emitI32Const(0));
    pushBytes(b, emitSet(8));
    pushBytes(b, emitI32Const(0));
    pushBytes(b, emitSet(10));
    b.push(0x02, VOID, 0x03, VOID);
    pushBytes(b, emitGet(9));
    pushBytes(b, emitGet(4));
    b.push(0x4f, 0x0d, 0x01);
    pushBytes(b, emitGet(1));
    pushBytes(b, emitGet(0));
    pushBytes(b, emitGet(9));
    pushBytes(b, emitI32Const(2));
    b.push(0x74, 0x6a);
    pushBytes(b, emitI32Load(0));
    pushBytes(b, emitI32Const(2));
    b.push(0x74, 0x6a);
    pushBytes(b, emitI32Load(0));
    pushBytes(b, emitGet(2));
    b.push(0x46);
    pushBytes(b, emitGet(10));
    b.push(0x74);
    pushBytes(b, emitGet(8));
    b.push(0x72);
    pushBytes(b, emitSet(8));
    pushBytes(b, emitGet(9));
    pushBytes(b, emitI32Const(1));
    b.push(0x6a);
    pushBytes(b, emitSet(9));
    pushBytes(b, emitGet(10));
    pushBytes(b, emitI32Const(1));
    b.push(0x6a);
    pushBytes(b, emitSet(10));
    b.push(0x0c, 0x00, 0x0b, 0x0b);
    pushBytes(b, emitGet(3));
    pushBytes(b, emitGet(6));
    pushBytes(b, emitI32Const(2));
    b.push(0x74, 0x6a);
    pushBytes(b, emitGet(8));
    pushBytes(b, emitI32Store(0));
    b.push(0x0b);

    return { locals: locals, body: b };
  }

  function buildPackBitmask128U32(useSimd) {
    // Packs 128-entry membership bitmask stored at CTRL_BITMASK_BASE (16 bytes) using i8x16.swizzle SIMD!
    // params: 0=codesPtr, 1=bitsPtr, 2=n
    // i32 locals: 3=w, 4=fullWords, 5=p, 6=word, 7=i, 8=b, 9=c
    // v128 locals (if useSimd): 10=vLut, 11=vBitLut, 12=vSeven, 13=vZero, 14=vC8
    var b = [];
    var locals = useSimd ? [[7, I32], [5, V128]] : [[7, I32]];

    pushBytes(b, emitGet(2));
    pushBytes(b, emitI32Const(5));
    b.push(0x76);
    pushBytes(b, emitSet(4)); // fullWords = n >>> 5

    if (useSimd) {
      pushBytes(b, emitI32Const(CTRL_BITMASK_BASE));
      pushBytes(b, emitV128Load(0, 0));
      pushBytes(b, emitSet(10)); // vLut
      pushBytes(b, emitV128Const([1, 2, 4, 8, 16, 32, 64, 128, 0, 0, 0, 0, 0, 0, 0, 0]));
      pushBytes(b, emitSet(11)); // vBitLut
      pushBytes(b, emitI32Const(7));
      pushBytes(b, simdOp(0x0f)); // i8x16.splat(7)
      pushBytes(b, emitSet(12)); // vSeven
      pushBytes(b, emitV128Zero());
      pushBytes(b, emitSet(13)); // vZero
    }

    function emitHalf16(byteOff) {
      pushBytes(b, emitGet(5));
      pushBytes(b, emitV128Load(2, byteOff));
      pushBytes(b, emitGet(5));
      pushBytes(b, emitV128Load(2, byteOff + 16));
      pushBytes(b, simdOp(0x86)); // i16x8.narrow_i32x4_u
      pushBytes(b, emitGet(5));
      pushBytes(b, emitV128Load(2, byteOff + 32));
      pushBytes(b, emitGet(5));
      pushBytes(b, emitV128Load(2, byteOff + 48));
      pushBytes(b, simdOp(0x86)); // i16x8.narrow_i32x4_u
      pushBytes(b, simdOp(0x66)); // i8x16.narrow_i16x8_u
      pushBytes(b, emitSet(14));  // vC8

      // byteVal = i8x16.swizzle(vLut, i8x16.shr_u(vC8, 3))
      pushBytes(b, emitGet(10));
      pushBytes(b, emitGet(14));
      pushBytes(b, emitI32Const(3));
      pushBytes(b, simdOp(0x6d));
      pushBytes(b, simdOp(0x0e));

      // bitMask = i8x16.swizzle(vBitLut, v128.and(vC8, vSeven))
      pushBytes(b, emitGet(11));
      pushBytes(b, emitGet(14));
      pushBytes(b, emitGet(12));
      pushBytes(b, simdOp(0x4e));
      pushBytes(b, simdOp(0x0e));

      // i8x16.bitmask(i8x16.ne(v128.and(byteVal, bitMask), vZero))
      pushBytes(b, simdOp(0x4e));
      pushBytes(b, emitGet(13));
      pushBytes(b, simdOp(0x24));
      pushBytes(b, simdOp(0x64));
    }

    pushBytes(b, emitI32Const(0));
    pushBytes(b, emitSet(3));
    pushBytes(b, emitGet(0));
    pushBytes(b, emitSet(5)); // p = codesPtr

    b.push(0x02, VOID, 0x03, VOID);
    pushBytes(b, emitGet(3));
    pushBytes(b, emitGet(4));
    b.push(0x4f, 0x0d, 0x01);

    pushBytes(b, emitGet(1));
    pushBytes(b, emitGet(3));
    pushBytes(b, emitI32Const(2));
    b.push(0x74, 0x6a); // dst = bitsPtr + (w << 2)

    if (useSimd) {
      emitHalf16(0);
      emitHalf16(64);
      pushBytes(b, emitI32Const(16));
      b.push(0x74, 0x72); // lo16 | (hi16 << 16)
    } else {
      for (var k = 0; k < 32; ++k) {
        pushBytes(b, emitGet(5));
        pushBytes(b, emitI32Load(k * 4));
        pushBytes(b, emitTee(9));
        pushBytes(b, emitI32Const(128));
        b.push(0x49, 0x04, I32); // if (c < 128u) -> i32
        pushBytes(b, emitGet(9));
        pushBytes(b, emitI32Const(3));
        b.push(0x76); // c >>> 3
        pushBytes(b, emitI32Load8U(CTRL_BITMASK_BASE));
        pushBytes(b, emitGet(9));
        pushBytes(b, emitI32Const(7));
        b.push(0x71, 0x76); // byte >>> (c & 7)
        pushBytes(b, emitI32Const(1));
        b.push(0x71);
        b.push(0x05); // else 0
        pushBytes(b, emitI32Const(0));
        b.push(0x0b); // end if
        if (k > 0) {
          pushBytes(b, emitI32Const(k));
          b.push(0x74, 0x72);
        }
      }
    }
    pushBytes(b, emitI32Store(0));

    pushBytes(b, emitGet(5));
    pushBytes(b, emitI32Const(128));
    b.push(0x6a);
    pushBytes(b, emitSet(5));
    pushBytes(b, emitGet(3));
    pushBytes(b, emitI32Const(1));
    b.push(0x6a);
    pushBytes(b, emitSet(3));
    b.push(0x0c, 0x00, 0x0b, 0x0b);

    // Tail
    pushBytes(b, emitGet(4));
    pushBytes(b, emitI32Const(5));
    b.push(0x74);
    pushBytes(b, emitTee(7));
    pushBytes(b, emitGet(2));
    b.push(0x49, 0x04, VOID);
    pushBytes(b, emitI32Const(0));
    pushBytes(b, emitSet(6));
    pushBytes(b, emitI32Const(0));
    pushBytes(b, emitSet(8));
    b.push(0x02, VOID, 0x03, VOID);
    pushBytes(b, emitGet(7));
    pushBytes(b, emitGet(2));
    b.push(0x4f, 0x0d, 0x01);
    pushBytes(b, emitGet(0));
    pushBytes(b, emitGet(7));
    pushBytes(b, emitI32Const(2));
    b.push(0x74, 0x6a);
    pushBytes(b, emitI32Load(0));
    pushBytes(b, emitTee(9));
    pushBytes(b, emitI32Const(128));
    b.push(0x49, 0x04, I32); // if (c < 128u) -> i32
    pushBytes(b, emitGet(9));
    pushBytes(b, emitI32Const(3));
    b.push(0x76);
    pushBytes(b, emitI32Load8U(CTRL_BITMASK_BASE));
    pushBytes(b, emitGet(9));
    pushBytes(b, emitI32Const(7));
    b.push(0x71, 0x76);
    pushBytes(b, emitI32Const(1));
    b.push(0x71);
    b.push(0x05);
    pushBytes(b, emitI32Const(0));
    b.push(0x0b);
    pushBytes(b, emitGet(8));
    b.push(0x74);
    pushBytes(b, emitGet(6));
    b.push(0x72);
    pushBytes(b, emitSet(6));
    pushBytes(b, emitGet(7));
    pushBytes(b, emitI32Const(1));
    b.push(0x6a);
    pushBytes(b, emitSet(7));
    pushBytes(b, emitGet(8));
    pushBytes(b, emitI32Const(1));
    b.push(0x6a);
    pushBytes(b, emitSet(8));
    b.push(0x0c, 0x00, 0x0b, 0x0b);
    pushBytes(b, emitGet(1));
    pushBytes(b, emitGet(4));
    pushBytes(b, emitI32Const(2));
    b.push(0x74, 0x6a);
    pushBytes(b, emitGet(6));
    pushBytes(b, emitI32Store(0));
    b.push(0x0b);

    return { locals: locals, body: b };
  }

  function buildPackExactF64(useSimd) {
    // params: 0=valsPtr:i32, 1=bitsPtr:i32, 2=n:i32, 3=target:f64 -> i32 matchedCount
    // locals: 4=w, 5=fullWords, 6=p, 7=word, 8=i, 9=b, 10=matched, (11=vTarget:v128)
    var b = [];
    var locals = useSimd ? [[7, I32], [1, V128]] : [[7, I32]];

    pushBytes(b, emitGet(2));
    pushBytes(b, emitI32Const(5));
    b.push(0x76);
    pushBytes(b, emitSet(5));

    if (useSimd) {
      pushBytes(b, emitGet(3));
      pushBytes(b, simdOp(0x14)); // f64x2.splat
      pushBytes(b, emitSet(11));
    }

    pushBytes(b, emitI32Const(0));
    pushBytes(b, emitSet(4));
    pushBytes(b, emitI32Const(0));
    pushBytes(b, emitSet(10));

    b.push(0x02, VOID, 0x03, VOID);
    pushBytes(b, emitGet(4));
    pushBytes(b, emitGet(5));
    b.push(0x4f, 0x0d, 0x01);

    // p = valsPtr + (w << 8) (32 * 8 = 256 bytes)
    pushBytes(b, emitGet(0));
    pushBytes(b, emitGet(4));
    pushBytes(b, emitI32Const(8));
    b.push(0x74, 0x6a);
    pushBytes(b, emitSet(6));

    if (useSimd) {
      for (var chunk = 0; chunk < 16; ++chunk) {
        pushBytes(b, emitGet(6));
        pushBytes(b, emitV128Load(3, chunk * 16));
        pushBytes(b, emitGet(11));
        pushBytes(b, simdOp(0x47)); // f64x2.eq
        pushBytes(b, simdOp(0xc4)); // i64x2.bitmask
        if (chunk > 0) {
          pushBytes(b, emitI32Const(chunk * 2));
          b.push(0x74, 0x72);
        }
      }
    } else {
      for (var k = 0; k < 32; ++k) {
        pushBytes(b, emitGet(6));
        pushBytes(b, emitF64Load(k * 8));
        pushBytes(b, emitGet(3));
        b.push(0x61); // f64.eq
        if (k > 0) {
          pushBytes(b, emitI32Const(k));
          b.push(0x74, 0x72);
        }
      }
    }
    pushBytes(b, emitSet(7));

    pushBytes(b, emitGet(1));
    pushBytes(b, emitGet(4));
    pushBytes(b, emitI32Const(2));
    b.push(0x74, 0x6a);
    pushBytes(b, emitGet(7));
    pushBytes(b, emitI32Store(0));

    pushBytes(b, emitGet(10));
    pushBytes(b, emitGet(7));
    b.push(0x69, 0x6a); // i32.popcnt, i32.add
    pushBytes(b, emitSet(10));

    pushBytes(b, emitGet(4));
    pushBytes(b, emitI32Const(1));
    b.push(0x6a);
    pushBytes(b, emitSet(4));
    b.push(0x0c, 0x00, 0x0b, 0x0b);

    // Tail
    pushBytes(b, emitGet(5));
    pushBytes(b, emitI32Const(5));
    b.push(0x74);
    pushBytes(b, emitTee(8));
    pushBytes(b, emitGet(2));
    b.push(0x49, 0x04, VOID);
    pushBytes(b, emitI32Const(0));
    pushBytes(b, emitSet(7));
    pushBytes(b, emitI32Const(0));
    pushBytes(b, emitSet(9));
    b.push(0x02, VOID, 0x03, VOID);
    pushBytes(b, emitGet(8));
    pushBytes(b, emitGet(2));
    b.push(0x4f, 0x0d, 0x01);
    pushBytes(b, emitGet(0));
    pushBytes(b, emitGet(8));
    pushBytes(b, emitI32Const(3));
    b.push(0x74, 0x6a);
    pushBytes(b, emitF64Load(0));
    pushBytes(b, emitGet(3));
    b.push(0x61); // f64.eq
    pushBytes(b, emitGet(9));
    b.push(0x74);
    pushBytes(b, emitGet(7));
    b.push(0x72);
    pushBytes(b, emitSet(7));
    pushBytes(b, emitGet(8));
    pushBytes(b, emitI32Const(1));
    b.push(0x6a);
    pushBytes(b, emitSet(8));
    pushBytes(b, emitGet(9));
    pushBytes(b, emitI32Const(1));
    b.push(0x6a);
    pushBytes(b, emitSet(9));
    b.push(0x0c, 0x00, 0x0b, 0x0b);
    pushBytes(b, emitGet(1));
    pushBytes(b, emitGet(5));
    pushBytes(b, emitI32Const(2));
    b.push(0x74, 0x6a);
    pushBytes(b, emitGet(7));
    pushBytes(b, emitI32Store(0));
    pushBytes(b, emitGet(10));
    pushBytes(b, emitGet(7));
    b.push(0x69, 0x6a);
    pushBytes(b, emitSet(10));
    b.push(0x0b);

    pushBytes(b, emitGet(10));
    return { locals: locals, body: b };
  }

  function buildPackRangeF64(useSimd) {
    // params: 0=valsPtr:i32, 1=bitsPtr:i32, 2=n:i32, 3=lo:f64, 4=hi:f64 -> i32 matchedCount
    // locals: 5=w, 6=fullWords, 7=p, 8=word, 9=i, 10=b, 11=matched, 12=val:f64,
    //         (SIMD: 13=vLo:v128, 14=vHi:v128, 15=vTmp:v128)
    var b = [];
    var locals = useSimd ? [[7, I32], [1, F64], [3, V128]] : [[7, I32], [1, F64]];

    pushBytes(b, emitGet(2));
    pushBytes(b, emitI32Const(5));
    b.push(0x76);
    pushBytes(b, emitSet(6));

    if (useSimd) {
      pushBytes(b, emitGet(3));
      pushBytes(b, simdOp(0x14)); // f64x2.splat
      pushBytes(b, emitSet(13));
      pushBytes(b, emitGet(4));
      pushBytes(b, simdOp(0x14));
      pushBytes(b, emitSet(14));
    }

    pushBytes(b, emitI32Const(0));
    pushBytes(b, emitSet(5));
    pushBytes(b, emitI32Const(0));
    pushBytes(b, emitSet(11));

    b.push(0x02, VOID, 0x03, VOID);
    pushBytes(b, emitGet(5));
    pushBytes(b, emitGet(6));
    b.push(0x4f, 0x0d, 0x01);

    pushBytes(b, emitGet(0));
    pushBytes(b, emitGet(5));
    pushBytes(b, emitI32Const(8));
    b.push(0x74, 0x6a);
    pushBytes(b, emitSet(7));

    if (useSimd) {
      for (var chunk = 0; chunk < 16; ++chunk) {
        pushBytes(b, emitGet(7));
        pushBytes(b, emitV128Load(3, chunk * 16));
        pushBytes(b, emitTee(15));
        pushBytes(b, emitGet(13));
        pushBytes(b, simdOp(0x4c)); // f64x2.ge
        pushBytes(b, emitGet(15));
        pushBytes(b, emitGet(14));
        pushBytes(b, simdOp(0x49)); // f64x2.lt
        pushBytes(b, simdOp(0x4e)); // v128.and
        pushBytes(b, simdOp(0xc4)); // i64x2.bitmask
        if (chunk > 0) {
          pushBytes(b, emitI32Const(chunk * 2));
          b.push(0x74, 0x72);
        }
      }
    } else {
      for (var k = 0; k < 32; ++k) {
        pushBytes(b, emitGet(7));
        pushBytes(b, emitF64Load(k * 8));
        pushBytes(b, emitTee(12));
        pushBytes(b, emitGet(3));
        b.push(0x66); // f64.ge
        pushBytes(b, emitGet(12));
        pushBytes(b, emitGet(4));
        b.push(0x63, 0x71); // f64.lt, i32.and
        if (k > 0) {
          pushBytes(b, emitI32Const(k));
          b.push(0x74, 0x72);
        }
      }
    }
    pushBytes(b, emitSet(8));

    pushBytes(b, emitGet(1));
    pushBytes(b, emitGet(5));
    pushBytes(b, emitI32Const(2));
    b.push(0x74, 0x6a);
    pushBytes(b, emitGet(8));
    pushBytes(b, emitI32Store(0));

    pushBytes(b, emitGet(11));
    pushBytes(b, emitGet(8));
    b.push(0x69, 0x6a);
    pushBytes(b, emitSet(11));

    pushBytes(b, emitGet(5));
    pushBytes(b, emitI32Const(1));
    b.push(0x6a);
    pushBytes(b, emitSet(5));
    b.push(0x0c, 0x00, 0x0b, 0x0b);

    // Tail
    pushBytes(b, emitGet(6));
    pushBytes(b, emitI32Const(5));
    b.push(0x74);
    pushBytes(b, emitTee(9));
    pushBytes(b, emitGet(2));
    b.push(0x49, 0x04, VOID);
    pushBytes(b, emitI32Const(0));
    pushBytes(b, emitSet(8));
    pushBytes(b, emitI32Const(0));
    pushBytes(b, emitSet(10));
    b.push(0x02, VOID, 0x03, VOID);
    pushBytes(b, emitGet(9));
    pushBytes(b, emitGet(2));
    b.push(0x4f, 0x0d, 0x01);
    pushBytes(b, emitGet(0));
    pushBytes(b, emitGet(9));
    pushBytes(b, emitI32Const(3));
    b.push(0x74, 0x6a);
    pushBytes(b, emitF64Load(0));
    pushBytes(b, emitTee(12));
    pushBytes(b, emitGet(3));
    b.push(0x66);
    pushBytes(b, emitGet(12));
    pushBytes(b, emitGet(4));
    b.push(0x63, 0x71);
    pushBytes(b, emitGet(10));
    b.push(0x74);
    pushBytes(b, emitGet(8));
    b.push(0x72);
    pushBytes(b, emitSet(8));
    pushBytes(b, emitGet(9));
    pushBytes(b, emitI32Const(1));
    b.push(0x6a);
    pushBytes(b, emitSet(9));
    pushBytes(b, emitGet(10));
    pushBytes(b, emitI32Const(1));
    b.push(0x6a);
    pushBytes(b, emitSet(10));
    b.push(0x0c, 0x00, 0x0b, 0x0b);
    pushBytes(b, emitGet(1));
    pushBytes(b, emitGet(6));
    pushBytes(b, emitI32Const(2));
    b.push(0x74, 0x6a);
    pushBytes(b, emitGet(8));
    pushBytes(b, emitI32Store(0));
    pushBytes(b, emitGet(11));
    pushBytes(b, emitGet(8));
    b.push(0x69, 0x6a);
    pushBytes(b, emitSet(11));
    b.push(0x0b);

    pushBytes(b, emitGet(11));
    return { locals: locals, body: b };
  }

  function buildCountPopFixed(numBitsets, useSimd) {
    // params: 0..numBitsets-1 = b0..bK, numBitsets = wordCount -> i32 total
    // locals: L0=total, L1=j, L2=limit, (SIMD: L3=vAcc:v128)
    var wcParam = numBitsets;
    var totalL = numBitsets + 1;
    var jL = numBitsets + 2;
    var limL = numBitsets + 3;
    var vAccL = numBitsets + 4;
    var b = [];
    var locals = useSimd ? [[3, I32], [1, V128]] : [[3, I32]];

    pushBytes(b, emitI32Const(0));
    pushBytes(b, emitSet(totalL));
    pushBytes(b, emitI32Const(0));
    pushBytes(b, emitSet(jL));

    if (useSimd) {
      // lim = (wordCount & ~3) << 2  (bytes covered by v128 loop)
      pushBytes(b, emitGet(wcParam));
      pushBytes(b, emitI32Const(-4));
      b.push(0x71); // and
      pushBytes(b, emitI32Const(2));
      b.push(0x74); // shl 2
      pushBytes(b, emitSet(limL));

      pushBytes(b, emitV128Zero());
      pushBytes(b, emitSet(vAccL));

      b.push(0x02, VOID, 0x03, VOID);
      pushBytes(b, emitGet(jL));
      pushBytes(b, emitGet(limL));
      b.push(0x4f, 0x0d, 0x01);

      // v = b0[j] & b1[j] & ...
      pushBytes(b, emitGet(0));
      pushBytes(b, emitGet(jL));
      b.push(0x6a);
      pushBytes(b, emitV128Load(2, 0));
      for (var s = 1; s < numBitsets; ++s) {
        pushBytes(b, emitGet(s));
        pushBytes(b, emitGet(jL));
        b.push(0x6a);
        pushBytes(b, emitV128Load(2, 0));
        pushBytes(b, simdOp(0x4e)); // v128.and
      }
      pushBytes(b, simdOp(0x62)); // i8x16.popcnt
      pushBytes(b, simdOp(0x7d)); // i16x8.extadd_pairwise_i8x16_u
      pushBytes(b, simdOp(0x7f)); // i32x4.extadd_pairwise_i16x8_u
      pushBytes(b, emitGet(vAccL));
      pushBytes(b, simdOp(0xae)); // i32x4.add
      pushBytes(b, emitSet(vAccL));

      pushBytes(b, emitGet(jL));
      pushBytes(b, emitI32Const(16));
      b.push(0x6a);
      pushBytes(b, emitSet(jL));
      b.push(0x0c, 0x00, 0x0b, 0x0b);

      // total = sum of 4 i32 lanes of vAcc
      for (var lane = 0; lane < 4; ++lane) {
        pushBytes(b, emitGet(vAccL));
        pushBytes(b, simdOp(0x1b));
        b.push(lane);
        if (lane > 0) b.push(0x6a);
      }
      pushBytes(b, emitSet(totalL));
    }

    // Scalar tail (bytes jL .. wordCount << 2)
    pushBytes(b, emitGet(wcParam));
    pushBytes(b, emitI32Const(2));
    b.push(0x74);
    pushBytes(b, emitSet(limL));

    b.push(0x02, VOID, 0x03, VOID);
    pushBytes(b, emitGet(jL));
    pushBytes(b, emitGet(limL));
    b.push(0x4f, 0x0d, 0x01);

    pushBytes(b, emitGet(0));
    pushBytes(b, emitGet(jL));
    b.push(0x6a);
    pushBytes(b, emitI32Load(0));
    for (var t = 1; t < numBitsets; ++t) {
      pushBytes(b, emitGet(t));
      pushBytes(b, emitGet(jL));
      b.push(0x6a);
      pushBytes(b, emitI32Load(0));
      b.push(0x71);
    }
    b.push(0x69); // i32.popcnt
    pushBytes(b, emitGet(totalL));
    b.push(0x6a);
    pushBytes(b, emitSet(totalL));

    pushBytes(b, emitGet(jL));
    pushBytes(b, emitI32Const(4));
    b.push(0x6a);
    pushBytes(b, emitSet(jL));
    b.push(0x0c, 0x00, 0x0b, 0x0b);

    pushBytes(b, emitGet(totalL));
    return { locals: locals, body: b };
  }

  function buildCountPopN(useSimd) {
    // params: 0=bitsetCount, 1=wordCount -> i32 total (reads bitsetPtrs from CTRL_BITSET_BASE)
    // locals: 2=total, 3=j, 4=lim, 5=k, 6=w, 7=b0, (SIMD: 8=vAcc:v128, 9=vCur:v128)
    var b = [];
    var locals = useSimd ? [[6, I32], [2, V128]] : [[6, I32]];

    pushBytes(b, emitI32Const(0));
    pushBytes(b, emitSet(2));
    pushBytes(b, emitI32Const(0));
    pushBytes(b, emitSet(3));
    pushBytes(b, emitI32Const(CTRL_BITSET_BASE));
    pushBytes(b, emitI32Load(0));
    pushBytes(b, emitSet(7)); // b0

    if (useSimd) {
      pushBytes(b, emitGet(1));
      pushBytes(b, emitI32Const(-4));
      b.push(0x71);
      pushBytes(b, emitI32Const(2));
      b.push(0x74);
      pushBytes(b, emitSet(4));
      pushBytes(b, emitV128Zero());
      pushBytes(b, emitSet(8));

      b.push(0x02, VOID, 0x03, VOID);
      pushBytes(b, emitGet(3));
      pushBytes(b, emitGet(4));
      b.push(0x4f, 0x0d, 0x01);

      pushBytes(b, emitGet(7));
      pushBytes(b, emitGet(3));
      b.push(0x6a);
      pushBytes(b, emitV128Load(2, 0));
      pushBytes(b, emitSet(9));

      pushBytes(b, emitI32Const(1));
      pushBytes(b, emitSet(5));
      b.push(0x02, VOID, 0x03, VOID);
      pushBytes(b, emitGet(5));
      pushBytes(b, emitGet(0));
      b.push(0x4f, 0x0d, 0x01);
      pushBytes(b, emitGet(9));
      pushBytes(b, emitI32Const(CTRL_BITSET_BASE));
      pushBytes(b, emitGet(5));
      pushBytes(b, emitI32Const(2));
      b.push(0x74, 0x6a);
      pushBytes(b, emitI32Load(0));
      pushBytes(b, emitGet(3));
      b.push(0x6a);
      pushBytes(b, emitV128Load(2, 0));
      pushBytes(b, simdOp(0x4e)); // v128.and
      pushBytes(b, emitSet(9));
      pushBytes(b, emitGet(5));
      pushBytes(b, emitI32Const(1));
      b.push(0x6a);
      pushBytes(b, emitSet(5));
      b.push(0x0c, 0x00, 0x0b, 0x0b);

      pushBytes(b, emitGet(9));
      pushBytes(b, simdOp(0x62));
      pushBytes(b, simdOp(0x7d));
      pushBytes(b, simdOp(0x7f));
      pushBytes(b, emitGet(8));
      pushBytes(b, simdOp(0xae));
      pushBytes(b, emitSet(8));

      pushBytes(b, emitGet(3));
      pushBytes(b, emitI32Const(16));
      b.push(0x6a);
      pushBytes(b, emitSet(3));
      b.push(0x0c, 0x00, 0x0b, 0x0b);

      for (var lane = 0; lane < 4; ++lane) {
        pushBytes(b, emitGet(8));
        pushBytes(b, simdOp(0x1b));
        b.push(lane);
        if (lane > 0) b.push(0x6a);
      }
      pushBytes(b, emitSet(2));
    }

    pushBytes(b, emitGet(1));
    pushBytes(b, emitI32Const(2));
    b.push(0x74);
    pushBytes(b, emitSet(4));

    b.push(0x02, VOID, 0x03, VOID);
    pushBytes(b, emitGet(3));
    pushBytes(b, emitGet(4));
    b.push(0x4f, 0x0d, 0x01);

    pushBytes(b, emitGet(7));
    pushBytes(b, emitGet(3));
    b.push(0x6a);
    pushBytes(b, emitI32Load(0));
    pushBytes(b, emitSet(6));

    pushBytes(b, emitI32Const(1));
    pushBytes(b, emitSet(5));
    b.push(0x02, VOID, 0x03, VOID);
    pushBytes(b, emitGet(5));
    pushBytes(b, emitGet(0));
    b.push(0x4f, 0x0d, 0x01);
    pushBytes(b, emitGet(6));
    b.push(0x45, 0x0d, 0x01); // w == 0 -> break
    pushBytes(b, emitGet(6));
    pushBytes(b, emitI32Const(CTRL_BITSET_BASE));
    pushBytes(b, emitGet(5));
    pushBytes(b, emitI32Const(2));
    b.push(0x74, 0x6a);
    pushBytes(b, emitI32Load(0));
    pushBytes(b, emitGet(3));
    b.push(0x6a);
    pushBytes(b, emitI32Load(0));
    b.push(0x71);
    pushBytes(b, emitSet(6));
    pushBytes(b, emitGet(5));
    pushBytes(b, emitI32Const(1));
    b.push(0x6a);
    pushBytes(b, emitSet(5));
    b.push(0x0c, 0x00, 0x0b, 0x0b);

    pushBytes(b, emitGet(6));
    b.push(0x69);
    pushBytes(b, emitGet(2));
    b.push(0x6a);
    pushBytes(b, emitSet(2));

    pushBytes(b, emitGet(3));
    pushBytes(b, emitI32Const(4));
    b.push(0x6a);
    pushBytes(b, emitSet(3));
    b.push(0x0c, 0x00, 0x0b, 0x0b);

    pushBytes(b, emitGet(2));
    return { locals: locals, body: b };
  }

  function emitDrainI64Lane(b, w64L, baseL, outCurL, baseAdd) {
    pushBytes(b, emitGet(w64L));
    pushBytes(b, emitI64Const(0));
    b.push(0x52, 0x04, VOID); // if (w64 != 0)
    if (baseAdd) {
      pushBytes(b, emitGet(baseL));
      pushBytes(b, emitI32Const(baseAdd));
      b.push(0x6a);
      pushBytes(b, emitSet(baseL));
    }
    b.push(0x03, VOID); // do {
    pushBytes(b, emitGet(outCurL));
    pushBytes(b, emitGet(baseL));
    pushBytes(b, emitGet(w64L));
    b.push(0x7a, 0xa7, 0x6a); // i64.ctz -> i32.wrap_i64 -> + base
    pushBytes(b, emitI32Store(0));
    pushBytes(b, emitGet(outCurL));
    pushBytes(b, emitI32Const(4));
    b.push(0x6a);
    pushBytes(b, emitSet(outCurL));
    pushBytes(b, emitGet(w64L));
    pushBytes(b, emitGet(w64L));
    pushBytes(b, emitI64Const(1));
    b.push(0x7d, 0x83); // w64 & (w64 - 1)
    pushBytes(b, emitTee(w64L));
    pushBytes(b, emitI64Const(0));
    b.push(0x52, 0x0d, 0x00, 0x0b); // br_if (w64 != 0)
    b.push(0x0b);
  }

  function buildExtractFixed(numBitsets, isExcluded, useSimd) {
    // Active params:   0..numBitsets-1 = b0..bK, numBitsets = wordCount, numBitsets+1 = outPtr -> i32 count
    // Excluded params: 0..numBitsets-1 = b0..bK, numBitsets = wordCount, numBitsets+1 = tailMask, numBitsets+2 = outPtr -> i32 count
    var wcP = numBitsets;
    var tailP = isExcluded ? numBitsets + 1 : -1;
    var outP = isExcluded ? numBitsets + 2 : numBitsets + 1;
    var outCurL = outP + 1;
    var jL = outP + 2;
    var vecEndL = outP + 3;
    var wL = outP + 4;
    var baseL = outP + 5;
    var lastL = outP + 6;
    var byteOffL = outP + 7;
    var w64L = outP + 8;
    var vecL = outP + 9;
    var b = [];
    var locals = useSimd ? [[7, I32], [1, I64], [1, V128]] : [[7, I32]];
    var s;

    pushBytes(b, emitGet(outP));
    pushBytes(b, emitSet(outCurL));
    pushBytes(b, emitI32Const(0));
    pushBytes(b, emitSet(jL));
    if (isExcluded) {
      pushBytes(b, emitGet(wcP));
      pushBytes(b, emitI32Const(1));
      b.push(0x6b);
      pushBytes(b, emitSet(lastL));
    }

    if (useSimd) {
      if (isExcluded) {
        pushBytes(b, emitGet(wcP));
        pushBytes(b, emitI32Const(0));
        b.push(0x4b, 0x04, VOID); // if (wordCount > 0)
        pushBytes(b, emitGet(lastL));
        pushBytes(b, emitI32Const(-4));
        b.push(0x71);
        pushBytes(b, emitSet(vecEndL));
        b.push(0x0b);
      } else {
        pushBytes(b, emitGet(wcP));
        pushBytes(b, emitI32Const(-4));
        b.push(0x71);
        pushBytes(b, emitSet(vecEndL));
      }

      b.push(0x02, VOID, 0x03, VOID);
      pushBytes(b, emitGet(jL));
      pushBytes(b, emitGet(vecEndL));
      b.push(0x4f, 0x0d, 0x01);

      pushBytes(b, emitGet(jL));
      pushBytes(b, emitI32Const(2));
      b.push(0x74);
      pushBytes(b, emitSet(byteOffL));

      pushBytes(b, emitGet(0));
      pushBytes(b, emitGet(byteOffL));
      b.push(0x6a);
      pushBytes(b, emitV128Load(2, 0));
      for (s = 1; s < numBitsets; ++s) {
        pushBytes(b, emitGet(s));
        pushBytes(b, emitGet(byteOffL));
        b.push(0x6a);
        pushBytes(b, emitV128Load(2, 0));
        pushBytes(b, simdOp(0x4e)); // v128.and
      }
      if (isExcluded) {
        pushBytes(b, simdOp(0x4d)); // v128.not
      }
      pushBytes(b, emitTee(vecL));
      pushBytes(b, simdOp(0x53)); // v128.any_true
      b.push(0x04, VOID);

      pushBytes(b, emitGet(jL));
      pushBytes(b, emitI32Const(5));
      b.push(0x74);
      pushBytes(b, emitSet(baseL));

      pushBytes(b, emitGet(vecL));
      pushBytes(b, simdOp(0x1d));
      b.push(0); // i64x2.extract_lane 0
      pushBytes(b, emitSet(w64L));
      emitDrainI64Lane(b, w64L, baseL, outCurL, 0);

      pushBytes(b, emitGet(vecL));
      pushBytes(b, simdOp(0x1d));
      b.push(1); // i64x2.extract_lane 1
      pushBytes(b, emitSet(w64L));
      emitDrainI64Lane(b, w64L, baseL, outCurL, 64);

      b.push(0x0b); // end if any_true

      pushBytes(b, emitGet(jL));
      pushBytes(b, emitI32Const(4));
      b.push(0x6a);
      pushBytes(b, emitSet(jL));
      b.push(0x0c, 0x00, 0x0b, 0x0b);
    }

    // Scalar tail (0..3 words, or full loop if !useSimd)
    b.push(0x02, VOID, 0x03, VOID);
    pushBytes(b, emitGet(jL));
    pushBytes(b, emitGet(wcP));
    b.push(0x4f, 0x0d, 0x01);

    pushBytes(b, emitGet(jL));
    pushBytes(b, emitI32Const(2));
    b.push(0x74);
    pushBytes(b, emitSet(byteOffL));

    pushBytes(b, emitGet(0));
    pushBytes(b, emitGet(byteOffL));
    b.push(0x6a);
    pushBytes(b, emitI32Load(0));
    for (s = 1; s < numBitsets; ++s) {
      pushBytes(b, emitGet(s));
      pushBytes(b, emitGet(byteOffL));
      b.push(0x6a);
      pushBytes(b, emitI32Load(0));
      b.push(0x71);
    }
    if (isExcluded) {
      pushBytes(b, emitI32Const(-1));
      b.push(0x73);
      pushBytes(b, emitTee(wL));
      pushBytes(b, emitGet(jL));
      pushBytes(b, emitGet(lastL));
      b.push(0x46, 0x04, VOID);
      pushBytes(b, emitGet(wL));
      pushBytes(b, emitGet(tailP));
      b.push(0x71);
      pushBytes(b, emitSet(wL));
      b.push(0x0b);
    } else {
      pushBytes(b, emitSet(wL));
    }

    pushBytes(b, emitGet(wL));
    b.push(0x04, VOID);
    pushBytes(b, emitGet(jL));
    pushBytes(b, emitI32Const(5));
    b.push(0x74);
    pushBytes(b, emitSet(baseL));

    b.push(0x03, VOID);
    pushBytes(b, emitGet(outCurL));
    pushBytes(b, emitGet(baseL));
    pushBytes(b, emitGet(wL));
    b.push(0x68, 0x6a);
    pushBytes(b, emitI32Store(0));
    pushBytes(b, emitGet(outCurL));
    pushBytes(b, emitI32Const(4));
    b.push(0x6a);
    pushBytes(b, emitSet(outCurL));
    pushBytes(b, emitGet(wL));
    pushBytes(b, emitGet(wL));
    pushBytes(b, emitI32Const(1));
    b.push(0x6b, 0x71);
    pushBytes(b, emitTee(wL));
    b.push(0x0d, 0x00, 0x0b);
    b.push(0x0b);

    pushBytes(b, emitGet(jL));
    pushBytes(b, emitI32Const(1));
    b.push(0x6a);
    pushBytes(b, emitSet(jL));
    b.push(0x0c, 0x00, 0x0b, 0x0b);

    pushBytes(b, emitGet(outCurL));
    pushBytes(b, emitGet(outP));
    b.push(0x6b);
    pushBytes(b, emitI32Const(2));
    b.push(0x76); // (outCur - outPtr) >>> 2
    return { locals: locals, body: b };
  }

  function buildExtractN(isExcluded, useSimd) {
    // Active:   0=bitsetCount, 1=wordCount, 2=outPtr -> i32 count
    // Excluded: 0=bitsetCount, 1=wordCount, 2=tailMask, 3=outPtr -> i32 count
    var tailP = isExcluded ? 2 : -1;
    var outP = isExcluded ? 3 : 2;
    var outCurL = outP + 1;
    var jL = outP + 2;
    var vecEndL = outP + 3;
    var wL = outP + 4;
    var baseL = outP + 5;
    var kL = outP + 6;
    var b0L = outP + 7;
    var lastL = outP + 8;
    var byteOffL = outP + 9;
    var w64L = outP + 10;
    var vecL = outP + 11;
    var b = [];
    var locals = useSimd ? [[9, I32], [1, I64], [1, V128]] : [[9, I32]];

    pushBytes(b, emitGet(outP));
    pushBytes(b, emitSet(outCurL));
    pushBytes(b, emitI32Const(0));
    pushBytes(b, emitSet(jL));
    pushBytes(b, emitI32Const(CTRL_BITSET_BASE));
    pushBytes(b, emitI32Load(0));
    pushBytes(b, emitSet(b0L));
    if (isExcluded) {
      pushBytes(b, emitGet(1));
      pushBytes(b, emitI32Const(1));
      b.push(0x6b);
      pushBytes(b, emitSet(lastL));
    }

    if (useSimd) {
      if (isExcluded) {
        pushBytes(b, emitGet(1));
        pushBytes(b, emitI32Const(0));
        b.push(0x4b, 0x04, VOID);
        pushBytes(b, emitGet(lastL));
        pushBytes(b, emitI32Const(-4));
        b.push(0x71);
        pushBytes(b, emitSet(vecEndL));
        b.push(0x0b);
      } else {
        pushBytes(b, emitGet(1));
        pushBytes(b, emitI32Const(-4));
        b.push(0x71);
        pushBytes(b, emitSet(vecEndL));
      }

      b.push(0x02, VOID, 0x03, VOID);
      pushBytes(b, emitGet(jL));
      pushBytes(b, emitGet(vecEndL));
      b.push(0x4f, 0x0d, 0x01);

      pushBytes(b, emitGet(jL));
      pushBytes(b, emitI32Const(2));
      b.push(0x74);
      pushBytes(b, emitSet(byteOffL));

      pushBytes(b, emitGet(b0L));
      pushBytes(b, emitGet(byteOffL));
      b.push(0x6a);
      pushBytes(b, emitV128Load(2, 0));
      pushBytes(b, emitSet(vecL));

      pushBytes(b, emitI32Const(1));
      pushBytes(b, emitSet(kL));
      b.push(0x02, VOID, 0x03, VOID);
      pushBytes(b, emitGet(kL));
      pushBytes(b, emitGet(0));
      b.push(0x4f, 0x0d, 0x01);
      pushBytes(b, emitGet(vecL));
      pushBytes(b, simdOp(0x53)); // any_true
      b.push(0x45, 0x0d, 0x01); // break early if already all-zero
      pushBytes(b, emitGet(vecL));
      pushBytes(b, emitI32Const(CTRL_BITSET_BASE));
      pushBytes(b, emitGet(kL));
      pushBytes(b, emitI32Const(2));
      b.push(0x74, 0x6a);
      pushBytes(b, emitI32Load(0));
      pushBytes(b, emitGet(byteOffL));
      b.push(0x6a);
      pushBytes(b, emitV128Load(2, 0));
      pushBytes(b, simdOp(0x4e)); // v128.and
      pushBytes(b, emitSet(vecL));
      pushBytes(b, emitGet(kL));
      pushBytes(b, emitI32Const(1));
      b.push(0x6a);
      pushBytes(b, emitSet(kL));
      b.push(0x0c, 0x00, 0x0b, 0x0b);

      if (isExcluded) {
        pushBytes(b, emitGet(vecL));
        pushBytes(b, simdOp(0x4d)); // v128.not
        pushBytes(b, emitSet(vecL));
      }

      pushBytes(b, emitGet(vecL));
      pushBytes(b, simdOp(0x53));
      b.push(0x04, VOID);
      pushBytes(b, emitGet(jL));
      pushBytes(b, emitI32Const(5));
      b.push(0x74);
      pushBytes(b, emitSet(baseL));
      pushBytes(b, emitGet(vecL));
      pushBytes(b, simdOp(0x1d));
      b.push(0);
      pushBytes(b, emitSet(w64L));
      emitDrainI64Lane(b, w64L, baseL, outCurL, 0);
      pushBytes(b, emitGet(vecL));
      pushBytes(b, simdOp(0x1d));
      b.push(1);
      pushBytes(b, emitSet(w64L));
      emitDrainI64Lane(b, w64L, baseL, outCurL, 64);
      b.push(0x0b);

      pushBytes(b, emitGet(jL));
      pushBytes(b, emitI32Const(4));
      b.push(0x6a);
      pushBytes(b, emitSet(jL));
      b.push(0x0c, 0x00, 0x0b, 0x0b);
    }

    // Scalar tail
    b.push(0x02, VOID, 0x03, VOID);
    pushBytes(b, emitGet(jL));
    pushBytes(b, emitGet(1));
    b.push(0x4f, 0x0d, 0x01);

    pushBytes(b, emitGet(jL));
    pushBytes(b, emitI32Const(2));
    b.push(0x74);
    pushBytes(b, emitSet(byteOffL));

    pushBytes(b, emitGet(b0L));
    pushBytes(b, emitGet(byteOffL));
    b.push(0x6a);
    pushBytes(b, emitI32Load(0));
    pushBytes(b, emitSet(wL));

    pushBytes(b, emitI32Const(1));
    pushBytes(b, emitSet(kL));
    b.push(0x02, VOID, 0x03, VOID);
    pushBytes(b, emitGet(kL));
    pushBytes(b, emitGet(0));
    b.push(0x4f, 0x0d, 0x01);
    pushBytes(b, emitGet(wL));
    b.push(0x45, 0x0d, 0x01);
    pushBytes(b, emitGet(wL));
    pushBytes(b, emitI32Const(CTRL_BITSET_BASE));
    pushBytes(b, emitGet(kL));
    pushBytes(b, emitI32Const(2));
    b.push(0x74, 0x6a);
    pushBytes(b, emitI32Load(0));
    pushBytes(b, emitGet(byteOffL));
    b.push(0x6a);
    pushBytes(b, emitI32Load(0));
    b.push(0x71);
    pushBytes(b, emitSet(wL));
    pushBytes(b, emitGet(kL));
    pushBytes(b, emitI32Const(1));
    b.push(0x6a);
    pushBytes(b, emitSet(kL));
    b.push(0x0c, 0x00, 0x0b, 0x0b);

    if (isExcluded) {
      pushBytes(b, emitGet(wL));
      pushBytes(b, emitI32Const(-1));
      b.push(0x73);
      pushBytes(b, emitSet(wL));
      pushBytes(b, emitGet(jL));
      pushBytes(b, emitGet(lastL));
      b.push(0x46, 0x04, VOID);
      pushBytes(b, emitGet(wL));
      pushBytes(b, emitGet(tailP));
      b.push(0x71);
      pushBytes(b, emitSet(wL));
      b.push(0x0b);
    }

    pushBytes(b, emitGet(wL));
    b.push(0x04, VOID);
    pushBytes(b, emitGet(jL));
    pushBytes(b, emitI32Const(5));
    b.push(0x74);
    pushBytes(b, emitSet(baseL));
    b.push(0x03, VOID);
    pushBytes(b, emitGet(outCurL));
    pushBytes(b, emitGet(baseL));
    pushBytes(b, emitGet(wL));
    b.push(0x68, 0x6a);
    pushBytes(b, emitI32Store(0));
    pushBytes(b, emitGet(outCurL));
    pushBytes(b, emitI32Const(4));
    b.push(0x6a);
    pushBytes(b, emitSet(outCurL));
    pushBytes(b, emitGet(wL));
    pushBytes(b, emitGet(wL));
    pushBytes(b, emitI32Const(1));
    b.push(0x6b, 0x71);
    pushBytes(b, emitTee(wL));
    b.push(0x0d, 0x00, 0x0b);
    b.push(0x0b);

    pushBytes(b, emitGet(jL));
    pushBytes(b, emitI32Const(1));
    b.push(0x6a);
    pushBytes(b, emitSet(jL));
    b.push(0x0c, 0x00, 0x0b, 0x0b);

    pushBytes(b, emitGet(outCurL));
    pushBytes(b, emitGet(outP));
    b.push(0x6b);
    pushBytes(b, emitI32Const(2));
    b.push(0x76);
    return { locals: locals, body: b };
  }

  // Shared contiguous-AoS f64x2 SIMD helpers ([0]=1.0, [8]=v0, [16]=v1, ...)
  function emitPackContigPairs(b, fLen, vOneL, V0, VP0) {
    var pairCount = (fLen + 1) >>> 1;
    if (pairCount >= 1) {
      pushBytes(b, emitGet(vOneL));
      pushBytes(b, emitGet(V0));
      pushBytes(b, simdOp(0x22));
      b.push(1); // f64x2.replace_lane 1 -> (1.0, v0)
      pushBytes(b, emitSet(VP0));
    }
    if (pairCount >= 2) {
      pushBytes(b, emitGet(V0 + 1));
      pushBytes(b, simdOp(0x14)); // f64x2.splat(v1)
      pushBytes(b, emitGet(V0 + 2));
      pushBytes(b, simdOp(0x22));
      b.push(1); // (v1, v2)
      pushBytes(b, emitSet(VP0 + 1));
    }
    if (pairCount >= 3) {
      pushBytes(b, emitGet(V0 + 3));
      pushBytes(b, simdOp(0x14)); // f64x2.splat(v3)
      pushBytes(b, emitGet(V0 + 4));
      pushBytes(b, simdOp(0x22));
      b.push(1); // (v3, v4)
      pushBytes(b, emitSet(VP0 + 2));
    }
  }

  function emitApplyContigPairs(b, ptrL, fLen, V0, VP0, isSub, useSimd) {
    var vecOp = isSub ? 0xf1 : 0xf0; // f64x2.sub : f64x2.add
    var sclOp = isSub ? 0xa1 : 0xa0; // f64.sub : f64.add
    var totalDoubles = fLen + 1;
    var pairCount = totalDoubles >>> 1;
    var hasTail = (totalDoubles & 1) === 1;
    if (useSimd && pairCount > 0) {
      for (var p = 0; p < pairCount; ++p) {
        pushBytes(b, emitGet(ptrL));
        pushBytes(b, emitGet(ptrL));
        pushBytes(b, emitV128Load(3, p * 16));
        pushBytes(b, emitGet(VP0 + p));
        pushBytes(b, simdOp(vecOp));
        pushBytes(b, emitV128Store(3, p * 16));
      }
      if (hasTail) {
        pushBytes(b, emitGet(ptrL));
        pushBytes(b, emitGet(ptrL));
        pushBytes(b, emitF64Load(pairCount * 16));
        pushBytes(b, emitGet(V0 + fLen - 1));
        b.push(sclOp);
        pushBytes(b, emitF64Store(pairCount * 16));
      }
    } else {
      pushBytes(b, emitGet(ptrL));
      pushBytes(b, emitGet(ptrL));
      pushBytes(b, emitF64Load(0));
      pushBytes(b, emitF64Const(1.0));
      b.push(sclOp);
      pushBytes(b, emitF64Store(0));
      for (var fi = 0; fi < fLen; ++fi) {
        pushBytes(b, emitGet(ptrL));
        pushBytes(b, emitGet(ptrL));
        pushBytes(b, emitF64Load((fi + 1) * 8));
        pushBytes(b, emitGet(V0 + fi));
        b.push(sclOp);
        pushBytes(b, emitF64Store((fi + 1) * 8));
      }
    }
  }

  // Co-scan scatter-accumulate generator for fLen = 0..6, up to 5 groups + optional KPI
  // mode: 'range' | 'idxAdd' | 'idxSub'
  // cOffBytes === -2 denotes contiguous AoS layout: [0]=count(1.0), [8]=f0, [16]=f1, ...
  function buildCoScanKernel(fLen, mode, useSimd) {
    var isRange = mode === 'range';
    var isSub = mode === 'idxSub';
    var fOp = isSub ? 0xa1 : 0xa0;
    var pairCount = (fLen + 1) >>> 1;
    var simdPairs = useSimd && pairCount > 0;

    // params (6 i32s):
    //   0=groupCount, 1=kpiPtr, 2=strideBytes, 3=cOffBytes,
    //   range:  4=startRow, 5=endRow
    //   idx:    4=idxPtr,   5=rowCount
    // i32 locals (30, indices 6..35):
    //   6..10  : d0..d4
    //   11..15 : s0..s4
    //   16..21 : col0..col5
    //   22..27 : o0..o5
    //   28     : i (loop var for idx)
    //   29     : row
    //   30     : row4 (byte offset * 4)
    //   31     : row8 (byte offset * 8)
    //   32     : ptr
    //   33     : hasC
    //   34     : end4 (endRow << 2 for range)
    //   35     : effCOff (0 when cOffBytes == -2, else cOffBytes)
    // f64 locals (fLen * 2, starting at 36): V0=36, K0=36+fLen
    // v128 locals (if simdPairs: 1 + pairCount, starting at 36+fLen*2): VONE_L, VP0..
    var D0 = 6, S0 = 11, COL0 = 16, OFF0 = 22;
    var I_L = 28, ROW_L = 29, ROW4_L = 30, ROW8_L = 31, PTR_L = 32, HASC_L = 33, END4_L = 34, EFFC_L = 35;
    var V0 = 36, K0 = 36 + fLen;
    var VONE_L = 36 + fLen * 2, VP0 = VONE_L + 1;
    var b = [];
    var locals = [[30, I32]];
    if (fLen > 0) locals.push([fLen * 2, F64]);
    if (simdPairs) locals.push([1 + pairCount, V128]);
    var g, f;

    // Load d0..d4, s0..s4, col0..col_{fLen-1}
    for (g = 0; g < 5; ++g) {
      pushBytes(b, emitI32Const(CTRL_D_PTR_BASE + g * 4));
      pushBytes(b, emitI32Load(0));
      pushBytes(b, emitSet(D0 + g));
      pushBytes(b, emitI32Const(CTRL_S_PTR_BASE + g * 4));
      pushBytes(b, emitI32Load(0));
      pushBytes(b, emitSet(S0 + g));
    }
    for (f = 0; f < fLen; ++f) {
      pushBytes(b, emitI32Const(CTRL_COL_PTR_BASE + f * 4));
      pushBytes(b, emitI32Load(0));
      pushBytes(b, emitSet(COL0 + f));
    }

    function emitDynamicGroupUpdate(gIdx, assumeHasC) {
      pushBytes(b, emitGet(D0 + gIdx));
      pushBytes(b, emitGet(S0 + gIdx));
      pushBytes(b, emitGet(ROW4_L));
      b.push(0x6a);
      pushBytes(b, emitI32Load(0));
      pushBytes(b, emitGet(2));
      b.push(0x6c, 0x6a);
      pushBytes(b, emitSet(PTR_L));

      if (assumeHasC) {
        pushBytes(b, emitGet(PTR_L));
        pushBytes(b, emitGet(EFFC_L));
        b.push(0x6a);
        pushBytes(b, emitGet(PTR_L));
        pushBytes(b, emitGet(EFFC_L));
        b.push(0x6a);
        pushBytes(b, emitF64Load(0));
        pushBytes(b, emitF64Const(1.0));
        b.push(fOp);
        pushBytes(b, emitF64Store(0));
      }
      for (var fi = 0; fi < fLen; ++fi) {
        pushBytes(b, emitGet(PTR_L));
        pushBytes(b, emitGet(OFF0 + fi));
        b.push(0x6a);
        pushBytes(b, emitGet(PTR_L));
        pushBytes(b, emitGet(OFF0 + fi));
        b.push(0x6a);
        pushBytes(b, emitF64Load(0));
        pushBytes(b, emitGet(V0 + fi));
        b.push(fOp);
        pushBytes(b, emitF64Store(0));
      }
    }

    function emitContigGroupUpdate(gIdx) {
      pushBytes(b, emitGet(D0 + gIdx));
      pushBytes(b, emitGet(S0 + gIdx));
      pushBytes(b, emitGet(ROW4_L));
      b.push(0x6a);
      pushBytes(b, emitI32Load(0));
      pushBytes(b, emitGet(2));
      b.push(0x6c, 0x6a);
      pushBytes(b, emitSet(PTR_L));
      emitApplyContigPairs(b, PTR_L, fLen, V0, VP0, isSub, simdPairs);
    }

    function emitLoopBody(fixedCount, isContig, assumeHasC) {
      if (isRange) {
        pushBytes(b, emitGet(4));
        pushBytes(b, emitI32Const(2));
        b.push(0x74);
        pushBytes(b, emitSet(ROW4_L));
        pushBytes(b, emitGet(5));
        pushBytes(b, emitI32Const(2));
        b.push(0x74);
        pushBytes(b, emitSet(END4_L));
        if (fLen > 0) {
          pushBytes(b, emitGet(4));
          pushBytes(b, emitI32Const(3));
          b.push(0x74);
          pushBytes(b, emitSet(ROW8_L));
        }
      } else {
        pushBytes(b, emitI32Const(0));
        pushBytes(b, emitSet(I_L));
      }

      b.push(0x02, VOID, 0x03, VOID);
      if (isRange) {
        pushBytes(b, emitGet(ROW4_L));
        pushBytes(b, emitGet(END4_L));
        b.push(0x4f, 0x0d, 0x01);
      } else {
        pushBytes(b, emitGet(I_L));
        pushBytes(b, emitGet(5));
        b.push(0x4f, 0x0d, 0x01);

        pushBytes(b, emitGet(4));
        pushBytes(b, emitGet(I_L));
        pushBytes(b, emitI32Const(2));
        b.push(0x74, 0x6a);
        pushBytes(b, emitI32Load(0));
        pushBytes(b, emitTee(ROW_L));
        pushBytes(b, emitI32Const(2));
        b.push(0x74);
        pushBytes(b, emitSet(ROW4_L));
        if (fLen > 0) {
          pushBytes(b, emitGet(ROW_L));
          pushBytes(b, emitI32Const(3));
          b.push(0x74);
          pushBytes(b, emitSet(ROW8_L));
        }
      }

      for (var fi = 0; fi < fLen; ++fi) {
        pushBytes(b, emitGet(COL0 + fi));
        pushBytes(b, emitGet(ROW8_L));
        b.push(0x6a);
        pushBytes(b, emitF64Load(0));
        pushBytes(b, emitTee(V0 + fi));
        pushBytes(b, emitGet(K0 + fi));
        b.push(0xa0);
        pushBytes(b, emitSet(K0 + fi));
      }
      if (isContig && simdPairs) {
        emitPackContigPairs(b, fLen, VONE_L, V0, VP0);
      }

      if (fixedCount > 0) {
        for (var gi = 0; gi < fixedCount; ++gi) {
          if (isContig) emitContigGroupUpdate(gi);
          else emitDynamicGroupUpdate(gi, assumeHasC);
        }
      } else {
        emitDynamicGroupUpdate(0, assumeHasC);
        for (var gj = 1; gj < 5; ++gj) {
          pushBytes(b, emitGet(0));
          pushBytes(b, emitI32Const(gj));
          b.push(0x4b, 0x04, VOID);
          emitDynamicGroupUpdate(gj, assumeHasC);
          b.push(0x0b);
        }
      }

      if (isRange) {
        pushBytes(b, emitGet(ROW4_L));
        pushBytes(b, emitI32Const(4));
        b.push(0x6a);
        pushBytes(b, emitSet(ROW4_L));
        if (fLen > 0) {
          pushBytes(b, emitGet(ROW8_L));
          pushBytes(b, emitI32Const(8));
          b.push(0x6a);
          pushBytes(b, emitSet(ROW8_L));
        }
      } else {
        pushBytes(b, emitGet(I_L));
        pushBytes(b, emitI32Const(1));
        b.push(0x6a);
        pushBytes(b, emitSet(I_L));
      }
      b.push(0x0c, 0x00, 0x0b, 0x0b);
    }

    function emitContigGroupDispatch() {
      // Specialized branchless-inside-loop dispatch for groupCount = 5, 4, 3, 2, 1
      pushBytes(b, emitGet(0));
      pushBytes(b, emitI32Const(5));
      b.push(0x46, 0x04, VOID);
      emitLoopBody(5, true, true);
      b.push(0x05);
      pushBytes(b, emitGet(0));
      pushBytes(b, emitI32Const(4));
      b.push(0x46, 0x04, VOID);
      emitLoopBody(4, true, true);
      b.push(0x05);
      pushBytes(b, emitGet(0));
      pushBytes(b, emitI32Const(3));
      b.push(0x46, 0x04, VOID);
      emitLoopBody(3, true, true);
      b.push(0x05);
      pushBytes(b, emitGet(0));
      pushBytes(b, emitI32Const(2));
      b.push(0x46, 0x04, VOID);
      emitLoopBody(2, true, true);
      b.push(0x05);
      emitLoopBody(1, true, true);
      b.push(0x0b, 0x0b, 0x0b, 0x0b);
    }

    // Branch on cOffBytes == -2 (contiguous [1.0, f0, f1, ...] SIMD fast path!)
    pushBytes(b, emitGet(3));
    pushBytes(b, emitI32Const(-2));
    b.push(0x46, 0x04, VOID);
    pushBytes(b, emitI32Const(1));
    pushBytes(b, emitSet(HASC_L));
    pushBytes(b, emitI32Const(0));
    pushBytes(b, emitSet(EFFC_L));
    for (f = 0; f < fLen; ++f) {
      pushBytes(b, emitI32Const((f + 1) * 8));
      pushBytes(b, emitSet(OFF0 + f));
    }
    if (simdPairs) {
      pushBytes(b, emitF64Const(1.0));
      pushBytes(b, simdOp(0x14)); // f64x2.splat(1.0)
      pushBytes(b, emitSet(VONE_L));
    }
    emitContigGroupDispatch();
    b.push(0x05); // else: general dynamic-offset layout
    pushBytes(b, emitGet(3));
    pushBytes(b, emitSet(EFFC_L));
    pushBytes(b, emitGet(3));
    pushBytes(b, emitI32Const(0));
    b.push(0x4e);
    pushBytes(b, emitSet(HASC_L));
    for (f = 0; f < fLen; ++f) {
      pushBytes(b, emitI32Const(CTRL_OFF_BASE + f * 4));
      pushBytes(b, emitI32Load(0));
      pushBytes(b, emitSet(OFF0 + f));
    }
    pushBytes(b, emitGet(HASC_L));
    b.push(0x04, VOID);
    emitLoopBody(0, false, true);
    b.push(0x05);
    emitLoopBody(0, false, false);
    b.push(0x0b);
    b.push(0x0b);

    // Flush KPI accumulators if kpiPtr != 0
    pushBytes(b, emitGet(1));
    b.push(0x04, VOID);
    pushBytes(b, emitGet(HASC_L));
    b.push(0x04, VOID);
    pushBytes(b, emitGet(1));
    pushBytes(b, emitGet(EFFC_L));
    b.push(0x6a);
    pushBytes(b, emitGet(1));
    pushBytes(b, emitGet(EFFC_L));
    b.push(0x6a);
    pushBytes(b, emitF64Load(0));
    if (isRange) {
      pushBytes(b, emitGet(5));
      pushBytes(b, emitGet(4));
      b.push(0x6b);
    } else {
      pushBytes(b, emitGet(5));
    }
    b.push(0xb8);
    b.push(fOp);
    pushBytes(b, emitF64Store(0));
    b.push(0x0b);

    for (f = 0; f < fLen; ++f) {
      pushBytes(b, emitGet(1));
      pushBytes(b, emitGet(OFF0 + f));
      b.push(0x6a);
      pushBytes(b, emitGet(1));
      pushBytes(b, emitGet(OFF0 + f));
      b.push(0x6a);
      pushBytes(b, emitF64Load(0));
      pushBytes(b, emitGet(K0 + f));
      b.push(fOp);
      pushBytes(b, emitF64Store(0));
    }
    b.push(0x0b);

    return { locals: locals, body: b };
  }

  // Dense split scatter-accumulate generator for fLen = 0..6 (with f64x2 SIMD contiguous fast path!)
  function buildSdScanKernel(fLen, mode, useSimd) {
    var isRange = mode === 'range';
    var isSub = mode === 'idxSub';
    var fOp = isSub ? 0xa1 : 0xa0;
    var pairCount = (fLen + 1) >>> 1;
    var simdPairs = useSimd && pairCount > 0;

    // params (8 i32s):
    //   0=dataPtr, 1=pSlotsPtr, 2=sCodesPtr, 3=sStride, 4=strideBytes, 5=cOffBytes,
    //   range: 6=startRow, 7=endRow
    //   idx:   6=idxPtr,   7=rowCount
    // i32 locals (19, indices 8..26):
    //   8..13  : col0..col5
    //   14..19 : o0..o5
    //   20     : i, 21: row, 22: row4, 23: row8, 24: ptr, 25: hasC, 26: end4
    // f64 locals (fLen, starting at 27): V0=27
    // v128 locals (if simdPairs: 1 + pairCount, starting at 27+fLen): VONE_L, VP0
    var COL0 = 8, OFF0 = 14;
    var I_L = 20, ROW_L = 21, ROW4_L = 22, ROW8_L = 23, PTR_L = 24, HASC_L = 25, END4_L = 26;
    var V0 = 27, VONE_L = 27 + fLen, VP0 = VONE_L + 1;
    var b = [];
    var locals = [[19, I32]];
    if (fLen > 0) locals.push([fLen, F64]);
    if (simdPairs) locals.push([1 + pairCount, V128]);
    var f;

    for (f = 0; f < fLen; ++f) {
      pushBytes(b, emitI32Const(CTRL_COL_PTR_BASE + f * 4));
      pushBytes(b, emitI32Load(0));
      pushBytes(b, emitSet(COL0 + f));
    }

    function emitSdLoop(isContig) {
      if (isRange) {
        pushBytes(b, emitGet(6));
        pushBytes(b, emitI32Const(2));
        b.push(0x74);
        pushBytes(b, emitSet(ROW4_L));
        pushBytes(b, emitGet(7));
        pushBytes(b, emitI32Const(2));
        b.push(0x74);
        pushBytes(b, emitSet(END4_L));
        if (fLen > 0) {
          pushBytes(b, emitGet(6));
          pushBytes(b, emitI32Const(3));
          b.push(0x74);
          pushBytes(b, emitSet(ROW8_L));
        }
      } else {
        pushBytes(b, emitI32Const(0));
        pushBytes(b, emitSet(I_L));
      }

      b.push(0x02, VOID, 0x03, VOID);
      if (isRange) {
        pushBytes(b, emitGet(ROW4_L));
        pushBytes(b, emitGet(END4_L));
        b.push(0x4f, 0x0d, 0x01);
      } else {
        pushBytes(b, emitGet(I_L));
        pushBytes(b, emitGet(7));
        b.push(0x4f, 0x0d, 0x01);
        pushBytes(b, emitGet(6));
        pushBytes(b, emitGet(I_L));
        pushBytes(b, emitI32Const(2));
        b.push(0x74, 0x6a);
        pushBytes(b, emitI32Load(0));
        pushBytes(b, emitTee(ROW_L));
        pushBytes(b, emitI32Const(2));
        b.push(0x74);
        pushBytes(b, emitSet(ROW4_L));
        if (fLen > 0) {
          pushBytes(b, emitGet(ROW_L));
          pushBytes(b, emitI32Const(3));
          b.push(0x74);
          pushBytes(b, emitSet(ROW8_L));
        }
      }

      // ptr = dataPtr + (pSlots[row] * sStride + sCodes[row]) * strideBytes
      pushBytes(b, emitGet(0));
      pushBytes(b, emitGet(1));
      pushBytes(b, emitGet(ROW4_L));
      b.push(0x6a);
      pushBytes(b, emitI32Load(0));
      pushBytes(b, emitGet(3));
      b.push(0x6c);
      pushBytes(b, emitGet(2));
      pushBytes(b, emitGet(ROW4_L));
      b.push(0x6a);
      pushBytes(b, emitI32Load(0));
      b.push(0x6a);
      pushBytes(b, emitGet(4));
      b.push(0x6c, 0x6a);
      pushBytes(b, emitSet(PTR_L));

      if (isContig) {
        for (f = 0; f < fLen; ++f) {
          pushBytes(b, emitGet(COL0 + f));
          pushBytes(b, emitGet(ROW8_L));
          b.push(0x6a);
          pushBytes(b, emitF64Load(0));
          pushBytes(b, emitSet(V0 + f));
        }
        if (simdPairs) emitPackContigPairs(b, fLen, VONE_L, V0, VP0);
        emitApplyContigPairs(b, PTR_L, fLen, V0, VP0, isSub, simdPairs);
      } else {
        pushBytes(b, emitGet(HASC_L));
        b.push(0x04, VOID);
        pushBytes(b, emitGet(PTR_L));
        pushBytes(b, emitGet(5));
        b.push(0x6a);
        pushBytes(b, emitGet(PTR_L));
        pushBytes(b, emitGet(5));
        b.push(0x6a);
        pushBytes(b, emitF64Load(0));
        pushBytes(b, emitF64Const(1.0));
        b.push(fOp);
        pushBytes(b, emitF64Store(0));
        b.push(0x0b);

        for (f = 0; f < fLen; ++f) {
          pushBytes(b, emitGet(PTR_L));
          pushBytes(b, emitGet(OFF0 + f));
          b.push(0x6a);
          pushBytes(b, emitGet(PTR_L));
          pushBytes(b, emitGet(OFF0 + f));
          b.push(0x6a);
          pushBytes(b, emitF64Load(0));
          pushBytes(b, emitGet(COL0 + f));
          pushBytes(b, emitGet(ROW8_L));
          b.push(0x6a);
          pushBytes(b, emitF64Load(0));
          b.push(fOp);
          pushBytes(b, emitF64Store(0));
        }
      }

      if (isRange) {
        pushBytes(b, emitGet(ROW4_L));
        pushBytes(b, emitI32Const(4));
        b.push(0x6a);
        pushBytes(b, emitSet(ROW4_L));
        if (fLen > 0) {
          pushBytes(b, emitGet(ROW8_L));
          pushBytes(b, emitI32Const(8));
          b.push(0x6a);
          pushBytes(b, emitSet(ROW8_L));
        }
      } else {
        pushBytes(b, emitGet(I_L));
        pushBytes(b, emitI32Const(1));
        b.push(0x6a);
        pushBytes(b, emitSet(I_L));
      }
      b.push(0x0c, 0x00, 0x0b, 0x0b);
    }

    pushBytes(b, emitGet(5));
    pushBytes(b, emitI32Const(-2));
    b.push(0x46, 0x04, VOID);
    if (simdPairs) {
      pushBytes(b, emitF64Const(1.0));
      pushBytes(b, simdOp(0x14));
      pushBytes(b, emitSet(VONE_L));
    }
    emitSdLoop(true);
    b.push(0x05);
    pushBytes(b, emitGet(5));
    pushBytes(b, emitI32Const(0));
    b.push(0x4e);
    pushBytes(b, emitSet(HASC_L));
    for (f = 0; f < fLen; ++f) {
      pushBytes(b, emitI32Const(CTRL_OFF_BASE + f * 4));
      pushBytes(b, emitI32Load(0));
      pushBytes(b, emitSet(OFF0 + f));
    }
    emitSdLoop(false);
    b.push(0x0b);

    return { locals: locals, body: b };
  }

  // ============================================================================
  // Falcon Prefix-Sum Brush WASM-SIMD Kernels
  // ============================================================================

  function buildFalconBinDiscreteU32() {
    // params (6 i32s): 0=codesPtr, 1=rowIdxPtr (0=seq), 2=baseCount, 3=codeToBinPtr, 4=rowBinsPtr, 5=prefixCountsPtr
    // locals (4 i32s): 6=j, 7=row, 8=b, 9=p
    var b = [];
    var locals = [[4, I32]];

    function emitBody(isSeq) {
      pushBytes(b, emitI32Const(0));
      pushBytes(b, emitSet(6));
      b.push(0x02, VOID, 0x03, VOID);
      pushBytes(b, emitGet(6));
      pushBytes(b, emitGet(2));
      b.push(0x4f, 0x0d, 0x01);

      if (!isSeq) {
        pushBytes(b, emitGet(1));
        pushBytes(b, emitGet(6));
        pushBytes(b, emitI32Const(2));
        b.push(0x74, 0x6a);
        pushBytes(b, emitI32Load(0));
        pushBytes(b, emitSet(7));
      }

      // b = codeToBin[codes[row]]
      pushBytes(b, emitGet(3));
      pushBytes(b, emitGet(0));
      pushBytes(b, emitGet(isSeq ? 6 : 7));
      pushBytes(b, emitI32Const(2));
      b.push(0x74, 0x6a);
      pushBytes(b, emitI32Load(0));
      pushBytes(b, emitI32Const(2));
      b.push(0x74, 0x6a);
      pushBytes(b, emitI32Load(0));
      pushBytes(b, emitSet(8));

      // rowBins[j] = b (u16)
      pushBytes(b, emitGet(4));
      pushBytes(b, emitGet(6));
      pushBytes(b, emitI32Const(1));
      b.push(0x74, 0x6a);
      pushBytes(b, emitGet(8));
      pushBytes(b, emitI32Store16(0));

      // prefixCounts[b + 1] += 1
      pushBytes(b, emitGet(5));
      pushBytes(b, emitGet(8));
      pushBytes(b, emitI32Const(1));
      b.push(0x6a);
      pushBytes(b, emitI32Const(2));
      b.push(0x74, 0x6a);
      pushBytes(b, emitTee(9));
      pushBytes(b, emitGet(9));
      pushBytes(b, emitI32Load(0));
      pushBytes(b, emitI32Const(1));
      b.push(0x6a);
      pushBytes(b, emitI32Store(0));

      pushBytes(b, emitGet(6));
      pushBytes(b, emitI32Const(1));
      b.push(0x6a);
      pushBytes(b, emitSet(6));
      b.push(0x0c, 0x00, 0x0b, 0x0b);
    }

    pushBytes(b, emitGet(1));
    b.push(0x45, 0x04, VOID); // if (rowIdxPtr == 0)
    emitBody(true);
    b.push(0x05);
    emitBody(false);
    b.push(0x0b);
    return { locals: locals, body: b };
  }

  function buildFalconBinArithF64() {
    // params (11):
    //   0=valsPtr:i32, 1=rowIdxPtr:i32 (0=seq), 2=baseCount:i32,
    //   3=origin:f64, 4=limit:f64, 5=scale:f64, 6=maxMid:i32,
    //   7=rowBinsPtr:i32, 8=binCountsPtr:i32, 9=binMinPtr:i32, 10=binMaxPtr:i32
    // i32 locals (5, 11..15): 11=j, 12=row, 13=bin, 14=p, 15=hiBin
    // f64 locals (1, 16): 16=v
    var b = [];
    var locals = [[5, I32], [1, F64]];

    pushBytes(b, emitGet(6));
    pushBytes(b, emitI32Const(1));
    b.push(0x6a);
    pushBytes(b, emitSet(15)); // hiBin = maxMid + 1

    function emitBody(isSeq) {
      pushBytes(b, emitI32Const(0));
      pushBytes(b, emitSet(11));
      b.push(0x02, VOID, 0x03, VOID);
      pushBytes(b, emitGet(11));
      pushBytes(b, emitGet(2));
      b.push(0x4f, 0x0d, 0x01);

      if (!isSeq) {
        pushBytes(b, emitGet(1));
        pushBytes(b, emitGet(11));
        pushBytes(b, emitI32Const(2));
        b.push(0x74, 0x6a);
        pushBytes(b, emitI32Load(0));
        pushBytes(b, emitSet(12));
      }

      pushBytes(b, emitGet(0));
      pushBytes(b, emitGet(isSeq ? 11 : 12));
      pushBytes(b, emitI32Const(3));
      b.push(0x74, 0x6a);
      pushBytes(b, emitF64Load(0));
      pushBytes(b, emitSet(16)); // v

      // if (v < origin) bin = 0
      pushBytes(b, emitGet(16));
      pushBytes(b, emitGet(3));
      b.push(0x63, 0x04, VOID);
      pushBytes(b, emitI32Const(0));
      pushBytes(b, emitSet(13));
      b.push(0x05);
      // else if (v >= limit) bin = hiBin
      pushBytes(b, emitGet(16));
      pushBytes(b, emitGet(4));
      b.push(0x66, 0x04, VOID);
      pushBytes(b, emitGet(15));
      pushBytes(b, emitSet(13));
      b.push(0x05);
      // else bin = clamp(1 + trunc((v - origin) * scale), 1, maxMid)
      pushBytes(b, emitGet(16));
      pushBytes(b, emitGet(3));
      b.push(0xa1); // f64.sub
      pushBytes(b, emitGet(5));
      b.push(0xa2, 0xfc, 0x02); // f64.mul, i32.trunc_sat_f64_s
      pushBytes(b, emitI32Const(1));
      b.push(0x6a);
      pushBytes(b, emitTee(13));
      pushBytes(b, emitGet(6));
      b.push(0x4a, 0x04, VOID); // if (bin > maxMid) bin = maxMid
      pushBytes(b, emitGet(6));
      pushBytes(b, emitSet(13));
      b.push(0x05);
      pushBytes(b, emitGet(13));
      pushBytes(b, emitI32Const(1));
      b.push(0x48, 0x04, VOID); // else if (bin < 1) bin = 1
      pushBytes(b, emitI32Const(1));
      pushBytes(b, emitSet(13));
      b.push(0x0b, 0x0b, 0x0b, 0x0b);

      // rowBins[j] = bin
      pushBytes(b, emitGet(7));
      pushBytes(b, emitGet(11));
      pushBytes(b, emitI32Const(1));
      b.push(0x74, 0x6a);
      pushBytes(b, emitGet(13));
      pushBytes(b, emitI32Store16(0));

      // binCounts[bin] += 1
      pushBytes(b, emitGet(8));
      pushBytes(b, emitGet(13));
      pushBytes(b, emitI32Const(2));
      b.push(0x74, 0x6a);
      pushBytes(b, emitTee(14));
      pushBytes(b, emitGet(14));
      pushBytes(b, emitI32Load(0));
      pushBytes(b, emitI32Const(1));
      b.push(0x6a);
      pushBytes(b, emitI32Store(0));

      // if (v < binMin[bin]) binMin[bin] = v
      pushBytes(b, emitGet(9));
      pushBytes(b, emitGet(13));
      pushBytes(b, emitI32Const(3));
      b.push(0x74, 0x6a);
      pushBytes(b, emitTee(14));
      pushBytes(b, emitF64Load(0));
      pushBytes(b, emitGet(16));
      b.push(0x64, 0x04, VOID); // oldMin > v
      pushBytes(b, emitGet(14));
      pushBytes(b, emitGet(16));
      pushBytes(b, emitF64Store(0));
      b.push(0x0b);

      // if (v > binMax[bin]) binMax[bin] = v
      pushBytes(b, emitGet(10));
      pushBytes(b, emitGet(13));
      pushBytes(b, emitI32Const(3));
      b.push(0x74, 0x6a);
      pushBytes(b, emitTee(14));
      pushBytes(b, emitF64Load(0));
      pushBytes(b, emitGet(16));
      b.push(0x63, 0x04, VOID); // oldMax < v
      pushBytes(b, emitGet(14));
      pushBytes(b, emitGet(16));
      pushBytes(b, emitF64Store(0));
      b.push(0x0b);

      pushBytes(b, emitGet(11));
      pushBytes(b, emitI32Const(1));
      b.push(0x6a);
      pushBytes(b, emitSet(11));
      b.push(0x0c, 0x00, 0x0b, 0x0b);
    }

    pushBytes(b, emitGet(1));
    b.push(0x45, 0x04, VOID);
    emitBody(true);
    b.push(0x05);
    emitBody(false);
    b.push(0x0b);
    return { locals: locals, body: b };
  }

  function buildFalconCsrScatter() {
    // params (5 i32s): 0=rowBinsPtr, 1=rowIdxPtr (0=seq), 2=baseCount, 3=writePosPtr, 4=binRowsPtr
    // locals (4 i32s): 5=j, 6=row, 7=posPtr, 8=pos
    var b = [];
    var locals = [[4, I32]];

    function emitBody(isSeq) {
      pushBytes(b, emitI32Const(0));
      pushBytes(b, emitSet(5));
      b.push(0x02, VOID, 0x03, VOID);
      pushBytes(b, emitGet(5));
      pushBytes(b, emitGet(2));
      b.push(0x4f, 0x0d, 0x01);

      if (!isSeq) {
        pushBytes(b, emitGet(1));
        pushBytes(b, emitGet(5));
        pushBytes(b, emitI32Const(2));
        b.push(0x74, 0x6a);
        pushBytes(b, emitI32Load(0));
        pushBytes(b, emitSet(6));
      }

      pushBytes(b, emitGet(3));
      pushBytes(b, emitGet(0));
      pushBytes(b, emitGet(5));
      pushBytes(b, emitI32Const(1));
      b.push(0x74, 0x6a);
      pushBytes(b, emitI32Load16U(0));
      pushBytes(b, emitI32Const(2));
      b.push(0x74, 0x6a);
      pushBytes(b, emitTee(7));
      pushBytes(b, emitI32Load(0));
      pushBytes(b, emitSet(8));

      pushBytes(b, emitGet(7));
      pushBytes(b, emitGet(8));
      pushBytes(b, emitI32Const(1));
      b.push(0x6a);
      pushBytes(b, emitI32Store(0));

      pushBytes(b, emitGet(4));
      pushBytes(b, emitGet(8));
      pushBytes(b, emitI32Const(2));
      b.push(0x74, 0x6a);
      pushBytes(b, emitGet(isSeq ? 5 : 6));
      pushBytes(b, emitI32Store(0));

      pushBytes(b, emitGet(5));
      pushBytes(b, emitI32Const(1));
      b.push(0x6a);
      pushBytes(b, emitSet(5));
      b.push(0x0c, 0x00, 0x0b, 0x0b);
    }

    pushBytes(b, emitGet(1));
    b.push(0x45, 0x04, VOID);
    emitBody(true);
    b.push(0x05);
    emitBody(false);
    b.push(0x0b);
    return { locals: locals, body: b };
  }

  function buildFalconFilterBinF64() {
    // params (7): 0=valsPtr:i32, 1=binRowsPtr:i32, 2=start:i32, 3=end:i32, 4=lo:f64, 5=hi:f64, 6=outPtr:i32 -> i32 written
    // i32 locals (3): 7=j, 8=row, 9=outCur; f64 locals (1): 10=v
    var b = [];
    var locals = [[3, I32], [1, F64]];

    pushBytes(b, emitGet(6));
    pushBytes(b, emitSet(9));
    pushBytes(b, emitGet(2));
    pushBytes(b, emitSet(7));

    b.push(0x02, VOID, 0x03, VOID);
    pushBytes(b, emitGet(7));
    pushBytes(b, emitGet(3));
    b.push(0x4f, 0x0d, 0x01);

    pushBytes(b, emitGet(1));
    pushBytes(b, emitGet(7));
    pushBytes(b, emitI32Const(2));
    b.push(0x74, 0x6a);
    pushBytes(b, emitI32Load(0));
    pushBytes(b, emitTee(8));
    pushBytes(b, emitI32Const(3));
    b.push(0x74);
    pushBytes(b, emitGet(0));
    b.push(0x6a);
    pushBytes(b, emitF64Load(0));
    pushBytes(b, emitTee(10));
    pushBytes(b, emitGet(4));
    b.push(0x66); // v >= lo
    pushBytes(b, emitGet(10));
    pushBytes(b, emitGet(5));
    b.push(0x63, 0x71, 0x04, VOID); // (v >= lo) & (v < hi)
    pushBytes(b, emitGet(9));
    pushBytes(b, emitGet(8));
    pushBytes(b, emitI32Store(0));
    pushBytes(b, emitGet(9));
    pushBytes(b, emitI32Const(4));
    b.push(0x6a);
    pushBytes(b, emitSet(9));
    b.push(0x0b);

    pushBytes(b, emitGet(7));
    pushBytes(b, emitI32Const(1));
    b.push(0x6a);
    pushBytes(b, emitSet(7));
    b.push(0x0c, 0x00, 0x0b, 0x0b);

    pushBytes(b, emitGet(9));
    pushBytes(b, emitGet(6));
    b.push(0x6b);
    pushBytes(b, emitI32Const(2));
    b.push(0x76);
    return { locals: locals, body: b };
  }

  function buildFalconPrefixSumF64(useSimd) {
    // params (3 i32s): 0=cubePtr, 1=binCount, 2=planeDoubles
    // locals (6 i32s): 3=b, 4=planeBytes, 5=dst, 6=src, 7=k, 8=vecLim
    var b = [];
    var locals = [[6, I32]];

    pushBytes(b, emitGet(2));
    pushBytes(b, emitI32Const(3));
    b.push(0x74);
    pushBytes(b, emitSet(4)); // planeBytes = planeDoubles << 3

    if (useSimd) {
      pushBytes(b, emitGet(2));
      pushBytes(b, emitI32Const(-2));
      b.push(0x71);
      pushBytes(b, emitI32Const(3));
      b.push(0x74);
      pushBytes(b, emitSet(8)); // vecLim = (planeDoubles & ~1) << 3
    }

    pushBytes(b, emitI32Const(1));
    pushBytes(b, emitSet(3));
    pushBytes(b, emitGet(0));
    pushBytes(b, emitSet(6)); // src = cubePtr + 0
    pushBytes(b, emitGet(0));
    pushBytes(b, emitGet(4));
    b.push(0x6a);
    pushBytes(b, emitSet(5)); // dst = cubePtr + planeBytes

    b.push(0x02, VOID, 0x03, VOID);
    pushBytes(b, emitGet(3));
    pushBytes(b, emitGet(1));
    b.push(0x4d, 0x45, 0x0d, 0x01); // !(b <= binCount) -> break

    pushBytes(b, emitI32Const(0));
    pushBytes(b, emitSet(7));
    if (useSimd) {
      b.push(0x02, VOID, 0x03, VOID);
      pushBytes(b, emitGet(7));
      pushBytes(b, emitGet(8));
      b.push(0x4f, 0x0d, 0x01);
      pushBytes(b, emitGet(5));
      pushBytes(b, emitGet(7));
      b.push(0x6a);
      pushBytes(b, emitGet(5));
      pushBytes(b, emitGet(7));
      b.push(0x6a);
      pushBytes(b, emitV128Load(3, 0));
      pushBytes(b, emitGet(6));
      pushBytes(b, emitGet(7));
      b.push(0x6a);
      pushBytes(b, emitV128Load(3, 0));
      pushBytes(b, simdOp(0xf0)); // f64x2.add
      pushBytes(b, emitV128Store(3, 0));
      pushBytes(b, emitGet(7));
      pushBytes(b, emitI32Const(16));
      b.push(0x6a);
      pushBytes(b, emitSet(7));
      b.push(0x0c, 0x00, 0x0b, 0x0b);
    }
    b.push(0x02, VOID, 0x03, VOID);
    pushBytes(b, emitGet(7));
    pushBytes(b, emitGet(4));
    b.push(0x4f, 0x0d, 0x01);
    pushBytes(b, emitGet(5));
    pushBytes(b, emitGet(7));
    b.push(0x6a);
    pushBytes(b, emitGet(5));
    pushBytes(b, emitGet(7));
    b.push(0x6a);
    pushBytes(b, emitF64Load(0));
    pushBytes(b, emitGet(6));
    pushBytes(b, emitGet(7));
    b.push(0x6a);
    pushBytes(b, emitF64Load(0));
    b.push(0xa0);
    pushBytes(b, emitF64Store(0));
    pushBytes(b, emitGet(7));
    pushBytes(b, emitI32Const(8));
    b.push(0x6a);
    pushBytes(b, emitSet(7));
    b.push(0x0c, 0x00, 0x0b, 0x0b);

    pushBytes(b, emitGet(5));
    pushBytes(b, emitSet(6));
    pushBytes(b, emitGet(5));
    pushBytes(b, emitGet(4));
    b.push(0x6a);
    pushBytes(b, emitSet(5));
    pushBytes(b, emitGet(3));
    pushBytes(b, emitI32Const(1));
    b.push(0x6a);
    pushBytes(b, emitSet(3));
    b.push(0x0c, 0x00, 0x0b, 0x0b);

    return { locals: locals, body: b };
  }

  function buildFalconSliceSubF64(useSimd) {
    // params (5 i32s): 0=cubePtr, 1=loByteOff, 2=hiByteOff, 3=dstPtr, 4=totalDoubles
    // locals (5 i32s): 5=hiPtr, 6=loPtr, 7=k, 8=totalBytes, 9=vecLim
    var b = [];
    var locals = [[5, I32]];

    pushBytes(b, emitGet(0));
    pushBytes(b, emitGet(2));
    b.push(0x6a);
    pushBytes(b, emitSet(5));
    pushBytes(b, emitGet(0));
    pushBytes(b, emitGet(1));
    b.push(0x6a);
    pushBytes(b, emitSet(6));
    pushBytes(b, emitGet(4));
    pushBytes(b, emitI32Const(3));
    b.push(0x74);
    pushBytes(b, emitSet(8));
    pushBytes(b, emitI32Const(0));
    pushBytes(b, emitSet(7));

    if (useSimd) {
      pushBytes(b, emitGet(4));
      pushBytes(b, emitI32Const(-2));
      b.push(0x71);
      pushBytes(b, emitI32Const(3));
      b.push(0x74);
      pushBytes(b, emitSet(9));

      b.push(0x02, VOID, 0x03, VOID);
      pushBytes(b, emitGet(7));
      pushBytes(b, emitGet(9));
      b.push(0x4f, 0x0d, 0x01);
      pushBytes(b, emitGet(3));
      pushBytes(b, emitGet(7));
      b.push(0x6a);
      pushBytes(b, emitGet(5));
      pushBytes(b, emitGet(7));
      b.push(0x6a);
      pushBytes(b, emitV128Load(3, 0));
      pushBytes(b, emitGet(6));
      pushBytes(b, emitGet(7));
      b.push(0x6a);
      pushBytes(b, emitV128Load(3, 0));
      pushBytes(b, simdOp(0xf1)); // f64x2.sub
      pushBytes(b, emitV128Store(3, 0));
      pushBytes(b, emitGet(7));
      pushBytes(b, emitI32Const(16));
      b.push(0x6a);
      pushBytes(b, emitSet(7));
      b.push(0x0c, 0x00, 0x0b, 0x0b);
    }

    b.push(0x02, VOID, 0x03, VOID);
    pushBytes(b, emitGet(7));
    pushBytes(b, emitGet(8));
    b.push(0x4f, 0x0d, 0x01);
    pushBytes(b, emitGet(3));
    pushBytes(b, emitGet(7));
    b.push(0x6a);
    pushBytes(b, emitGet(5));
    pushBytes(b, emitGet(7));
    b.push(0x6a);
    pushBytes(b, emitF64Load(0));
    pushBytes(b, emitGet(6));
    pushBytes(b, emitGet(7));
    b.push(0x6a);
    pushBytes(b, emitF64Load(0));
    b.push(0xa1);
    pushBytes(b, emitF64Store(0));
    pushBytes(b, emitGet(7));
    pushBytes(b, emitI32Const(8));
    b.push(0x6a);
    pushBytes(b, emitSet(7));
    b.push(0x0c, 0x00, 0x0b, 0x0b);

    return { locals: locals, body: b };
  }

  // Fused multi-cube Falcon build kernel for fLen = 0..6 (f64x2 SIMD + groupCount 1..5!)
  function buildFalconCubeKernel(fLen, useSimd) {
    var pairCount = (fLen + 1) >>> 1;
    var simdPairs = useSimd && pairCount > 0;

    // params (7 i32s):
    //   0=groupCount, 1=kpiCubePtr, 2=strideBytes, 3=cOffBytes, 4=rowBinsPtr, 5=rowIdxPtr (0=seq), 6=baseCount
    // i32 locals (34, indices 7..40):
    //   7..11  : d0..d4 (cube ptrs)
    //   12..16 : s0..s4 (slot arr ptrs)
    //   17..21 : pl0..pl4 (plane byte strides = slotCount * strideBytes)
    //   22..27 : col0..col5
    //   28..33 : off0..off5
    //   34     : j, 35: row, 36: row4, 37: row8, 38: ptr, 39: bin1, 40: hasC
    // f64 locals (fLen, starting at 41): V0=41
    // v128 locals (if simdPairs: 1 + pairCount, starting at 41+fLen): VONE_L, VP0
    var D0 = 7, S0 = 12, PL0 = 17, COL0 = 22, OFF0 = 28;
    var J_L = 34, ROW_L = 35, ROW4_L = 36, ROW8_L = 37, PTR_L = 38, BIN1_L = 39, HASC_L = 40;
    var V0 = 41, VONE_L = 41 + fLen, VP0 = VONE_L + 1;
    var b = [];
    var locals = [[34, I32]];
    if (fLen > 0) locals.push([fLen, F64]);
    if (simdPairs) locals.push([1 + pairCount, V128]);
    var g, f;

    for (g = 0; g < 5; ++g) {
      pushBytes(b, emitI32Const(CTRL_D_PTR_BASE + g * 4));
      pushBytes(b, emitI32Load(0));
      pushBytes(b, emitSet(D0 + g));
      pushBytes(b, emitI32Const(CTRL_S_PTR_BASE + g * 4));
      pushBytes(b, emitI32Load(0));
      pushBytes(b, emitSet(S0 + g));
      pushBytes(b, emitI32Const(CTRL_PLANE_BASE + g * 4));
      pushBytes(b, emitI32Load(0));
      pushBytes(b, emitSet(PL0 + g));
    }
    for (f = 0; f < fLen; ++f) {
      pushBytes(b, emitI32Const(CTRL_COL_PTR_BASE + f * 4));
      pushBytes(b, emitI32Load(0));
      pushBytes(b, emitSet(COL0 + f));
    }

    function emitCubeSlotUpdate(gIdx, isContig) {
      // ptr = d_g + bin1 * pl_g + s_g[row] * strideBytes
      pushBytes(b, emitGet(D0 + gIdx));
      pushBytes(b, emitGet(BIN1_L));
      pushBytes(b, emitGet(PL0 + gIdx));
      b.push(0x6c, 0x6a);
      pushBytes(b, emitGet(S0 + gIdx));
      pushBytes(b, emitGet(ROW4_L));
      b.push(0x6a);
      pushBytes(b, emitI32Load(0));
      pushBytes(b, emitGet(2));
      b.push(0x6c, 0x6a);
      pushBytes(b, emitSet(PTR_L));

      if (isContig) {
        emitApplyContigPairs(b, PTR_L, fLen, V0, VP0, false, simdPairs);
      } else {
        pushBytes(b, emitGet(HASC_L));
        b.push(0x04, VOID);
        pushBytes(b, emitGet(PTR_L));
        pushBytes(b, emitGet(3));
        b.push(0x6a);
        pushBytes(b, emitGet(PTR_L));
        pushBytes(b, emitGet(3));
        b.push(0x6a);
        pushBytes(b, emitF64Load(0));
        pushBytes(b, emitF64Const(1.0));
        b.push(0xa0);
        pushBytes(b, emitF64Store(0));
        b.push(0x0b);
        for (var fi = 0; fi < fLen; ++fi) {
          pushBytes(b, emitGet(PTR_L));
          pushBytes(b, emitGet(OFF0 + fi));
          b.push(0x6a);
          pushBytes(b, emitGet(PTR_L));
          pushBytes(b, emitGet(OFF0 + fi));
          b.push(0x6a);
          pushBytes(b, emitF64Load(0));
          pushBytes(b, emitGet(V0 + fi));
          b.push(0xa0);
          pushBytes(b, emitF64Store(0));
        }
      }
    }

    function emitKpiUpdate(isContig) {
      pushBytes(b, emitGet(1));
      b.push(0x04, VOID);
      pushBytes(b, emitGet(1));
      pushBytes(b, emitGet(BIN1_L));
      pushBytes(b, emitGet(2));
      b.push(0x6c, 0x6a);
      pushBytes(b, emitSet(PTR_L));
      if (isContig) {
        emitApplyContigPairs(b, PTR_L, fLen, V0, VP0, false, simdPairs);
      } else {
        pushBytes(b, emitGet(HASC_L));
        b.push(0x04, VOID);
        pushBytes(b, emitGet(PTR_L));
        pushBytes(b, emitGet(3));
        b.push(0x6a);
        pushBytes(b, emitGet(PTR_L));
        pushBytes(b, emitGet(3));
        b.push(0x6a);
        pushBytes(b, emitF64Load(0));
        pushBytes(b, emitF64Const(1.0));
        b.push(0xa0);
        pushBytes(b, emitF64Store(0));
        b.push(0x0b);
        for (var fi = 0; fi < fLen; ++fi) {
          pushBytes(b, emitGet(PTR_L));
          pushBytes(b, emitGet(OFF0 + fi));
          b.push(0x6a);
          pushBytes(b, emitGet(PTR_L));
          pushBytes(b, emitGet(OFF0 + fi));
          b.push(0x6a);
          pushBytes(b, emitF64Load(0));
          pushBytes(b, emitGet(V0 + fi));
          b.push(0xa0);
          pushBytes(b, emitF64Store(0));
        }
      }
      b.push(0x0b);
    }

    function emitFalconLoop(fixedCount, isSeq, isContig) {
      pushBytes(b, emitI32Const(0));
      pushBytes(b, emitSet(J_L));
      if (isSeq) {
        pushBytes(b, emitI32Const(0));
        pushBytes(b, emitSet(ROW4_L));
        if (fLen > 0) {
          pushBytes(b, emitI32Const(0));
          pushBytes(b, emitSet(ROW8_L));
        }
      }

      b.push(0x02, VOID, 0x03, VOID);
      pushBytes(b, emitGet(J_L));
      pushBytes(b, emitGet(6));
      b.push(0x4f, 0x0d, 0x01);

      if (!isSeq) {
        pushBytes(b, emitGet(5));
        pushBytes(b, emitGet(J_L));
        pushBytes(b, emitI32Const(2));
        b.push(0x74, 0x6a);
        pushBytes(b, emitI32Load(0));
        pushBytes(b, emitTee(ROW_L));
        pushBytes(b, emitI32Const(2));
        b.push(0x74);
        pushBytes(b, emitSet(ROW4_L));
        if (fLen > 0) {
          pushBytes(b, emitGet(ROW_L));
          pushBytes(b, emitI32Const(3));
          b.push(0x74);
          pushBytes(b, emitSet(ROW8_L));
        }
      }

      // bin1 = rowBins[j] + 1
      pushBytes(b, emitGet(4));
      pushBytes(b, emitGet(J_L));
      pushBytes(b, emitI32Const(1));
      b.push(0x74, 0x6a);
      pushBytes(b, emitI32Load16U(0));
      pushBytes(b, emitI32Const(1));
      b.push(0x6a);
      pushBytes(b, emitSet(BIN1_L));

      for (var fi = 0; fi < fLen; ++fi) {
        pushBytes(b, emitGet(COL0 + fi));
        pushBytes(b, emitGet(ROW8_L));
        b.push(0x6a);
        pushBytes(b, emitF64Load(0));
        pushBytes(b, emitSet(V0 + fi));
      }
      if (isContig && simdPairs) {
        emitPackContigPairs(b, fLen, VONE_L, V0, VP0);
      }

      emitKpiUpdate(isContig);
      if (fixedCount > 0) {
        for (var gi = 0; gi < fixedCount; ++gi) {
          emitCubeSlotUpdate(gi, isContig);
        }
      } else {
        for (var gj = 0; gj < 5; ++gj) {
          pushBytes(b, emitGet(0));
          pushBytes(b, emitI32Const(gj));
          b.push(0x4b, 0x04, VOID);
          emitCubeSlotUpdate(gj, isContig);
          b.push(0x0b);
        }
      }

      pushBytes(b, emitGet(J_L));
      pushBytes(b, emitI32Const(1));
      b.push(0x6a);
      pushBytes(b, emitSet(J_L));
      if (isSeq) {
        pushBytes(b, emitGet(ROW4_L));
        pushBytes(b, emitI32Const(4));
        b.push(0x6a);
        pushBytes(b, emitSet(ROW4_L));
        if (fLen > 0) {
          pushBytes(b, emitGet(ROW8_L));
          pushBytes(b, emitI32Const(8));
          b.push(0x6a);
          pushBytes(b, emitSet(ROW8_L));
        }
      }
      b.push(0x0c, 0x00, 0x0b, 0x0b);
    }

    function emitContigDispatch(isSeq) {
      pushBytes(b, emitGet(0));
      pushBytes(b, emitI32Const(5));
      b.push(0x46, 0x04, VOID);
      emitFalconLoop(5, isSeq, true);
      b.push(0x05);
      pushBytes(b, emitGet(0));
      pushBytes(b, emitI32Const(4));
      b.push(0x46, 0x04, VOID);
      emitFalconLoop(4, isSeq, true);
      b.push(0x05);
      pushBytes(b, emitGet(0));
      pushBytes(b, emitI32Const(3));
      b.push(0x46, 0x04, VOID);
      emitFalconLoop(3, isSeq, true);
      b.push(0x05);
      pushBytes(b, emitGet(0));
      pushBytes(b, emitI32Const(2));
      b.push(0x46, 0x04, VOID);
      emitFalconLoop(2, isSeq, true);
      b.push(0x05);
      pushBytes(b, emitGet(0));
      pushBytes(b, emitI32Const(1));
      b.push(0x46, 0x04, VOID);
      emitFalconLoop(1, isSeq, true);
      b.push(0x05);
      emitFalconLoop(0, isSeq, true);
      b.push(0x0b, 0x0b, 0x0b, 0x0b, 0x0b);
    }

    pushBytes(b, emitGet(3));
    pushBytes(b, emitI32Const(-2));
    b.push(0x46, 0x04, VOID);
    if (simdPairs) {
      pushBytes(b, emitF64Const(1.0));
      pushBytes(b, simdOp(0x14));
      pushBytes(b, emitSet(VONE_L));
    }
    pushBytes(b, emitGet(5));
    b.push(0x45, 0x04, VOID); // rowIdxPtr == 0 (sequential fast path)
    emitContigDispatch(true);
    b.push(0x05);
    emitFalconLoop(0, false, true);
    b.push(0x0b);
    b.push(0x05); // general dynamic offsets
    pushBytes(b, emitGet(3));
    pushBytes(b, emitI32Const(0));
    b.push(0x4e);
    pushBytes(b, emitSet(HASC_L));
    for (f = 0; f < fLen; ++f) {
      pushBytes(b, emitI32Const(CTRL_OFF_BASE + f * 4));
      pushBytes(b, emitI32Load(0));
      pushBytes(b, emitSet(OFF0 + f));
    }
    pushBytes(b, emitGet(5));
    b.push(0x45, 0x04, VOID);
    emitFalconLoop(0, true, false);
    b.push(0x05);
    emitFalconLoop(0, false, false);
    b.push(0x0b);
    b.push(0x0b);

    return { locals: locals, body: b };
  }

  // Dense split Falcon cube build kernel for fLen = 0..6 (f64x2 SIMD!)
  function buildFalconSdKernel(fLen, useSimd) {
    var pairCount = (fLen + 1) >>> 1;
    var simdPairs = useSimd && pairCount > 0;

    // params (10 i32s):
    //   0=cubePtr, 1=pSlotsPtr, 2=sCodesPtr, 3=sStride, 4=planeBytes, 5=strideBytes,
    //   6=cOffBytes, 7=rowBinsPtr, 8=rowIdxPtr (0=seq), 9=baseCount
    // i32 locals (19, 10..28):
    //   10..15 : col0..col5
    //   16..21 : off0..off5
    //   22: j, 23: row, 24: row4, 25: row8, 26: ptr, 27: bin1, 28: hasC
    // f64 locals (fLen, starting at 29): V0=29
    // v128 locals (if simdPairs: 1+pairCount, starting at 29+fLen): VONE_L, VP0
    var COL0 = 10, OFF0 = 16;
    var J_L = 22, ROW_L = 23, ROW4_L = 24, ROW8_L = 25, PTR_L = 26, BIN1_L = 27, HASC_L = 28;
    var V0 = 29, VONE_L = 29 + fLen, VP0 = VONE_L + 1;
    var b = [];
    var locals = [[19, I32]];
    if (fLen > 0) locals.push([fLen, F64]);
    if (simdPairs) locals.push([1 + pairCount, V128]);
    var f;

    for (f = 0; f < fLen; ++f) {
      pushBytes(b, emitI32Const(CTRL_COL_PTR_BASE + f * 4));
      pushBytes(b, emitI32Load(0));
      pushBytes(b, emitSet(COL0 + f));
    }

    function emitBody(isSeq, isContig) {
      pushBytes(b, emitI32Const(0));
      pushBytes(b, emitSet(J_L));
      if (isSeq) {
        pushBytes(b, emitI32Const(0));
        pushBytes(b, emitSet(ROW4_L));
        if (fLen > 0) {
          pushBytes(b, emitI32Const(0));
          pushBytes(b, emitSet(ROW8_L));
        }
      }

      b.push(0x02, VOID, 0x03, VOID);
      pushBytes(b, emitGet(J_L));
      pushBytes(b, emitGet(9));
      b.push(0x4f, 0x0d, 0x01);

      if (!isSeq) {
        pushBytes(b, emitGet(8));
        pushBytes(b, emitGet(J_L));
        pushBytes(b, emitI32Const(2));
        b.push(0x74, 0x6a);
        pushBytes(b, emitI32Load(0));
        pushBytes(b, emitTee(ROW_L));
        pushBytes(b, emitI32Const(2));
        b.push(0x74);
        pushBytes(b, emitSet(ROW4_L));
        if (fLen > 0) {
          pushBytes(b, emitGet(ROW_L));
          pushBytes(b, emitI32Const(3));
          b.push(0x74);
          pushBytes(b, emitSet(ROW8_L));
        }
      }

      pushBytes(b, emitGet(7));
      pushBytes(b, emitGet(J_L));
      pushBytes(b, emitI32Const(1));
      b.push(0x74, 0x6a);
      pushBytes(b, emitI32Load16U(0));
      pushBytes(b, emitI32Const(1));
      b.push(0x6a);
      pushBytes(b, emitSet(BIN1_L));

      // ptr = cubePtr + bin1 * planeBytes + (pSlots[row] * sStride + sCodes[row]) * strideBytes
      pushBytes(b, emitGet(0));
      pushBytes(b, emitGet(BIN1_L));
      pushBytes(b, emitGet(4));
      b.push(0x6c, 0x6a);
      pushBytes(b, emitGet(1));
      pushBytes(b, emitGet(ROW4_L));
      b.push(0x6a);
      pushBytes(b, emitI32Load(0));
      pushBytes(b, emitGet(3));
      b.push(0x6c);
      pushBytes(b, emitGet(2));
      pushBytes(b, emitGet(ROW4_L));
      b.push(0x6a);
      pushBytes(b, emitI32Load(0));
      b.push(0x6a);
      pushBytes(b, emitGet(5));
      b.push(0x6c, 0x6a);
      pushBytes(b, emitSet(PTR_L));

      if (isContig) {
        for (f = 0; f < fLen; ++f) {
          pushBytes(b, emitGet(COL0 + f));
          pushBytes(b, emitGet(ROW8_L));
          b.push(0x6a);
          pushBytes(b, emitF64Load(0));
          pushBytes(b, emitSet(V0 + f));
        }
        if (simdPairs) emitPackContigPairs(b, fLen, VONE_L, V0, VP0);
        emitApplyContigPairs(b, PTR_L, fLen, V0, VP0, false, simdPairs);
      } else {
        pushBytes(b, emitGet(HASC_L));
        b.push(0x04, VOID);
        pushBytes(b, emitGet(PTR_L));
        pushBytes(b, emitGet(6));
        b.push(0x6a);
        pushBytes(b, emitGet(PTR_L));
        pushBytes(b, emitGet(6));
        b.push(0x6a);
        pushBytes(b, emitF64Load(0));
        pushBytes(b, emitF64Const(1.0));
        b.push(0xa0);
        pushBytes(b, emitF64Store(0));
        b.push(0x0b);
        for (f = 0; f < fLen; ++f) {
          pushBytes(b, emitGet(PTR_L));
          pushBytes(b, emitGet(OFF0 + f));
          b.push(0x6a);
          pushBytes(b, emitGet(PTR_L));
          pushBytes(b, emitGet(OFF0 + f));
          b.push(0x6a);
          pushBytes(b, emitF64Load(0));
          pushBytes(b, emitGet(COL0 + f));
          pushBytes(b, emitGet(ROW8_L));
          b.push(0x6a);
          pushBytes(b, emitF64Load(0));
          b.push(0xa0);
          pushBytes(b, emitF64Store(0));
        }
      }

      pushBytes(b, emitGet(J_L));
      pushBytes(b, emitI32Const(1));
      b.push(0x6a);
      pushBytes(b, emitSet(J_L));
      if (isSeq) {
        pushBytes(b, emitGet(ROW4_L));
        pushBytes(b, emitI32Const(4));
        b.push(0x6a);
        pushBytes(b, emitSet(ROW4_L));
        if (fLen > 0) {
          pushBytes(b, emitGet(ROW8_L));
          pushBytes(b, emitI32Const(8));
          b.push(0x6a);
          pushBytes(b, emitSet(ROW8_L));
        }
      }
      b.push(0x0c, 0x00, 0x0b, 0x0b);
    }

    pushBytes(b, emitGet(6));
    pushBytes(b, emitI32Const(-2));
    b.push(0x46, 0x04, VOID);
    if (simdPairs) {
      pushBytes(b, emitF64Const(1.0));
      pushBytes(b, simdOp(0x14));
      pushBytes(b, emitSet(VONE_L));
    }
    pushBytes(b, emitGet(8));
    b.push(0x45, 0x04, VOID);
    emitBody(true, true);
    b.push(0x05);
    emitBody(false, true);
    b.push(0x0b);
    b.push(0x05);
    pushBytes(b, emitGet(6));
    pushBytes(b, emitI32Const(0));
    b.push(0x4e);
    pushBytes(b, emitSet(HASC_L));
    for (f = 0; f < fLen; ++f) {
      pushBytes(b, emitI32Const(CTRL_OFF_BASE + f * 4));
      pushBytes(b, emitI32Load(0));
      pushBytes(b, emitSet(OFF0 + f));
    }
    pushBytes(b, emitGet(8));
    b.push(0x45, 0x04, VOID);
    emitBody(true, false);
    b.push(0x05);
    emitBody(false, false);
    b.push(0x0b);
    b.push(0x0b);

    return { locals: locals, body: b };
  }

  function buildScalarSumF64(useSimd) {
    // params: 0=valsPtr, 1=startRow, 2=endRow -> f64 sum
    // locals: 3=i, 4=lim, 5=acc:f64, (SIMD: 6=v0:v128, 7=v1:v128)
    var b = [];
    var locals = useSimd ? [[2, I32], [1, F64], [2, V128]] : [[2, I32], [1, F64]];

    pushBytes(b, emitGet(1));
    pushBytes(b, emitSet(3));
    pushBytes(b, emitF64Const(0.0));
    pushBytes(b, emitSet(5));

    if (useSimd) {
      pushBytes(b, emitV128Zero());
      pushBytes(b, emitSet(6));
      pushBytes(b, emitV128Zero());
      pushBytes(b, emitSet(7));

      // lim = endRow >= 4 ? endRow - 3 : 0
      pushBytes(b, emitGet(2));
      pushBytes(b, emitI32Const(4));
      b.push(0x4f, 0x04, VOID);
      pushBytes(b, emitGet(2));
      pushBytes(b, emitI32Const(3));
      b.push(0x6b);
      pushBytes(b, emitSet(4));

      b.push(0x02, VOID, 0x03, VOID);
      pushBytes(b, emitGet(3));
      pushBytes(b, emitGet(4));
      b.push(0x4f, 0x0d, 0x01);

      pushBytes(b, emitGet(6));
      pushBytes(b, emitGet(0));
      pushBytes(b, emitGet(3));
      pushBytes(b, emitI32Const(3));
      b.push(0x74, 0x6a);
      pushBytes(b, emitV128Load(3, 0));
      pushBytes(b, simdOp(0xf0)); // f64x2.add
      pushBytes(b, emitSet(6));

      pushBytes(b, emitGet(7));
      pushBytes(b, emitGet(0));
      pushBytes(b, emitGet(3));
      pushBytes(b, emitI32Const(3));
      b.push(0x74, 0x6a);
      pushBytes(b, emitV128Load(3, 16));
      pushBytes(b, simdOp(0xf0));
      pushBytes(b, emitSet(7));

      pushBytes(b, emitGet(3));
      pushBytes(b, emitI32Const(4));
      b.push(0x6a);
      pushBytes(b, emitSet(3));
      b.push(0x0c, 0x00, 0x0b, 0x0b);

      // v0 = v0 + v1; acc = lane0 + lane1
      pushBytes(b, emitGet(6));
      pushBytes(b, emitGet(7));
      pushBytes(b, simdOp(0xf0));
      pushBytes(b, emitTee(6));
      pushBytes(b, simdOp(0x21));
      b.push(0);
      pushBytes(b, emitGet(6));
      pushBytes(b, simdOp(0x21));
      b.push(1);
      b.push(0xa0);
      pushBytes(b, emitSet(5));
      b.push(0x0b);
    }

    // Scalar tail
    b.push(0x02, VOID, 0x03, VOID);
    pushBytes(b, emitGet(3));
    pushBytes(b, emitGet(2));
    b.push(0x4f, 0x0d, 0x01);
    pushBytes(b, emitGet(5));
    pushBytes(b, emitGet(0));
    pushBytes(b, emitGet(3));
    pushBytes(b, emitI32Const(3));
    b.push(0x74, 0x6a);
    pushBytes(b, emitF64Load(0));
    b.push(0xa0);
    pushBytes(b, emitSet(5));
    pushBytes(b, emitGet(3));
    pushBytes(b, emitI32Const(1));
    b.push(0x6a);
    pushBytes(b, emitSet(3));
    b.push(0x0c, 0x00, 0x0b, 0x0b);

    pushBytes(b, emitGet(5));
    return { locals: locals, body: b };
  }

  function buildModuleBytes(useSimd) {
    var types = [];
    var typeMap = Object.create(null);
    var funcs = [];

    function internType(params, results) {
      var key = params.join(',') + '>' + results.join(',');
      if (typeMap[key] !== undefined) return typeMap[key];
      var idx = types.length;
      typeMap[key] = idx;
      types.push({ params: params, results: results });
      return idx;
    }

    function addFunc(name, params, results, built) {
      var typeIdx = internType(params, results);
      funcs.push({ name: name, typeIdx: typeIdx, locals: built.locals, body: built.body });
    }

    addFunc('packExactU32', [I32, I32, I32, I32], [], buildPackExactU32(useSimd));
    addFunc('packMarkedU32', [I32, I32, I32, I32, I32], [], buildPackMarkedU32());
    addFunc('packBitmask128U32', [I32, I32, I32], [], buildPackBitmask128U32(useSimd));
    addFunc('packExactF64', [I32, I32, I32, F64], [I32], buildPackExactF64(useSimd));
    addFunc('packRangeF64', [I32, I32, I32, F64, F64], [I32], buildPackRangeF64(useSimd));

    addFunc('countPop1', [I32, I32], [I32], buildCountPopFixed(1, useSimd));
    addFunc('countPop2', [I32, I32, I32], [I32], buildCountPopFixed(2, useSimd));
    addFunc('countPop3', [I32, I32, I32, I32], [I32], buildCountPopFixed(3, useSimd));
    addFunc('countPopN', [I32, I32], [I32], buildCountPopN(useSimd));

    addFunc('extractActive1', [I32, I32, I32], [I32], buildExtractFixed(1, false, useSimd));
    addFunc('extractActive2', [I32, I32, I32, I32], [I32], buildExtractFixed(2, false, useSimd));
    addFunc('extractActive3', [I32, I32, I32, I32, I32], [I32], buildExtractFixed(3, false, useSimd));
    addFunc('extractActiveN', [I32, I32, I32], [I32], buildExtractN(false, useSimd));

    addFunc('extractExcl1', [I32, I32, I32, I32], [I32], buildExtractFixed(1, true, useSimd));
    addFunc('extractExcl2', [I32, I32, I32, I32, I32], [I32], buildExtractFixed(2, true, useSimd));
    addFunc('extractExcl3', [I32, I32, I32, I32, I32, I32], [I32], buildExtractFixed(3, true, useSimd));
    addFunc('extractExclN', [I32, I32, I32, I32], [I32], buildExtractN(true, useSimd));

    for (var f = 0; f <= 6; ++f) {
      addFunc('coRange' + f, [I32, I32, I32, I32, I32, I32], [], buildCoScanKernel(f, 'range', useSimd));
      addFunc('coIdxAdd' + f, [I32, I32, I32, I32, I32, I32], [], buildCoScanKernel(f, 'idxAdd', useSimd));
      addFunc('coIdxSub' + f, [I32, I32, I32, I32, I32, I32], [], buildCoScanKernel(f, 'idxSub', useSimd));
      addFunc('sdRange' + f, [I32, I32, I32, I32, I32, I32, I32, I32], [], buildSdScanKernel(f, 'range', useSimd));
      addFunc('sdIdxAdd' + f, [I32, I32, I32, I32, I32, I32, I32, I32], [], buildSdScanKernel(f, 'idxAdd', useSimd));
      addFunc('sdIdxSub' + f, [I32, I32, I32, I32, I32, I32, I32, I32], [], buildSdScanKernel(f, 'idxSub', useSimd));
      addFunc('falconCube' + f, [I32, I32, I32, I32, I32, I32, I32], [], buildFalconCubeKernel(f, useSimd));
      addFunc('falconSd' + f, [I32, I32, I32, I32, I32, I32, I32, I32, I32, I32], [], buildFalconSdKernel(f, useSimd));
    }

    addFunc('scalarSumF64', [I32, I32, I32], [F64], buildScalarSumF64(useSimd));
    addFunc('falconBinDiscreteU32', [I32, I32, I32, I32, I32, I32], [], buildFalconBinDiscreteU32());
    addFunc('falconBinArithF64', [I32, I32, I32, F64, F64, F64, I32, I32, I32, I32, I32], [], buildFalconBinArithF64());
    addFunc('falconCsrScatter', [I32, I32, I32, I32, I32], [], buildFalconCsrScatter());
    addFunc('falconFilterBinF64', [I32, I32, I32, I32, F64, F64, I32], [I32], buildFalconFilterBinF64());
    addFunc('falconPrefixSumF64', [I32, I32, I32], [], buildFalconPrefixSumF64(useSimd));
    addFunc('falconSliceSubF64', [I32, I32, I32, I32, I32], [], buildFalconSliceSubF64(useSimd));

    // Type section (1)
    var typePayload = lebU(types.length);
    for (var ti = 0; ti < types.length; ++ti) {
      var t = types[ti];
      typePayload.push(0x60);
      pushBytes(typePayload, lebU(t.params.length));
      pushBytes(typePayload, t.params);
      pushBytes(typePayload, lebU(t.results.length));
      pushBytes(typePayload, t.results);
    }

    // Import section (2): env.memory (limits: min INITIAL_PAGES, max MAX_PAGES)
    var importPayload = lebU(1);
    pushBytes(importPayload, encodeStr('env'));
    pushBytes(importPayload, encodeStr('memory'));
    importPayload.push(0x02, 0x01); // memory import with max
    pushBytes(importPayload, lebU(INITIAL_PAGES));
    pushBytes(importPayload, lebU(MAX_PAGES));

    // Function section (3)
    var funcPayload = lebU(funcs.length);
    for (var fi = 0; fi < funcs.length; ++fi) {
      pushBytes(funcPayload, lebU(funcs[fi].typeIdx));
    }

    // Export section (7)
    var exportPayload = lebU(funcs.length);
    for (var ei = 0; ei < funcs.length; ++ei) {
      pushBytes(exportPayload, encodeStr(funcs[ei].name));
      exportPayload.push(0x00); // func
      pushBytes(exportPayload, lebU(ei));
    }

    // Code section (10)
    var codePayload = lebU(funcs.length);
    for (var ci = 0; ci < funcs.length; ++ci) {
      var fn = funcs[ci];
      var fBody = lebU(fn.locals.length);
      for (var li = 0; li < fn.locals.length; ++li) {
        pushBytes(fBody, lebU(fn.locals[li][0]));
        fBody.push(fn.locals[li][1]);
      }
      pushBytes(fBody, fn.body);
      fBody.push(0x0b); // end function
      pushBytes(codePayload, lebU(fBody.length));
      pushBytes(codePayload, fBody);
    }

    var bytes = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
    pushBytes(bytes, encodeSec(1, typePayload));
    pushBytes(bytes, encodeSec(2, importPayload));
    pushBytes(bytes, encodeSec(3, funcPayload));
    pushBytes(bytes, encodeSec(7, exportPayload));
    pushBytes(bytes, encodeSec(10, codePayload));
    return new Uint8Array(bytes);
  }

  // ============================================================================
  // Feature Detection & Global Singleton Module Compilation
  // ============================================================================

  var wasmCapable = typeof WebAssembly !== 'undefined'
    && typeof WebAssembly.Module === 'function'
    && typeof WebAssembly.Instance === 'function'
    && typeof WebAssembly.Memory === 'function';

  var simdChecked = false;
  var simdCapable = false;
  var cachedModule = null;
  var cachedModuleError = null;

  function isWasmSimdSupported() {
    if (!wasmCapable) return false;
    if (simdChecked) return simdCapable;
    simdChecked = true;
    try {
      // Minimal 1-instruction v128.const + drop probe (body: 1+18+1+1=21=0x15 bytes)
      var probe = new Uint8Array([
        0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
        0x01, 0x04, 0x01, 0x60, 0x00, 0x00,
        0x03, 0x02, 0x01, 0x00,
        0x0a, 0x17, 0x01, 0x15, 0x00,
        0xfd, 0x0c, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0x1a, 0x0b
      ]);
      simdCapable = typeof WebAssembly.validate === 'function'
        ? WebAssembly.validate(probe)
        : !!new WebAssembly.Module(probe);
    } catch (_) {
      simdCapable = false;
    }
    return simdCapable;
  }

  function getCompiledModule() {
    if (cachedModule) return cachedModule;
    if (cachedModuleError || !wasmCapable) return null;
    try {
      var useSimd = isWasmSimdSupported();
      cachedModule = new WebAssembly.Module(buildModuleBytes(useSimd));
      return cachedModule;
    } catch (err) {
      cachedModuleError = err && err.message ? err.message : String(err);
      return null;
    }
  }

  function getWasmSimdLastError() {
    return cachedModuleError;
  }

  // ============================================================================
  // Per-Instance Zero-Copy Linear Memory Arena + Kernel Dispatcher
  // ============================================================================

  function createWasmSimdEngine() {
    var mod = getCompiledModule();
    if (!mod) return null;

    var memory;
    var instance;
    try {
      memory = new WebAssembly.Memory({ initial: INITIAL_PAGES, maximum: MAX_PAGES });
      instance = new WebAssembly.Instance(mod, { env: { memory: memory } });
    } catch (err) {
      cachedModuleError = err && err.message ? err.message : String(err);
      return null;
    }

    var ex = instance.exports;
    var ctrlU32 = new Uint32Array(memory.buffer, 0, 256);
    var ctrlU8 = new Uint8Array(memory.buffer, 0, 1024);
    var heapTop = HEAP_BASE;
    var zeroedHighWater = HEAP_BASE;
    var freeBlocks = []; // [{ ptr, size }] sorted/coalesced on free
    var liveHandles = [];
    var coRangeFns = [ex.coRange0, ex.coRange1, ex.coRange2, ex.coRange3, ex.coRange4, ex.coRange5, ex.coRange6];
    var coIdxAddFns = [ex.coIdxAdd0, ex.coIdxAdd1, ex.coIdxAdd2, ex.coIdxAdd3, ex.coIdxAdd4, ex.coIdxAdd5, ex.coIdxAdd6];
    var coIdxSubFns = [ex.coIdxSub0, ex.coIdxSub1, ex.coIdxSub2, ex.coIdxSub3, ex.coIdxSub4, ex.coIdxSub5, ex.coIdxSub6];
    var sdRangeFns = [ex.sdRange0, ex.sdRange1, ex.sdRange2, ex.sdRange3, ex.sdRange4, ex.sdRange5, ex.sdRange6];
    var sdIdxAddFns = [ex.sdIdxAdd0, ex.sdIdxAdd1, ex.sdIdxAdd2, ex.sdIdxAdd3, ex.sdIdxAdd4, ex.sdIdxAdd5, ex.sdIdxAdd6];
    var sdIdxSubFns = [ex.sdIdxSub0, ex.sdIdxSub1, ex.sdIdxSub2, ex.sdIdxSub3, ex.sdIdxSub4, ex.sdIdxSub5, ex.sdIdxSub6];
    var falconCubeFns = [ex.falconCube0, ex.falconCube1, ex.falconCube2, ex.falconCube3, ex.falconCube4, ex.falconCube5, ex.falconCube6];
    var falconSdFns = [ex.falconSd0, ex.falconSd1, ex.falconSd2, ex.falconSd3, ex.falconSd4, ex.falconSd5, ex.falconSd6];

    function refreshAllViews() {
      var buf = memory.buffer;
      ctrlU32 = new Uint32Array(buf, 0, 256);
      ctrlU8 = new Uint8Array(buf, 0, 1024);
      for (var i = 0; i < liveHandles.length; ++i) {
        var h = liveHandles[i];
        if (!h.alive) continue;
        h.view = h.kind === 'f64'
          ? new Float64Array(buf, h.ptr, h.length)
          : (h.kind === 'u16'
            ? new Uint16Array(buf, h.ptr, h.length)
            : new Uint32Array(buf, h.ptr, h.length));
        if (h.onRefresh) h.onRefresh(h.view);
      }
    }

    function ensureBytes(minTotalBytes, exact) {
      var curBytes = memory.buffer.byteLength;
      if (minTotalBytes <= curBytes) return true;
      var targetBytes;
      if (exact) {
        targetBytes = minTotalBytes;
      } else {
        targetBytes = curBytes;
        while (targetBytes < minTotalBytes) {
          targetBytes = targetBytes < (64 * 1024 * 1024)
            ? targetBytes * 2
            : (targetBytes + (32 * 1024 * 1024));
        }
        if (targetBytes < minTotalBytes) targetBytes = minTotalBytes;
      }
      var neededPages = Math.ceil((targetBytes - curBytes) / PAGE_SIZE);
      var curPages = curBytes / PAGE_SIZE;
      if (curPages + neededPages > MAX_PAGES) {
        neededPages = Math.ceil((minTotalBytes - curBytes) / PAGE_SIZE);
        if (curPages + neededPages > MAX_PAGES) return false;
      }
      try {
        memory.grow(neededPages);
      } catch (_) {
        return false;
      }
      refreshAllViews();
      return true;
    }

    function allocRaw(byteLength) {
      var aligned = (byteLength + 15) & ~15;
      if (aligned < 16) aligned = 16;

      // Best-fit search in free list (typically tiny, < 32 blocks)
      var bestIdx = -1;
      var bestSize = 0x7fffffff;
      for (var i = 0; i < freeBlocks.length; ++i) {
        var fb = freeBlocks[i];
        if (fb.size >= aligned && fb.size < bestSize) {
          bestSize = fb.size;
          bestIdx = i;
          if (bestSize === aligned) break;
        }
      }
      if (bestIdx >= 0) {
        var chosen = freeBlocks[bestIdx];
        var ptr = chosen.ptr;
        if (chosen.size - aligned >= 64) {
          chosen.ptr += aligned;
          chosen.size -= aligned;
        } else {
          aligned = chosen.size;
          freeBlocks.splice(bestIdx, 1);
        }
        return { needsZero: true, ptr: ptr, size: aligned };
      }

      var bumpPtr = heapTop;
      if (!ensureBytes(bumpPtr + aligned)) {
        return null;
      }
      var needsZero = bumpPtr < zeroedHighWater;
      heapTop = bumpPtr + aligned;
      if (heapTop > zeroedHighWater) zeroedHighWater = heapTop;
      return { needsZero: needsZero, ptr: bumpPtr, size: aligned };
    }

    function freeRaw(ptr, size) {
      if (!ptr || size <= 0) return;
      // Insert sorted by ptr and coalesce neighbors
      var insertAt = freeBlocks.length;
      for (var i = 0; i < freeBlocks.length; ++i) {
        if (freeBlocks[i].ptr > ptr) {
          insertAt = i;
          break;
        }
      }
      freeBlocks.splice(insertAt, 0, { ptr: ptr, size: size });
      // Coalesce with next
      if (insertAt + 1 < freeBlocks.length) {
        var cur = freeBlocks[insertAt];
        var nxt = freeBlocks[insertAt + 1];
        if (cur.ptr + cur.size === nxt.ptr) {
          cur.size += nxt.size;
          freeBlocks.splice(insertAt + 1, 1);
        }
      }
      // Coalesce with prev
      if (insertAt > 0) {
        var prv = freeBlocks[insertAt - 1];
        var c2 = freeBlocks[insertAt];
        if (prv.ptr + prv.size === c2.ptr) {
          prv.size += c2.size;
          freeBlocks.splice(insertAt, 1);
        }
      }
      // Reclaim tail into heapTop if top block is free
      if (freeBlocks.length > 0) {
        var last = freeBlocks[freeBlocks.length - 1];
        if (last.ptr + last.size === heapTop) {
          heapTop = last.ptr;
          freeBlocks.pop();
        }
      }
    }

    function createHandle(kind, length, onRefresh) {
      var elemBytes = kind === 'f64' ? 8 : (kind === 'u16' ? 2 : 4);
      var allocLen = length > 0 ? length : 1;
      var blk = allocRaw(allocLen * elemBytes);
      if (!blk) return null;
      var view = kind === 'f64'
        ? new Float64Array(memory.buffer, blk.ptr, allocLen)
        : (kind === 'u16'
          ? new Uint16Array(memory.buffer, blk.ptr, allocLen)
          : new Uint32Array(memory.buffer, blk.ptr, allocLen));
      if (blk.needsZero) view.fill(0);
      var handle = {
        alive: true,
        blockSize: blk.size,
        idx: liveHandles.length,
        kind: kind,
        length: allocLen,
        onRefresh: onRefresh || null,
        ptr: blk.ptr,
        view: view
      };
      liveHandles.push(handle);
      return handle;
    }

    function freeHandle(handle) {
      if (!handle || !handle.alive) return;
      handle.alive = false;
      handle.onRefresh = null;
      var idx = handle.idx;
      var lastIdx = liveHandles.length - 1;
      if (idx >= 0 && idx <= lastIdx) {
        if (idx !== lastIdx) {
          var moved = liveHandles[lastIdx];
          liveHandles[idx] = moved;
          moved.idx = idx;
        }
        liveHandles.pop();
      }
      handle.idx = -1;
      freeRaw(handle.ptr, handle.blockSize);
    }

    function reallocHandle(oldHandle, kind, nextLen, copyLen, onRefresh) {
      var nextHandle = createHandle(kind, nextLen, onRefresh);
      if (!nextHandle) return null;
      if (oldHandle && oldHandle.alive && copyLen > 0) {
        // oldHandle.view was automatically refreshed if memory.grow() happened inside createHandle!
        var toCopy = copyLen < oldHandle.length ? copyLen : oldHandle.length;
        if (toCopy > nextLen) toCopy = nextLen;
        nextHandle.view.set(oldHandle.view.subarray(0, toCopy));
      }
      if (oldHandle) freeHandle(oldHandle);
      return nextHandle;
    }

    // Ensures a TypedArray (either already in WASM memory or external JS heap) has a WASM byte pointer.
    // For external arrays, mirrors once into cacheObj.wasmHandle and extends incrementally on append.
    function ensureU32Ptr(arr, len, cacheObj) {
      if (cacheObj && cacheObj._wasmHandle && cacheObj._wasmHandle.alive) {
        return cacheObj._wasmHandle.ptr;
      }
      if (arr && arr.buffer === memory.buffer && arr.BYTES_PER_ELEMENT === 4) {
        return arr.byteOffset;
      }
      if (!cacheObj) return -1;
      var h = cacheObj._wasmMirror;
      var need = len > 0 ? len : 1;
      if (!h || !h.alive || h.length < need || cacheObj._wasmMirrorSrc !== arr) {
        var cap = need < 64 ? 64 : need;
        if (h && h.alive) freeHandle(h);
        h = createHandle('u32', cap, null);
        if (!h) return -1;
        cacheObj._wasmMirror = h;
        cacheObj._wasmMirrorSrc = arr;
        cacheObj._wasmMirrorLen = 0;
      }
      var synced = cacheObj._wasmMirrorLen || 0;
      if (synced < len) {
        var dst = h.view;
        if (arr.BYTES_PER_ELEMENT === 4 && arr instanceof Uint32Array) {
          dst.set(arr.subarray(synced, len), synced);
        } else {
          for (var i = synced; i < len; ++i) dst[i] = arr[i];
        }
        cacheObj._wasmMirrorLen = len;
      }
      return h.ptr;
    }

    function ensureF64Ptr(colEntry, len) {
      if (colEntry && colEntry._wasmHandle && colEntry._wasmHandle.alive) {
        return colEntry._wasmHandle.ptr;
      }
      var vals = colEntry.values;
      if (vals && vals.buffer === memory.buffer) {
        return vals.byteOffset;
      }
      var h = colEntry._wasmMirror;
      var need = len > 0 ? len : 1;
      if (!h || !h.alive || h.length < need || colEntry._wasmMirrorSrc !== vals) {
        var cap = need < 64 ? 64 : need;
        if (h && h.alive) freeHandle(h);
        h = createHandle('f64', cap, null);
        if (!h) return -1;
        colEntry._wasmMirror = h;
        colEntry._wasmMirrorSrc = vals;
        colEntry._wasmMirrorLen = 0;
      }
      var synced = colEntry._wasmMirrorLen || 0;
      if (synced < len) {
        h.view.set(vals.subarray(synced, len), synced);
        colEntry._wasmMirrorLen = len;
      }
      return h.ptr;
    }

    // Reusable temporary mirror for standalone one-off calls (e.g. marks array)
    var scratchMarksHandle = null;
    function ensureMarksPtr(marks) {
      if (marks && marks.buffer === memory.buffer) return marks.byteOffset;
      var len = marks.length;
      if (!scratchMarksHandle || !scratchMarksHandle.alive || scratchMarksHandle.length < len) {
        var cap = len < 64 ? 64 : len;
        scratchMarksHandle = reallocHandle(scratchMarksHandle, 'u32', cap, 0, null);
        if (!scratchMarksHandle) return -1;
      }
      scratchMarksHandle.view.set(marks);
      return scratchMarksHandle.ptr;
    }

    function writeCtrlPtrs(ctrlOffsetU32, ptrs, count) {
      for (var i = 0; i < count; ++i) {
        ctrlU32[ctrlOffsetU32 + i] = ptrs[i];
      }
    }

    function resolveCOffArg(cOff, offs, fLen) {
      if (cOff === 0) {
        var contig = true;
        for (var k = 0; k < fLen; ++k) {
          if (offs[k] !== k + 1) {
            contig = false;
            break;
          }
        }
        if (contig) return -2;
      }
      return cOff >= 0 ? (cOff << 3) : -1;
    }

    return {
      allocF64: function(len, onRefresh) { return createHandle('f64', len, onRefresh); },
      allocU16: function(len, onRefresh) { return createHandle('u16', len, onRefresh); },
      allocU32: function(len, onRefresh) { return createHandle('u32', len, onRefresh); },
      coScanIdx: function(dPtrs, sPtrs, groupCount, kpiPtr, stride, cOff, offs, colPtrs, fLen, idxPtr, rowCount, add) {
        var i;
        for (i = 0; i < groupCount; ++i) {
          ctrlU32[i] = dPtrs[i];
          ctrlU32[5 + i] = sPtrs[i];
        }
        var cOffArg = resolveCOffArg(cOff, offs, fLen);
        for (i = 0; i < fLen; ++i) {
          ctrlU32[10 + i] = colPtrs[i];
          if (cOffArg !== -2) ctrlU32[16 + i] = offs[i] << 3;
        }
        var fn = add ? coIdxAddFns[fLen] : coIdxSubFns[fLen];
        fn(groupCount, kpiPtr, stride << 3, cOffArg, idxPtr, rowCount);
      },
      coScanRange: function(dPtrs, sPtrs, groupCount, kpiPtr, stride, cOff, offs, colPtrs, fLen, startRow, endRow) {
        var i;
        for (i = 0; i < groupCount; ++i) {
          ctrlU32[i] = dPtrs[i];
          ctrlU32[5 + i] = sPtrs[i];
        }
        var cOffArg = resolveCOffArg(cOff, offs, fLen);
        for (i = 0; i < fLen; ++i) {
          ctrlU32[10 + i] = colPtrs[i];
          if (cOffArg !== -2) ctrlU32[16 + i] = offs[i] << 3;
        }
        coRangeFns[fLen](groupCount, kpiPtr, stride << 3, cOffArg, startRow, endRow);
      },
      countPop1: ex.countPop1,
      countPop2: ex.countPop2,
      countPop3: ex.countPop3,
      countPopN: function(ptrs, count, wordCount) {
        if (count > MAX_CTRL_BITSETS) return -1;
        writeCtrlPtrs(32, ptrs, count);
        return ex.countPopN(count, wordCount);
      },
      ensureF64Ptr: ensureF64Ptr,
      ensureMarksPtr: ensureMarksPtr,
      ensureU32Ptr: ensureU32Ptr,
      extractActive1: ex.extractActive1,
      extractActive2: ex.extractActive2,
      extractActive3: ex.extractActive3,
      extractActiveN: function(ptrs, count, wordCount, outPtr) {
        if (count > MAX_CTRL_BITSETS) return -1;
        writeCtrlPtrs(32, ptrs, count);
        return ex.extractActiveN(count, wordCount, outPtr);
      },
      extractExcl1: ex.extractExcl1,
      extractExcl2: ex.extractExcl2,
      extractExcl3: ex.extractExcl3,
      extractExclN: function(ptrs, count, wordCount, tailMask, outPtr) {
        if (count > MAX_CTRL_BITSETS) return -1;
        writeCtrlPtrs(32, ptrs, count);
        return ex.extractExclN(count, wordCount, tailMask, outPtr);
      },
      falconBinArithF64: ex.falconBinArithF64,
      falconBinDiscreteU32: ex.falconBinDiscreteU32,
      falconBuildCubes: function(cubePtrs, sPtrs, planeBytes, groupCount, kpiCubePtr, stride, cOff, offs, colPtrs, fLen, rowBinsPtr, rowIdxPtr, baseCount) {
        var i;
        for (i = 0; i < groupCount; ++i) {
          ctrlU32[i] = cubePtrs[i];
          ctrlU32[5 + i] = sPtrs[i];
          ctrlU32[22 + i] = planeBytes[i];
        }
        var cOffArg = resolveCOffArg(cOff, offs, fLen);
        for (i = 0; i < fLen; ++i) {
          ctrlU32[10 + i] = colPtrs[i];
          if (cOffArg !== -2) ctrlU32[16 + i] = offs[i] << 3;
        }
        falconCubeFns[fLen](groupCount, kpiCubePtr, stride << 3, cOffArg, rowBinsPtr, rowIdxPtr, baseCount);
      },
      falconBuildSplitCube: function(cubePtr, pSlotsPtr, sCodesPtr, sStride, planeBytes, stride, cOff, offs, colPtrs, fLen, rowBinsPtr, rowIdxPtr, baseCount) {
        var cOffArg = resolveCOffArg(cOff, offs, fLen);
        for (var i = 0; i < fLen; ++i) {
          ctrlU32[10 + i] = colPtrs[i];
          if (cOffArg !== -2) ctrlU32[16 + i] = offs[i] << 3;
        }
        falconSdFns[fLen](cubePtr, pSlotsPtr, sCodesPtr, sStride, planeBytes, stride << 3, cOffArg, rowBinsPtr, rowIdxPtr, baseCount);
      },
      falconCsrScatter: ex.falconCsrScatter,
      falconFilterBinF64: ex.falconFilterBinF64,
      falconPrefixSumF64: ex.falconPrefixSumF64,
      falconSliceSubF64: ex.falconSliceSubF64,
      freeHandle: freeHandle,
      isInArena: function(arr) { return !!(arr && arr.buffer === memory.buffer); },
      memory: memory,
      packBitmask128U32: function(codesPtr, marks, markVersion, bitsPtr, n) {
        ctrlU32[96] = 0;
        ctrlU32[97] = 0;
        ctrlU32[98] = 0;
        ctrlU32[99] = 0;
        var mLen = marks.length < 128 ? marks.length : 128;
        for (var c = 0; c < mLen; ++c) {
          if (marks[c] === markVersion) {
            ctrlU8[CTRL_BITMASK_BASE + (c >>> 3)] |= (1 << (c & 7));
          }
        }
        ex.packBitmask128U32(codesPtr, bitsPtr, n);
      },
      packExactF64: ex.packExactF64,
      packExactU32: ex.packExactU32,
      packMarkedU32: ex.packMarkedU32,
      packRangeF64: ex.packRangeF64,
      reallocF64: function(oldH, nextLen, copyLen, onRefresh) { return reallocHandle(oldH, 'f64', nextLen, copyLen, onRefresh); },
      reallocU32: function(oldH, nextLen, copyLen, onRefresh) { return reallocHandle(oldH, 'u32', nextLen, copyLen, onRefresh); },
      reserve: function(minTotalBytes) { return ensureBytes(minTotalBytes, true); },
      scalarSumF64: ex.scalarSumF64,
      sdScanIdx: function(dataPtr, pSlotsPtr, sCodesPtr, sStride, stride, cOff, offs, colPtrs, fLen, idxPtr, rowCount, add) {
        var cOffArg = resolveCOffArg(cOff, offs, fLen);
        for (var i = 0; i < fLen; ++i) {
          ctrlU32[10 + i] = colPtrs[i];
          if (cOffArg !== -2) ctrlU32[16 + i] = offs[i] << 3;
        }
        var fn = add ? sdIdxAddFns[fLen] : sdIdxSubFns[fLen];
        fn(dataPtr, pSlotsPtr, sCodesPtr, sStride, stride << 3, cOffArg, idxPtr, rowCount);
      },
      sdScanRange: function(dataPtr, pSlotsPtr, sCodesPtr, sStride, stride, cOff, offs, colPtrs, fLen, startRow, endRow) {
        var cOffArg = resolveCOffArg(cOff, offs, fLen);
        for (var i = 0; i < fLen; ++i) {
          ctrlU32[10 + i] = colPtrs[i];
          if (cOffArg !== -2) ctrlU32[16 + i] = offs[i] << 3;
        }
        sdRangeFns[fLen](dataPtr, pSlotsPtr, sCodesPtr, sStride, stride << 3, cOffArg, startRow, endRow);
      },
      simdEnabled: isWasmSimdSupported()
    };
  }

  var DEFAULT_WASM_THRESHOLD = 16384;

  var defaultRuntimeOptions = {
    wasm: 'auto',
    wasmThreshold: DEFAULT_WASM_THRESHOLD
  };

  function normalizeWasmMode(value, fallback) {
    if (value === 'auto') return 'auto';
    if (value === true || value === 'on') return 'on';
    if (value === false || value === 'off') return 'off';
    return fallback;
  }

  function normalizeWasmThreshold(value, fallback) {
    if (typeof value === 'number' && isFinite(value) && value >= 0) {
      return Math.floor(value);
    }
    return fallback;
  }

  var sharedRuntimeState = {
    error: null,
    runtime: null,
    supported: typeof WebAssembly !== 'undefined'
      && typeof WebAssembly.Module === 'function'
      && typeof WebAssembly.Instance === 'function'
  };

  var SMALL_TARGET_WASM_THRESHOLD = 4;
  var SMALL_DATA_WASM_THRESHOLD = 1000;
  var MAX_WASM_MARK_BYTES = 32 * 1024 * 1024;

  function arraysEqual(a, b) {
    if (a === b) return true;
    if (!a || !b || a.length !== b.length) return false;
    for (var i = 0; i < a.length; ++i) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  function encodeU32(value) {
    var bytes = [];
    do {
      var byte = value & 0x7f;
      value >>>= 7;
      if (value) {
        byte |= 0x80;
      }
      bytes.push(byte);
    } while (value);
    return bytes;
  }

  function encodeString(value) {
    var bytes = [];
    for (var i = 0; i < value.length; ++i) {
      bytes.push(value.charCodeAt(i));
    }
    return encodeU32(bytes.length).concat(bytes);
  }

  function encodeSection(id, payload) {
    return [id].concat(encodeU32(payload.length), payload);
  }

  function createFilterModuleBytes() {
    var typeSection = encodeSection(1, [].concat(
      encodeU32(2),
      [0x60],
      encodeU32(5),
      [0x7f, 0x7f, 0x7f, 0x7f, 0x7f],
      encodeU32(1),
      [0x7f],
      [0x60],
      encodeU32(6),
      [0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f],
      encodeU32(1),
      [0x7f]
    ));
    var functionSection = encodeSection(3, [].concat(encodeU32(2), encodeU32(0), encodeU32(1)));
    var memorySection = encodeSection(5, [].concat(encodeU32(1), [0x00], encodeU32(1)));
    var exportSection = encodeSection(7, [].concat(
      encodeU32(3),
      encodeString('memory'),
      [0x02],
      encodeU32(0),
      encodeString('filterInU32'),
      [0x00],
      encodeU32(0),
      encodeString('markFilterInU32'),
      [0x00],
      encodeU32(1)
    ));
    var filterSmallBody = [].concat(
      encodeU32(1),
      encodeU32(4),
      [0x7f],
      [0x41, 0x00, 0x21, 0x05],
      [0x41, 0x00, 0x21, 0x06],
      [0x02, 0x40],
      [0x03, 0x40],
      [0x20, 0x05, 0x20, 0x01, 0x49, 0x45, 0x0d, 0x01],
      [0x20, 0x00, 0x20, 0x05, 0x41, 0x04, 0x6c, 0x6a, 0x28, 0x02, 0x00, 0x21, 0x07],
      [0x41, 0x00, 0x21, 0x08],
      [0x02, 0x40],
      [0x03, 0x40],
      [0x20, 0x08, 0x20, 0x03, 0x49, 0x45, 0x0d, 0x01],
      [0x20, 0x07],
      [0x20, 0x02, 0x20, 0x08, 0x41, 0x04, 0x6c, 0x6a, 0x28, 0x02, 0x00],
      [0x46],
      [0x04, 0x40],
      [0x20, 0x04, 0x20, 0x06, 0x41, 0x04, 0x6c, 0x6a],
      [0x20, 0x05],
      [0x36, 0x02, 0x00],
      [0x20, 0x06, 0x41, 0x01, 0x6a, 0x21, 0x06],
      [0x0c, 0x02],
      [0x0b],
      [0x20, 0x08, 0x41, 0x01, 0x6a, 0x21, 0x08],
      [0x0c, 0x00],
      [0x0b],
      [0x0b],
      [0x20, 0x05, 0x41, 0x01, 0x6a, 0x21, 0x05],
      [0x0c, 0x00],
      [0x0b],
      [0x0b],
      [0x20, 0x06],
      [0x0b]
    );
    var filterMarkedBody = [].concat(
      encodeU32(1),
      encodeU32(3),
      [0x7f],
      [0x41, 0x00, 0x21, 0x06],
      [0x41, 0x00, 0x21, 0x07],
      [0x02, 0x40],
      [0x03, 0x40],
      [0x20, 0x07, 0x20, 0x03, 0x49, 0x45, 0x0d, 0x01],
      [0x20, 0x02, 0x20, 0x07, 0x41, 0x04, 0x6c, 0x6a, 0x28, 0x02, 0x00, 0x21, 0x08],
      [0x20, 0x04, 0x20, 0x08, 0x41, 0x04, 0x6c, 0x6a, 0x41, 0x01, 0x36, 0x02, 0x00],
      [0x20, 0x07, 0x41, 0x01, 0x6a, 0x21, 0x07],
      [0x0c, 0x00],
      [0x0b],
      [0x0b],
      [0x41, 0x00, 0x21, 0x07],
      [0x02, 0x40],
      [0x03, 0x40],
      [0x20, 0x07, 0x20, 0x01, 0x49, 0x45, 0x0d, 0x01],
      [0x20, 0x00, 0x20, 0x07, 0x41, 0x04, 0x6c, 0x6a, 0x28, 0x02, 0x00, 0x21, 0x08],
      [0x20, 0x04, 0x20, 0x08, 0x41, 0x04, 0x6c, 0x6a, 0x28, 0x02, 0x00, 0x41, 0x00, 0x47],
      [0x04, 0x40],
      [0x20, 0x05, 0x20, 0x06, 0x41, 0x04, 0x6c, 0x6a, 0x20, 0x07, 0x36, 0x02, 0x00],
      [0x20, 0x06, 0x41, 0x01, 0x6a, 0x21, 0x06],
      [0x0b],
      [0x20, 0x07, 0x41, 0x01, 0x6a, 0x21, 0x07],
      [0x0c, 0x00],
      [0x0b],
      [0x0b],
      [0x41, 0x00, 0x21, 0x07],
      [0x02, 0x40],
      [0x03, 0x40],
      [0x20, 0x07, 0x20, 0x03, 0x49, 0x45, 0x0d, 0x01],
      [0x20, 0x02, 0x20, 0x07, 0x41, 0x04, 0x6c, 0x6a, 0x28, 0x02, 0x00, 0x21, 0x08],
      [0x20, 0x04, 0x20, 0x08, 0x41, 0x04, 0x6c, 0x6a, 0x41, 0x00, 0x36, 0x02, 0x00],
      [0x20, 0x07, 0x41, 0x01, 0x6a, 0x21, 0x07],
      [0x0c, 0x00],
      [0x0b],
      [0x0b],
      [0x20, 0x06],
      [0x0b]
    );
    var codeSection = encodeSection(10, [].concat(
      encodeU32(2),
      encodeU32(filterSmallBody.length),
      filterSmallBody,
      encodeU32(filterMarkedBody.length),
      filterMarkedBody
    ));

    return new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00].concat(
      typeSection,
      functionSection,
      memorySection,
      exportSection,
      codeSection
    ));
  }

  function buildRuntime() {
    var module = new WebAssembly.Module(createFilterModuleBytes());
    var instance = new WebAssembly.Instance(module, {});

    return {
      cachedCodes: null,
      cachedCodesLength: 0,
      cachedTargets: null,
      cachedTargetsLength: 0,
      cachedTargetsOffset: 0,
      lastMarkPtr: -1,
      lastMarkMax: -1,
      marksDirty: false,
      filterInU32: instance.exports.filterInU32,
      markFilterInU32: instance.exports.markFilterInU32,
      memory: instance.exports.memory,
      ensureCapacity: function(totalBytes) {
        var currentBytes = this.memory.buffer.byteLength;

        if (totalBytes <= currentBytes) {
          return this.memory.buffer;
        }

        var targetBytes = currentBytes;
        while (targetBytes < totalBytes) {
          targetBytes = targetBytes ? targetBytes * 2 : 65536;
        }

        var pagesNeeded = Math.ceil(targetBytes / 65536);
        var currentPages = currentBytes / 65536;

        this.memory.grow(pagesNeeded - currentPages);
        this.cachedCodes = null;
        this.cachedCodesLength = 0;
        this.cachedTargets = null;
        this.cachedTargetsLength = 0;
        this.cachedTargetsOffset = 0;
        this.marksDirty = true;

        return this.memory.buffer;
      },
      syncCodes: function(buffer, codes) {
        if (this.cachedCodes === codes && this.cachedCodesLength === codes.length) {
          return;
        }
        new Uint32Array(buffer, 0, codes.length).set(codes);
        this.cachedCodes = codes;
        this.cachedCodesLength = codes.length;
      },
      syncTargets: function(buffer, targetCodes, offset) {
        if (arraysEqual(this.cachedTargets, targetCodes)
            && this.cachedTargetsOffset === offset) {
          return;
        }
        new Uint32Array(buffer, offset, targetCodes.length).set(targetCodes);
        this.cachedTargets = targetCodes.slice ? targetCodes.slice() : Array.prototype.slice.call(targetCodes);
        this.cachedTargetsLength = targetCodes.length;
        this.cachedTargetsOffset = offset;
      },
      matchSmall: function(codes, targetCodes) {
        var dataBytes = codes.length * 4;
        var targetBytes = targetCodes.length * 4;
        var outPtr = dataBytes + targetBytes;
        var totalBytes = outPtr + dataBytes;
        var buffer = this.ensureCapacity(totalBytes);

        this.syncCodes(buffer, codes);
        this.syncTargets(buffer, targetCodes, dataBytes);
        this.marksDirty = true;

        var count = this.filterInU32(0, codes.length, dataBytes, targetCodes.length, outPtr);
        // SAFETY: returned view is only valid until next matchSmall/matchMarked call
        return new Uint32Array(buffer, outPtr, count);
      },
      matchMarked: function(codes, targetCodes, maxTargetCode) {
        var dataBytes = codes.length * 4;
        var targetBytes = targetCodes.length * 4;
        var marksBytes = (maxTargetCode + 1) * 4;
        var markPtr = dataBytes + targetBytes;
        var outPtr = markPtr + marksBytes;
        var totalBytes = outPtr + dataBytes;
        var buffer = this.ensureCapacity(totalBytes);

        this.syncCodes(buffer, codes);
        this.syncTargets(buffer, targetCodes, dataBytes);

        if (this.marksDirty || this.lastMarkPtr !== markPtr || maxTargetCode > this.lastMarkMax) {
          new Uint32Array(buffer, markPtr, maxTargetCode + 1).fill(0);
          this.marksDirty = false;
          this.lastMarkPtr = markPtr;
        }
        // Always track the exact mark upper bound because outPtr starts immediately
        // after maxTargetCode and overwrites any previously-zeroed marks above it.
        this.lastMarkMax = maxTargetCode;

        var count = this.markFilterInU32(0, codes.length, dataBytes, targetCodes.length, markPtr, outPtr);
        // SAFETY: returned view is only valid until next matchSmall/matchMarked call
        return new Uint32Array(buffer, outPtr, count);
      }
    };
  }

  function getSharedRuntime(enabled) {
    if (!sharedRuntimeState.supported || !enabled) {
      return null;
    }

    if (!sharedRuntimeState.runtime) {
      try {
        sharedRuntimeState.runtime = buildRuntime();
        sharedRuntimeState.error = null;
      } catch (error) {
        sharedRuntimeState.error = error;
        sharedRuntimeState.runtime = null;
      }
    }

    return sharedRuntimeState.runtime;
  }

  function shouldUseSimdEngine(mode, threshold, rowCount, hasEngine) {
    if (mode === 'off') return false;
    if (!sharedRuntimeState.supported) return false;
    if (getWasmSimdLastError()) return false;
    if (mode === 'on') return true;
    return isWasmSimdSupported() && (hasEngine || (typeof rowCount === 'number' && rowCount >= threshold));
  }

  function currentRuntimeInfo(mode, threshold, rowCount, hasEngine) {
    var simdErr = getWasmSimdLastError();
    var errMsg = simdErr || (sharedRuntimeState.error ? String(sharedRuntimeState.error.message || sharedRuntimeState.error) : null);
    var activeWasm = !errMsg && shouldUseSimdEngine(mode, threshold, rowCount, hasEngine);
    return {
      active: activeWasm ? 'wasm' : 'js',
      lastError: errMsg,
      simdSupported: isWasmSimdSupported(),
      wasmEnabled: mode !== 'off',
      wasmMode: mode,
      wasmSupported: sharedRuntimeState.supported,
      wasmThreshold: threshold
    };
  }

  function ensureDenseLookupCapacity(state, size) {
    if (state.marks.length >= size) {
      return;
    }

    var nextSize = state.marks.length || 16;
    while (nextSize < size) {
      nextSize <<= 1;
    }

    var nextMarks = new Uint32Array(nextSize);
    nextMarks.set(state.marks);
    state.marks = nextMarks;
  }

  function ensureScratchCapacity(state, size) {
    if (state.scratch.length >= size) {
      return state.scratch;
    }

    var nextSize = state.scratch.length || 256;
    while (nextSize < size) {
      nextSize <<= 1;
    }

    state.scratch = new Uint32Array(nextSize);
    return state.scratch;
  }

  function denseLookupMatches(codes, targetCodes, state, maxCodeHint) {
    var matches = ensureScratchCapacity(state, codes.length);
    var count = 0;
    var i;

    if (targetCodes.length === 1) {
      var targetCode = targetCodes[0];
      for (i = 0; i < codes.length; ++i) {
        if (codes[i] === targetCode) {
          matches[count++] = i;
        }
      }
      return matches.slice(0, count);
    }

    var maxTargetCode = 0;
    for (i = 0; i < targetCodes.length; ++i) {
      if (targetCodes[i] > maxTargetCode) {
        maxTargetCode = targetCodes[i];
      }
    }

    var requiredMarks = maxTargetCode + 1;
    if (typeof maxCodeHint === 'number' && maxCodeHint + 1 > requiredMarks && (maxCodeHint + 1) * 4 <= MAX_WASM_MARK_BYTES) {
      requiredMarks = maxCodeHint + 1;
    }
    ensureDenseLookupCapacity(state, requiredMarks);
    if (state.version === 0xffffffff) {
      state.marks.fill(0);
      state.version = 1;
    }

    var version = state.version++;
    var marks = state.marks;
    var marksLen = marks.length;

    for (i = 0; i < targetCodes.length; ++i) {
      marks[targetCodes[i]] = version;
    }

    for (i = 0; i < codes.length; ++i) {
      var code = codes[i];
      if (code < marksLen && marks[code] === version) {
        matches[count++] = i;
      }
    }

    return matches.slice(0, count);
  }

  function maxCodeValue(values) {
    var maxValue = 0;
    for (var valueIndex = 0; valueIndex < values.length; ++valueIndex) {
      if (values[valueIndex] > maxValue) {
        maxValue = values[valueIndex];
      }
    }
    return maxValue;
  }

  function createWasmRuntimeController(options) {
    var mode = options && Object.prototype.hasOwnProperty.call(options, 'wasm')
      ? normalizeWasmMode(options.wasm, defaultRuntimeOptions.wasm)
      : defaultRuntimeOptions.wasm;
    var threshold = options && Object.prototype.hasOwnProperty.call(options, 'wasmThreshold')
      ? normalizeWasmThreshold(options.wasmThreshold, defaultRuntimeOptions.wasmThreshold)
      : defaultRuntimeOptions.wasmThreshold;
    var simdEngine = null;
    var simdInitTried = false;
    var arenaReserved = false;
    var denseLookupState = {
      marks: new Uint32Array(0),
      version: 1,
      scratch: new Uint32Array(0)
    };

    function configureRuntime(nextOptions, rowCount) {
      if (nextOptions) {
        if (Object.prototype.hasOwnProperty.call(nextOptions, 'wasm')) {
          mode = normalizeWasmMode(nextOptions.wasm, mode);
        }
        if (Object.prototype.hasOwnProperty.call(nextOptions, 'wasmThreshold')) {
          threshold = normalizeWasmThreshold(nextOptions.wasmThreshold, threshold);
        }
      }
      return currentRuntimeInfo(mode, threshold, rowCount || 0, simdEngine !== null);
    }

    function runtimeInfo(rowCount) {
      return currentRuntimeInfo(mode, threshold, rowCount || 0, simdEngine !== null);
    }

    function getSimdEngine(rowCount) {
      if (!shouldUseSimdEngine(mode, threshold, rowCount, simdEngine !== null)) {
        return null;
      }
      if (!simdEngine) {
        if (simdInitTried) return null;
        simdInitTried = true;
        simdEngine = createWasmSimdEngine();
      }
      if (simdEngine && !arenaReserved && typeof rowCount === 'number' && rowCount >= DEFAULT_WASM_THRESHOLD) {
        arenaReserved = true;
        var estBytes = rowCount * 64;
        if (estBytes > 128 * 1024 * 1024) estBytes = 128 * 1024 * 1024;
        simdEngine.reserve(estBytes);
      }
      return simdEngine;
    }

    function getExistingSimdEngine() {
      return simdEngine;
    }

    function isWasmEnabled() {
      return mode !== 'off';
    }

    function canUseWasmScan() {
      return mode !== 'off' && !!getSharedRuntime(true);
    }

    function findMatches(codes, targetCodes, maxCodeHint) {
      if (!targetCodes.length) {
        return new Uint32Array(0);
      }

      var allowLegacyWasm = mode === 'on' || (mode === 'auto' && codes.length >= threshold);
      var runtime = getSharedRuntime(allowLegacyWasm);
      var maxTargetCode;

      if (runtime) {
        var useSmall = targetCodes.length <= SMALL_TARGET_WASM_THRESHOLD
          && codes.length <= SMALL_DATA_WASM_THRESHOLD;

        if (useSmall) {
          try {
            return runtime.matchSmall(codes, targetCodes);
          } catch (error) {
            sharedRuntimeState.error = error;
            sharedRuntimeState.runtime = null;
          }
        }
      }

      if (runtime) {
        if (targetCodes.length === 1 && (runtime.cachedCodes !== codes || runtime.cachedCodesLength !== codes.length)) {
          return denseLookupMatches(codes, targetCodes, denseLookupState, maxCodeHint);
        }
        maxTargetCode = typeof maxCodeHint === 'number' && maxCodeHint >= 0
          ? Math.max(maxCodeValue(targetCodes), maxCodeHint)
          : Math.max(maxCodeValue(targetCodes), maxCodeValue(codes));
        if ((maxTargetCode + 1) * 4 <= MAX_WASM_MARK_BYTES) {
          try {
            return runtime.matchMarked(codes, targetCodes, maxTargetCode);
          } catch (error) {
            sharedRuntimeState.error = error;
            sharedRuntimeState.runtime = null;
          }
        }
      }

      return denseLookupMatches(codes, targetCodes, denseLookupState, maxCodeHint);
    }

    return {
      canUseWasmScan: canUseWasmScan,
      configureRuntime: configureRuntime,
      findEncodedMatches: findMatches,
      getExistingSimdEngine: getExistingSimdEngine,
      getSimdEngine: getSimdEngine,
      isWasmEnabled: isWasmEnabled,
      runtimeInfo: runtimeInfo
    };
  }

  var defaultRuntimeController = createWasmRuntimeController();

  function configureWasmRuntime(options) {
    if (options) {
      if (Object.prototype.hasOwnProperty.call(options, 'wasm')) {
        defaultRuntimeOptions.wasm = normalizeWasmMode(options.wasm, defaultRuntimeOptions.wasm);
      }
      if (Object.prototype.hasOwnProperty.call(options, 'wasmThreshold')) {
        defaultRuntimeOptions.wasmThreshold = normalizeWasmThreshold(options.wasmThreshold, defaultRuntimeOptions.wasmThreshold);
      }
    }
    return defaultRuntimeController.configureRuntime(options, 0);
  }

  function getWasmRuntimeInfo() {
    return defaultRuntimeController.runtimeInfo(0);
  }

  function isFiniteNumber(value) {
    return typeof value === "number" && Number.isFinite(value);
  }

  function uniqueFields(values) {
    var seen = new Set(),
        result = [];

    for (var i = 0; i < values.length; ++i) {
      if (!values[i] || seen.has(values[i])) {
        continue;
      }
      seen.add(values[i]);
      result.push(values[i]);
    }

    return result;
  }

  var TIME_BUCKET_MS = {
    minute: 60000,
    hour: 3600000,
    day: 86400000
  };

  function normalizeMetrics(metrics, prefix) {
    var normalized = (metrics && metrics.length ? metrics : [{ op: "count" }]).map(function(metric, metricIndex) {
      var id = metric.id || prefix + "_" + metricIndex;
      if (metric.op !== "count" && !metric.field) {
        throw new Error("Dashboard metric `" + id + "` requires a field.");
      }
      if (metric.op !== "count" && metric.op !== "sum" && metric.op !== "avg" && metric.op !== "avgNonZero" && metric.op !== "ratio") {
        throw new Error("Unsupported dashboard metric op: " + metric.op);
      }
      if (metric.op === "ratio" && !metric.denominator) {
        throw new Error("Dashboard metric `" + id + "` with op `ratio` requires a denominator.");
      }

      return {
        field: metric.field,
        id: id,
        op: metric.op || "count",
        denominator: metric.denominator || null
      };
    });

    return normalized;
  }

  var reusableMonthDate = new Date(0);

  function normalizeTimeBucketValue(value) {
    if (typeof value === "number") {
      return value === value && value !== Infinity && value !== -Infinity ? value : null;
    }

    if (value == null) {
      return null;
    }

    if (value instanceof Date) {
      var time = value.getTime();
      return time === time ? time : null;
    }

    var numeric = Number(value);
    if (Number.isFinite(numeric)) {
      return numeric;
    }

    var parsed = new Date(value).getTime();
    return Number.isFinite(parsed) ? parsed : null;
  }

  function bucketTimestampValue(value, granularity) {
    var numeric = normalizeTimeBucketValue(value);
    if (numeric == null) {
      return null;
    }

    if (granularity === "day") {
      return Math.floor(numeric / 86400000) * 86400000;
    }

    if (granularity === "hour") {
      return Math.floor(numeric / 3600000) * 3600000;
    }

    if (granularity === "minute") {
      return Math.floor(numeric / 60000) * 60000;
    }

    if (granularity === "week") {
      return Math.floor((numeric + 259200000) / 604800000) * 604800000 - 259200000;
    }

    if (granularity === "month") {
      reusableMonthDate.setTime(numeric);
      return Date.UTC(reusableMonthDate.getUTCFullYear(), reusableMonthDate.getUTCMonth(), 1);
    }

    var step = TIME_BUCKET_MS[granularity];
    if (!step) {
      throw new Error("Unsupported dashboard time bucket granularity: " + granularity);
    }

    return Math.floor(numeric / step) * step;
  }

  function resolveGroupAccessor(spec) {
    if (!spec || !spec.bucket) {
      return null;
    }

    if (spec.bucket.type !== "timeBucket") {
      throw new Error("Unsupported dashboard group bucket type: " + spec.bucket.type);
    }

    var granularity = spec.bucket.granularity || "day";
    var accessor = function(value) {
      return bucketTimestampValue(value, granularity);
    };
    accessor._xfilterPureMonotonic = true;
    if (granularity === "day") {
      accessor._xfilterTimeStep = 86400000;
      accessor._xfilterTimeOffset = 0;
    } else if (granularity === "hour") {
      accessor._xfilterTimeStep = 3600000;
      accessor._xfilterTimeOffset = 0;
    } else if (granularity === "minute") {
      accessor._xfilterTimeStep = 60000;
      accessor._xfilterTimeOffset = 0;
    } else if (granularity === "week") {
      accessor._xfilterTimeStep = 604800000;
      accessor._xfilterTimeOffset = 259200000;
    }
    return accessor;
  }

  function buildMetricReducer(metrics, splitField) {
    var metricSpec = metrics.map(function(metric) {
      return {
        field: metric.field || null,
        denominator: metric.denominator || null,
        hidden: !!metric.hidden,
        id: metric.id,
        op: metric.op
      };
    });

    function initBucket() {
      var bucket = {};
      for (var metricIndex = 0; metricIndex < metrics.length; ++metricIndex) {
        var metric = metrics[metricIndex];
        if (metric.op === "avg" || metric.op === "avgNonZero") {
          bucket[metric.id] = { count: 0, sum: 0 };
        } else if (metric.op === "ratio") {
          bucket[metric.id] = { num: 0, den: 0 };
        } else {
          bucket[metric.id] = 0;
        }
      }
      return bucket;
    }

    function isBucketEmpty(bucket) {
      for (var metricIndex = 0; metricIndex < metrics.length; ++metricIndex) {
        var metric = metrics[metricIndex];
        var value = bucket[metric.id];
        if (metric.op === "avg" || metric.op === "avgNonZero") {
          if (value && value.count > 0) return false;
        } else if (metric.op === "ratio") {
          if (value && (value.num !== 0 || value.den !== 0)) return false;
        } else if (metric.op === "count") {
          if (value > 0) return false;
        } else {
          if (value !== 0) return false;
        }
      }
      return true;
    }

    function addToBucket(bucket, row) {
      for (var metricIndex = 0; metricIndex < metrics.length; ++metricIndex) {
        var metric = metrics[metricIndex];
        var value;

        switch (metric.op) {
          case "count":
            bucket[metric.id] += 1;
            break;
          case "sum":
            value = row[metric.field];
            if (isFiniteNumber(value)) {
              bucket[metric.id] += value;
            }
            break;
          case "avg":
            value = row[metric.field];
            if (isFiniteNumber(value)) {
              bucket[metric.id].sum += value;
              bucket[metric.id].count += 1;
            }
            break;
          case "avgNonZero":
            value = row[metric.field];
            if (isFiniteNumber(value) && value !== 0) {
              bucket[metric.id].sum += value;
              bucket[metric.id].count += 1;
            }
            break;
          case "ratio":
            value = row[metric.field];
            if (isFiniteNumber(value)) {
              bucket[metric.id].num += value;
            }
            value = row[metric.denominator];
            if (isFiniteNumber(value)) {
              bucket[metric.id].den += value;
            }
            break;
        }
      }
    }

    function removeFromBucket(bucket, row) {
      for (var metricIndex = 0; metricIndex < metrics.length; ++metricIndex) {
        var metric = metrics[metricIndex];
        var value;

        switch (metric.op) {
          case "count":
            bucket[metric.id] -= 1;
            break;
          case "sum":
            value = row[metric.field];
            if (isFiniteNumber(value)) {
              bucket[metric.id] -= value;
            }
            break;
          case "avg":
            value = row[metric.field];
            if (isFiniteNumber(value)) {
              bucket[metric.id].sum -= value;
              bucket[metric.id].count -= 1;
            }
            break;
          case "avgNonZero":
            value = row[metric.field];
            if (isFiniteNumber(value) && value !== 0) {
              bucket[metric.id].sum -= value;
              bucket[metric.id].count -= 1;
            }
            break;
          case "ratio":
            value = row[metric.field];
            if (isFiniteNumber(value)) {
              bucket[metric.id].num -= value;
            }
            value = row[metric.denominator];
            if (isFiniteNumber(value)) {
              bucket[metric.id].den -= value;
            }
            break;
        }
      }
    }

    function finalizeBucket(bucket) {
      var result = {};
      for (var metricIndex = 0; metricIndex < metrics.length; ++metricIndex) {
        var metric = metrics[metricIndex];
        if (metric.hidden) continue;
        var value = bucket[metric.id];
        if (metric.op === "avg" || metric.op === "avgNonZero") {
          result[metric.id] = value.count ? value.sum / value.count : null;
        } else if (metric.op === "ratio") {
          result[metric.id] = value.den !== 0 ? value.num / value.den : null;
        } else {
          result[metric.id] = value;
        }
      }
      return result;
    }

    // ---- Split-field path: nested aggregates keyed by splitField value ----

    if (splitField) {
      var splitInitial = function() {
        var state = {};
        Object.defineProperties(state, {
          __cache: { configurable: true, enumerable: false, value: null, writable: true },
          __cacheVersion: { configurable: true, enumerable: false, value: -1, writable: true },
          __version: { configurable: true, enumerable: false, value: 0, writable: true }
        });
        return state;
      };

      var splitAdd = function(state, row) {
        var splitKey = row[splitField];
        if (splitKey == null || splitKey === "") splitKey = "__unknown__";
        if (!state[splitKey]) state[splitKey] = initBucket();
        addToBucket(state[splitKey], row);
        state.__version += 1;
        return state;
      };

      var splitRemove = function(state, row) {
        var splitKey = row[splitField];
        if (splitKey == null || splitKey === "") splitKey = "__unknown__";
        if (state[splitKey]) removeFromBucket(state[splitKey], row);
        state.__version += 1;
        return state;
      };

      var splitFinalize = function(state) {
        if (state.__cacheVersion === state.__version && state.__cache) {
          return state.__cache;
        }
        var result = {};
        for (var key in state) {
          var bucket = state[key];
          // Skip buckets reduced to zero (filtered-out stores)
          if (isBucketEmpty(bucket)) continue;
          result[key] = finalizeBucket(bucket);
        }
        state.__cache = result;
        state.__cacheVersion = state.__version;
        return result;
      };

      splitAdd._xfilterMetricSpec = metricSpec;
      splitRemove._xfilterMetricSpec = metricSpec;
      splitInitial._xfilterMetricSpec = metricSpec;
      splitAdd._xfilterSplitField = splitField;
      splitRemove._xfilterSplitField = splitField;
      splitInitial._xfilterSplitField = splitField;

      return { add: splitAdd, finalize: splitFinalize, initial: splitInitial, remove: splitRemove };
    }

    // ---- Standard path: flat metrics ----

    function initial() {
      var state = initBucket();

      Object.defineProperties(state, {
        __cache: {
          configurable: true,
          enumerable: false,
          value: null,
          writable: true
        },
        __cacheVersion: {
          configurable: true,
          enumerable: false,
          value: -1,
          writable: true
        },
        __version: {
          configurable: true,
          enumerable: false,
          value: 0,
          writable: true
        }
      });

      return state;
    }

    function add(state, row) {
      addToBucket(state, row);
      state.__version += 1;
      return state;
    }

    function remove(state, row) {
      removeFromBucket(state, row);
      state.__version += 1;
      return state;
    }

    function finalize(state) {
      if (state.__cacheVersion === state.__version && state.__cache) {
        return state.__cache;
      }

      var result = finalizeBucket(state);

      state.__cache = result;
      state.__cacheVersion = state.__version;
      return result;
    }

    add._xfilterMetricSpec = metricSpec;
    remove._xfilterMetricSpec = metricSpec;
    initial._xfilterMetricSpec = metricSpec;

    return {
      add: add,
      finalize: finalize,
      initial: initial,
      remove: remove
    };
  }

  function normalizeFilter(filter) {
    if (!filter || filter.type === "all") {
      return null;
    }

    if (filter.type === "exact") {
      return {
        type: "exact",
        value: filter.value
      };
    }

    if (filter.type === "in") {
      return {
        type: "in",
        values: Array.isArray(filter.values) ? filter.values.slice() : []
      };
    }

    if (filter.type === "range") {
      return {
        range: Array.isArray(filter.range) ? filter.range.slice() : [],
        type: "range"
      };
    }

    throw new Error("Unsupported dashboard filter type: " + filter.type);
  }

  function shallowCopy(obj) {
    var copy = {};
    for (var key in obj) {
      copy[key] = obj[key];
    }
    return copy;
  }

  function normalizeFilterState(filters) {
    var normalized = {};

    if (!filters) {
      return normalized;
    }

    for (var field in filters) {
      normalized[field] = normalizeFilter(filters[field]);
    }

    return normalized;
  }

  function sameFilter(left, right) {
    if (left === right) {
      return true;
    }
    if (!left || !right) {
      return !left && !right;
    }
    if (left.type !== right.type) {
      return false;
    }

    if (left.type === "exact") {
      return left.value === right.value;
    }

    var leftValues = left.type === "range" ? left.range : left.values;
    var rightValues = right.type === "range" ? right.range : right.values;

    if (!leftValues || !rightValues || leftValues.length !== rightValues.length) {
      return false;
    }

    for (var valueIndex = 0; valueIndex < leftValues.length; ++valueIndex) {
      if (leftValues[valueIndex] !== rightValues[valueIndex]) {
        return false;
      }
    }

    return true;
  }

  function sameFilterState(left, right) {
    var field;
    for (field in left) {
      if (!sameFilter(left[field], right[field])) {
        return false;
      }
    }
    for (field in right) {
      if (!(field in left) && right[field] != null) {
        return false;
      }
    }
    return true;
  }

  function applyFilter(dimension, filter) {
    if (!filter) {
      dimension.filterAll();
      return;
    }

    switch (filter.type) {
      case "exact":
        dimension.filterExact(filter.value);
        return;
      case "in":
        dimension.filterIn(filter.values);
        return;
      case "range":
        dimension.filterRange(filter.range);
        return;
    }
  }

  function normalizeGroupQuery(query) {
    if (query == null || query === true) {
      return null;
    }
    if (query === false) {
      return false;
    }

    return {
      includeKeys: Array.isArray(query.includeKeys) && query.includeKeys.length ? query.includeKeys.slice() : null,
      includeTotals: query.includeTotals !== false,
      keys: Array.isArray(query.keys) && query.keys.length ? query.keys.slice() : null,
      limit: typeof query.limit === "number" && query.limit >= 0 ? Math.floor(query.limit) : null,
      nonEmptyKeys: query.nonEmptyKeys === true,
      offset: typeof query.offset === "number" && query.offset >= 0 ? Math.floor(query.offset) : 0,
      search: typeof query.search === "string" && query.search ? query.search.toLowerCase() : null,
      sort: query.sort === "asc" || query.sort === "natural" ? query.sort : "desc",
      sortMetric: query.sortMetric || null,
      visibleOnly: query.visibleOnly !== false
    };
  }

  function metricComparableValue(metric, value) {
    if (!metric) {
      return 0;
    }

    if (metric.op === "avg" || metric.op === "avgNonZero") {
      return value && value.count ? value.sum / value.count : null;
    }

    if (metric.op === "ratio") {
      return value && value.den !== 0 ? value.num / value.den : null;
    }

    return typeof value === "number" ? value : 0;
  }

  function metricHasVisibleValue(metric, value) {
    var comparable = metricComparableValue(metric, value);
    return comparable != null && comparable > 0;
  }

  var groupKeyCollator = typeof Intl !== "undefined" && typeof Intl.Collator === "function"
    ? new Intl.Collator()
    : null;

  function compareGroupKeys(left, right) {
    if (left === right) {
      return 0;
    }
    var leftText = String(left);
    var rightText = String(right);
    return groupKeyCollator ? groupKeyCollator.compare(leftText, rightText) : leftText.localeCompare(rightText);
  }

  function insertSortedEntry(entries, entry, compare, maxSize) {
    var insertIndex = entries.length;

    if (maxSize != null && entries.length >= maxSize && compare(entry, entries[entries.length - 1]) >= 0) {
      return;
    }

    while (insertIndex > 0 && compare(entry, entries[insertIndex - 1]) < 0) {
      insertIndex -= 1;
    }

    entries.splice(insertIndex, 0, entry);
    if (maxSize != null && entries.length > maxSize) {
      entries.pop();
    }
  }

  function createKpiRuntime(cf, metrics) {
    var reducer = buildMetricReducer(metrics);
    var group = cf.groupAll().reduce(reducer.add, reducer.remove, reducer.initial);

    return {
      dispose: function() {
        group.dispose();
      },
      rawGroup: group,
      read: function() {
        if (typeof group._readScalar === "function") {
          var fast = group._readScalar();
          if (fast) {
            return fast;
          }
        }
        return reducer.finalize(group.value());
      }
    };
  }

  function finalizeColumnarSlot(view, slot) {
    if (view.mode === "flat") {
      return finalizeMetricSlot(view.plan, view.buffers, slot);
    }

    var result = {};
    var splitKeys = view.splitKeys;
    var plan = view.plan;
    var buffers = view.buffers;

    if (view.mode === "splitDense") {
      var stride = view.splitStride;
      var base = slot * stride;
      for (var sc = 0; sc < stride; ++sc) {
        var cell = base + sc;
        if (slotHasAnyActivity(plan, buffers, cell)) {
          result[splitKeys[sc]] = finalizeMetricSlot(plan, buffers, cell);
        }
      }
      return result;
    }

    var activePairs = [];
    for (var pid = view.headBySlot[slot]; pid !== -1; pid = view.nextPair[pid]) {
      if (slotHasAnyActivity(plan, buffers, pid)) {
        activePairs.push(pid);
      }
    }
    if (activePairs.length > 1) {
      var pairSplitCode = view.pairSplitCode;
      activePairs.sort(function(a, b) {
        return pairSplitCode[a] - pairSplitCode[b];
      });
    }
    for (var pi = 0; pi < activePairs.length; ++pi) {
      var pairId = activePairs[pi];
      result[splitKeys[view.pairSplitCode[pairId]]] = finalizeMetricSlot(plan, buffers, pairId);
    }
    return result;
  }

  function createGroupRuntime(dimension, spec, index) {
    var metrics = normalizeMetrics(spec.metrics, spec.id || "group_" + index);
    // A category shows while rows contribute to it, as Cube's GROUP BY returns it, whatever
    // its value: a hidden row count proves that when no metric counts rows.
    if (!metrics.some(function(metric) { return metric.op === "count"; })) {
      metrics = metrics.concat([{ field: undefined, id: "__rows", op: "count", denominator: null, hidden: true }]);
    }
    var metricsById = {};
    var metricIndexById = {};
    var metricIndex;
    var splitField = spec.splitField || null;
    var reducer = buildMetricReducer(metrics, splitField);
    var groupAccessor = resolveGroupAccessor(spec);
    var group = groupAccessor ? dimension.group(groupAccessor) : dimension.group();
    var visibleMetric = null;
    var visibleMetricIndex = 0;
    var defaultSortMetric = null;
    var orderedMetricId = null;
    var queryHeapVal = null;
    var queryHeapSlot = null;
    var queryHeapKey = null;

    group.reduce(reducer.add, reducer.remove, reducer.initial);

    for (metricIndex = 0; metricIndex < metrics.length; ++metricIndex) {
      metricsById[metrics[metricIndex].id] = metrics[metricIndex];
      metricIndexById[metrics[metricIndex].id] = metricIndex;
      if (!visibleMetric && metrics[metricIndex].op === "count") {
        visibleMetric = metrics[metricIndex];
        visibleMetricIndex = metricIndex;
      }
    }

    if (!visibleMetric) {
      visibleMetric = metrics[0] || null;
      visibleMetricIndex = 0;
    }
    defaultSortMetric = metricsById[spec.sortMetric] || metricsById.rows || metrics[0] || null;

    function metricStateValue(value, metric) {
      if (!metric) {
        return 0;
      }
      if (splitField) {
        // Sum the metric across all split buckets for comparability
        var total = 0;
        for (var splitKey in value) {
          var bucket = value[splitKey];
          if (bucket && bucket[metric.id] != null) {
            var bv = bucket[metric.id];
            if (typeof bv === "object" && bv.count != null) {
              total += bv.sum || 0;
            } else if (typeof bv === "object" && bv.den != null) {
              total += bv.num || 0;
            } else {
              total += bv;
            }
          }
        }
        return total;
      }
      return value ? value[metric.id] : 0;
    }

    function entryMetricValue(entry, metric) {
      return entry ? metricStateValue(entry.value, metric) : 0;
    }

    function finalizeEntry(entry) {
      return {
        key: entry.key,
        value: reducer.finalize(entry.value)
      };
    }

    function readAllColumnar(view) {
      var count = view.count;
      var out = new Array(count);
      var slotOf = view.slotOf;
      var codeToValue = view.codeToValue;
      var keys = view.keys;
      var groupsRef = view.groups;
      var i, slot, key;

      for (i = 0; i < count; ++i) {
        if (slotOf) {
          slot = slotOf[i];
          key = codeToValue[slot];
        } else if (keys) {
          slot = i;
          key = keys[i];
        } else {
          slot = i;
          key = groupsRef[i].key;
        }
        out[i] = {
          key: key,
          value: finalizeColumnarSlot(view, slot)
        };
      }

      return out;
    }

    function readAll() {
      if (typeof group._readColumnar === "function") {
        var view = group._readColumnar();
        if (view) {
          return readAllColumnar(view);
        }
      }
      return group.all().map(finalizeEntry);
    }

    function matchesGroupKey(key, query, keySet, forceInclude) {
      if (!forceInclude && query.nonEmptyKeys && (key == null || key === "")) {
        return false;
      }
      if (!forceInclude && keySet && !keySet.has(key)) {
        return false;
      }
      if (!forceInclude && query.search && String(key).toLowerCase().indexOf(query.search) < 0) {
        return false;
      }
      return true;
    }

    function compareEntries(query, sortMetric, left, right) {
      var diff = metricComparableValue(sortMetric, entryMetricValue(left, sortMetric)) - metricComparableValue(sortMetric, entryMetricValue(right, sortMetric));
      if (!Number.isFinite(diff) || diff === 0) {
        return compareGroupKeys(left.key, right.key);
      }
      return query.sort === "asc" ? diff : -diff;
    }

    function topComparableValue(sortMetric, entry) {
      var comparable = metricComparableValue(sortMetric, entryMetricValue(entry, sortMetric));
      return comparable == null ? Number.NEGATIVE_INFINITY : comparable;
    }

    function ensureTopOrder(sortMetric) {
      if (!sortMetric || typeof group.order !== "function" || typeof group.top !== "function") {
        return false;
      }
      if (orderedMetricId === sortMetric.id) {
        return true;
      }
      group.order(function(value) {
        var comparable = metricComparableValue(sortMetric, metricStateValue(value, sortMetric));
        return comparable == null ? Number.NEGATIVE_INFINITY : comparable;
      });
      orderedMetricId = sortMetric.id;
      return true;
    }

    function canUseTopQuery(normalized, sortMetric) {
      return !!(
        normalized
        && normalized.sort === "desc"
        && sortMetric
        && normalized.includeTotals === false
        && !normalized.includeKeys
        && !normalized.keys
        && !normalized.search
        && typeof group.size === "function"
        && ensureTopOrder(sortMetric)
      );
    }

    function readTopQuery(normalized, sortMetric) {
      var limitWindow = normalized.limit == null ? null : normalized.offset + normalized.limit;
      var groupSize = group.size();
      var requested = limitWindow == null
        ? groupSize
        : Math.min(groupSize, Math.max(limitWindow + 1, 32));
      var rawEntries;
      var filteredEntries;

      do {
        rawEntries = group.top(requested);
        filteredEntries = [];

        for (var rawIndex = 0; rawIndex < rawEntries.length; ++rawIndex) {
          var rawEntry = rawEntries[rawIndex];
          var visible = !normalized.visibleOnly || metricHasVisibleValue(visibleMetric, entryMetricValue(rawEntry, visibleMetric));
          if (visible && matchesGroupKey(rawEntry.key, normalized, null, false)) {
            filteredEntries.push(rawEntry);
          }
        }

        filteredEntries.sort(function(left, right) {
          return compareEntries(normalized, sortMetric, left, right);
        });

        if (limitWindow == null || requested >= groupSize) {
          break;
        }

        var shouldExpand = filteredEntries.length < limitWindow;
        if (!shouldExpand) {
          var boundaryEntry = filteredEntries[limitWindow - 1];
          shouldExpand = !!boundaryEntry
            && topComparableValue(sortMetric, rawEntries[rawEntries.length - 1]) >= topComparableValue(sortMetric, boundaryEntry);
        }

        if (shouldExpand) {
          requested = Math.min(groupSize, Math.max(requested + 32, requested * 2));
        }
      } while (shouldExpand);

      return {
        entries: (normalized.limit == null
          ? filteredEntries.slice(normalized.offset)
          : filteredEntries.slice(normalized.offset, normalized.offset + normalized.limit)).map(finalizeEntry),
        limit: normalized.limit,
        offset: normalized.offset,
        sort: normalized.sort,
        sortMetric: sortMetric ? sortMetric.id : null
      };
    }

    function readQueryColumnar(view, normalized, sortMetric) {
      var count = view.count;
      var mode = view.mode;
      var plan = view.plan;
      var buffers = view.buffers;
      var slotOf = view.slotOf;
      var codeToValue = view.codeToValue;
      var keys = view.keys;
      var groupsRef = view.groups;
      var stride = view.splitStride || 0;
      var headBySlot = view.headBySlot;
      var nextPair = view.nextPair;

      var includeKeySet = normalized.includeKeys ? new Set(normalized.includeKeys) : null;
      var keySet = normalized.keys ? new Set(normalized.keys) : null;
      var visibleOnly = normalized.visibleOnly;
      var nonEmptyKeys = normalized.nonEmptyKeys;
      var searchTerm = normalized.search;
      var sortDir = normalized.sort;
      var isAsc = sortDir === "asc";
      var isNatural = sortDir === "natural" || !sortMetric;
      var limitWindow = normalized.limit == null ? null : normalized.offset + normalized.limit;
      var useHeap = !isNatural && limitWindow != null && limitWindow > 0 && limitWindow < count;

      var bufData = buffers ? buffers.data : null;
      var bufStride = buffers ? buffers.stride : 0;
      var visPrimOff = plan.primOff[visibleMetricIndex];
      var visSecOff = plan.secOff[visibleMetricIndex];
      var visOp = plan.ops[visibleMetricIndex];

      var sortIdx = sortMetric ? metricIndexById[sortMetric.id] : -1;
      var sortPrimOff = sortIdx >= 0 ? plan.primOff[sortIdx] : -1;
      var sortSecOff = sortIdx >= 0 ? plan.secOff[sortIdx] : -1;
      var sortOp = sortIdx >= 0 ? plan.ops[sortIdx] : OP_COUNT;
      var modeCode = mode === "flat" ? 0 : (mode === "splitDense" ? 1 : 2);

      function isSlotVisible(slot) {
        if (!bufData) return false;
        var off;
        if (modeCode === 0) {
          off = slot * bufStride;
          if (visOp === OP_COUNT || visOp === OP_SUM) {
            return bufData[off + visPrimOff] > 0;
          }
          if (visOp === OP_AVG || visOp === OP_AVG_NON_ZERO) {
            var vc = bufData[off + visSecOff];
            return vc > 0 && (bufData[off + visPrimOff] / vc) > 0;
          }
          if (visOp === OP_RATIO) {
            var vd = bufData[off + visSecOff];
            return vd !== 0 && (bufData[off + visPrimOff] / vd) > 0;
          }
          return false;
        }
        var sum = 0;
        if (modeCode === 1) {
          var base = slot * stride * bufStride + visPrimOff;
          for (var sc = 0; sc < stride; ++sc, base += bufStride) {
            sum += bufData[base];
          }
          return sum > 0;
        }
        for (var pid = headBySlot[slot]; pid !== -1; pid = nextPair[pid]) {
          sum += bufData[pid * bufStride + visPrimOff];
        }
        return sum > 0;
      }

      function readSortComparable(slot) {
        if (!bufData || sortPrimOff < 0) return 0;
        var off;
        if (modeCode === 0) {
          off = slot * bufStride;
          if (sortOp === OP_COUNT || sortOp === OP_SUM) {
            return bufData[off + sortPrimOff];
          }
          if (sortOp === OP_AVG || sortOp === OP_AVG_NON_ZERO) {
            var c = bufData[off + sortSecOff];
            return c ? bufData[off + sortPrimOff] / c : 0;
          }
          if (sortOp === OP_RATIO) {
            var d = bufData[off + sortSecOff];
            return d !== 0 ? bufData[off + sortPrimOff] / d : 0;
          }
          return 0;
        }
        var sum = 0;
        if (modeCode === 1) {
          var base = slot * stride * bufStride + sortPrimOff;
          for (var sc = 0; sc < stride; ++sc, base += bufStride) {
            sum += bufData[base];
          }
          return sum;
        }
        for (var pid = headBySlot[slot]; pid !== -1; pid = nextPair[pid]) {
          sum += bufData[pid * bufStride + sortPrimOff];
        }
        return sum;
      }

      var total = 0;
      var forcedItems = includeKeySet ? [] : null;
      var matchedItems = useHeap ? null : [];
      if (useHeap && (!queryHeapVal || queryHeapVal.length < limitWindow)) {
        var nextHeapCap = queryHeapVal && queryHeapVal.length ? queryHeapVal.length : 32;
        while (nextHeapCap < limitWindow) nextHeapCap <<= 1;
        queryHeapVal = new Float64Array(nextHeapCap);
        queryHeapSlot = new Uint32Array(nextHeapCap);
        queryHeapKey = new Array(nextHeapCap);
      }
      var heapVal = useHeap ? queryHeapVal : null;
      var heapSlot = useHeap ? queryHeapSlot : null;
      var heapKey = useHeap ? queryHeapKey : null;
      var heapSize = 0;
      var canBreakNatural = isNatural && limitWindow != null && !normalized.includeTotals && !includeKeySet;

      function isHeapWorse(valA, keyA, valB, keyB) {
        var diff = valA - valB;
        if (!Number.isFinite(diff) || diff === 0) {
          return compareGroupKeys(keyA, keyB) > 0;
        }
        return isAsc ? diff > 0 : diff < 0;
      }

      var i, slot, key, visible, matchesKey, val, pos, parent, left, right, child;
      for (i = 0; i < count; ++i) {
        if (slotOf) {
          slot = slotOf[i];
          key = codeToValue[slot];
        } else if (keys) {
          slot = i;
          key = keys[i];
        } else {
          slot = i;
          key = groupsRef[i].key;
        }

        var forceInclude = includeKeySet !== null && includeKeySet.has(key);

        visible = !visibleOnly || isSlotVisible(slot);
        if (visible) {
          matchesKey = true;
          if (nonEmptyKeys && (key == null || key === "")) {
            matchesKey = false;
          } else if (keySet && !keySet.has(key)) {
            matchesKey = false;
          } else if (searchTerm && String(key).toLowerCase().indexOf(searchTerm) < 0) {
            matchesKey = false;
          }
        } else {
          matchesKey = false;
        }

        if (matchesKey) {
          total += 1;
          if (limitWindow === 0) ; else if (useHeap) {
            val = readSortComparable(slot);
            if (heapSize < limitWindow) {
              pos = heapSize++;
              while (pos > 0) {
                parent = (pos - 1) >>> 1;
                if (isHeapWorse(val, key, heapVal[parent], heapKey[parent])) {
                  heapVal[pos] = heapVal[parent];
                  heapSlot[pos] = heapSlot[parent];
                  heapKey[pos] = heapKey[parent];
                  pos = parent;
                } else {
                  break;
                }
              }
              heapVal[pos] = val;
              heapSlot[pos] = slot;
              heapKey[pos] = key;
            } else {
              var rootVal = heapVal[0];
              var better = isAsc
                ? (val < rootVal || (val === rootVal && compareGroupKeys(key, heapKey[0]) < 0))
                : (val > rootVal || (val === rootVal && compareGroupKeys(key, heapKey[0]) < 0));
              if (better) {
                pos = 0;
                while ((left = (pos << 1) + 1) < heapSize) {
                  child = left;
                  right = left + 1;
                  if (right < heapSize && isHeapWorse(heapVal[right], heapKey[right], heapVal[left], heapKey[left])) {
                    child = right;
                  }
                  if (isHeapWorse(heapVal[child], heapKey[child], val, key)) {
                    heapVal[pos] = heapVal[child];
                    heapSlot[pos] = heapSlot[child];
                    heapKey[pos] = heapKey[child];
                    pos = child;
                  } else {
                    break;
                  }
                }
                heapVal[pos] = val;
                heapSlot[pos] = slot;
                heapKey[pos] = key;
              }
            }
          } else if (isNatural) {
            if (limitWindow == null || (total > normalized.offset && matchedItems.length < normalized.limit)) {
              matchedItems.push({ key: key, slot: slot, val: 0 });
              if (canBreakNatural && matchedItems.length >= normalized.limit) {
                break;
              }
            }
          } else {
            matchedItems.push({ key: key, slot: slot, val: readSortComparable(slot) });
          }
        }

        if (forceInclude) {
          forcedItems.push({
            key: key,
            slot: slot,
            val: isNatural ? 0 : readSortComparable(slot)
          });
        }
      }

      var compareItems = function(leftItem, rightItem) {
        var diff = leftItem.val - rightItem.val;
        if (!Number.isFinite(diff) || diff === 0) {
          return compareGroupKeys(leftItem.key, rightItem.key);
        }
        return isAsc ? diff : -diff;
      };

      var pagedItems;
      if (useHeap) {
        var extracted = new Array(heapSize);
        for (i = 0; i < heapSize; ++i) {
          extracted[i] = { key: heapKey[i], slot: heapSlot[i], val: heapVal[i] };
        }
        extracted.sort(compareItems);
        pagedItems = normalized.offset > 0
          ? extracted.slice(normalized.offset, normalized.offset + normalized.limit)
          : (extracted.length > normalized.limit ? extracted.slice(0, normalized.limit) : extracted);
      } else if (isNatural) {
        pagedItems = limitWindow != null
          ? matchedItems
          : (normalized.offset > 0 ? matchedItems.slice(normalized.offset) : matchedItems);
      } else {
        matchedItems.sort(compareItems);
        pagedItems = normalized.limit == null
          ? matchedItems.slice(normalized.offset)
          : matchedItems.slice(normalized.offset, normalized.offset + normalized.limit);
      }

      var finalItems = pagedItems;
      if (forcedItems && forcedItems.length) {
        if (!isNatural) {
          forcedItems.sort(compareItems);
        }
        var seenKeys = new Set();
        var merged = [];
        for (i = 0; i < pagedItems.length; ++i) {
          merged.push(pagedItems[i]);
          seenKeys.add(pagedItems[i].key);
        }
        for (i = 0; i < forcedItems.length; ++i) {
          if (seenKeys.has(forcedItems[i].key)) continue;
          merged.push(forcedItems[i]);
          seenKeys.add(forcedItems[i].key);
        }
        if (!isNatural) {
          merged.sort(compareItems);
        }
        finalItems = merged;
      }

      var entries = new Array(finalItems.length);
      for (i = 0; i < finalItems.length; ++i) {
        entries[i] = {
          key: finalItems[i].key,
          value: finalizeColumnarSlot(view, finalItems[i].slot)
        };
      }

      var result = {
        entries: entries,
        limit: normalized.limit,
        offset: normalized.offset,
        sort: normalized.sort,
        sortMetric: sortMetric ? sortMetric.id : null
      };

      if (normalized.includeTotals) {
        result.total = total;
      }

      return result;
    }

    function readQuery(query) {
      var normalized = normalizeGroupQuery(query);
      var allEntries;
      var includeKeySet;
      var keySet;
      var matchedEntries = [];
      var forcedEntries = [];
      var sortMetric = metricsById[normalized && normalized.sortMetric] || defaultSortMetric;
      var limitWindow = null;
      var useBoundedSort = false;
      var compareMatchedEntries = null;
      var entryIndex;
      var total = 0;

      if (!normalized) {
        return readAll();
      }

      if (typeof group._readColumnar === "function") {
        var view = group._readColumnar();
        if (view) {
          return readQueryColumnar(view, normalized, sortMetric);
        }
      }

      if (canUseTopQuery(normalized, sortMetric)) {
        return readTopQuery(normalized, sortMetric);
      }

      allEntries = group.all();
      includeKeySet = normalized.includeKeys ? new Set(normalized.includeKeys) : null;
      keySet = normalized.keys ? new Set(normalized.keys) : null;
      limitWindow = normalized.limit == null ? null : normalized.offset + normalized.limit;
      useBoundedSort = limitWindow != null && normalized.sort !== "natural" && !!sortMetric;
      if (normalized.sort !== "natural" && sortMetric) {
        compareMatchedEntries = function(left, right) {
          return compareEntries(normalized, sortMetric, left, right);
        };
      }

      for (entryIndex = 0; entryIndex < allEntries.length; ++entryIndex) {
        var entry = allEntries[entryIndex];
        var forceInclude = includeKeySet && includeKeySet.has(entry.key);
        var visible = !normalized.visibleOnly || metricHasVisibleValue(visibleMetric, entryMetricValue(entry, visibleMetric));
        var matchesBaseQuery = visible && matchesGroupKey(entry.key, normalized, keySet, false);

        if (matchesBaseQuery) {
          total += 1;
          if (useBoundedSort) {
            insertSortedEntry(matchedEntries, entry, compareMatchedEntries, limitWindow);
          } else {
            matchedEntries.push(entry);
          }
        }

        if (forceInclude) {
          forcedEntries.push(entry);
        }
      }

      if (normalized.sort !== "natural" && sortMetric && !useBoundedSort) {
        matchedEntries.sort(function(left, right) {
          return compareEntries(normalized, sortMetric, left, right);
        });
      }

      if (normalized.sort !== "natural" && sortMetric) {
        forcedEntries.sort(function(left, right) {
          return compareEntries(normalized, sortMetric, left, right);
        });
      }

      var pagedEntries = normalized.limit == null
        ? matchedEntries.slice(normalized.offset)
        : matchedEntries.slice(normalized.offset, normalized.offset + normalized.limit);
      var seenKeys = new Set();
      var mergedEntries = [];

      for (entryIndex = 0; entryIndex < pagedEntries.length; ++entryIndex) {
        mergedEntries.push(pagedEntries[entryIndex]);
        seenKeys.add(pagedEntries[entryIndex].key);
      }

      for (entryIndex = 0; entryIndex < forcedEntries.length; ++entryIndex) {
        if (seenKeys.has(forcedEntries[entryIndex].key)) {
          continue;
        }
        mergedEntries.push(forcedEntries[entryIndex]);
        seenKeys.add(forcedEntries[entryIndex].key);
      }

      if (normalized.sort !== "natural" && sortMetric && forcedEntries.length) {
        mergedEntries.sort(function(left, right) {
          return compareEntries(normalized, sortMetric, left, right);
        });
      }

      var result = {
        entries: mergedEntries.map(finalizeEntry),
        limit: normalized.limit,
        offset: normalized.offset,
        sort: normalized.sort,
        sortMetric: sortMetric ? sortMetric.id : null
      };

      if (normalized.includeTotals) {
        result.total = total;
      }

      return result;
    }

    return {
      dispose: function() {
        queryHeapVal = null;
        queryHeapSlot = null;
        queryHeapKey = null;
        group.dispose();
      },
      id: spec.id || "group_" + index,
      rawGroup: group,
      read: function(query) {
        return readQuery(query);
      }
    };
  }

  function createCrossfilterInstance(crossfilter, options) {
    if (options.table) {
      return crossfilter.fromArrowTable(options.table, options.columnarOptions);
    }
    if (options.columns) {
      return crossfilter.fromColumns(options.columns, options.columnarOptions);
    }
    return crossfilter(options.records || []);
  }

  function appendColumns(crossfilter, cf, columns, options) {
    cf.add(crossfilter.rowsFromColumns(columns || {}, options || {}));
    return cf.size();
  }

  function appendArrowTable(crossfilter, cf, table, options) {
    cf.add(crossfilter.rowsFromArrowTable(table, options || {}));
    return cf.size();
  }

  function normalizeRowQuery(query) {
    query = query || {};

    return {
      columnar: query.columnar === true,
      direction: query.direction === "bottom" ? "bottom" : "top",
      fields: Array.isArray(query.fields) && query.fields.length ? query.fields.slice() : null,
      limit: typeof query.limit === "number" && query.limit >= 0 ? Math.floor(query.limit) : 50,
      offset: typeof query.offset === "number" && query.offset >= 0 ? Math.floor(query.offset) : 0,
      sortBy: query.sortBy || null
    };
  }

  function normalizeBoundsQuery(query) {
    query = query || {};

    return {
      fields: Array.isArray(query.fields) && query.fields.length ? uniqueFields(query.fields) : []
    };
  }

  function readColumnarFirstValue(result, field) {
    if (!result || !result.columns || !result.length) {
      return null;
    }

    var column = result.columns[field];
    if (!column || !column.length) {
      return null;
    }

    return column[0];
  }

  function projectRows(rows, fields) {
    if (!fields) {
      return rows.slice();
    }

    return rows.map(function(row) {
      var projected = {};
      for (var fieldIndex = 0; fieldIndex < fields.length; ++fieldIndex) {
        projected[fields[fieldIndex]] = row[fields[fieldIndex]];
      }
      return projected;
    });
  }

  function rowIndexesToColumns(cf, rowIndexes, fields) {
    if (typeof cf.takeColumns === "function") {
      return cf.takeColumns(rowIndexes, fields);
    }

    var allRows = cf.all();
    var columns = {};
    var fieldIndex;
    var rowIndex;

    for (fieldIndex = 0; fieldIndex < fields.length; ++fieldIndex) {
      columns[fields[fieldIndex]] = new Array(rowIndexes.length);
    }

    for (rowIndex = 0; rowIndex < rowIndexes.length; ++rowIndex) {
      var row = allRows[rowIndexes[rowIndex]];
      for (fieldIndex = 0; fieldIndex < fields.length; ++fieldIndex) {
        columns[fields[fieldIndex]][rowIndex] = row ? row[fields[fieldIndex]] : undefined;
      }
    }

    return {
      columns: columns,
      fields: fields ? fields.slice() : [],
      length: rowIndexes.length
    };
  }

  function ensureDimension(dimensions, dimensionFields, cf, field) {
    if (!dimensions[field]) {
      dimensions[field] = cf.dimension(field);
      dimensionFields.push(field);
    }
    return dimensions[field];
  }

  function createDashboardRuntime(crossfilter, options) {
    options = options || {};

    var sourceCount = (options.table ? 1 : 0) + (options.columns ? 1 : 0) + (options.records ? 1 : 0);
    if (sourceCount > 1) {
      throw new Error("createDashboardRuntime expects at most one of `table`, `columns` or `records`.");
    }

    var cf = createCrossfilterInstance(crossfilter, options);

    if (options.wasm !== undefined || options.wasmThreshold !== undefined) {
      var runtimeOpts = {};
      if (options.wasm !== undefined) {
        runtimeOpts.wasm = options.wasm;
      }
      if (options.wasmThreshold !== undefined) {
        runtimeOpts.wasmThreshold = options.wasmThreshold;
      }
      if (typeof cf.configureRuntime === "function") {
        cf.configureRuntime(runtimeOpts);
      } else {
        crossfilter.configureRuntime(runtimeOpts);
      }
    }

    var groupSpecs = options.groups || [];
    var dimensionFields = uniqueFields((options.dimensions || []).concat(groupSpecs.map(function(group) {
      return group.field;
    })));
    var dimensions = {};
    var currentFilters = {};
    var groupRuntimes = {};
    var allRawGroups = [];
    var kpiRuntime = createKpiRuntime(cf, normalizeMetrics(options.kpis, "kpi"));
    var rowCountGroup = typeof cf._filteredCount === "function" ? null : cf.groupAll().reduceCount();

    for (var fieldIndex = 0; fieldIndex < dimensionFields.length; ++fieldIndex) {
      dimensions[dimensionFields[fieldIndex]] = cf.dimension(dimensionFields[fieldIndex]);
    }

    var nextGroupIndex = 0;
    for (nextGroupIndex = 0; nextGroupIndex < groupSpecs.length; ++nextGroupIndex) {
      var groupSpec = groupSpecs[nextGroupIndex];
      var groupDimension = ensureDimension(dimensions, dimensionFields, cf, groupSpec.field);
      var groupRuntime = createGroupRuntime(groupDimension, groupSpec, nextGroupIndex);
      groupRuntimes[groupRuntime.id] = groupRuntime;
      allRawGroups.push(groupRuntime.rawGroup);
    }

    function updateFilters(filters) {
      var nextFilters = normalizeFilterState(filters);
      var seen = new Set();
      var operations = [];
      var clearFields = [];
      var changedCount = 0;

      for (var field in nextFilters) {
        if (!dimensions[field]) {
          throw new Error("Unknown dashboard filter dimension: " + field);
        }
        seen.add(field);
        if (!sameFilter(currentFilters[field], nextFilters[field])) {
          operations.push({
            dimension: dimensions[field],
            filter: nextFilters[field]
          });
          changedCount += 1;
        }
      }

      for (field in currentFilters) {
        if (seen.has(field) || !currentFilters[field]) {
          continue;
        }
        if (dimensions[field]) {
          clearFields.push(field);
          changedCount += 1;
        }
      }

      var applyOperations = function() {
        var operationIndex;
        for (operationIndex = 0; operationIndex < operations.length; ++operationIndex) {
          applyFilter(operations[operationIndex].dimension, operations[operationIndex].filter);
        }
        for (operationIndex = 0; operationIndex < clearFields.length; ++operationIndex) {
          dimensions[clearFields[operationIndex]].filterAll();
        }
      };

      if (changedCount > 1 && typeof cf.batch === "function") {
        cf.batch(applyOperations);
      } else {
        applyOperations();
      }

      currentFilters = nextFilters;
      return typeof cf.runtimeInfo === "function" ? cf.runtimeInfo() : crossfilter.runtimeInfo();
    }

    function rebuildAllRawGroups() {
      allRawGroups = [];
      for (var id in groupRuntimes) {
        allRawGroups.push(groupRuntimes[id].rawGroup);
      }
    }

    function readGroups(groupQueries, skipFlush) {
      var groups = {};

      if (!groupQueries) {
        if (!skipFlush && allRawGroups.length > 0 && typeof cf._flushGroups === "function") {
          cf._flushGroups(allRawGroups, null, allRawGroups, kpiRuntime.rawGroup);
        }
        for (var groupId in groupRuntimes) {
          groups[groupId] = groupRuntimes[groupId].read();
        }
        return groups;
      }

      var requestedIds = [];
      for (var requestedGroupId in groupQueries) {
        if (!groupRuntimes[requestedGroupId]) {
          throw new Error("Unknown dashboard group: " + requestedGroupId);
        }
        if (groupQueries[requestedGroupId] === false) {
          continue;
        }
        requestedIds.push(requestedGroupId);
      }

      if (!skipFlush && requestedIds.length > 0 && typeof cf._flushGroups === "function") {
        var reqRaw = new Array(requestedIds.length);
        for (var ri = 0; ri < requestedIds.length; ++ri) {
          reqRaw[ri] = groupRuntimes[requestedIds[ri]].rawGroup;
        }
        cf._flushGroups(reqRaw, null, allRawGroups, kpiRuntime.rawGroup);
      }

      for (var i = 0; i < requestedIds.length; ++i) {
        var id = requestedIds[i];
        groups[id] = groupRuntimes[id].read(groupQueries[id]);
      }

      return groups;
    }

    function readSnapshot(options) {
      var groupQueries = options && options.groups;
      if (groupQueries === false) groupQueries = {};

      if (typeof cf._flushGroups === "function") {
        if (!groupQueries) {
          cf._flushGroups(allRawGroups, kpiRuntime.rawGroup, allRawGroups);
        } else {
          var reqRaw = [];
          for (var gId in groupQueries) {
            if (groupQueries[gId] !== false && groupRuntimes[gId]) {
              reqRaw.push(groupRuntimes[gId].rawGroup);
            }
          }
          cf._flushGroups(reqRaw, kpiRuntime.rawGroup, allRawGroups);
        }
      }

      return {
        groups: readGroups(groupQueries, true),
        kpis: kpiRuntime.read(),
        runtime: typeof cf.runtimeInfo === "function" ? cf.runtimeInfo() : crossfilter.runtimeInfo()
      };
    }

    function readRowCount() {
      if (typeof cf._filteredCount === "function") {
        return cf._filteredCount();
      }
      return rowCountGroup.value();
    }

    function readRows(query) {
      var normalized = normalizeRowQuery(query);
      var rowIndexes;
      var rows;

      if (normalized.columnar) {
        if (!normalized.fields) {
          throw new Error("Columnar row queries require `fields`.");
        }
        if (normalized.sortBy) {
          var columnDimension = ensureDimension(dimensions, dimensionFields, cf, normalized.sortBy);
          rowIndexes = normalized.direction === "bottom" && typeof columnDimension.bottomIndex === "function"
            ? columnDimension.bottomIndex(normalized.limit, normalized.offset)
            : typeof columnDimension.topIndex === "function"
              ? columnDimension.topIndex(normalized.limit, normalized.offset)
              : null;
        } else if (typeof cf._filteredIndexesSlice === "function") {
          rowIndexes = cf._filteredIndexesSlice(normalized.offset, normalized.limit);
        } else if (typeof cf.allFilteredIndexes === "function") {
          rowIndexes = cf.allFilteredIndexes().slice(normalized.offset, normalized.offset + normalized.limit);
        }

        if (rowIndexes) {
          return rowIndexesToColumns(cf, rowIndexes, normalized.fields);
        }
      }

      if (normalized.sortBy) {
        var dimension = ensureDimension(dimensions, dimensionFields, cf, normalized.sortBy);
        rows = normalized.direction === "bottom"
          ? dimension.bottom(normalized.limit, normalized.offset)
          : dimension.top(normalized.limit, normalized.offset);
      } else if (typeof cf._filteredIndexesSlice === "function" && typeof cf._materializeRowsByIndex === "function") {
        var pageIndexes = cf._filteredIndexesSlice(normalized.offset, normalized.limit);
        return cf._materializeRowsByIndex(pageIndexes, normalized.fields);
      } else {
        var allRows = typeof cf.allFiltered === "function" ? cf.allFiltered() : cf.all();
        rows = allRows.slice(normalized.offset, normalized.offset + normalized.limit);
      }

      return projectRows(rows, normalized.fields);
    }

    function readBounds(query) {
      var normalized = normalizeBoundsQuery(query);
      var bounds = {};
      var fieldIndex;

      for (fieldIndex = 0; fieldIndex < normalized.fields.length; ++fieldIndex) {
        var field = normalized.fields[fieldIndex];
        var dimension = ensureDimension(dimensions, dimensionFields, cf, field);
        if (typeof dimension._bounds === "function") {
          var fastBounds = dimension._bounds();
          if (fastBounds) {
            bounds[field] = fastBounds;
            continue;
          }
        }
        var lowerIndexes = typeof dimension.bottomIndex === "function" ? dimension.bottomIndex(1) : null;
        var upperIndexes = typeof dimension.topIndex === "function" ? dimension.topIndex(1) : null;
        var minValue = null;
        var maxValue = null;

        if (lowerIndexes && lowerIndexes.length) {
          minValue = readColumnarFirstValue(rowIndexesToColumns(cf, [lowerIndexes[0]], [field]), field);
        } else {
          var lowerRows = dimension.bottom(1);
          minValue = lowerRows.length ? lowerRows[0][field] : null;
        }

        if (upperIndexes && upperIndexes.length) {
          maxValue = readColumnarFirstValue(rowIndexesToColumns(cf, [upperIndexes[0]], [field]), field);
        } else {
          var upperRows = dimension.top(1);
          maxValue = upperRows.length ? upperRows[0][field] : null;
        }

        bounds[field] = {
          max: maxValue == null ? null : maxValue,
          min: minValue == null ? null : minValue
        };
      }

      return bounds;
    }

    function readRowSets(rowSetQueries) {
      var rowSets = {};

      if (!rowSetQueries) {
        return rowSets;
      }

      for (var rowSetId in rowSetQueries) {
        if (rowSetQueries[rowSetId] === false) {
          continue;
        }
        rowSets[rowSetId] = readRows(rowSetQueries[rowSetId]);
      }

      return rowSets;
    }

    function executeQueryReads(request) {
      var response = {
        rows: request.rows ? readRows(request.rows) : [],
        snapshot: request.snapshot === false ? null : readSnapshot(request.snapshot)
      };

      if (request.rowCount) {
        response.rowCount = readRowCount();
      }

      if (request.groups) {
        response.groups = readGroups(request.groups);
      }

      if (request.bounds) {
        response.bounds = readBounds(request.bounds);
      }

      if (request.rowSets) {
        response.rowSets = readRowSets(request.rowSets);
      }

      return response;
    }

    function queryRuntime(request) {
      request = request || {};

      if (request.isolatedFilters) {
        var normalizedIsolated = normalizeFilterState(request.isolatedFilters);
        for (var isolatedField in normalizedIsolated) {
          if (!dimensions[isolatedField]) {
            throw new Error("Unknown dashboard filter dimension: " + isolatedField);
          }
        }
        if (sameFilterState(currentFilters, normalizedIsolated)) {
          return executeQueryReads(request);
        }
        var savedFilters = shallowCopy(currentFilters);
        var needsGroupState = request.snapshot !== false || !!request.groups;
        if (!needsGroupState && typeof cf._withTransientFilters === "function") {
          return cf._withTransientFilters(function() {
            updateFilters(normalizedIsolated);
            try {
              return executeQueryReads(request);
            } finally {
              updateFilters(savedFilters);
            }
          });
        }
        updateFilters(normalizedIsolated);
        try {
          return executeQueryReads(request);
        } finally {
          updateFilters(savedFilters);
        }
      }

      if (request.filters) {
        updateFilters(request.filters);
      }

      return executeQueryReads(request);
    }

    function queryGroups(request) {
      request = request || {};
      if (request.filters) {
        updateFilters(request.filters);
      }
      return readGroups(request.groups || null);
    }

    function queryBounds(request) {
      request = request || {};
      if (request.filters) {
        updateFilters(request.filters);
      }
      return readBounds(request.bounds || request);
    }

    function queryRowSets(request) {
      request = request || {};
      if (request.filters) {
        updateFilters(request.filters);
      }
      return readRowSets(request.rowSets || request);
    }

    function removeFiltered(selection) {
      if (selection === "excluded") {
        var isExcluded = function(_, index) {
          return typeof cf.isElementFiltered === "function" ? !cf.isElementFiltered(index) : false;
        };
        isExcluded._xfilterIndexOnly = true;
        cf.remove(isExcluded);
      } else {
        cf.remove();
      }
      return cf.size();
    }

    return {
      append: function(records) {
        cf.add(records || []);
        return cf.size();
      },
      appendArrowTable: function(table, columnarOptions) {
        return appendArrowTable(crossfilter, cf, table, columnarOptions);
      },
      appendColumns: function(columns, columnarOptions) {
        return appendColumns(crossfilter, cf, columns, columnarOptions);
      },
      bounds: function(request) {
        return queryBounds(request);
      },
      dispose: function() {
        this.reset();
        for (var groupId in groupRuntimes) {
          groupRuntimes[groupId].dispose();
        }
        kpiRuntime.dispose();
        if (rowCountGroup) rowCountGroup.dispose();
        for (var dimensionIndex = 0; dimensionIndex < dimensionFields.length; ++dimensionIndex) {
          dimensions[dimensionFields[dimensionIndex]].dispose();
        }
        if (typeof cf._disposeWasm === "function") {
          cf._disposeWasm();
        }
      },
      createGroup: function(spec) {
        var groupDimension = ensureDimension(dimensions, dimensionFields, cf, spec.field);
        var groupRuntime = createGroupRuntime(groupDimension, spec, nextGroupIndex++);
        // Replace only after construction succeeds; a failed definition keeps
        // the previous group usable, while successful replacement releases it.
        if (groupRuntimes[groupRuntime.id]) groupRuntimes[groupRuntime.id].dispose();
        groupRuntimes[groupRuntime.id] = groupRuntime;
        rebuildAllRawGroups();
        return groupRuntime.id;
      },
      disposeGroup: function(id) {
        if (groupRuntimes[id]) {
          groupRuntimes[id].dispose();
          delete groupRuntimes[id];
          rebuildAllRawGroups();
        }
      },
      query: function(request) {
        return queryRuntime(request);
      },
      groups: function(request) {
        return queryGroups(request);
      },
      removeFiltered: function(selection) {
        return removeFiltered(selection);
      },
      reset: function() {
        return updateFilters({});
      },
      rows: function(query) {
        return readRows(query);
      },
      rowSets: function(request) {
        return queryRowSets(request);
      },
      rowCount: function(request) {
        request = request || {};
        if (request.filters) {
          updateFilters(request.filters);
        }
        return readRowCount();
      },
      runtimeInfo: function() {
        return typeof cf.runtimeInfo === "function" ? cf.runtimeInfo() : crossfilter.runtimeInfo();
      },
      size: function() {
        return cf.size();
      },
      snapshot: function(filters, snapshotOptions) {
        if (filters) {
          updateFilters(filters);
        }
        return readSnapshot(snapshotOptions);
      },
      updateFilters: updateFilters
    };
  }

  function resolveArrowBuffer$1(source) {
    if (source instanceof ArrayBuffer) {
      return source;
    }

    if (ArrayBuffer.isView(source)) {
      var view = source;
      if (view.byteOffset === 0 && view.byteLength === view.buffer.byteLength) {
        return view.buffer;
      }
      return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength);
    }

    throw new Error("createDashboardWorker expects `arrowBuffer` to be an ArrayBuffer or typed array view.");
  }

  function resolveAssetUrl$1(url) {
    if (typeof URL === "function" && typeof location !== "undefined" && location && location.href) {
      return new URL(url, location.href).toString();
    }
    return url;
  }

  function createWorkerSource$1(crossfilterUrl, arrowUrl) {
    return [
      "'use strict';",
      "importScripts(" + JSON.stringify(crossfilterUrl) + ", " + JSON.stringify(arrowUrl) + ");",
      "var runtime = null;",
      "function getTableFromIPC(module) {",
      "  return module && (module.tableFromIPC || (module.default && module.default.tableFromIPC)) || null;",
      "}",
      "function collectRowTransferables(obj) {",
      "  var buffers = [];",
      "  if (!obj || typeof obj !== 'object' || !obj.columns) return buffers;",
      "  for (var field in obj.columns) {",
      "    if (Object.prototype.hasOwnProperty.call(obj.columns, field)) {",
      "      var col = obj.columns[field];",
      "      if (ArrayBuffer.isView(col) && col.buffer) buffers.push(col.buffer);",
      "    }",
      "  }",
      "  return buffers;",
      "}",
      "function collectResponseTransferables(payload) {",
      "  if (!payload || typeof payload !== 'object') return [];",
      "  var seen = [];",
      "  var buffers = [];",
      "  function add(obj) {",
      "    var found = collectRowTransferables(obj);",
      "    for (var i = 0; i < found.length; ++i) {",
      "      if (seen.indexOf(found[i]) < 0) {",
      "        seen.push(found[i]);",
      "        buffers.push(found[i]);",
      "      }",
      "    }",
      "  }",
      "  add(payload);",
      "  if (payload.rows) add(payload.rows);",
      "  if (payload.rowSets) {",
      "    for (var setId in payload.rowSets) {",
      "      if (Object.prototype.hasOwnProperty.call(payload.rowSets, setId)) {",
      "        add(payload.rowSets[setId]);",
      "      }",
      "    }",
      "  }",
      "  return buffers;",
      "}",
      "function respond(id, payload) {",
      "  var transferables = collectResponseTransferables(payload);",
      "  self.postMessage({ id: id, ok: true, payload: payload }, transferables);",
      "}",
      "function fail(id, error) {",
      "  self.postMessage({ id: id, ok: false, error: {",
      "    message: String(error && error.message || error),",
      "    stack: error && error.stack ? String(error.stack) : null",
      "  } });",
      "}",
      "self.onmessage = async function(event) {",
      "  var message = event.data || {};",
      "  var id = message.id;",
      "  try {",
      "    if (message.type !== 'init' && message.type !== 'dispose') {",
      "      if (!runtime) throw new Error('Dashboard worker is not initialized.');",
      "    }",
      "    switch (message.type) {",
      "      case 'init': {",
      "        var arrow = self.Arrow;",
      "        var tableFromIPC = getTableFromIPC(arrow);",
      "        if (!tableFromIPC) {",
      "          throw new Error('Apache Arrow tableFromIPC is not available in the worker.');",
      "        }",
      "        var tableSource = null;",
      "        if (message.payload.dataUrl) {",
      "          tableSource = fetch(message.payload.dataUrl, message.payload.dataFetchInit || undefined);",
      "        } else if (message.payload.arrowBuffer) {",
      "          tableSource = new Uint8Array(message.payload.arrowBuffer);",
      "        } else {",
      "          throw new Error('Dashboard worker init requires `dataUrl` or `arrowBuffer`.');",
      "        }",
      "        var table = await tableFromIPC(tableSource);",
      "        runtime = self.crossfilter.createDashboardRuntime({",
      "          table: table,",
      "          wasm: message.payload.wasm,",
      "          wasmThreshold: message.payload.wasmThreshold,",
      "          dimensions: message.payload.dimensions,",
      "          groups: message.payload.groups,",
      "          kpis: message.payload.kpis",
      "        });",
      "        respond(id, { runtime: runtime.runtimeInfo() });",
      "        return;",
      "      }",
      "      case 'snapshot':",
      "        respond(id, runtime.snapshot(message.payload.filters, message.payload.options || null));",
      "        return;",
      "      case 'groups':",
      "        respond(id, runtime.groups(message.payload.request));",
      "        return;",
      "      case 'bounds':",
      "        respond(id, runtime.bounds(message.payload.request));",
      "        return;",
      "      case 'query':",
      "        respond(id, runtime.query(message.payload.request));",
      "        return;",
      "      case 'createGroup':",
      "        respond(id, runtime.createGroup(message.payload.spec));",
      "        return;",
      "      case 'disposeGroup':",
      "        respond(id, runtime.disposeGroup(message.payload.id));",
      "        return;",
      "      case 'rows':",
      "        respond(id, runtime.rows(message.payload.query));",
      "        return;",
      "      case 'rowSets':",
      "        respond(id, runtime.rowSets(message.payload.request));",
      "        return;",
      "      case 'append':",
      "        respond(id, runtime.append(message.payload.records || []));",
      "        return;",
      "      case 'removeFiltered':",
      "        respond(id, runtime.removeFiltered(message.payload.selection));",
      "        return;",
      "      case 'updateFilters':",
      "        respond(id, runtime.updateFilters(message.payload.filters));",
      "        return;",
      "      case 'reset':",
      "        respond(id, runtime.reset());",
      "        return;",
      "      case 'runtimeInfo':",
      "        respond(id, runtime.runtimeInfo());",
      "        return;",
      "      case 'dispose':",
      "        if (runtime) {",
      "          runtime.dispose();",
      "          runtime = null;",
      "        }",
      "        respond(id, null);",
      "        self.close();",
      "        return;",
      "      default:",
      "        throw new Error('Unknown dashboard worker message: ' + message.type);",
      "    }",
      "  } catch (error) {",
      "    fail(id, error);",
      "  }",
      "};"
    ].join("\n");
  }

  function createDashboardWorker(options) {
    options = options || {};

    if (!!options.arrowBuffer === !!options.dataUrl) {
      throw new Error("createDashboardWorker expects exactly one of `arrowBuffer` or `dataUrl`.");
    }

    var workerFactory = options.workerFactory,
        workerUrl = null;

    if (!workerFactory) {
      if (typeof Worker === "undefined") {
        throw new Error("Workers are not available in this environment.");
      }
      if (!options.crossfilterUrl || !(options.arrowRuntimeUrl || options.arrowUrl)) {
        throw new Error("createDashboardWorker requires `crossfilterUrl` and `arrowRuntimeUrl` unless `workerFactory` is provided.");
      }

      var resolvedCrossfilterUrl = resolveAssetUrl$1(options.crossfilterUrl),
          resolvedArrowUrl = resolveAssetUrl$1(options.arrowRuntimeUrl || options.arrowUrl);

      workerFactory = function() {
        workerUrl = URL.createObjectURL(new Blob([
          createWorkerSource$1(resolvedCrossfilterUrl, resolvedArrowUrl)
        ], { type: "text/javascript" }));
        return new Worker(workerUrl);
      };
    }

    var worker = workerFactory();
    var nextId = 1;
    var pending = new Map();
    var disposed = false;

    function cleanupWorker() {
      if (workerUrl) {
        URL.revokeObjectURL(workerUrl);
        workerUrl = null;
      }
    }

    function rejectPending(error) {
      pending.forEach(function(entry) {
        entry.reject(error);
      });
      pending.clear();
    }

    function call(type, payload, transfer) {
      if (disposed) {
        return Promise.reject(new Error("Dashboard worker has already been disposed."));
      }

      var id = nextId++;
      return new Promise(function(resolve, reject) {
        pending.set(id, { reject: reject, resolve: resolve });
        worker.postMessage({
          id: id,
          payload: payload || null,
          type: type
        }, transfer || []);
      });
    }

    worker.addEventListener("message", function(event) {
      var message = event.data || {};
      var entry = pending.get(message.id);
      if (!entry) {
        return;
      }

      pending.delete(message.id);

      if (message.ok) {
        entry.resolve(message.payload);
        return;
      }

      var error = new Error(message.error && message.error.message || "Dashboard worker request failed.");
      if (message.error && message.error.stack) {
        error.stack = message.error.stack;
      }
      entry.reject(error);
    });

    worker.addEventListener("error", function(event) {
      var error = event.error || new Error(event.message || "Dashboard worker failed.");
      rejectPending(error);
      cleanupWorker();
    });

    var transfer = [],
        payload = {
          dataFetchInit: options.dataFetchInit || null,
          dataUrl: options.dataUrl ? resolveAssetUrl$1(options.dataUrl) : null,
          dimensions: options.dimensions || [],
          groups: options.groups || [],
          kpis: options.kpis || [],
          wasm: options.wasm === undefined ? "auto" : options.wasm,
          wasmThreshold: options.wasmThreshold
        };

    if (options.arrowBuffer) {
      payload.arrowBuffer = resolveArrowBuffer$1(options.arrowBuffer);
      transfer.push(payload.arrowBuffer);
    }

    return call("init", payload, transfer).then(function(initPayload) {
      return {
        append: function(records) {
          return call('append', { records: records || [] });
        },
        bounds: function(request) {
          return call("bounds", { request: request || null });
        },
        dispose: function() {
          if (disposed) {
            return Promise.resolve();
          }
          return call("dispose").catch(function(error) {
            worker.terminate();
            cleanupWorker();
            throw error;
          }).finally(function() {
            disposed = true;
            worker.terminate();
            cleanupWorker();
          });
        },
        query: function(request) {
          return call('query', { request: request || null });
        },
        createGroup: function(spec) {
          return call("createGroup", { spec: spec });
        },
        disposeGroup: function(groupId) {
          return call("disposeGroup", { id: groupId });
        },
        groups: function(request) {
          return call("groups", { request: request || null });
        },
        removeFiltered: function(selection) {
          return call('removeFiltered', { selection: selection || 'included' });
        },
        reset: function() {
          return call("reset");
        },
        runtimeInfo: function() {
          return call("runtimeInfo");
        },
        snapshot: function(filters, options) {
          return call("snapshot", {
            filters: filters || null,
            options: options || null
          });
        },
        rows: function(query) {
          return call("rows", { query: query || null });
        },
        rowSets: function(request) {
          return call("rowSets", { request: request || null });
        },
        updateFilters: function(filters) {
          return call("updateFilters", { filters: filters || null });
        },
        workerRuntime: initPayload.runtime
      };
    }).catch(function(error) {
      disposed = true;
      worker.terminate();
      cleanupWorker();
      throw error;
    });
  }

  function resolveArrowBuffer(source) {
    if (source instanceof ArrayBuffer) {
      return source;
    }

    if (ArrayBuffer.isView(source)) {
      var view = source;
      if (view.byteOffset === 0 && view.byteLength === view.buffer.byteLength) {
        return view.buffer;
      }
      return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength);
    }

    throw new Error("createStreamingDashboardWorker expects `arrowBuffer` to be an ArrayBuffer or typed array view.");
  }

  function resolveAssetUrl(url) {
    if (typeof URL === "function" && typeof location !== "undefined" && location && location.href) {
      return new URL(url, location.href).toString();
    }
    return url;
  }

  function normalizeStreamingSource(source, index, defaultFetchInit, transfer) {
    if (!source || typeof source !== "object") {
      throw new Error("Streaming dashboard source at index " + index + " must be an object.");
    }

    var id = source.id || "source_" + index;
    var hasArrowBuffer = source.arrowBuffer != null;
    var hasDataUrl = !!source.dataUrl;

    if (hasArrowBuffer === hasDataUrl) {
      throw new Error("Streaming dashboard source `" + id + "` expects exactly one of `arrowBuffer` or `dataUrl`.");
    }

    var normalized = {
      dataFetchInit: source.dataFetchInit || defaultFetchInit || null,
      dataUrl: source.dataUrl ? resolveAssetUrl(source.dataUrl) : null,
      id: id,
      lookup: source.lookup || null,
      projection: source.projection || null,
      role: source.role || null
    };

    if (hasArrowBuffer) {
      normalized.arrowBuffer = resolveArrowBuffer(source.arrowBuffer);
      transfer.push(normalized.arrowBuffer);
    }

    return normalized;
  }

  function resolveStreamingSources(options, transfer) {
    if (!Array.isArray(options.sources) || !options.sources.length) {
      return null;
    }

    var sources = options.sources.map(function(source, index) {
      return normalizeStreamingSource(source, index, options.dataFetchInit || null, transfer);
    });
    var baseCount = 0;

    for (var sourceIndex = 0; sourceIndex < sources.length; ++sourceIndex) {
      var source = sources[sourceIndex];
      if (!source.role) {
        source.role = sourceIndex === 0 ? "base" : "lookup";
      }
      if (source.role === "base") {
        baseCount += 1;
        if (source.lookup) {
          throw new Error("Streaming dashboard source `" + source.id + "` cannot declare `lookup` when role is `base`.");
        }
        continue;
      }
      if (source.role !== "lookup") {
        throw new Error("Streaming dashboard source `" + source.id + "` has unsupported role `" + source.role + "`.");
      }
      if (!source.lookup || !Array.isArray(source.lookup.keyFields) || !source.lookup.keyFields.length || !Array.isArray(source.lookup.valueFields) || !source.lookup.valueFields.length) {
        throw new Error("Streaming dashboard lookup source `" + source.id + "` requires non-empty `lookup.keyFields` and `lookup.valueFields`.");
      }
    }

    if (baseCount !== 1) {
      throw new Error("Streaming dashboard worker expects exactly one base source.");
    }

    return sources;
  }

  function createWorkerSource(crossfilterUrl, arrowUrl) {
    return `
'use strict';
// The two libraries load when streaming starts, not here. importScripts blocks this thread, and
// at the top it held the first data request back until both scripts had been fetched and run.
var runtimeScriptsLoaded = false;
function ensureRuntimeScripts() {
  if (runtimeScriptsLoaded) return;
  importScripts(${JSON.stringify(crossfilterUrl)}, ${JSON.stringify(arrowUrl)});
  runtimeScriptsLoaded = true;
}
var runtime = null;
var runtimeConfig = null;
var abortControllers = [];
var progress = null;
var progressTimer = 0;
var snapshotTimer = 0;
var sourceResponses = Object.create(null);
function getRecordBatchReader(module) {
  return module && (module.RecordBatchReader || (module.default && module.default.RecordBatchReader)) || null;
}
function getFieldNames(table) {
  if (table && table.schema && Array.isArray(table.schema.fields)) {
    return table.schema.fields.map(function(field) { return field.name; });
  }
  if (table && Array.isArray(table.columnNames)) {
    return table.columnNames.slice();
  }
  return [];
}
function getColumn(table, name, index) {
  if (!table) return undefined;
  if (typeof table.getChild === 'function') {
    var child = table.getChild(name);
    if (child != null) return child;
  }
  if (typeof table.getColumn === 'function') {
    var column = table.getColumn(name);
    if (column != null) return column;
  }
  if (typeof table.getChildAt === 'function') {
    return table.getChildAt(index);
  }
  return table[name];
}
function getValue(column, index) {
  if (column == null) return undefined;
  if (ArrayBuffer.isView(column) || Array.isArray(column)) return column[index];
  if (typeof column.get === 'function') return column.get(index);
  if (typeof column.at === 'function') return column.at(index);
  return column[index];
}
var typedArrayToString = Object.prototype.toString;
function isStandardNumericTypedArray(arr) {
  if (!ArrayBuffer.isView(arr)) return false;
  var tag = typedArrayToString.call(arr);
  return tag === '[object Float64Array]'
    || tag === '[object Float32Array]'
    || tag === '[object Int32Array]'
    || tag === '[object Uint32Array]'
    || tag === '[object Int16Array]'
    || tag === '[object Uint16Array]'
    || tag === '[object Int8Array]'
    || tag === '[object Uint8Array]';
}
function isIntegerTypedArray(arr) {
  if (!ArrayBuffer.isView(arr)) return false;
  var tag = typedArrayToString.call(arr);
  return tag === '[object Int32Array]'
    || tag === '[object Uint32Array]'
    || tag === '[object Int16Array]'
    || tag === '[object Uint16Array]'
    || tag === '[object Int8Array]'
    || tag === '[object Uint8Array]';
}
function isBigIntTypedArray(arr) {
  if (!ArrayBuffer.isView(arr)) return false;
  var tag = typedArrayToString.call(arr);
  return tag === '[object BigInt64Array]' || tag === '[object BigUint64Array]';
}
var utf8FatalDecoder = typeof TextDecoder === 'function' ? new TextDecoder('utf-8', { fatal: true }) : null;
var utf8Decoder = typeof TextDecoder === 'function' ? new TextDecoder('utf-8') : null;
function hasValidNullBitmap(chunk) {
  if (!chunk || chunk.nullCount === 0) return true;
  if (!chunk.nullBitmap || typeof chunk.nullBitmap.length !== 'number') return false;
  var chunkOff = typeof chunk.offset === 'number' ? chunk.offset : 0;
  return chunk.nullBitmap.length >= ((chunkOff + chunk.length + 7) >>> 3);
}
function extractArrowTemporalChunks(sourceColumn, length, mode) {
  if (!sourceColumn || !Array.isArray(sourceColumn.data) || !sourceColumn.data.length) {
    return null;
  }
  var colType = sourceColumn.type || sourceColumn.data[0].type;
  var typeId = colType && typeof colType.typeId === 'number' ? colType.typeId : -1;
  if (typeId !== 8 && typeId !== 10) {
    return null;
  }
  var unit = colType && typeof colType.unit === 'number' ? colType.unit : -1;
  var scaleMul = 1;
  var scaleDiv = 1;
  if (typeId === 8) {
    if (unit === 0) scaleMul = 86400000;
    else if (unit !== 1) return null;
  } else {
    if (unit === 0) scaleMul = 1000;
    else if (unit === 1) scaleMul = 1;
    else if (unit === 2) scaleDiv = 1000;
    else if (unit === 3) scaleDiv = 1000000;
    else return null;
  }
  var chunks = sourceColumn.data;
  var c, chunk, chunkLen, vals, j, v, nullBitmap, chunkOff, bitIdx;
  var total = 0;
  for (c = 0; c < chunks.length; ++c) {
    chunk = chunks[c];
    if (!chunk || !ArrayBuffer.isView(chunk.values)) return null;
    if (mode === 'raw' ? chunk.nullCount !== 0 : !hasValidNullBitmap(chunk)) return null;
    chunkLen = chunk.length;
    if (chunk.values.length < chunkLen) return null;
    if (typeId === 8 && unit === 0) {
      if (!isIntegerTypedArray(chunk.values)) return null;
    } else if (!isBigIntTypedArray(chunk.values) && !isStandardNumericTypedArray(chunk.values)) {
      return null;
    }
    total += chunkLen;
  }
  if (total !== length) return null;

  var out = new Float64Array(length);
  var outOffset = 0;
  var isTsMode = mode === 'timestampMs';
  for (c = 0; c < chunks.length; ++c) {
    chunk = chunks[c];
    chunkLen = chunk.length;
    vals = chunk.values;
    nullBitmap = chunk.nullCount > 0 ? chunk.nullBitmap : null;
    chunkOff = typeof chunk.offset === 'number' ? chunk.offset : 0;
    var isBig = isBigIntTypedArray(vals);
    if (!nullBitmap) {
      for (j = 0; j < chunkLen; ++j) {
        v = isBig ? Number(vals[j]) : vals[j];
        if (scaleMul !== 1) v *= scaleMul;
        else if (scaleDiv !== 1) v /= scaleDiv;
        out[outOffset + j] = isTsMode ? (v < 1e12 ? v * 1000 : v) : v;
      }
    } else {
      for (j = 0; j < chunkLen; ++j) {
        bitIdx = chunkOff + j;
        if (!(nullBitmap[bitIdx >>> 3] & (1 << (bitIdx & 7)))) {
          out[outOffset + j] = 0;
        } else {
          v = isBig ? Number(vals[j]) : vals[j];
          if (scaleMul !== 1) v *= scaleMul;
          else if (scaleDiv !== 1) v /= scaleDiv;
          out[outOffset + j] = isTsMode ? (v < 1e12 ? v * 1000 : v) : v;
        }
      }
    }
    outOffset += chunkLen;
  }
  return out;
}
function extractArrowBoolColumn(sourceColumn, length) {
  if (!sourceColumn || !Array.isArray(sourceColumn.data) || !sourceColumn.data.length) {
    return null;
  }
  var colType = sourceColumn.type || sourceColumn.data[0].type;
  if (!colType || colType.typeId !== 6) {
    return null;
  }
  var chunks = sourceColumn.data;
  var c, chunk, chunkLen, chunkOff, total = 0;
  for (c = 0; c < chunks.length; ++c) {
    chunk = chunks[c];
    if (!chunk || !ArrayBuffer.isView(chunk.values) || !hasValidNullBitmap(chunk)) return null;
    chunkLen = chunk.length;
    chunkOff = typeof chunk.offset === 'number' ? chunk.offset : 0;
    if (chunk.values.length < ((chunkOff + chunkLen + 7) >>> 3)) return null;
    total += chunkLen;
  }
  if (total !== length) return null;

  var out = new Array(length);
  var outOffset = 0;
  for (c = 0; c < chunks.length; ++c) {
    chunk = chunks[c];
    chunkLen = chunk.length;
    chunkOff = typeof chunk.offset === 'number' ? chunk.offset : 0;
    var vals = chunk.values;
    var nullBitmap = chunk.nullCount > 0 ? chunk.nullBitmap : null;
    var j, bitIdx;
    if (!nullBitmap) {
      for (j = 0; j < chunkLen; ++j) {
        bitIdx = chunkOff + j;
        out[outOffset + j] = (vals[bitIdx >>> 3] & (1 << (bitIdx & 7))) ? 'true' : 'false';
      }
    } else {
      for (j = 0; j < chunkLen; ++j) {
        bitIdx = chunkOff + j;
        if (!(nullBitmap[bitIdx >>> 3] & (1 << (bitIdx & 7)))) {
          out[outOffset + j] = null;
        } else {
          out[outOffset + j] = (vals[bitIdx >>> 3] & (1 << (bitIdx & 7))) ? 'true' : 'false';
        }
      }
    }
    outOffset += chunkLen;
  }
  return out;
}
function copyArrowUtf8Into(target, targetOffset, sourceColumn, length) {
  if (!utf8Decoder || !sourceColumn || !Array.isArray(sourceColumn.data) || !sourceColumn.data.length) {
    return false;
  }
  var colType = sourceColumn.type || sourceColumn.data[0].type;
  if (!colType || colType.typeId !== 5) {
    return false;
  }
  var chunks = sourceColumn.data;
  var c, chunk, total = 0;
  for (c = 0; c < chunks.length; ++c) {
    chunk = chunks[c];
    if (!chunk || !ArrayBuffer.isView(chunk.values) || !ArrayBuffer.isView(chunk.valueOffsets) || chunk.valueOffsets.length <= chunk.length || !hasValidNullBitmap(chunk)) {
      return false;
    }
    total += chunk.length;
  }
  if (total !== length) return false;
  var outOffset = targetOffset;
  for (c = 0; c < chunks.length; ++c) {
    chunk = chunks[c];
    var chunkLen = chunk.length;
    var vo = chunk.valueOffsets;
    var bytes = chunk.values;
    var base = vo[0];
    var end = vo[chunkLen];
    var byteLen = end - base;
    var nullBitmap = chunk.nullCount > 0 ? chunk.nullBitmap : null;
    var chunkOff = typeof chunk.offset === 'number' ? chunk.offset : 0;
    var asciiStr = null;
    if (utf8FatalDecoder && byteLen >= 0) {
      try {
        var decoded = utf8FatalDecoder.decode(bytes.subarray(base, end));
        if (decoded.length === byteLen) asciiStr = decoded;
      } catch (_) {}
    }
    var j, bitIdx;
    if (asciiStr !== null) {
      if (!nullBitmap) {
        for (j = 0; j < chunkLen; ++j) {
          target[outOffset + j] = asciiStr.slice(vo[j] - base, vo[j + 1] - base);
        }
      } else {
        for (j = 0; j < chunkLen; ++j) {
          bitIdx = chunkOff + j;
          target[outOffset + j] = (nullBitmap[bitIdx >>> 3] & (1 << (bitIdx & 7)))
            ? asciiStr.slice(vo[j] - base, vo[j + 1] - base)
            : null;
        }
      }
    } else if (!nullBitmap) {
      for (j = 0; j < chunkLen; ++j) {
        target[outOffset + j] = utf8Decoder.decode(bytes.subarray(vo[j], vo[j + 1]));
      }
    } else {
      for (j = 0; j < chunkLen; ++j) {
        bitIdx = chunkOff + j;
        target[outOffset + j] = (nullBitmap[bitIdx >>> 3] & (1 << (bitIdx & 7)))
          ? utf8Decoder.decode(bytes.subarray(vo[j], vo[j + 1]))
          : null;
      }
    }
    outOffset += chunkLen;
  }
  return true;
}
function extractArrowNumericChunks(sourceColumn, length, mode) {
  if (!sourceColumn || !Array.isArray(sourceColumn.data) || !sourceColumn.data.length) {
    return null;
  }
  var typeId = sourceColumn.type && typeof sourceColumn.type.typeId === 'number'
    ? sourceColumn.type.typeId
    : (sourceColumn.data[0].type && sourceColumn.data[0].type.typeId);
  if (typeId === 8 || typeId === 10) {
    return extractArrowTemporalChunks(sourceColumn, length, mode);
  }
  if (typeId !== 2 && typeId !== 3) {
    return null;
  }
  var chunks = sourceColumn.data;
  var c, chunk, chunkLen, vals, j, v, nullBitmap, chunkOff, bitIdx;
  var total = 0;
  for (c = 0; c < chunks.length; ++c) {
    chunk = chunks[c];
    if (!chunk || !ArrayBuffer.isView(chunk.values)) {
      return null;
    }
    if (mode === 'raw' ? chunk.nullCount !== 0 : !hasValidNullBitmap(chunk)) {
      return null;
    }
    chunkLen = chunk.length;
    if (chunk.values.length < chunkLen) {
      return null;
    }
    if (typeId === 2 && chunk.type && chunk.type.bitWidth > 32 && !isBigIntTypedArray(chunk.values)) {
      return null;
    }
    if (typeId === 3 && chunk.type && chunk.type.precision === 0) {
      return null;
    }
    if (!isStandardNumericTypedArray(chunk.values) && !isBigIntTypedArray(chunk.values)) {
      return null;
    }
    total += chunkLen;
  }
  if (total !== length) {
    return null;
  }

  if (mode === 'raw') {
    if (chunks.length === 1 && isStandardNumericTypedArray(chunks[0].values)) {
      vals = chunks[0].values;
      return vals.length === length ? vals : vals.subarray(0, length);
    }
    return null;
  }

  var out = new Float64Array(length);
  var outOffset = 0;
  for (c = 0; c < chunks.length; ++c) {
    chunk = chunks[c];
    chunkLen = chunk.length;
    vals = chunk.values;
    nullBitmap = chunk.nullCount > 0 ? chunk.nullBitmap : null;
    chunkOff = typeof chunk.offset === 'number' ? chunk.offset : 0;
    if (mode === 'number') {
      if (!nullBitmap) {
        if (isIntegerTypedArray(vals)) {
          out.set(vals.length === chunkLen ? vals : vals.subarray(0, chunkLen), outOffset);
        } else if (isBigIntTypedArray(vals)) {
          for (j = 0; j < chunkLen; ++j) {
            v = Number(vals[j]);
            out[outOffset + j] = (v === v && v !== Infinity && v !== -Infinity) ? v : 0;
          }
        } else {
          for (j = 0; j < chunkLen; ++j) {
            v = vals[j];
            out[outOffset + j] = (v === v && v !== Infinity && v !== -Infinity) ? v : 0;
          }
        }
      } else if (isBigIntTypedArray(vals)) {
        for (j = 0; j < chunkLen; ++j) {
          bitIdx = chunkOff + j;
          if (!(nullBitmap[bitIdx >>> 3] & (1 << (bitIdx & 7)))) {
            out[outOffset + j] = 0;
          } else {
            v = Number(vals[j]);
            out[outOffset + j] = (v === v && v !== Infinity && v !== -Infinity) ? v : 0;
          }
        }
      } else {
        for (j = 0; j < chunkLen; ++j) {
          bitIdx = chunkOff + j;
          if (!(nullBitmap[bitIdx >>> 3] & (1 << (bitIdx & 7)))) {
            out[outOffset + j] = 0;
          } else {
            v = vals[j];
            out[outOffset + j] = (v === v && v !== Infinity && v !== -Infinity) ? v : 0;
          }
        }
      }
    } else if (mode === 'timestampMs') {
      if (!nullBitmap) {
        if (isBigIntTypedArray(vals)) {
          for (j = 0; j < chunkLen; ++j) {
            v = Number(vals[j]);
            out[outOffset + j] = (v === v && v !== Infinity && v !== -Infinity) ? (v < 1e12 ? v * 1000 : v) : 0;
          }
        } else {
          for (j = 0; j < chunkLen; ++j) {
            v = vals[j];
            out[outOffset + j] = v < 1e12 ? v * 1000 : v;
          }
        }
      } else if (isBigIntTypedArray(vals)) {
        for (j = 0; j < chunkLen; ++j) {
          bitIdx = chunkOff + j;
          if (!(nullBitmap[bitIdx >>> 3] & (1 << (bitIdx & 7)))) {
            out[outOffset + j] = 0;
          } else {
            v = Number(vals[j]);
            out[outOffset + j] = (v === v && v !== Infinity && v !== -Infinity) ? (v < 1e12 ? v * 1000 : v) : 0;
          }
        }
      } else {
        for (j = 0; j < chunkLen; ++j) {
          bitIdx = chunkOff + j;
          if (!(nullBitmap[bitIdx >>> 3] & (1 << (bitIdx & 7)))) {
            out[outOffset + j] = 0;
          } else {
            v = vals[j];
            out[outOffset + j] = v < 1e12 ? v * 1000 : v;
          }
        }
      }
    }
    outOffset += chunkLen;
  }
  return out;
}
function copyArrowDictionaryInto(target, targetOffset, sourceColumn, length) {
  if (!sourceColumn || !Array.isArray(sourceColumn.data) || !sourceColumn.data.length) {
    return false;
  }
  var chunks = sourceColumn.data;
  var c, chunk, total = 0;
  for (c = 0; c < chunks.length; ++c) {
    chunk = chunks[c];
    if (!chunk || !chunk.dictionary || typeof chunk.dictionary.get !== 'function' || !hasValidNullBitmap(chunk) || !ArrayBuffer.isView(chunk.values) || chunk.values.length < chunk.length) {
      return false;
    }
    total += chunk.length;
  }
  if (total !== length) {
    return false;
  }
  var outOffset = targetOffset;
  for (c = 0; c < chunks.length; ++c) {
    chunk = chunks[c];
    var dict = chunk.dictionary;
    var dictLen = dict.length;
    var dictVals = new Array(dictLen);
    var d;
    for (d = 0; d < dictLen; ++d) {
      dictVals[d] = dict.get(d);
    }
    var indices = chunk.values;
    var chunkLen = chunk.length;
    var nullBitmap = chunk.nullCount > 0 ? chunk.nullBitmap : null;
    var j;
    if (!nullBitmap) {
      for (j = 0; j < chunkLen; ++j) {
        target[outOffset + j] = dictVals[indices[j]];
      }
    } else {
      var chunkOff = typeof chunk.offset === 'number' ? chunk.offset : 0;
      for (j = 0; j < chunkLen; ++j) {
        var bitIdx = chunkOff + j;
        target[outOffset + j] = (nullBitmap[bitIdx >>> 3] & (1 << (bitIdx & 7)))
          ? dictVals[indices[j]]
          : null;
      }
    }
    outOffset += chunkLen;
  }
  return true;
}
function resolveColumnAccessor(column) {
  if (column == null) return null;
  if (ArrayBuffer.isView(column) || Array.isArray(column)) return 'index';
  if (typeof column.get === 'function') return 'get';
  if (typeof column.at === 'function') return 'at';
  return 'index';
}
function getValueByKind(column, index, kind) {
  if (kind === 'get') return column.get(index);
  if (kind === 'at') return column.at(index);
  return column[index];
}
function allocateMergedColumnForBatches(batches, field, length) {
  var first = batches[0].columns[field];
  if (!ArrayBuffer.isView(first) || typeof first.constructor !== 'function' || typeof first.BYTES_PER_ELEMENT !== 'number') {
    return new Array(length);
  }
  var firstTag = typedArrayToString.call(first);
  for (var b = 1; b < batches.length; ++b) {
    var col = batches[b].columns[field];
    if (!ArrayBuffer.isView(col) || typedArrayToString.call(col) !== firstTag) {
      return new Array(length);
    }
  }
  return new first.constructor(length);
}
function copyColumnValues(target, targetOffset, source, length) {
  if (ArrayBuffer.isView(target) && ArrayBuffer.isView(source) && typedArrayToString.call(source) === typedArrayToString.call(target) && typeof source.length === 'number') {
    target.set(source.length === length ? source : source.subarray(0, length), targetOffset);
    return;
  }
  if (copyArrowDictionaryInto(target, targetOffset, source, length)) {
    return;
  }
  if (copyArrowUtf8Into(target, targetOffset, source, length)) {
    return;
  }
  var sourceKind = resolveColumnAccessor(source);
  for (var rowIndex = 0; rowIndex < length; ++rowIndex) {
    target[targetOffset + rowIndex] = source == null ? undefined : getValueByKind(source, rowIndex, sourceKind);
  }
}
function tryMergeArrowDictionaryColumn(batches, field, totalLength) {
  if (totalLength <= 0) {
    return null;
  }
  var mergedChunks = [];
  var chunkEnds = [];
  var running = 0;
  for (var b = 0; b < batches.length; ++b) {
    var col = batches[b].columns[field];
    if (!col || !Array.isArray(col.data) || !col.data.length) {
      return null;
    }
    var chunks = col.data;
    var batchTotal = 0;
    for (var c = 0; c < chunks.length; ++c) {
      var chunk = chunks[c];
      if (
        !chunk
        || !chunk.dictionary
        || typeof chunk.dictionary.get !== 'function'
        || typeof chunk.dictionary.length !== 'number'
        || !isIntegerTypedArray(chunk.values)
        || chunk.values.length < chunk.length
        || !hasValidNullBitmap(chunk)
      ) {
        return null;
      }
      if (chunk.length > 0) {
        mergedChunks.push(chunk);
        running += chunk.length;
        chunkEnds.push(running);
        batchTotal += chunk.length;
      }
    }
    if (batchTotal !== batches[b].length) {
      return null;
    }
  }
  if (!mergedChunks.length || running !== totalLength) {
    return null;
  }
  return {
    data: mergedChunks,
    length: totalLength,
    get: function(idx) {
      if (idx < 0 || idx >= totalLength) return undefined;
      var lo = 0;
      var hi = chunkEnds.length - 1;
      while (lo < hi) {
        var mid = (lo + hi) >>> 1;
        if (idx < chunkEnds[mid]) hi = mid;
        else lo = mid + 1;
      }
      var targetChunk = mergedChunks[lo];
      var localIdx = lo === 0 ? idx : idx - chunkEnds[lo - 1];
      if (targetChunk.nullCount > 0) {
        var bitIdx = (typeof targetChunk.offset === 'number' ? targetChunk.offset : 0) + localIdx;
        if (!(targetChunk.nullBitmap[bitIdx >>> 3] & (1 << (bitIdx & 7)))) return null;
      }
      return targetChunk.dictionary.get(targetChunk.values[localIdx]);
    }
  };
}
function mergeProjectedBatches(batches) {
  if (!batches.length) {
    return null;
  }
  if (batches.length === 1) {
    return batches[0];
  }

  var fields = batches[0].fields.slice();
  var totalLength = 0;
  var columns = {};
  var mergedZeroCopy = new Uint8Array(fields.length);
  var copyCount = 0;

  for (var batchIndex = 0; batchIndex < batches.length; ++batchIndex) {
    totalLength += batches[batchIndex].length;
  }

  for (var fieldIndex = 0; fieldIndex < fields.length; ++fieldIndex) {
    var mergeField = fields[fieldIndex];
    var mergedDict = tryMergeArrowDictionaryColumn(batches, mergeField, totalLength);
    if (mergedDict) {
      columns[mergeField] = mergedDict;
      mergedZeroCopy[fieldIndex] = 1;
    } else {
      columns[mergeField] = allocateMergedColumnForBatches(batches, mergeField, totalLength);
      ++copyCount;
    }
  }

  if (copyCount > 0) {
    var offset = 0;
    for (batchIndex = 0; batchIndex < batches.length; ++batchIndex) {
      var batch = batches[batchIndex];
      for (fieldIndex = 0; fieldIndex < fields.length; ++fieldIndex) {
        if (mergedZeroCopy[fieldIndex]) continue;
        var field = fields[fieldIndex];
        copyColumnValues(columns[field], offset, batch.columns[field], batch.length);
      }
      offset += batch.length;
    }
  }

  return {
    columns: columns,
    fields: fields,
    length: totalLength
  };
}
function flushBufferedRuntimeBatches(bufferedBatches) {
  if (!runtime || !bufferedBatches.length) {
    return;
  }
  var merged = mergeProjectedBatches(bufferedBatches);
  runtime.appendColumns(merged.columns, {
    fields: merged.fields,
    length: merged.length
  });
  bufferedBatches.length = 0;
}
function normalizeTimestampValue(value) {
  if (typeof value === 'string') {
    var parsed = new Date(value).getTime();
    return Number.isFinite(parsed) ? parsed : 0;
  }
  if (value instanceof Date) {
    return value.getTime();
  }
  if (typeof value === 'number') {
    return value < 1e12 ? value * 1000 : value;
  }
  var numeric = Number(value);
  if (Number.isFinite(numeric)) {
    return numeric < 1e12 ? numeric * 1000 : numeric;
  }
  return 0;
}
function collectRowTransferables(obj) {
  var buffers = [];
  if (!obj || typeof obj !== 'object' || !obj.columns) return buffers;
  for (var field in obj.columns) {
    if (Object.prototype.hasOwnProperty.call(obj.columns, field)) {
      var col = obj.columns[field];
      if (ArrayBuffer.isView(col) && col.buffer) buffers.push(col.buffer);
    }
  }
  return buffers;
}
function collectResponseTransferables(payload) {
  if (!payload || typeof payload !== 'object') return [];
  var seen = [];
  var buffers = [];
  function add(obj) {
    var found = collectRowTransferables(obj);
    for (var i = 0; i < found.length; ++i) {
      if (seen.indexOf(found[i]) < 0) {
        seen.push(found[i]);
        buffers.push(found[i]);
      }
    }
  }
  add(payload);
  if (payload.rows) add(payload.rows);
  if (payload.rowSets) {
    for (var setId in payload.rowSets) {
      if (Object.prototype.hasOwnProperty.call(payload.rowSets, setId)) {
        add(payload.rowSets[setId]);
      }
    }
  }
  return buffers;
}
function respond(id, payload) {
  var transferables = collectResponseTransferables(payload);
  self.postMessage({ id: id, ok: true, payload: payload }, transferables);
}
function fail(id, error) {
  self.postMessage({ id: id, ok: false, error: {
    message: String(error && error.message || error),
    code: error && typeof error.code === 'string' ? error.code : null,
    status: error && typeof error.status === 'number' ? error.status : null,
    stack: error && error.stack ? String(error.stack) : null
  } });
}
function publish(eventType, payload) {
  self.postMessage({ eventType: eventType, payload: payload });
}
function getProjectionFieldName(projection, inputName) {
  return projection && projection.rename && projection.rename[inputName] || inputName;
}
function getProjectionTransform(projection, inputName, outputName) {
  if (!projection || !projection.transforms) {
    return null;
  }
  return projection.transforms[outputName] || projection.transforms[inputName] || null;
}
function normalizeNumericValue(value) {
  if (typeof value === 'bigint') {
    return Number(value);
  }
  var numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : 0;
}
// A yes/no field as the semantic layer answers it: 'true', 'false', or null for
// a missing value (never folded into false, as a numeric transform would).
function normalizeBooleanValue(value) {
  if (value == null) {
    return null;
  }
  if (value === true || value === 1 || value === 1n || value === 'true' || value === '1') {
    return 'true';
  }
  if (value === false || value === 0 || value === 0n || value === 'false' || value === '0') {
    return 'false';
  }
  return String(value);
}
function projectBatch(batch, projection) {
  var actualFields = getFieldNames(batch);
  var inputFields = projection && Array.isArray(projection.fields) && projection.fields.length
    ? projection.fields.slice()
    : actualFields.slice();
  var fieldIndexes = {};
  var projectedFields = [];
  var columns = {};
  var length = batch && typeof batch.numRows === 'number' ? batch.numRows : 0;

  for (var actualIndex = 0; actualIndex < actualFields.length; ++actualIndex) {
    fieldIndexes[actualFields[actualIndex]] = actualIndex;
  }
  if (projection && Array.isArray(projection.extraFields) && projection.extraFields.length) {
    for (var extraIndex = 0; extraIndex < projection.extraFields.length; ++extraIndex) {
      var extraField = projection.extraFields[extraIndex];
      if (inputFields.indexOf(extraField) < 0) {
        inputFields.push(extraField);
      }
    }
  }

  for (var fieldIndex = 0; fieldIndex < inputFields.length; ++fieldIndex) {
    var inputName = inputFields[fieldIndex];
    var outputName = getProjectionFieldName(projection, inputName);
    var inputIndex = Object.prototype.hasOwnProperty.call(fieldIndexes, inputName)
      ? fieldIndexes[inputName]
      : fieldIndex;
    var sourceColumn = getColumn(batch, inputName, inputIndex);
    var transform = getProjectionTransform(projection, inputName, outputName);

    if (!Object.prototype.hasOwnProperty.call(columns, outputName)) {
      projectedFields.push(outputName);
    }

    var sourceKind = resolveColumnAccessor(sourceColumn);

    if (transform === 'timestampMs') {
      var fastTs = extractArrowNumericChunks(sourceColumn, length, 'timestampMs');
      if (fastTs) {
        columns[outputName] = fastTs;
      } else {
        var values = new Float64Array(length);
        for (var rowIndex = 0; rowIndex < length; ++rowIndex) {
          values[rowIndex] = normalizeTimestampValue(sourceColumn == null ? undefined : getValueByKind(sourceColumn, rowIndex, sourceKind));
        }
        columns[outputName] = values;
      }
    } else if (transform === 'number') {
      var fastNum = extractArrowNumericChunks(sourceColumn, length, 'number');
      if (fastNum) {
        columns[outputName] = fastNum;
      } else {
        values = new Float64Array(length);
        for (rowIndex = 0; rowIndex < length; ++rowIndex) {
          values[rowIndex] = normalizeNumericValue(sourceColumn == null ? undefined : getValueByKind(sourceColumn, rowIndex, sourceKind));
        }
        columns[outputName] = values;
      }
    } else if (transform === 'boolean') {
      var fastBool = extractArrowBoolColumn(sourceColumn, length);
      if (fastBool) {
        columns[outputName] = fastBool;
      } else {
        values = new Array(length);
        for (rowIndex = 0; rowIndex < length; ++rowIndex) {
          values[rowIndex] = normalizeBooleanValue(sourceColumn == null ? undefined : getValueByKind(sourceColumn, rowIndex, sourceKind));
        }
        columns[outputName] = values;
      }
    } else if (transform === 'constantOne') {
      values = new Float64Array(length);
      values.fill(1);
      columns[outputName] = values;
    } else {
      var fastRaw = extractArrowNumericChunks(sourceColumn, length, 'raw');
      columns[outputName] = fastRaw || sourceColumn;
    }
  }

  return {
    columns: columns,
    fields: projectedFields,
    length: length
  };
}
function buildLookupKey(columns, keyFields, rowIndex) {
  if (keyFields.length === 1) {
    var value = getValue(columns[keyFields[0]], rowIndex);
    return value == null ? '' : String(value);
  }
  var parts = new Array(keyFields.length);
  for (var fieldIndex = 0; fieldIndex < keyFields.length; ++fieldIndex) {
    var value = getValue(columns[keyFields[fieldIndex]], rowIndex);
    parts[fieldIndex] = value == null ? '' : String(value);
  }
  return parts.join('|');
}
function buildLookupKeyResolved(columns, keyFields, keyKinds, rowIndex) {
  if (keyFields.length === 1) {
    var col = columns[keyFields[0]];
    var value = col == null ? undefined : getValueByKind(col, rowIndex, keyKinds[0]);
    return value == null ? '' : String(value);
  }
  var parts = new Array(keyFields.length);
  for (var fieldIndex = 0; fieldIndex < keyFields.length; ++fieldIndex) {
    var col = columns[keyFields[fieldIndex]];
    var value = col == null ? undefined : getValueByKind(col, rowIndex, keyKinds[fieldIndex]);
    parts[fieldIndex] = value == null ? '' : String(value);
  }
  return parts.join('|');
}
function createSourceProgress(source) {
  return {
    batchesLoaded: 0,
    bytesLoaded: 0,
    response: null,
    rowsLoaded: 0,
    status: 'idle',
    totalBytes: null
  };
}
function cloneSourceProgressMap(sources) {
  var clone = {};
  for (var sourceId in sources) {
    var source = sources[sourceId];
    clone[sourceId] = {
      batchesLoaded: source.batchesLoaded,
      bytesLoaded: source.bytesLoaded,
      response: source.response ? Object.assign({}, source.response) : null,
      rowsLoaded: source.rowsLoaded,
      status: source.status,
      totalBytes: source.totalBytes
    };
  }
  return clone;
}
async function readResponseErrorDetail(response) {
  if (!response || typeof response.text !== 'function') {
    return null;
  }

  try {
    var text = await response.text();
    if (!text) {
      return null;
    }
    try {
      var parsed = JSON.parse(text);
      return {
        message: parsed && (parsed.error || parsed.message) ? String(parsed.error || parsed.message) : text,
        code: parsed && typeof parsed.code === 'string' ? parsed.code : null
      };
    } catch (_) {
      return { message: text, code: null };
    }
  } catch (_) {
    return null;
  }
}
function releaseAbortControllers() {
  for (var controllerIndex = 0; controllerIndex < abortControllers.length; ++controllerIndex) {
    try {
      abortControllers[controllerIndex].abort();
    } catch (_) {}
  }
  abortControllers = [];
}
function ensureRuntimeFromColumns(batchSpec) {
  if (runtime) {
    return;
  }
  runtime = self.crossfilter.createDashboardRuntime({
    columnarOptions: {
      fields: batchSpec.fields,
      length: batchSpec.length
    },
    columns: batchSpec.columns,
    wasm: runtimeConfig.wasm,
    wasmThreshold: runtimeConfig.wasmThreshold,
    dimensions: runtimeConfig.dimensions,
    groups: runtimeConfig.groups,
    kpis: runtimeConfig.kpis
  });
  if (runtimeConfig.initialFilters) {
    runtime.updateFilters(runtimeConfig.initialFilters);
  }
}
function ensureEmptyRuntime() {
  if (runtime) {
    return;
  }
  runtime = self.crossfilter.createDashboardRuntime({
    records: [],
    wasm: runtimeConfig.wasm,
    wasmThreshold: runtimeConfig.wasmThreshold,
    dimensions: runtimeConfig.dimensions,
    groups: runtimeConfig.groups,
    kpis: runtimeConfig.kpis
  });
  if (runtimeConfig.initialFilters) {
    runtime.updateFilters(runtimeConfig.initialFilters);
  }
}
function progressPayload(status, extra) {
  var sources = progress && progress.sources ? progress.sources : {};
  var batchesLoaded = 0;
  var bytesLoaded = 0;
  var rowsLoaded = 0;
  var totalBytes = 0;
  var hasKnownTotals = true;
  var hasSources = false;
  var baseRuntimeInfo = self.crossfilter.runtimeInfo();
  var payload = {
    batchesLoaded: 0,
    bytesLoaded: 0,
    fetch: {
      bytesLoaded: 0,
      totalBytes: null,
      percent: null,
      complete: false
    },
    load: {
      batchesLoaded: 0,
      rowsLoaded: 0,
      complete: !!(progress && progress.ready)
    },
    rowsLoaded: 0,
    runtime: runtime ? runtime.runtimeInfo() : {
      active: 'js',
      lastError: baseRuntimeInfo.lastError,
      simdSupported: baseRuntimeInfo.simdSupported,
      wasmEnabled: runtimeConfig ? runtimeConfig.wasm !== false && runtimeConfig.wasm !== 'off' : baseRuntimeInfo.wasmEnabled,
      wasmMode: runtimeConfig
        ? (runtimeConfig.wasm === false || runtimeConfig.wasm === 'off' ? 'off' : (runtimeConfig.wasm === true || runtimeConfig.wasm === 'on' ? 'on' : 'auto'))
        : baseRuntimeInfo.wasmMode,
      wasmSupported: baseRuntimeInfo.wasmSupported,
      wasmThreshold: runtimeConfig && typeof runtimeConfig.wasmThreshold === 'number'
        ? Math.floor(runtimeConfig.wasmThreshold)
        : baseRuntimeInfo.wasmThreshold
    },
    sources: cloneSourceProgressMap(sources),
    status: status,
    totalBytes: null
  };

  for (var sourceId in sources) {
    var source = sources[sourceId];
    hasSources = true;
    batchesLoaded += source.batchesLoaded || 0;
    bytesLoaded += source.bytesLoaded || 0;
    rowsLoaded += source.rowsLoaded || 0;
    if (source.totalBytes == null) {
      hasKnownTotals = false;
    } else {
      totalBytes += source.totalBytes;
    }
  }

  payload.batchesLoaded = batchesLoaded;
  payload.bytesLoaded = bytesLoaded;
  payload.rowsLoaded = rowsLoaded;
  payload.load = {
    batchesLoaded: batchesLoaded,
    rowsLoaded: rowsLoaded,
    complete: !!(progress && progress.ready)
  };
  payload.totalBytes = hasSources && hasKnownTotals ? totalBytes : null;
  payload.fetch = {
    bytesLoaded: bytesLoaded,
    totalBytes: payload.totalBytes,
    percent: payload.totalBytes > 0 ? Math.min(1, bytesLoaded / payload.totalBytes) : null,
    complete: status === 'ready' || status === 'aborted' || status === 'error' || (payload.totalBytes != null && bytesLoaded >= payload.totalBytes)
  };

  if (extra) {
    for (var key in extra) {
      payload[key] = extra[key];
    }
  }

  return payload;
}
function publishProgress(status, force, extra) {
  var now = Date.now();
  if (!force && progress && progress.progressThrottleMs > 0 && now - progressTimer < progress.progressThrottleMs) {
    return;
  }
  progressTimer = now;
  publish('progress', progressPayload(status, extra));
}
function reserveInput(kind, amount) {
  if (!Number.isSafeInteger(amount) || amount < 0) throw new Error('Invalid input ' + kind + ' count.');
  var limit = runtimeConfig[kind === 'rows' ? 'maxRows' : 'maxBytes'];
  var key = kind === 'rows' ? 'inputRows' : 'inputBytes';
  var next = runtimeConfig[key] + amount;
  if (limit != null && next > limit) {
    throw Object.assign(new Error('Dashboard input ' + kind + ' budget exceeded (' + next + ' > ' + limit + ').'), {
      code: kind === 'rows' ? 'dashboard_input_rows_exceeded' : 'dashboard_input_bytes_exceeded',
      status: 413
    });
  }
  runtimeConfig[key] = next;
}
async function* responseChunks(sourceId, response) {
  var sourceProgress = progress.sources[sourceId];
  if (!response.body || typeof response.body.getReader !== 'function') {
    if (runtimeConfig.maxBytes != null) throw new Error('Byte-bounded loading requires a readable response body.');
    var buffer = await response.arrayBuffer();
    reserveInput('bytes', buffer.byteLength);
    sourceProgress.bytesLoaded = buffer.byteLength;
    sourceProgress.status = 'downloading';
    publishProgress('downloading', true);
    yield new Uint8Array(buffer);
    return;
  }
  var reader = response.body.getReader();
  try {
    while (true) {
      var chunk = await reader.read();
      if (chunk.done) {
        return;
      }
      var value = chunk.value;
      reserveInput('bytes', value.byteLength || value.length || 0);
      sourceProgress.bytesLoaded += value.byteLength || value.length || 0;
      sourceProgress.status = 'downloading';
      publishProgress('downloading', false);
      yield value;
    }
  } catch (error) {
    if (reader.cancel) await reader.cancel(error).catch(function() {});
    throw error;
  } finally {
    if (reader.releaseLock) reader.releaseLock();
  }
}
// Issues a source's request. Called for every URL source as streaming starts, before the
// libraries load, so the data is on its way while the import blocks. Nothing else moves:
// progress events and reading the response stay where they were, in getSourceInput.
function requestSource(source) {
  var controller = typeof AbortController === 'function' ? new AbortController() : null;
  var fetchInit = source.dataFetchInit || {};
  if (controller) {
    fetchInit = Object.assign({}, fetchInit, { signal: controller.signal });
    abortControllers.push(controller);
  }
  var response = sourceResponses[source.id] = fetch(source.dataUrl, fetchInit);
  // A failure before getSourceInput awaits it is getSourceInput's to report, not an unhandled rejection.
  response.catch(function() {});
  return response;
}
async function getSourceInput(source) {
  var sourceProgress = progress.sources[source.id];
  if (source.dataUrl) {
    sourceProgress.status = 'requesting';
    publishProgress('starting', true);
    var response = await (sourceResponses[source.id] || requestSource(source));
    if (!response.ok) {
      var responseErrorDetail = await readResponseErrorDetail(response);
      var responseError = new Error('Failed to fetch Arrow stream for ' + source.id + ': ' + response.status + ' ' + response.statusText + (responseErrorDetail ? ' — ' + responseErrorDetail.message : ''));
      responseError.status = response.status;
      responseError.code = responseErrorDetail ? responseErrorDetail.code : null;
      throw responseError;
    }
    var headerValue = response.headers && response.headers.get ? response.headers.get('content-length') : null;
    sourceProgress.response = response.headers && response.headers.get ? {
      arrowFieldMapping: response.headers.get('x-synmetrix-arrow-field-mapping') || null,
      arrowFieldMappingEncoding: response.headers.get('x-synmetrix-arrow-field-mapping-encoding') || null,
      contentDisposition: response.headers.get('content-disposition') || null,
      contentType: response.headers.get('content-type') || null
    } : null;
    sourceProgress.totalBytes = headerValue == null ? null : Number(headerValue);
    sourceProgress.status = 'downloading';
    publishProgress('downloading', true);
    return responseChunks(source.id, response);
  }
  sourceProgress.totalBytes = source.arrowBuffer.byteLength || null;
  reserveInput('bytes', source.arrowBuffer.byteLength);
  sourceProgress.bytesLoaded = sourceProgress.totalBytes || 0;
  sourceProgress.status = 'downloading';
  publishProgress('downloading', true);
  return new Uint8Array(source.arrowBuffer);
}
async function maybePublishSnapshot(force) {
  if (!progress || !progress.emitSnapshots || !runtime) {
    return;
  }
  var now = Date.now();
  if (!force && progress.snapshotThrottleMs > 0 && now - snapshotTimer < progress.snapshotThrottleMs) {
    return;
  }
  snapshotTimer = now;
  publish('snapshot', {
    progress: progressPayload(progress.ready ? 'ready' : 'streaming'),
    snapshot: runtime.snapshot(null, runtimeConfig && runtimeConfig.snapshotGroups ? { groups: runtimeConfig.snapshotGroups } : null)
  });
}
async function streamBaseSourceIntoRuntime(source) {
  var arrow = self.Arrow;
  var RecordBatchReader = getRecordBatchReader(arrow);
  var sourceProgress = progress.sources[source.id];
  var reader = await RecordBatchReader.from(await getSourceInput(source));
  var bufferedBatches = [];
  var bufferedRows = 0;

  for await (var batch of reader) {
    reserveInput('rows', batch.numRows);
    var projected = projectBatch(batch, source.projection);
    if (!runtime) {
      ensureRuntimeFromColumns(projected);
    } else {
      bufferedBatches.push(projected);
      bufferedRows += projected.length;
      if (bufferedRows >= runtimeConfig.batchCoalesceRows) {
        flushBufferedRuntimeBatches(bufferedBatches);
        bufferedRows = 0;
      }
    }
    sourceProgress.batchesLoaded += 1;
    sourceProgress.rowsLoaded += projected.length;
    sourceProgress.status = 'streaming';
    publishProgress('streaming', false);
    if (progress.emitSnapshots && bufferedBatches.length) {
      var shouldFlushForSnapshot = progress.snapshotThrottleMs <= 0 || Date.now() - snapshotTimer >= progress.snapshotThrottleMs;
      if (shouldFlushForSnapshot) {
        flushBufferedRuntimeBatches(bufferedBatches);
        bufferedRows = 0;
      }
    }
    await maybePublishSnapshot(false);
  }

  if (bufferedBatches.length) {
    flushBufferedRuntimeBatches(bufferedBatches);
  }

  sourceProgress.status = 'ready';
  publishProgress('streaming', true);
}
async function loadProjectedBatchesFromSource(source) {
  var arrow = self.Arrow;
  var RecordBatchReader = getRecordBatchReader(arrow);
  var sourceProgress = progress.sources[source.id];
  var reader = await RecordBatchReader.from(await getSourceInput(source));
  var batches = [];
  var fields = [];
  var rowCount = 0;

  for await (var batch of reader) {
    reserveInput('rows', batch.numRows);
    var projected = projectBatch(batch, source.projection);
    batches.push(projected);
    if (!fields.length) {
      fields = projected.fields.slice();
    }
    rowCount += projected.length;
    sourceProgress.batchesLoaded += 1;
    sourceProgress.rowsLoaded += projected.length;
    sourceProgress.status = 'streaming';
    publishProgress('streaming', false);
  }

  sourceProgress.status = 'ready';
  publishProgress('streaming', true);
  return {
    batches: batches,
    fields: fields,
    rowCount: rowCount,
    sourceId: source.id
  };
}
function resolveArrowDictForLookup(column, length) {
  if (!column || !Array.isArray(column.data) || !column.data.length) return null;
  var chunks = column.data;
  var total = 0;
  for (var c = 0; c < chunks.length; ++c) {
    var ch = chunks[c];
    if (!ch || !ch.dictionary || typeof ch.dictionary.get !== 'function' || !ArrayBuffer.isView(ch.values) || ch.values.length < ch.length || !hasValidNullBitmap(ch)) {
      return null;
    }
    total += ch.length;
  }
  return total === length ? chunks : null;
}
async function buildLookupIndexFromSource(source) {
  var arrow = self.Arrow;
  var RecordBatchReader = getRecordBatchReader(arrow);
  var sourceProgress = progress.sources[source.id];
  var reader = await RecordBatchReader.from(await getSourceInput(source));
  var index = new Map();
  var keyFields = source.lookup.keyFields;
  var singleKey = keyFields.length === 1;
  var valueFields = source.lookup.valueFields.slice();
  var valueCount = valueFields.length;
  var valueKinds = new Array(valueCount);

  for await (var batch of reader) {
    reserveInput('rows', batch.numRows);
    var projected = projectBatch(batch, source.projection);
    var keyKinds = new Array(keyFields.length);
    var keyCols = new Array(keyFields.length);
    for (var ki = 0; ki < keyFields.length; ++ki) {
      keyCols[ki] = projected.columns[keyFields[ki]];
      keyKinds[ki] = resolveColumnAccessor(keyCols[ki]);
    }
    var valKinds = new Array(valueCount);
    var valCols = new Array(valueCount);
    for (var vi = 0; vi < valueCount; ++vi) {
      valCols[vi] = projected.columns[valueFields[vi]];
      valKinds[vi] = resolveColumnAccessor(valCols[vi]);
    }

    var singleKeyCol = singleKey ? keyCols[0] : null;
    var singleKeyKind = singleKey ? keyKinds[0] : null;
    for (var rowIndex = 0; rowIndex < projected.length; ++rowIndex) {
      var key;
      if (singleKey) {
        var rawK = singleKeyCol == null ? undefined : getValueByKind(singleKeyCol, rowIndex, singleKeyKind);
        key = rawK == null ? '' : (typeof rawK === 'string' ? rawK : String(rawK));
      } else {
        key = buildLookupKeyResolved(projected.columns, keyFields, keyKinds, rowIndex);
      }
      if (index.has(key)) {
        continue;
      }
      var values = new Array(valueCount);
      for (var valueIndex = 0; valueIndex < valueCount; ++valueIndex) {
        var valCol = valCols[valueIndex];
        var fieldValue = valCol == null ? undefined : getValueByKind(valCol, rowIndex, valKinds[valueIndex]);
        values[valueIndex] = fieldValue;
        if (valueKinds[valueIndex] !== 'generic' && typeof fieldValue === 'number' && Number.isFinite(fieldValue)) {
          valueKinds[valueIndex] = 'number';
        } else if (fieldValue != null && (typeof fieldValue !== 'number' || !Number.isFinite(fieldValue))) {
          valueKinds[valueIndex] = 'generic';
        }
      }
      index.set(key, values);
    }

    sourceProgress.batchesLoaded += 1;
    sourceProgress.rowsLoaded += projected.length;
    sourceProgress.status = 'streaming';
    publishProgress('streaming', false);
  }

  sourceProgress.status = 'ready';
  publishProgress('streaming', true);
  return {
    id: source.id,
    index: index,
    keyFields: keyFields.slice(),
    valueFields: valueFields,
    valueKinds: valueKinds.map(function(kind) {
      return kind === 'number' ? 'number' : 'generic';
    })
  };
}
function allocateLookupColumn(length, kind) {
  if (kind === 'number') {
    var numeric = new Float64Array(length);
    numeric.fill(NaN);
    return numeric;
  }
  return new Array(length);
}
function applyLookupIndexes(baseBatches, lookupResults) {
  for (var batchIndex = 0; batchIndex < baseBatches.length; ++batchIndex) {
    var batch = baseBatches[batchIndex];

    for (var lookupIndex = 0; lookupIndex < lookupResults.length; ++lookupIndex) {
      var lookup = lookupResults[lookupIndex];
      var valueCount = lookup.valueFields.length;
      var targetCols = new Array(valueCount);

      for (var valueFieldIndex = 0; valueFieldIndex < valueCount; ++valueFieldIndex) {
        var valueField = lookup.valueFields[valueFieldIndex];
        targetCols[valueFieldIndex] = allocateLookupColumn(batch.length, lookup.valueKinds[valueFieldIndex]);
        if (batch.fields.indexOf(valueField) < 0) {
          batch.fields.push(valueField);
        }
      }

      var lookupIndexMap = lookup.index;
      var singleKey = lookup.keyFields.length === 1;
      var keyCol0 = singleKey ? batch.columns[lookup.keyFields[0]] : null;
      var dictChunks = singleKey ? resolveArrowDictForLookup(keyCol0, batch.length) : null;
      var rowIndex, fieldIndex, values;

      if (dictChunks) {
        var nullHit = lookupIndexMap.get('');
        var outRow = 0;
        for (var ci = 0; ci < dictChunks.length; ++ci) {
          var ch = dictChunks[ci];
          var dict = ch.dictionary;
          var dictLen = dict.length;
          var dictHits = new Array(dictLen);
          for (var di = 0; di < dictLen; ++di) {
            var dk = dict.get(di);
            dictHits[di] = lookupIndexMap.get(dk == null ? '' : (typeof dk === 'string' ? dk : String(dk)));
          }
          var indices = ch.values;
          var chLen = ch.length;
          var nullBitmap = ch.nullCount > 0 ? ch.nullBitmap : null;
          var chOff = typeof ch.offset === 'number' ? ch.offset : 0;
          if (!nullBitmap) {
            for (var j = 0; j < chLen; ++j) {
              values = dictHits[indices[j]];
              if (values) {
                for (fieldIndex = 0; fieldIndex < valueCount; ++fieldIndex) {
                  targetCols[fieldIndex][outRow] = values[fieldIndex];
                }
              }
              ++outRow;
            }
          } else {
            for (var j2 = 0; j2 < chLen; ++j2) {
              var bIdx = chOff + j2;
              values = (nullBitmap[bIdx >>> 3] & (1 << (bIdx & 7))) ? dictHits[indices[j2]] : nullHit;
              if (values) {
                for (fieldIndex = 0; fieldIndex < valueCount; ++fieldIndex) {
                  targetCols[fieldIndex][outRow] = values[fieldIndex];
                }
              }
              ++outRow;
            }
          }
        }
      } else if (singleKey) {
        var keyKind0 = resolveColumnAccessor(keyCol0);
        for (rowIndex = 0; rowIndex < batch.length; ++rowIndex) {
          var rawKey = keyCol0 == null ? undefined : getValueByKind(keyCol0, rowIndex, keyKind0);
          var keyStr = rawKey == null ? '' : (typeof rawKey === 'string' ? rawKey : String(rawKey));
          values = lookupIndexMap.get(keyStr);
          if (!values) continue;
          for (fieldIndex = 0; fieldIndex < valueCount; ++fieldIndex) {
            targetCols[fieldIndex][rowIndex] = values[fieldIndex];
          }
        }
      } else {
        var lookupKeyKinds = new Array(lookup.keyFields.length);
        for (var ki = 0; ki < lookup.keyFields.length; ++ki) {
          lookupKeyKinds[ki] = resolveColumnAccessor(batch.columns[lookup.keyFields[ki]]);
        }
        for (rowIndex = 0; rowIndex < batch.length; ++rowIndex) {
          values = lookupIndexMap.get(buildLookupKeyResolved(batch.columns, lookup.keyFields, lookupKeyKinds, rowIndex));
          if (!values) continue;
          for (fieldIndex = 0; fieldIndex < valueCount; ++fieldIndex) {
            targetCols[fieldIndex][rowIndex] = values[fieldIndex];
          }
        }
      }

      for (fieldIndex = 0; fieldIndex < valueCount; ++fieldIndex) {
        batch.columns[lookup.valueFields[fieldIndex]] = targetCols[fieldIndex];
      }
    }
  }
}
function buildRuntimeFromBatches(batches) {
  if (!batches.length) {
    ensureEmptyRuntime();
    return;
  }

  ensureRuntimeFromColumns(batches[0]);
  if (batches.length === 1) {
    return;
  }

  var bufferedBatches = [];
  var bufferedRows = 0;

  for (var batchIndex = 1; batchIndex < batches.length; ++batchIndex) {
    bufferedBatches.push(batches[batchIndex]);
    bufferedRows += batches[batchIndex].length;
    if (bufferedRows >= runtimeConfig.batchCoalesceRows) {
      flushBufferedRuntimeBatches(bufferedBatches);
      bufferedRows = 0;
    }
  }

  if (bufferedBatches.length) {
    flushBufferedRuntimeBatches(bufferedBatches);
  }
}
async function startStreaming(payload) {
  var sources = payload.sources && payload.sources.length
    ? payload.sources.slice()
    : [{
        arrowBuffer: payload.arrowBuffer || null,
        dataFetchInit: payload.dataFetchInit || null,
        dataUrl: payload.dataUrl || null,
        id: 'source_0',
        lookup: null,
        projection: null,
        role: 'base'
      }];

  abortControllers = [];
  sourceResponses = Object.create(null);
  for (var requestIndex = 0; requestIndex < sources.length; ++requestIndex) {
    if (sources[requestIndex].dataUrl) requestSource(sources[requestIndex]);
  }

  try {
    ensureRuntimeScripts();
    var RecordBatchReader = getRecordBatchReader(self.Arrow);
    if (!RecordBatchReader || !RecordBatchReader.from) {
      throw new Error('Apache Arrow RecordBatchReader is not available in the worker.');
    }
  } catch (error) {
    // The libraries are missing or unusable, so there is no runtime info to report progress
    // with: abort what was asked for and say why. The caller does not await this function, so
    // a throw from here would reach no one.
    releaseAbortControllers();
    publish('error', { message: String(error && error.message || error), code: null, status: null, stack: error && error.stack ? String(error.stack) : null });
    return;
  }

  progress = {
    emitSnapshots: payload.emitSnapshots === true,
    progressThrottleMs: typeof payload.progressThrottleMs === 'number' ? payload.progressThrottleMs : 100,
    ready: false,
    snapshotThrottleMs: typeof payload.snapshotThrottleMs === 'number' ? payload.snapshotThrottleMs : 250,
    sources: {}
  };

  progressTimer = 0;
  snapshotTimer = 0;

  for (var sourceIndex = 0; sourceIndex < sources.length; ++sourceIndex) {
    progress.sources[sources[sourceIndex].id] = createSourceProgress(sources[sourceIndex]);
  }

  publishProgress('starting', true);

  try {
    if (sources.length === 1 && sources[0].role === 'base') {
      await streamBaseSourceIntoRuntime(sources[0]);
    } else {
      var baseSource = null;
      var lookupSources = [];

      for (sourceIndex = 0; sourceIndex < sources.length; ++sourceIndex) {
        if (sources[sourceIndex].role === 'base') {
          baseSource = sources[sourceIndex];
        } else {
          lookupSources.push(sources[sourceIndex]);
        }
      }

      var results = await Promise.all([loadProjectedBatchesFromSource(baseSource)].concat(lookupSources.map(function(source) {
        return buildLookupIndexFromSource(source);
      })));
      var baseResult = results[0];
      var lookupResults = results.slice(1);

      publishProgress('joining', true);
      applyLookupIndexes(baseResult.batches, lookupResults);
      publishProgress('building', true);
      buildRuntimeFromBatches(baseResult.batches);
    }

    ensureEmptyRuntime();
    progress.ready = true;
    publishProgress('ready', true);
    await maybePublishSnapshot(true);
    publish('ready', progressPayload('ready'));
  } catch (error) {
    releaseAbortControllers();
    if (runtime) runtime.dispose();
    runtime = null;
    if (error && error.name === 'AbortError') {
      publishProgress('aborted', true);
      return;
    }
    publish('error', Object.assign(progressPayload('error'), {
      message: String(error && error.message || error),
      code: error && typeof error.code === 'string' ? error.code : null,
      status: error && typeof error.status === 'number' ? error.status : null,
      stack: error && error.stack ? String(error.stack) : null
    }));
  }
}
self.onmessage = async function(event) {
  var message = event.data || {};
  var id = message.id;
  try {
    if (message.type !== 'initStreaming' && message.type !== 'dispose') {
      if (!runtime) throw new Error('Streaming dashboard worker is not initialized.');
    }
    switch (message.type) {
      case 'initStreaming': {
        runtimeConfig = {
          maxRows: message.payload.maxRows,
          maxBytes: message.payload.maxBytes,
          inputRows: 0,
          inputBytes: 0,
          batchCoalesceRows: typeof message.payload.batchCoalesceRows === 'number' && message.payload.batchCoalesceRows > 0
            ? Math.floor(message.payload.batchCoalesceRows)
            : 65536,
          wasm: message.payload.wasm,
          wasmThreshold: message.payload.wasmThreshold,
          dimensions: message.payload.dimensions,
          groups: message.payload.groups,
          kpis: message.payload.kpis,
          initialFilters: message.payload.initialFilters || null,
          snapshotGroups: message.payload.snapshotGroups || null
        };
        runtime = null;
        startStreaming(message.payload);
        respond(id, { runtime: null });
        return;
      }
      case 'snapshot':
        respond(id, runtime.snapshot(message.payload.filters, message.payload.options || null));
        return;
      case 'groups':
        respond(id, runtime.groups(message.payload.request));
        return;
      case 'bounds':
        respond(id, runtime.bounds(message.payload.request));
        return;
      case 'query':
        respond(id, runtime.query(message.payload.request));
        return;
      case 'append':
        respond(id, runtime.append(message.payload.records || []));
        return;
      case 'updateFilters':
        respond(id, runtime.updateFilters(message.payload.filters));
        return;
      case 'createGroup':
        respond(id, runtime.createGroup(message.payload.spec));
        return;
      case 'disposeGroup':
        respond(id, runtime.disposeGroup(message.payload.id));
        return;
      case 'rows':
        respond(id, runtime.rows(message.payload.query));
        return;
      case 'rowSets':
        respond(id, runtime.rowSets(message.payload.request));
        return;
      case 'removeFiltered':
        respond(id, runtime.removeFiltered(message.payload.selection));
        return;
      case 'reset':
        respond(id, runtime.reset());
        return;
      case 'runtimeInfo':
        respond(id, runtime.runtimeInfo());
        return;
      case 'dispose':
        releaseAbortControllers();
        if (runtime) {
          runtime.dispose();
          runtime = null;
        }
        runtimeConfig = null;
        respond(id, null);
        self.close();
        return;
      default:
        throw new Error('Unknown streaming dashboard worker message: ' + message.type);
    }
  } catch (error) {
    fail(id, error);
  }
};
`;
  }

  function createStreamingDashboardWorker(options) {
    options = options || {};
    for (var limitName of ['maxRows', 'maxBytes']) {
      if (options[limitName] != null && (!Number.isSafeInteger(options[limitName]) || options[limitName] < 1)) {
        throw new Error(limitName + ' must be a positive safe integer.');
      }
    }

    var hasSources = Array.isArray(options.sources) && options.sources.length > 0;
    var modeCount = (options.arrowBuffer ? 1 : 0) + (options.dataUrl ? 1 : 0) + (hasSources ? 1 : 0);

    if (modeCount !== 1) {
      throw new Error("createStreamingDashboardWorker expects exactly one of `arrowBuffer`, `dataUrl` or `sources`.");
    }

    var workerFactory = options.workerFactory,
        workerUrl = null;

    if (!workerFactory) {
      if (typeof Worker === "undefined") {
        throw new Error("Workers are not available in this environment.");
      }
      if (!options.crossfilterUrl || !(options.arrowRuntimeUrl || options.arrowUrl)) {
        throw new Error("createStreamingDashboardWorker requires `crossfilterUrl` and `arrowRuntimeUrl` unless `workerFactory` is provided.");
      }

      var resolvedCrossfilterUrl = resolveAssetUrl(options.crossfilterUrl),
          resolvedArrowUrl = resolveAssetUrl(options.arrowRuntimeUrl || options.arrowUrl);

      workerFactory = function() {
        workerUrl = URL.createObjectURL(new Blob([
          createWorkerSource(resolvedCrossfilterUrl, resolvedArrowUrl)
        ], { type: "text/javascript" }));
        return new Worker(workerUrl);
      };
    }

    var worker = workerFactory();
    var nextId = 1;
    var pending = new Map();
    var listeners = {
      error: new Set(),
      progress: new Set(),
      ready: new Set(),
      snapshot: new Set()
    };
    var latestEvents = Object.create(null);
    var disposed = false;
    var readyResolve;
    var readyReject;
    var ready = new Promise(function(resolve, reject) {
      readyResolve = resolve;
      readyReject = reject;
    });

    function cleanupWorker() {
      if (workerUrl) {
        URL.revokeObjectURL(workerUrl);
        workerUrl = null;
      }
    }

    function rejectPending(error) {
      pending.forEach(function(entry) {
        entry.reject(error);
      });
      pending.clear();
    }

    function emit(eventType, payload) {
      latestEvents[eventType] = payload;
      listeners[eventType].forEach(function(listener) {
        listener(payload);
      });
    }

    function call(type, payload, transfer) {
      if (disposed) {
        return Promise.reject(new Error("Streaming dashboard worker has already been disposed."));
      }

      var id = nextId++;
      return new Promise(function(resolve, reject) {
        pending.set(id, { resolve: resolve, reject: reject });
        worker.postMessage({
          id: id,
          payload: payload || null,
          type: type
        }, transfer || []);
      });
    }

    worker.addEventListener("message", function(event) {
      var message = event.data || {};

      if (message.eventType) {
        emit(message.eventType, message.payload);
        if (message.eventType === "ready") {
          readyResolve(message.payload);
        } else if (message.eventType === "error") {
          readyReject(Object.assign(new Error(message.payload && message.payload.message || "Streaming dashboard worker failed."), {
            code: message.payload && message.payload.code,
            status: message.payload && message.payload.status
          }));
        }
        return;
      }

      var entry = pending.get(message.id);
      if (!entry) {
        return;
      }

      pending.delete(message.id);

      if (message.ok) {
        entry.resolve(message.payload);
        return;
      }

      var error = new Error(message.error && message.error.message || "Streaming dashboard worker request failed.");
      error.code = message.error && message.error.code;
      error.status = message.error && message.error.status;
      if (message.error && message.error.stack) {
        error.stack = message.error.stack;
      }
      entry.reject(error);
    });

    worker.addEventListener("error", function(event) {
      var error = event.error || new Error(event.message || "Streaming dashboard worker failed.");
      rejectPending(error);
      readyReject(error);
      cleanupWorker();
    });

    var transfer = [];
    var sources = resolveStreamingSources(options, transfer);
    var payload = {
      dataFetchInit: options.dataFetchInit || null,
      dataUrl: sources ? null : options.dataUrl ? resolveAssetUrl(options.dataUrl) : null,
      dimensions: options.dimensions || [],
      emitSnapshots: options.emitSnapshots === true,
      groups: options.groups || [],
      initialFilters: options.initialFilters || null,
      kpis: options.kpis || [],
      progressThrottleMs: options.progressThrottleMs,
      snapshotGroups: options.snapshotGroups || null,
      snapshotThrottleMs: options.snapshotThrottleMs,
      sources: sources,
      batchCoalesceRows: options.batchCoalesceRows,
      maxRows: options.maxRows,
      maxBytes: options.maxBytes,
      wasm: options.wasm === undefined ? 'auto' : options.wasm,
      wasmThreshold: options.wasmThreshold
    };

    if (!sources && options.arrowBuffer) {
      payload.arrowBuffer = resolveArrowBuffer(options.arrowBuffer);
      transfer.push(payload.arrowBuffer);
    }

    return call("initStreaming", payload, transfer).then(function(initPayload) {
      return {
        append: function(records) {
          return call('append', { records: records || [] });
        },
        bounds: function(request) {
          return call("bounds", { request: request || null });
        },
        dispose: function() {
          if (disposed) {
            return Promise.resolve();
          }
          return call("dispose").catch(function(error) {
            worker.terminate();
            cleanupWorker();
            throw error;
          }).finally(function() {
            disposed = true;
            worker.terminate();
            cleanupWorker();
          });
        },
        on: function(eventType, listener) {
          if (!listeners[eventType]) {
            throw new Error("Unsupported streaming dashboard event: " + eventType);
          }
          listeners[eventType].add(listener);
          if (Object.prototype.hasOwnProperty.call(latestEvents, eventType)) {
            listener(latestEvents[eventType]);
          }
          return function() {
            listeners[eventType].delete(listener);
          };
        },
        ready: ready,
        query: function(request) {
          return call('query', { request: request || null });
        },
        groups: function(request) {
          return call("groups", { request: request || null });
        },
        removeFiltered: function(selection) {
          return call('removeFiltered', { selection: selection || 'included' });
        },
        reset: function() {
          return call("reset");
        },
        runtimeInfo: function() {
          return call("runtimeInfo");
        },
        snapshot: function(filters, options) {
          return call("snapshot", {
            filters: filters || null,
            options: options || null
          });
        },
        rows: function(query) {
          return call("rows", { query: query || null });
        },
        rowSets: function(request) {
          return call("rowSets", { request: request || null });
        },
        updateFilters: function(filters) {
          return call("updateFilters", { filters: filters || null });
        },
        createGroup: function(spec) {
          return call("createGroup", { spec: spec });
        },
        disposeGroup: function(groupId) {
          return call("disposeGroup", { id: groupId });
        },
        workerRuntime: initPayload.runtime
      };
    }).catch(function(error) {
      disposed = true;
      worker.terminate();
      cleanupWorker();
      throw error;
    });
  }

  // constants
  var REMOVED_INDEX = -1;
  var _numHashF64 = new Float64Array(1);
  var _numHashU32 = new Uint32Array(_numHashF64.buffer);
  var EMPTY_ARRAY = [];
  var utf8FatalDecoder = typeof TextDecoder === 'function' ? new TextDecoder('utf-8', { fatal: true }) : null;
  var utf8Decoder = typeof TextDecoder === 'function' ? new TextDecoder('utf-8') : null;

  function numericHash(value) {
    // Aligned timestamps often have identical low bits.
    _numHashF64[0] = value;
    return Math.imul(_numHashU32[0] ^ _numHashU32[1], 2654435761) >>> 16;
  }

  crossfilter.heap = h$1;
  crossfilter.heapselect = h;
  crossfilter.bisect = bisect;
  crossfilter.permute = permute;
  crossfilter.rowsFromColumns = rowsFromColumns;
  crossfilter.fromColumns = function(columns, options) {
    return crossfilter(rowsFromColumns(columns, options));
  };
  crossfilter.rowsFromArrowTable = rowsFromArrowTable;
  crossfilter.fromArrowTable = function(table, options) {
    return crossfilter(rowsFromArrowTable(table, options));
  };
  crossfilter.configureRuntime = configureWasmRuntime;
  crossfilter.runtimeInfo = getWasmRuntimeInfo;
  crossfilter.createDashboardRuntime = function(options) {
    return createDashboardRuntime(crossfilter, options);
  };
  crossfilter.createDashboardWorker = function(options) {
    return createDashboardWorker(options);
  };
  crossfilter.createStreamingDashboardWorker = function(options) {
    return createStreamingDashboardWorker(options);
  };
  // Match simple property access patterns in function source:
  //   d => d.prop, (d) => d['prop'], function(d) { return d.prop; }
  var re_arrowAccessor = /^\(?(\w+)\)?\s*=>\s*\1(?:\.(\w+)|\[['"]([^'"]+)['"]\])\s*$/;
  var re_functionAccessor = /^function\s*\w*\s*\(\s*(\w+)\s*\)\s*\{\s*return\s+\1(?:\.(\w+)|\[['"]([^'"]+)['"]\])\s*;?\s*\}$/;

  function tryExtractAccessorPath(fn) {
    try {
      var source = fn.toString().trim();
      var match = re_arrowAccessor.exec(source) || re_functionAccessor.exec(source);
      return match ? (match[2] || match[3]) : null;
    } catch (e) {
      return null;
    }
  }

  function crossfilter() {
    var runtimeController = createWasmRuntimeController();
    var crossfilter = {
      add: add,
      allFilteredIndexes: allFilteredIndexes,
      batch: batch,
      remove: removeData,
      dimension: dimension,
      getFieldValue: getFieldValue,
      groupAll: groupAll,
      size: size,
      all: all,
      allFiltered: allFiltered,
      onChange: onChange,
      isElementFiltered: isElementFiltered,
      takeColumns: takeColumns,
      configureRuntime: function(options) {
        invalidateBrushState();
        return runtimeController.configureRuntime(options, n);
      },
      _disposeWasm: function() {
        invalidateBrushState();
        var wasmD = getExistingWasmEngine();
        if (wasmD) {
          if (activeRowsHandle) { wasmD.freeHandle(activeRowsHandle); activeRowsHandle = null; }
          if (excludedRowsHandle) { wasmD.freeHandle(excludedRowsHandle); excludedRowsHandle = null; }
          if (dimActiveRowsHandle) { wasmD.freeHandle(dimActiveRowsHandle); dimActiveRowsHandle = null; }
          for (var nf in numericColumns) {
            var ne = numericColumns[nf];
            if (ne._wasmHandle) { wasmD.freeHandle(ne._wasmHandle); ne._wasmHandle = null; }
            if (ne._wasmMirror) { wasmD.freeHandle(ne._wasmMirror); ne._wasmMirror = null; }
          }
          for (var sf in splitColumns) {
            var se = splitColumns[sf];
            if (se._wasmHandle) { wasmD.freeHandle(se._wasmHandle); se._wasmHandle = null; }
            if (se._wasmMirror) { wasmD.freeHandle(se._wasmMirror); se._wasmMirror = null; }
          }
        }
      },
      runtimeInfo: function() {
        return runtimeController.runtimeInfo(n);
      },
      _filteredCount: filteredCount,
      _filteredIndexesSlice: filteredIndexesSlice,
      _flushGroups: flushGroups,
      _materializeRowsByIndex: materializeRowsByIndex,
      _withTransientFilters: withTransientFilters
    };

    function getActiveWasmEngine() {
      return runtimeController.getSimdEngine(n);
    }

    function getExistingWasmEngine() {
      return runtimeController.getExistingSimdEngine();
    }

    var data = [], // the records
        n = 0, // the number of records; data.length
        filterStore = createFilterBitsetStore(getActiveWasmEngine, getExistingWasmEngine), // per-dimension 1-bit filter bitsets
        filterListeners = [], // when the filters change
        dataListeners = [], // when data is added
        removeDataListeners = [], // when data is removed
        resetListeners = [],
        callbacks = [],
        columnarBatches = [],
        anyRowMaterialized = false,
        lazyDimensionsByField = Object.create(null),
        numericColumns = Object.create(null),
        splitColumns = Object.create(null),
        activeRowsDirty = true,
        activeCountDirty = true,
        activeCountCached = 0,
        activeRowsBuf = new Uint32Array(0),
        activeRowsHandle = null,
        activeRowsLength = 0,
        excludedRowsBuf = new Uint32Array(0),
        excludedRowsHandle = null,
        dimActiveRowsBuf = new Uint32Array(0),
        dimActiveRowsHandle = null,
        deltaAddedBuf = new Uint32Array(0),
        deltaRemovedBuf = new Uint32Array(0),
        deltaWorkBuf = new Uint32Array(0),
        deltaBufInUse = false,
        batchedFilterDepth = 0,
        batchedFilterEventPending = false,
        batchedFilterResetPending = false,
        transientFilterDepth = 0,
        brushDimSlot = null,
        brushActive = false,
        brushDimSource = null,
        brushFalcon = null,
        brushBuildFailed = false;

    function clearBrushFalcon() {
      if (brushFalcon && typeof brushFalcon.dispose === 'function') {
        brushFalcon.dispose();
      }
      brushFalcon = null;
    }

    function invalidateBrushState() {
      brushDimSlot = null;
      brushActive = false;
      brushDimSource = null;
      clearBrushFalcon();
      brushBuildFailed = false;
    }

    function ensureUint32Capacity(buf, required) {
      if (buf.length >= required) return buf;
      var nextSize = buf.length || 256;
      while (nextSize < required) nextSize <<= 1;
      return new Uint32Array(nextSize);
    }

    var objToString = Object.prototype.toString;

    function isGuaranteedFiniteTypedArray(col) {
      if (!ArrayBuffer.isView(col)) return false;
      var tag = objToString.call(col);
      return tag === '[object Int32Array]'
        || tag === '[object Uint32Array]'
        || tag === '[object Int16Array]'
        || tag === '[object Uint16Array]'
        || tag === '[object Int8Array]'
        || tag === '[object Uint8Array]'
        || tag === '[object Uint8ClampedArray]';
    }

    function isFloatTypedArray(col) {
      if (!ArrayBuffer.isView(col)) return false;
      var tag = objToString.call(col);
      return tag === '[object Float64Array]' || tag === '[object Float32Array]';
    }

    function hasValidArrowNullBitmap(chunk) {
      if (!chunk || chunk.nullCount === 0) return true;
      if (!chunk.nullBitmap || typeof chunk.nullBitmap.length !== 'number') return false;
      var chunkOff = typeof chunk.offset === 'number' ? chunk.offset : 0;
      return chunk.nullBitmap.length >= ((chunkOff + chunk.length + 7) >>> 3);
    }

    function resolveArrowDictionaryChunks(col) {
      if (!col || !Array.isArray(col.data) || !col.data.length) return null;
      var chunks = col.data;
      var total = 0;
      for (var c = 0; c < chunks.length; ++c) {
        var chunk = chunks[c];
        if (
          !chunk
          || !chunk.dictionary
          || typeof chunk.dictionary.get !== 'function'
          || typeof chunk.dictionary.length !== 'number'
          || !isGuaranteedFiniteTypedArray(chunk.values)
          || chunk.values.length < chunk.length
          || !hasValidArrowNullBitmap(chunk)
        ) {
          return null;
        }
        total += chunk.length;
      }
      if (typeof col.length === 'number' && total !== col.length) return null;
      return chunks;
    }

    function resolveArrowNumericChunks(col) {
      if (!col || !Array.isArray(col.data) || !col.data.length) return null;
      var colType = col.type || col.data[0].type;
      if (!colType) return null;
      var typeId = colType.typeId;
      if (typeId === 2) {
        if (!(colType.bitWidth > 0 && colType.bitWidth <= 32)) return null;
      } else if (typeId === 3) {
        if (!(colType.precision >= 1)) return null;
      } else {
        return null;
      }
      var chunks = col.data;
      var total = 0;
      for (var c = 0; c < chunks.length; ++c) {
        var chunk = chunks[c];
        if (
          !chunk
          || chunk.dictionary
          || !(isGuaranteedFiniteTypedArray(chunk.values) || isFloatTypedArray(chunk.values))
          || chunk.values.length < chunk.length
          || !hasValidArrowNullBitmap(chunk)
        ) {
          return null;
        }
        total += chunk.length;
      }
      if (typeof col.length === 'number' && total !== col.length) return null;
      return chunks;
    }

    function isBigIntTypedArray(col) {
      if (!ArrayBuffer.isView(col)) return false;
      var tag = objToString.call(col);
      return tag === '[object BigInt64Array]' || tag === '[object BigUint64Array]';
    }

    function resolveArrowTemporalChunks(col) {
      if (!col || !Array.isArray(col.data) || !col.data.length) return null;
      var colType = col.type || col.data[0].type;
      if (!colType) return null;
      var typeId = colType.typeId;
      if (typeId !== 8 && typeId !== 10) return null;
      var unit = typeof colType.unit === 'number' ? colType.unit : -1;
      var scaleMul = 1;
      var scaleDiv = 1;
      if (typeId === 8) {
        if (unit === 0) scaleMul = 86400000;
        else if (unit !== 1) return null;
      } else {
        if (unit === 0) scaleMul = 1000;
        else if (unit === 1) scaleMul = 1;
        else if (unit === 2) scaleDiv = 1000;
        else if (unit === 3) scaleDiv = 1000000;
        else return null;
      }
      var chunks = col.data;
      var total = 0;
      for (var c = 0; c < chunks.length; ++c) {
        var chunk = chunks[c];
        if (!chunk || chunk.dictionary || chunk.values == null || chunk.values.length < chunk.length || !hasValidArrowNullBitmap(chunk)) {
          return null;
        }
        if (typeId === 8 && unit === 0) {
          if (!isGuaranteedFiniteTypedArray(chunk.values)) return null;
        } else if (!isBigIntTypedArray(chunk.values) && !isGuaranteedFiniteTypedArray(chunk.values) && !isFloatTypedArray(chunk.values)) {
          return null;
        }
        total += chunk.length;
      }
      if (typeof col.length === 'number' && total !== col.length) return null;
      return { chunks: chunks, scaleDiv: scaleDiv, scaleMul: scaleMul };
    }

    function resolveArrowUtf8Chunks(col) {
      if (!utf8Decoder || !col || !Array.isArray(col.data) || !col.data.length) return null;
      var colType = col.type || col.data[0].type;
      if (!colType || colType.typeId !== 5) return null;
      var chunks = col.data;
      var total = 0;
      for (var c = 0; c < chunks.length; ++c) {
        var chunk = chunks[c];
        if (
          !chunk
          || !ArrayBuffer.isView(chunk.values)
          || !ArrayBuffer.isView(chunk.valueOffsets)
          || chunk.valueOffsets.length <= chunk.length
          || !hasValidArrowNullBitmap(chunk)
        ) {
          return null;
        }
        total += chunk.length;
      }
      if (typeof col.length === 'number' && total !== col.length) return null;
      return chunks;
    }

    function extractArrowUtf8Range(chunks, startOffset, length) {
      var out = new Array(length);
      var localEnd = startOffset + length;
      var chunkStart = 0;
      var outIdx = 0;
      for (var c = 0; c < chunks.length && outIdx < length; ++c) {
        var chunk = chunks[c];
        var chunkEnd = chunkStart + chunk.length;
        if (chunkEnd <= startOffset) {
          chunkStart = chunkEnd;
          continue;
        }
        if (chunkStart >= localEnd) break;
        var subStart = startOffset > chunkStart ? startOffset - chunkStart : 0;
        var subEnd = localEnd < chunkEnd ? localEnd - chunkStart : chunk.length;
        var vo = chunk.valueOffsets;
        var bytes = chunk.values;
        var base = vo[subStart];
        var end = vo[subEnd];
        var byteLen = end - base;
        var nullBitmap = chunk.nullCount > 0 ? chunk.nullBitmap : null;
        var chunkOff = typeof chunk.offset === 'number' ? chunk.offset : 0;
        var asciiStr = null;
        if (utf8FatalDecoder && byteLen >= 0) {
          try {
            var decoded = utf8FatalDecoder.decode(bytes.subarray(base, end));
            if (decoded.length === byteLen) asciiStr = decoded;
          } catch (e) { /* fall back to per-entry UTF-8 decode */ }
        }
        var j, bitIdx;
        if (asciiStr !== null) {
          if (!nullBitmap) {
            for (j = subStart; j < subEnd; ++j) {
              out[outIdx++] = asciiStr.slice(vo[j] - base, vo[j + 1] - base);
            }
          } else {
            for (j = subStart; j < subEnd; ++j) {
              bitIdx = chunkOff + j;
              out[outIdx++] = (nullBitmap[bitIdx >>> 3] & (1 << (bitIdx & 7)))
                ? asciiStr.slice(vo[j] - base, vo[j + 1] - base)
                : null;
            }
          }
        } else if (!nullBitmap) {
          for (j = subStart; j < subEnd; ++j) {
            out[outIdx++] = utf8Decoder.decode(bytes.subarray(vo[j], vo[j + 1]));
          }
        } else {
          for (j = subStart; j < subEnd; ++j) {
            bitIdx = chunkOff + j;
            out[outIdx++] = (nullBitmap[bitIdx >>> 3] & (1 << (bitIdx & 7)))
              ? utf8Decoder.decode(bytes.subarray(vo[j], vo[j + 1]))
              : null;
          }
        }
        chunkStart = chunkEnd;
      }
      return outIdx === length ? out : null;
    }

    function isPureNumericColumnSource(field) {
      if (!n || !columnarBatches.length) return false;
      var expectedStart = 0;
      for (var b = 0; b < columnarBatches.length; ++b) {
        var batch = columnarBatches[b];
        if (batch.start !== expectedStart) return false;
        expectedStart = batch.end;
        var col = batch.columns[field];
        if (isFloatTypedArray(col) || isGuaranteedFiniteTypedArray(col)) {
          continue;
        }
        var arrowChunks = resolveArrowNumericChunks(col);
        if (arrowChunks) {
          for (var c = 0; c < arrowChunks.length; ++c) {
            if (arrowChunks[c].nullCount !== 0) {
              return false;
            }
          }
          continue;
        }
        var temporal = resolveArrowTemporalChunks(col);
        if (temporal) {
          for (var tc = 0; tc < temporal.chunks.length; ++tc) {
            if (temporal.chunks[tc].nullCount !== 0) {
              return false;
            }
          }
          continue;
        }
        return false;
      }
      return expectedStart === n;
    }

    function ensureActiveRowsCap(needed) {
      var wasm = getActiveWasmEngine();
      if (wasm) {
        if (activeRowsHandle && activeRowsHandle.alive && activeRowsHandle.length >= needed) {
          return activeRowsHandle;
        }
        var nextCap = activeRowsBuf.length || 64;
        while (nextCap < needed) nextCap <<= 1;
        var h = wasm.reallocU32(activeRowsHandle, nextCap, 0, function(v) { activeRowsBuf = v; });
        if (h) {
          activeRowsHandle = h;
          activeRowsBuf = h.view;
          return h;
        }
      }
      activeRowsBuf = ensureUint32Capacity(activeRowsBuf, needed);
      return null;
    }

    function ensureExcludedRowsCap(needed) {
      var wasm = getActiveWasmEngine();
      if (wasm) {
        if (excludedRowsHandle && excludedRowsHandle.alive && excludedRowsHandle.length >= needed) {
          return excludedRowsHandle;
        }
        var nextCap = excludedRowsBuf.length || 64;
        while (nextCap < needed) nextCap <<= 1;
        var h = wasm.reallocU32(excludedRowsHandle, nextCap, 0, function(v) { excludedRowsBuf = v; });
        if (h) {
          excludedRowsHandle = h;
          excludedRowsBuf = h.view;
          return h;
        }
      }
      excludedRowsBuf = ensureUint32Capacity(excludedRowsBuf, needed);
      return null;
    }

    function ensureDimActiveRowsCap(needed) {
      var wasm = getActiveWasmEngine();
      if (wasm) {
        if (dimActiveRowsHandle && dimActiveRowsHandle.alive && dimActiveRowsHandle.length >= needed) {
          return dimActiveRowsHandle;
        }
        var nextCap = dimActiveRowsBuf.length || 64;
        while (nextCap < needed) nextCap <<= 1;
        var h = wasm.reallocU32(dimActiveRowsHandle, nextCap, 0, function(v) { dimActiveRowsBuf = v; });
        if (h) {
          dimActiveRowsHandle = h;
          dimActiveRowsBuf = h.view;
          return h;
        }
      }
      dimActiveRowsBuf = ensureUint32Capacity(dimActiveRowsBuf, needed);
      return null;
    }

    function getActiveRows() {
      if (!filterStore.hasAnyActive()) {
        return null;
      }
      if (activeRowsDirty) {
        var h = ensureActiveRowsCap(n);
        var count = filterStore.extractActive(activeRowsBuf, null, h);
        if (count < 0) {
          activeRowsLength = n;
          activeCountCached = n;
          activeCountDirty = false;
          activeRowsDirty = false;
          return null;
        }
        activeRowsLength = count;
        activeCountCached = count;
        activeCountDirty = false;
        activeRowsDirty = false;
      }
      return { handle: activeRowsHandle, indices: activeRowsBuf, length: activeRowsLength };
    }

    function getExcludedRows(ignoreSlot) {
      if (!filterStore.hasAnyActive()) {
        return { handle: excludedRowsHandle, indices: excludedRowsBuf, length: 0 };
      }
      var h = ensureExcludedRowsCap(n);
      var count = filterStore.extractExcluded(excludedRowsBuf, ignoreSlot || null, h);
      return { handle: h, indices: excludedRowsBuf, length: count };
    }

    function filteredCount() {
      if (!filterStore.hasAnyActive()) {
        return n;
      }
      if (!activeRowsDirty) {
        return activeRowsLength;
      }
      if (activeCountDirty) {
        if (brushActive && brushFalcon && transientFilterDepth === 0) {
          activeCountCached = brushFalcon.queryCount(brushDimSlot.brushKind, brushDimSlot.brushLo, brushDimSlot.brushHi);
        } else {
          activeCountCached = filterStore.countActive(null);
        }
        activeCountDirty = false;
      }
      return activeCountCached;
    }

    function filteredIndexesSlice(startOffset, limitCount, reverse) {
      var start = startOffset && startOffset > 0 ? startOffset : 0;
      var limit = limitCount == null ? n : limitCount;
      if (limit <= 0 || start >= n) return [];
      if (activeRowsDirty && limit <= 4096 && filterStore.hasAnyActive()) {
        var page = filterStore.activePage(start, limit, reverse);
        if (page) return page;
      }
      var active = getActiveRows();
      var count = active ? active.length : n;
      if (start >= count) return [];
      var len = Math.min(count - start, limit);
      var out = new Array(len);
      for (var i = 0; i < len; ++i) {
        var pos = reverse ? count - start - 1 - i : start + i;
        out[i] = active ? active.indices[pos] : pos;
      }
      return out;
    }

    function collectZeroExceptRows(dimSlot) {
      var h = ensureDimActiveRowsCap(n);
      var count = filterStore.extractActive(dimActiveRowsBuf, dimSlot, h);
      if (count < 0) {
        return null;
      }
      return { handle: h, indices: dimActiveRowsBuf, length: count };
    }

    function flushGroups(rawGroups, kpiGroup, primeGroups, primeKpi) {
      if (!n) return;
      var gLen = rawGroups ? rawGroups.length : 0;
      if (!gLen && !kpiGroup) return;

      var kpiInfo = (kpiGroup && typeof kpiGroup._coScanInfo === 'function') ? kpiGroup._coScanInfo() : null;
      var kpiUsed = false;

      // Falcon prefix-sum brush fast path (handles all low/medium-card charts + KPI in O(slots)!)
      if (brushActive && brushDimSlot && transientFilterDepth === 0) {
        var falconTargets = [];
        for (var fgi = 0; fgi < gLen; ++fgi) {
          var fg = rawGroups[fgi];
          if (!fg || typeof fg._coScanInfo !== 'function') continue;
          var finfo = fg._coScanInfo();
          if (finfo && finfo.usesGlobalActive) {
            falconTargets.push(finfo);
          }
        }
        var falconKpi = (kpiInfo && !kpiInfo.unfiltered) ? kpiInfo : null;
        if (!brushFalcon && !brushBuildFailed && (falconTargets.length > 0 || falconKpi)) {
          // Prime Falcon over all dashboard groups (and KPI) when supplied so a single-group
          // or KPI-only first read does not permanently exclude peer groups from brushing.
          var buildTargets = falconTargets;
          if (primeGroups && primeGroups.length > falconTargets.length) {
            buildTargets = [];
            var seenPrime = new Set();
            for (var pgi = 0; pgi < falconTargets.length; ++pgi) {
              buildTargets.push(falconTargets[pgi]);
              seenPrime.add(falconTargets[pgi].groupRef);
            }
            for (pgi = 0; pgi < primeGroups.length; ++pgi) {
              var pg = primeGroups[pgi];
              if (!pg || typeof pg._coScanInfo !== 'function') continue;
              var pinfo = pg._coScanInfo();
              if (pinfo && pinfo.usesGlobalActive && !seenPrime.has(pinfo.groupRef)) {
                seenPrime.add(pinfo.groupRef);
                pinfo.primeOnly = true;
                buildTargets.push(pinfo);
              }
            }
          }
          var buildKpi = falconKpi;
          if (!buildKpi && primeKpi && typeof primeKpi._coScanInfo === 'function') {
            var pkInfo = primeKpi._coScanInfo();
            if (pkInfo && !pkInfo.unfiltered) buildKpi = pkInfo;
          }
          var baseRows = filterStore.hasOtherActive(brushDimSlot) ? collectZeroExceptRows(brushDimSlot) : null;
          brushFalcon = createFalconBrushCache(brushDimSource(), baseRows, n, buildTargets, buildKpi, getNumericColumn, getActiveWasmEngine());
          if (!brushFalcon) {
            brushBuildFailed = true;
            brushActive = false;
          }
        }
        if (brushFalcon && (falconTargets.length > 0 || falconKpi)) {
          var fRes = brushFalcon.applyQueryBatch(brushDimSlot.brushKind, brushDimSlot.brushLo, brushDimSlot.brushHi, falconTargets, falconKpi);
          activeCountCached = fRes.totalCount;
          activeCountDirty = false;
          if (fRes.kpiApplied) kpiUsed = true;
          if (fRes.appliedCount === falconTargets.length && (!falconKpi || fRes.kpiApplied)) {
            // Check if any unfiltered or self-filtered dirty groups still remain
            var anyRemaining = false;
            for (var rci = 0; rci < gLen; ++rci) {
              var rg = rawGroups[rci];
              var rinfo = (rg && typeof rg._coScanInfo === 'function') ? rg._coScanInfo() : null;
              if (rinfo && !rinfo.isSplitDense) {
                anyRemaining = true;
                break;
              }
            }
            if (!anyRemaining) return;
          }
        }
      }

      var unfilteredByKey = Object.create(null);
      var unfilteredStartByKey = Object.create(null);
      var unfilteredKeys = [];
      var filteredByKey = Object.create(null);
      var filteredKeys = [];
      var i, info, key, list;

      for (i = 0; i < gLen; ++i) {
        var g = rawGroups[i];
        if (!g || typeof g._coScanInfo !== 'function') continue;
        info = g._coScanInfo();
        if (!info || info.isSplitDense) continue;
        if (info.unfiltered) {
          if (info.tryRestoreUnfiltered()) {
            info.commit(false);
            continue;
          }
          var incStart = info.incrementalStart > 0 ? info.incrementalStart : 0;
          key = info.coScanKey + '|' + incStart;
          list = unfilteredByKey[key];
          if (!list) {
            list = [];
            unfilteredByKey[key] = list;
            unfilteredStartByKey[key] = incStart;
            unfilteredKeys.push(key);
          }
          list.push(info);
        } else if (info.usesGlobalActive) {
          key = info.coScanKey;
          list = filteredByKey[key];
          if (!list) {
            list = [];
            filteredByKey[key] = list;
            filteredKeys.push(key);
          }
          list.push(info);
        }
      }

      var wasm = getActiveWasmEngine();

      for (i = 0; i < unfilteredKeys.length; ++i) {
        var uKey = unfilteredKeys[i];
        var uStart = unfilteredStartByKey[uKey];
        list = unfilteredByKey[uKey];
        var matchKpiUnf = null;
        if (kpiInfo && !kpiUsed && kpiInfo.unfiltered) {
          if (kpiInfo.tryRestoreUnfiltered()) {
            kpiInfo.commit(false);
            kpiUsed = true;
          } else {
            var kpiStart = kpiInfo.incrementalStart > 0 ? kpiInfo.incrementalStart : 0;
            if (kpiInfo.coScanKey + '|' + kpiStart === uKey) {
              if (uStart > 0) {
                kpiInfo.prepareIncremental();
              } else {
                kpiInfo.prepareZero();
              }
              matchKpiUnf = kpiInfo;
              kpiUsed = true;
            }
          }
        }
        if (list.length >= 2 || matchKpiUnf) {
          for (var ui = 0; ui < list.length; ++ui) {
            if (uStart > 0) list[ui].prepareIncremental();
            else list[ui].prepareZero();
          }
          if (uStart > 0) {
            reduceMultiGroupsRange(list, matchKpiUnf ? matchKpiUnf.buffers : null, list[0].plan, getNumericColumn, uStart, n, wasm);
          } else {
            reduceMultiGroupsAll(list, matchKpiUnf ? matchKpiUnf.buffers : null, list[0].plan, getNumericColumn, n, wasm);
          }
          for (var uc = 0; uc < list.length; ++uc) list[uc].commit(true);
          if (matchKpiUnf) matchKpiUnf.commit(true);
        }
      }

      if (filteredKeys.length > 0) {
        var activeCnt = filteredCount();
        if (activeCnt === 0) {
          for (i = 0; i < filteredKeys.length; ++i) {
            list = filteredByKey[filteredKeys[i]];
            for (var zi = 0; zi < list.length; ++zi) {
              list[zi].prepareZero();
              list[zi].commit(false);
            }
          }
          if (kpiInfo && !kpiUsed && !kpiInfo.unfiltered) {
            kpiInfo.prepareZero();
            kpiInfo.commit(false);
            kpiUsed = true;
          }
          return;
        }

        var tryComp = activeCnt > (n >>> 1);
        var activeRows = null;
        var excludedRows = null;

        for (i = 0; i < filteredKeys.length; ++i) {
          var fKey = filteredKeys[i];
          list = filteredByKey[fKey];
          var plan = list[0].plan;
          var canCompPlan = tryComp && canPlanUseComplement(plan, getNumericColumn);

          var compList = null;
          var directList = null;
          if (canCompPlan) {
            compList = [];
            directList = [];
            for (var fi = 0; fi < list.length; ++fi) {
              if (list[fi].canComplement()) compList.push(list[fi]);
              else directList.push(list[fi]);
            }
          } else {
            directList = list;
          }

          if (compList && compList.length > 0) {
            if (activeCnt === n) {
              for (var ri = 0; ri < compList.length; ++ri) {
                compList[ri].tryRestoreUnfiltered();
                compList[ri].commit(false);
              }
              if (kpiInfo && !kpiUsed && !kpiInfo.unfiltered && kpiInfo.coScanKey === fKey && kpiInfo.canComplement()) {
                kpiInfo.tryRestoreUnfiltered();
                kpiInfo.commit(false);
                kpiUsed = true;
              }
            } else {
              var matchKpiComp = null;
              if (kpiInfo && !kpiUsed && !kpiInfo.unfiltered && kpiInfo.coScanKey === fKey && kpiInfo.canComplement()) {
                kpiInfo.tryRestoreUnfiltered(true);
                matchKpiComp = kpiInfo;
                kpiUsed = true;
              }
              if (compList.length >= 2 || matchKpiComp) {
                if (!excludedRows) excludedRows = getExcludedRows(null);
                for (var ci = 0; ci < compList.length; ++ci) compList[ci].tryRestoreUnfiltered(true);
                reduceMultiGroupsIndexed(compList, matchKpiComp ? matchKpiComp.buffers : null, plan, getNumericColumn, excludedRows.handle ? excludedRows.handle.view : excludedRows.indices, excludedRows.length, -1, wasm, excludedRows.handle);
                var liveExclIndices = excludedRows.handle ? excludedRows.handle.view : excludedRows.indices;
                for (var cc = 0; cc < compList.length; ++cc) {
                  compList[cc].cleanupComplement(liveExclIndices, excludedRows.length);
                  compList[cc].commit(false);
                }
                if (matchKpiComp) matchKpiComp.commit(false);
              }
            }
          }

          if (directList && directList.length > 0) {
            var matchKpiDir = null;
            if (kpiInfo && !kpiUsed && !kpiInfo.unfiltered && kpiInfo.coScanKey === fKey) {
              kpiInfo.prepareZero();
              matchKpiDir = kpiInfo;
              kpiUsed = true;
            }
            if (directList.length >= 2 || matchKpiDir) {
              if (!activeRows) activeRows = getActiveRows();
              if (activeRows) {
                for (var di = 0; di < directList.length; ++di) directList[di].prepareZero();
                reduceMultiGroupsIndexed(directList, matchKpiDir ? matchKpiDir.buffers : null, plan, getNumericColumn, activeRows.handle ? activeRows.handle.view : activeRows.indices, activeRows.length, 1, wasm, activeRows.handle);
                for (var dc = 0; dc < directList.length; ++dc) directList[dc].commit(false);
                if (matchKpiDir) matchKpiDir.commit(false);
              }
            }
          }
        }
      }
    }

    function fillNumericFromRows(dest, entry, field, start, end) {
      var i, row, raw;
      for (i = start; i < end; ++i) {
        row = getRecord(i);
        raw = row ? row[field] : undefined;
        if (typeof raw === 'number' && raw === raw && raw !== Infinity && raw !== -Infinity) {
          dest[i] = raw;
          if (raw > 1e12 || raw < -1e12) entry.hasExtreme = true;
        } else {
          dest[i] = NaN;
          entry.hasNaN = true;
        }
      }
    }

    function getNumericColumn(field) {
      var entry = numericColumns[field];
      if (!entry) {
        if (n > 0 && columnarBatches.length === 1 && columnarBatches[0].start === 0 && columnarBatches[0].end === n) {
          var onlyCol = columnarBatches[0].columns[field];
          var directF64 = null;
          if (ArrayBuffer.isView(onlyCol) && objToString.call(onlyCol) === '[object Float64Array]') {
            directF64 = onlyCol;
          } else {
            var onlyArrow = resolveArrowNumericChunks(onlyCol);
            if (onlyArrow && onlyArrow.length === 1 && onlyArrow[0].nullCount === 0 && objToString.call(onlyArrow[0].values) === '[object Float64Array]') {
              directF64 = onlyArrow[0].values;
            }
          }
          if (directF64 && directF64.length >= n) {
            var nonFiniteFound = false;
            var extremeFound = false;
            var fMin = directF64[0];
            var fMax = fMin;
            for (var fi = 0; fi < n; ++fi) {
              var fv = directF64[fi];
              if (fv - fv !== 0) {
                nonFiniteFound = true;
                break;
              }
              if (fv < fMin) fMin = fv;
              else if (fv > fMax) fMax = fv;
              if (fv > 1e12 || fv < -1e12) extremeFound = true;
            }
            if (!nonFiniteFound) {
              entry = { values: directF64, hasNaN: false, hasExtreme: extremeFound, hasBounds: true, minVal: fMin, maxVal: fMax, length: n, shared: true };
              numericColumns[field] = entry;
              return entry;
            }
          }
        }
        var initCap = n < 64 ? 64 : n;
        var wasmNum = getActiveWasmEngine();
        entry = { _wasmHandle: null, values: null, hasNaN: false, hasExtreme: false, hasBounds: false, minVal: Infinity, maxVal: -Infinity, length: 0, shared: false };
        if (wasmNum) {
          var initNumH = wasmNum.allocF64(initCap, function(v) { entry.values = v; });
          if (initNumH) {
            entry._wasmHandle = initNumH;
            entry.values = initNumH.view;
          }
        }
        if (!entry.values) {
          entry.values = new Float64Array(initCap);
        }
        numericColumns[field] = entry;
      }
      if (entry.length >= n) {
        return entry;
      }

      entry.hasBounds = false;
      var values = entry.values;
      if (entry.shared || values.length < n) {
        var nextCap = values.length || 64;
        while (nextCap < n) nextCap <<= 1;
        var wasmGrow = getActiveWasmEngine();
        var grownDone = false;
        if (wasmGrow) {
          var onNumRef = function(v) { entry.values = v; };
          var nextNumH;
          if (entry._wasmHandle && entry._wasmHandle.alive) {
            nextNumH = wasmGrow.reallocF64(entry._wasmHandle, nextCap, entry.length, onNumRef);
          } else {
            if (entry._wasmMirror) {
              wasmGrow.freeHandle(entry._wasmMirror);
              entry._wasmMirror = null;
            }
            nextNumH = wasmGrow.allocF64(nextCap, onNumRef);
            if (nextNumH && entry.length > 0) {
              nextNumH.view.set(values.subarray(0, entry.length));
            }
          }
          if (nextNumH) {
            entry._wasmHandle = nextNumH;
            values = entry.values = nextNumH.view;
            entry.shared = false;
            grownDone = true;
          }
        }
        if (!grownDone) {
          var nextValues = new Float64Array(nextCap);
          if (entry.length > 0) {
            nextValues.set(values.subarray(0, entry.length));
          }
          values = entry.values = nextValues;
          entry.shared = false;
        }
      }

      var cursor = entry.length;
      if (!columnarBatches.length) {
        fillNumericFromRows(values, entry, field, cursor, n);
        entry.length = n;
        return entry;
      }

      var batchIndex, batch, segStart, segEnd, localStart, localEnd, col, accessor, i, v, raw;
      for (batchIndex = 0; batchIndex < columnarBatches.length && cursor < n; ++batchIndex) {
        batch = columnarBatches[batchIndex];
        if (batch.end <= cursor) continue;
        if (batch.start >= n) break;
        if (cursor < batch.start) {
          var gapEnd = Math.min(batch.start, n);
          fillNumericFromRows(values, entry, field, cursor, gapEnd);
          cursor = gapEnd;
          if (cursor >= n) break;
        }

        segStart = Math.max(cursor, batch.start);
        segEnd = Math.min(batch.end, n);
        localStart = segStart - batch.start;
        localEnd = segEnd - batch.start;
        col = batch.columns[field];

        if (col != null && isGuaranteedFiniteTypedArray(col)) {
          values.set(col.subarray(localStart, localEnd), segStart);
        } else if (isFloatTypedArray(col)) {
          for (i = localStart; i < localEnd; ++i) {
            v = col[i];
            if (v - v === 0) {
              values[segStart + i - localStart] = v;
              if (v > 1e12 || v < -1e12) entry.hasExtreme = true;
            } else {
              values[segStart + i - localStart] = NaN;
              entry.hasNaN = true;
            }
          }
        } else if (Array.isArray(col)) {
          for (i = localStart; i < localEnd; ++i) {
            raw = col[i];
            if (typeof raw === 'number' && raw - raw === 0) {
              values[segStart + i - localStart] = raw;
              if (raw > 1e12 || raw < -1e12) entry.hasExtreme = true;
            } else {
              values[segStart + i - localStart] = NaN;
              entry.hasNaN = true;
            }
          }
        } else {
          var arrowNumChunks = resolveArrowNumericChunks(col);
          if (arrowNumChunks) {
            var chunkStart = 0;
            for (var cIdx = 0; cIdx < arrowNumChunks.length; ++cIdx) {
              var numChunk = arrowNumChunks[cIdx];
              var chunkEnd = chunkStart + numChunk.length;
              if (chunkEnd <= localStart) {
                chunkStart = chunkEnd;
                continue;
              }
              if (chunkStart >= localEnd) break;
              var subStart = localStart > chunkStart ? localStart - chunkStart : 0;
              var subEnd = localEnd < chunkEnd ? localEnd - chunkStart : numChunk.length;
              var dstBase = segStart + (chunkStart + subStart - localStart);
              var chunkVals = numChunk.values;
              if (numChunk.nullCount === 0) {
                if (isGuaranteedFiniteTypedArray(chunkVals)) {
                  values.set(chunkVals.subarray(subStart, subEnd), dstBase);
                } else {
                  for (i = subStart; i < subEnd; ++i) {
                    v = chunkVals[i];
                    if (v - v === 0) {
                      values[dstBase + i - subStart] = v;
                      if (v > 1e12 || v < -1e12) entry.hasExtreme = true;
                    } else {
                      values[dstBase + i - subStart] = NaN;
                      entry.hasNaN = true;
                    }
                  }
                }
              } else {
                var numNullBitmap = numChunk.nullBitmap;
                var numChunkOff = typeof numChunk.offset === 'number' ? numChunk.offset : 0;
                var isIntChunk = isGuaranteedFiniteTypedArray(chunkVals);
                for (i = subStart; i < subEnd; ++i) {
                  var numBitIdx = numChunkOff + i;
                  if (!(numNullBitmap[numBitIdx >>> 3] & (1 << (numBitIdx & 7)))) {
                    values[dstBase + i - subStart] = NaN;
                    entry.hasNaN = true;
                  } else {
                    v = chunkVals[i];
                    if (isIntChunk || v - v === 0) {
                      values[dstBase + i - subStart] = v;
                      if (!isIntChunk && (v > 1e12 || v < -1e12)) entry.hasExtreme = true;
                    } else {
                      values[dstBase + i - subStart] = NaN;
                      entry.hasNaN = true;
                    }
                  }
                }
              }
              chunkStart = chunkEnd;
            }
          } else {
            var arrowTemporal = resolveArrowTemporalChunks(col);
            if (arrowTemporal) {
              var tChunks = arrowTemporal.chunks;
              var tMul = arrowTemporal.scaleMul;
              var tDiv = arrowTemporal.scaleDiv;
              var tChunkStart = 0;
              for (var tcIdx = 0; tcIdx < tChunks.length; ++tcIdx) {
                var tChunk = tChunks[tcIdx];
                var tChunkEnd = tChunkStart + tChunk.length;
                if (tChunkEnd <= localStart) {
                  tChunkStart = tChunkEnd;
                  continue;
                }
                if (tChunkStart >= localEnd) break;
                var tSubStart = localStart > tChunkStart ? localStart - tChunkStart : 0;
                var tSubEnd = localEnd < tChunkEnd ? localEnd - tChunkStart : tChunk.length;
                var tDstBase = segStart + (tChunkStart + tSubStart - localStart);
                var tVals = tChunk.values;
                var tIsBig = isBigIntTypedArray(tVals);
                if (tChunk.nullCount === 0) {
                  for (i = tSubStart; i < tSubEnd; ++i) {
                    v = tIsBig ? Number(tVals[i]) : tVals[i];
                    if (tMul !== 1) v *= tMul;
                    else if (tDiv !== 1) v /= tDiv;
                    if (v - v === 0) {
                      values[tDstBase + i - tSubStart] = v;
                      if (v > 1e12 || v < -1e12) entry.hasExtreme = true;
                    } else {
                      values[tDstBase + i - tSubStart] = NaN;
                      entry.hasNaN = true;
                    }
                  }
                } else {
                  var tNullBitmap = tChunk.nullBitmap;
                  var tChunkOff = typeof tChunk.offset === 'number' ? tChunk.offset : 0;
                  for (i = tSubStart; i < tSubEnd; ++i) {
                    var tBitIdx = tChunkOff + i;
                    if (!(tNullBitmap[tBitIdx >>> 3] & (1 << (tBitIdx & 7)))) {
                      values[tDstBase + i - tSubStart] = NaN;
                      entry.hasNaN = true;
                    } else {
                      v = tIsBig ? Number(tVals[i]) : tVals[i];
                      if (tMul !== 1) v *= tMul;
                      else if (tDiv !== 1) v /= tDiv;
                      if (v - v === 0) {
                        values[tDstBase + i - tSubStart] = v;
                        if (v > 1e12 || v < -1e12) entry.hasExtreme = true;
                      } else {
                        values[tDstBase + i - tSubStart] = NaN;
                        entry.hasNaN = true;
                      }
                    }
                  }
                }
                tChunkStart = tChunkEnd;
              }
            } else if (batch.accessors && batch.accessors[field]) {
              accessor = batch.accessors[field];
              for (i = localStart; i < localEnd; ++i) {
                raw = accessor(i);
                if (typeof raw === 'number' && raw - raw === 0) {
                  values[segStart + i - localStart] = raw;
                  if (raw > 1e12 || raw < -1e12) entry.hasExtreme = true;
                } else {
                  values[segStart + i - localStart] = NaN;
                  entry.hasNaN = true;
                }
              }
            } else if (col != null) {
              for (i = localStart; i < localEnd; ++i) {
                raw = getColumnValue(col, i);
                if (typeof raw === 'number' && raw - raw === 0) {
                  values[segStart + i - localStart] = raw;
                  if (raw > 1e12 || raw < -1e12) entry.hasExtreme = true;
                } else {
                  values[segStart + i - localStart] = NaN;
                  entry.hasNaN = true;
                }
              }
            } else {
              for (i = segStart; i < segEnd; ++i) {
                values[i] = NaN;
              }
              entry.hasNaN = true;
            }
          }
        }

        cursor = segEnd;
      }

      if (cursor < n) {
        fillNumericFromRows(values, entry, field, cursor, n);
      }

      entry.length = n;
      return entry;
    }

    function encodeSplitValue(entry, raw) {
      var key = (raw == null || raw === '') ? '__unknown__' : (typeof raw === 'string' ? raw : String(raw));
      var code = entry.valueToCode.get(key);
      if (code === undefined) {
        code = entry.codeToKey.length;
        entry.valueToCode.set(key, code);
        entry.codeToKey.push(key);
      }
      return code;
    }

    function fillSplitFromRows(dest, entry, field, start, end) {
      var i, row;
      for (i = start; i < end; ++i) {
        row = getRecord(i);
        dest[i] = encodeSplitValue(entry, row ? row[field] : undefined);
      }
    }

    function getSplitColumn(field) {
      var entry = splitColumns[field];
      if (!entry) {
        var initCap = n < 64 ? 64 : n;
        var wasmSplit = getActiveWasmEngine();
        entry = {
          _wasmHandle: null,
          codes: null,
          codeToKey: [],
          dimCodeToSplit: null,
          dimState: null,
          length: 0,
          valueToCode: new Map()
        };
        if (wasmSplit) {
          var spH = wasmSplit.allocU32(initCap, function(v) { entry.codes = v; });
          if (spH) {
            entry._wasmHandle = spH;
            entry.codes = spH.view;
          }
        }
        if (!entry.codes) {
          entry.codes = new Uint32Array(initCap);
        }
        splitColumns[field] = entry;
      }
      if (entry.length >= n) {
        return entry;
      }

      var codes = entry.codes;
      if (codes.length < n) {
        var nextCap = codes.length || 64;
        while (nextCap < n) nextCap <<= 1;
        var wasmSpGrow = getActiveWasmEngine();
        var spGrown = false;
        if (wasmSpGrow) {
          var onSpRef = function(v) { entry.codes = v; };
          var nextSpH;
          if (entry._wasmHandle && entry._wasmHandle.alive) {
            nextSpH = wasmSpGrow.reallocU32(entry._wasmHandle, nextCap, entry.length, onSpRef);
          } else {
            nextSpH = wasmSpGrow.allocU32(nextCap, onSpRef);
            if (nextSpH && entry.length > 0) {
              nextSpH.view.set(codes.subarray(0, entry.length));
            }
          }
          if (nextSpH) {
            entry._wasmHandle = nextSpH;
            codes = entry.codes = nextSpH.view;
            spGrown = true;
          }
        }
        if (!spGrown) {
          var nextCodes = new Uint32Array(nextCap);
          if (entry.length > 0) {
            nextCodes.set(codes.subarray(0, entry.length));
          }
          codes = entry.codes = nextCodes;
        }
      }

      var cursor = entry.length;

      // Item 5: Reuse an existing lazyEncodedState on `field` instead of re-hashing strings!
      var dimRefs = lazyDimensionsByField[field];
      if (dimRefs && dimRefs.length) {
        var dimState = null;
        for (var dri = 0; dri < dimRefs.length; ++dri) {
          var candidate = dimRefs[dri]();
          if (candidate && candidate.codesLength === n) {
            dimState = candidate;
            break;
          }
        }
        if (dimState) {
          var dimCodeToValue = dimState.codeToValue;
          var dimCodeLen = dimCodeToValue.length;
          var dimMap = entry.dimState === dimState ? entry.dimCodeToSplit : null;
          if (!dimMap || dimMap.length < dimCodeLen) {
            var nextMapCap = (dimMap && dimMap.length) ? dimMap.length : 64;
            while (nextMapCap < dimCodeLen) nextMapCap <<= 1;
            var nextDimMap = new Int32Array(nextMapCap);
            nextDimMap.fill(-1);
            if (dimMap) nextDimMap.set(dimMap);
            dimMap = entry.dimCodeToSplit = nextDimMap;
            entry.dimState = dimState;
          }
          var dimCodes = dimState.codes;
          var dc, scCode;
          for (var di = cursor; di < n; ++di) {
            dc = dimCodes[di];
            scCode = dimMap[dc];
            if (scCode < 0) {
              scCode = dimMap[dc] = encodeSplitValue(entry, dimCodeToValue[dc]);
            }
            codes[di] = scCode;
          }
          entry.length = n;
          return entry;
        }
      }

      if (!columnarBatches.length) {
        fillSplitFromRows(codes, entry, field, cursor, n);
        entry.length = n;
        return entry;
      }

      var batchIndex, batch, segStart, segEnd, localStart, localEnd, col, accessor, i;
      for (batchIndex = 0; batchIndex < columnarBatches.length && cursor < n; ++batchIndex) {
        batch = columnarBatches[batchIndex];
        if (batch.end <= cursor) continue;
        if (batch.start >= n) break;
        if (cursor < batch.start) {
          var gapEnd = Math.min(batch.start, n);
          fillSplitFromRows(codes, entry, field, cursor, gapEnd);
          cursor = gapEnd;
          if (cursor >= n) break;
        }

        segStart = Math.max(cursor, batch.start);
        segEnd = Math.min(batch.end, n);
        localStart = segStart - batch.start;
        localEnd = segEnd - batch.start;
        col = batch.columns[field];

        if (Array.isArray(col) || ArrayBuffer.isView(col)) {
          for (i = localStart; i < localEnd; ++i) {
            codes[segStart + i - localStart] = encodeSplitValue(entry, col[i]);
          }
        } else {
          var splitDictChunks = resolveArrowDictionaryChunks(col);
          if (splitDictChunks) {
            var sChunkStart = 0;
            for (var scIdx = 0; scIdx < splitDictChunks.length; ++scIdx) {
              var sChunk = splitDictChunks[scIdx];
              var sChunkEnd = sChunkStart + sChunk.length;
              if (sChunkEnd <= localStart) {
                sChunkStart = sChunkEnd;
                continue;
              }
              if (sChunkStart >= localEnd) break;
              var sSubStart = localStart > sChunkStart ? localStart - sChunkStart : 0;
              var sSubEnd = localEnd < sChunkEnd ? localEnd - sChunkStart : sChunk.length;
              var sDstBase = segStart + (sChunkStart + sSubStart - localStart);
              var sDict = sChunk.dictionary;
              var sDictToCode = new Int32Array(sDict.length);
              sDictToCode.fill(-1);
              var sIndices = sChunk.values;
              var sDIdx, sCode;
              if (sChunk.nullCount === 0) {
                for (i = sSubStart; i < sSubEnd; ++i) {
                  sDIdx = sIndices[i];
                  sCode = sDictToCode[sDIdx];
                  if (sCode < 0) {
                    sCode = sDictToCode[sDIdx] = encodeSplitValue(entry, sDict.get(sDIdx));
                  }
                  codes[sDstBase + i - sSubStart] = sCode;
                }
              } else {
                var sNullBitmap = sChunk.nullBitmap;
                var sChunkOff = typeof sChunk.offset === 'number' ? sChunk.offset : 0;
                var sNullCode = -1;
                for (i = sSubStart; i < sSubEnd; ++i) {
                  var sBitIdx = sChunkOff + i;
                  if (!(sNullBitmap[sBitIdx >>> 3] & (1 << (sBitIdx & 7)))) {
                    if (sNullCode < 0) sNullCode = encodeSplitValue(entry, null);
                    codes[sDstBase + i - sSubStart] = sNullCode;
                  } else {
                    sDIdx = sIndices[i];
                    sCode = sDictToCode[sDIdx];
                    if (sCode < 0) {
                      sCode = sDictToCode[sDIdx] = encodeSplitValue(entry, sDict.get(sDIdx));
                    }
                    codes[sDstBase + i - sSubStart] = sCode;
                  }
                }
              }
              sChunkStart = sChunkEnd;
            }
          } else {
            var splitUtf8Chunks = resolveArrowUtf8Chunks(col);
            var splitUtf8Vals = splitUtf8Chunks ? extractArrowUtf8Range(splitUtf8Chunks, localStart, localEnd - localStart) : null;
            if (splitUtf8Vals) {
              for (i = 0; i < splitUtf8Vals.length; ++i) {
                codes[segStart + i] = encodeSplitValue(entry, splitUtf8Vals[i]);
              }
            } else if (batch.accessors && batch.accessors[field]) {
              accessor = batch.accessors[field];
              for (i = localStart; i < localEnd; ++i) {
                codes[segStart + i - localStart] = encodeSplitValue(entry, accessor(i));
              }
            } else if (col != null) {
              for (i = localStart; i < localEnd; ++i) {
                codes[segStart + i - localStart] = encodeSplitValue(entry, getColumnValue(col, i));
              }
            } else {
              var unknownCode = encodeSplitValue(entry, undefined);
              codes.fill(unknownCode, segStart, segEnd);
            }
          }
        }

        cursor = segEnd;
      }

      if (cursor < n) {
        fillSplitFromRows(codes, entry, field, cursor, n);
      }

      entry.length = n;
      return entry;
    }

    function appendData(newData) {
      var offset = data.length;
      data.length = offset + newData.length;
      var batch = getColumnarBatch(newData);
      if (batch) {
        for (var key in batch.rows) {
          if (Object.prototype.hasOwnProperty.call(batch.rows, key)) {
            data[offset + Number(key)] = batch.rows[key];
            anyRowMaterialized = true;
          }
        }
        return;
      }
      if (newData.length) {
        anyRowMaterialized = true;
      }
      for (var i = 0; i < newData.length; ++i) {
        data[offset + i] = newData[i];
      }
    }

    function rememberColumnarBatch(newData, n0, n1) {
      var batch = getColumnarBatch(newData);
      if (!batch) {
        return;
      }

      columnarBatches.push({
        batch: batch,
        accessors: batch.accessorsByField,
        columns: batch.columns,
        start: n0,
        end: n0 + n1
      });
    }

    function findColumnarBatch(rowIndex) {
      if (columnarBatches.length === 1) {
        var onlyBatch = columnarBatches[0];
        return rowIndex >= onlyBatch.start && rowIndex < onlyBatch.end
          ? onlyBatch
          : null;
      }

      var lo = 0,
          hi = columnarBatches.length;

      while (lo < hi) {
        var mid = lo + hi >>> 1,
            batch = columnarBatches[mid];
        if (rowIndex < batch.start) hi = mid;
        else if (rowIndex >= batch.end) lo = mid + 1;
        else return batch;
      }

      return null;
    }

    function hasAnyActiveDimensionFilters() {
      return filterStore.hasAnyActive();
    }

    function registerResetListener(listener) {
      resetListeners.push(listener);
      return listener;
    }

    function unregisterResetListener(listener) {
      var listenerIndex = resetListeners.indexOf(listener);
      if (listenerIndex >= 0) {
        resetListeners.splice(listenerIndex, 1);
      }
    }

    function markFilterListenersDirty() {
      if (batchedFilterResetPending) {
        return;
      }
      batchedFilterResetPending = true;
      for (var listenerIndex = 0; listenerIndex < resetListeners.length; ++listenerIndex) {
        resetListeners[listenerIndex]();
      }
    }

    // Returns:
    //   0 = no active filter listener outside dimSlot
    //   1 = at least one other listener exists, and ALL are built-in resettable groups
    //   2 = at least one other listener requires exact added/removed delta arrays
    function inspectOtherFilterListeners(dimSlot) {
      var hasResettable = false;
      for (var i = 0; i < filterListeners.length; ++i) {
        var l = filterListeners[i];
        if (l === cr_null) continue;
        if (l._xfilterDimSlot === dimSlot) continue;
        if (l._xfilterResettable === true) {
          hasResettable = true;
        } else {
          return 2;
        }
      }
      return hasResettable ? 1 : 0;
    }

    function notifyFilterListeners(filterSlot, added, removed, forceReset) {
      activeRowsDirty = true;
      activeCountDirty = true;
      if (filterSlot !== brushDimSlot) {
        invalidateBrushState();
      }
      if (transientFilterDepth > 0) {
        return;
      }
      if (batchedFilterDepth > 0) {
        batchedFilterEventPending = true;
        markFilterListenersDirty();
        return;
      }

      var li;
      if (forceReset) {
        for (li = 0; li < filterListeners.length; ++li) {
          filterListeners[li](filterSlot, added, removed, false, true);
        }
      } else {
        for (li = 0; li < filterListeners.length; ++li) {
          filterListeners[li](filterSlot, added, removed);
        }
      }
      triggerOnChange('filtered');
    }

    function flushBatchedFilterEvents() {
      if (!batchedFilterEventPending) {
        return;
      }
      batchedFilterEventPending = false;
      batchedFilterResetPending = false;
      triggerOnChange('filtered');
    }

    function batch(callback) {
      batchedFilterDepth += 1;
      try {
        return callback();
      } finally {
        batchedFilterDepth -= 1;
        if (!batchedFilterDepth) {
          flushBatchedFilterEvents();
        }
      }
    }

    function withTransientFilters(callback) {
      filterStore.ensureMaterialized(null);
      invalidateBrushState();
      transientFilterDepth += 1;
      try {
        return callback();
      } finally {
        transientFilterDepth -= 1;
        activeRowsDirty = true;
        activeCountDirty = true;
      }
    }

    function getRecord(rowIndex) {
      var row = data[rowIndex];
      if (row !== undefined) {
        return row;
      }

      if (!columnarBatches.length) {
        return rowIndex in data ? row : undefined;
      }

      var batch = findColumnarBatch(rowIndex);
      if (!batch) {
        return rowIndex in data ? row : undefined;
      }

      var batchRowIndex = rowIndex - batch.start;
      if (batch.batch.materialized && batch.batch.materialized[batchRowIndex]) {
        row = batch.batch.rows[batchRowIndex];
      } else {
        row = materializeColumnarRow(batch.batch, batchRowIndex);
      }
      data[rowIndex] = row;
      anyRowMaterialized = true;
      return row;
    }

    function materializeRowsByIndex(rowIndexes, fields) {
      var len = rowIndexes ? rowIndexes.length : 0;
      var out = new Array(len);
      var i, j, projected;
      if (!fields || !fields.length) {
        for (i = 0; i < len; ++i) {
          out[i] = getRecord(rowIndexes[i]);
        }
        return out;
      }
      var taken = takeColumns(rowIndexes, fields);
      var cols = taken.columns;
      var fieldCount = fields.length;
      var colList = new Array(fieldCount);
      for (j = 0; j < fieldCount; ++j) {
        colList[j] = cols[fields[j]];
      }
      for (i = 0; i < len; ++i) {
        projected = {};
        for (j = 0; j < fieldCount; ++j) {
          projected[fields[j]] = colList[j][i];
        }
        out[i] = projected;
      }
      return out;
    }

    function getFieldValue(rowIndex, field) {
      var row = data[rowIndex];
      if (row !== undefined) {
        return row ? row[field] : undefined;
      }

      if (columnarBatches.length) {
        var batch = findColumnarBatch(rowIndex);
        if (batch) {
          var batchRowIndex = rowIndex - batch.start;
          if (batch.accessors && batch.accessors[field]) {
            return batch.accessors[field](batchRowIndex);
          }
          if (Object.prototype.hasOwnProperty.call(batch.columns, field)) {
            return getColumnValue(batch.columns[field], batchRowIndex);
          }
        }
      }

      row = getRecord(rowIndex);
      return row ? row[field] : undefined;
    }

    function resolveReduceMetricSpec(add, remove, initial) {
      var metricSpec = add && add._xfilterMetricSpec;
      if (!metricSpec || metricSpec !== (remove && remove._xfilterMetricSpec) || metricSpec !== (initial && initial._xfilterMetricSpec)) {
        return null;
      }
      var splitField = add._xfilterSplitField || null;
      if (splitField && (splitField !== remove._xfilterSplitField || splitField !== initial._xfilterSplitField)) {
        return null;
      }
      return {
        metrics: metricSpec,
        splitField: splitField
      };
    }

    function materializeAllRecords() {
      if (!columnarBatches.length) {
        return;
      }
      for (var rowIndex = 0; rowIndex < n; ++rowIndex) {
        getRecord(rowIndex);
      }
    }

    function copyFieldValuesFromRows(target, targetOffset, field, start, end) {
      for (var i = start; i < end; ++i) {
        target[targetOffset++] = getRecord(i)[field];
      }
      return targetOffset;
    }

    function extractColumnValues(field, start, count) {
      if (!count) {
        return [];
      }

      var values = new Array(count),
          cursor = start,
          targetOffset = 0,
          end = start + count;

      if (!columnarBatches.length) {
        copyFieldValuesFromRows(values, 0, field, start, end);
        return values;
      }

      for (var batchIndex = 0; batchIndex < columnarBatches.length && cursor < end; ++batchIndex) {
        var batch = columnarBatches[batchIndex];

        if (batch.end <= cursor) {
          continue;
        }

        if (batch.start >= end) {
          break;
        }

        if (cursor < batch.start) {
          var gapEnd = Math.min(batch.start, end);
          targetOffset = copyFieldValuesFromRows(values, targetOffset, field, cursor, gapEnd);
          cursor = gapEnd;
          if (cursor >= end) {
            break;
          }
        }

        var segmentStart = Math.max(cursor, batch.start),
            segmentEnd = Math.min(batch.end, end),
            accessor = batch.accessors && batch.accessors[field],
            column = batch.columns[field];

        var valueIndex;
        if (accessor) {
          for (valueIndex = segmentStart; valueIndex < segmentEnd; ++valueIndex) {
            values[targetOffset++] = accessor(valueIndex - batch.start);
          }
        } else if (column != null) {
          for (valueIndex = segmentStart; valueIndex < segmentEnd; ++valueIndex) {
            values[targetOffset++] = getColumnValue(column, valueIndex - batch.start);
          }
        } else {
          targetOffset = copyFieldValuesFromRows(values, targetOffset, field, segmentStart, segmentEnd);
        }

        cursor = segmentEnd;
      }

      if (cursor < end) {
        copyFieldValuesFromRows(values, targetOffset, field, cursor, end);
      }

      return values;
    }

    function findSingleColumnAccessorSegment(field, start, count) {
      if (!count || !columnarBatches.length) {
        return null;
      }

      var end = start + count;

      for (var batchIndex = 0; batchIndex < columnarBatches.length; ++batchIndex) {
        var batch = columnarBatches[batchIndex];

        if (batch.end <= start) {
          continue;
        }

        if (batch.start > start) {
          return null;
        }

        if (batch.end < end) {
          return null;
        }

        var directColumn = batch.columns[field];
        var isDirectIndexable = Array.isArray(directColumn) || ArrayBuffer.isView(directColumn);
        var arrowDictChunks = !isDirectIndexable ? resolveArrowDictionaryChunks(directColumn) : null;
        var arrowUtf8Chunks = !isDirectIndexable && !arrowDictChunks ? resolveArrowUtf8Chunks(directColumn) : null;
        if (!isDirectIndexable && !arrowDictChunks && !arrowUtf8Chunks && (!batch.accessors || !batch.accessors[field])) {
          return null;
        }

        return {
          accessor: batch.accessors ? batch.accessors[field] : null,
          arrowDictChunks: arrowDictChunks,
          arrowUtf8Chunks: arrowUtf8Chunks,
          column: isDirectIndexable ? directColumn : null,
          offset: start - batch.start
        };
      }

      return null;
    }

    // Adds the specified new records to this crossfilter.
    function add(newData) {
      var n0 = n,
          n1 = newData.length;

      // If there's actually new data to add…
      // Merge the new data into the existing data.
      // Lengthen the filter bitset to handle the new records.
      // Notify listeners (dimensions and groups) that new data is available.
      if (n1) {
        invalidateBrushState();
        appendData(newData);
        rememberColumnarBatch(newData, n0, n1);
        filterStore.lengthen(n += n1);
        activeRowsDirty = true;
        activeCountDirty = true;
        dataListeners.forEach(function(l) { l(newData, n0, n1); });
        triggerOnChange('dataAdded');
      }

      return crossfilter;
    }

    function canCompactColumnarOnRemove() {
      if (!columnarBatches.length || anyRowMaterialized) return false;
      var expectedStart = 0;
      for (var b = 0; b < columnarBatches.length; ++b) {
        var cb = columnarBatches[b];
        if (cb.start !== expectedStart) return false;
        if (!cb.batch || !cb.batch.rowFactory || !cb.batch.rowFactory._xfilterDefaultRowFactory) return false;
        expectedStart = cb.end;
      }
      return expectedStart === n;
    }

    function collectColumnarFields() {
      var seen = Object.create(null);
      var fields = [];
      for (var b = 0; b < columnarBatches.length; ++b) {
        var batchFields = columnarBatches[b].batch.fields;
        for (var f = 0; f < batchFields.length; ++f) {
          var name = batchFields[f];
          if (!seen[name]) {
            seen[name] = true;
            fields.push(name);
          }
        }
      }
      return fields;
    }

    // Removes all records that match the current filters, or if a predicate function is passed,
    // removes all records matching the predicate (ignoring filters).
    function removeData(predicate) {
      filterStore.ensureMaterialized(null);
      invalidateBrushState();
      var usePred = typeof predicate === 'function',
          indexOnlyPred = !usePred || predicate._xfilterIndexOnly === true,
          compactColumnar = indexOnlyPred && canCompactColumnarOnRemove();

      if (!compactColumnar) {
        materializeAllRecords();
      }

      var // Mapping from old record indexes to new indexes (after records removed)
          newIndex = new Array(n),
          removed = [],
          keptIndexes = compactColumnar ? new Uint32Array(n) : null,
          keptCount = 0;

      if (compactColumnar) {
        for (var ci = 0; ci < n; ++ci) {
          var dropRow = usePred ? predicate(undefined, ci) : filterStore.isActive(ci);
          if (dropRow) {
            removed.push(ci);
            newIndex[ci] = REMOVED_INDEX;
          } else {
            newIndex[ci] = keptCount;
            keptIndexes[keptCount++] = ci;
          }
        }
      } else {
        for (var index1 = 0, index2 = 0; index1 < n; ++index1) {
          if (usePred ? predicate(getRecord(index1), index1) : filterStore.isActive(index1)) {
            removed.push(index1);
            newIndex[index1] = REMOVED_INDEX;
          } else {
            newIndex[index1] = index2++;
          }
        }
      }

      // Build compacted columnar batch BEFORE notifying listeners & rewriting filters/data
      var nextColumnarBatch = null;
      if (compactColumnar && keptCount > 0) {
        var allFields = collectColumnarFields();
        var compacted = takeColumns(keptIndexes.subarray(0, keptCount), allFields);
        var compactedProxy = rowsFromColumns(compacted.columns, { fields: allFields, length: keptCount });
        var compactedMeta = getColumnarBatch(compactedProxy);
        nextColumnarBatch = {
          batch: compactedMeta,
          accessors: compactedMeta.accessorsByField,
          columns: compactedMeta.columns,
          start: 0,
          end: keptCount
        };
      }

      // Remove all matching records from groups.
      filterListeners.forEach(function(l) { l(null, [], removed, true); });

      // Update indexes.
      removeDataListeners.forEach(function(l) { l(newIndex); });

      // Remove old filters and data by overwriting.
      if (compactColumnar) {
        filterStore.compact(newIndex, keptCount, REMOVED_INDEX);
        n = keptCount;
        data = new Array(keptCount);
        columnarBatches = nextColumnarBatch ? [nextColumnarBatch] : [];
        anyRowMaterialized = false;
      } else {
        for (var index3 = 0, index4 = 0; index3 < n; ++index3) {
          if (newIndex[index3] !== REMOVED_INDEX) {
            if (index3 !== index4) data[index4] = data[index3];
            ++index4;
          }
        }
        filterStore.compact(newIndex, index4, REMOVED_INDEX);
        data.length = n = index4;
        columnarBatches = [];
      }

      var wasmCleanup = getExistingWasmEngine();
      if (wasmCleanup) {
        var rk;
        for (rk in numericColumns) {
          if (numericColumns[rk]._wasmHandle) wasmCleanup.freeHandle(numericColumns[rk]._wasmHandle);
          if (numericColumns[rk]._wasmMirror) wasmCleanup.freeHandle(numericColumns[rk]._wasmMirror);
        }
        for (rk in splitColumns) {
          if (splitColumns[rk]._wasmHandle) wasmCleanup.freeHandle(splitColumns[rk]._wasmHandle);
          if (splitColumns[rk]._wasmMirror) wasmCleanup.freeHandle(splitColumns[rk]._wasmMirror);
        }
      }
      numericColumns = Object.create(null);
      splitColumns = Object.create(null);
      activeRowsDirty = true;
      activeCountDirty = true;
      triggerOnChange('dataRemoved');
    }

    function buildIgnoreIdMap(dimensions) {
      if (!dimensions || !dimensions.length) {
        return null;
      }
      var map = Object.create(null);
      for (var d = 0, len = dimensions.length; d < len; d++) {
        map[dimensions[d].id()] = true;
      }
      return map;
    }

    // Return true if the data element at index i is filtered IN.
    // Optionally, ignore the filters of any dimensions in the ignore_dimensions list.
    function isElementFiltered(i, ignore_dimensions) {
      var ignoreMap = buildIgnoreIdMap(ignore_dimensions);
      return ignoreMap ? filterStore.isActiveIgnoring(i, ignoreMap) : filterStore.isActive(i);
    }

    // Adds a new dimension with the specified value accessor function.
    function dimension(value, iterable) {
      var accessorPath,
          isStringField = typeof value === 'string';

      if (isStringField) {
        accessorPath = value;
        value = function(d) { return result(d, accessorPath); };
      } else if (typeof value === 'function') {
        accessorPath = tryExtractAccessorPath(value);
      }

      var dimension = {
        filter: filter,
        filterExact: filterExact,
        filterIn: filterIn,
        filterRange: filterRange,
        filterFunction: filterFunction,
        filterAll: filterAll,
        currentFilter: currentFilter,
        hasCurrentFilter: hasCurrentFilter,
        top: top,
        topIndex: topIndex,
        bottom: bottom,
        bottomIndex: bottomIndex,
        group: group,
        groupAll: groupAll,
        dispose: dispose,
        remove: dispose, // for backwards-compatibility
        accessor: value,
        id: function() { return id; },
        _bounds: readDimensionBounds
      };

      var dimSlot, // 1-bit filter slot in filterStore
          id, // unique ID for this dimension (reused when dimensions are disposed)
          values, // sorted, cached array
          index, // maps sorted value index -> record index (in data)
          newValues, // temporary array storing newly-added values
          newIndex, // temporary array storing newly-added index
          iterablesIndexCount,
          iterablesIndexFilterStatus,
          iterablesEmptyRows = [],
          sortRange = function(len) {
            var range = cr_range(len);
            if (len <= 1) return range;
            var first = newValues[0];
            var firstType = typeof first;
            var i, v;
            if (firstType === 'number') {
              var allNum = first === first;
              for (i = 1; allNum && i < len; ++i) {
                v = newValues[i];
                if (typeof v !== 'number' || v !== v) allNum = false;
              }
              if (allNum) {
                return range.sort(function(A, B) {
                  var va = newValues[A], vb = newValues[B];
                  return va < vb ? -1 : va > vb ? 1 : A - B;
                });
              }
            } else if (firstType === 'string') {
              var allStr = true;
              for (i = 1; i < len; ++i) {
                if (typeof newValues[i] !== 'string') { allStr = false; break; }
              }
              if (allStr) {
                return range.sort(function(A, B) {
                  var va = newValues[A], vb = newValues[B];
                  return va < vb ? -1 : va > vb ? 1 : A - B;
                });
              }
            } else if (first instanceof Date) {
              var times = new Float64Array(len);
              var t0 = first.getTime();
              var allDate = t0 === t0;
              times[0] = t0;
              for (i = 1; allDate && i < len; ++i) {
                v = newValues[i];
                if (!(v instanceof Date)) { allDate = false; break; }
                var tv = v.getTime();
                if (tv !== tv) { allDate = false; break; }
                times[i] = tv;
              }
              if (allDate) {
                return range.sort(function(A, B) {
                  var va = times[A], vb = times[B];
                  return va < vb ? -1 : va > vb ? 1 : A - B;
                });
              }
            }
            return range.sort(function(A, B) {
              var order = compareNaturalOrder(newValues[A], newValues[B]);
              return order || A - B;
            });
          },
          refilter = xfilterFilter.filterAll, // for recomputing filter
          refilterFunction, // the custom filter function in use
          filterValue, // the value used for filtering (value, array, function or undefined)
          filterValuePresent, // true if filterValue contains something
          filterMode = 'all',
          filterInValues = null,
          exactRangeCache = new Map(),
          lazyFilterTargetCodes = null,
          lazyFilterTargetCodesVersion = 0,
          lazyEncodedState = null,
          rawNumericState = null,
          deferredInit = false,
          indexListeners = [], // when data is added
          dimensionGroups = [],
          lo0 = 0,
          hi0 = 0,
          t = 0,
          k;

      function normalizeExactFilterValues(filterValues) {
        var uniqueValues = Array.from(new Set(filterValues));
        uniqueValues.sort(compareNaturalOrder);
        return uniqueValues;
      }

      function isLazyEncodedValue(valueToEncode) {
        var valueType = typeof valueToEncode;
        return valueToEncode == null
          || valueType === 'string'
          || valueType === 'number'
          || valueType === 'boolean'
          || valueType === 'bigint';
      }

      // ==========================================================================
      // Lazy encoded dimension path — semantic safety contract
      //
      // The lazy path stores dimension values as integer codes and defers
      // materialization of sorted values/index. All optimizations in this path
      // must preserve these invariants:
      //
      // 1. ORDERING: filterRange must use compareNaturalOrder, not raw JS < / >=,
      //    because mixed-type dimensions have type-rank ordering that differs
      //    from JS coercion. The gate is hasLazyEncodedGroupingSupport().
      //
      // 2. EQUALITY: filterExact and filterIn use Map-based code lookup, which
      //    uses SameValueZero. This differs from compareNaturalOrder for null/0
      //    (they are distinct in SameValueZero but equivalent in natural order).
      //    This is an intentional semantic tightening: null means null.
      //
      // 3. FILTER LIFECYCLE: reduce functions receive a third argument (noPrior)
      //    that distinguishes "new data" from "filter toggle." The lazy path
      //    must preserve this via resetNeeded + resetMany/resetOne, not by
      //    skipping reduce calls.
      //
      // 4. NOTIFICATION: filter changes must fire onChange('filtered') even when
      //    no filterListeners (groups) exist. Check callbacks.length too.
      //
      // 5. COUNTS: codeCounts must stay consistent through append, remove, and
      //    compaction. lazyCodesSelectAllRows depends on accurate counts.
      //
      // When in doubt, materialize. The materialized path is always correct.
      // ==========================================================================

      function tryEncodeNumericTypedArrayFast(source, length, codes, codeToValue, valueToCode) {
        var min = source[0], max = min, i, v;
        for (i = 0; i < length; ++i) {
          v = source[i];
          if (v - v !== 0) return null; // NaN or +/-Infinity -> use general Map path
          if (v < min) min = v;
          else if (v > max) max = v;
        }

        var range = max - min;
        var step = numericStep(range, 65536);
        var c, codeCounts;
        if (step > 0) {
          var span = Math.round(range / step);
          if (span >= 0 && span <= 65536) {
            var invStep = 1 / step;
            var lut = new Uint32Array(span + 1);
            var countCap = span + 2;
            if (countCap < 64) countCap = 64;
            codeCounts = new Uint32Array(countCap);
            var aligned = true;
            var nextCode = 1;
            for (i = 0; i < length; ++i) {
              v = source[i];
              var diff = v - min;
              var idx = step === 1 ? (diff | 0) : Math.round(diff * invStep);
              if (idx < 0 || idx > span || min + idx * step !== v) {
                aligned = false;
                break;
              }
              c = lut[idx];
              if (c === 0) {
                c = nextCode++;
                lut[idx] = c;
                var normV = v === 0 ? 0 : v;
                codeToValue.push(normV);
                valueToCode.set(normV, c);
              }
              codes[i] = c;
              ++codeCounts[c];
            }
            if (aligned) {
              return codeCounts;
            }
            codeToValue.length = 1;
            valueToCode.clear();
          }
        }

        // General finite numeric open-addressing hash table (handles up to 32,768 unique floats without Map boxing)
        var cap = 1024;
        var mask = cap - 1;
        var limit = cap >>> 1;
        var hKeys = new Float64Array(cap);
        hKeys.fill(NaN);
        var hVals = new Uint32Array(cap);
        codeCounts = new Uint32Array(64);
        var next = 1;

        for (i = 0; i < length; ++i) {
          v = source[i];
          if (v === 0) v = 0; // normalize -0 to +0 to match Map SameValueZero
          var h = numericHash(v) & mask;
          var found = 0;
          var probes = 0;
          for (;;) {
            var hk = hKeys[h];
            if (hk === v) {
              found = hVals[h];
              break;
            }
            if (hk !== hk) {
              if (next > limit) {
                if (cap >= 65536) {
                  codeToValue.length = 1;
                  valueToCode.clear();
                  return null; // > 32,768 unique floats -> fall back to JS Map
                }
                var newCap = cap << 1;
                var newMask = newCap - 1;
                var newKeys = new Float64Array(newCap);
                newKeys.fill(NaN);
                var newVals = new Uint32Array(newCap);
                for (var r = 0; r < cap; ++r) {
                  var rk = hKeys[r];
                  if (rk === rk) {
                    var rh = numericHash(rk) & newMask;
                    while (newKeys[rh] === newKeys[rh]) rh = (rh + 1) & newMask;
                    newKeys[rh] = rk;
                    newVals[rh] = hVals[r];
                  }
                }
                cap = newCap;
                mask = newMask;
                limit = cap >>> 1;
                hKeys = newKeys;
                hVals = newVals;
                h = numericHash(v) & mask;
                while (hKeys[h] === hKeys[h]) h = (h + 1) & mask;
              }
              found = next++;
              hKeys[h] = v;
              hVals[h] = found;
              codeToValue.push(v);
              valueToCode.set(v, found);
              if (found >= codeCounts.length) {
                var nextCCap = codeCounts.length << 1;
                while (nextCCap <= found) nextCCap <<= 1;
                var nextC = new Uint32Array(nextCCap);
                nextC.set(codeCounts);
                codeCounts = nextC;
              }
              break;
            }
            if (++probes > 32) {
              codeToValue.length = 1;
              valueToCode.clear();
              return null;
            }
            h = (h + 1) & mask;
          }
          codes[i] = found;
          ++codeCounts[found];
        }
        return codeCounts;
      }

      function allocLazyCodes(capacity) {
        var wasm = getActiveWasmEngine();
        if (wasm) {
          var h = wasm.allocU32(capacity, null);
          if (h) return { codes: h.view, handle: h };
        }
        return { codes: new Uint32Array(capacity), handle: null };
      }

      function bindLazyCodesHandle(state, handle) {
        state._wasmHandle = handle;
        if (handle) {
          handle.onRefresh = function(v) { state.codes = v; };
        }
        return state;
      }

      function freeLazyCodesHandles(state) {
        if (!state) return;
        var wasm = getExistingWasmEngine();
        if (wasm) {
          if (state._wasmHandle) wasm.freeHandle(state._wasmHandle);
          if (state._wasmMirror) wasm.freeHandle(state._wasmMirror);
        }
        state._wasmHandle = null;
        state._wasmMirror = null;
      }

      function growLazyCodes(state, existingLength, newLength) {
        var codes = state.codes;
        if (newLength <= codes.length) return codes;
        var nextCapacity = codes.length || 64;
        while (nextCapacity < newLength) nextCapacity <<= 1;
        var wasm = getActiveWasmEngine();
        if (wasm) {
          var onRef = function(v) { state.codes = v; };
          var nextH;
          if (state._wasmHandle && state._wasmHandle.alive) {
            nextH = wasm.reallocU32(state._wasmHandle, nextCapacity, existingLength, onRef);
          } else {
            if (state._wasmMirror) {
              wasm.freeHandle(state._wasmMirror);
              state._wasmMirror = null;
            }
            nextH = wasm.allocU32(nextCapacity, onRef);
            if (nextH && existingLength > 0) {
              nextH.view.set(codes.subarray(0, existingLength));
            }
          }
          if (nextH) {
            state._wasmHandle = nextH;
            state.codes = nextH.view;
            return nextH.view;
          }
        }
        var nextCodes = new Uint32Array(nextCapacity);
        nextCodes.set(codes.subarray(0, existingLength));
        state.codes = nextCodes;
        return nextCodes;
      }

      function freeRawNumericHandles(state) {
        if (!state) return;
        var wasm = getExistingWasmEngine();
        if (wasm) {
          if (state._wasmHandle) wasm.freeHandle(state._wasmHandle);
          if (state._wasmMirror) wasm.freeHandle(state._wasmMirror);
        }
        state._wasmHandle = null;
        state._wasmMirror = null;
      }

      function getRawNumericValues() {
        return rawNumericState.numCol ? rawNumericState.numCol.values : rawNumericState.values;
      }

      function createLazyEncodedStateFromSource(source, accessor, offset, length) {
        if (!accessorPath || iterable) {
          return null;
        }

        var codesCapacity = length < 64 ? 64 : length,
            alloc = allocLazyCodes(codesCapacity),
            codes = alloc.codes,
            valueToCode = new Map(),
            codeToValue = [undefined],
            codeCounts = new Uint32Array(64),
            hasUnorderable = false,
            isPureNumeric = true,
            isPureString = true,
            i,
            valueToEncode,
            code;

        function failAlloc() {
          if (alloc.handle) {
            var w = getExistingWasmEngine();
            if (w) w.freeHandle(alloc.handle);
          }
          return null;
        }

        if (source && offset === 0 && length >= 256 && ArrayBuffer.isView(source) && (isFloatTypedArray(source) || isGuaranteedFiniteTypedArray(source))) {
          var fastNumCounts = tryEncodeNumericTypedArrayFast(source, length, codes, codeToValue, valueToCode);
          if (fastNumCounts) {
            var fastMarksCap = codeToValue.length < 64 ? 64 : codeToValue.length;
            return bindLazyCodesHandle({
              codeCounts: fastNumCounts,
              codeRank: null,
              codeRankVersion: -1,
              codesLength: length,
              codeToValue: codeToValue,
              codes: codes,
              dictVersion: 1,
              hasActiveFilterMask: false,
              hasUnorderable: false,
              isPureNumeric: true,
              isPureString: false,
              lastSelectedCount: -1,
              selectionMarkVersion: 1,
              selectionMarks: new Uint32Array(fastMarksCap),
              valueToCode: valueToCode,
              version: 1
            }, alloc.handle);
          }
        }

        if (source) {
          if (offset === 0) {
            for (i = 0; i < length; ++i) {
              valueToEncode = source[i];
              code = valueToCode.get(valueToEncode);
              if (code === undefined) {
                if (!isLazyEncodedValue(valueToEncode)) {
                  return failAlloc();
                }
                code = codeToValue.length;
                valueToCode.set(valueToEncode, code);
                codeToValue.push(valueToEncode);
                if (valueToEncode === undefined || !(valueToEncode >= valueToEncode)) {
                  hasUnorderable = true;
                  isPureNumeric = false;
                  isPureString = false;
                } else if (typeof valueToEncode === 'number') {
                  isPureString = false;
                } else if (typeof valueToEncode === 'string') {
                  isPureNumeric = false;
                } else {
                  isPureNumeric = false;
                  isPureString = false;
                }
                if (code >= codeCounts.length) {
                  var nextCountCap0 = codeCounts.length << 1;
                  while (nextCountCap0 <= code) nextCountCap0 <<= 1;
                  var nextCounts0 = new Uint32Array(nextCountCap0);
                  nextCounts0.set(codeCounts);
                  codeCounts = nextCounts0;
                }
              }
              codes[i] = code;
              ++codeCounts[code];
            }
          } else {
            for (i = 0; i < length; ++i) {
              valueToEncode = source[offset + i];
              code = valueToCode.get(valueToEncode);
              if (code === undefined) {
                if (!isLazyEncodedValue(valueToEncode)) {
                  return failAlloc();
                }
                code = codeToValue.length;
                valueToCode.set(valueToEncode, code);
                codeToValue.push(valueToEncode);
                if (valueToEncode === undefined || !(valueToEncode >= valueToEncode)) {
                  hasUnorderable = true;
                  isPureNumeric = false;
                  isPureString = false;
                } else if (typeof valueToEncode === 'number') {
                  isPureString = false;
                } else if (typeof valueToEncode === 'string') {
                  isPureNumeric = false;
                } else {
                  isPureNumeric = false;
                  isPureString = false;
                }
                if (code >= codeCounts.length) {
                  var nextCountCap1 = codeCounts.length << 1;
                  while (nextCountCap1 <= code) nextCountCap1 <<= 1;
                  var nextCounts1 = new Uint32Array(nextCountCap1);
                  nextCounts1.set(codeCounts);
                  codeCounts = nextCounts1;
                }
              }
              codes[i] = code;
              ++codeCounts[code];
            }
          }
        } else {
          for (i = 0; i < length; ++i) {
            valueToEncode = accessor(offset + i);
            code = valueToCode.get(valueToEncode);
            if (code === undefined) {
              if (!isLazyEncodedValue(valueToEncode)) {
                return failAlloc();
              }
              code = codeToValue.length;
              valueToCode.set(valueToEncode, code);
              codeToValue.push(valueToEncode);
              if (valueToEncode === undefined || !(valueToEncode >= valueToEncode)) {
                hasUnorderable = true;
                isPureNumeric = false;
                isPureString = false;
              } else if (typeof valueToEncode === 'number') {
                isPureString = false;
              } else if (typeof valueToEncode === 'string') {
                isPureNumeric = false;
              } else {
                isPureNumeric = false;
                isPureString = false;
              }
              if (code >= codeCounts.length) {
                var nextCountCap2 = codeCounts.length << 1;
                while (nextCountCap2 <= code) nextCountCap2 <<= 1;
                var nextCounts2 = new Uint32Array(nextCountCap2);
                nextCounts2.set(codeCounts);
                codeCounts = nextCounts2;
              }
            }
            codes[i] = code;
            ++codeCounts[code];
          }
        }

        var marksCap = codeToValue.length < 64 ? 64 : codeToValue.length;
        return bindLazyCodesHandle({
          codeCounts: codeCounts,
          codeRank: null,
          codeRankVersion: -1,
          codesLength: length,
          codeToValue: codeToValue,
          codes: codes,
          dictVersion: 1,
          hasActiveFilterMask: false,
          hasUnorderable: hasUnorderable,
          isPureNumeric: isPureNumeric,
          isPureString: isPureString,
          lastSelectedCount: -1,
          selectionMarkVersion: 1,
          selectionMarks: new Uint32Array(marksCap),
          valueToCode: valueToCode,
          version: 1
        }, alloc.handle);
      }

      function createLazyEncodedStateFromArrowDict(chunks, startOffset, length) {
        if (!accessorPath || iterable) {
          return null;
        }

        var codesCapacity = length < 64 ? 64 : length,
            alloc = allocLazyCodes(codesCapacity),
            codes = alloc.codes,
            valueToCode = new Map(),
            codeToValue = [undefined],
            codeCounts = new Uint32Array(64),
            hasUnorderable = false,
            isPureNumeric = true,
            isPureString = true,
            localEnd = startOffset + length,
            chunkStart = 0,
            outIdx = 0,
            nullCode = -1,
            c,
            j,
            dIdx,
            code,
            val;

        function failDictAlloc() {
          if (alloc.handle) {
            var w = getExistingWasmEngine();
            if (w) w.freeHandle(alloc.handle);
          }
          return null;
        }

        for (c = 0; c < chunks.length && outIdx < length; ++c) {
          var chunk = chunks[c];
          var chunkEnd = chunkStart + chunk.length;
          if (chunkEnd <= startOffset) {
            chunkStart = chunkEnd;
            continue;
          }
          if (chunkStart >= localEnd) break;
          var subStart = startOffset > chunkStart ? startOffset - chunkStart : 0;
          var subEnd = localEnd < chunkEnd ? localEnd - chunkStart : chunk.length;
          var dict = chunk.dictionary;
          var dictLen = dict.length;
          var dictToCode = new Int32Array(dictLen);
          dictToCode.fill(-1);
          var indices = chunk.values;

          if (chunk.nullCount === 0) {
            for (j = subStart; j < subEnd; ++j) {
              dIdx = indices[j];
              code = dictToCode[dIdx];
              if (!(code >= 0)) {
                if (dIdx < 0 || dIdx >= dictLen) return failDictAlloc();
                val = dict.get(dIdx);
                code = valueToCode.get(val);
                if (code === undefined) {
                  if (!isLazyEncodedValue(val)) return failDictAlloc();
                  code = codeToValue.length;
                  valueToCode.set(val, code);
                  codeToValue.push(val);
                  if (val === undefined || !(val >= val)) {
                    hasUnorderable = true;
                    isPureNumeric = false;
                    isPureString = false;
                  } else if (typeof val === 'number') {
                    isPureString = false;
                  } else if (typeof val === 'string') {
                    isPureNumeric = false;
                  } else {
                    isPureNumeric = false;
                    isPureString = false;
                  }
                  if (code >= codeCounts.length) {
                    var nextCapA = codeCounts.length << 1;
                    while (nextCapA <= code) nextCapA <<= 1;
                    var nextCountsA = new Uint32Array(nextCapA);
                    nextCountsA.set(codeCounts);
                    codeCounts = nextCountsA;
                  }
                }
                dictToCode[dIdx] = code;
              }
              codes[outIdx++] = code;
              ++codeCounts[code];
            }
          } else {
            var nullBitmap = chunk.nullBitmap;
            var chunkOff = typeof chunk.offset === 'number' ? chunk.offset : 0;
            for (j = subStart; j < subEnd; ++j) {
              var bitIdx = chunkOff + j;
              if (!(nullBitmap[bitIdx >>> 3] & (1 << (bitIdx & 7)))) {
                if (nullCode < 0) {
                  code = valueToCode.get(null);
                  if (code === undefined) {
                    code = codeToValue.length;
                    valueToCode.set(null, code);
                    codeToValue.push(null);
                    isPureNumeric = false;
                    isPureString = false;
                    if (code >= codeCounts.length) {
                      var nextCapN = codeCounts.length << 1;
                      while (nextCapN <= code) nextCapN <<= 1;
                      var nextCountsN = new Uint32Array(nextCapN);
                      nextCountsN.set(codeCounts);
                      codeCounts = nextCountsN;
                    }
                  }
                  nullCode = code;
                }
                codes[outIdx++] = nullCode;
                ++codeCounts[nullCode];
              } else {
                dIdx = indices[j];
                code = dictToCode[dIdx];
                if (!(code >= 0)) {
                  if (dIdx < 0 || dIdx >= dictLen) return failDictAlloc();
                  val = dict.get(dIdx);
                  code = valueToCode.get(val);
                  if (code === undefined) {
                    if (!isLazyEncodedValue(val)) return failDictAlloc();
                    code = codeToValue.length;
                    valueToCode.set(val, code);
                    codeToValue.push(val);
                    if (val === undefined || !(val >= val)) {
                      hasUnorderable = true;
                      isPureNumeric = false;
                      isPureString = false;
                    } else if (typeof val === 'number') {
                      isPureString = false;
                    } else if (typeof val === 'string') {
                      isPureNumeric = false;
                    } else {
                      isPureNumeric = false;
                      isPureString = false;
                    }
                    if (code >= codeCounts.length) {
                      var nextCapB = codeCounts.length << 1;
                      while (nextCapB <= code) nextCapB <<= 1;
                      var nextCountsB = new Uint32Array(nextCapB);
                      nextCountsB.set(codeCounts);
                      codeCounts = nextCountsB;
                    }
                  }
                  dictToCode[dIdx] = code;
                }
                codes[outIdx++] = code;
                ++codeCounts[code];
              }
            }
          }
          chunkStart = chunkEnd;
        }

        if (outIdx !== length) {
          return failDictAlloc();
        }

        var marksCap = codeToValue.length < 64 ? 64 : codeToValue.length;
        return bindLazyCodesHandle({
          codeCounts: codeCounts,
          codeRank: null,
          codeRankVersion: -1,
          codesLength: length,
          codeToValue: codeToValue,
          codes: codes,
          dictVersion: 1,
          hasActiveFilterMask: false,
          hasUnorderable: hasUnorderable,
          isPureNumeric: isPureNumeric,
          isPureString: isPureString,
          lastSelectedCount: -1,
          selectionMarkVersion: 1,
          selectionMarks: new Uint32Array(marksCap),
          valueToCode: valueToCode,
          version: 1
        }, alloc.handle);
      }

      function ensureLazySelectionMarksSize(size) {
        if (lazyEncodedState.selectionMarks.length >= size) {
          return;
        }

        var nextCap = lazyEncodedState.selectionMarks.length || 64;
        while (nextCap < size) nextCap <<= 1;
        var nextMarks = new Uint32Array(nextCap);
        nextMarks.set(lazyEncodedState.selectionMarks);
        lazyEncodedState.selectionMarks = nextMarks;
      }

      function growLazyCodeCounts(codeCounts, minLength) {
        var nextCap = codeCounts.length || 64;
        while (nextCap < minLength) nextCap <<= 1;
        var nextCounts = new Uint32Array(nextCap);
        nextCounts.set(codeCounts);
        lazyEncodedState.codeCounts = nextCounts;
        return nextCounts;
      }

      function appendLazyEncodedValuesFromSource(source, accessor, offset, length) {
        if (!lazyEncodedState) {
          return false;
        }

        var existingLength = lazyEncodedState.codesLength,
            newLength = existingLength + length,
            codes = lazyEncodedState.codes,
            codeCounts = lazyEncodedState.codeCounts,
            valueToCode = lazyEncodedState.valueToCode,
            codeToValue = lazyEncodedState.codeToValue,
            hasUnorderable = lazyEncodedState.hasUnorderable,
            isPureNumeric = lazyEncodedState.isPureNumeric,
            isPureString = lazyEncodedState.isPureString,
            dictChanged = false,
            i,
            valueToEncode,
            code;

        if (newLength > codes.length) {
          codes = growLazyCodes(lazyEncodedState, existingLength, newLength);
        }

        if (source) {
          if (offset === 0) {
            for (i = 0; i < length; ++i) {
              valueToEncode = source[i];
              code = valueToCode.get(valueToEncode);
              if (code === undefined) {
                if (!isLazyEncodedValue(valueToEncode)) {
                  return false;
                }
                code = codeToValue.length;
                valueToCode.set(valueToEncode, code);
                codeToValue.push(valueToEncode);
                if (valueToEncode === undefined || !(valueToEncode >= valueToEncode)) {
                  hasUnorderable = true;
                  isPureNumeric = false;
                  isPureString = false;
                } else if (typeof valueToEncode === 'number') {
                  isPureString = false;
                } else if (typeof valueToEncode === 'string') {
                  isPureNumeric = false;
                } else {
                  isPureNumeric = false;
                  isPureString = false;
                }
                if (code >= codeCounts.length) {
                  codeCounts = growLazyCodeCounts(codeCounts, code + 1);
                  lazyEncodedState.codeCounts = codeCounts;
                }
              }
              if (codeCounts[code] === 0) dictChanged = true;
              codes[existingLength + i] = code;
              ++codeCounts[code];
            }
          } else {
            for (i = 0; i < length; ++i) {
              valueToEncode = source[offset + i];
              code = valueToCode.get(valueToEncode);
              if (code === undefined) {
                if (!isLazyEncodedValue(valueToEncode)) {
                  return false;
                }
                code = codeToValue.length;
                valueToCode.set(valueToEncode, code);
                codeToValue.push(valueToEncode);
                if (valueToEncode === undefined || !(valueToEncode >= valueToEncode)) {
                  hasUnorderable = true;
                  isPureNumeric = false;
                  isPureString = false;
                } else if (typeof valueToEncode === 'number') {
                  isPureString = false;
                } else if (typeof valueToEncode === 'string') {
                  isPureNumeric = false;
                } else {
                  isPureNumeric = false;
                  isPureString = false;
                }
                if (code >= codeCounts.length) {
                  codeCounts = growLazyCodeCounts(codeCounts, code + 1);
                  lazyEncodedState.codeCounts = codeCounts;
                }
              }
              if (codeCounts[code] === 0) dictChanged = true;
              codes[existingLength + i] = code;
              ++codeCounts[code];
            }
          }
        } else {
          for (i = 0; i < length; ++i) {
            valueToEncode = accessor(offset + i);
            code = valueToCode.get(valueToEncode);
            if (code === undefined) {
              if (!isLazyEncodedValue(valueToEncode)) {
                return false;
              }
              code = codeToValue.length;
              valueToCode.set(valueToEncode, code);
              codeToValue.push(valueToEncode);
              if (valueToEncode === undefined || !(valueToEncode >= valueToEncode)) {
                hasUnorderable = true;
                isPureNumeric = false;
                isPureString = false;
              } else if (typeof valueToEncode === 'number') {
                isPureString = false;
              } else if (typeof valueToEncode === 'string') {
                isPureNumeric = false;
              } else {
                isPureNumeric = false;
                isPureString = false;
              }
              if (code >= codeCounts.length) {
                codeCounts = growLazyCodeCounts(codeCounts, code + 1);
                lazyEncodedState.codeCounts = codeCounts;
              }
            }
            if (codeCounts[code] === 0) dictChanged = true;
            codes[existingLength + i] = code;
            ++codeCounts[code];
          }
        }

        lazyEncodedState.hasUnorderable = hasUnorderable;
        lazyEncodedState.isPureNumeric = isPureNumeric;
        lazyEncodedState.isPureString = isPureString;
        lazyEncodedState.codesLength = newLength;
        lazyEncodedState.version += 1;
        if (dictChanged) {
          lazyEncodedState.dictVersion += 1;
          lazyEncodedState.codeRank = null;
        }
        ensureLazySelectionMarksSize(codeToValue.length);
        return true;
      }

      function appendLazyEncodedValuesFromArrowDict(chunks, startOffset, length) {
        if (!lazyEncodedState) {
          return false;
        }

        var existingLength = lazyEncodedState.codesLength,
            newLength = existingLength + length,
            codes = lazyEncodedState.codes,
            codeCounts = lazyEncodedState.codeCounts,
            valueToCode = lazyEncodedState.valueToCode,
            codeToValue = lazyEncodedState.codeToValue,
            hasUnorderable = lazyEncodedState.hasUnorderable,
            isPureNumeric = lazyEncodedState.isPureNumeric,
            isPureString = lazyEncodedState.isPureString,
            dictChanged = false,
            localEnd = startOffset + length,
            chunkStart = 0,
            outIdx = 0,
            nullCode = -1,
            c,
            j,
            dIdx,
            code,
            val;

        if (newLength > codes.length) {
          codes = growLazyCodes(lazyEncodedState, existingLength, newLength);
        }

        for (c = 0; c < chunks.length && outIdx < length; ++c) {
          var chunk = chunks[c];
          var chunkEnd = chunkStart + chunk.length;
          if (chunkEnd <= startOffset) {
            chunkStart = chunkEnd;
            continue;
          }
          if (chunkStart >= localEnd) break;
          var subStart = startOffset > chunkStart ? startOffset - chunkStart : 0;
          var subEnd = localEnd < chunkEnd ? localEnd - chunkStart : chunk.length;
          var dict = chunk.dictionary;
          var dictLen = dict.length;
          var dictToCode = new Int32Array(dictLen);
          dictToCode.fill(-1);
          var indices = chunk.values;

          if (chunk.nullCount === 0) {
            for (j = subStart; j < subEnd; ++j) {
              dIdx = indices[j];
              code = dictToCode[dIdx];
              if (!(code >= 0)) {
                if (dIdx < 0 || dIdx >= dictLen) return false;
                val = dict.get(dIdx);
                code = valueToCode.get(val);
                if (code === undefined) {
                  if (!isLazyEncodedValue(val)) return false;
                  code = codeToValue.length;
                  valueToCode.set(val, code);
                  codeToValue.push(val);
                  if (val === undefined || !(val >= val)) {
                    hasUnorderable = true;
                    isPureNumeric = false;
                    isPureString = false;
                  } else if (typeof val === 'number') {
                    isPureString = false;
                  } else if (typeof val === 'string') {
                    isPureNumeric = false;
                  } else {
                    isPureNumeric = false;
                    isPureString = false;
                  }
                  if (code >= codeCounts.length) {
                    codeCounts = growLazyCodeCounts(codeCounts, code + 1);
                    lazyEncodedState.codeCounts = codeCounts;
                  }
                }
                dictToCode[dIdx] = code;
              }
              if (codeCounts[code] === 0) dictChanged = true;
              codes[existingLength + outIdx] = code;
              ++outIdx;
              ++codeCounts[code];
            }
          } else {
            var nullBitmap = chunk.nullBitmap;
            var chunkOff = typeof chunk.offset === 'number' ? chunk.offset : 0;
            for (j = subStart; j < subEnd; ++j) {
              var bitIdx = chunkOff + j;
              if (!(nullBitmap[bitIdx >>> 3] & (1 << (bitIdx & 7)))) {
                if (nullCode < 0) {
                  code = valueToCode.get(null);
                  if (code === undefined) {
                    code = codeToValue.length;
                    valueToCode.set(null, code);
                    codeToValue.push(null);
                    isPureNumeric = false;
                    isPureString = false;
                    if (code >= codeCounts.length) {
                      codeCounts = growLazyCodeCounts(codeCounts, code + 1);
                      lazyEncodedState.codeCounts = codeCounts;
                    }
                  }
                  nullCode = code;
                }
                if (codeCounts[nullCode] === 0) dictChanged = true;
                codes[existingLength + outIdx] = nullCode;
                ++outIdx;
                ++codeCounts[nullCode];
              } else {
                dIdx = indices[j];
                code = dictToCode[dIdx];
                if (!(code >= 0)) {
                  if (dIdx < 0 || dIdx >= dictLen) return false;
                  val = dict.get(dIdx);
                  code = valueToCode.get(val);
                  if (code === undefined) {
                    if (!isLazyEncodedValue(val)) return false;
                    code = codeToValue.length;
                    valueToCode.set(val, code);
                    codeToValue.push(val);
                    if (val === undefined || !(val >= val)) {
                      hasUnorderable = true;
                      isPureNumeric = false;
                      isPureString = false;
                    } else if (typeof val === 'number') {
                      isPureString = false;
                    } else if (typeof val === 'string') {
                      isPureNumeric = false;
                    } else {
                      isPureNumeric = false;
                      isPureString = false;
                    }
                    if (code >= codeCounts.length) {
                      codeCounts = growLazyCodeCounts(codeCounts, code + 1);
                      lazyEncodedState.codeCounts = codeCounts;
                    }
                  }
                  dictToCode[dIdx] = code;
                }
                if (codeCounts[code] === 0) dictChanged = true;
                codes[existingLength + outIdx] = code;
                ++outIdx;
                ++codeCounts[code];
              }
            }
          }
          chunkStart = chunkEnd;
        }

        if (outIdx !== length) {
          return false;
        }

        lazyEncodedState.hasUnorderable = hasUnorderable;
        lazyEncodedState.isPureNumeric = isPureNumeric;
        lazyEncodedState.isPureString = isPureString;
        lazyEncodedState.codesLength = newLength;
        lazyEncodedState.version += 1;
        if (dictChanged) {
          lazyEncodedState.dictVersion += 1;
          lazyEncodedState.codeRank = null;
        }
        ensureLazySelectionMarksSize(codeToValue.length);
        return true;
      }

      function buildCodeCounts(codes, length, size) {
        var cap = size < 64 ? 64 : size;
        var codeCounts = new Uint32Array(cap);
        for (var codeIndex = 0; codeIndex < length; ++codeIndex) {
          ++codeCounts[codes[codeIndex]];
        }
        return codeCounts;
      }

      function countLazySelectedRows(targetCodes) {
        if (!lazyEncodedState || !targetCodes || !targetCodes.length) {
          return 0;
        }

        var codeCounts = lazyEncodedState.codeCounts,
            selectedCount = 0;
        for (var codeIndex = 0; codeIndex < targetCodes.length; ++codeIndex) {
          selectedCount += codeCounts[targetCodes[codeIndex]] || 0;
        }
        return selectedCount;
      }

      function nextLazyMarkVersion() {
        ensureLazySelectionMarksSize(lazyEncodedState.codeToValue.length);
        if (lazyEncodedState.selectionMarkVersion === 0xffffffff) {
          lazyEncodedState.selectionMarks.fill(0);
          lazyEncodedState.selectionMarkVersion = 1;
        }
        return lazyEncodedState.selectionMarkVersion++;
      }

      function encodeLazyFilterValues(filterValues) {
        if (!lazyEncodedState) {
          return null;
        }

        var encodedValues = new Uint32Array(filterValues.length),
            count = 0,
            i,
            markVersion = nextLazyMarkVersion(),
            selectionMarks = lazyEncodedState.selectionMarks,
            valueToCode = lazyEncodedState.valueToCode,
            valueToEncode,
            code;

        for (i = 0; i < filterValues.length; ++i) {
          valueToEncode = filterValues[i];
          if (!isLazyEncodedValue(valueToEncode)) {
            return null;
          }
          code = valueToCode.get(valueToEncode);
          if (code === undefined || selectionMarks[code] === markVersion) {
            continue;
          }
          selectionMarks[code] = markVersion;
          encodedValues[count++] = code;
        }

        return encodedValues.subarray(0, count);
      }

      function applyLazyClearFilter() {
        if (!lazyEncodedState.hasActiveFilterMask) {
          return dimension;
        }

        var otherMode = (transientFilterDepth === 0 && batchedFilterDepth === 0 && filterListeners.length > 0)
              ? inspectOtherFilterListeners(dimSlot)
              : 0,
            prevSelected = lazyEncodedState.lastSelectedCount,
            useForceReset = otherMode === 1 && (
              !filterStore.hasOtherActive(dimSlot)
              || (prevSelected >= 0 && (n - prevSelected) > (n >>> 2))
            ),
            needDeltas = otherMode > 0 && !useForceReset;

        lazyEncodedState.hasActiveFilterMask = false;
        lazyEncodedState.lastSelectedCount = -1;

        if (!needDeltas) {
          filterStore.deactivate(dimSlot);
          notifyFilterListeners(dimSlot, EMPTY_ARRAY, EMPTY_ARRAY, useForceReset);
          return dimension;
        }

        var useScratch = !deltaBufInUse,
            added = useScratch ? (deltaAddedBuf = ensureUint32Capacity(deltaAddedBuf, n)) : [],
            addedCount;

        if (useScratch) deltaBufInUse = true;
        addedCount = filterStore.clearSlotWithDeltas(dimSlot, added, useScratch);

        if (useScratch) {
          try {
            notifyFilterListeners(dimSlot, added.subarray(0, addedCount), EMPTY_ARRAY);
          } finally {
            deltaBufInUse = false;
          }
        } else {
          notifyFilterListeners(dimSlot, added, EMPTY_ARRAY);
        }
        return dimension;
      }

      function applyLazyEncodedFilter(targetCodes, nextMode) {
        filterMode = nextMode;
        lo0 = 0;
        hi0 = 0;

        if (n === 0) {
          return applyLazyClearFilter();
        }
        var selectedCount = countLazySelectedRows(targetCodes);
        if (selectedCount === n) {
          return applyLazyClearFilter();
        }

        var hadMask = lazyEncodedState.hasActiveFilterMask,
            prevSelected = lazyEncodedState.lastSelectedCount,
            codes = lazyEncodedState.codes,
            targetCount = targetCodes.length,
            otherMode = (transientFilterDepth === 0 && batchedFilterDepth === 0 && filterListeners.length > 0)
              ? inspectOtherFilterListeners(dimSlot)
              : 0,
            useForceReset = otherMode === 1 && (
              !hadMask
                ? ((n - selectedCount) > 1024 || (n - selectedCount) > (n >>> 2))
                : (prevSelected >= 0 && Math.abs(selectedCount - prevSelected) > (n >>> 2))
            ),
            needDeltas = otherMode > 0 && !useForceReset,
            markVersion = 0,
            selectionMarks = null,
            t0 = 0,
            i;

        if (targetCount === 1) {
          t0 = targetCodes[0];
        } else if (targetCount > 1) {
          markVersion = nextLazyMarkVersion();
          selectionMarks = lazyEncodedState.selectionMarks;
          for (i = 0; i < targetCount; ++i) {
            selectionMarks[targetCodes[i]] = markVersion;
          }
        }

        lazyEncodedState.hasActiveFilterMask = true;
        lazyEncodedState.lastSelectedCount = selectedCount;

        var writeMode = targetCount === 0 ? 0 : (targetCount === 1 ? 1 : 2);
        var argA = targetCount === 1 ? t0 : selectionMarks;
        var argB = markVersion;

        if (!needDeltas) {
          filterStore.writePredicateNoDelta(dimSlot, writeMode, codes, argA, argB, lazyEncodedState);
          notifyFilterListeners(dimSlot, EMPTY_ARRAY, EMPTY_ARRAY, useForceReset);
          return dimension;
        }

        var useScratch = !deltaBufInUse,
            added,
            removed,
            canBail = otherMode === 1,
            bailLimit = n >>> 2;

        if (useScratch) {
          deltaAddedBuf = ensureUint32Capacity(deltaAddedBuf, n);
          deltaRemovedBuf = ensureUint32Capacity(deltaRemovedBuf, n);
          added = deltaAddedBuf;
          removed = deltaRemovedBuf;
          deltaBufInUse = true;
        } else {
          added = [];
          removed = [];
        }

        var res = filterStore.writePredicateWithDeltas(
          dimSlot, writeMode, codes, argA, argB,
          added, removed, useScratch, canBail, bailLimit, lazyEncodedState
        );

        if (res.bailed) {
          if (useScratch) deltaBufInUse = false;
          notifyFilterListeners(dimSlot, EMPTY_ARRAY, EMPTY_ARRAY, true);
          return dimension;
        }

        if (useScratch) {
          try {
            notifyFilterListeners(
              dimSlot,
              added.subarray(0, res.addedCount),
              removed.subarray(0, res.removedCount)
            );
          } finally {
            deltaBufInUse = false;
          }
        } else {
          notifyFilterListeners(dimSlot, added, removed);
        }
        return dimension;
      }

      function computeLazyRangeCodes(range) {
        var codeToValue = lazyEncodedState.codeToValue,
            rangeCodes = [],
            lo = range[0],
            hi = range[1],
            code,
            v;

        if (lazyEncodedState.isPureNumeric && typeof lo === 'number' && typeof hi === 'number' && lo === lo && hi === hi) {
          for (code = 1; code < codeToValue.length; ++code) {
            v = codeToValue[code];
            if (v >= lo && v < hi) {
              rangeCodes.push(code);
            }
          }
        } else {
          for (code = 1; code < codeToValue.length; ++code) {
            v = codeToValue[code];
            if (compareNaturalOrder(v, lo) >= 0 && compareNaturalOrder(v, hi) < 0) {
              rangeCodes.push(code);
            }
          }
        }

        return new Uint32Array(rangeCodes);
      }

      function resolveLazyTargetCodes() {
        if (!lazyEncodedState || !filterValuePresent || filterMode === 'all') {
          return new Uint32Array(0);
        }

        if (lazyFilterTargetCodes || (filterMode === 'bounds' && Array.isArray(filterValue))) {
          var currentCodeCount = lazyEncodedState.codeToValue.length;
          if (lazyFilterTargetCodes && currentCodeCount === lazyFilterTargetCodesVersion) {
            return lazyFilterTargetCodes;
          }
          lazyFilterTargetCodes = computeLazyRangeCodes(filterValue);
          lazyFilterTargetCodesVersion = currentCodeCount;
          return lazyFilterTargetCodes;
        }

        if (filterMode === 'in') {
          return encodeLazyFilterValues(filterInValues || []);
        }

        return encodeLazyFilterValues([filterValue]);
      }

      function applyLazyFilterToRange(startRow, length) {
        if (!filterValuePresent || filterMode === 'all' || !length) {
          return;
        }

        var targetCodes = resolveLazyTargetCodes();
        if (!targetCodes) {
          materializeLazyEncodedState();
          return;
        }

        var codes = lazyEncodedState.codes,
            targetCount = targetCodes.length,
            endRow = startRow + length,
            maskedAny = false,
            i;

        if (targetCount === 0) {
          for (i = startRow; i < endRow; ++i) {
            filterStore.setSlotExcluded(dimSlot, i);
          }
          maskedAny = true;
        } else if (targetCount === 1) {
          var t0 = targetCodes[0];
          for (i = startRow; i < endRow; ++i) {
            if (codes[i] !== t0) {
              filterStore.setSlotExcluded(dimSlot, i);
              maskedAny = true;
            }
          }
        } else {
          var markVersion = nextLazyMarkVersion(),
              selectionMarks = lazyEncodedState.selectionMarks;
          for (i = 0; i < targetCount; ++i) {
            selectionMarks[targetCodes[i]] = markVersion;
          }
          for (i = startRow; i < endRow; ++i) {
            if (selectionMarks[codes[i]] !== markVersion) {
              filterStore.setSlotExcluded(dimSlot, i);
              maskedAny = true;
            }
          }
        }

        if (maskedAny) {
          lazyEncodedState.hasActiveFilterMask = true;
        }
        lazyEncodedState.lastSelectedCount = -1;
      }

      function compactLazyEncodedState(reIndex) {
        var nextLength = 0,
            i,
            nextCodes,
            rowIndex,
            hasActiveMask = false;

        for (i = 0; i < reIndex.length; ++i) {
          if (reIndex[i] !== REMOVED_INDEX) {
            ++nextLength;
          }
        }

        var nextCodesCapacity = nextLength < 64 ? 64 : nextLength;
        var compactAlloc = allocLazyCodes(nextCodesCapacity);
        nextCodes = compactAlloc.codes;

        var existingCodes = lazyEncodedState.codes;
        for (i = 0, rowIndex = 0; i < reIndex.length; ++i) {
          if (reIndex[i] === REMOVED_INDEX) {
            continue;
          }
          nextCodes[rowIndex] = existingCodes[i];
          if (!hasActiveMask && filterStore.isSlotExcluded(dimSlot, i)) {
            hasActiveMask = true;
          }
          ++rowIndex;
        }
        if (!hasActiveMask && dimSlot.active) {
          filterStore.deactivate(dimSlot);
        }

        var codeToValue = lazyEncodedState.codeToValue;
        var codeCounts = buildCodeCounts(nextCodes, nextLength, codeToValue.length);
        var hasUnorderable = false;
        var isPureNumeric = true;
        var isPureString = true;
        for (var c = 1; c < codeToValue.length; ++c) {
          if (codeCounts[c] > 0) {
            var v = codeToValue[c];
            if (v === undefined || !(v >= v)) {
              hasUnorderable = true;
              isPureNumeric = false;
              isPureString = false;
            } else if (typeof v === 'number') {
              isPureString = false;
            } else if (typeof v === 'string') {
              isPureNumeric = false;
            } else {
              isPureNumeric = false;
              isPureString = false;
            }
          }
        }

        freeLazyCodesHandles(lazyEncodedState);
        lazyEncodedState.codes = nextCodes;
        bindLazyCodesHandle(lazyEncodedState, compactAlloc.handle);
        lazyEncodedState.codesLength = nextLength;
        lazyEncodedState.codeCounts = codeCounts;
        lazyEncodedState.hasActiveFilterMask = hasActiveMask;
        lazyEncodedState.hasUnorderable = hasUnorderable;
        lazyEncodedState.isPureNumeric = isPureNumeric;
        lazyEncodedState.isPureString = isPureString;
        lazyEncodedState.lastSelectedCount = -1;
        lazyEncodedState.version += 1;
        lazyEncodedState.dictVersion += 1;
        lazyEncodedState.codeRank = null;
        lo0 = 0;
        hi0 = 0;
      }

      function getLazyCodeRank() {
        if (lazyEncodedState.codeRank && lazyEncodedState.codeRankVersion === lazyEncodedState.dictVersion) {
          return lazyEncodedState.codeRank;
        }
        var codeToValue = lazyEncodedState.codeToValue,
            codeCounts = lazyEncodedState.codeCounts,
            activeCodes = [],
            c;
        for (c = 1; c < codeToValue.length; ++c) {
          if (codeCounts[c] > 0) {
            activeCodes.push(c);
          }
        }
        var isFastOrder = lazyEncodedState.isPureNumeric || lazyEncodedState.isPureString;
        if (isFastOrder) {
          activeCodes.sort(function(a, b) {
            var va = codeToValue[a], vb = codeToValue[b];
            return va < vb ? -1 : va > vb ? 1 : a - b;
          });
        } else {
          activeCodes.sort(function(a, b) {
            var order = compareNaturalOrder(codeToValue[a], codeToValue[b]);
            return order || a - b;
          });
        }
        var rankArr = new Uint32Array(codeToValue.length);
        var currentRank = 0;
        for (var i = 0; i < activeCodes.length; ++i) {
          if (i > 0) {
            if (isFastOrder) {
              if (codeToValue[activeCodes[i - 1]] !== codeToValue[activeCodes[i]]) {
                ++currentRank;
              }
            } else if (compareNaturalOrder(codeToValue[activeCodes[i - 1]], codeToValue[activeCodes[i]]) !== 0) {
              ++currentRank;
            }
          }
          rankArr[activeCodes[i]] = currentRank;
        }
        lazyEncodedState.codeRank = rankArr;
        lazyEncodedState.codeRankVersion = lazyEncodedState.dictVersion;
        return rankArr;
      }

      function upgradeRawNumericToLazy(existingLength) {
        if (!rawNumericState || lazyEncodedState || values) {
          return;
        }
        filterStore.ensureSlotMaterialized(dimSlot);
        if (brushDimSlot === dimSlot) invalidateBrushState();
        var len = existingLength === undefined ? n : existingLength;
        var oldRawState = rawNumericState;
        var hadMask = oldRawState.hasActiveFilterMask;
        var rawValues = getRawNumericValues();
        rawNumericState = null;
        // Copy values to JS if rawValues lives in WASM memory before allocLazyCodes can grow memory!
        var wasmChk = getExistingWasmEngine();
        if (wasmChk && wasmChk.isInArena(rawValues)) {
          rawValues = rawValues.slice(0, len);
        }
        lazyEncodedState = createLazyEncodedStateFromSource(rawValues, null, 0, len);
        freeRawNumericHandles(oldRawState);
        if (lazyEncodedState) {
          lazyEncodedState.hasActiveFilterMask = hadMask;
          if (filterValuePresent && filterMode === 'bounds' && Array.isArray(filterValue)) {
            lazyFilterTargetCodes = computeLazyRangeCodes(filterValue);
            lazyFilterTargetCodesVersion = lazyEncodedState.codeToValue.length;
          }
        }
        for (var i = 0; i < dimensionGroups.length; ++i) {
          if (typeof dimensionGroups[i]._onRawNumericUpgrade === 'function') {
            dimensionGroups[i]._onRawNumericUpgrade();
          }
        }
      }

      function applyRawNumericClearFilter() {
        if (!rawNumericState.hasActiveFilterMask) {
          return dimension;
        }
        var otherMode = (transientFilterDepth === 0 && batchedFilterDepth === 0 && filterListeners.length > 0)
              ? inspectOtherFilterListeners(dimSlot)
              : 0,
            useForceReset = otherMode === 1 && (
              !filterStore.hasOtherActive(dimSlot)
              || rawNumericState.lastMaskedCount > (n >>> 2)
            ),
            needDeltas = otherMode > 0 && !useForceReset;
        rawNumericState.hasActiveFilterMask = false;
        rawNumericState.lastMaskedCount = -1;
        if (!needDeltas) {
          filterStore.deactivate(dimSlot);
          notifyFilterListeners(dimSlot, EMPTY_ARRAY, EMPTY_ARRAY, useForceReset);
          return dimension;
        }
        var useScratch = !deltaBufInUse,
            added = useScratch ? (deltaAddedBuf = ensureUint32Capacity(deltaAddedBuf, n)) : [],
            addedCount;
        if (useScratch) deltaBufInUse = true;
        addedCount = filterStore.clearSlotWithDeltas(dimSlot, added, useScratch);
        if (useScratch) {
          try {
            notifyFilterListeners(dimSlot, added.subarray(0, addedCount), EMPTY_ARRAY);
          } finally {
            deltaBufInUse = false;
          }
        } else {
          notifyFilterListeners(dimSlot, added, EMPTY_ARRAY);
        }
        return dimension;
      }

      function applyRawNumericPredicate(kind, argA, argB, nextMode) {
        filterMode = nextMode;
        lo0 = 0;
        hi0 = 0;
        if (n === 0) {
          return applyRawNumericClearFilter();
        }
        var hadMask = rawNumericState.hasActiveFilterMask,
            vals = getRawNumericValues(),
            otherMode = (transientFilterDepth === 0 && batchedFilterDepth === 0 && filterListeners.length > 0)
              ? inspectOtherFilterListeners(dimSlot)
              : 0,
            useForceReset = otherMode === 1 && !hadMask && n > 1024,
            needDeltas = otherMode > 0 && !useForceReset,
            writeMode = kind === 0 ? 0 : (kind === 1 ? 3 : (kind === 2 ? 4 : 5)),
            matchedCount,
            maskedCount;

        if (!needDeltas) {
          matchedCount = filterStore.writePredicateNoDelta(dimSlot, writeMode, vals, argA, argB, rawNumericState.numCol || rawNumericState);
          maskedCount = n - matchedCount;
          if (maskedCount === 0) {
            filterStore.deactivate(dimSlot);
            rawNumericState.hasActiveFilterMask = false;
            rawNumericState.lastMaskedCount = 0;
            if (!hadMask) {
              return dimension;
            }
            notifyFilterListeners(dimSlot, EMPTY_ARRAY, EMPTY_ARRAY, useForceReset);
            return dimension;
          }
          rawNumericState.hasActiveFilterMask = true;
          rawNumericState.lastMaskedCount = maskedCount;
          notifyFilterListeners(dimSlot, EMPTY_ARRAY, EMPTY_ARRAY, useForceReset);
          return dimension;
        }

        var useScratch = !deltaBufInUse,
            added = useScratch ? (deltaAddedBuf = ensureUint32Capacity(deltaAddedBuf, n)) : [],
            removed = useScratch ? (deltaRemovedBuf = ensureUint32Capacity(deltaRemovedBuf, n)) : [],
            canBail = otherMode === 1,
            bailLimit = n >>> 2;
        if (useScratch) deltaBufInUse = true;

        var res = filterStore.writePredicateWithDeltas(
          dimSlot, writeMode, vals, argA, argB,
          added, removed, useScratch, canBail, bailLimit, rawNumericState.numCol || rawNumericState
        );
        maskedCount = n - res.matchedCount;
        if (maskedCount === 0) {
          filterStore.deactivate(dimSlot);
        }
        rawNumericState.hasActiveFilterMask = maskedCount > 0;
        rawNumericState.lastMaskedCount = maskedCount;

        if (res.bailed) {
          if (useScratch) deltaBufInUse = false;
          notifyFilterListeners(dimSlot, EMPTY_ARRAY, EMPTY_ARRAY, true);
          return dimension;
        }

        if (!hadMask && maskedCount === 0) {
          if (useScratch) deltaBufInUse = false;
          return dimension;
        }
        if (useScratch) {
          try {
            notifyFilterListeners(dimSlot, added.subarray(0, res.addedCount), removed.subarray(0, res.removedCount));
          } finally {
            deltaBufInUse = false;
          }
        } else {
          notifyFilterListeners(dimSlot, added, removed);
        }
        return dimension;
      }

      function applyRawNumericFilterToRange(startRow, length) {
        if (!filterValuePresent || filterMode === 'all' || !length) {
          return;
        }
        var vals = getRawNumericValues(),
            endRow = startRow + length,
            maskedAny = false,
            i,
            v;
        if (filterMode === 'in') {
          var inSet = new Set(filterInValues || []);
          for (i = startRow; i < endRow; ++i) {
            if (!inSet.has(vals[i])) {
              filterStore.setSlotExcluded(dimSlot, i);
              maskedAny = true;
            }
          }
        } else if (Array.isArray(filterValue)) {
          var lo = filterValue[0],
              hi = filterValue[1];
          for (i = startRow; i < endRow; ++i) {
            v = vals[i];
            if (!(v >= lo && v < hi)) {
              filterStore.setSlotExcluded(dimSlot, i);
              maskedAny = true;
            }
          }
        } else {
          for (i = startRow; i < endRow; ++i) {
            if (vals[i] !== filterValue) {
              filterStore.setSlotExcluded(dimSlot, i);
              maskedAny = true;
            }
          }
        }
        if (maskedAny) {
          rawNumericState.hasActiveFilterMask = true;
        }
        rawNumericState.lastMaskedCount = -1;
      }

      function materializeLazyEncodedState() {
        filterStore.ensureSlotMaterialized(dimSlot);
        if (brushDimSlot === dimSlot) invalidateBrushState();
        if (rawNumericState && !values) {
          upgradeRawNumericToLazy(n);
        }
        if (!lazyEncodedState || values) {
          return;
        }

        var lazyCodes = lazyEncodedState.codes.subarray(0, lazyEncodedState.codesLength),
            materializedValues = new Array(lazyCodes.length),
            bounds,
            i,
            ranges;

        for (i = 0; i < materializedValues.length; ++i) {
          materializedValues[i] = lazyEncodedState.codeToValue[lazyCodes[i]];
        }

        newValues = materializedValues;
        newIndex = sortRange(materializedValues.length);
        values = permute(newValues, newIndex);
        index = newIndex;
        newValues = newIndex = null;
        exactRangeCache.clear();

        if (filterMode === 'in') {
          ranges = exactRanges(filterInValues || []);
          lo0 = ranges.length ? ranges[0][0] : 0;
          hi0 = ranges.length ? ranges[ranges.length - 1][1] : 0;
        } else {
          bounds = refilter(values);
          lo0 = bounds[0];
          hi0 = bounds[1];
        }

        for (i = 0; i < dimensionGroups.length; ++i) {
          if (typeof dimensionGroups[i]._onDimensionMaterialize === 'function') {
            dimensionGroups[i]._onDimensionMaterialize(lazyCodes);
          }
        }

        freeLazyCodesHandles(lazyEncodedState);
        lazyEncodedState = null;
      }

      function hasLazyEncodedGroupingSupport() {
        return !!(lazyEncodedState && !values && !iterable && !lazyEncodedState.hasUnorderable);
      }

      function setFilterValuePresent(nextPresent) {
        filterValuePresent = !!nextPresent;
      }

      function hasOtherActiveDimensionFilters() {
        return filterStore.hasOtherActive(dimSlot);
      }

      function getExactRange(value) {
        if (exactRangeCache.has(value)) {
          return exactRangeCache.get(value);
        }

        var lo = bisect.left(values, value, 0, values.length),
            hi = bisect.right(values, value, lo, values.length),
            range = lo === hi ? null : [lo, hi];

        exactRangeCache.set(value, range);
        return range;
      }

      function exactRanges(filterValues) {
        if (!filterValues || !filterValues.length) {
          return [];
        }

        var ranges = [];
        for (var valueIndex = 0; valueIndex < filterValues.length; ++valueIndex) {
          var range = getExactRange(filterValues[valueIndex]),
              lastRange = ranges[ranges.length - 1];

          if (!range) {
            continue;
          }

          if (lastRange && range[0] <= lastRange[1]) {
            lastRange[1] = Math.max(lastRange[1], range[1]);
          } else {
            ranges.push([range[0], range[1]]);
          }
        }

        return ranges;
      }

      function resolveCurrentRanges() {
        if (!values) {
          return [];
        }

        switch (filterMode) {
          case 'all':
            return values.length ? [[0, values.length]] : [];
          case 'bounds':
            return lo0 === hi0 ? [] : [[lo0, hi0]];
          case 'in':
            return exactRanges(filterInValues);
          default:
            return null;
        }
      }

      function appendIndexedRange(rows, rowIndexes, start, end) {
        for (var i = start; i < end; ++i) {
          rows.push(index[i]);
          rowIndexes.push(i);
        }
      }

      function applyFilterChanges(added, removed, valueIndexAdded, valueIndexRemoved, includeEmptyRows) {
        var i,
            row;

        if (!iterable) {
          if (filterMode === 'all') {
            filterStore.deactivate(dimSlot);
          } else {
            if (removed.length > 0 && !dimSlot.active) {
              filterStore.activateAllOnes(dimSlot);
            }
            if (dimSlot.active) {
              filterStore.ensureSlotMaterialized(dimSlot);
              var bits = dimSlot.bitset;
              for (i = 0; i < added.length; i++) {
                row = added[i];
                bits[row >>> 5] |= (1 << (row & 31));
              }
              for (i = 0; i < removed.length; i++) {
                row = removed[i];
                bits[row >>> 5] &= ~(1 << (row & 31));
              }
            }
          }
        } else {
          var newAdded = [];
          var newRemoved = [];

          for (i = 0; i < added.length; i++) {
            iterablesIndexCount[added[i]]++;
            iterablesIndexFilterStatus[valueIndexAdded[i]] = 0;
            if (iterablesIndexCount[added[i]] === 1) {
              filterStore.setSlotIncluded(dimSlot, added[i]);
              newAdded.push(added[i]);
            }
          }
          for (i = 0; i < removed.length; i++) {
            iterablesIndexCount[removed[i]]--;
            iterablesIndexFilterStatus[valueIndexRemoved[i]] = 1;
            if (iterablesIndexCount[removed[i]] === 0) {
              filterStore.setSlotExcluded(dimSlot, removed[i]);
              newRemoved.push(removed[i]);
            }
          }

          added = newAdded;
          removed = newRemoved;

          if (includeEmptyRows) {
            for (i = 0; i < iterablesEmptyRows.length; i++) {
              row = iterablesEmptyRows[i];
              if (filterStore.isSlotExcluded(dimSlot, row)) {
                filterStore.setSlotIncluded(dimSlot, row);
                added.push(row);
              }
            }
          } else {
            for (i = 0; i < iterablesEmptyRows.length; i++) {
              row = iterablesEmptyRows[i];
              if (!filterStore.isSlotExcluded(dimSlot, row)) {
                filterStore.setSlotExcluded(dimSlot, row);
                removed.push(row);
              }
            }
          }
          if (filterMode === 'all') {
            filterStore.deactivate(dimSlot);
          }
        }

        notifyFilterListeners(dimSlot, added, removed);
        return dimension;
      }

      function filterIndexRanges(oldRanges, newRanges, includeEmptyRows) {
        var added = [],
            removed = [],
            valueIndexAdded = [],
            valueIndexRemoved = [],
            previousRanges = oldRanges.map(function(range) { return [range[0], range[1]]; }),
            nextRanges = newRanges.map(function(range) { return [range[0], range[1]]; }),
            oldIndex = 0,
            newIndexPointer = 0;

        while (oldIndex < previousRanges.length || newIndexPointer < nextRanges.length) {
          var oldRange = previousRanges[oldIndex],
              newRange = nextRanges[newIndexPointer];

          if (!oldRange) {
            appendIndexedRange(added, valueIndexAdded, newRange[0], newRange[1]);
            ++newIndexPointer;
            continue;
          }

          if (!newRange) {
            appendIndexedRange(removed, valueIndexRemoved, oldRange[0], oldRange[1]);
            ++oldIndex;
            continue;
          }

          if (oldRange[1] <= newRange[0]) {
            appendIndexedRange(removed, valueIndexRemoved, oldRange[0], oldRange[1]);
            ++oldIndex;
            continue;
          }

          if (newRange[1] <= oldRange[0]) {
            appendIndexedRange(added, valueIndexAdded, newRange[0], newRange[1]);
            ++newIndexPointer;
            continue;
          }

          if (oldRange[0] < newRange[0]) {
            appendIndexedRange(removed, valueIndexRemoved, oldRange[0], newRange[0]);
          } else if (newRange[0] < oldRange[0]) {
            appendIndexedRange(added, valueIndexAdded, newRange[0], oldRange[0]);
          }

          if (oldRange[1] < newRange[1]) {
            nextRanges[newIndexPointer] = [oldRange[1], newRange[1]];
            ++oldIndex;
          } else if (newRange[1] < oldRange[1]) {
            previousRanges[oldIndex] = [newRange[1], oldRange[1]];
            ++newIndexPointer;
          } else {
            ++oldIndex;
            ++newIndexPointer;
          }
        }

        lo0 = newRanges.length ? newRanges[0][0] : 0;
        hi0 = newRanges.length ? newRanges[newRanges.length - 1][1] : 0;

        return applyFilterChanges(added, removed, valueIndexAdded, valueIndexRemoved, includeEmptyRows);
      }

      // Updating a dimension is a two-stage process. First, we must update the
      // associated filters for the newly-added records. Once all dimensions have
      // updated their filters, the groups are notified to update.
      dataListeners.unshift(preAdd);
      dataListeners.push(postAdd);

      removeDataListeners.push(removeData);

      var lazyStateGetter = null;
      if (accessorPath && !iterable) {
        lazyStateGetter = function() {
          return (!values && lazyEncodedState) ? lazyEncodedState : null;
        };
        if (!lazyDimensionsByField[accessorPath]) {
          lazyDimensionsByField[accessorPath] = [];
        }
        lazyDimensionsByField[accessorPath].push(lazyStateGetter);
      }

      // Allocate a 1-bit filter slot in filterStore (reusing disposed dimension IDs).
      dimSlot = filterStore.allocSlot();
      id = dimSlot.id;

      function ensureDeferredReady() {
        if (!deferredInit) return;
        deferredInit = false;
        preAdd(data, 0, n);
        postAdd(data, 0, n);
      }

      if (isStringField && !iterable && (columnarBatches.length > 0 || n === 0)) {
        deferredInit = true;
      } else {
        preAdd(data, 0, n);
        postAdd(data, 0, n);
      }

      // Incorporates the specified new records into this dimension.
      // This function is responsible for updating filters, values, and index.
      function preAdd(newData, n0, n1) {
        if (deferredInit) {
          if (columnarBatches.length > 0 && columnarBatches[columnarBatches.length - 1].end === n) {
            return;
          }
          deferredInit = false;
          if (n0 > 0) {
            preAdd(data, 0, n);
            return;
          }
        }
        var newIterablesIndexCount,
            sourceValues = null,
            columnAccessorSegment = accessorPath && !iterable
              ? findSingleColumnAccessorSegment(accessorPath, n0, n1)
              : null,
            useStoredRecords = !accessorPath && newData === data && columnarBatches.length,
            newIterablesIndexFilterStatus;

        function ensureSourceValues() {
          if (!accessorPath) {
            return null;
          }
          if (!sourceValues) {
            sourceValues = extractColumnValues(accessorPath, n0, n1);
          }
          return sourceValues;
        }

        function getSourceRecord(localIndex) {
          return useStoredRecords ? getRecord(n0 + localIndex) : newData[localIndex];
        }

        if (!iterable && accessorPath) {
          if (!rawNumericState && !lazyEncodedState && !n0 && !values) {
            if (n1 > 0 && isPureNumericColumnSource(accessorPath)) {
              var initNumCol = getNumericColumn(accessorPath);
              if (!initNumCol.hasNaN) {
                rawNumericState = {
                  boundsVersion: initNumCol.hasBounds ? 1 : -1,
                  cachedMax: initNumCol.hasBounds ? initNumCol.maxVal : -Infinity,
                  cachedMin: initNumCol.hasBounds ? initNumCol.minVal : Infinity,
                  field: accessorPath,
                  hasActiveFilterMask: false,
                  lastMaskedCount: -1,
                  numCol: initNumCol,
                  values: initNumCol.values,
                  version: 1
                };
                applyRawNumericFilterToRange(0, n1);
                lo0 = 0;
                hi0 = 0;
                return;
              }
            }
            lazyEncodedState = columnAccessorSegment
              ? (columnAccessorSegment.arrowDictChunks
                ? createLazyEncodedStateFromArrowDict(columnAccessorSegment.arrowDictChunks, columnAccessorSegment.offset, n1)
                : (columnAccessorSegment.arrowUtf8Chunks
                  ? createLazyEncodedStateFromSource(extractArrowUtf8Range(columnAccessorSegment.arrowUtf8Chunks, columnAccessorSegment.offset, n1), null, 0, n1)
                  : createLazyEncodedStateFromSource(columnAccessorSegment.column, columnAccessorSegment.accessor, columnAccessorSegment.offset, n1)))
              : createLazyEncodedStateFromSource(ensureSourceValues(), null, 0, n1);
            if (lazyEncodedState) {
              applyLazyFilterToRange(0, n1);
              lo0 = 0;
              hi0 = 0;
              return;
            }
          } else if (rawNumericState && !values) {
            if (isPureNumericColumnSource(accessorPath)) {
              var nextNumCol = getNumericColumn(accessorPath);
              if (!nextNumCol.hasNaN) {
                freeRawNumericHandles(rawNumericState);
                rawNumericState.numCol = nextNumCol;
                rawNumericState.values = nextNumCol.values;
                rawNumericState.version += 1;
                applyRawNumericFilterToRange(n0, n1);
                lo0 = 0;
                hi0 = 0;
                return;
              }
            }
            upgradeRawNumericToLazy(n0);
            if (lazyEncodedState) {
              var upgradedAppendedOk = columnAccessorSegment
                ? (columnAccessorSegment.arrowDictChunks
                  ? appendLazyEncodedValuesFromArrowDict(columnAccessorSegment.arrowDictChunks, columnAccessorSegment.offset, n1)
                  : (columnAccessorSegment.arrowUtf8Chunks
                    ? appendLazyEncodedValuesFromSource(extractArrowUtf8Range(columnAccessorSegment.arrowUtf8Chunks, columnAccessorSegment.offset, n1), null, 0, n1)
                    : appendLazyEncodedValuesFromSource(columnAccessorSegment.column, columnAccessorSegment.accessor, columnAccessorSegment.offset, n1)))
                : appendLazyEncodedValuesFromSource(ensureSourceValues(), null, 0, n1);
              if (upgradedAppendedOk) {
                applyLazyFilterToRange(n0, n1);
                lo0 = 0;
                hi0 = 0;
                return;
              }
            }
            materializeLazyEncodedState();
          } else if (lazyEncodedState && !values) {
            if (
              !n0
              && n1 > 0
              && lazyEncodedState.codesLength === 0
              && !refilterFunction
              && (!filterValuePresent || filterMode === 'all' || filterMode === 'in' || typeof filterValue === 'number' || (Array.isArray(filterValue) && typeof filterValue[0] === 'number' && typeof filterValue[1] === 'number'))
              && isPureNumericColumnSource(accessorPath)
            ) {
              var canPromoteGroups = true;
              for (var pgi = 0; pgi < dimensionGroups.length; ++pgi) {
                if (!dimensionGroups[pgi]._canPromoteToRawNumeric) {
                  canPromoteGroups = false;
                  break;
                }
              }
              if (canPromoteGroups) {
                var promotedNumCol = getNumericColumn(accessorPath);
                if (!promotedNumCol.hasNaN) {
                  rawNumericState = {
                    boundsVersion: promotedNumCol.hasBounds ? 1 : -1,
                    cachedMax: promotedNumCol.hasBounds ? promotedNumCol.maxVal : -Infinity,
                    cachedMin: promotedNumCol.hasBounds ? promotedNumCol.minVal : Infinity,
                    field: accessorPath,
                    hasActiveFilterMask: false,
                    lastMaskedCount: -1,
                    numCol: promotedNumCol,
                    values: promotedNumCol.values,
                    version: 1
                  };
                  freeLazyCodesHandles(lazyEncodedState);
                  lazyEncodedState = null;
                  lazyFilterTargetCodes = null;
                  lazyFilterTargetCodesVersion = 0;
                  for (var pgi2 = 0; pgi2 < dimensionGroups.length; ++pgi2) {
                    if (typeof dimensionGroups[pgi2]._onRawNumericPromote === 'function') {
                      dimensionGroups[pgi2]._onRawNumericPromote();
                    }
                  }
                  applyRawNumericFilterToRange(0, n1);
                  lo0 = 0;
                  hi0 = 0;
                  return;
                }
              }
            }
            var appendedOk = columnAccessorSegment
              ? (columnAccessorSegment.arrowDictChunks
                ? appendLazyEncodedValuesFromArrowDict(columnAccessorSegment.arrowDictChunks, columnAccessorSegment.offset, n1)
                : (columnAccessorSegment.arrowUtf8Chunks
                  ? appendLazyEncodedValuesFromSource(extractArrowUtf8Range(columnAccessorSegment.arrowUtf8Chunks, columnAccessorSegment.offset, n1), null, 0, n1)
                  : appendLazyEncodedValuesFromSource(columnAccessorSegment.column, columnAccessorSegment.accessor, columnAccessorSegment.offset, n1)))
              : appendLazyEncodedValuesFromSource(ensureSourceValues(), null, 0, n1);
            if (appendedOk) {
              applyLazyFilterToRange(n0, n1);
              lo0 = 0;
              hi0 = 0;
              return;
            }
            materializeLazyEncodedState();
          }
        }

        if (iterable){
          sourceValues = ensureSourceValues();
          // Count all the values
          t = 0;
          j = 0;
          k = [];

          for (var i0 = 0; i0 < newData.length; i0++) {
            for(j = 0, k = sourceValues ? sourceValues[i0] : value(getSourceRecord(i0)); j < k.length; j++) {
              t++;
            }
          }

          newValues = [];
          newIterablesIndexCount = cr_range(newData.length);
          newIterablesIndexFilterStatus = cr_index(t,1);
          var unsortedIndex = cr_range(t);

          for (var l = 0, index1 = 0; index1 < newData.length; index1++) {
            k = sourceValues ? sourceValues[index1] : value(getSourceRecord(index1));
            //
            if(!k.length){
              newIterablesIndexCount[index1] = 0;
              iterablesEmptyRows.push(index1 + n0);
              continue;
            }
            newIterablesIndexCount[index1] = k.length;
            for (j = 0; j < k.length; j++) {
              newValues.push(k[j]);
              unsortedIndex[l] = index1;
              l++;
            }
          }

          // Create the Sort map used to sort both the values and the valueToData indices
          var sortMap = sortRange(t);

          // Use the sortMap to sort the newValues
          newValues = permute(newValues, sortMap);


          // Use the sortMap to sort the unsortedIndex map
          // newIndex should be a map of sortedValue -> crossfilterData
          newIndex = permute(unsortedIndex, sortMap);

        } else {
          // Permute new values into natural order using a standard sorted index.
          sourceValues = ensureSourceValues();
          if (sourceValues) {
            newValues = sourceValues;
          } else if (useStoredRecords) {
            newValues = new Array(n1);
            for (var recordIndex = 0; recordIndex < n1; ++recordIndex) {
              newValues[recordIndex] = value(getSourceRecord(recordIndex));
            }
          } else {
            newValues = newData.map(value);
          }
          newIndex = sortRange(n1);
          newValues = permute(newValues, newIndex);
        }

        // Bisect newValues to determine which new records are selected.
        var bounds = refilter(newValues), lo1 = bounds[0], hi1 = bounds[1];

        var index2, index3, index4;
        if (iterable) {
          n1 = t;
          if (refilterFunction) {
            for (index2 = 0; index2 < n1; ++index2) {
              if (!refilterFunction(newValues[index2], index2)) {
                if (--newIterablesIndexCount[newIndex[index2]] === 0) {
                  filterStore.setSlotExcluded(dimSlot, newIndex[index2] + n0);
                }
                newIterablesIndexFilterStatus[index2] = 1;
              }
            }
          } else {
            for (index3 = 0; index3 < lo1; ++index3) {
              if (--newIterablesIndexCount[newIndex[index3]] === 0) {
                filterStore.setSlotExcluded(dimSlot, newIndex[index3] + n0);
              }
              newIterablesIndexFilterStatus[index3] = 1;
            }
            for (index4 = hi1; index4 < n1; ++index4) {
              if (--newIterablesIndexCount[newIndex[index4]] === 0) {
                filterStore.setSlotExcluded(dimSlot, newIndex[index4] + n0);
              }
              newIterablesIndexFilterStatus[index4] = 1;
            }
          }
        } else {
          if (refilterFunction) {
            for (index2 = 0; index2 < n1; ++index2) {
              if (!refilterFunction(newValues[index2], index2)) {
                filterStore.setSlotExcluded(dimSlot, newIndex[index2] + n0);
              }
            }
          } else {
            for (index3 = 0; index3 < lo1; ++index3) {
              filterStore.setSlotExcluded(dimSlot, newIndex[index3] + n0);
            }
            for (index4 = hi1; index4 < n1; ++index4) {
              filterStore.setSlotExcluded(dimSlot, newIndex[index4] + n0);
            }
          }
        }

        // If this dimension previously had no data, then we don't need to do the
        // more expensive merge operation; use the new values and index as-is.
        if (!n0) {
          values = newValues;
          index = newIndex;
          iterablesIndexCount = newIterablesIndexCount;
          iterablesIndexFilterStatus = newIterablesIndexFilterStatus;
          exactRangeCache.clear();
          lo0 = lo1;
          hi0 = hi1;
          return;
        }



        var oldValues = values,
          oldIndex = index,
          oldIterablesIndexFilterStatus = iterablesIndexFilterStatus,
          old_n0,
          i1 = 0;

        i0 = 0;

        if(iterable){
          old_n0 = n0;
          n0 = oldValues.length;
          n1 = t;
        }

        // Otherwise, create new arrays into which to merge new and old.
        values = iterable ? new Array(n0 + n1) : new Array(n);
        index = iterable ? new Array(n0 + n1) : cr_index(n, n);
        if(iterable) iterablesIndexFilterStatus = cr_index(n0 + n1, 1);

        // Concatenate the newIterablesIndexCount onto the old one.
        if(iterable) {
          var oldiiclength = iterablesIndexCount.length;
          iterablesIndexCount = xfilterArray.arrayLengthen(iterablesIndexCount, n);
          for(var j=0; j+oldiiclength < n; j++) {
            iterablesIndexCount[j+oldiiclength] = newIterablesIndexCount[j];
          }
        }

        // Merge the old and new sorted values, and old and new index.
        var index5 = 0;
        for (; i0 < n0 && i1 < n1; ++index5) {
          if (compareNaturalOrder(oldValues[i0], newValues[i1]) < 0) {
            values[index5] = oldValues[i0];
            if(iterable) iterablesIndexFilterStatus[index5] = oldIterablesIndexFilterStatus[i0];
            index[index5] = oldIndex[i0++];
          } else {
            values[index5] = newValues[i1];
            if(iterable) iterablesIndexFilterStatus[index5] = newIterablesIndexFilterStatus[i1];
            index[index5] = newIndex[i1++] + (iterable ? old_n0 : n0);
          }
        }

        // Add any remaining old values.
        for (; i0 < n0; ++i0, ++index5) {
          values[index5] = oldValues[i0];
          if(iterable) iterablesIndexFilterStatus[index5] = oldIterablesIndexFilterStatus[i0];
          index[index5] = oldIndex[i0];
        }

        // Add any remaining new values.
        for (; i1 < n1; ++i1, ++index5) {
          values[index5] = newValues[i1];
          if(iterable) iterablesIndexFilterStatus[index5] = newIterablesIndexFilterStatus[i1];
          index[index5] = newIndex[i1] + (iterable ? old_n0 : n0);
        }

        // Bisect again to recompute lo0 and hi0.
        exactRangeCache.clear();
        bounds = refilter(values), lo0 = bounds[0], hi0 = bounds[1];
      }

      // When all filters have updated, notify index listeners of the new values.
      function postAdd(newData, n0, n1) {
        if (deferredInit) return;
        indexListeners.forEach(function(l) { l(newValues, newIndex, n0, n1); });
        newValues = newIndex = null;
      }

      function removeData(reIndex) {
        if (deferredInit) return;
        if (rawNumericState && !values) {
          var rLen = 0,
              ri,
              rj,
              rawHasMask = false;
          for (ri = 0; ri < reIndex.length; ++ri) {
            if (reIndex[ri] !== REMOVED_INDEX) ++rLen;
          }
          var nextRawVals = new Float64Array(rLen < 64 ? 64 : rLen);
          var oldRawVals = getRawNumericValues();
          for (ri = 0, rj = 0; ri < reIndex.length; ++ri) {
            if (reIndex[ri] === REMOVED_INDEX) continue;
            nextRawVals[rj++] = oldRawVals[ri];
            if (!rawHasMask && filterStore.isSlotExcluded(dimSlot, ri)) rawHasMask = true;
          }
          if (!rawHasMask && dimSlot.active) {
            filterStore.deactivate(dimSlot);
          }
          freeRawNumericHandles(rawNumericState);
          rawNumericState.numCol = null;
          rawNumericState.values = nextRawVals;
          rawNumericState.sortedLength = 0;
          rawNumericState.hasActiveFilterMask = rawHasMask;
          rawNumericState.lastMaskedCount = -1;
          rawNumericState.version += 1;
          lo0 = 0;
          hi0 = 0;
          for (ri = 0; ri < dimensionGroups.length; ++ri) {
            if (typeof dimensionGroups[ri]._onRawNumericRemove === 'function') {
              dimensionGroups[ri]._onRawNumericRemove();
            }
          }
          return;
        }
        if (lazyEncodedState && !values) {
          compactLazyEncodedState(reIndex);
          return;
        }

        if (iterable) {
          for (var i0 = 0, i1 = 0; i0 < iterablesEmptyRows.length; i0++) {
            if (reIndex[iterablesEmptyRows[i0]] !== REMOVED_INDEX) {
              iterablesEmptyRows[i1] = reIndex[iterablesEmptyRows[i0]];
              i1++;
            }
          }
          iterablesEmptyRows.length = i1;
          for (i0 = 0, i1 = 0; i0 < n; i0++) {
            if (reIndex[i0] !== REMOVED_INDEX) {
              if (i1 !== i0) iterablesIndexCount[i1] = iterablesIndexCount[i0];
              i1++;
            }
          }
          iterablesIndexCount = iterablesIndexCount.slice(0, i1);
        }
        // Rewrite our index, overwriting removed values
        var n0 = values.length;
        for (var i = 0, j = 0, oldDataIndex; i < n0; ++i) {
          oldDataIndex = index[i];
          if (reIndex[oldDataIndex] !== REMOVED_INDEX) {
            if (i !== j) values[j] = values[i];
            index[j] = reIndex[oldDataIndex];
            if (iterable) {
              iterablesIndexFilterStatus[j] = iterablesIndexFilterStatus[i];
            }
            ++j;
          }
        }
        values.length = j;
        if (iterable) iterablesIndexFilterStatus = iterablesIndexFilterStatus.slice(0, j);
        while (j < n0) index[j++] = 0;

        // Bisect again to recompute lo0 and hi0.
        exactRangeCache.clear();
        var bounds = refilter(values);
        lo0 = bounds[0], hi0 = bounds[1];
      }

      // Updates the selected values based on the specified bounds [lo, hi].
      // This implementation is used by all the public filter methods.
      function filterIndexBounds(bounds, includeEmptyRows, nextMode) {
        var lo1 = bounds[0],
            hi1 = bounds[1],
            previousMode = filterMode,
            oldRanges = resolveCurrentRanges(),
            newRanges = lo1 === hi1 ? [] : [[lo1, hi1]];

        if (includeEmptyRows === undefined) {
          includeEmptyRows = false;
        }
        if (nextMode === undefined) {
          nextMode = 'bounds';
        }

        if (oldRanges === null) {
          refilterFunction = null;
          filterMode = nextMode;
          filterInValues = null;
          filterIndexFunction(function(d, i) { return lo1 <= i && i < hi1; }, includeEmptyRows);
          lo0 = lo1;
          hi0 = hi1;
          return dimension;
        }

        refilterFunction = null;
        filterMode = nextMode;
        filterInValues = null;

        if (previousMode === 'in') {
          return filterIndexRanges(oldRanges, newRanges, includeEmptyRows);
        }

        var i,
            j,
            added = [],
            removed = [],
            valueIndexAdded = [],
            valueIndexRemoved = [];

        if (lo1 < lo0) {
          for (i = lo1, j = Math.min(lo0, hi1); i < j; ++i) {
            added.push(index[i]);
            valueIndexAdded.push(i);
          }
        } else if (lo1 > lo0) {
          for (i = lo0, j = Math.min(lo1, hi0); i < j; ++i) {
            removed.push(index[i]);
            valueIndexRemoved.push(i);
          }
        }

        if (hi1 > hi0) {
          for (i = Math.max(lo1, hi0), j = hi1; i < j; ++i) {
            added.push(index[i]);
            valueIndexAdded.push(i);
          }
        } else if (hi1 < hi0) {
          for (i = Math.max(lo0, hi1), j = hi0; i < j; ++i) {
            removed.push(index[i]);
            valueIndexRemoved.push(i);
          }
        }

        lo0 = lo1;
        hi0 = hi1;

        return applyFilterChanges(added, removed, valueIndexAdded, valueIndexRemoved, includeEmptyRows);
      }

      // Filters this dimension using the specified range, value, or null.
      // If the range is null, this is equivalent to filterAll.
      // If the range is an array, this is equivalent to filterRange.
      // Otherwise, this is equivalent to filterExact.
      function filter(range) {
        return range == null
            ? filterAll() : Array.isArray(range)
            ? filterRange(range) : typeof range === "function"
            ? filterFunction(range)
            : filterExact(range);
      }

      function materializeRawBrushBitset() {
        if (!rawNumericState || values) return;
        var vals = getRawNumericValues();
        var writeMode = dimSlot.brushKind === 'exact' ? 3 : 4;
        var matched = filterStore.writePredicateNoDelta(dimSlot, writeMode, vals, dimSlot.brushLo, dimSlot.brushHi, rawNumericState.numCol || rawNumericState);
        if (matched === n) {
          filterStore.deactivate(dimSlot);
          rawNumericState.hasActiveFilterMask = false;
          rawNumericState.lastMaskedCount = 0;
        } else {
          rawNumericState.hasActiveFilterMask = true;
          rawNumericState.lastMaskedCount = n - matched;
        }
      }

      function materializeLazyBrushBitset() {
        if (!lazyEncodedState || values) return;
        var targetCodes = dimSlot.brushKind === 'exact'
          ? encodeLazyFilterValues([dimSlot.brushLo])
          : computeLazyRangeCodes([dimSlot.brushLo, dimSlot.brushHi]);
        if (!targetCodes) {
          filterStore.writePredicateNoDelta(dimSlot, 0, lazyEncodedState.codes, 0, 0, lazyEncodedState);
          lazyEncodedState.hasActiveFilterMask = true;
          lazyEncodedState.lastSelectedCount = 0;
          return;
        }
        var selCount = countLazySelectedRows(targetCodes);
        if (selCount === n) {
          filterStore.deactivate(dimSlot);
          lazyEncodedState.hasActiveFilterMask = false;
          lazyEncodedState.lastSelectedCount = -1;
          return;
        }
        var targetCount = targetCodes.length;
        var writeMode = targetCount === 0 ? 0 : (targetCount === 1 ? 1 : 2);
        var argA = targetCount === 1 ? targetCodes[0] : null;
        var argB = 0;
        if (targetCount > 1) {
          argB = nextLazyMarkVersion();
          argA = lazyEncodedState.selectionMarks;
          for (var mi = 0; mi < targetCount; ++mi) argA[targetCodes[mi]] = argB;
        }
        filterStore.writePredicateNoDelta(dimSlot, writeMode, lazyEncodedState.codes, argA, argB, lazyEncodedState);
        lazyEncodedState.hasActiveFilterMask = true;
        lazyEncodedState.lastSelectedCount = selCount;
      }

      function tryEnterFalconBrush(queryKind, lo, hi, isRaw) {
        if (transientFilterDepth > 0 || batchedFilterDepth > 0 || n < 256) {
          return false;
        }
        var otherMode = filterListeners.length > 0 ? inspectOtherFilterListeners(dimSlot) : 0;
        if (otherMode !== 1) {
          return false;
        }
        if (brushDimSlot !== dimSlot) {
          invalidateBrushState();
          brushDimSlot = dimSlot;
          return false;
        }
        if (brushBuildFailed) {
          return false;
        }
        // On exact queries, only use Falcon if discrete mode (raw or lazy); avoid continuous CSR exact scan overhead on single clicks
        if (queryKind === 'exact' && brushFalcon && brushFalcon.mode !== 'discrete') {
          return false;
        }
        filterMode = 'bounds';
        lo0 = 0;
        hi0 = 0;
        brushActive = true;
        // Deferred masks can outlive the shared Falcon cache, including across appends.
        dimSlot.brushKind = queryKind;
        dimSlot.brushLo = lo;
        dimSlot.brushHi = hi;
        brushDimSource = isRaw
          ? function() {
              return {
                codesHandle: null,
                getRawVals: getRawNumericValues,
                isNumeric: true,
                lazyCodeCounts: null,
                lazyCodes: null,
                lazyCodeToValue: null,
                rawCol: rawNumericState.numCol || rawNumericState,
                rawVals: getRawNumericValues()
              };
            }
          : function() {
              return {
                codesHandle: lazyEncodedState,
                getRawVals: null,
                isNumeric: lazyEncodedState.isPureNumeric,
                lazyCodeCounts: lazyEncodedState.codeCounts,
                lazyCodes: lazyEncodedState.codes,
                lazyCodeToValue: lazyEncodedState.codeToValue,
                rawCol: null,
                rawVals: null
              };
            };
        dimSlot.materialize = isRaw ? materializeRawBrushBitset : materializeLazyBrushBitset;
        filterStore.markDirty(dimSlot);
        if (isRaw) {
          rawNumericState.hasActiveFilterMask = true;
          rawNumericState.lastMaskedCount = -1;
        } else {
          lazyEncodedState.hasActiveFilterMask = true;
          lazyEncodedState.lastSelectedCount = -1;
        }
        notifyFilterListeners(dimSlot, EMPTY_ARRAY, EMPTY_ARRAY, true);
        return true;
      }

      // Filters this dimension to select the exact value.
      function filterExact(value) {
        ensureDeferredReady();
        lazyFilterTargetCodes = null;
        lazyFilterTargetCodesVersion = 0;
        if (rawNumericState && !values) {
          if (isLazyEncodedValue(value)) {
            filterValue = value;
            setFilterValuePresent(true);
            refilter = xfilterFilter.filterExact(bisect, value);
            refilterFunction = null;
            filterInValues = null;
            if (typeof value === 'number' && value === value) {
              if (tryEnterFalconBrush('exact', value, value, true)) {
                return dimension;
              }
              if (brushDimSlot === dimSlot) brushActive = false;
              return applyRawNumericPredicate(1, value, 0, 'bounds');
            }
            if (brushDimSlot === dimSlot) invalidateBrushState();
            return applyRawNumericPredicate(0, 0, 0, 'bounds');
          }
          materializeLazyEncodedState();
        }
        if (lazyEncodedState && !values) {
          var exactCodes = encodeLazyFilterValues([value]);
          if (exactCodes) {
            filterValue = value;
            setFilterValuePresent(true);
            refilter = xfilterFilter.filterExact(bisect, value);
            refilterFunction = null;
            filterInValues = null;
            if (
              hasLazyEncodedGroupingSupport()
              && ((lazyEncodedState.isPureNumeric && typeof value === 'number' && value === value)
                || (lazyEncodedState.isPureString && typeof value === 'string'))
              && tryEnterFalconBrush('exact', value, value, false)
            ) {
              return dimension;
            }
            if (brushDimSlot === dimSlot) brushActive = false;
            return applyLazyEncodedFilter(exactCodes, 'bounds');
          }
          materializeLazyEncodedState();
        }

        if (brushDimSlot === dimSlot) invalidateBrushState();
        filterValue = value;
        setFilterValuePresent(true);
        refilter = xfilterFilter.filterExact(bisect, value);
        var range = getExactRange(value);
        return filterIndexBounds(range || [0, 0], false, 'bounds');
      }

      function filterIn(valuesToSelect) {
        ensureDeferredReady();
        filterStore.ensureSlotMaterialized(dimSlot);
        if (brushDimSlot === dimSlot) invalidateBrushState();
        lazyFilterTargetCodes = null;
        lazyFilterTargetCodesVersion = 0;
        if (rawNumericState && !values) {
          var rawExactFilterValues = normalizeExactFilterValues(valuesToSelect),
              allLazy = true,
              numSet = new Set(),
              ri;
          for (ri = 0; ri < rawExactFilterValues.length; ++ri) {
            var rv = rawExactFilterValues[ri];
            if (!isLazyEncodedValue(rv)) {
              allLazy = false;
              break;
            }
            if (typeof rv === 'number' && rv === rv) {
              numSet.add(rv);
            }
          }
          if (allLazy) {
            filterValue = valuesToSelect;
            setFilterValuePresent(true);
            refilter = xfilterFilter.filterAll;
            refilterFunction = null;
            filterMode = 'in';
            filterInValues = rawExactFilterValues;
            if (numSet.size === 0) {
              return applyRawNumericPredicate(0, 0, 0, 'in');
            }
            if (numSet.size === 1) {
              return applyRawNumericPredicate(1, numSet.values().next().value, 0, 'in');
            }
            return applyRawNumericPredicate(3, numSet, 0, 'in');
          }
          materializeLazyEncodedState();
        }
        if (lazyEncodedState && !values) {
          var lazyExactFilterValues = normalizeExactFilterValues(valuesToSelect),
              lazyEncodedValues = encodeLazyFilterValues(lazyExactFilterValues);

          if (lazyEncodedValues) {
            filterValue = valuesToSelect;
            setFilterValuePresent(true);
            refilter = xfilterFilter.filterAll;
            refilterFunction = null;
            filterMode = 'in';
            filterInValues = lazyExactFilterValues;
            return applyLazyEncodedFilter(lazyEncodedValues, 'in');
          }

          materializeLazyEncodedState();
        }

        var exactFilterValues = normalizeExactFilterValues(valuesToSelect),
            nextRanges = exactRanges(exactFilterValues),
            previousRanges = resolveCurrentRanges(),
            selectedValues = new Set(exactFilterValues),
            predicate = function(d) { return selectedValues.has(d); };

        filterValue = valuesToSelect;
        setFilterValuePresent(true);
        refilter = xfilterFilter.filterAll;
        refilterFunction = predicate;
        filterMode = 'in';
        filterInValues = exactFilterValues;

        if (previousRanges === null) {
          filterIndexFunction(predicate, false);
          lo0 = nextRanges.length ? nextRanges[0][0] : 0;
          hi0 = nextRanges.length ? nextRanges[nextRanges.length - 1][1] : 0;
          return dimension;
        }

        return filterIndexRanges(previousRanges, nextRanges, false);
      }

      // Filters this dimension to select the specified range [lo, hi].
      // The lower bound is inclusive, and the upper bound is exclusive.
      function filterRange(range) {
        ensureDeferredReady();
        if (rawNumericState && !values) {
          var rLo = range[0],
              rHi = range[1];
          if (typeof rLo === 'number' && typeof rHi === 'number' && rLo === rLo && rHi === rHi) {
            filterValue = range;
            setFilterValuePresent(true);
            refilter = xfilterFilter.filterRange(bisect, range);
            refilterFunction = null;
            filterInValues = null;
            if (tryEnterFalconBrush('range', rLo, rHi, true)) {
              return dimension;
            }
            if (brushDimSlot === dimSlot) brushActive = false;
            return applyRawNumericPredicate(2, rLo, rHi, 'bounds');
          }
          upgradeRawNumericToLazy(n);
        }
        if (lazyEncodedState && !values && hasLazyEncodedGroupingSupport()) {
          filterValue = range;
          setFilterValuePresent(true);
          refilter = xfilterFilter.filterRange(bisect, range);
          refilterFunction = null;
          filterInValues = null;
          filterMode = 'bounds';
          if (
            ((lazyEncodedState.isPureNumeric && typeof range[0] === 'number' && typeof range[1] === 'number' && range[0] === range[0] && range[1] === range[1])
              || (lazyEncodedState.isPureString && typeof range[0] === 'string' && typeof range[1] === 'string'))
            && tryEnterFalconBrush('range', range[0], range[1], false)
          ) {
            lazyFilterTargetCodes = null;
            lazyFilterTargetCodesVersion = 0;
            return dimension;
          }
          if (brushDimSlot === dimSlot) brushActive = false;
          lazyFilterTargetCodes = computeLazyRangeCodes(range);
          lazyFilterTargetCodesVersion = lazyEncodedState.codeToValue.length;
          return applyLazyEncodedFilter(lazyFilterTargetCodes, 'bounds');
        }

        if (lazyEncodedState && !values) {
          materializeLazyEncodedState();
        }

        if (brushDimSlot === dimSlot) invalidateBrushState();
        filterValue = range;
        setFilterValuePresent(true);
        return filterIndexBounds((refilter = xfilterFilter.filterRange(bisect, range))(values), false, 'bounds');
      }

      // Clears any filters on this dimension.
      function filterAll() {
        lazyFilterTargetCodes = null;
        lazyFilterTargetCodesVersion = 0;
        if (brushDimSlot === dimSlot) {
          invalidateBrushState();
        }
        if (deferredInit) {
          filterValue = undefined;
          setFilterValuePresent(false);
          refilter = xfilterFilter.filterAll;
          refilterFunction = null;
          filterInValues = null;
          filterMode = 'all';
          return dimension;
        }
        if (rawNumericState && !values) {
          filterValue = undefined;
          setFilterValuePresent(false);
          refilter = xfilterFilter.filterAll;
          refilterFunction = null;
          filterInValues = null;
          filterMode = 'all';
          return applyRawNumericClearFilter();
        }
        if (lazyEncodedState && !values) {
          filterValue = undefined;
          setFilterValuePresent(false);
          refilter = xfilterFilter.filterAll;
          refilterFunction = null;
          filterInValues = null;
          filterMode = 'all';
          return applyLazyClearFilter();
        }

        filterValue = undefined;
        setFilterValuePresent(false);
        refilter = xfilterFilter.filterAll;

        return filterIndexBounds((refilter = xfilterFilter.filterAll)(values), true, 'all');
      }

      // Filters this dimension using an arbitrary function.
      function filterFunction(f) {
        ensureDeferredReady();
        filterStore.ensureSlotMaterialized(dimSlot);
        if (brushDimSlot === dimSlot) invalidateBrushState();
        lazyFilterTargetCodes = null;
        lazyFilterTargetCodesVersion = 0;
        if ((rawNumericState || lazyEncodedState) && !values) {
          materializeLazyEncodedState();
        }

        filterValue = f;
        setFilterValuePresent(true);

        refilterFunction = f;
        refilter = xfilterFilter.filterAll;
        filterMode = 'function';
        filterInValues = null;

        filterIndexFunction(f, false);

        var bounds = refilter(values);
        lo0 = bounds[0], hi0 = bounds[1];

        return dimension;
      }

      function filterIndexFunction(f, filterAll) {
        var i,
            k,
            x,
            added = [],
            removed = [],
            valueIndexAdded = [],
            valueIndexRemoved = [],
            indexLength = values.length;

        if (!iterable) {
          for (i = 0; i < indexLength; ++i) {
            k = index[i];
            if (!filterStore.isSlotExcluded(dimSlot, k) ^ !!(x = f(values[i], i))) {
              if (x) added.push(k);
              else removed.push(k);
            }
          }
        }

        if (iterable) {
          for (i = 0; i < indexLength; ++i) {
            if (f(values[i], i)) {
              added.push(index[i]);
              valueIndexAdded.push(i);
            } else {
              removed.push(index[i]);
              valueIndexRemoved.push(i);
            }
          }
        }

        if (!iterable) {
          if (filterAll) {
            filterStore.deactivate(dimSlot);
          } else {
            for (i = 0; i < added.length; i++) {
              filterStore.setSlotIncluded(dimSlot, added[i]);
            }
            for (i = 0; i < removed.length; i++) {
              filterStore.setSlotExcluded(dimSlot, removed[i]);
            }
          }
        } else {
          var newAdded = [];
          var newRemoved = [];
          for (i = 0; i < added.length; i++) {
            if (iterablesIndexFilterStatus[valueIndexAdded[i]] === 1) {
              iterablesIndexCount[added[i]]++;
              iterablesIndexFilterStatus[valueIndexAdded[i]] = 0;
              if (iterablesIndexCount[added[i]] === 1) {
                filterStore.setSlotIncluded(dimSlot, added[i]);
                newAdded.push(added[i]);
              }
            }
          }
          for (i = 0; i < removed.length; i++) {
            if (iterablesIndexFilterStatus[valueIndexRemoved[i]] === 0) {
              iterablesIndexCount[removed[i]]--;
              iterablesIndexFilterStatus[valueIndexRemoved[i]] = 1;
              if (iterablesIndexCount[removed[i]] === 0) {
                filterStore.setSlotExcluded(dimSlot, removed[i]);
                newRemoved.push(removed[i]);
              }
            }
          }

          added = newAdded;
          removed = newRemoved;

          if (filterAll) {
            for (i = 0; i < iterablesEmptyRows.length; i++) {
              k = iterablesEmptyRows[i];
              if (filterStore.isSlotExcluded(dimSlot, k)) {
                filterStore.setSlotIncluded(dimSlot, k);
                added.push(k);
              }
            }
            filterStore.deactivate(dimSlot);
          } else {
            for (i = 0; i < iterablesEmptyRows.length; i++) {
              k = iterablesEmptyRows[i];
              if (!filterStore.isSlotExcluded(dimSlot, k)) {
                filterStore.setSlotExcluded(dimSlot, k);
                removed.push(k);
              }
            }
          }
        }

        notifyFilterListeners(dimSlot, added, removed);
      }

      function currentFilter() {
        return filterValue;
      }

      function hasCurrentFilter() {
        return filterValuePresent;
      }

      function readDimensionBounds() {
        if (iterable) {
          return null;
        }
        ensureDeferredReady();

        if (rawNumericState && !values) {
          if (n && rawNumericState.sortedLength === n) {
            var first = filteredIndexesSlice(0, 1, false);
            if (!first.length) return { max: null, min: null };
            var last = filteredIndexesSlice(0, 1, true);
            var ordered = getRawNumericValues();
            return { max: ordered[last[0]], min: ordered[first[0]] };
          }
          // Extracting active rows can grow WASM memory and detach prior column views.
          var rActive = getActiveRows(),
              rVals = getRawNumericValues(),
              rMin,
              rMax,
              ri,
              rv;
          if (!rActive) {
            if (!n) return { max: null, min: null };
            if (rawNumericState.boundsVersion === rawNumericState.version) {
              return { max: rawNumericState.cachedMax, min: rawNumericState.cachedMin };
            }
            rMin = rMax = rVals[0];
            for (ri = 1; ri < n; ++ri) {
              rv = rVals[ri];
              if (rv < rMin) rMin = rv;
              else if (rv > rMax) rMax = rv;
            }
            rawNumericState.cachedMin = rMin;
            rawNumericState.cachedMax = rMax;
            rawNumericState.boundsVersion = rawNumericState.version;
            return { max: rMax, min: rMin };
          }
          var rLen = rActive.length,
              rIdx = rActive.indices;
          if (!rLen) return { max: null, min: null };
          rMin = rMax = rVals[rIdx[0]];
          for (ri = 1; ri < rLen; ++ri) {
            rv = rVals[rIdx[ri]];
            if (rv < rMin) rMin = rv;
            if (rv > rMax) rMax = rv;
          }
          return { max: rMax, min: rMin };
        }

        if (lazyEncodedState && !values) {
          var active = getActiveRows(),
              codeToValue = lazyEncodedState.codeToValue,
              codeCounts = lazyEncodedState.codeCounts,
              codes = lazyEncodedState.codes,
              isPureNum = lazyEncodedState.isPureNumeric,
              hasAny = false,
              minVal = null,
              maxVal = null,
              c,
              i,
              v;

          if (!active) {
            if (!n) return { max: null, min: null };
            if (isPureNum) {
              for (c = 1; c < codeToValue.length; ++c) {
                if (!codeCounts[c]) continue;
                v = codeToValue[c];
                if (!hasAny) {
                  minVal = maxVal = v;
                  hasAny = true;
                } else {
                  if (v < minVal) minVal = v;
                  if (v > maxVal) maxVal = v;
                }
              }
            } else {
              for (c = 1; c < codeToValue.length; ++c) {
                if (!codeCounts[c]) continue;
                v = codeToValue[c];
                if (!hasAny) {
                  minVal = maxVal = v;
                  hasAny = true;
                } else {
                  if (compareNaturalOrder(v, minVal) < 0) minVal = v;
                  if (compareNaturalOrder(v, maxVal) > 0) maxVal = v;
                }
              }
            }
            return {
              max: hasAny && maxVal != null ? maxVal : null,
              min: hasAny && minVal != null ? minVal : null
            };
          }

          var activeLen = active.length,
              activeIdx = active.indices;
          if (!activeLen) {
            return { max: null, min: null };
          }

          if (isPureNum) {
            minVal = maxVal = codeToValue[codes[activeIdx[0]]];
            for (i = 1; i < activeLen; ++i) {
              v = codeToValue[codes[activeIdx[i]]];
              if (v < minVal) minVal = v;
              if (v > maxVal) maxVal = v;
            }
            return {
              max: maxVal != null ? maxVal : null,
              min: minVal != null ? minVal : null
            };
          }

          var markVersion = nextLazyMarkVersion(),
              marks = lazyEncodedState.selectionMarks;
          for (i = 0; i < activeLen; ++i) {
            marks[codes[activeIdx[i]]] = markVersion;
          }
          for (c = 1; c < codeToValue.length; ++c) {
            if (marks[c] !== markVersion) continue;
            v = codeToValue[c];
            if (!hasAny) {
              minVal = maxVal = v;
              hasAny = true;
            } else {
              if (compareNaturalOrder(v, minVal) < 0) minVal = v;
              if (compareNaturalOrder(v, maxVal) > 0) maxVal = v;
            }
          }
          return {
            max: hasAny && maxVal != null ? maxVal : null,
            min: hasAny && minVal != null ? minVal : null
          };
        }

        if (!values) {
          return { max: null, min: null };
        }

        var loVal = null,
            hiVal = null,
            idx;
        for (idx = lo0; idx < hi0; ++idx) {
          if (filterStore.isActive(index[idx])) {
            loVal = values[idx];
            break;
          }
        }
        if (idx === hi0) {
          return { max: null, min: null };
        }
        for (idx = hi0 - 1; idx >= lo0; --idx) {
          if (filterStore.isActive(index[idx])) {
            hiVal = values[idx];
            break;
          }
        }
        return {
          max: hiVal == null ? null : hiVal,
          min: loVal == null ? null : loVal
        };
      }

      function lazyTopBottomIndex(k, skipOffset, isTop) {
        if (k <= 0) {
          return [];
        }
        var isRaw = !!(rawNumericState && !lazyEncodedState);
        if (!isRaw && lazyEncodedState.hasUnorderable) {
          return null;
        }

        var toSkip = skipOffset && skipOffset > 0 ? skipOffset : 0,
            need = k + toSkip,
            activeIndices = null,
            rowCount;

        if (isRaw && rawNumericState.sortedLength !== -1) {
          // Appends only need checking from the last verified row, including the batch boundary.
          var ordered = getRawNumericValues();
          var checked = rawNumericState.sortedLength || 1;
          while (checked < n && ordered[checked - 1] <= ordered[checked]) ++checked;
          rawNumericState.sortedLength = checked < n ? -1 : n;
          if (checked >= n) return filteredIndexesSlice(toSkip, k, isTop);
        }

        var active = getActiveRows();
        if (!active) {
          rowCount = n;
        } else {
          activeIndices = active.indices;
          rowCount = active.length;
        }

        if (rowCount <= toSkip) {
          return [];
        }

        if (need > 4096 && rowCount > 4096) {
          return null;
        }

        var rawVals = isRaw ? getRawNumericValues() : null,
            codes = isRaw ? null : lazyEncodedState.codes,
            useNumeric = isRaw || lazyEncodedState.isPureNumeric,
            keyTable = isRaw ? null : (useNumeric ? lazyEncodedState.codeToValue : getLazyCodeRank()),
            i,
            r,
            v;

        if (need >= rowCount) {
          var allRows = new Array(rowCount);
          if (activeIndices) {
            for (i = 0; i < rowCount; ++i) allRows[i] = activeIndices[i];
          } else {
            for (i = 0; i < rowCount; ++i) allRows[i] = i;
          }
          if (isRaw) {
            allRows.sort(isTop
              ? function(a, b) {
                  var va = rawVals[a], vb = rawVals[b];
                  return va < vb ? 1 : va > vb ? -1 : b - a;
                }
              : function(a, b) {
                  var va = rawVals[a], vb = rawVals[b];
                  return va < vb ? -1 : va > vb ? 1 : a - b;
                });
          } else {
            allRows.sort(isTop
              ? function(a, b) {
                  var va = keyTable[codes[a]], vb = keyTable[codes[b]];
                  return va < vb ? 1 : va > vb ? -1 : b - a;
                }
              : function(a, b) {
                  var va = keyTable[codes[a]], vb = keyTable[codes[b]];
                  return va < vb ? -1 : va > vb ? 1 : a - b;
                });
          }
          return toSkip > 0 ? allRows.slice(toSkip, toSkip + k) : (allRows.length > k ? allRows.slice(0, k) : allRows);
        }

        var heapRow = new Uint32Array(need),
            heapVal = useNumeric ? new Float64Array(need) : new Uint32Array(need),
            heapSize = 0,
            heapRoot = 0,
            pos,
            parent,
            left,
            right,
            child,
            pv,
            pr,
            cv,
            cr;

        function pushTop(val, row) {
          if (heapSize < need) {
            pos = heapSize++;
            while (pos > 0) {
              parent = (pos - 1) >>> 1;
              pv = heapVal[parent];
              pr = heapRow[parent];
              if (val < pv || (val === pv && row < pr)) {
                heapVal[pos] = pv;
                heapRow[pos] = pr;
                pos = parent;
              } else {
                break;
              }
            }
            heapVal[pos] = val;
            heapRow[pos] = row;
            if (heapSize === need) heapRoot = heapVal[0];
          } else {
            pos = 0;
            while ((left = (pos << 1) + 1) < heapSize) {
              child = left;
              right = left + 1;
              if (right < heapSize) {
                cv = heapVal[right];
                cr = heapRow[right];
                if (cv < heapVal[left] || (cv === heapVal[left] && cr < heapRow[left])) {
                  child = right;
                }
              }
              cv = heapVal[child];
              cr = heapRow[child];
              if (cv < val || (cv === val && cr < row)) {
                heapVal[pos] = cv;
                heapRow[pos] = cr;
                pos = child;
              } else {
                break;
              }
            }
            heapVal[pos] = val;
            heapRow[pos] = row;
            heapRoot = heapVal[0];
          }
        }

        function pushBottom(val, row) {
          if (heapSize < need) {
            pos = heapSize++;
            while (pos > 0) {
              parent = (pos - 1) >>> 1;
              pv = heapVal[parent];
              pr = heapRow[parent];
              if (val > pv || (val === pv && row > pr)) {
                heapVal[pos] = pv;
                heapRow[pos] = pr;
                pos = parent;
              } else {
                break;
              }
            }
            heapVal[pos] = val;
            heapRow[pos] = row;
            if (heapSize === need) heapRoot = heapVal[0];
          } else {
            pos = 0;
            while ((left = (pos << 1) + 1) < heapSize) {
              child = left;
              right = left + 1;
              if (right < heapSize) {
                cv = heapVal[right];
                cr = heapRow[right];
                if (cv > heapVal[left] || (cv === heapVal[left] && cr > heapRow[left])) {
                  child = right;
                }
              }
              cv = heapVal[child];
              cr = heapRow[child];
              if (cv > val || (cv === val && cr > row)) {
                heapVal[pos] = cv;
                heapRow[pos] = cr;
                pos = child;
              } else {
                break;
              }
            }
            heapVal[pos] = val;
            heapRow[pos] = row;
            heapRoot = heapVal[0];
          }
        }

        if (isTop) {
          if (isRaw) {
            if (!activeIndices) {
              for (i = 0; i < need; ++i) pushTop(rawVals[i], i);
              for (; i < rowCount; ++i) {
                v = rawVals[i];
                if (v >= heapRoot) pushTop(v, i);
              }
            } else {
              for (i = 0; i < need; ++i) { r = activeIndices[i]; pushTop(rawVals[r], r); }
              for (; i < rowCount; ++i) {
                r = activeIndices[i];
                v = rawVals[r];
                if (v >= heapRoot) pushTop(v, r);
              }
            }
          } else if (!activeIndices) {
            for (i = 0; i < need; ++i) pushTop(keyTable[codes[i]], i);
            for (; i < rowCount; ++i) {
              v = keyTable[codes[i]];
              if (v >= heapRoot) pushTop(v, i);
            }
          } else {
            for (i = 0; i < need; ++i) { r = activeIndices[i]; pushTop(keyTable[codes[r]], r); }
            for (; i < rowCount; ++i) {
              r = activeIndices[i];
              v = keyTable[codes[r]];
              if (v >= heapRoot) pushTop(v, r);
            }
          }
        } else {
          if (isRaw) {
            if (!activeIndices) {
              for (i = 0; i < need; ++i) pushBottom(rawVals[i], i);
              for (; i < rowCount; ++i) {
                v = rawVals[i];
                if (v < heapRoot) pushBottom(v, i);
              }
            } else {
              for (i = 0; i < need; ++i) { r = activeIndices[i]; pushBottom(rawVals[r], r); }
              for (; i < rowCount; ++i) {
                r = activeIndices[i];
                v = rawVals[r];
                if (v < heapRoot) pushBottom(v, r);
              }
            }
          } else if (!activeIndices) {
            for (i = 0; i < need; ++i) pushBottom(keyTable[codes[i]], i);
            for (; i < rowCount; ++i) {
              v = keyTable[codes[i]];
              if (v < heapRoot) pushBottom(v, i);
            }
          } else {
            for (i = 0; i < need; ++i) { r = activeIndices[i]; pushBottom(keyTable[codes[r]], r); }
            for (; i < rowCount; ++i) {
              r = activeIndices[i];
              v = keyTable[codes[r]];
              if (v < heapRoot) pushBottom(v, r);
            }
          }
        }

        var result = new Array(heapSize);
        for (i = 0; i < heapSize; ++i) result[i] = heapRow[i];
        if (isRaw) {
          result.sort(isTop
            ? function(a, b) {
                var va = rawVals[a], vb = rawVals[b];
                return va < vb ? 1 : va > vb ? -1 : b - a;
              }
            : function(a, b) {
                var va = rawVals[a], vb = rawVals[b];
                return va < vb ? -1 : va > vb ? 1 : a - b;
              });
        } else {
          result.sort(isTop
            ? function(a, b) {
                var va = keyTable[codes[a]], vb = keyTable[codes[b]];
                return va < vb ? 1 : va > vb ? -1 : b - a;
              }
            : function(a, b) {
                var va = keyTable[codes[a]], vb = keyTable[codes[b]];
                return va < vb ? -1 : va > vb ? 1 : a - b;
              });
        }
        return toSkip > 0 ? result.slice(toSkip, toSkip + k) : (result.length > k ? result.slice(0, k) : result);
      }

      // Returns the top K selected records based on this dimension's order.
      // Note: observes this dimension's filter, unlike group and groupAll.
      function top(k, top_offset) {
        ensureDeferredReady();
        if ((rawNumericState || lazyEncodedState) && !values && !iterable) {
          var lazyRows = lazyTopBottomIndex(k, top_offset, true);
          if (lazyRows !== null) {
            var lazyOut = new Array(lazyRows.length);
            for (var li = 0; li < lazyRows.length; ++li) {
              lazyOut[li] = getRecord(lazyRows[li]);
            }
            return lazyOut;
          }
        }

        materializeLazyEncodedState();

        var array = [],
            i = hi0,
            j,
            toSkip = 0;

        if(top_offset && top_offset > 0) toSkip = top_offset;

        while (--i >= lo0 && k > 0) {
          if (filterStore.isActive(j = index[i])) {
            if(toSkip > 0) {
              //skip matching row
              --toSkip;
            } else {
              array.push(getRecord(j));
              --k;
            }
          }
        }

        if(iterable){
          for(i = 0; i < iterablesEmptyRows.length && k > 0; i++) {
            // Add row with empty iterable column at the end
            if(filterStore.isActive(j = iterablesEmptyRows[i])) {
              if(toSkip > 0) {
                //skip matching row
                --toSkip;
              } else {
                array.push(getRecord(j));
                --k;
              }
            }
          }
        }

        return array;
      }

      function topIndex(k, top_offset) {
        ensureDeferredReady();
        if ((rawNumericState || lazyEncodedState) && !values && !iterable) {
          var lazyRows = lazyTopBottomIndex(k, top_offset, true);
          if (lazyRows !== null) {
            return lazyRows;
          }
        }

        materializeLazyEncodedState();

        var array = [],
            i = hi0,
            j,
            toSkip = 0;

        if(top_offset && top_offset > 0) toSkip = top_offset;

        while (--i >= lo0 && k > 0) {
          if (filterStore.isActive(j = index[i])) {
            if(toSkip > 0) {
              --toSkip;
            } else {
              array.push(j);
              --k;
            }
          }
        }

        if(iterable){
          for(i = 0; i < iterablesEmptyRows.length && k > 0; i++) {
            if(filterStore.isActive(j = iterablesEmptyRows[i])) {
              if(toSkip > 0) {
                --toSkip;
              } else {
                array.push(j);
                --k;
              }
            }
          }
        }

        return array;
      }

      // Returns the bottom K selected records based on this dimension's order.
      // Note: observes this dimension's filter, unlike group and groupAll.
      function bottom(k, bottom_offset) {
        ensureDeferredReady();
        if ((rawNumericState || lazyEncodedState) && !values && !iterable) {
          var lazyRows = lazyTopBottomIndex(k, bottom_offset, false);
          if (lazyRows !== null) {
            var lazyOut = new Array(lazyRows.length);
            for (var li = 0; li < lazyRows.length; ++li) {
              lazyOut[li] = getRecord(lazyRows[li]);
            }
            return lazyOut;
          }
        }

        materializeLazyEncodedState();

        var array = [],
            i,
            j,
            toSkip = 0;

        if(bottom_offset && bottom_offset > 0) toSkip = bottom_offset;

        if(iterable) {
          // Add row with empty iterable column at the top
          for(i = 0; i < iterablesEmptyRows.length && k > 0; i++) {
            if(filterStore.isActive(j = iterablesEmptyRows[i])) {
              if(toSkip > 0) {
                //skip matching row
                --toSkip;
              } else {
                array.push(getRecord(j));
                --k;
              }
            }
          }
        }

        i = lo0;

        while (i < hi0 && k > 0) {
          if (filterStore.isActive(j = index[i])) {
            if(toSkip > 0) {
              //skip matching row
              --toSkip;
            } else {
              array.push(getRecord(j));
              --k;
            }
          }
          i++;
        }

        return array;
      }

      function bottomIndex(k, bottom_offset) {
        ensureDeferredReady();
        if ((rawNumericState || lazyEncodedState) && !values && !iterable) {
          var lazyRows = lazyTopBottomIndex(k, bottom_offset, false);
          if (lazyRows !== null) {
            return lazyRows;
          }
        }

        materializeLazyEncodedState();

        var array = [],
            i,
            j,
            toSkip = 0;

        if(bottom_offset && bottom_offset > 0) toSkip = bottom_offset;

        if(iterable) {
          for(i = 0; i < iterablesEmptyRows.length && k > 0; i++) {
            if(filterStore.isActive(j = iterablesEmptyRows[i])) {
              if(toSkip > 0) {
                --toSkip;
              } else {
                array.push(j);
                --k;
              }
            }
          }
        }

        i = lo0;

        while (i < hi0 && k > 0) {
          if (filterStore.isActive(j = index[i])) {
            if(toSkip > 0) {
              --toSkip;
            } else {
              array.push(j);
              --k;
            }
          }
          i++;
        }

        return array;
      }

      // Adds a new group to this dimension, using the specified key function.
      function group(key) {
        ensureDeferredReady();
        if (arguments.length < 1) key = cr_identity;

        var groupAll = key === cr_null;
        var isPureMonotonicKey = !!(key && key._xfilterPureMonotonic === true);
        var rawBucketMode = !groupAll && isPureMonotonicKey && !!(rawNumericState && !values && !iterable);

        if (rawNumericState && !values && !groupAll && !rawBucketMode) {
          if (key === cr_identity) {
            upgradeRawNumericToLazy(n);
          } else {
            materializeLazyEncodedState();
          }
        }

        var lazyIdentityMode = !rawBucketMode && key === cr_identity && hasLazyEncodedGroupingSupport();
        var lazyBucketMode = !groupAll && !rawBucketMode && !lazyIdentityMode && isPureMonotonicKey && hasLazyEncodedGroupingSupport();

        if (!groupAll && !rawBucketMode && !lazyIdentityMode && !lazyBucketMode) {
          materializeLazyEncodedState();
        }

        var group = {
          top: top,
          all: all,
          reduce: reduce,
          reduceCount: reduceCount,
          reduceSum: reduceSum,
          order: order,
          orderNatural: orderNatural,
          size: size,
          dispose: dispose,
          remove: dispose, // for backwards-compatibility
          _canPromoteToRawNumeric: !!(groupAll || lazyBucketMode),
          _coScanInfo: coScanInfo,
          _onDimensionMaterialize: onDimensionMaterialize,
          _onRawNumericPromote: onRawNumericPromote,
          _onRawNumericRemove: onRawNumericRemove,
          _onRawNumericUpgrade: onRawNumericUpgrade,
          _readColumnar: readColumnar
        };

        // Ensure that this group will be removed when the dimension is removed.
        dimensionGroups.push(group);

        var groups, // array of {key, value}
            groupIndex, // object id ↦ group id
            groupWidth = 8,
            groupCapacity = capacity(groupWidth),
            k = 0, // cardinality
            lazySortedCodes = null,
            lazyOrderVersion = -1,
            lazyCodeToGroup = null,
            bucketKeys = null,
            bucketKeyToSlot = null,
            bucketCodeToSlot = null,
            bucketOrderVersion = -1,
            bucketCodeCount = 0,
            bucketIndexedLength = 0,
            hasInvalidBucket = false,
            rawBucketKeys = null,
            rawBucketMap = null,
            rawBucketSortedOrder = null,
            rawBucketSlotToGroup = null,
            rawBucketIndexedLength = 0,
            rawBucketVersion = -1,
            rawBucketTimeStep = key && key._xfilterTimeStep ? key._xfilterTimeStep : 0,
            rawBucketTimeOffset = key && key._xfilterTimeOffset ? key._xfilterTimeOffset : 0,
            materializedVersion = 0,
            select,
            heap,
            reduceAdd,
            reduceRemove,
            reduceInitial,
            reduceMetricSpec = null,
            reduceSplitField = null,
            metricPlan = null,
            metricBuffers = null,
            slotWasmCache = { _wasmHandle: null, _wasmMirror: null },
            unfilteredData = null,
            unfilteredRowCounts = null,
            unfilteredTmpCounts = null,
            unfilteredSlotCount = 0,
            unfilteredRowLength = 0,
            unfilteredSplitMode = null,
            unfilteredSplitStride = 0,
            unfilteredValid = false,
            buffersHoldUnfiltered = false,
            countBuf = null,
            splitMode = null, // 'dense' | 'sparse'
            splitActiveStride = 0,
            sparsePairGroupIds = null,
            sparseHeadBySlot = null,
            sparseNextPair = null,
            sparsePairSplitCode = null,
            sparsePairMap = null,
            sparsePairCount = 0,
            sparseN = -1,
            sparseSplitStride = -1,
            sparseDimVersion = -1,
            reduceMode = null,
            valuesSynced = false,
            update = cr_null,
            reset = cr_null,
            resetNeeded = true,
            markResetNeeded = registerResetListener(function() {
              resetNeeded = true;
              valuesSynced = false;
            }),
            n0old;

        // The group listens to the crossfilter for when any dimension changes, so
        // that it can update the associated reduce values. It must also listen to
        // the parent dimension for when data is added, and compute new keys.
        filterListeners.push(update);
        indexListeners.push(add);
        removeDataListeners.push(removeData);

        function setFilterListener(nextUpdate, nextReset) {
          var listenerIndex = filterListeners.indexOf(update);
          update = nextUpdate;
          reset = nextReset;
          if (listenerIndex >= 0) {
            filterListeners[listenerIndex] = update;
          }
        }

        function ensureCountBuf(sizeNeeded) {
          if (countBuf && countBuf.length >= sizeNeeded) {
            return countBuf;
          }
          var nextCap = countBuf && countBuf.length ? countBuf.length : 64;
          while (nextCap < sizeNeeded) {
            nextCap = nextCap < 65536 ? nextCap << 1 : sizeNeeded;
          }
          countBuf = new Float64Array(nextCap);
          return countBuf;
        }

        function syncUpdateListenerMeta() {
          var canReset = !iterable && reduceMode !== null;
          updateMany._xfilterDimSlot = dimSlot;
          updateMany._xfilterResettable = canReset;
          updateOne._xfilterDimSlot = dimSlot;
          updateOne._xfilterResettable = canReset;
        }

        function ensureLazyOrder() {
          if (!lazyIdentityMode || !lazyEncodedState) {
            return;
          }
          if (lazyOrderVersion === lazyEncodedState.dictVersion) {
            return;
          }
          var codeToValue = lazyEncodedState.codeToValue,
              codeCounts = lazyEncodedState.codeCounts,
              sorted = [],
              c;

          if (!lazyEncodedState.hasUnorderable) {
            for (c = 1; c < codeToValue.length; ++c) {
              if (codeCounts[c] > 0) {
                sorted.push(c);
              }
            }
          } else {
            for (c = 1; c < codeToValue.length; ++c) {
              if (codeCounts[c] > 0 && isNaturallyOrderable(codeToValue[c])) {
                sorted.push(c);
              }
            }
          }
          if (lazyEncodedState.isPureNumeric || lazyEncodedState.isPureString) {
            sorted.sort(function(a, b) {
              var va = codeToValue[a], vb = codeToValue[b];
              return va < vb ? -1 : va > vb ? 1 : a - b;
            });
          } else {
            sorted.sort(function(a, b) {
              var order = compareNaturalOrder(codeToValue[a], codeToValue[b]);
              return order || a - b;
            });
          }

          lazySortedCodes = sorted;
          k = sorted.length;
          lazyOrderVersion = lazyEncodedState.dictVersion;
          lazyCodeToGroup = null;
          groups = null;
          valuesSynced = false;
        }

        function ensureLazyIdentityGroups() {
          ensureLazyOrder();
          if (groups && groups.length === k && (!lazyIdentityMode || lazyCodeToGroup)) {
            return;
          }
          var codeToValue = lazyEncodedState.codeToValue,
              len = k,
              arr = new Array(len),
              map = new Int32Array(codeToValue.length),
              i,
              c;
          map.fill(-1);
          for (i = 0; i < len; ++i) {
            c = lazySortedCodes[i];
            arr[i] = { key: codeToValue[c], value: undefined };
            map[c] = i;
          }
          groups = arr;
          lazyCodeToGroup = map;
        }

        function ensureLazyBucketLayout() {
          if (!lazyBucketMode || !lazyEncodedState) {
            return;
          }
          if (bucketOrderVersion === lazyEncodedState.version && bucketIndexedLength === n) {
            return;
          }

          var codeToValue = lazyEncodedState.codeToValue,
              codeCounts = lazyEncodedState.codeCounts,
              codes = lazyEncodedState.codes,
              codeLen = codeToValue.length,
              i,
              c,
              bk;

          // Fast incremental extend when only new rows arrived and no new or reappearing bucket key appeared.
          if (bucketKeyToSlot && bucketCodeToSlot && bucketCodeCount <= codeLen && bucketIndexedLength <= n && bucketOrderVersion > 0 && bucketIndexedLength > 0) {
            var canExtend = true;
            var newCodeToSlot = bucketCodeToSlot;
            if (newCodeToSlot.length < codeLen) {
              var nextMapCap = newCodeToSlot.length || 64;
              while (nextMapCap < codeLen) nextMapCap <<= 1;
              var nextMap = new Uint32Array(nextMapCap);
              nextMap.fill(0xffffffff);
              nextMap.set(bucketCodeToSlot);
              newCodeToSlot = nextMap;
            }
            for (c = bucketCodeCount; c < codeLen; ++c) {
              if (!codeCounts[c]) continue;
              bk = key(codeToValue[c]);
              if (!isNaturallyOrderable(bk)) {
                canExtend = false;
                break;
              }
              var existingSlot = bucketKeyToSlot.get(bk);
              if (existingSlot === undefined) {
                canExtend = false;
                break;
              }
              newCodeToSlot[c] = existingSlot;
            }
            if (canExtend && groupIndex) {
              if (groupIndex.length < n) {
                var nextGroupCap = groupIndex.length || 64;
                while (nextGroupCap < n) nextGroupCap <<= 1;
                groupIndex = xfilterArray.arrayLengthen(groupIndex, nextGroupCap);
              }
              var allMapped = true;
              for (i = bucketIndexedLength; i < n; ++i) {
                var mappedSlot = newCodeToSlot[codes[i]];
                if (mappedSlot === 0xffffffff) {
                  allMapped = false;
                  break;
                }
                groupIndex[i] = mappedSlot;
              }
              if (allMapped) {
                bucketCodeToSlot = newCodeToSlot;
                bucketCodeCount = codeLen;
                bucketIndexedLength = n;
                bucketOrderVersion = lazyEncodedState.version;
                return;
              }
            }
          }

          var uniqueKeys = [],
              keySet = new Map(),
              codeBuckets = new Array(codeLen),
              invalid = false;
          unfilteredValid = false;
          buffersHoldUnfiltered = false;
          unfilteredRowLength = 0;

          for (c = 1; c < codeLen; ++c) {
            if (!codeCounts[c]) continue;
            bk = key(codeToValue[c]);
            codeBuckets[c] = bk;
            if (isNaturallyOrderable(bk)) {
              if (!keySet.has(bk)) {
                keySet.set(bk, 1);
                uniqueKeys.push(bk);
              }
            } else {
              invalid = true;
            }
          }

          uniqueKeys.sort(compareNaturalOrder);
          var slotMap = new Map();
          for (i = 0; i < uniqueKeys.length; ++i) {
            slotMap.set(uniqueKeys[i], i);
          }

          var codeToSlot = new Uint32Array(codeLen);
          codeToSlot.fill(0xffffffff);
          var sentinel = uniqueKeys.length;
          for (c = 1; c < codeLen; ++c) {
            if (!codeCounts[c]) continue;
            bk = codeBuckets[c];
            if (isNaturallyOrderable(bk)) {
              codeToSlot[c] = slotMap.get(bk);
            } else {
              codeToSlot[c] = sentinel;
            }
          }

          bucketKeys = uniqueKeys;
          bucketKeyToSlot = slotMap;
          bucketCodeToSlot = codeToSlot;
          bucketCodeCount = codeLen;
          hasInvalidBucket = invalid;
          k = uniqueKeys.length;

          var totalSlots = k + (invalid ? 1 : 0);
          if (totalSlots > 0 && n > 0) {
            groupIndex = cr_index(n, totalSlots);
            for (i = 0; i < n; ++i) {
              groupIndex[i] = codeToSlot[codes[i]];
            }
          } else {
            groupIndex = null;
          }
          bucketIndexedLength = n;
          bucketOrderVersion = lazyEncodedState.version;
          groups = null;
          valuesSynced = false;
        }

        function ensureGroupMetricBuffers(required, preserve) {
          metricBuffers = ensureMetricBuffers(metricBuffers, metricPlan, required, preserve, getActiveWasmEngine());
          return metricBuffers;
        }

        function freeGroupSlotWasm() {
          var wasm = getExistingWasmEngine();
          if (wasm) {
            if (slotWasmCache._wasmHandle) wasm.freeHandle(slotWasmCache._wasmHandle);
            if (slotWasmCache._wasmMirror) wasm.freeHandle(slotWasmCache._wasmMirror);
          }
          slotWasmCache._wasmHandle = null;
          slotWasmCache._wasmMirror = null;
          slotWasmCache._wasmMirrorSrc = null;
          slotWasmCache._wasmMirrorLen = 0;
        }

        function getSlotCache() {
          return lazyIdentityMode ? lazyEncodedState : slotWasmCache;
        }

        function ensureRawBucketLayout() {
          if (!rawBucketMode || !rawNumericState) {
            return;
          }
          if (rawBucketVersion === rawNumericState.version && rawBucketIndexedLength === n) {
            return;
          }

          var step = rawBucketTimeStep,
              timeOff = rawBucketTimeOffset,
              start = rawBucketIndexedLength,
              keysArr = rawBucketKeys,
              bMap = rawBucketMap,
              orderDirty = !rawBucketSortedOrder,
              i,
              bk,
              rawId;

          if (!keysArr) {
            keysArr = rawBucketKeys = [];
            bMap = rawBucketMap = new Map();
            start = 0;
            orderDirty = true;
          }

          if (!groupIndex || groupIndex.length < n) {
            var nextCap = (groupIndex && groupIndex.length) ? groupIndex.length : 64;
            while (nextCap < n) nextCap <<= 1;
            var wasmRb = getActiveWasmEngine();
            var rbDone = false;
            if (wasmRb) {
              var onRbRef = function(v) { groupIndex = v; };
              var nextRbH;
              if (slotWasmCache._wasmHandle && slotWasmCache._wasmHandle.alive) {
                nextRbH = wasmRb.reallocU32(slotWasmCache._wasmHandle, nextCap, start, onRbRef);
              } else {
                if (slotWasmCache._wasmMirror) {
                  wasmRb.freeHandle(slotWasmCache._wasmMirror);
                  slotWasmCache._wasmMirror = null;
                }
                nextRbH = wasmRb.allocU32(nextCap, onRbRef);
                if (nextRbH && groupIndex && start > 0) {
                  nextRbH.view.set(groupIndex.subarray(0, start));
                }
              }
              if (nextRbH) {
                slotWasmCache._wasmHandle = nextRbH;
                groupIndex = nextRbH.view;
                rbDone = true;
              }
            }
            if (!rbDone) {
              if (groupIndex && groupIndex.length > 0 && start > 0) {
                var grown = new Uint32Array(nextCap);
                grown.set(groupIndex.subarray(0, start));
                groupIndex = grown;
              } else {
                groupIndex = new Uint32Array(nextCap);
              }
            }
          }

          var vals = getRawNumericValues(),
              lastBk = NaN,
              lastId = -1;

          if (step > 0) {
            if (timeOff === 0) {
              for (i = start; i < n; ++i) {
                bk = Math.floor(vals[i] / step) * step;
                if (bk === lastBk) {
                  groupIndex[i] = lastId;
                  continue;
                }
                rawId = bMap.get(bk);
                if (rawId === undefined) {
                  rawId = keysArr.length;
                  keysArr.push(bk);
                  bMap.set(bk, rawId);
                  orderDirty = true;
                }
                lastBk = bk;
                lastId = rawId;
                groupIndex[i] = rawId;
              }
            } else {
              for (i = start; i < n; ++i) {
                bk = Math.floor((vals[i] + timeOff) / step) * step - timeOff;
                if (bk === lastBk) {
                  groupIndex[i] = lastId;
                  continue;
                }
                rawId = bMap.get(bk);
                if (rawId === undefined) {
                  rawId = keysArr.length;
                  keysArr.push(bk);
                  bMap.set(bk, rawId);
                  orderDirty = true;
                }
                lastBk = bk;
                lastId = rawId;
                groupIndex[i] = rawId;
              }
            }
          } else {
            for (i = start; i < n; ++i) {
              bk = key(vals[i]);
              if (!isNaturallyOrderable(bk)) {
                upgradeRawNumericToLazy(n);
                ensureLazyBucketLayout();
                return;
              }
              if (bk === lastBk) {
                groupIndex[i] = lastId;
                continue;
              }
              rawId = bMap.get(bk);
              if (rawId === undefined) {
                rawId = keysArr.length;
                keysArr.push(bk);
                bMap.set(bk, rawId);
                orderDirty = true;
              }
              lastBk = bk;
              lastId = rawId;
              groupIndex[i] = rawId;
            }
          }

          if (orderDirty) {
            var len = keysArr.length;
            var sorted = new Array(len);
            for (i = 0; i < len; ++i) sorted[i] = i;
            sorted.sort(function(a, b) {
              var order = compareNaturalOrder(keysArr[a], keysArr[b]);
              return order || a - b;
            });
            rawBucketSortedOrder = sorted;
            var slotToGroup = new Uint32Array(len);
            for (i = 0; i < len; ++i) slotToGroup[sorted[i]] = i;
            rawBucketSlotToGroup = slotToGroup;
            k = len;
            groups = null;
          }

          rawBucketIndexedLength = n;
          rawBucketVersion = rawNumericState.version;
          valuesSynced = false;
        }

        function onRawNumericPromote() {
          if (groupAll) {
            return;
          }
          lazyBucketMode = false;
          bucketKeys = null;
          bucketKeyToSlot = null;
          bucketCodeToSlot = null;
          bucketOrderVersion = -1;
          bucketCodeCount = 0;
          bucketIndexedLength = 0;
          hasInvalidBucket = false;
          rawBucketMode = true;
          rawBucketKeys = null;
          rawBucketMap = null;
          rawBucketSortedOrder = null;
          rawBucketSlotToGroup = null;
          rawBucketIndexedLength = 0;
          rawBucketVersion = -1;
          groupIndex = null;
          groups = null;
          sparseLayoutVersionReset();
          resetNeeded = true;
          valuesSynced = false;
        }

        function onRawNumericRemove() {
          if (!rawBucketMode) {
            return;
          }
          freeGroupSlotWasm();
          rawBucketKeys = null;
          rawBucketMap = null;
          rawBucketSortedOrder = null;
          rawBucketSlotToGroup = null;
          rawBucketIndexedLength = 0;
          rawBucketVersion = -1;
          groupIndex = null;
          groups = null;
          sparseLayoutVersionReset();
          resetNeeded = true;
          valuesSynced = false;
        }

        function onRawNumericUpgrade() {
          if (!rawBucketMode) {
            return;
          }
          freeGroupSlotWasm();
          rawBucketMode = false;
          rawBucketKeys = null;
          rawBucketMap = null;
          rawBucketSortedOrder = null;
          rawBucketSlotToGroup = null;
          rawBucketIndexedLength = 0;
          rawBucketVersion = -1;
          groupIndex = null;
          groups = null;
          lazyBucketMode = !!(lazyEncodedState && !lazyEncodedState.hasUnorderable);
          bucketOrderVersion = -1;
          bucketIndexedLength = 0;
          sparseLayoutVersionReset();
          resetNeeded = true;
          valuesSynced = false;
        }

        function getPrimarySlotArray() {
          if (lazyIdentityMode) {
            return lazyEncodedState.codes;
          }
          return groupIndex;
        }

        function getPrimarySlotCount() {
          if (lazyIdentityMode) {
            return lazyEncodedState ? lazyEncodedState.codeToValue.length : 0;
          }
          if (rawBucketMode) {
            return rawBucketKeys ? rawBucketKeys.length : 0;
          }
          if (lazyBucketMode) {
            return k + (hasInvalidBucket ? 1 : 0);
          }
          return k;
        }

        function ensureSparseSplitLayout(slotArr, primarySlots, splitCol) {
          var stride = splitCol.codeToKey.length;
          var dimVer = rawNumericState
            ? rawNumericState.version
            : (lazyEncodedState ? lazyEncodedState.version : materializedVersion);
          if (
            sparsePairGroupIds
            && sparseN === n
            && sparseSplitStride === stride
            && sparseDimVersion === dimVer
          ) {
            return;
          }

          var splitCodes = splitCol.codes,
              canExtend = (lazyIdentityMode || rawBucketMode)
                && sparsePairGroupIds
                && sparsePairMap
                && sparseN > 0
                && sparseN < n
                && sparseSplitStride === stride,
              startRow = canExtend ? sparseN : 0,
              pairIds = sparsePairGroupIds,
              head,
              cap,
              nextPair,
              pairSplit,
              pairMap,
              pairCount,
              i,
              s,
              sc,
              pairKey,
              pid;

          if (!pairIds || pairIds.length < n) {
            var nextPairCap = (pairIds && pairIds.length) ? pairIds.length : 64;
            while (nextPairCap < n) nextPairCap <<= 1;
            var grownPairIds = new Uint32Array(nextPairCap);
            if (canExtend && pairIds) {
              grownPairIds.set(pairIds.subarray(0, sparseN));
            }
            pairIds = grownPairIds;
          }

          if (canExtend) {
            head = sparseHeadBySlot;
            if (!head || head.length < primarySlots) {
              var nextHeadCap = (head && head.length) ? head.length : 64;
              while (nextHeadCap < primarySlots) nextHeadCap <<= 1;
              var grownHead = new Int32Array(nextHeadCap);
              grownHead.fill(-1);
              if (head) grownHead.set(head);
              head = grownHead;
            }
            nextPair = sparseNextPair;
            pairSplit = sparsePairSplitCode;
            cap = nextPair.length;
            pairMap = sparsePairMap;
            pairCount = sparsePairCount;
          } else {
            head = new Int32Array(primarySlots);
            head.fill(-1);
            cap = primarySlots < 256 ? 256 : primarySlots;
            nextPair = new Int32Array(cap);
            pairSplit = new Uint32Array(cap);
            pairMap = new Map();
            pairCount = 0;
          }

          for (i = startRow; i < n; ++i) {
            s = slotArr[i];
            sc = splitCodes[i];
            pairKey = s * stride + sc;
            pid = pairMap.get(pairKey);
            if (pid === undefined) {
              pid = pairCount++;
              pairMap.set(pairKey, pid);
              if (pid >= cap) {
                cap <<= 1;
                var grownNext = new Int32Array(cap);
                grownNext.set(nextPair);
                nextPair = grownNext;
                var grownSplit = new Uint32Array(cap);
                grownSplit.set(pairSplit);
                pairSplit = grownSplit;
              }
              pairSplit[pid] = sc;
              nextPair[pid] = head[s];
              head[s] = pid;
            }
            pairIds[i] = pid;
          }

          sparsePairGroupIds = pairIds;
          sparseHeadBySlot = head;
          sparseNextPair = nextPair;
          sparsePairSplitCode = pairSplit;
          sparsePairMap = pairMap;
          sparsePairCount = pairCount;
          sparseN = n;
          sparseSplitStride = stride;
          sparseDimVersion = dimVer;
        }

        function syncGroupsFromBuffers() {
          if (valuesSynced) {
            return;
          }
          if (reduceMode === null) {
            valuesSynced = true;
            return;
          }

          var i, slot, state, splitCol, splitKeys, sc, cell, bucket, pid;

          if (groupAll) {
            if (!groups || !groups.length) {
              groups = [{ key: null, value: undefined }];
            }
            if (reduceMode === 'count') {
              groups[0].value = countBuf ? countBuf[0] : 0;
            } else if (reduceMode === 'metricSpec') {
              if (!groups[0].value) groups[0].value = reduceInitial();
              writeMetricSlotToState(groups[0].value, metricPlan, metricBuffers, 0);
            } else if (reduceMode === 'splitMetricSpec') {
              splitCol = getSplitColumn(reduceSplitField);
              splitKeys = splitCol.codeToKey;
              state = reduceInitial();
              for (sc = 0; sc < splitActiveStride; ++sc) {
                if (slotHasAnyActivity(metricPlan, metricBuffers, sc)) {
                  bucket = {};
                  writeMetricSlotToState(bucket, metricPlan, metricBuffers, sc);
                  state[splitKeys[sc]] = bucket;
                }
              }
              state.__version += 1;
              groups[0].value = state;
            }
            valuesSynced = true;
            return;
          }

          if (lazyIdentityMode) {
            ensureLazyIdentityGroups();
          } else if (rawBucketMode) {
            if (!groups || groups.length !== k) {
              groups = new Array(k);
              for (i = 0; i < k; ++i) {
                groups[i] = { key: rawBucketKeys[rawBucketSortedOrder[i]], value: undefined };
              }
            }
          } else if (lazyBucketMode) {
            if (!groups || groups.length !== k) {
              groups = new Array(k);
              for (i = 0; i < k; ++i) {
                groups[i] = { key: bucketKeys[i], value: undefined };
              }
            }
          }

          if (k === 0) {
            groups = [];
            valuesSynced = true;
            return;
          }

          var slotList = lazyIdentityMode ? lazySortedCodes : (rawBucketMode ? rawBucketSortedOrder : null);

          if (reduceMode === 'count') {
            for (i = 0; i < k; ++i) {
              slot = slotList ? slotList[i] : i;
              groups[i].value = countBuf[slot];
            }
          } else if (reduceMode === 'metricSpec') {
            for (i = 0; i < k; ++i) {
              slot = slotList ? slotList[i] : i;
              state = groups[i].value;
              if (!state) {
                state = groups[i].value = reduceInitial();
              }
              writeMetricSlotToState(state, metricPlan, metricBuffers, slot);
            }
          } else if (reduceMode === 'splitMetricSpec') {
            splitCol = getSplitColumn(reduceSplitField);
            splitKeys = splitCol.codeToKey;
            if (splitMode === 'dense') {
              for (i = 0; i < k; ++i) {
                slot = slotList ? slotList[i] : i;
                state = reduceInitial();
                var base = slot * splitActiveStride;
                for (sc = 0; sc < splitActiveStride; ++sc) {
                  cell = base + sc;
                  if (slotHasAnyActivity(metricPlan, metricBuffers, cell)) {
                    bucket = {};
                    writeMetricSlotToState(bucket, metricPlan, metricBuffers, cell);
                    state[splitKeys[sc]] = bucket;
                  }
                }
                state.__version += 1;
                groups[i].value = state;
              }
            } else {
              for (i = 0; i < k; ++i) {
                slot = slotList ? slotList[i] : i;
                state = reduceInitial();
                for (pid = sparseHeadBySlot[slot]; pid !== -1; pid = sparseNextPair[pid]) {
                  if (slotHasAnyActivity(metricPlan, metricBuffers, pid)) {
                    bucket = {};
                    writeMetricSlotToState(bucket, metricPlan, metricBuffers, pid);
                    state[splitKeys[sparsePairSplitCode[pid]]] = bucket;
                  }
                }
                state.__version += 1;
                groups[i].value = state;
              }
            }
          }

          valuesSynced = true;
        }

        function onDimensionMaterialize(lazyCodes) {
          if (groupAll) {
            return;
          }
          if (!lazyIdentityMode && !lazyBucketMode) {
            return;
          }
          freeGroupSlotWasm();

          var wasIdentity = lazyIdentityMode;
          lazyIdentityMode = false;
          lazyBucketMode = false;
          lazyOrderVersion = -1;
          bucketOrderVersion = -1;
          bucketKeys = null;
          bucketKeyToSlot = null;
          bucketCodeToSlot = null;
          bucketCodeCount = 0;
          bucketIndexedLength = 0;
          hasInvalidBucket = false;
          sparseLayoutVersionReset();
          resetNeeded = true;
          valuesSynced = false;

          if (wasIdentity && lazyEncodedState && !lazyEncodedState.hasUnorderable) {
            var codeToValue = lazyEncodedState.codeToValue,
                codeCounts = lazyEncodedState.codeCounts,
                sorted = [],
                c,
                i;
            for (c = 1; c < codeToValue.length; ++c) {
              if (codeCounts[c] > 0 && isNaturallyOrderable(codeToValue[c])) {
                sorted.push(c);
              }
            }
            sorted.sort(function(a, b) {
              var order = compareNaturalOrder(codeToValue[a], codeToValue[b]);
              return order || a - b;
            });
            k = sorted.length;
            if (!k) {
              groups = [];
              groupIndex = null;
              setFilterListener(cr_null, cr_null);
              return;
            }
            while (k > groupCapacity) {
              groupWidth <<= 1;
              groupCapacity = capacity(groupWidth);
            }
            groups = new Array(k);
            var codeToGroup = new Uint32Array(codeToValue.length);
            for (i = 0; i < k; ++i) {
              groups[i] = { key: codeToValue[sorted[i]], value: undefined };
              codeToGroup[sorted[i]] = i;
            }
            if (k > 1) {
              groupIndex = cr_index(n, groupCapacity);
              for (i = 0; i < lazyCodes.length; ++i) {
                groupIndex[i] = codeToGroup[lazyCodes[i]];
              }
              setFilterListener(updateMany, resetMany);
            } else {
              groupIndex = null;
              setFilterListener(updateOne, resetOne);
            }
            lazySortedCodes = null;
            lazyCodeToGroup = null;
            materializedVersion += 1;
            return;
          }

          lazySortedCodes = null;
          lazyCodeToGroup = null;
          k = 0;
          groups = [];
          groupIndex = null;
          add(values, index, 0, lazyCodes.length);
          materializedVersion += 1;
        }

        function sparseLayoutVersionReset() {
          sparsePairMap = null;
          sparseDimVersion = -1;
          sparseN = -1;
          sparseSplitStride = -1;
          unfilteredValid = false;
          buffersHoldUnfiltered = false;
          unfilteredRowLength = 0;
        }

        function markBuffersHoldUnfiltered(totalSlots) {
          if (!metricPlan || !metricBuffers || totalSlots <= 0 || totalSlots * metricPlan.stride > 131072) {
            buffersHoldUnfiltered = false;
            unfilteredValid = false;
            unfilteredRowLength = 0;
            return;
          }
          unfilteredSlotCount = totalSlots;
          unfilteredRowLength = n;
          unfilteredSplitMode = splitMode;
          unfilteredSplitStride = splitActiveStride;
          unfilteredRowCounts = null;
          unfilteredValid = false;
          buffersHoldUnfiltered = true;
        }

        function materializeUnfilteredCacheIfNeeded() {
          if (!buffersHoldUnfiltered) return;
          buffersHoldUnfiltered = false;
          if (unfilteredValid) return;
          if (!metricPlan || !metricBuffers || unfilteredSlotCount <= 0) return;
          var totalDoubles = unfilteredSlotCount * metricPlan.stride;
          if (totalDoubles > 131072) return;
          if (!unfilteredData || unfilteredData.length < totalDoubles) {
            var nextLen = unfilteredData && unfilteredData.length ? unfilteredData.length : totalDoubles;
            while (nextLen < totalDoubles) nextLen <<= 1;
            if (nextLen > 131072) nextLen = totalDoubles;
            unfilteredData = new Float64Array(nextLen);
          }
          unfilteredData.set(metricBuffers.data.subarray(0, totalDoubles));
          unfilteredValid = true;
        }

        function ensureUnfilteredRowCounts(totalSlots, slotArr, splitCodes, splitStride) {
          if (unfilteredRowCounts && unfilteredRowCounts.length >= totalSlots) {
            return unfilteredRowCounts;
          }
          unfilteredRowCounts = new Uint32Array(totalSlots);
          var ci;
          if (splitCodes) {
            for (ci = 0; ci < n; ++ci) {
              unfilteredRowCounts[slotArr[ci] * splitStride + splitCodes[ci]] += 1;
            }
          } else if (slotArr) {
            for (ci = 0; ci < n; ++ci) {
              unfilteredRowCounts[slotArr[ci]] += 1;
            }
          } else {
            unfilteredRowCounts[0] = n;
          }
          return unfilteredRowCounts;
        }

        function hasValidUnfilteredCache(totalSlots) {
          return (unfilteredValid || buffersHoldUnfiltered)
            && unfilteredRowLength === n
            && unfilteredSlotCount === totalSlots
            && unfilteredSplitMode === splitMode
            && unfilteredSplitStride === splitActiveStride;
        }

        function canIncrementallyExtendUnfiltered(totalSlots) {
          return (lazyIdentityMode || rawBucketMode || lazyBucketMode)
            && !values
            && (unfilteredValid || buffersHoldUnfiltered)
            && unfilteredRowLength > 0
            && unfilteredRowLength < n
            && unfilteredSlotCount > 0
            && totalSlots >= unfilteredSlotCount
            && unfilteredSplitMode === splitMode
            && unfilteredSplitStride === splitActiveStride
            && (reduceMode === 'metricSpec' || (reduceMode === 'splitMetricSpec' && splitMode === 'dense'));
        }

        function prepareIncrementalUnfiltered(totalSlots) {
          var stride = metricPlan.stride;
          var prevSlots = unfilteredSlotCount;
          var startRow = unfilteredRowLength;
          if (buffersHoldUnfiltered) {
            unfilteredValid = false;
            ensureGroupMetricBuffers(totalSlots, true);
          } else {
            ensureGroupMetricBuffers(totalSlots, false);
            metricBuffers.data.set(unfilteredData.subarray(0, prevSlots * stride));
            unfilteredValid = false;
          }
          if (totalSlots > prevSlots) {
            zeroMetricBuffersRange(metricBuffers, prevSlots, totalSlots);
          }
          buffersHoldUnfiltered = false;
          return startRow;
        }

        function restoreUnfilteredIntoBuffers(totalSlots, forMutation) {
          if (!hasValidUnfilteredCache(totalSlots)) {
            return false;
          }
          if (buffersHoldUnfiltered) {
            if (forMutation) {
              materializeUnfilteredCacheIfNeeded();
            }
            // Ensure buffers live in WASM arena if WASM was toggled on after unfiltered build
            if (getActiveWasmEngine()) {
              ensureGroupMetricBuffers(totalSlots, true);
            }
            return true;
          }
          if (!unfilteredData) return false;
          ensureGroupMetricBuffers(totalSlots, false);
          metricBuffers.data.set(unfilteredData.subarray(0, totalSlots * metricPlan.stride));
          buffersHoldUnfiltered = !forMutation;
          return true;
        }

        function ensureUnfilteredTmpCounts(totalSlots) {
          if (!unfilteredTmpCounts || unfilteredTmpCounts.length < totalSlots) {
            unfilteredTmpCounts = new Uint32Array(totalSlots);
          }
          return unfilteredTmpCounts;
        }

        function coScanInfo() {
          if (!resetNeeded || iterable || groupAll || !metricPlan) {
            return null;
          }
          var isSplit = reduceMode === 'splitMetricSpec';
          if (!isSplit && (reduceMode !== 'metricSpec' || !metricPlan.canCoScan)) {
            return null;
          }
          if (lazyIdentityMode) {
            ensureLazyOrder();
          } else if (rawBucketMode) {
            ensureRawBucketLayout();
          } else if (lazyBucketMode) {
            ensureLazyBucketLayout();
          }
          if (k <= 1) {
            return null;
          }
          var slotArr = getPrimarySlotArray();
          var slotCount = getPrimarySlotCount();
          if (!slotArr || slotCount <= 0) {
            return null;
          }
          var applyFilteredRemovals = hasOtherActiveDimensionFilters();
          if (isSplit) {
            var sCol = getSplitColumn(reduceSplitField);
            var sStride = sCol.codeToKey.length;
            if (!sStride || slotCount * sStride > 262144) {
              return null;
            }
            var sTotalSlots = slotCount * sStride;
            var splitInfo = {
              buffers: metricBuffers,
              commit: function() {
                splitMode = 'dense';
                splitActiveStride = sStride;
                resetNeeded = false;
                valuesSynced = false;
              },
              ensureBuffers: function() {
                materializeUnfilteredCacheIfNeeded();
                ensureGroupMetricBuffers(sTotalSlots, false);
                splitInfo.buffers = metricBuffers;
              },
              getSlotArr: getPrimarySlotArray,
              getSplitCodes: function() { return sCol.codes; },
              groupRef: group,
              isSplitDense: true,
              plan: metricPlan,
              slotArr: slotArr,
              slotCache: getSlotCache(),
              slotCount: sTotalSlots,
              slotLen: n,
              splitCache: sCol,
              splitCodes: sCol.codes,
              splitStride: sStride,
              unfiltered: !applyFilteredRemovals,
              usesGlobalActive: applyFilteredRemovals && !dimSlot.active
            };
            return splitInfo;
          }
          var incStart = (!applyFilteredRemovals && canIncrementallyExtendUnfiltered(slotCount))
            ? unfilteredRowLength
            : 0;
          var info = {
            buffers: metricBuffers,
            canComplement: function() {
              return hasValidUnfilteredCache(slotCount);
            },
            cleanupComplement: function(exclIndices, exclLen) {
              var liveSlots = getPrimarySlotArray();
              var exCntOff = getExactCountOffset(metricPlan, getNumericColumn);
              var trk = exCntOff < 0 ? ensureUnfilteredRowCounts(slotCount, liveSlots, null, 0) : null;
              var tmpC = exCntOff < 0 ? ensureUnfilteredTmpCounts(slotCount) : null;
              cleanupComplementEmptySlots(metricBuffers, metricPlan, exCntOff, liveSlots, null, 0, trk, tmpC, exclIndices, exclLen, slotCount);
            },
            coScanKey: metricPlan.coScanKey,
            commit: function(saveCache) {
              if (saveCache) {
                markBuffersHoldUnfiltered(slotCount);
              }
              resetNeeded = false;
              valuesSynced = false;
            },
            ensureBuffers: function() {
              materializeUnfilteredCacheIfNeeded();
              ensureGroupMetricBuffers(slotCount, false);
              info.buffers = metricBuffers;
            },
            getSlotArr: getPrimarySlotArray,
            groupRef: group,
            incrementalStart: incStart,
            plan: metricPlan,
            prepareIncremental: function() {
              var sRow = prepareIncrementalUnfiltered(slotCount);
              info.buffers = metricBuffers;
              return sRow;
            },
            prepareZero: function() {
              materializeUnfilteredCacheIfNeeded();
              ensureGroupMetricBuffers(slotCount, false);
              zeroMetricBuffers(metricBuffers, slotCount);
              info.buffers = metricBuffers;
            },
            slotArr: slotArr,
            slotCache: getSlotCache(),
            slotCount: slotCount,
            slotLen: n,
            tryRestoreUnfiltered: function(forMutation) {
              if (restoreUnfilteredIntoBuffers(slotCount, !!forMutation)) {
                info.buffers = metricBuffers;
                return true;
              }
              return false;
            },
            unfiltered: !applyFilteredRemovals,
            usesGlobalActive: applyFilteredRemovals && !dimSlot.active
          };
          return info;
        }

        // Incorporate any existing data into the grouping.
        add(values, index, 0, n);

        // Incorporates the specified new values into this group.
        // This function is responsible for updating groups and groupIndex.
        function add(newValues, newIndex, n0, n1) {
          if (groupAll && (rawNumericState || lazyEncodedState) && !values) {
            unfilteredValid = false;
            buffersHoldUnfiltered = false;
            unfilteredRowLength = 0;
            k = 1;
            if (!groups || !groups.length) {
              groups = [{ key: null, value: resetNeeded ? undefined : reduceInitial() }];
            }
            groupIndex = null;
            resetNeeded = true;
            valuesSynced = false;
            setFilterListener(updateOne, resetOne);
            return;
          }

          if (rawBucketMode && rawNumericState && !values) {
            resetNeeded = true;
            valuesSynced = false;
            setFilterListener(updateMany, resetMany);
            return;
          }

          if (lazyIdentityMode && lazyEncodedState && !values) {
            if (lazyEncodedState.hasUnorderable) {
              materializeLazyEncodedState();
              return;
            }
            resetNeeded = true;
            valuesSynced = false;
            setFilterListener(updateMany, resetMany);
            return;
          }

          if (lazyBucketMode && lazyEncodedState && !values) {
            if (lazyEncodedState.hasUnorderable) {
              materializeLazyEncodedState();
              return;
            }
            resetNeeded = true;
            valuesSynced = false;
            setFilterListener(updateMany, resetMany);
            return;
          }

          unfilteredValid = false;
          buffersHoldUnfiltered = false;
          unfilteredRowLength = 0;

          if (iterable) {
            n0old = n0;
            n0 = values.length - newValues.length;
            n1 = newValues.length;
          }

          if (reduceMode !== null && !iterable) {
            resetNeeded = true;
            valuesSynced = false;
          }

          var oldGroups = groups,
              reIndex = iterable ? [] : cr_index(k, groupCapacity),
              addFn = reduceAdd,
              removeFn = reduceRemove,
              initial = reduceInitial,
              k0 = k, // old cardinality
              i0 = 0, // index of old group
              i1 = 0, // index of new record
              j, // object id
              g0, // old group
              x0, // old key
              x1, // new key
              g, // group to add
              x; // key of group to add

          // If a reset is needed, we don't need to update the reduce values.
          if (resetNeeded) addFn = initial = cr_null;
          if (resetNeeded) removeFn = initial = cr_null;

          // Reset the new groups (k is a lower bound).
          // Also, make sure that groupIndex exists and is long enough.
          groups = new Array(k), k = 0;
          if (iterable) {
            groupIndex = k0 ? groupIndex : [];
          } else {
            groupIndex = k0 > 1 ? xfilterArray.arrayLengthen(groupIndex, n) : cr_index(n, groupCapacity);
          }

          // Get the first old key (x0 of g0), if it exists.
          if (k0) x0 = (g0 = oldGroups[0]).key;

          // Find the first new key (x1), skipping NaN keys.
          while (i1 < n1 && !isNaturallyOrderable(x1 = key(newValues[i1]))) ++i1;

          // While new keys remain…
          while (i1 < n1) {

            // Determine the lesser of the two current keys; new and old.
            // If there are no old keys remaining, then always add the new key.
            if (g0 && compareNaturalOrder(x0, x1) <= 0) {
              g = g0, x = x0;

              // Record the new index of the old group.
              reIndex[i0] = k;

              // Retrieve the next old key.
              g0 = oldGroups[++i0];
              if (g0) x0 = g0.key;
            } else {
              g = { key: x1, value: initial() }, x = x1;
            }

            // Add the lesser group.
            groups[k] = g;

            // Add any selected records belonging to the added group, while
            // advancing the new key and populating the associated group index.
            while (compareNaturalOrder(x1, x) <= 0) {
              j = newIndex[i1] + (iterable ? n0old : n0);

              if (iterable) {
                if (groupIndex[j]) {
                  groupIndex[j].push(k);
                } else {
                  groupIndex[j] = [k];
                }
              } else {
                groupIndex[j] = k;
              }

              if (!resetNeeded) {
                if (reduceMode === 'count') {
                  g.value += 1;
                  if (hasOtherActiveDimensionFilters() && !filterStore.isActiveExcept(j, dimSlot)) {
                    g.value -= 1;
                  }
                } else {
                  var rowRecord = getRecord(j);
                  g.value = addFn(g.value, rowRecord, true);
                  if (hasOtherActiveDimensionFilters() && !filterStore.isActiveExcept(j, dimSlot)) g.value = removeFn(g.value, rowRecord, false);
                }
              }
              if (++i1 >= n1) break;
              x1 = key(newValues[i1]);
            }

            groupIncrement();
          }

          // Add any remaining old groups that were greater than all new keys.
          while (i0 < k0) {
            groups[reIndex[i0] = k] = oldGroups[i0++];
            groupIncrement();
          }

          // Fill in gaps with empty arrays where there may have been rows with empty iterables
          if (iterable) {
            for (var index1 = 0; index1 < n; index1++) {
              if (!groupIndex[index1]) {
                groupIndex[index1] = [];
              }
            }
          }

          // If we added any new groups before any old groups,
          // update the group index of all the old records.
          if (k > i0) {
            if (iterable) {
              for (i0 = 0; i0 < n0old; ++i0) {
                for (index1 = 0; index1 < groupIndex[i0].length; index1++) {
                  groupIndex[i0][index1] = reIndex[groupIndex[i0][index1]];
                }
              }
            } else {
              for (i0 = 0; i0 < n0; ++i0) {
                groupIndex[i0] = reIndex[groupIndex[i0]];
              }
            }
          }

          materializedVersion += 1;

          if (k > 1 || iterable) {
            setFilterListener(updateMany, resetMany);
          } else {
            if (!k && groupAll) {
              k = 1;
              groups = [{ key: null, value: initial() }];
            }
            if (k === 1) {
              setFilterListener(updateOne, resetOne);
            } else {
              setFilterListener(cr_null, cr_null);
            }
            groupIndex = null;
          }

          function groupIncrement() {
            if (iterable) {
              k++;
              return;
            }
            if (++k === groupCapacity) {
              reIndex = xfilterArray.arrayWiden(reIndex, groupWidth <<= 1);
              groupIndex = xfilterArray.arrayWiden(groupIndex, groupWidth);
              groupCapacity = capacity(groupWidth);
            }
          }
        }

        function removeData(reIndex) {
          unfilteredValid = false;
          buffersHoldUnfiltered = false;
          unfilteredRowLength = 0;
          sparseLayoutVersionReset();

          if (rawBucketMode && rawNumericState && !values) {
            onRawNumericRemove();
            return;
          }

          if (lazyIdentityMode && lazyEncodedState && !values) {
            lazyOrderVersion = -1;
            lazySortedCodes = null;
            lazyCodeToGroup = null;
            groups = null;
            valuesSynced = false;
            resetNeeded = true;
            if (lazyEncodedState.hasUnorderable) {
              materializeLazyEncodedState();
            }
            return;
          }

          if (lazyBucketMode && lazyEncodedState && !values) {
            bucketOrderVersion = -1;
            bucketKeys = null;
            bucketKeyToSlot = null;
            bucketCodeToSlot = null;
            bucketCodeCount = 0;
            bucketIndexedLength = 0;
            hasInvalidBucket = false;
            groups = null;
            groupIndex = null;
            valuesSynced = false;
            resetNeeded = true;
            if (lazyEncodedState.hasUnorderable) {
              materializeLazyEncodedState();
            }
            return;
          }

          if (reduceMode !== null && !iterable) {
            resetNeeded = true;
            valuesSynced = false;
          }
          materializedVersion += 1;

          if (k > 1 || iterable) {
            var oldK = k,
                oldGroups = groups,
                seenGroups = cr_index(oldK, oldK),
                i,
                i0,
                j;

            if (!iterable) {
              for (i = 0, j = 0; i < n; ++i) {
                if (reIndex[i] !== REMOVED_INDEX) {
                  seenGroups[groupIndex[j] = groupIndex[i]] = 1;
                  ++j;
                }
              }
            } else {
              for (i = 0, j = 0; i < n; ++i) {
                if (reIndex[i] !== REMOVED_INDEX) {
                  groupIndex[j] = groupIndex[i];
                  for (i0 = 0; i0 < groupIndex[j].length; i0++) {
                    seenGroups[groupIndex[j][i0]] = 1;
                  }
                  ++j;
                }
              }
              groupIndex = groupIndex.slice(0, j);
            }

            groups = [], k = 0;
            for (i = 0; i < oldK; ++i) {
              if (seenGroups[i]) {
                seenGroups[i] = k++;
                groups.push(oldGroups[i]);
              }
            }

            if (k > 1 || iterable) {
              if (!iterable) {
                for (i = 0; i < j; ++i) groupIndex[i] = seenGroups[groupIndex[i]];
              } else {
                for (i = 0; i < j; ++i) {
                  for (i0 = 0; i0 < groupIndex[i].length; ++i0) {
                    groupIndex[i][i0] = seenGroups[groupIndex[i][i0]];
                  }
                }
              }
            } else {
              groupIndex = null;
            }
            if (k > 1 || iterable) {
              setFilterListener(updateMany, resetMany);
            } else if (k === 1) {
              setFilterListener(updateOne, resetOne);
            } else {
              setFilterListener(cr_null, cr_null);
            }
          } else if (k === 1) {
            if (groupAll) return;
            for (var index3 = 0; index3 < n; ++index3) if (reIndex[index3] !== REMOVED_INDEX) return;
            groups = [], k = 0;
            setFilterListener(cr_null, cr_null);
          }
        }

        // Reduces the specified selected or deselected records.
        function updateMany(filterSlot, added, removed, notFilter, forceReset) {
          if (notFilter) { unfilteredValid = false; buffersHoldUnfiltered = false; unfilteredRowLength = 0; }
          if (filterSlot === dimSlot || resetNeeded) return;

          var i,
              j,
              rowIdx,
              len,
              g;

          if (iterable) {
            for (i = 0, len = added.length; i < len; ++i) {
              if (filterStore.isActiveExcept(rowIdx = added[i], dimSlot)) {
                for (j = 0; j < groupIndex[rowIdx].length; j++) {
                  g = groups[groupIndex[rowIdx][j]];
                  if (reduceMode === 'count') {
                    g.value += 1;
                  } else {
                    g.value = reduceAdd(g.value, getRecord(rowIdx), false, j);
                  }
                }
              }
            }

            for (i = 0, len = removed.length; i < len; ++i) {
              if (filterStore.isOnlyExcludedByExcept(rowIdx = removed[i], dimSlot, filterSlot)) {
                for (j = 0; j < groupIndex[rowIdx].length; j++) {
                  g = groups[groupIndex[rowIdx][j]];
                  if (reduceMode === 'count') {
                    g.value -= 1;
                  } else {
                    g.value = reduceRemove(g.value, getRecord(rowIdx), notFilter, j);
                  }
                }
              }
            }
            return;
          }

          if (reduceMode !== null) {
            if (notFilter || forceReset || added.length + removed.length > (n >>> 2)
              || (reduceMode !== 'count' && removed.length > 0 && metricPlan && !canPlanUseComplement(metricPlan, getNumericColumn))) {
              resetNeeded = true;
              valuesSynced = false;
              return;
            }

            var slotArr = getPrimarySlotArray();
            if (!slotArr || k === 0) {
              return;
            }
            materializeUnfilteredCacheIfNeeded();

            if (reduceMode === 'count') {
              for (i = 0, len = added.length; i < len; ++i) {
                rowIdx = added[i];
                if (filterStore.isActiveExcept(rowIdx, dimSlot)) {
                  countBuf[slotArr[rowIdx]] += 1;
                }
              }
              for (i = 0, len = removed.length; i < len; ++i) {
                rowIdx = removed[i];
                if (filterStore.isOnlyExcludedByExcept(rowIdx, dimSlot, filterSlot)) {
                  countBuf[slotArr[rowIdx]] -= 1;
                }
              }
              valuesSynced = false;
              return;
            }

            var addCount = 0,
                remCount = 0,
                maxWork = added.length > removed.length ? added.length : removed.length;

            if (reduceMode === 'splitMetricSpec') {
              var splitCol = getSplitColumn(reduceSplitField);
              if (splitCol.codeToKey.length !== splitActiveStride) {
                resetNeeded = true;
                valuesSynced = false;
                return;
              }
              if (maxWork > 0) {
                deltaWorkBuf = ensureUint32Capacity(deltaWorkBuf, maxWork);
              }
              for (i = 0, len = added.length; i < len; ++i) {
                rowIdx = added[i];
                if (filterStore.isActiveExcept(rowIdx, dimSlot)) {
                  deltaWorkBuf[addCount++] = rowIdx;
                }
              }
              if (addCount > 0) {
                if (splitMode === 'dense') {
                  reduceSplitDenseIndexed(metricBuffers, metricPlan, getNumericColumn, slotArr, splitCol.codes, splitActiveStride, deltaWorkBuf, addCount, 1, 0);
                } else {
                  reduceGroupedIndexed(metricBuffers, metricPlan, getNumericColumn, sparsePairGroupIds, deltaWorkBuf, addCount, 1, 0);
                }
              }
              for (i = 0, len = removed.length; i < len; ++i) {
                rowIdx = removed[i];
                if (filterStore.isOnlyExcludedByExcept(rowIdx, dimSlot, filterSlot)) {
                  deltaWorkBuf[remCount++] = rowIdx;
                }
              }
              if (remCount > 0) {
                if (splitMode === 'dense') {
                  reduceSplitDenseIndexed(metricBuffers, metricPlan, getNumericColumn, slotArr, splitCol.codes, splitActiveStride, deltaWorkBuf, remCount, -1, 0);
                } else {
                  reduceGroupedIndexed(metricBuffers, metricPlan, getNumericColumn, sparsePairGroupIds, deltaWorkBuf, remCount, -1, 0);
                }
              }
              valuesSynced = false;
              return;
            }

            // reduceMode === 'metricSpec'
            if (maxWork > 0) {
              deltaWorkBuf = ensureUint32Capacity(deltaWorkBuf, maxWork);
            }
            for (i = 0, len = added.length; i < len; ++i) {
              rowIdx = added[i];
              if (filterStore.isActiveExcept(rowIdx, dimSlot)) {
                deltaWorkBuf[addCount++] = rowIdx;
              }
            }
            if (addCount > 0) {
              reduceGroupedIndexed(metricBuffers, metricPlan, getNumericColumn, slotArr, deltaWorkBuf, addCount, 1, 0);
            }
            for (i = 0, len = removed.length; i < len; ++i) {
              rowIdx = removed[i];
              if (filterStore.isOnlyExcludedByExcept(rowIdx, dimSlot, filterSlot)) {
                deltaWorkBuf[remCount++] = rowIdx;
              }
            }
            if (remCount > 0) {
              reduceGroupedIndexed(metricBuffers, metricPlan, getNumericColumn, slotArr, deltaWorkBuf, remCount, -1, 0);
            }
            valuesSynced = false;
            return;
          }

          // Custom reducer path
          var customSlotArr = lazyIdentityMode ? lazyEncodedState.codes : groupIndex;
          for (i = 0, len = added.length; i < len; ++i) {
            if (filterStore.isActiveExcept(rowIdx = added[i], dimSlot)) {
              var ag = lazyIdentityMode
                ? lazyCodeToGroup[customSlotArr[rowIdx]]
                : (rawBucketMode ? rawBucketSlotToGroup[customSlotArr[rowIdx]] : customSlotArr[rowIdx]);
              if (ag >= 0 && ag < k) {
                g = groups[ag];
                g.value = reduceAdd(g.value, getRecord(rowIdx), false);
              }
            }
          }

          for (i = 0, len = removed.length; i < len; ++i) {
            if (filterStore.isOnlyExcludedByExcept(rowIdx = removed[i], dimSlot, filterSlot)) {
              var rg = lazyIdentityMode
                ? lazyCodeToGroup[customSlotArr[rowIdx]]
                : (rawBucketMode ? rawBucketSlotToGroup[customSlotArr[rowIdx]] : customSlotArr[rowIdx]);
              if (rg >= 0 && rg < k) {
                g = groups[rg];
                g.value = reduceRemove(g.value, getRecord(rowIdx), notFilter);
              }
            }
          }
        }

        // Reduces the specified selected or deselected records (cardinality 1).
        function updateOne(filterSlot, added, removed, notFilter, forceReset) {
          if (notFilter) { unfilteredValid = false; buffersHoldUnfiltered = false; unfilteredRowLength = 0; }
          if (filterSlot === dimSlot || resetNeeded) return;

          var i,
              rowIdx,
              len,
              g;

          if (reduceMode !== null) {
            if (notFilter || forceReset || added.length + removed.length > (n >>> 2)
              || (reduceMode !== 'count' && removed.length > 0 && metricPlan && !canPlanUseComplement(metricPlan, getNumericColumn))) {
              resetNeeded = true;
              valuesSynced = false;
              return;
            }

            if (reduceMode === 'count') {
              var delta = 0;
              for (i = 0, len = added.length; i < len; ++i) {
                if (filterStore.isActiveExcept(added[i], dimSlot)) ++delta;
              }
              for (i = 0, len = removed.length; i < len; ++i) {
                if (filterStore.isOnlyExcludedByExcept(removed[i], dimSlot, filterSlot)) --delta;
              }
              countBuf[0] += delta;
              valuesSynced = false;
              return;
            }

            var addCount = 0,
                remCount = 0,
                maxWork = added.length > removed.length ? added.length : removed.length;
            if (maxWork > 0) {
              deltaWorkBuf = ensureUint32Capacity(deltaWorkBuf, maxWork);
            }

            if (reduceMode === 'splitMetricSpec') {
              var splitCol = getSplitColumn(reduceSplitField);
              if (splitCol.codeToKey.length !== splitActiveStride) {
                resetNeeded = true;
                valuesSynced = false;
                return;
              }
              materializeUnfilteredCacheIfNeeded();
              for (i = 0, len = added.length; i < len; ++i) {
                rowIdx = added[i];
                if (filterStore.isActiveExcept(rowIdx, dimSlot)) deltaWorkBuf[addCount++] = rowIdx;
              }
              if (addCount > 0) {
                reduceGroupedIndexed(metricBuffers, metricPlan, getNumericColumn, splitCol.codes, deltaWorkBuf, addCount, 1, 0);
              }
              for (i = 0, len = removed.length; i < len; ++i) {
                rowIdx = removed[i];
                if (filterStore.isOnlyExcludedByExcept(rowIdx, dimSlot, filterSlot)) deltaWorkBuf[remCount++] = rowIdx;
              }
              if (remCount > 0) {
                reduceGroupedIndexed(metricBuffers, metricPlan, getNumericColumn, splitCol.codes, deltaWorkBuf, remCount, -1, 0);
              }
              valuesSynced = false;
              return;
            }

            // reduceMode === 'metricSpec'
            materializeUnfilteredCacheIfNeeded();
            for (i = 0, len = added.length; i < len; ++i) {
              rowIdx = added[i];
              if (filterStore.isActiveExcept(rowIdx, dimSlot)) deltaWorkBuf[addCount++] = rowIdx;
            }
            if (addCount > 0) {
              reduceScalarIndexed(metricBuffers, metricPlan, getNumericColumn, deltaWorkBuf, addCount, 1);
            }
            for (i = 0, len = removed.length; i < len; ++i) {
              rowIdx = removed[i];
              if (filterStore.isOnlyExcludedByExcept(rowIdx, dimSlot, filterSlot)) deltaWorkBuf[remCount++] = rowIdx;
            }
            if (remCount > 0) {
              reduceScalarIndexed(metricBuffers, metricPlan, getNumericColumn, deltaWorkBuf, remCount, -1);
            }
            valuesSynced = false;
            return;
          }

          g = groups[0];
          for (i = 0, len = added.length; i < len; ++i) {
            if (filterStore.isActiveExcept(rowIdx = added[i], dimSlot)) {
              g.value = reduceAdd(g.value, getRecord(rowIdx), false);
            }
          }
          for (i = 0, len = removed.length; i < len; ++i) {
            if (filterStore.isOnlyExcludedByExcept(rowIdx = removed[i], dimSlot, filterSlot)) {
              g.value = reduceRemove(g.value, getRecord(rowIdx), notFilter);
            }
          }
        }

        // Recomputes the group reduce values from scratch.
        function resetMany() {
          var i,
              j,
              g,
              applyFilteredRemovals = hasOtherActiveDimensionFilters();

          if (lazyIdentityMode) {
            ensureLazyOrder();
          } else if (rawBucketMode) {
            ensureRawBucketLayout();
          } else if (lazyBucketMode) {
            ensureLazyBucketLayout();
          }

          if (iterable) {
            for (i = 0; i < k; ++i) {
              groups[i].value = reduceInitial();
            }
            for (i = 0; i < n; ++i) {
              for (j = 0; j < groupIndex[i].length; j++) {
                g = groups[groupIndex[i][j]];
                if (reduceMode === 'count') {
                  g.value += 1;
                } else {
                  var iterableRecord = getRecord(i);
                  g.value = reduceAdd(g.value, iterableRecord, true, j);
                }
              }
            }
            if (!applyFilteredRemovals) {
              valuesSynced = true;
              return;
            }
            for (i = 0; i < n; ++i) {
              if (!filterStore.isActiveExcept(i, dimSlot)) {
                for (j = 0; j < groupIndex[i].length; j++) {
                  g = groups[groupIndex[i][j]];
                  if (reduceMode === 'count') {
                    g.value -= 1;
                  } else {
                    var filteredIterableRecord = getRecord(i);
                    g.value = reduceRemove(g.value, filteredIterableRecord, false, j);
                  }
                }
              }
            }
            valuesSynced = true;
            return;
          }

          if (k === 0) {
            groups = [];
            valuesSynced = true;
            return;
          }

          if (reduceMode !== null) {
            var slotArr = getPrimarySlotArray(),
                slotCount = getPrimarySlotCount(),
                rows;

            if (reduceMode === 'count') {
              ensureCountBuf(slotCount);
              countBuf.fill(0, 0, slotCount);
              if (!applyFilteredRemovals) {
                if (lazyIdentityMode) {
                  var cc = lazyEncodedState.codeCounts;
                  for (i = 1; i < slotCount; ++i) {
                    countBuf[i] = cc[i];
                  }
                } else {
                  for (i = 0; i < n; ++i) {
                    countBuf[slotArr[i]] += 1;
                  }
                }
              } else {
                rows = !dimSlot.active ? getActiveRows() : collectZeroExceptRows(dimSlot);
                if (!rows) {
                  if (lazyIdentityMode) {
                    var ccAll = lazyEncodedState.codeCounts;
                    for (i = 1; i < slotCount; ++i) {
                      countBuf[i] = ccAll[i];
                    }
                  } else {
                    for (i = 0; i < n; ++i) {
                      countBuf[slotArr[i]] += 1;
                    }
                  }
                } else {
                  var rIdx = rows.indices,
                      rLen = rows.length;
                  for (i = 0; i < rLen; ++i) {
                    countBuf[slotArr[rIdx[i]]] += 1;
                  }
                }
              }
              valuesSynced = false;
              return;
            }

            if (reduceMode === 'metricSpec') {
              var wasmReset = getActiveWasmEngine();
              var sCache = getSlotCache();
              if (!applyFilteredRemovals) {
                if (!restoreUnfilteredIntoBuffers(slotCount, false)) {
                  if (canIncrementallyExtendUnfiltered(slotCount)) {
                    var incStart = prepareIncrementalUnfiltered(slotCount);
                    reduceGroupedRange(metricBuffers, metricPlan, getNumericColumn, getPrimarySlotArray(), incStart, n, slotCount, wasmReset, sCache);
                    markBuffersHoldUnfiltered(slotCount);
                  } else {
                    buffersHoldUnfiltered = false;
                    unfilteredValid = false;
                    unfilteredRowLength = 0;
                    ensureGroupMetricBuffers(slotCount, false);
                    zeroMetricBuffers(metricBuffers, slotCount);
                    reduceGroupedAll(metricBuffers, metricPlan, getNumericColumn, getPrimarySlotArray(), n, slotCount, wasmReset, sCache);
                    markBuffersHoldUnfiltered(slotCount);
                  }
                }
              } else if (brushActive && brushFalcon && transientFilterDepth === 0 && !dimSlot.active && brushFalcon.hasGroup(group)) {
                var singleInfo = {
                  buffers: metricBuffers,
                  ensureBuffers: function() {
                    materializeUnfilteredCacheIfNeeded();
                    ensureGroupMetricBuffers(slotCount, false);
                    singleInfo.buffers = metricBuffers;
                  },
                  groupRef: group,
                  slotArr: slotArr,
                  slotCount: slotCount
                };
                brushFalcon.applyQuerySingle(brushDimSlot.brushKind, brushDimSlot.brushLo, brushDimSlot.brushHi, singleInfo);
              } else {
                var mActCnt = !dimSlot.active ? filteredCount() : filterStore.countActive(dimSlot);
                if (mActCnt === 0) {
                  materializeUnfilteredCacheIfNeeded();
                  ensureGroupMetricBuffers(slotCount, false);
                  zeroMetricBuffers(metricBuffers, slotCount);
                } else if (mActCnt === n && restoreUnfilteredIntoBuffers(slotCount, false)) ; else if (mActCnt > (n >>> 1) && hasValidUnfilteredCache(slotCount) && canPlanUseComplement(metricPlan, getNumericColumn)) {
                  var mExcl = getExcludedRows(dimSlot.active ? dimSlot : null);
                  restoreUnfilteredIntoBuffers(slotCount, true);
                  if (mExcl.length > 0) {
                    reduceGroupedIndexed(metricBuffers, metricPlan, getNumericColumn, getPrimarySlotArray(), mExcl.handle ? mExcl.handle.view : mExcl.indices, mExcl.length, -1, slotCount, wasmReset, mExcl.handle, sCache, n);
                    var liveMSlots = getPrimarySlotArray();
                    var liveMExcl = mExcl.handle ? mExcl.handle.view : mExcl.indices;
                    var mExCntOff = getExactCountOffset(metricPlan, getNumericColumn);
                    var mTrk = mExCntOff < 0 ? ensureUnfilteredRowCounts(slotCount, liveMSlots, null, 0) : null;
                    cleanupComplementEmptySlots(
                      metricBuffers, metricPlan, mExCntOff, liveMSlots, null, 0,
                      mTrk, mExCntOff < 0 ? ensureUnfilteredTmpCounts(slotCount) : null,
                      liveMExcl, mExcl.length, slotCount
                    );
                  }
                } else {
                  materializeUnfilteredCacheIfNeeded();
                  ensureGroupMetricBuffers(slotCount, false);
                  zeroMetricBuffers(metricBuffers, slotCount);
                  rows = !dimSlot.active ? getActiveRows() : collectZeroExceptRows(dimSlot);
                  if (!rows) {
                    reduceGroupedAll(metricBuffers, metricPlan, getNumericColumn, getPrimarySlotArray(), n, slotCount, wasmReset, sCache);
                  } else {
                    reduceGroupedIndexed(metricBuffers, metricPlan, getNumericColumn, getPrimarySlotArray(), rows.handle ? rows.handle.view : rows.indices, rows.length, 1, slotCount, wasmReset, rows.handle, sCache, n);
                  }
                }
              }
              valuesSynced = false;
              return;
            }

            if (reduceMode === 'splitMetricSpec') {
              var wasmSplitR = getActiveWasmEngine();
              var spSlotCache = getSlotCache();
              var splitCol = getSplitColumn(reduceSplitField),
                  stride = splitCol.codeToKey.length;
              splitActiveStride = stride;
              if (stride === 0) {
                splitMode = 'dense';
                buffersHoldUnfiltered = false;
                unfilteredValid = false;
                unfilteredRowLength = 0;
                ensureGroupMetricBuffers(1, false);
                zeroMetricBuffers(metricBuffers, 1);
                valuesSynced = false;
                return;
              }
              if (slotCount * stride <= 262144) {
                splitMode = 'dense';
                var totalSlots = slotCount * stride;
                if (!applyFilteredRemovals) {
                  if (!restoreUnfilteredIntoBuffers(totalSlots, false)) {
                    if (canIncrementallyExtendUnfiltered(totalSlots)) {
                      var incSplitStart = prepareIncrementalUnfiltered(totalSlots);
                      reduceSplitDenseRange(metricBuffers, metricPlan, getNumericColumn, getPrimarySlotArray(), splitCol.codes, stride, incSplitStart, n, totalSlots, wasmSplitR, spSlotCache, splitCol);
                      markBuffersHoldUnfiltered(totalSlots);
                    } else {
                      buffersHoldUnfiltered = false;
                      unfilteredValid = false;
                      unfilteredRowLength = 0;
                      ensureGroupMetricBuffers(totalSlots, false);
                      zeroMetricBuffers(metricBuffers, totalSlots);
                      reduceSplitDenseAll(metricBuffers, metricPlan, getNumericColumn, getPrimarySlotArray(), splitCol.codes, stride, n, totalSlots, wasmSplitR, spSlotCache, splitCol);
                      markBuffersHoldUnfiltered(totalSlots);
                    }
                  }
                } else if (brushActive && brushFalcon && transientFilterDepth === 0 && !dimSlot.active && brushFalcon.hasGroup(group)) {
                  var splitSingleInfo = {
                    buffers: metricBuffers,
                    ensureBuffers: function() {
                      materializeUnfilteredCacheIfNeeded();
                      ensureGroupMetricBuffers(totalSlots, false);
                      splitSingleInfo.buffers = metricBuffers;
                    },
                    groupRef: group,
                    slotArr: slotArr,
                    slotCount: totalSlots
                  };
                  brushFalcon.applyQuerySingle(brushDimSlot.brushKind, brushDimSlot.brushLo, brushDimSlot.brushHi, splitSingleInfo);
                } else {
                  var sdActCnt = !dimSlot.active ? filteredCount() : filterStore.countActive(dimSlot);
                  if (sdActCnt === 0) {
                    materializeUnfilteredCacheIfNeeded();
                    ensureGroupMetricBuffers(totalSlots, false);
                    zeroMetricBuffers(metricBuffers, totalSlots);
                  } else if (sdActCnt === n && restoreUnfilteredIntoBuffers(totalSlots, false)) ; else if (sdActCnt > (n >>> 1) && hasValidUnfilteredCache(totalSlots) && canPlanUseComplement(metricPlan, getNumericColumn)) {
                    var sdExcl = getExcludedRows(dimSlot.active ? dimSlot : null);
                    restoreUnfilteredIntoBuffers(totalSlots, true);
                    if (sdExcl.length > 0) {
                      reduceSplitDenseIndexed(metricBuffers, metricPlan, getNumericColumn, getPrimarySlotArray(), splitCol.codes, stride, sdExcl.handle ? sdExcl.handle.view : sdExcl.indices, sdExcl.length, -1, totalSlots, wasmSplitR, sdExcl.handle, spSlotCache, splitCol, n);
                      var liveSdSlots = getPrimarySlotArray();
                      var liveSdExcl = sdExcl.handle ? sdExcl.handle.view : sdExcl.indices;
                      var sdExCntOff = getExactCountOffset(metricPlan, getNumericColumn);
                      var sdTrk = sdExCntOff < 0 ? ensureUnfilteredRowCounts(totalSlots, liveSdSlots, splitCol.codes, stride) : null;
                      cleanupComplementEmptySlots(
                        metricBuffers, metricPlan, sdExCntOff, liveSdSlots, splitCol.codes, stride,
                        sdTrk, sdExCntOff < 0 ? ensureUnfilteredTmpCounts(totalSlots) : null,
                        liveSdExcl, sdExcl.length, totalSlots
                      );
                    }
                  } else {
                    materializeUnfilteredCacheIfNeeded();
                    ensureGroupMetricBuffers(totalSlots, false);
                    zeroMetricBuffers(metricBuffers, totalSlots);
                    rows = !dimSlot.active ? getActiveRows() : collectZeroExceptRows(dimSlot);
                    if (!rows) {
                      reduceSplitDenseAll(metricBuffers, metricPlan, getNumericColumn, getPrimarySlotArray(), splitCol.codes, stride, n, totalSlots, wasmSplitR, spSlotCache, splitCol);
                    } else {
                      reduceSplitDenseIndexed(metricBuffers, metricPlan, getNumericColumn, getPrimarySlotArray(), splitCol.codes, stride, rows.handle ? rows.handle.view : rows.indices, rows.length, 1, totalSlots, wasmSplitR, rows.handle, spSlotCache, splitCol, n);
                    }
                  }
                }
              } else {
                splitMode = 'sparse';
                ensureSparseSplitLayout(slotArr, slotCount, splitCol);
                var spSlots = sparsePairCount || 1;
                if (!applyFilteredRemovals) {
                  if (!restoreUnfilteredIntoBuffers(sparsePairCount, false)) {
                    buffersHoldUnfiltered = false;
                    unfilteredValid = false;
                    unfilteredRowLength = 0;
                    ensureGroupMetricBuffers(spSlots, false);
                    zeroMetricBuffers(metricBuffers, sparsePairCount);
                    reduceGroupedAll(metricBuffers, metricPlan, getNumericColumn, sparsePairGroupIds, n, sparsePairCount);
                    markBuffersHoldUnfiltered(sparsePairCount);
                  }
                } else {
                  var spActCnt = !dimSlot.active ? filteredCount() : filterStore.countActive(dimSlot);
                  if (spActCnt === 0) {
                    materializeUnfilteredCacheIfNeeded();
                    ensureGroupMetricBuffers(spSlots, false);
                    zeroMetricBuffers(metricBuffers, sparsePairCount);
                  } else if (spActCnt === n && restoreUnfilteredIntoBuffers(sparsePairCount, false)) ; else if (spActCnt > (n >>> 1) && hasValidUnfilteredCache(sparsePairCount) && canPlanUseComplement(metricPlan, getNumericColumn)) {
                    var spExcl = getExcludedRows(dimSlot.active ? dimSlot : null);
                    restoreUnfilteredIntoBuffers(sparsePairCount, true);
                    if (spExcl.length > 0) {
                      var liveSpExcl = spExcl.handle ? spExcl.handle.view : spExcl.indices;
                      reduceGroupedIndexed(metricBuffers, metricPlan, getNumericColumn, sparsePairGroupIds, liveSpExcl, spExcl.length, -1, sparsePairCount);
                      var spExCntOff = getExactCountOffset(metricPlan, getNumericColumn);
                      var spTrk = spExCntOff < 0 ? ensureUnfilteredRowCounts(sparsePairCount, sparsePairGroupIds, null, 0) : null;
                      cleanupComplementEmptySlots(
                        metricBuffers, metricPlan, spExCntOff, sparsePairGroupIds, null, 0,
                        spTrk, spExCntOff < 0 ? ensureUnfilteredTmpCounts(sparsePairCount) : null,
                        liveSpExcl, spExcl.length, sparsePairCount
                      );
                    }
                  } else {
                    materializeUnfilteredCacheIfNeeded();
                    ensureGroupMetricBuffers(spSlots, false);
                    zeroMetricBuffers(metricBuffers, sparsePairCount);
                    rows = !dimSlot.active ? getActiveRows() : collectZeroExceptRows(dimSlot);
                    if (!rows) {
                      reduceGroupedAll(metricBuffers, metricPlan, getNumericColumn, sparsePairGroupIds, n, sparsePairCount);
                    } else {
                      reduceGroupedIndexed(metricBuffers, metricPlan, getNumericColumn, sparsePairGroupIds, rows.handle ? rows.handle.view : rows.indices, rows.length, 1, sparsePairCount);
                    }
                  }
                }
              }
              valuesSynced = false;
              return;
            }
          }

          // Custom reducer path
          if (lazyIdentityMode) {
            ensureLazyIdentityGroups();
          } else if (rawBucketMode) {
            if (!groups || groups.length !== k) {
              groups = new Array(k);
              for (i = 0; i < k; ++i) {
                groups[i] = { key: rawBucketKeys[rawBucketSortedOrder[i]], value: undefined };
              }
            }
          } else if (lazyBucketMode && (!groups || groups.length !== k)) {
            groups = new Array(k);
            for (i = 0; i < k; ++i) {
              groups[i] = { key: bucketKeys[i], value: undefined };
            }
          }

          for (i = 0; i < k; ++i) {
            groups[i].value = reduceInitial();
          }

          var rawToSorted = null;
          if (rawBucketMode) {
            rawToSorted = new Uint32Array(k);
            for (i = 0; i < k; ++i) rawToSorted[rawBucketSortedOrder[i]] = i;
          }

          var customSlotArr = lazyIdentityMode ? lazyEncodedState.codes : groupIndex;
          for (i = 0; i < n; ++i) {
            var ag = lazyIdentityMode
              ? lazyCodeToGroup[customSlotArr[i]]
              : (rawBucketMode ? rawToSorted[customSlotArr[i]] : customSlotArr[i]);
            if (ag >= 0 && ag < k) {
              g = groups[ag];
              g.value = reduceAdd(g.value, getRecord(i), true);
            }
          }
          if (!applyFilteredRemovals) {
            valuesSynced = true;
            return;
          }
          for (i = 0; i < n; ++i) {
            if (!filterStore.isActiveExcept(i, dimSlot)) {
              var rg = lazyIdentityMode
                ? lazyCodeToGroup[customSlotArr[i]]
                : (rawBucketMode ? rawToSorted[customSlotArr[i]] : customSlotArr[i]);
              if (rg >= 0 && rg < k) {
                g = groups[rg];
                g.value = reduceRemove(g.value, getRecord(i), false);
              }
            }
          }
          valuesSynced = true;
        }

        // Recomputes the group reduce values from scratch (cardinality 1).
        function resetOne() {
          var i,
              applyFilteredRemovals = hasOtherActiveDimensionFilters(),
              rows;

          if (reduceMode !== null) {
            if (reduceMode === 'count') {
              ensureCountBuf(1);
              if (!applyFilteredRemovals) {
                countBuf[0] = n;
              } else if (!dimSlot.active) {
                countBuf[0] = filteredCount();
              } else {
                countBuf[0] = filterStore.countActive(dimSlot);
              }
              valuesSynced = false;
              return;
            }

            if (reduceMode === 'metricSpec') {
              var wasmOne = getActiveWasmEngine();
              buffersHoldUnfiltered = false;
              unfilteredValid = false;
              unfilteredRowLength = 0;
              ensureGroupMetricBuffers(1, false);
              zeroMetricBuffers(metricBuffers, 1);
              if (!applyFilteredRemovals) {
                reduceScalarAll(metricBuffers, metricPlan, getNumericColumn, n, wasmOne);
              } else {
                rows = !dimSlot.active ? getActiveRows() : collectZeroExceptRows(dimSlot);
                if (!rows) {
                  reduceScalarAll(metricBuffers, metricPlan, getNumericColumn, n, wasmOne);
                } else {
                  reduceScalarIndexed(metricBuffers, metricPlan, getNumericColumn, rows.handle ? rows.handle.view : rows.indices, rows.length, 1, rows.handle);
                }
              }
              valuesSynced = false;
              return;
            }

            if (reduceMode === 'splitMetricSpec') {
              var wasmOneSp = getActiveWasmEngine();
              buffersHoldUnfiltered = false;
              unfilteredValid = false;
              unfilteredRowLength = 0;
              var splitCol = getSplitColumn(reduceSplitField),
                  stride = splitCol.codeToKey.length;
              splitMode = 'dense';
              splitActiveStride = stride;
              ensureGroupMetricBuffers(stride || 1, false);
              zeroMetricBuffers(metricBuffers, stride);
              if (stride > 0) {
                if (!applyFilteredRemovals) {
                  reduceGroupedAll(metricBuffers, metricPlan, getNumericColumn, splitCol.codes, n, stride, wasmOneSp, splitCol);
                } else {
                  rows = !dimSlot.active ? getActiveRows() : collectZeroExceptRows(dimSlot);
                  if (!rows) {
                    reduceGroupedAll(metricBuffers, metricPlan, getNumericColumn, splitCol.codes, n, stride, wasmOneSp, splitCol);
                  } else {
                    reduceGroupedIndexed(metricBuffers, metricPlan, getNumericColumn, splitCol.codes, rows.handle ? rows.handle.view : rows.indices, rows.length, 1, stride, wasmOneSp, rows.handle, splitCol, n);
                  }
                }
              }
              valuesSynced = false;
              return;
            }
          }

          var g = groups[0];
          g.value = reduceInitial();
          for (i = 0; i < n; ++i) {
            g.value = reduceAdd(g.value, getRecord(i), true);
          }
          if (!applyFilteredRemovals) {
            valuesSynced = true;
            return;
          }
          for (i = 0; i < n; ++i) {
            if (!filterStore.isActiveExcept(i, dimSlot)) {
              g.value = reduceRemove(g.value, getRecord(i), false);
            }
          }
          valuesSynced = true;
        }

        function readColumnar() {
          if (iterable || (reduceMode !== 'metricSpec' && reduceMode !== 'splitMetricSpec')) {
            return null;
          }
          if (lazyIdentityMode) {
            ensureLazyOrder();
          } else if (rawBucketMode) {
            ensureRawBucketLayout();
          } else if (lazyBucketMode) {
            ensureLazyBucketLayout();
          }
          if (resetNeeded) {
            reset();
            resetNeeded = false;
          }

          var keySource = null,
              codeToValue = null,
              slotOf = null,
              groupsRef = null;

          if (lazyIdentityMode) {
            codeToValue = lazyEncodedState.codeToValue;
            slotOf = lazySortedCodes;
          } else if (rawBucketMode) {
            codeToValue = rawBucketKeys;
            slotOf = rawBucketSortedOrder;
          } else if (lazyBucketMode) {
            keySource = bucketKeys;
          } else {
            groupsRef = groups;
          }

          if (reduceMode === 'metricSpec') {
            return {
              buffers: metricBuffers,
              codeToValue: codeToValue,
              count: k,
              groups: groupsRef,
              keys: keySource,
              mode: 'flat',
              plan: metricPlan,
              slotOf: slotOf
            };
          }

          var splitCol = getSplitColumn(reduceSplitField);
          if (splitMode === 'dense') {
            return {
              buffers: metricBuffers,
              codeToValue: codeToValue,
              count: k,
              groups: groupsRef,
              keys: keySource,
              mode: 'splitDense',
              plan: metricPlan,
              slotOf: slotOf,
              splitKeys: splitCol.codeToKey,
              splitStride: splitActiveStride
            };
          }

          return {
            buffers: metricBuffers,
            codeToValue: codeToValue,
            count: k,
            groups: groupsRef,
            headBySlot: sparseHeadBySlot,
            keys: keySource,
            mode: 'splitSparse',
            nextPair: sparseNextPair,
            pairSplitCode: sparsePairSplitCode,
            plan: metricPlan,
            slotOf: slotOf,
            splitKeys: splitCol.codeToKey
          };
        }

        // Returns the array of group values, in the dimension's natural order.
        function all() {
          if (resetNeeded) reset(), resetNeeded = false;
          syncGroupsFromBuffers();
          return groups;
        }

        // Returns a new array containing the top K group values, in reduce order.
        function top(k) {
          var top = select(all(), 0, groups.length, k);
          return heap.sort(top, 0, top.length);
        }

        // Sets the reduce behavior for this group to use the specified functions.
        // This method lazily recomputes the reduce values, waiting until needed.
        function reduce(addFn, removeFn, initialFn) {
          reduceAdd = addFn;
          reduceRemove = removeFn;
          reduceInitial = initialFn;
          var resolved = resolveReduceMetricSpec(addFn, removeFn, initialFn);
          reduceMetricSpec = resolved ? resolved.metrics : null;
          reduceSplitField = resolved ? resolved.splitField : null;
          metricPlan = reduceMetricSpec ? compileMetricPlan(reduceMetricSpec) : null;
          freeMetricBuffers(metricBuffers, getExistingWasmEngine());
          metricBuffers = null;
          unfilteredValid = false;
          buffersHoldUnfiltered = false;
          unfilteredRowLength = 0;
          unfilteredData = null;
          unfilteredRowCounts = null;
          unfilteredTmpCounts = null;
          if (brushFalcon && brushFalcon.hasGroup(group)) {
            clearBrushFalcon();
            brushBuildFailed = false;
          }
          splitMode = null;
          splitActiveStride = 0;
          reduceMode = null;
          if (reduceMetricSpec && !iterable) {
            reduceMode = reduceSplitField ? 'splitMetricSpec' : 'metricSpec';
          }
          syncUpdateListenerMeta();
          resetNeeded = true;
          valuesSynced = false;
          return group;
        }

        // A convenience method for reducing by count.
        function reduceCount() {
          reduce(xfilterReduce.reduceIncrement, xfilterReduce.reduceDecrement, cr_zero);
          reduceMode = 'count';
          syncUpdateListenerMeta();
          return group;
        }

        // A convenience method for reducing by sum(value).
        function reduceSum(value) {
          return reduce(xfilterReduce.reduceAdd(value), xfilterReduce.reduceSubtract(value), cr_zero);
        }

        // Sets the reduce order, using the specified accessor.
        function order(value) {
          select = h.by(valueOf);
          heap = h$1.by(valueOf);
          function valueOf(d) { return value(d.value); }
          return group;
        }

        // A convenience method for natural ordering by reduce value.
        function orderNatural() {
          return order(cr_identity);
        }

        // Returns the cardinality of this group, irrespective of any filters.
        function size() {
          if (lazyIdentityMode) {
            ensureLazyOrder();
          } else if (rawBucketMode) {
            ensureRawBucketLayout();
          } else if (lazyBucketMode) {
            ensureLazyBucketLayout();
          }
          return k;
        }

        // Removes this group and associated event listeners.
        function dispose() {
          freeMetricBuffers(metricBuffers, getExistingWasmEngine());
          metricBuffers = null;
          freeGroupSlotWasm();
          unfilteredValid = false;
          buffersHoldUnfiltered = false;
          unfilteredRowLength = 0;
          unfilteredData = null;
          unfilteredRowCounts = null;
          unfilteredTmpCounts = null;
          if (brushFalcon && brushFalcon.hasGroup(group)) {
            clearBrushFalcon();
            brushBuildFailed = false;
          }
          var i = filterListeners.indexOf(update);
          if (i >= 0) filterListeners.splice(i, 1);
          i = indexListeners.indexOf(add);
          if (i >= 0) indexListeners.splice(i, 1);
          i = removeDataListeners.indexOf(removeData);
          if (i >= 0) removeDataListeners.splice(i, 1);
          i = dimensionGroups.indexOf(group);
          if (i >= 0) dimensionGroups.splice(i, 1);
          unregisterResetListener(markResetNeeded);
          return group;
        }

        return reduceCount().orderNatural();
      }

      // A convenience function for generating a singleton group.
      function groupAll() {
        var g = group(cr_null), all = g.all;
        delete g.all;
        delete g.top;
        delete g.order;
        delete g.orderNatural;
        delete g.size;
        g.value = function() { return all()[0].value; };
        return g;
      }

      // Removes this dimension and associated groups and event listeners.
      function dispose() {
        dimensionGroups.slice().forEach(function(group) { group.dispose(); });
        if (lazyStateGetter && accessorPath && lazyDimensionsByField[accessorPath]) {
          var lIdx = lazyDimensionsByField[accessorPath].indexOf(lazyStateGetter);
          if (lIdx >= 0) lazyDimensionsByField[accessorPath].splice(lIdx, 1);
        }
        var i = dataListeners.indexOf(preAdd);
        if (i >= 0) dataListeners.splice(i, 1);
        i = dataListeners.indexOf(postAdd);
        if (i >= 0) dataListeners.splice(i, 1);
        i = removeDataListeners.indexOf(removeData);
        if (i >= 0) removeDataListeners.splice(i, 1);
        filterAll();
        if (brushDimSlot === dimSlot) {
          invalidateBrushState();
        }
        freeLazyCodesHandles(lazyEncodedState);
        freeRawNumericHandles(rawNumericState);
        filterStore.freeSlot(dimSlot);
        return dimension;
      }

      return dimension;
    }

    // A convenience method for groupAll on a dummy dimension.
    // This implementation can be optimized since it always has cardinality 1.
    function groupAll() {
      var group = {
        reduce: reduce,
        reduceCount: reduceCount,
        reduceSum: reduceSum,
        value: value,
        dispose: dispose,
        remove: dispose, // for backwards-compatibility
        _coScanInfo: coScanInfo,
        _readScalar: readScalar
      };

      var reduceValue,
          reduceAdd,
          reduceRemove,
          reduceInitial,
          reduceMetricSpec = null,
          metricPlan = null,
          metricBuffers = null,
          unfilteredData = null,
          unfilteredValid = false,
          unfilteredRowLength = 0,
          reduceMode = null,
          valueSynced = false,
          resetNeeded = true,
          markResetNeeded = registerResetListener(function() {
            resetNeeded = true;
            valueSynced = false;
          });

      function saveUnfilteredScalar() {
        if (!metricPlan || !metricBuffers) return;
        var stride = metricPlan.stride;
        if (!unfilteredData || unfilteredData.length < stride) {
          unfilteredData = new Float64Array(stride);
        }
        unfilteredData.set(metricBuffers.data.subarray(0, stride));
        unfilteredValid = true;
        unfilteredRowLength = n;
      }

      function ensureScalarMetricBuffers() {
        metricBuffers = ensureMetricBuffers(metricBuffers, metricPlan, 1, false, getActiveWasmEngine());
        return metricBuffers;
      }

      function restoreUnfilteredScalar() {
        if (!unfilteredValid || !unfilteredData || !metricPlan || unfilteredRowLength !== n) return false;
        ensureScalarMetricBuffers();
        metricBuffers.data.set(unfilteredData.subarray(0, metricPlan.stride));
        return true;
      }

      function canIncrementallyExtendScalar() {
        return unfilteredValid && unfilteredData !== null && metricPlan !== null
          && unfilteredRowLength > 0 && unfilteredRowLength < n;
      }

      function prepareIncrementalScalar() {
        ensureScalarMetricBuffers();
        metricBuffers.data.set(unfilteredData.subarray(0, metricPlan.stride));
        return unfilteredRowLength;
      }

      function coScanInfo() {
        if (!resetNeeded || reduceMode !== 'metricSpec' || !metricPlan || !metricPlan.canCoScan) {
          return null;
        }
        var applyFilteredRemovals = hasAnyActiveDimensionFilters();
        var incStart = (!applyFilteredRemovals && canIncrementallyExtendScalar()) ? unfilteredRowLength : 0;
        var info = {
          buffers: metricBuffers,
          canComplement: function() {
            return unfilteredValid && unfilteredData !== null && unfilteredRowLength === n;
          },
          coScanKey: metricPlan.coScanKey,
          commit: function(saveCache) {
            if (saveCache) saveUnfilteredScalar();
            resetNeeded = false;
            valueSynced = false;
          },
          ensureBuffers: function() {
            ensureScalarMetricBuffers();
            info.buffers = metricBuffers;
          },
          groupRef: group,
          incrementalStart: incStart,
          plan: metricPlan,
          prepareIncremental: function() {
            var sRow = prepareIncrementalScalar();
            info.buffers = metricBuffers;
            return sRow;
          },
          prepareZero: function() {
            ensureScalarMetricBuffers();
            zeroMetricBuffers(metricBuffers, 1);
            info.buffers = metricBuffers;
          },
          tryRestoreUnfiltered: function() {
            if (restoreUnfilteredScalar()) {
              info.buffers = metricBuffers;
              return true;
            }
            return false;
          },
          unfiltered: !applyFilteredRemovals
        };
        return info;
      }

      // The group listens to the crossfilter for when any dimension changes, so
      // that it can update the reduce value. It must also listen to the parent
      // dimension for when data is added.
      update._xfilterDimSlot = null;
      update._xfilterResettable = false;
      filterListeners.push(update);
      dataListeners.push(add);

      // For consistency; actually a no-op since resetNeeded is true.
      add(data, 0);

      // Incorporates the specified new values into this group.
      function add(newData, n0) {
        var i,
            applyFilteredRemovals = hasAnyActiveDimensionFilters();

        if (reduceMode === 'metricSpec') {
          if (n > n0) {
            resetNeeded = true;
            valueSynced = false;
          }
          return;
        }

        unfilteredValid = false;
        unfilteredRowLength = 0;

        if (resetNeeded) return;

        if (reduceMode === 'count') {
          if (!applyFilteredRemovals) {
            reduceValue += (n - n0);
          } else {
            for (i = n0; i < n; ++i) {
              if (filterStore.isActive(i)) reduceValue += 1;
            }
          }
          return;
        }

        // Cycle through all the values.
        for (i = n0; i < n; ++i) {
          var rowRecord = getRecord(i);
          reduceValue = reduceAdd(reduceValue, rowRecord, true);
          if (applyFilteredRemovals && !filterStore.isActive(i)) {
            reduceValue = reduceRemove(reduceValue, rowRecord, false);
          }
        }
      }

      // Reduces the specified selected or deselected records.
      function update(filterSlot, added, removed, notFilter, forceReset) {
        if (notFilter) {
          unfilteredValid = false;
          unfilteredRowLength = 0;
        }
        var i,
            k,
            len;

        if (resetNeeded) return;

        if (reduceMode !== null) {
          if (notFilter || forceReset || added.length + removed.length > (n >>> 2)
            || (reduceMode !== 'count' && removed.length > 0 && metricPlan && !canPlanUseComplement(metricPlan, getNumericColumn))) {
            resetNeeded = true;
            valueSynced = false;
            return;
          }

          if (reduceMode === 'count') {
            var delta = 0;
            for (i = 0, len = added.length; i < len; ++i) {
              if (filterStore.isActive(added[i])) ++delta;
            }
            for (i = 0, len = removed.length; i < len; ++i) {
              if (filterStore.isOnlyExcludedBy(removed[i], filterSlot)) --delta;
            }
            reduceValue += delta;
            return;
          }

          // reduceMode === 'metricSpec'
          var maxWork = added.length > removed.length ? added.length : removed.length;
          if (maxWork > 0) {
            deltaWorkBuf = ensureUint32Capacity(deltaWorkBuf, maxWork);
          }
          var addCount = 0;
          for (i = 0, len = added.length; i < len; ++i) {
            k = added[i];
            if (filterStore.isActive(k)) deltaWorkBuf[addCount++] = k;
          }
          if (addCount > 0) {
            reduceScalarIndexed(metricBuffers, metricPlan, getNumericColumn, deltaWorkBuf, addCount, 1);
          }
          var remCount = 0;
          for (i = 0, len = removed.length; i < len; ++i) {
            k = removed[i];
            if (filterStore.isOnlyExcludedBy(k, filterSlot)) deltaWorkBuf[remCount++] = k;
          }
          if (remCount > 0) {
            reduceScalarIndexed(metricBuffers, metricPlan, getNumericColumn, deltaWorkBuf, remCount, -1);
          }
          valueSynced = false;
          return;
        }

        // Add the added values.
        for (i = 0, len = added.length; i < len; ++i) {
          if (filterStore.isActive(k = added[i])) {
            reduceValue = reduceAdd(reduceValue, getRecord(k), notFilter);
          }
        }

        // Remove the removed values.
        for (i = 0, len = removed.length; i < len; ++i) {
          if (filterStore.isOnlyExcludedBy(k = removed[i], filterSlot)) {
            reduceValue = reduceRemove(reduceValue, getRecord(k), notFilter);
          }
        }
      }

      // Recomputes the group reduce value from scratch.
      function reset() {
        var i,
            applyFilteredRemovals = hasAnyActiveDimensionFilters();

        if (reduceMode === 'count') {
          reduceValue = filteredCount();
          valueSynced = true;
          return;
        }

        if (reduceMode === 'metricSpec') {
          var wasmScalar = getActiveWasmEngine();
          if (!applyFilteredRemovals) {
            if (!restoreUnfilteredScalar()) {
              if (canIncrementallyExtendScalar()) {
                var scalarIncStart = prepareIncrementalScalar();
                reduceScalarRange(metricBuffers, metricPlan, getNumericColumn, scalarIncStart, n, wasmScalar);
                saveUnfilteredScalar();
              } else {
                ensureScalarMetricBuffers();
                zeroMetricBuffers(metricBuffers, 1);
                reduceScalarAll(metricBuffers, metricPlan, getNumericColumn, n, wasmScalar);
                saveUnfilteredScalar();
              }
            }
          } else if (brushActive && brushFalcon && transientFilterDepth === 0 && brushFalcon.hasGroup(group)) {
            var kpiSingle = {
              buffers: metricBuffers,
              ensureBuffers: function() {
                ensureScalarMetricBuffers();
                kpiSingle.buffers = metricBuffers;
              },
              groupRef: group,
              slotArr: null,
              slotCount: 1
            };
            brushFalcon.applyQuerySingle(brushDimSlot.brushKind, brushDimSlot.brushLo, brushDimSlot.brushHi, kpiSingle);
          } else {
            var sActCnt = filteredCount();
            if (sActCnt === 0) {
              ensureScalarMetricBuffers();
              zeroMetricBuffers(metricBuffers, 1);
            } else if (sActCnt === n && restoreUnfilteredScalar()) ; else if (sActCnt > (n >>> 1) && unfilteredValid && unfilteredRowLength === n && canPlanUseComplement(metricPlan, getNumericColumn)) {
              var sExcl = getExcludedRows(null);
              restoreUnfilteredScalar();
              if (sExcl.length > 0) {
                reduceScalarIndexed(metricBuffers, metricPlan, getNumericColumn, sExcl.handle ? sExcl.handle.view : sExcl.indices, sExcl.length, -1, sExcl.handle);
              }
            } else {
              ensureScalarMetricBuffers();
              zeroMetricBuffers(metricBuffers, 1);
              var active = getActiveRows();
              if (!active) {
                reduceScalarAll(metricBuffers, metricPlan, getNumericColumn, n, wasmScalar);
              } else {
                reduceScalarIndexed(metricBuffers, metricPlan, getNumericColumn, active.handle ? active.handle.view : active.indices, active.length, 1, active.handle);
              }
            }
          }
          valueSynced = false;
          return;
        }

        reduceValue = reduceInitial();

        for (i = 0; i < n; ++i) {
          var rowRecord = getRecord(i);
          reduceValue = reduceAdd(reduceValue, rowRecord, true);
          if (applyFilteredRemovals && !filterStore.isActive(i)) {
            reduceValue = reduceRemove(reduceValue, rowRecord, false);
          }
        }
        valueSynced = true;
      }

      // Sets the reduce behavior for this group to use the specified functions.
      // This method lazily recomputes the reduce value, waiting until needed.
      function reduce(addFn, removeFn, initialFn) {
        reduceAdd = addFn;
        reduceRemove = removeFn;
        reduceInitial = initialFn;
        var resolved = resolveReduceMetricSpec(addFn, removeFn, initialFn);
        reduceMetricSpec = resolved && !resolved.splitField ? resolved.metrics : null;
        metricPlan = reduceMetricSpec ? compileMetricPlan(reduceMetricSpec) : null;
        freeMetricBuffers(metricBuffers, getExistingWasmEngine());
        metricBuffers = null;
        unfilteredValid = false;
        unfilteredRowLength = 0;
        unfilteredData = null;
        if (brushFalcon && brushFalcon.hasGroup(group)) {
          clearBrushFalcon();
          brushBuildFailed = false;
        }
        reduceMode = reduceMetricSpec ? 'metricSpec' : null;
        update._xfilterResettable = reduceMode !== null;
        resetNeeded = true;
        valueSynced = false;
        return group;
      }

      // A convenience method for reducing by count.
      function reduceCount() {
        reduce(xfilterReduce.reduceIncrement, xfilterReduce.reduceDecrement, cr_zero);
        reduceMode = 'count';
        update._xfilterResettable = true;
        return group;
      }

      // A convenience method for reducing by sum(value).
      function reduceSum(value) {
        return reduce(xfilterReduce.reduceAdd(value), xfilterReduce.reduceSubtract(value), cr_zero);
      }

      function readScalar() {
        if (reduceMode !== 'metricSpec') {
          return null;
        }
        if (resetNeeded) reset(), resetNeeded = false;
        return finalizeMetricSlot(metricPlan, metricBuffers, 0);
      }

      // Returns the computed reduce value.
      function value() {
        if (resetNeeded) reset(), resetNeeded = false;
        if (reduceMode === 'metricSpec' && !valueSynced) {
          if (!reduceValue) reduceValue = reduceInitial();
          writeMetricSlotToState(reduceValue, metricPlan, metricBuffers, 0);
          valueSynced = true;
        }
        return reduceValue;
      }

      // Removes this group and associated event listeners.
      function dispose() {
        freeMetricBuffers(metricBuffers, getExistingWasmEngine());
        metricBuffers = null;
        unfilteredValid = false;
        unfilteredRowLength = 0;
        unfilteredData = null;
        if (brushFalcon && brushFalcon.hasGroup(group)) {
          clearBrushFalcon();
          brushBuildFailed = false;
        }
        var i = filterListeners.indexOf(update);
        if (i >= 0) filterListeners.splice(i, 1);
        i = dataListeners.indexOf(add);
        if (i >= 0) dataListeners.splice(i, 1);
        unregisterResetListener(markResetNeeded);
        return group;
      }

      return reduceCount();
    }

    // Returns the number of records in this crossfilter, irrespective of any filters.
    function size() {
      return n;
    }

    // Returns the raw row data contained in this crossfilter
    function all(){
      materializeAllRecords();
      return data;
    }

    // Returns row data with all dimension filters applied, except for filters in ignore_dimensions
    function allFiltered(ignore_dimensions) {
      var array = [],
          i = 0,
          ignoreMap = buildIgnoreIdMap(ignore_dimensions);

      if (!ignoreMap) {
        if (!filterStore.hasAnyActive()) {
          for (i = 0; i < n; i++) array.push(getRecord(i));
          return array;
        }
        var active = getActiveRows();
        if (!active) {
          for (i = 0; i < n; i++) array.push(getRecord(i));
          return array;
        }
        var indices = active.indices,
            len = active.length;
        for (i = 0; i < len; i++) {
          array.push(getRecord(indices[i]));
        }
        return array;
      }

      for (i = 0; i < n; i++) {
        if (filterStore.isActiveIgnoring(i, ignoreMap)) {
          array.push(getRecord(i));
        }
      }

      return array;
    }

    function allFilteredIndexes(ignore_dimensions) {
      var array,
          i = 0,
          ignoreMap;

      if (!ignore_dimensions || !ignore_dimensions.length) {
        if (!filterStore.hasAnyActive()) {
          array = new Array(n);
          for (i = 0; i < n; ++i) array[i] = i;
          return array;
        }
        var active = getActiveRows();
        if (!active) {
          array = new Array(n);
          for (i = 0; i < n; ++i) array[i] = i;
          return array;
        }
        array = new Array(active.length);
        var indices = active.indices;
        for (i = 0; i < active.length; ++i) array[i] = indices[i];
        return array;
      }

      array = [];
      ignoreMap = buildIgnoreIdMap(ignore_dimensions);

      for (i = 0; i < n; i++) {
        if (filterStore.isActiveIgnoring(i, ignoreMap)) {
          array.push(i);
        }
      }

      return array;
    }

    function resolveUniformTypedArrayConstructor(field) {
      if (!columnarBatches.length) return null;
      var expectedStart = 0;
      var ctor = null;
      var firstTag = null;
      var b, batch, col, tag;
      for (b = 0; b < columnarBatches.length; ++b) {
        batch = columnarBatches[b];
        if (batch.start !== expectedStart) return null;
        expectedStart = batch.end;
        col = batch.columns[field];
        if (!ArrayBuffer.isView(col) || typeof col.BYTES_PER_ELEMENT !== 'number') return null;
        tag = objToString.call(col);
        if (ctor === null) {
          ctor = col.constructor;
          firstTag = tag;
        } else if (tag !== firstTag) {
          return null;
        }
      }
      return expectedStart === n ? ctor : null;
    }

    function takeColumns(rowIndexes, fields) {
      var selectedFields = fields && fields.length ? fields.slice() : null;
      var columns = {};
      var rowCount = rowIndexes ? rowIndexes.length : 0;
      var fieldIndex;
      var rowIndex;
      var batchCount = columnarBatches.length;
      var singleFullBatch = batchCount === 1
        && columnarBatches[0].start === 0
        && columnarBatches[0].end === n
        ? columnarBatches[0]
        : null;

      if (!selectedFields) {
        return {
          columns: columns,
          fields: [],
          length: rowCount
        };
      }

      var batchStarts = null;
      var batchEnds = null;
      if (batchCount > 0 && !singleFullBatch) {
        batchStarts = new Uint32Array(batchCount);
        batchEnds = new Uint32Array(batchCount);
        for (var bi0 = 0; bi0 < batchCount; ++bi0) {
          batchStarts[bi0] = columnarBatches[bi0].start;
          batchEnds[bi0] = columnarBatches[bi0].end;
        }
      }

      for (fieldIndex = 0; fieldIndex < selectedFields.length; ++fieldIndex) {
        var field = selectedFields[fieldIndex];
        var typedCtor = resolveUniformTypedArrayConstructor(field);
        var out = typedCtor ? new typedCtor(rowCount) : new Array(rowCount);

        if (singleFullBatch) {
          var srcCol = singleFullBatch.columns[field];
          var srcAcc = singleFullBatch.accessors && singleFullBatch.accessors[field];
          if (ArrayBuffer.isView(srcCol) || Array.isArray(srcCol)) {
            for (rowIndex = 0; rowIndex < rowCount; ++rowIndex) {
              out[rowIndex] = srcCol[rowIndexes[rowIndex]];
            }
          } else {
            var srcDictChunks = rowCount > 32 ? resolveArrowDictionaryChunks(srcCol) : null;
            if (srcDictChunks && srcDictChunks.length === 1 && srcDictChunks[0].dictionary.length <= rowCount * 2) {
              var dChunk = srcDictChunks[0];
              var dDict = dChunk.dictionary;
              var dLen = dDict.length;
              var dVals = new Array(dLen);
              for (var d = 0; d < dLen; ++d) dVals[d] = dDict.get(d);
              var dIndices = dChunk.values;
              if (dChunk.nullCount === 0) {
                for (rowIndex = 0; rowIndex < rowCount; ++rowIndex) {
                  out[rowIndex] = dVals[dIndices[rowIndexes[rowIndex]]];
                }
              } else {
                var dNull = dChunk.nullBitmap;
                var dOff = typeof dChunk.offset === 'number' ? dChunk.offset : 0;
                for (rowIndex = 0; rowIndex < rowCount; ++rowIndex) {
                  var dri = rowIndexes[rowIndex];
                  var dBitIdx = dOff + dri;
                  out[rowIndex] = (dNull[dBitIdx >>> 3] & (1 << (dBitIdx & 7))) ? dVals[dIndices[dri]] : null;
                }
              }
            } else {
              var srcUtf8Chunks = rowCount > 32 ? resolveArrowUtf8Chunks(srcCol) : null;
              if (srcUtf8Chunks && srcUtf8Chunks.length === 1 && rowCount >= (srcUtf8Chunks[0].length >>> 2)) {
                var decodedUtf8 = extractArrowUtf8Range(srcUtf8Chunks, 0, srcUtf8Chunks[0].length);
                if (decodedUtf8) {
                  for (rowIndex = 0; rowIndex < rowCount; ++rowIndex) {
                    out[rowIndex] = decodedUtf8[rowIndexes[rowIndex]];
                  }
                } else if (srcAcc) {
                  for (rowIndex = 0; rowIndex < rowCount; ++rowIndex) {
                    out[rowIndex] = srcAcc(rowIndexes[rowIndex]);
                  }
                } else {
                  for (rowIndex = 0; rowIndex < rowCount; ++rowIndex) {
                    out[rowIndex] = getFieldValue(rowIndexes[rowIndex], field);
                  }
                }
              } else if (srcAcc) {
                for (rowIndex = 0; rowIndex < rowCount; ++rowIndex) {
                  out[rowIndex] = srcAcc(rowIndexes[rowIndex]);
                }
              } else {
                for (rowIndex = 0; rowIndex < rowCount; ++rowIndex) {
                  out[rowIndex] = getFieldValue(rowIndexes[rowIndex], field);
                }
              }
            }
          }
        } else if (!batchCount) {
          for (rowIndex = 0; rowIndex < rowCount; ++rowIndex) {
            var row = data[rowIndexes[rowIndex]];
            out[rowIndex] = row ? row[field] : undefined;
          }
        } else {
          var cachedNum = typedCtor ? numericColumns[field] : null;
          if (cachedNum && cachedNum.length === n && !cachedNum.hasNaN && (isGuaranteedFiniteTypedArray(out) || isFloatTypedArray(out))) {
            var cachedVals = cachedNum.values;
            for (rowIndex = 0; rowIndex < rowCount; ++rowIndex) {
              out[rowIndex] = cachedVals[rowIndexes[rowIndex]];
            }
          } else {
            var batchDirect = new Array(batchCount);
            var batchDict = new Array(batchCount);
            var batchAcc = new Array(batchCount);
            for (var bi = 0; bi < batchCount; ++bi) {
              var bCol = columnarBatches[bi].columns[field];
              if (ArrayBuffer.isView(bCol) || Array.isArray(bCol)) {
                batchDirect[bi] = bCol;
                batchDict[bi] = null;
                batchAcc[bi] = null;
              } else {
                batchDirect[bi] = null;
                var bDictChunks = rowCount > 32 ? resolveArrowDictionaryChunks(bCol) : null;
                if (bDictChunks && bDictChunks.length === 1 && bDictChunks[0].dictionary.length <= rowCount * 2) {
                  var bdChunk = bDictChunks[0];
                  var bdDict = bdChunk.dictionary;
                  var bdLen = bdDict.length;
                  var bdVals = new Array(bdLen);
                  for (var bd = 0; bd < bdLen; ++bd) bdVals[bd] = bdDict.get(bd);
                  batchDict[bi] = {
                    indices: bdChunk.values,
                    nullBitmap: bdChunk.nullCount > 0 ? bdChunk.nullBitmap : null,
                    offset: typeof bdChunk.offset === 'number' ? bdChunk.offset : 0,
                    vals: bdVals
                  };
                  batchAcc[bi] = null;
                } else {
                  var bUtf8Chunks = rowCount > 32 ? resolveArrowUtf8Chunks(bCol) : null;
                  if (bUtf8Chunks && bUtf8Chunks.length === 1 && rowCount >= (bUtf8Chunks[0].length >>> 2)) {
                    var bDecodedUtf8 = extractArrowUtf8Range(bUtf8Chunks, 0, bUtf8Chunks[0].length);
                    if (bDecodedUtf8) {
                      batchDirect[bi] = bDecodedUtf8;
                      batchDict[bi] = null;
                      batchAcc[bi] = null;
                      continue;
                    }
                  }
                  batchDict[bi] = null;
                  batchAcc[bi] = (columnarBatches[bi].accessors && columnarBatches[bi].accessors[field]) || null;
                }
              }
            }
            var lastStart = -1;
            var lastEnd = -1;
            var lastDirect = null;
            var lastDict = null;
            var lastAcc = null;
            for (rowIndex = 0; rowIndex < rowCount; ++rowIndex) {
              var ri = rowIndexes[rowIndex];
              if (ri < lastStart || ri >= lastEnd) {
                var bLo = 0, bHi = batchCount, found = -1;
                while (bLo < bHi) {
                  var bMid = (bLo + bHi) >>> 1;
                  if (ri < batchStarts[bMid]) bHi = bMid;
                  else if (ri >= batchEnds[bMid]) bLo = bMid + 1;
                  else { found = bMid; break; }
                }
                if (found >= 0) {
                  lastStart = batchStarts[found];
                  lastEnd = batchEnds[found];
                  lastDirect = batchDirect[found];
                  lastDict = batchDict[found];
                  lastAcc = batchAcc[found];
                } else {
                  lastStart = -1;
                  lastEnd = -1;
                  lastDirect = null;
                  lastDict = null;
                  lastAcc = null;
                }
              }
              if (lastDirect) {
                out[rowIndex] = lastDirect[ri - lastStart];
              } else if (lastDict) {
                var locIdx = ri - lastStart;
                if (!lastDict.nullBitmap) {
                  out[rowIndex] = lastDict.vals[lastDict.indices[locIdx]];
                } else {
                  var mbBit = lastDict.offset + locIdx;
                  out[rowIndex] = (lastDict.nullBitmap[mbBit >>> 3] & (1 << (mbBit & 7)))
                    ? lastDict.vals[lastDict.indices[locIdx]]
                    : null;
                }
              } else if (lastAcc) {
                out[rowIndex] = lastAcc(ri - lastStart);
              } else {
                out[rowIndex] = getFieldValue(ri, field);
              }
            }
          }
        }

        columns[field] = out;
      }

      return {
        columns: columns,
        fields: selectedFields,
        length: rowCount
      };
    }

    function onChange(cb){
      if(typeof cb !== 'function'){
        /* eslint no-console: 0 */
        console.warn('onChange callback parameter must be a function!');
        return;
      }
      callbacks.push(cb);
      return function(){
        callbacks.splice(callbacks.indexOf(cb), 1);
      };
    }

    function triggerOnChange(eventName){
      for (var i = 0; i < callbacks.length; i++) {
        callbacks[i](eventName);
      }
    }

    return arguments.length
        ? add(arguments[0])
        : crossfilter;
  }

  // Returns an array of size n, big enough to store ids up to m.
  function cr_index(n, m) {
    return (m < 0x101
        ? xfilterArray.array8 : m < 0x10001
        ? xfilterArray.array16
        : xfilterArray.array32)(n);
  }

  // Constructs a new array of size n, with sequential values from 0 to n - 1.
  function cr_range(n) {
    var range = cr_index(n, n);
    for (var i = -1; ++i < n;) range[i] = i;
    return range;
  }

  function capacity(w) {
    return w === 8
        ? 0x100 : w === 16
        ? 0x10000
        : 0x100000000;
  }

  const version = "3.3.4";

  crossfilter.version = version;

  return crossfilter;

}));
