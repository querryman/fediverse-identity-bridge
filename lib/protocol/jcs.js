// lib/protocol/jcs.js — JSON Canonicalization Scheme (RFC 8785)
//
// Produces one byte-exact serialization for any JSON value, so a signer and
// a verifier on different implementations hash the same bytes.
// Object keys are sorted by UTF-16 code units (JavaScript's default sort),
// numbers use ECMAScript serialization (which RFC 8785 adopts), and every
// nested level is canonicalized (the legacy code's JSON.stringify(obj, keys)
// form silently dropped nested fields).

function canonicalize(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('JCS: non-finite number');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(canonicalize).join(',') + ']';
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value).filter(k => value[k] !== undefined).sort();
    return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalize(value[k])).join(',') + '}';
  }
  throw new TypeError(`JCS: unsupported type ${typeof value}`);
}

module.exports = { canonicalize };
