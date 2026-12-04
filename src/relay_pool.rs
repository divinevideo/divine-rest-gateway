// ABOUTME: Durable Object that maintains persistent websocket connections to Nostr relay
// ABOUTME: Handles query execution, request coalescing, and connection management

use crate::relay_read::{
    classify_frame, end_before_wait, reason_prefix, wait_ms, Frame, ReadEnd, RelayRead,
    EVENT_LIMIT,
};
use futures_util::StreamExt;
use serde::Deserialize;
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::JsFuture;
use worker::*;

/// Times the WebSocket upgrade is tried before the relay counts as unavailable.
const CONNECT_ATTEMPTS: u32 = 3;
/// Longest one upgrade attempt may take before it is abandoned.
const CONNECT_ATTEMPT_TIMEOUT_MS: f64 = 2000.0;
/// Longest all upgrade attempts may take together, waits between them included.
const CONNECT_TIMEOUT_MS: f64 = 4000.0;

/// Closes an accepted outbound WebSocket on every exit path, including early `?` returns.
struct CloseOnDrop<'a>(&'a WebSocket);

impl Drop for CloseOnDrop<'_> {
    fn drop(&mut self) {
        let _ = self.0.close(Some(1000), Some("done"));
    }
}

/// A wait of some milliseconds. Dropping it clears its timer, so a wait that
/// lost a race stops counting against the runtime's limit on active timers;
/// every frame a read receives starts one.
struct Sleep {
    done: JsFuture,
    timer: JsValue,
    resolve: js_sys::Function,
}

impl Sleep {
    /// Starts the timer, or fails when the runtime refuses one, rather than
    /// returning a wait that never ends.
    fn start(ms: u32) -> Result<Self> {
        let set_timeout: js_sys::Function =
            js_sys::Reflect::get(&js_sys::global(), &JsValue::from_str("setTimeout"))?
                .dyn_into()?;
        let mut timer = Ok(JsValue::UNDEFINED);
        let mut resolve_fn = None;
        let done = js_sys::Promise::new(&mut |resolve, _| {
            timer = set_timeout.call2(&JsValue::NULL, &resolve, &JsValue::from(ms));
            resolve_fn = Some(resolve);
        });
        let timer = timer?;
        let resolve = resolve_fn.ok_or_else(|| Error::from("Promise executor did not run"))?;
        Ok(Self {
            done: JsFuture::from(done),
            timer,
            resolve,
        })
    }
}

impl std::future::Future for Sleep {
    type Output = ();

    fn poll(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<()> {
        std::pin::Pin::new(&mut self.done).poll(cx).map(|_| ())
    }
}

impl Drop for Sleep {
    fn drop(&mut self) {
        // Clearing a timer that already fired does nothing.
        if let Ok(clear_timeout) =
            js_sys::Reflect::get(&js_sys::global(), &JsValue::from_str("clearTimeout"))
                .and_then(|clear| clear.dyn_into::<js_sys::Function>())
        {
            let _ = clear_timeout.call1(&JsValue::NULL, &self.timer);
        }
        // Settle the promise so JsFuture releases its Rc callback cycle on
        // cancelled waits; resolving an already-settled promise is a no-op.
        let _ = self.resolve.call0(&JsValue::NULL);
    }
}

#[durable_object]
pub struct RelayPool {
    state: State,
    env: Env,
    relay_url: Option<String>,
}

impl DurableObject for RelayPool {
    fn new(state: State, env: Env) -> Self {
        Self {
            state,
            env,
            relay_url: None,
        }
    }

    async fn fetch(&self, req: Request) -> Result<Response> {
        let url = req.url()?;
        let path = url.path();

        match path {
            "/query" => self.handle_query(req).await,
            "/publish" => self.handle_publish(req).await,
            "/verify" => self.handle_verify(req).await,
            _ => Response::error("not found", 404),
        }
    }
}

impl RelayPool {
    fn get_relay_url(&self) -> String {
        self.relay_url
            .clone()
            .or_else(|| self.env.var("RELAY_URL").ok().map(|v| v.to_string()))
            .unwrap_or_else(|| "wss://relay.damus.io".to_string())
    }

    async fn handle_query(&self, mut req: Request) -> Result<Response> {
        // Get raw filter string - pass directly to relay without parsing
        let filter_str = req.text().await?;
        match self.query_relay_raw(&filter_str).await? {
            Some(read) => Response::from_json(&read),
            None => Ok(
                Response::from_json(&serde_json::json!({ "error": "relay_unavailable" }))?
                    .with_status(503),
            ),
        }
    }

    async fn handle_publish(&self, mut req: Request) -> Result<Response> {
        let event: serde_json::Value = req.json().await?;
        let success = self.publish_to_relay(&event).await?;
        Response::from_json(&serde_json::json!({ "ok": success }))
    }

    async fn handle_verify(&self, mut req: Request) -> Result<Response> {
        let body: VerifyRequest = req.json().await?;
        let found = self.verify_event(&body.event_id).await?;
        Response::from_json(&serde_json::json!({ "found": found }))
    }

    /// Opens a WebSocket to the relay, or returns `None` when the relay did
    /// not accept the upgrade after [`CONNECT_ATTEMPTS`] tries or within
    /// [`CONNECT_TIMEOUT_MS`].
    ///
    /// The upgrade is a plain fetch so that a refusal can be logged with the
    /// status the relay answered; `WebSocket::connect` reports only that the
    /// server did not accept.
    async fn connect(&self) -> Result<Option<WebSocket>> {
        let relay_url = self.get_relay_url();
        let mut url: Url = relay_url.parse().map_err(|_| "Invalid relay URL")?;
        let scheme = match url.scheme() {
            "ws" => "http",
            "wss" => "https",
            other => other,
        }
        .to_string();
        url.set_scheme(&scheme).map_err(|_| "Invalid relay URL")?;

        let deadline = js_sys::Date::now() + CONNECT_TIMEOUT_MS;
        for attempt in 1..=CONNECT_ATTEMPTS {
            let remaining_ms = deadline - js_sys::Date::now();
            if remaining_ms <= 0.0 {
                break;
            }
            let mut req = Request::new(url.as_str(), Method::Get)?;
            req.headers_mut()?.set("upgrade", "websocket")?;
            // A stalled upgrade is abandoned, so a relay that hangs costs one
            // bounded wait instead of one unbounded wait per attempt.
            let budget_ms = CONNECT_ATTEMPT_TIMEOUT_MS.min(remaining_ms);
            let controller = AbortController::default();
            let signal = controller.signal();
            let fetch = Fetch::Request(req);
            let upgrade = Box::pin(fetch.send_with_signal(&signal));
            match futures_util::future::select(upgrade, Sleep::start(budget_ms as u32)?).await {
                futures_util::future::Either::Left((Ok(res), _)) => {
                    let status = res.status_code();
                    let server = res.headers().get("server").ok().flatten();
                    let content_type = res.headers().get("content-type").ok().flatten();
                    let cf_ray = res.headers().get("cf-ray").ok().flatten();
                    if let Some(ws) = res.websocket() {
                        return Ok(Some(ws));
                    }
                    console_log!(
                        "relay refused websocket upgrade: attempt={} status={} server={:?} content_type={:?} cf_ray={:?}",
                        attempt,
                        status,
                        server,
                        content_type,
                        cf_ray
                    );
                }
                futures_util::future::Either::Left((Err(e), _)) => {
                    console_log!("relay connect failed: attempt={} error={}", attempt, e);
                }
                futures_util::future::Either::Right(_) => {
                    controller.abort();
                    console_log!(
                        "relay connect timed out: attempt={} after_ms={}",
                        attempt,
                        budget_ms as u64
                    );
                }
            }
            if attempt < CONNECT_ATTEMPTS {
                // 150 ms, then 400 ms, plus small jitter so concurrent refusals
                // do not retry in lockstep.
                let base_ms = 150 + (attempt - 1) * 250;
                let jitter_ms = (js_sys::Math::random() * 50.0) as u32;
                let wait_ms = base_ms + jitter_ms;
                // No attempt starts once the connect deadline would have passed.
                if js_sys::Date::now() + f64::from(wait_ms) >= deadline {
                    break;
                }
                Sleep::start(wait_ms)?.await;
            }
        }
        Ok(None)
    }

    /// Query relay with raw filter string - NO PARSING, preserves ALL fields.
    ///
    /// Returns what was collected and why the read ended, or `None` when the
    /// relay could not be reached.
    async fn query_relay_raw(&self, filter_json: &str) -> Result<Option<RelayRead>> {
        let connect_start = js_sys::Date::now();
        let Some(ws) = self.connect().await? else {
            return Ok(None);
        };
        let _close = CloseOnDrop(&ws);
        ws.accept()?;

        // Create event stream
        let mut event_stream = ws.events()?;

        // Generate subscription ID
        let sub_id = format!("q{}", js_sys::Date::now() as u64);

        // Send REQ message - embed raw filter string directly into JSON array
        let req_msg = format!(r#"["REQ","{}",{}]"#, sub_id, filter_json);
        ws.send_with_str(&req_msg)?;

        let mut events = Vec::new();
        let start = js_sys::Date::now();
        let mut last_event_time = start;

        // Collect events until the relay says it is done, or a limit ends the read
        let end = loop {
            let now = js_sys::Date::now();
            let elapsed = now - start;
            if let Some(end) = end_before_wait(elapsed, now - last_event_time, events.len()) {
                break end;
            }

            // Race between next message and timeout
            let next_msg = event_stream.next();
            let timeout = Sleep::start(wait_ms(elapsed, now - last_event_time, events.len()))?;
            let result = futures_util::future::select(Box::pin(next_msg), timeout).await;

            match result {
                futures_util::future::Either::Left((msg_result, _)) => match msg_result {
                    Some(Ok(WebsocketEvent::Message(msg))) => {
                        let Some(text) = msg.text() else { continue };
                        match classify_frame(&text, &sub_id) {
                            Frame::Event(event) => {
                                events.push(event);
                                last_event_time = js_sys::Date::now();
                            }
                            Frame::Eose => break ReadEnd::Eose,
                            Frame::Closed(message) => {
                                console_log!(
                                    "relay closed the subscription: prefix={}",
                                    reason_prefix(&message).unwrap_or("other")
                                );
                                break ReadEnd::Closed;
                            }
                            Frame::Notice(message) => {
                                console_log!(
                                    "relay notice: prefix={}",
                                    reason_prefix(&message).unwrap_or("other")
                                );
                            }
                            Frame::Other => {}
                        }
                    }
                    Some(Ok(WebsocketEvent::Close(_))) | Some(Err(_)) | None => {
                        break ReadEnd::Closed
                    }
                },
                futures_util::future::Either::Right((_, _)) => {
                    // Timeout - continue loop to re-check timeouts
                    continue;
                }
            }
        };

        // The read waits for one frame past the limit; keep only the limit.
        events.truncate(EVENT_LIMIT);

        // End the subscription and the connection. A socket left open stays
        // open on the relay until one side times it out.
        let close_msg = serde_json::json!(["CLOSE", sub_id]);
        let _ = ws.send_with_str(&close_msg.to_string());
        drop(event_stream);
        drop(_close);

        // The filter is not logged: it can name people.
        console_log!(
            "relay read: end={} events={} connect_ms={} read_ms={}",
            end.as_str(),
            events.len(),
            (start - connect_start) as u64,
            (js_sys::Date::now() - start) as u64
        );

        Ok(Some(RelayRead { events, end }))
    }

    async fn publish_to_relay(&self, event: &serde_json::Value) -> Result<bool> {
        let Some(ws) = self.connect().await? else {
            return Err("relay did not accept the connection".into());
        };
        let _close = CloseOnDrop(&ws);
        ws.accept()?;

        let mut event_stream = ws.events()?;

        // Send EVENT message
        let event_msg = serde_json::json!(["EVENT", event]);
        ws.send_with_str(&event_msg.to_string())?;

        // Wait for OK response
        let start = js_sys::Date::now();
        let timeout_ms = 3000.0;

        loop {
            let remaining_ms = timeout_ms - (js_sys::Date::now() - start);
            if remaining_ms <= 0.0 {
                return Ok(false);
            }

            // Raced against the time left, so a relay that never answers OK
            // cannot hold the publish, and its socket, open.
            let next = Box::pin(event_stream.next());
            let frame = match futures_util::future::select(next, Sleep::start(remaining_ms as u32)?)
                .await
            {
                futures_util::future::Either::Left((frame, _)) => frame,
                futures_util::future::Either::Right(_) => return Ok(false),
            };
            match frame {
                Some(Ok(WebsocketEvent::Message(msg))) => {
                    if let Some(text) = msg.text() {
                        if let Ok(parsed) = serde_json::from_str::<Vec<serde_json::Value>>(&text) {
                            if parsed.get(0).and_then(|v| v.as_str()) == Some("OK") {
                                let accepted = parsed.get(2).and_then(|v| v.as_bool()).unwrap_or(false);
                                return Ok(accepted);
                            }
                        }
                    }
                }
                Some(Ok(WebsocketEvent::Close(_))) | Some(Err(_)) | None => return Ok(false),
            }
        }
    }

    async fn verify_event(&self, event_id: &str) -> Result<bool> {
        let filter = format!(r#"{{"ids":["{}"],"limit":1}}"#, event_id);
        let Some(read) = self.query_relay_raw(&filter).await? else {
            return Err("relay did not accept the connection".into());
        };
        Ok(!read.events.is_empty())
    }
}

#[derive(Deserialize)]
struct VerifyRequest {
    event_id: String,
}
