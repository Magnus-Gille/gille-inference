// Preloaded (node --import) into every node process that runs external-corpus candidate code during
// grading (INFER-521). fetch, WebSocket and EventSource are globals: a candidate module reaches them
// without an import or a name the R3-io gate bans. Removing them here works on every supported Node
// line; Node 24 rejects the --no-experimental-fetch flag that Node 22 accepted. gate-d/run.sh
// probes that this preload took effect before it runs any arm.
for (const name of ["fetch", "WebSocket", "EventSource"]) {
  try {
    delete globalThis[name];
  } catch {
    // fall through to the defineProperty below
  }
  if (name in globalThis) {
    Object.defineProperty(globalThis, name, { value: undefined, configurable: false, writable: false });
  }
}
