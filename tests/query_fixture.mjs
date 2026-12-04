// Test-only entry for the query runtime tests. The Worker and its RelayPool run
// unchanged; this module counts the timers they leave running, reports how far
// their table of JS values has grown, can delay new timers or refuse them the
// way the runtime does once too many are active, and can make cache writes
// fail.
// Imported first, so that it captures the wasm instance the Worker creates.
import { externrefSlots } from "./wasm_capture.mjs";
import gateway, { RelayPool } from "../build/worker/shim.mjs";

const live = new Set();
let refuseTimers = false;
let extraTimerDelayMs = 0;
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

globalThis.setTimeout = function (callback, ms, ...args) {
  if (refuseTimers) throw new Error("synthetic: too many active timers");
  const delay = Number(ms) + extraTimerDelayMs;
  const timer = realSetTimeout.call(globalThis, (...values) => {
    live.delete(timer);
    callback(...values);
  }, delay, ...args);
  live.add(timer);
  return timer;
};

globalThis.clearTimeout = function (timer) {
  live.delete(timer);
  return realClearTimeout.call(globalThis, timer);
};

export { RelayPool };

/// Answers `/query` the way RelayPool did before reads reported how they
/// ended: with a bare array of events. During a deploy a new router can reach
/// a RelayPool still running that code.
// TODO(#17): remove together with `PoolReply::Events` in src/router.rs.
export class PreviousRelayPool {
  async fetch() {
    return Response.json([{ id: "a", kind: 1, content: "synthetic" }]);
  }
}

/// Answers `/query` the way a RelayPool of a later version might: with an
/// `end` this version does not know.
export class LaterRelayPool {
  async fetch() {
    return Response.json({ events: [{ id: "a", kind: 1, content: "synthetic" }], end: "some_later_end" });
  }
}

/// The cache, except that every write fails the way KV refuses a second write
/// to one key within a second.
function failingWrites(kv) {
  return {
    get: (...args) => kv.get(...args),
    getWithMetadata: (...args) => kv.getWithMetadata(...args),
    list: (...args) => kv.list(...args),
    delete: (...args) => kv.delete(...args),
    put: async () => {
      throw new Error("KV PUT failed: 429 Too Many Requests");
    },
  };
}

export default class extends gateway {
  constructor(ctx, env) {
    super(ctx, env.CACHE_WRITES_FAIL === "true"
      ? { ...env, REST_GATEWAY_CACHE: failingWrites(env.REST_GATEWAY_CACHE) }
      : env);
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.hostname === "fixture") {
      if (url.pathname === "/timers") return Response.json({ live: live.size });
      if (url.pathname === "/externrefs") return Response.json({ slots: externrefSlots() });
      if (url.pathname === "/refuse-timers" || url.pathname === "/allow-timers") {
        refuseTimers = url.pathname === "/refuse-timers";
        return new Response(null, { status: 204 });
      }
      if (url.pathname === "/delay-timers") {
        extraTimerDelayMs = Number(url.searchParams.get("ms") ?? 0);
        return new Response(null, { status: 204 });
      }
    }
    return super.fetch(request);
  }
}
