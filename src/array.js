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
export function numericStep(range, maxSpan) {
  if (range <= maxSpan && Number.isInteger(range)) return 1;
  if (range <= maxSpan * 86400000 && range % 86400000 === 0) return 86400000;
  if (range <= maxSpan * 3600000 && range % 3600000 === 0) return 3600000;
  if (range <= maxSpan * 60000 && range % 60000 === 0) return 60000;
  if (range <= maxSpan * 1000 && range % 1000 === 0) return 1000;
  return 0;
}

export default {
  array8: array8,
  array16: array16,
  array32: array32,
  arrayLengthen: arrayLengthen,
  arrayWiden: arrayWiden
};
