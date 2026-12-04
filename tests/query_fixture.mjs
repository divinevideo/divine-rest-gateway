// Test-only entry for the query runtime tests. The Worker and its RelayPool run
// unchanged; this module counts the timers they leave running, and can refuse
// new ones the way the runtime does once too many are active.
import gateway, { RelayPool } from "../build/worker/shim.mjs";

const live = new Set();
let refuseTimers = false;
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

globalThis.setTimeout = function (callback, ms, ...args) {
  if (refuseTimers) throw new Error("synthetic: too many active timers");
  const timer = realSetTimeout.call(globalThis, (...values) => {
    live.delete(timer);
    callback(...values);
  }, ms, ...args);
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

export default class extends gateway {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.hostname === "fixture") {
      if (url.pathname === "/timers") return Response.json({ live: live.size });
      if (url.pathname === "/refuse-timers" || url.pathname === "/allow-timers") {
        refuseTimers = url.pathname === "/refuse-timers";
        return new Response(null, { status: 204 });
      }
    }
    return super.fetch(request);
  }
}
