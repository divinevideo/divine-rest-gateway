// Runs the built Worker and its RelayPool Durable Object against a scripted
// relay. Nothing leaves the process: every outbound request lands in `relay`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Miniflare, Response, WebSocketPair } from "miniflare";

const filter = { kinds: [1], authors: ["ab".repeat(32)], limit: 10 };

function queryURL(value = filter) {
  const encoded = Buffer.from(JSON.stringify(value)).toString("base64url");
  return `https://gateway.divine.video/query?filter=${encoded}`;
}

/// Collects what a runtime stream prints, one entry per line.
function collectLines(stream, lines) {
  let partial = "";
  stream.on("data", (chunk) => {
    partial += chunk;
    let end;
    while ((end = partial.indexOf("\n")) >= 0) {
      lines.push(partial.slice(0, end));
      partial = partial.slice(end + 1);
    }
  });
}

/// Starts the gateway. `relay(attempt)` answers each WebSocket upgrade.
/// `seen.logs` holds what the Worker printed. `relayPool` names the class
/// behind the RELAY_POOL binding; `bindings` adds to the Worker's vars.
async function gateway(t, relay, { relayPool = "RelayPool", bindings = {} } = {}) {
  const seen = { upgrades: 0, unexpected: [], logs: [] };
  const mf = new Miniflare({
    modules: true,
    scriptPath: "tests/query_fixture.mjs",
    modulesRules: [
      { type: "ESModule", include: ["**/*.js"], fallthrough: true },
      { type: "CompiledWasm", include: ["**/*.wasm"] },
    ],
    compatibilityDate: "2024-01-01",
    compatibilityFlags: ["nodejs_compat"],
    cf: false,
    bindings: { RELAY_URL: "wss://relay.test", ...bindings },
    kvNamespaces: ["REST_GATEWAY_CACHE"],
    durableObjects: { RELAY_POOL: relayPool },
    outboundService(request) {
      seen.upgrades++;
      // Recorded, not asserted: an assertion thrown here would only reach the
      // Worker as a refused upgrade, which several tests expect anyway.
      if (request.url !== "https://relay.test/" || request.headers.get("upgrade") !== "websocket") {
        seen.unexpected.push(`${request.url} upgrade=${request.headers.get("upgrade")}`);
      }
      return relay(seen.upgrades);
    },
    handleRuntimeStdio(stdout, stderr) {
      collectLines(stdout, seen.logs);
      collectLines(stderr, seen.logs);
    },
  });
  t.after(() => mf.dispose());
  t.after(() => assert.deepEqual(seen.unexpected, [], "every outbound request is a relay upgrade"));
  await mf.ready;
  return { mf, seen };
}

/// Waits until the Worker has printed `count` lines containing `text`.
async function logged(seen, text, count = 1) {
  for (let waited = 0; waited < 2000; waited += 10) {
    const lines = seen.logs.filter((line) => line.includes(text));
    if (lines.length >= count) return lines;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`expected ${count} log line(s) containing ${JSON.stringify(text)}, got:\n${seen.logs.join("\n")}`);
}

/// Resolves with `promise`, or fails if it takes longer than `ms`.
async function within(ms, promise) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/// Accepts the upgrade. `play(socket, subscription)` runs once the REQ
/// arrives. `log` records what the gateway sent and whether it closed.
function accept(play, log = { frames: [], closed: false }) {
  const [client, server] = Object.values(new WebSocketPair());
  server.accept();
  server.addEventListener("message", (message) => {
    const frame = JSON.parse(message.data);
    log.frames.push(frame);
    if (frame[0] === "REQ") play(server, frame[1], frame[2]);
  });
  server.addEventListener("close", () => { log.closed = true; });
  return new Response(null, { status: 101, webSocket: client });
}

const note = (id) => ({ id, kind: 1, content: "synthetic" });
const send = (socket, ...frame) => socket.send(JSON.stringify(frame));

test("a read the relay finishes is complete and is cached", async (t) => {
  const log = { frames: [], closed: false };
  const { mf, seen } = await gateway(t, () => accept((socket, sub, sent) => {
    assert.deepEqual(sent, filter);
    send(socket, "EVENT", sub, note("a"));
    send(socket, "EVENT", sub, note("b"));
    send(socket, "EOSE", sub);
  }, log));

  const first = await mf.dispatchFetch(queryURL());
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), {
    events: [note("a"), note("b")], eose: true, complete: true, cached: false,
  });
  assert.equal(first.headers.get("cache-control"), "public, max-age=300, s-maxage=300");

  // The gateway ends the subscription and closes the connection it opened.
  assert.deepEqual(log.frames.map((frame) => frame[0]), ["REQ", "CLOSE"]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(log.closed, true);

  const second = await mf.dispatchFetch(queryURL());
  const body = await second.json();
  assert.equal(body.cached, true);
  assert.equal(body.complete, true);
  assert.deepEqual(body.events, [note("a"), note("b")]);
  assert.equal(seen.upgrades, 1);
});

test("a complete read is still answered when caching it fails", async (t) => {
  const { mf, seen } = await gateway(t, () => accept((socket, sub) => {
    send(socket, "EVENT", sub, note("a"));
    send(socket, "EOSE", sub);
  }), { bindings: { CACHE_WRITES_FAIL: "true" } });

  const response = await mf.dispatchFetch(queryURL());
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    events: [note("a")], eose: true, complete: true, cached: false,
  });
  await logged(seen, "query cache write failed: ");
});

test("a relay that never answers gives an incomplete read that is not cached", async (t) => {
  const { mf, seen } = await gateway(t, () => accept(() => {}));

  const first = await mf.dispatchFetch(queryURL());
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { events: [], eose: false, complete: false, cached: false });
  assert.equal(first.headers.get("cache-control"), "no-store");

  // Not stored: the same filter reads the relay again.
  const second = await mf.dispatchFetch(queryURL());
  assert.equal((await second.json()).cached, false);
  assert.equal(seen.upgrades, 2);
});

test("events followed by silence are returned as an incomplete read", async (t) => {
  const { mf, seen } = await gateway(t, () => accept((socket, sub) => {
    send(socket, "EVENT", sub, note("a"));
  }));

  const first = await mf.dispatchFetch(queryURL());
  assert.deepEqual(await first.json(), {
    events: [note("a")], eose: false, complete: false, cached: false,
  });
  assert.equal(first.headers.get("cache-control"), "no-store");
  await mf.dispatchFetch(queryURL());
  assert.equal(seen.upgrades, 2);
});

test("a subscription or connection the relay closes is an incomplete read", async (t) => {
  let mode = "closed-frame";
  const { mf, seen } = await gateway(t, () => accept((socket, sub) => {
    send(socket, "EVENT", sub, note("a"));
    if (mode === "closed-frame") send(socket, "CLOSED", sub, "rate-limited: slow down");
    else socket.close(1011, "going away");
  }));

  const closedFrame = await (await mf.dispatchFetch(queryURL())).json();
  assert.equal(closedFrame.complete, false);
  assert.deepEqual(closedFrame.events, [note("a")]);
  // Ended by the CLOSED frame, not by the idle timeout that follows the event.
  await logged(seen, "relay read: end=closed", 1);
  await logged(seen, "relay closed the subscription: prefix=rate-limited");

  mode = "socket-closed";
  const socketClosed = await (await mf.dispatchFetch(queryURL())).json();
  assert.equal(socketClosed.complete, false);
  assert.equal(socketClosed.eose, false);
  await logged(seen, "relay read: end=closed", 2);
});

test("an EOSE for another subscription does not complete this read", async (t) => {
  const { mf, seen } = await gateway(t, () => accept((socket, sub, sent) => {
    send(socket, "EOSE", "someone-else");
    // A notice that quotes the filter, as a relay rejecting it might.
    send(socket, "NOTICE", `error: invalid message: ${JSON.stringify(["REQ", sub, sent])}`);
  }));
  const body = await (await mf.dispatchFetch(queryURL())).json();
  assert.deepEqual(body, { events: [], eose: false, complete: false, cached: false });

  // The notice is logged by its prefix only; the filter it quotes is not.
  await logged(seen, "relay notice: prefix=error");
  assert.ok(!seen.logs.some((line) => line.includes(filter.authors[0])), seen.logs.join("\n"));
});

test("a relay that refuses the upgrade is retried, then reported as unavailable", async (t) => {
  // Not a 2xx: Miniflare turns a 2xx answer to an upgrade into a bare 500
  // before the Worker sees its status or headers.
  const { mf, seen } = await gateway(t, () => new Response("<html>not a websocket</html>", {
    status: 403, headers: { "Content-Type": "text/html", Server: "synthetic" },
  }));

  const response = await mf.dispatchFetch(queryURL());
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    error: "relay_unavailable", detail: "the relay did not accept the connection",
  });
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("retry-after"), "1");
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.equal(response.headers.get("access-control-expose-headers"), "Retry-After");
  assert.equal(seen.upgrades, 3);
  // Each refusal is logged with what the relay answered.
  for (const attempt of [1, 2, 3]) {
    await logged(seen,
      `relay refused websocket upgrade: attempt=${attempt} status=403 server=Some("synthetic") content_type=Some("text/html")`);
  }

  // Nothing was cached: the next request tries the relay again.
  await mf.dispatchFetch(queryURL());
  assert.equal(seen.upgrades, 6);
});

test("a relay that stalls the upgrade is given up on at the connect deadline", async (t) => {
  // Never answers the upgrade.
  const { mf, seen } = await gateway(t, () => new Promise(() => {}));

  const response = await within(6000, mf.dispatchFetch(queryURL()));
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error, "relay_unavailable");
  // 2 s for the first try, the rest of the 4 s for the second, none left for a third.
  assert.equal(seen.upgrades, 2);
  await logged(seen, "relay connect timed out: attempt=1 after_ms=2000");
  await logged(seen, "relay connect timed out: attempt=2");
});

test("an overdue retry backoff does not start another upgrade past the connect deadline", async (t) => {
  const { mf, seen } = await gateway(t, async () => {
    // Delay the retry backoff timer past the 4 s connect deadline.
    await mf.dispatchFetch("https://fixture/delay-timers?ms=4000");
    return new Response("busy", { status: 503 });
  });

  const response = await within(6000, mf.dispatchFetch(queryURL()));
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error, "relay_unavailable");
  assert.equal(seen.upgrades, 1);
});

test("an upgrade refused once succeeds on the retry", async (t) => {
  const { mf, seen } = await gateway(t, (attempt) => attempt === 1
    ? new Response("busy", { status: 503 })
    : accept((socket, sub) => {
      send(socket, "EVENT", sub, note("a"));
      send(socket, "EOSE", sub);
    }));

  const response = await mf.dispatchFetch(queryURL());
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    events: [note("a")], eose: true, complete: true, cached: false,
  });
  assert.equal(seen.upgrades, 2);
});

test("an upgrade that stalls once succeeds on the retry", async (t) => {
  const { mf, seen } = await gateway(t, (attempt) => attempt === 1
    ? new Promise(() => {})
    : accept((socket, sub) => {
      send(socket, "EVENT", sub, note("a"));
      send(socket, "EOSE", sub);
    }));

  // 2 s for the stalled first try, then the retry inside the 4 s deadline.
  const response = await within(4000, mf.dispatchFetch(queryURL()));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    events: [note("a")], eose: true, complete: true, cached: false,
  });
  assert.equal(seen.upgrades, 2);
  await logged(seen, "relay connect timed out: attempt=1 after_ms=2000");
});

test("a read leaves none of its waits running", async (t) => {
  const { mf } = await gateway(t, () => accept((socket, sub) => {
    for (let i = 0; i < 50; i++) send(socket, "EVENT", sub, note(`e${i}`));
    send(socket, "EOSE", sub);
  }));

  const body = await (await mf.dispatchFetch(queryURL())).json();
  assert.equal(body.events.length, 50);
  // Every frame started a wait that the next frame beat. The runtime allows a
  // limited number of active timers, so none of them may outlive its race.
  assert.deepEqual(await (await mf.dispatchFetch("https://fixture/timers")).json(), { live: 0 });
});

test("the waits a read cancels let go of the JS values they held", async (t) => {
  const { mf } = await gateway(t, () => accept((socket, sub) => {
    for (let i = 0; i < 200; i++) send(socket, "EVENT", sub, note(`e${i}`));
    send(socket, "EOSE", sub);
  }));
  const read = async (n) => {
    // A different author each time, so that no read is answered from the cache.
    const authors = [n.toString(16).padStart(64, "0")];
    const body = await (await mf.dispatchFetch(queryURL({ ...filter, authors, limit: 500 }))).json();
    assert.equal(body.events.length, 200);
  };
  const slots = async () => (await (await mf.dispatchFetch("https://fixture/externrefs")).json()).slots;

  await read(0);
  const afterFirstRead = await slots();
  for (let n = 1; n <= 5; n++) await read(n);
  // Every frame cancels the wait it raced. A cancelled wait whose promise is
  // never settled keeps two JS values for as long as the shared RelayPool
  // runs, so these five reads would leave about 2,000 behind. The table
  // grows in doubling steps, so a failure shows its new length, not that
  // count.
  assert.equal(await slots(), afterFirstRead);
});

test("a request whose wait gets no timer fails instead of hanging", async (t) => {
  const log = { frames: [], closed: false };
  const { mf, seen } = await gateway(t, async (attempt) => {
    // From the relay's answer on, the runtime refuses timers, as it does once
    // too many are active.
    await mf.dispatchFetch("https://fixture/refuse-timers");
    return attempt === 1 ? new Response("busy", { status: 503 }) : accept(() => {}, log);
  });

  // The wait before retrying the refused upgrade.
  let response = await within(3000, mf.dispatchFetch(queryURL()));
  assert.equal(response.status, 500);
  assert.equal(seen.upgrades, 1);

  // The wait for a frame after the REQ.
  await mf.dispatchFetch("https://fixture/allow-timers");
  response = await within(3000, mf.dispatchFetch(queryURL()));
  assert.equal(response.status, 500);
  assert.equal(seen.upgrades, 2);
  assert.deepEqual(log.frames.map((frame) => frame[0]), ["REQ"]);
  // The failed read still closed its connection.
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(log.closed, true);
});

test("queries arriving together each get their own complete read", async (t) => {
  const { mf, seen } = await gateway(t, () => accept((socket, sub, sent) => {
    setTimeout(() => {
      send(socket, "EVENT", sub, note(sent.authors[0].slice(0, 2)));
      send(socket, "EOSE", sub);
    }, 50);
  }));

  const authors = ["01", "02", "03", "04"].map((byte) => byte.repeat(32));
  const bodies = await Promise.all(authors.map(async (author) => {
    const response = await mf.dispatchFetch(queryURL({ ...filter, authors: [author] }));
    assert.equal(response.status, 200);
    return response.json();
  }));
  assert.deepEqual(bodies.map((body) => body.events[0].id), ["01", "02", "03", "04"]);
  assert.ok(bodies.every((body) => body.complete));
  assert.equal(seen.upgrades, 4);
});

// TODO(#17): remove together with `PoolReply::Events` in src/router.rs.
test("a read from a RelayPool of the previous version is served as incomplete", async (t) => {
  const { mf, seen } = await gateway(t, () => accept(() => {}), { relayPool: "PreviousRelayPool" });

  const first = await mf.dispatchFetch(queryURL());
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), {
    events: [note("a")], eose: false, complete: false, cached: false,
  });
  assert.equal(first.headers.get("cache-control"), "no-store");
  assert.equal((await (await mf.dispatchFetch(queryURL())).json()).cached, false);
  assert.equal(seen.upgrades, 0);
});

test("a read whose end this version does not know is served as incomplete", async (t) => {
  const { mf, seen } = await gateway(t, () => accept(() => {}), { relayPool: "LaterRelayPool" });

  const first = await mf.dispatchFetch(queryURL());
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), {
    events: [note("a")], eose: false, complete: false, cached: false,
  });
  assert.equal(first.headers.get("cache-control"), "no-store");
  assert.equal(seen.upgrades, 0);
});

test("the RelayPool answers /query in the form routers already running read", async (t) => {
  const { mf } = await gateway(t, () => accept((socket, sub) => {
    send(socket, "EVENT", sub, note("a"));
    send(socket, "EOSE", sub);
  }));

  const pools = await mf.getDurableObjectNamespace("RELAY_POOL");
  const response = await pools.get(pools.idFromName("default")).fetch("http://do/query", {
    method: "POST",
    body: JSON.stringify(filter),
  });
  // Routers already running read this shape; changing it breaks them for
  // as long as a deploy takes to reach every router.
  assert.deepEqual(await response.json(), { events: [note("a")], end: "eose" });
});

test("a relay that sends exactly the event limit and then EOSE answered completely", async (t) => {
  const limited = { kinds: [1], limit: 500 };
  const { mf } = await gateway(t, () => accept((socket, sub) => {
    for (let i = 0; i < 500; i++) send(socket, "EVENT", sub, note(`e${i}`));
    send(socket, "EOSE", sub);
  }));
  const res = await mf.dispatchFetch(queryURL(limited));
  const body = await res.json();
  assert.equal(body.events.length, 500);
  assert.equal(body.complete, true);
  assert.equal(res.headers.get("cache-control"), "public, max-age=300, s-maxage=300");
});

test("a relay that sends more than the event limit gives an incomplete read of the limit", async (t) => {
  const { mf } = await gateway(t, () => accept((socket, sub) => {
    for (let i = 0; i < 501; i++) send(socket, "EVENT", sub, note(`e${i}`));
    send(socket, "EOSE", sub);
  }));
  const res = await mf.dispatchFetch(queryURL({ kinds: [1], limit: 1000 }));
  const body = await res.json();
  assert.equal(body.events.length, 500);
  assert.equal(body.complete, false);
  assert.equal(res.headers.get("cache-control"), "no-store");
});

test("a publish the relay never answers gives up after its 3 s wait and closes the socket", async (t) => {
  const log = { frames: [], closed: false };
  const { mf } = await gateway(t, () => {
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    // Takes the EVENT, then only sends a NOTICE: no OK ever comes.
    server.addEventListener("message", (message) => {
      log.frames.push(JSON.parse(message.data));
      send(server, "NOTICE", "error: could not parse");
    });
    server.addEventListener("close", () => { log.closed = true; });
    return new Response(null, { status: 101, webSocket: client });
  });

  const pools = await mf.getDurableObjectNamespace("RELAY_POOL");
  const response = await within(5000, pools.get(pools.idFromName("default")).fetch("http://do/publish", {
    method: "POST",
    body: JSON.stringify(note("pub-2")),
  }));
  assert.deepEqual(await response.json(), { ok: false });
  assert.deepEqual(log.frames.map((frame) => frame[0]), ["EVENT"]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(log.closed, true);
});

test("publishing closes the relay WebSocket after receiving OK", async (t) => {
  const log = { frames: [], closed: false };
  const { mf } = await gateway(t, () => {
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    server.addEventListener("message", (message) => {
      const frame = JSON.parse(message.data);
      log.frames.push(frame);
      if (frame[0] === "EVENT") send(server, "OK", frame[1].id, true, "");
    });
    server.addEventListener("close", () => { log.closed = true; });
    return new Response(null, { status: 101, webSocket: client });
  });

  const ns = await mf.getDurableObjectNamespace("RELAY_POOL");
  const stub = ns.get(ns.idFromName("default"));
  const res = await stub.fetch("http://do/publish", {
    method: "POST",
    body: JSON.stringify(note("pub-1")),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.deepEqual(log.frames.map((frame) => frame[0]), ["EVENT"]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(log.closed, true);
});
