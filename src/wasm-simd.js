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

export function isWasmSimdSupported() {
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

export function getWasmSimdLastError() {
  return cachedModuleError;
}

// ============================================================================
// Per-Instance Zero-Copy Linear Memory Arena + Kernel Dispatcher
// ============================================================================

export function createWasmSimdEngine() {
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
