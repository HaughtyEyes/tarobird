# iPhone notifications through the TaroBird push service

## Pair a phone

Use a compatible Host and a production-signed TaroBird iPhone app. Pair the phone, open Settings → Notifications for that Host, turn on message alerts and allow iOS notifications. Keep the app open while the phone verifies. An older client cannot perform this verification. Pairing alone does not turn alerts on.

The phone must receive a silent Apple push within two minutes. If verification does not finish, check network access, iOS notification and background settings, and the Host clock. Try again later. An Apple acceptance receipt alone does not establish delivery to the phone. Do not keep toggling the switch. Each phone has a shared verification limit across its Hosts.

- The default service sends a generic alert in the selected language. It never includes a message preview. Per-topic settings, muted Bots and conversations, quiet hours, read state and foreground suppression still apply.
- Turning off reminders or removing the Host retires this phone's permission for that Host. The app retries outstanding withdrawals on startup, foreground and reconnect. Offline withdrawals can take time. A notification already in transit may still arrive.
- A configured `push.apns` takes precedence. To opt a Host out of the shared service, set `push.officialApns` to false. Existing self-managed subscriptions are never uploaded as part of a migration. Android, UnifiedPush and browser delivery keep their existing routes.

## Trust and retention

The Host advertises the new capability separately from self-managed APNs. The phone creates a fresh random grant for the Host and an attempt ID for each check. The Host signs a scoped request with its existing identity. The service sends a silent push to the production app topic. The app only accepts a response matching the paired Host, grant and outstanding attempt. It saves a withdrawal credential before returning the one-time code to the Host.

A confirmed ticket is bound to the Host identity, device, service and expiration. The Host stores this opaque ticket. The phone can withdraw access directly even when the Host is offline. A delayed Host cleanup can retire only its own lease. Grants last 60 days and can renew in the last 30 days. An expired or revoked grant cannot send. A storage outage blocks delivery.

The service processes the APNs token during verification and delivery. Tickets contain the encrypted token. Firestore stores keyed fingerprints, expiry dates, counters, revocations and a short duplicate history. The database does not store APNs tokens, tickets, message text, Bot names or file contents. Delivery uses opaque Host, event, message and conversation identifiers and a timestamp so the app can open the right conversation. Application logs contain fixed result labels. Infrastructure can observe network metadata. Keep request bodies, credentials and addresses out of logs and issue reports.

## Operators

Bundle `src/push-gateway/main.ts` for Node 24. Run it separately from the Host as a non-root user behind HTTPS. Limit the build context to the bundle and container recipe. Use separate build and runtime identities. Pin versions of both read-only secret mounts.

- Mount the production app's APNs signing key at `/secrets/apple/key.p8`. Configure `PUSH_TEAM_ID` and `PUSH_KEY_ID`.
- Mount 32 random bytes at `/secrets/tickets/key`. Configure their full SHA-256 hex digest in `PUSH_TICKET_KEY_SHA256`. Keep the key stable across normal deployments. Replacing it invalidates tickets and withdrawal credentials.
- Set `PUSH_PROJECT` to the project with the default native Firestore database. Deny client access, grant the runtime only document read, create and update on that database, and enable TTL on `pushConsentV2.expireAt`. Expiration is checked independently of physical deletion. A startup probe checks read and conditional writes.
- Verification is limited to three attempts per phone per ten minutes, ten per phone per day and 600 total per day. Delivery is limited to 30 per grant and 60 per phone per minute. Reservations prevent overlapping sends. A worker that exits without a result leaves a temporary hold. Retries cannot guarantee exactly-once delivery across a network failure.
- Start with zero idle instances and at most one active instance. Monitor database, build, storage and network costs separately from the compute budget. A budget cutoff can interrupt delivery.

## Acceptance

Run the Hub push tests, client notification tests and the Swift checks in `client/scripts/ios-official-push-test.mjs`. Check notification settings in WebKit. Use synthetic credentials and an isolated Host.

Test a zero-traffic revision first. Check that invalid signatures, stale challenges, mixed devices and revoked grants cannot send. Check withdrawal across a service restart. Before public rollout, verify a production-signed iPhone receives the silent challenge, a generic background alert and a locked-screen alert, and that tapping opens the correct conversation. Verify opt-out and unpairing stop subsequent events. Keep the previous revision available until acceptance completes.
