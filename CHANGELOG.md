# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

### Added

- **Short-link creation**: `POST /api/links` creates short links for Divine video and profile URLs through the link shortener without login or signature, limited to 120 per minute and 300 per UTC day per IPv4 address or IPv6 /64, and 1,000 per UTC day across the service. Off unless `SHORT_LINK_CREATION_ENABLED` is `true`, which is the committed value.
- `SHORT_LINK_LIMITER` SQLite Durable Object (migration `v2`) and the `SHORT_LINK_CREATION_TOKEN` secret
- CI checks that run unit and offline deployment tests, compile the optional HTTP harness, dry-build the Worker and run isolated Wasm/SQLite creation tests
- Opt-in production deployment after checks on main, with a main-only manual replay, serialized activation, active-version and health verification, and a deployment/rollback runbook

### Fixed

- `/query`, `/profile/{pubkey}` and `/event/{id}` reported `eose: true` and `complete: true` for every fresh read, including one that a timeout, the 500-event limit or a closed connection ended early, and cached that partial result as the full answer. The flags are now `true` only when the relay sent EOSE. An incomplete read is returned with `Cache-Control: no-store` and is not cached.
- A relay that did not accept the WebSocket upgrade surfaced as an unhandled `500`. The upgrade is tried up to three times, each try is abandoned after 2 seconds and all of them after 4, and if the relay still has not accepted the response is a `503` `relay_unavailable` with `Retry-After: 1`, which browsers can read cross-origin. The status the relay answered is logged.
- The gateway closes the relay connection when a read ends. It previously ended only the subscription.
- A read that went quiet after some events could wait twice the documented 300 ms before ending: a wait set for exactly the idle timeout did not count as reaching it, and every wait was a full 300 ms however long ago the last event arrived.
- A complete read whose cache write failed was answered with a `500` and its events were lost. Workers KV refuses a second write to the same key within a second, which two simultaneous requests for one uncached filter, or a `nocache` refresh, cause. The events are now returned and the failed write is logged.
- Publishing to the relay waited for its `OK` with no deadline once the event was sent, so a relay that never answered held the publish and its connection open. It now gives up after 3 seconds and closes the connection. Only the publish queue publishes, and `POST /publish` does not enqueue events yet.
- NIP-98 signature verification hashed the event ID a second time, so every genuine Nostr signature was rejected, including on `POST /publish`. The signature is now verified over the event ID directly.

### Changed

- Short-link video targets may carry `?author=<64 lowercase hex>`. A video's `d` tag is not unique across accounts, so Divine share links name the author; other query strings stay rejected.
- Creation normalizes client networks, expires quota rows through an index, exposes quota retry timing and applies one 1.5-second deadline to body, limiter and upstream work.
- Removed the unused body-bound creation authenticator; NIP-98 validation and its protocol coverage remain on `/publish`.

- NIP-98 validation requires exactly one `method` and one `u` tag and rejects `Authorization` headers longer than 16 KiB
- `worker-build` is pinned to 0.7.1

## [0.1.1] - 2025-12-01

### Fixed

- **Critical**: Custom tag filters (`#platform`, `#t`, etc.) were being dropped from cache keys and relay queries. Filters now preserve raw JSON to include ALL fields.
- **Critical**: WebSocket queries could hang indefinitely. Added proper timeout handling using `futures::select` to race message receive against setTimeout.
- Switch default relay from `relay.damus.io` to `relay.divine.video` (indexes `#platform` and other Divine-specific tags)

### Added

- CORS headers on all responses (`Access-Control-Allow-Origin: *`)
- Comprehensive unit tests for auth, filter, and types modules
- Integration tests against live gateway

## [0.1.0] - 2024-12-01

### Added

- Initial release of Divine REST Gateway
- **Query API**: `GET /query?filter=<base64url>` for Nostr filter queries
- **Profile endpoint**: `GET /profile/{pubkey}` for user metadata
- **Event endpoint**: `GET /event/{id}` for single event lookup
- **Publish API**: `POST /publish` with NIP-98 authentication
- **Status endpoint**: `GET /publish/status/{event_id}` for publish tracking
- **Landing page**: HTML documentation at root path
- **Multi-layer caching**: CDN + Cloudflare KV with content-aware TTLs
  - Profiles (kind 0): 15 minutes
  - Contacts (kind 3): 10 minutes
  - Notes (kind 1): 5 minutes
  - Reactions (kind 7): 2 minutes
  - Default: 5 minutes
- **Durable Objects**: Persistent WebSocket connections to Nostr relays
- **Cloudflare Queues**: Reliable event publishing with retry support
- **NIP-98 authentication**: HTTP auth using kind 27235 events
- **Schnorr signature verification**: Pure Rust via k256 (WASM compatible)
- **Observability**: Request logging with 100% sampling
- **Custom domain**: gateway.divine.video

### Technical

- Built with Rust compiled to WebAssembly
- Runs on Cloudflare Workers edge network
- Uses k256 for WASM-compatible secp256k1 operations
- worker-rs 0.7 for Cloudflare Workers bindings
