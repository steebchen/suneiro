# Native iPhone prototype

The sibling checkout `../suneiro-ios` contains the native SwiftUI iOS 26 app and narrow macOS pairing companion. It is a prototype, not an advertised released capability. It remotely controls the **existing in-process desktop Core**, not a second Core or database reader. Future mobile cloud provisioning is intentionally unavailable.

## Opt-in desktop bridge

```sh
SUNEIRO_MOBILE_BIND=0.0.0.0:9847 \
SUNEIRO_MOBILE_PAIR_FILE=/absolute/private-directory/pair.json \
  target/debug/suneiro-desktop
```

The companion sets those variables and launches the matching built desktop itself, discovers the LAN address and produces the QR. Quit an existing desktop instance before launching through the companion. A normal desktop launch opens no mobile socket and creates no pairing file. Bind/configuration errors fail the explicitly enabled launch rather than quietly using an insecure fallback. `SUNEIRO_MOBILE_ENDPOINT` optionally pins a validated LAN-HTTP/HTTPS public endpoint in the private QR payload.

`mobile::spawn` is called only after `Core::new` has built its Arc. Weak bridge registrations are keyed by Store identity, so tests and separate Core instances never share mobile state. Both `Emitter::emit` and `Emitter::emit_remote` observe events (including supervision-produced changes); cloud history still uses committed cloud cache rather than local event append. Missing bridge means no event serialization overhead.

## Security / transport

- QR private file is atomically created with mode 0600, five-minute deadline, random 256-bit key. One successful phone enrollment consumes/removes it; restarting desktop revokes memory-only grants. One successful pairing per desktop boot in this MVP; changing endpoints requires fresh pairing.
- Only POST `/rpc`, bounded headers/body, 32 concurrent connections, read/operation/connection deadlines, no keepalive/pipelining or arbitrary HTTP proxy. Listener is unauthenticated at TCP, but every RPC requires valid AES-256-GCM. No secrets in URLs/access logs.
- GCM AAD binds protocol/device/**direction**; QR enrollment returns a new random device key inside the authenticated response. iOS stores only device credentials in Keychain. Lost pairing acknowledgement requires explicit restart/re-pair, not replay.
- Closed method allowlist: snapshot/history, send/steer/cancel, explicit question/permission answers, changes/diff. Existing Core admission, local/cloud dispatch and restrictions remain authoritative. No provider settings/credentials, shell, PTY, unrestricted files or cloud-resource creation methods. Chat content itself is sensitive; scanning deliberately grants access to it.
- Mutation UUIDs are claimed before side effects and never evicted within the 65,536-per-device bound; exhaustion requires restart. Safe reads are replayable and do not consume that budget. Client does not automatically retry mutations.
- Snapshot live ring bounded to 512 events / 4 MiB, with reset cursor and separately bounded authoritative pending forms. States/cursor are per desktop process. Oversize payloads fail closed. Selected histories reload while foreground; no mobile background agent execution.
- Mobile diff rejects absolute, parent/dot/empty, backslash, NUL and drive/colon paths, and canonicalizes local targets/ancestors to reject symlink escapes. Do not assume the broader Core diff API already performs that validation.

LAN uses direct HTTP with **encrypted application payloads**. Relay uses explicit `cloudflared` Quick Tunnel HTTPS and the same application encryption. Quick Tunnel is no-account prototype plumbing, not an SLA-backed service. No automatic relay start on normal desktop launch. `../suneiro-ios/ARCHITECTURE.md` records official-source tradeoffs and recommended sharded, hibernating, ciphertext-only WebSocket broker for production. Production needs enrollment/rotation/revocation, quotas, observability, incremental histories, offline/backpressure/device qualification and stable infrastructure before availability claims.

## Deterministic checks

```sh
cargo test -p suneiro-core --lib mobile
cargo test -p suneiro-core --test mobile_remote
```

No real agent inference or credential upload. The sibling Xcode project has XCTest crypto/QR/transcript tests and native XCUITest navigation flows. Camera scanning needs a physical iPhone; simulator results do not validate a camera, LAN permission or router/firewall configuration.

For a **synthetic-only**, real-network cross-language smoke:

```sh
cargo build -p suneiro-core --example mobile_fixture
# Use a NEW directory under your private temporary directory; Ctrl-C to stop.
target/debug/examples/mobile_fixture "$TMPDIR/suneiro-mobile-unique"
```

In `../suneiro-ios`, compile and run the native client (never print the pairing JSON):

```sh
mkdir -p .build/tools
swiftc -parse-as-library Sources/Core/Models.swift Sources/Core/RemoteClient.swift \
  Tools/TransportSmoke.swift -o .build/tools/transport-smoke
.build/tools/transport-smoke "$TMPDIR/suneiro-mobile-unique/pair.json"
```

For HTTPS, start `cloudflared tunnel --url http://127.0.0.1:9847 --no-autoupdate` explicitly and supply its generated HTTPS URL as the smoke client's second argument. Each successful smoke consumes its code, so restart with a new private fixture directory for a second run. Do not expose real user transcripts merely to qualify relay plumbing. No production relay, mobile cloud launch, App Store or TestFlight deployment is implied.
