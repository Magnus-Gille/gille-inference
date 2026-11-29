// gate-d-r3 grading preload: candidate code (and the in-process oracle) runs without the network
// globals, which need no import and so are invisible to io-gate.mjs (R3-io). Loaded through
// NODE_OPTIONS=--import=<this file> by harbor/test.sh and verify.py. A preload, not
// --no-experimental-fetch: that flag is an "invalid negation" on Node 24, where fetch is stable, and
// would stop every node process from starting (Codex review on #15).
for (const name of ["fetch", "WebSocket", "EventSource"]) delete globalThis[name];
for (const name of ["fetch", "WebSocket", "EventSource"]) {
  if (name in globalThis) throw new Error(`no-net preload: could not remove globalThis.${name}`);
}
