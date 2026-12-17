// lib/protocol — Ledgerless, verifiable account migration for ActivityPub.
// See docs/PROTOCOL.md for the specification and threat model.

module.exports = {
  ...require('./log'),
  ...require('./binding'),
  ...require('./verify-move'),
  ...require('./identity'),
  proof: require('./proof'),
  keys: require('./keys'),
  jcs: require('./jcs')
};
