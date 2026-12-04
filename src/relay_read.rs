// ABOUTME: Rules for reading one subscription from a relay, free of Worker APIs
// ABOUTME: Decides when a read ends and whether what was collected is the whole answer

use serde::{Deserialize, Serialize};

/// Most events one read collects.
pub const EVENT_LIMIT: usize = 500;
/// Longest a read may run.
pub const MAX_TIMEOUT_MS: f64 = 5000.0;
/// Longest gap after an event before the read stops waiting for more.
pub const IDLE_TIMEOUT_MS: f64 = 300.0;
/// Longest wait for the first event.
pub const EMPTY_TIMEOUT_MS: f64 = 1000.0;
/// Longest single wait, so the timeouts are re-checked at least this often.
const POLL_MS: f64 = 500.0;

/// Why a read stopped.
///
/// Only [`ReadEnd::Eose`] means the relay said it had sent every stored event
/// matching the filter. Every other end leaves open that events are missing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReadEnd {
    /// The relay sent EOSE for the subscription.
    Eose,
    /// No event arrived within [`EMPTY_TIMEOUT_MS`].
    EmptyTimeout,
    /// Events arrived, then nothing for [`IDLE_TIMEOUT_MS`].
    IdleTimeout,
    /// The read ran for [`MAX_TIMEOUT_MS`].
    MaxTimeout,
    /// More than [`EVENT_LIMIT`] events arrived before EOSE.
    Limit,
    /// The relay closed the subscription or the connection.
    Closed,
    /// An end this version does not know: a RelayPool running a later version
    /// can report one while a deploy rolls out. Never complete.
    #[serde(other)]
    Unknown,
}

impl ReadEnd {
    pub fn is_complete(self) -> bool {
        self == ReadEnd::Eose
    }

    pub fn as_str(self) -> &'static str {
        match self {
            ReadEnd::Eose => "eose",
            ReadEnd::EmptyTimeout => "empty_timeout",
            ReadEnd::IdleTimeout => "idle_timeout",
            ReadEnd::MaxTimeout => "max_timeout",
            ReadEnd::Limit => "limit",
            ReadEnd::Closed => "closed",
            ReadEnd::Unknown => "unknown",
        }
    }
}

/// What one read of the relay produced: the Durable Object's answer to `/query`.
#[derive(Debug, Serialize, Deserialize)]
pub struct RelayRead {
    pub events: Vec<serde_json::Value>,
    pub end: ReadEnd,
}

/// A relay frame, as far as a read cares.
#[derive(Debug, PartialEq)]
pub enum Frame {
    Event(serde_json::Value),
    Eose,
    /// The relay ended the subscription with CLOSED, giving this message.
    Closed(String),
    /// A NOTICE from the relay, with its message.
    Notice(String),
    /// A frame for another subscription, or anything unreadable.
    Other,
}

/// Reads a relay frame for subscription `sub_id`.
///
/// EVENT, EOSE and CLOSED count only when they name `sub_id`. An EOSE that is
/// not this subscription's says nothing about whether this read is complete.
pub fn classify_frame(text: &str, sub_id: &str) -> Frame {
    let Ok(parsed) = serde_json::from_str::<Vec<serde_json::Value>>(text) else {
        return Frame::Other;
    };
    let message = |index: usize| {
        parsed
            .get(index)
            .and_then(|value| value.as_str())
            .unwrap_or_default()
            .to_string()
    };
    // A NOTICE names no subscription.
    if parsed.first().and_then(|kind| kind.as_str()) == Some("NOTICE") {
        return Frame::Notice(message(1));
    }
    if parsed.len() < 2 || parsed[1].as_str() != Some(sub_id) {
        return Frame::Other;
    }
    match parsed[0].as_str() {
        Some("EVENT") if parsed.len() >= 3 => Frame::Event(parsed[2].clone()),
        Some("EOSE") => Frame::Eose,
        Some("CLOSED") => Frame::Closed(message(2)),
        _ => Frame::Other,
    }
}

/// Machine-readable prefixes the protocol defines for relay messages: NIP-01's
/// standard set, `unsupported` from its examples, and NIP-42's `auth-required`.
const KNOWN_PREFIXES: [&str; 10] = [
    "duplicate",
    "pow",
    "blocked",
    "rate-limited",
    "invalid",
    "restricted",
    "mute",
    "error",
    "unsupported",
    "auth-required",
];

/// The machine-readable prefix of a relay message, such as `rate-limited` in
/// `rate-limited: slow down`, when it is one the protocol defines.
///
/// Only such a prefix is logged. The rest of a message, or a prefix a relay
/// made up, can quote the filter, which can name people.
pub fn reason_prefix(message: &str) -> Option<&'static str> {
    let (prefix, _) = message.split_once(':')?;
    KNOWN_PREFIXES.into_iter().find(|known| *known == prefix)
}

/// The reason to stop before waiting for another frame, if there is one.
///
/// - `elapsed_ms`: time since the REQ was sent.
/// - `since_last_event_ms`: time since the last event, or since the REQ when
///   there has been none.
pub fn end_before_wait(
    elapsed_ms: f64,
    since_last_event_ms: f64,
    event_count: usize,
) -> Option<ReadEnd> {
    if elapsed_ms > MAX_TIMEOUT_MS {
        return Some(ReadEnd::MaxTimeout);
    }
    if event_count == 0 {
        if elapsed_ms >= EMPTY_TIMEOUT_MS {
            return Some(ReadEnd::EmptyTimeout);
        }
        return None;
    }
    // At, not past: a wait set for the idle timeout can wake with exactly that
    // much time passed, because the production clock does not move while code
    // runs, and waiting again would double the timeout.
    if since_last_event_ms >= IDLE_TIMEOUT_MS {
        return Some(ReadEnd::IdleTimeout);
    }
    // One event past the limit, not at it: a relay that sends exactly
    // EVENT_LIMIT events and then EOSE answered completely, and the EOSE is
    // only seen if the read waits for one more frame.
    if event_count > EVENT_LIMIT {
        return Some(ReadEnd::Limit);
    }
    if elapsed_ms >= MAX_TIMEOUT_MS {
        return Some(ReadEnd::MaxTimeout);
    }
    None
}

/// How long to wait for the next frame before checking the timeouts again.
/// Call only after [`end_before_wait`] returned `None`, with the same values.
pub fn wait_ms(elapsed_ms: f64, since_last_event_ms: f64, event_count: usize) -> u32 {
    let remaining = if event_count == 0 {
        EMPTY_TIMEOUT_MS - elapsed_ms
    } else {
        (IDLE_TIMEOUT_MS - since_last_event_ms).min(MAX_TIMEOUT_MS - elapsed_ms)
    };
    remaining.clamp(1.0, POLL_MS) as u32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_eose_is_a_complete_read() {
        assert!(ReadEnd::Eose.is_complete());
        for end in [
            ReadEnd::EmptyTimeout,
            ReadEnd::IdleTimeout,
            ReadEnd::MaxTimeout,
            ReadEnd::Limit,
            ReadEnd::Closed,
            ReadEnd::Unknown,
        ] {
            assert!(!end.is_complete(), "{end:?}");
        }
    }

    #[test]
    fn read_end_serializes_as_its_log_name() {
        for end in [
            ReadEnd::Eose,
            ReadEnd::EmptyTimeout,
            ReadEnd::IdleTimeout,
            ReadEnd::MaxTimeout,
            ReadEnd::Limit,
            ReadEnd::Closed,
            ReadEnd::Unknown,
        ] {
            assert_eq!(
                serde_json::to_string(&end).unwrap(),
                format!("\"{}\"", end.as_str())
            );
        }
        let read: RelayRead =
            serde_json::from_str(r#"{"events":[{"id":"a"}],"end":"idle_timeout"}"#).unwrap();
        assert_eq!(read.end, ReadEnd::IdleTimeout);
        assert_eq!(read.events.len(), 1);
    }

    #[test]
    fn an_end_this_version_does_not_know_is_read_as_unknown() {
        let read: RelayRead =
            serde_json::from_str(r#"{"events":[],"end":"some_later_end"}"#).unwrap();
        assert_eq!(read.end, ReadEnd::Unknown);
        assert!(!read.end.is_complete());
    }

    #[test]
    fn frames_for_this_subscription_are_recognised() {
        assert_eq!(
            classify_frame(r#"["EVENT","q1",{"id":"a"}]"#, "q1"),
            Frame::Event(serde_json::json!({"id": "a"}))
        );
        assert_eq!(classify_frame(r#"["EOSE","q1"]"#, "q1"), Frame::Eose);
        assert_eq!(
            classify_frame(r#"["CLOSED","q1","rate-limited: slow down"]"#, "q1"),
            Frame::Closed("rate-limited: slow down".into())
        );
        assert_eq!(
            classify_frame(r#"["CLOSED","q1"]"#, "q1"),
            Frame::Closed(String::new())
        );
    }

    #[test]
    fn frames_for_another_subscription_do_not_end_the_read() {
        assert_eq!(classify_frame(r#"["EOSE","other"]"#, "q1"), Frame::Other);
        assert_eq!(
            classify_frame(r#"["EVENT","other",{"id":"a"}]"#, "q1"),
            Frame::Other
        );
        assert_eq!(
            classify_frame(r#"["CLOSED","other","x"]"#, "q1"),
            Frame::Other
        );
    }

    #[test]
    fn notices_are_recognised_and_unreadable_frames_are_ignored() {
        assert_eq!(
            classify_frame(r#"["NOTICE","slow down"]"#, "q1"),
            Frame::Notice("slow down".into())
        );
        assert_eq!(
            classify_frame(r#"["NOTICE"]"#, "q1"),
            Frame::Notice(String::new())
        );
        assert_eq!(classify_frame(r#"["EVENT","q1"]"#, "q1"), Frame::Other);
        assert_eq!(classify_frame(r#"["EOSE"]"#, "q1"), Frame::Other);
        assert_eq!(classify_frame("not json", "q1"), Frame::Other);
        assert_eq!(classify_frame(r#"{"EOSE":"q1"}"#, "q1"), Frame::Other);
    }

    #[test]
    fn only_a_prefix_the_protocol_defines_is_taken_from_a_relay_message() {
        assert_eq!(
            reason_prefix("rate-limited: slow down"),
            Some("rate-limited")
        );
        assert_eq!(
            reason_prefix(r#"error: invalid message: ["REQ","q1",{"authors":["ab"]}]"#),
            Some("error")
        );
        assert_eq!(
            reason_prefix("auth-required: sign in"),
            Some("auth-required")
        );
        assert_eq!(
            reason_prefix("unsupported: filter contains unknown elements"),
            Some("unsupported")
        );
        // Any other word before a colon can be something the client asked for.
        assert_eq!(reason_prefix("alice: no results"), None);
        assert_eq!(reason_prefix("slow down"), None);
        assert_eq!(reason_prefix(""), None);
        assert_eq!(reason_prefix(": nothing before"), None);
        assert_eq!(reason_prefix("invalid filter: {}"), None);
        assert_eq!(reason_prefix("Error: capitalised"), None);
    }

    #[test]
    fn a_read_with_no_frames_ends_on_the_empty_timeout() {
        assert_eq!(end_before_wait(0.0, 0.0, 0), None);
        assert_eq!(end_before_wait(999.0, 999.0, 0), None);
        assert_eq!(
            end_before_wait(1000.0, 1000.0, 0),
            Some(ReadEnd::EmptyTimeout)
        );
    }

    #[test]
    fn a_read_with_events_ends_when_they_stop_arriving() {
        assert_eq!(end_before_wait(1500.0, 299.0, 3), None);
        assert_eq!(
            end_before_wait(1500.0, 300.0, 3),
            Some(ReadEnd::IdleTimeout)
        );
        assert_eq!(
            end_before_wait(1500.0, 301.0, 3),
            Some(ReadEnd::IdleTimeout)
        );
        // Past the empty timeout, but events are flowing.
        assert_eq!(end_before_wait(2000.0, 10.0, 1), None);
    }

    #[test]
    fn a_read_that_goes_quiet_ends_one_idle_timeout_after_the_last_event() {
        // The production clock advances only between I/O events, so a wait of
        // `n` ms wakes with exactly `n` ms passed.
        let last_event = 120.0;
        let mut now = last_event;
        while end_before_wait(now, now - last_event, 3).is_none() {
            now += f64::from(wait_ms(now, now - last_event, 3));
        }
        assert_eq!(
            end_before_wait(now, now - last_event, 3),
            Some(ReadEnd::IdleTimeout)
        );
        assert_eq!(now - last_event, IDLE_TIMEOUT_MS);
    }

    #[test]
    fn a_read_ends_at_the_event_limit_and_at_the_overall_deadline() {
        assert_eq!(end_before_wait(100.0, 1.0, EVENT_LIMIT), None);
        assert_eq!(
            end_before_wait(100.0, 1.0, EVENT_LIMIT + 1),
            Some(ReadEnd::Limit)
        );
        assert_eq!(end_before_wait(5000.0, 1.0, 10), Some(ReadEnd::MaxTimeout));
        assert_eq!(end_before_wait(5001.0, 1.0, 10), Some(ReadEnd::MaxTimeout));
        assert_eq!(
            end_before_wait(5001.0, 5001.0, 0),
            Some(ReadEnd::MaxTimeout)
        );
    }

    #[test]
    fn waits_are_bounded_by_the_timeout_that_applies() {
        assert_eq!(wait_ms(0.0, 0.0, 0), 500);
        assert_eq!(wait_ms(800.0, 800.0, 0), 200);
        assert_eq!(wait_ms(100.0, 0.0, 2), 300);
        // Only what is left of the idle timeout since the last event.
        assert_eq!(wait_ms(400.0, 200.0, 2), 100);
        assert_eq!(wait_ms(4900.0, 0.0, 2), 100);
        // Never zero: a zero wait would spin without yielding.
        assert_eq!(wait_ms(999.9, 999.9, 0), 1);
        assert_eq!(wait_ms(1500.0, 299.9, 2), 1);
    }
}
