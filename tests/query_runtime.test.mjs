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

/// Starts the gateway. `relay(attempt)` answers each WebSocket upgrade.
async function gateway(t, relay) {
  const seen = { upgrades: 0 };
  const mf = new Miniflare({
    modules: true,
    scriptPath: "tests/short_links_fixture.mjs",
    modulesRules: [
      { type: "ESModule", include: ["**/*.js"], fallthrough: true },
      { type: "CompiledWasm", include: ["**/*.wasm"] },
    ],
    compatibilityDate: "2024-01-01",
    compatibilityFlags: ["nodejs_compat"],
    cf: false,
    bindings: { RELAY_URL: "wss://relay.test" },
    kvNamespaces: ["REST_GATEWAY_CACHE"],
    durableObjects: {
      RELAY_POOL: "RelayPool",
      SHORT_LINK_LIMITER: { className: "TestLimiter", useSQLite: true },
    },
    outboundService(request) {
      seen.upgrades++;
      assert.equal(request.url, "https://relay.test/");
      assert.equal(request.headers.get("upgrade"), "websocket");
      return relay(seen.upgrades);
    },
  });
  t.after(() => mf.dispose());
  await mf.ready;
  return { mf, seen };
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
  const { mf } = await gateway(t, () => accept((socket, sub) => {
    send(socket, "EVENT", sub, note("a"));
    if (mode === "closed-frame") send(socket, "CLOSED", sub, "rate-limited: slow down");
    else socket.close(1011, "going away");
  }));

  const closedFrame = await (await mf.dispatchFetch(queryURL())).json();
  assert.equal(closedFrame.complete, false);
  assert.deepEqual(closedFrame.events, [note("a")]);

  mode = "socket-closed";
  const socketClosed = await (await mf.dispatchFetch(queryURL())).json();
  assert.equal(socketClosed.complete, false);
  assert.equal(socketClosed.eose, false);
});

test("an EOSE for another subscription does not complete this read", async (t) => {
  const { mf } = await gateway(t, () => accept((socket) => {
    send(socket, "EOSE", "someone-else");
    send(socket, "NOTICE", "unrelated");
  }));
  const body = await (await mf.dispatchFetch(queryURL())).json();
  assert.deepEqual(body, { events: [], eose: false, complete: false, cached: false });
});

test("a relay that refuses the upgrade is retried, then reported as unavailable", async (t) => {
  const { mf, seen } = await gateway(t, () => new Response("<html>not a websocket</html>", {
    status: 200, headers: { "Content-Type": "text/html", Server: "synthetic" },
  }));

  const response = await mf.dispatchFetch(queryURL());
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    error: "relay_unavailable", detail: "the relay did not accept the connection",
  });
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("retry-after"), "1");
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.equal(seen.upgrades, 3);

  // Nothing was cached: the next request tries the relay again.
  await mf.dispatchFetch(queryURL());
  assert.equal(seen.upgrades, 6);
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
