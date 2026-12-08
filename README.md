# PayTray

PayTray is a Phase 1 skeleton for an AI platform that combines expert discovery, real-time communication, and blockchain payments.

This repository has been reduced to a minimal starting point for development:

- `MasterBlueprint.md` defines the target architecture and roadmap.
- `packages/backend` contains the backend skeleton.
- Root scripts are scoped to the backend workspace only.

## Start Here

```bash
npm install
npm run backend:dev
```

## Current Scope

The codebase is intentionally small and focused on Phase 1 infrastructure work:

- identity and trust primitives
- minimal API foundation
- database schema initialization
- baseline testing and linting

## Phase 1 API Contract Notes

The backend currently exposes stable Phase 1 skeleton contracts under `packages/backend/server.js`.

- Profile endpoints:
	- `POST /api/profiles` creates or updates the authenticated wallet profile and returns `{ success, profile, exists }`.
	- `GET /api/profiles/search?q=...` returns `{ success, query, count, results }`.
	- `GET /api/profiles/trending` returns `{ success, count, profiles }`.
- Payment stream endpoints:
	- `GET /api/payments/streams` returns `{ success, count, streams }` scoped to the authenticated wallet.
	- `GET /api/payments/streams/:streamId` and `/stats` enforce participant-only access.
	- Cancellation freezes prototype accrual at `cancelledAtSeconds` (Unix seconds), preserving the original streaming rate. The cutoff is snapshot-synced before success; a failed write returns an error but leaves the cancellation in memory, and a retry reattempts persistence without moving the cutoff.
	- Legacy cancelled streams without a valid cutoff cannot have their accrued balance reliably reconstructed: stats and withdrawals return 503, repeat cancellation returns 409, and operational reconciliation flags `cancellation_time_unknown`. Investigate against independent evidence; no cutoff is guessed.
	- These values are local estimates, not actual transfers or proof of funds. Time uses the server clock, amounts use JavaScript numbers, and snapshot storage is single-instance.
- Error behavior:
	- Validation failures return HTTP 400.
	- Authenticated but unauthorized actions return HTTP 403.
	- Wallet verification uses `POST /api/wallet/verify/challenge` then signed challenge submission to `POST /api/wallet/verify`.

## Phase B, C, D API Surface

- Phase B MVP coherence loop:
	- `POST /api/discovery/search` for structured filters and ranked candidates.
	- `POST /api/matches/:sessionId/select` and `POST /api/matches/:sessionId/handoff` for match-to-chat context handoff.
	- `POST /api/threads/:threadId/messages` and `GET /api/threads/:threadId` for session communication artifacts.
	- `POST /api/reputation/events` and `GET /api/reputation/:wallet` for outcome capture.
	- After a contract is closed, each distinct participant may separately submit `POST /api/contracts/:id/outcome-assertions` with `{"outcome":"completed"}`, `"cancelled"`, or `"no_show"`; `GET` on the same path returns both assertions and `agreement` (`incomplete`, `agreed`, or `disagreed`). Only participants can access these records. A role's first assertion cannot be changed; identical retries are accepted and reflush the snapshot. Self-contracts and assertions on active or disputed contracts are rejected.
	- These are authenticated wallet claims, not signed attestations or verified labels. Participants can see the other claim before submitting; separate wallets may share an owner. Agreement does not establish payment or service completion and does not train learners or alter ranking. Records are snapshot-backed, not tamper-evident or multi-instance; failed writes can leave an in-memory claim that is not durable. There is currently no correction, revocation, dispute-resolution or independent audit workflow.
- Phase B payments UX:
	- Streams start in `submitted` state and can transition through `included` then `reflected` via `POST /api/payments/streams/:streamId/confirm`.
	- Confirmation transitions are strict: backward or duplicate transitions return HTTP 409 conflict errors.
	- Stream creation and idempotent replays flush the local snapshot before success. With `x-idempotency-key`, the same owner and request can retry without creating another stream while the binding survives. On a write error the stream and binding remain in memory and may already be on disk; retry the identical request with the same key and inspect state. Without a key, retrying an ambiguous failure can create a duplicate. This is single-instance only, not a transactional or cross-replica guarantee.
	- Prototype withdrawals change local bookkeeping only and do not transfer funds. They flush the snapshot before success. Optionally supply `x-idempotency-key`; the same wallet, stream and numeric amount replay without another increment, while a different request using that key returns 409. This namespace is separate from stream-creation keys and retained without expiry. After a save error, memory and disk may differ; retry the same keyed request and inspect the state. Without a key, retries can apply twice. The optional snapshot bindings are not transactional, shared across instances or protected against stale snapshots, deletion, or older software, and cannot repair historical withdrawals. Arithmetic remains floating point and is not suitable for real funds.
	- Stream, match session, engagement contract, conversation thread, call, trust signal, identity link, session artifact, queue job, extension hook and webhook delivery IDs advance above both their restored high-water mark and the maximum existing positive safe-integer key. Reputation event IDs share a persisted high-water mark across direct submissions and contract closure; duplicate or invalid existing event IDs are rejected. Message IDs advance independently within each thread and remain process-local. Identity link creation and deletion flush before success, including the high-water mark even when deleting a legacy record before the first allocation. On a write error, changes are not rolled back and disk state may be uncertain; inspect state before retrying.
	- High-water marks are saved with the next successful snapshot, not by an independent transaction. Existing snapshots without the new optional field remain readable; values are validated if present. IDs deleted before this upgrade cannot be reconstructed, omitted or stale high-water marks are not detectable, older software may discard them, unsynced allocations can be lost, and IDs are not coordinated across instances. Per-thread message high-water marks are not persisted. Allocation returns 503 for invalid existing IDs or exhausted ID space; this does not repair existing duplicates.
- Phase C intelligence:
	- `POST /api/intelligence/ranking/train` and `GET /api/intelligence/ranking/model`.
	- `POST /api/intelligence/ranking/evaluate` summarizes self-reported outcomes; it is not a held-out ranking evaluation. Ranking model, training and evaluation responses mark this evidence as unverified and ineligible for decisions.
	- `POST /api/intelligence/conversations/:threadId/assist`.
	- `POST /api/intelligence/risk/payments/score` with severity, reason codes, and recommended action.
	- Discovery candidates include ranking score breakdown and explanation metadata.
- Phase D scale/resilience:
	- `POST /api/ops/chains/enable` requires `admin:*` and is disabled (503): reflected prototype streams are not verified settlement evidence. On snapshot restore, enabled non-default chains are disabled with `disabledReason: unverified_reliability_evidence`; their previous metadata and streams are retained. The configured default chain remains a prototype, not an endorsement for real funds.
	- `/health` and `/api/health` report payment reliability as `null`; `reflectedStreamRatioPct` is merely the share of locally reflected stream states, with `unverified_stream_states` as its evidence. A zero-stream ratio is `null`, not 100%. Consumers relying on the former `reliabilityPct` must not treat it as a numeric SLO.
	- Queue and reconciliation endpoints under `/api/ops/queue/*` and `/api/ops/reconciliation/run`.
	- Queue processing, webhook processing and reconciliation validate all map keys against record IDs and page in numeric order, so out-of-order restored records are not skipped. Malformed IDs cause 503 before processing; inspect and reconcile the snapshot. Queue and reconciliation selection scans the full collection but keeps at most `limit + 1` candidate records in a heap (O(n log(limit + 1)) time and O(limit) candidate memory); reconciliation separately scans all jobs, retaining at most one open job for each stream in the selected page. Webhook processing still sorts its full collection. Cursors do not provide a stable snapshot: newly eligible records at or below a cursor require another scan from the beginning. Snapshot serialization and other endpoint work may still require full-state memory.
	- Reconciliation reserves all new queue IDs for a page before applying its job changes; an allocation failure does not partially update that page. Queue creation, processing, retry, reconciliation and hook registration flush the snapshot before success. A failed flush returns an error but does not roll back in-memory changes; the disk outcome may also be uncertain, and a later flush can persist those changes. Check the stored state before retrying. These whole-state writes are single-instance and do not provide transactions, an outbox or exactly-once processing.
	- Queue job visibility and processing are scoped to the job owner wallet unless admin scope is present.
	- Failed/dead queue jobs can be redriven via `POST /api/ops/queue/jobs/:jobId/retry`.
	- SLO metrics via `GET /api/ops/slo`, including operational backlog counters for queue/webhook pipelines. `webhooks.producerPending` counts batches currently staged in memory; `queue.unknown` and `webhooks.unknown` count unrecognized statuses for investigation. `/metrics` exposes `paytray_webhook_producer_pending`, `paytray_webhook_unknown_status` and `paytray_queue_unknown_status`. These are per-process instantaneous counts, not durable alerts; a staged delivery can already be `pending` in memory while its final write is still in progress.
	- Runtime state persistence via `POST /api/ops/state/persist`.
	- Webhook delivery processing under `/api/ops/webhooks/*`.
	- Events reserve delivery IDs for all matching hooks before changing their domain state; invalid existing delivery keys or an exhausted ID space return 503 without applying the transition or part of that delivery batch. With no matching hooks no IDs are needed. Handoff, reputation event, stream reflection, contract close and dispute first save their domain changes and matching deliveries as `producer_pending`, then save them as `pending` before success. Local preview, dispatch and retry skip or block deliveries during both writes. A restart from `producer_pending` quarantines the deliveries as `dead` with `interrupted_producer_outcome_unknown`; review the event before retrying. An error in either write quarantines them in memory as `dead` with `producer_persistence_failed_outcome_unknown`; a later successful snapshot persists that quarantine, but the domain change is not rolled back.
	- The final readiness write can reach disk before an error or crash, leaving `pending` deliveries dispatchable after restart despite an unknown producer outcome. Check disk state and the receiver before processing or retrying. Repeated handoffs and reputation submissions can create duplicates, while a repeated close, dispute or reflection may conflict. Events with matching hooks now require two full snapshot writes; older software may not understand `producer_pending`. This is not a transactional outbox or a cross-instance guard.
	- Failed/dead webhook deliveries can be redriven via `POST /api/ops/webhooks/deliveries/:deliveryId/retry`.
	- Extension hook registration under `/api/extensions/hooks`.
	- Public API endpoints under `/api/public/*` (requires `PUBLIC_API_KEY`).

## Hardening Sequence (Post-Phase D)

- Auth scopes:
	- Wallet login now uses a challenge-first flow via `POST /api/auth/challenge` and `POST /api/auth/login`.
	- Challenge payloads include nonce and expiry and are one-time use.
	- Login can request a least-privilege scope subset by sending `scopes: string[]` to `POST /api/auth/login`; escalation beyond wallet defaults is rejected.
	- Challenge issuance is rate limited per wallet and client IP.
	- Login attempts are rate limited per wallet and client IP.
	- Client IP uses Express proxy resolution; forwarding headers are ignored by default. Set `TRUST_PROXY_HOPS` to the exact non-negative proxy hop count only when the server is reachable exclusively through trusted proxies that sanitize forwarding headers. Rate limits remain per process.
	- JWT access tokens now include scope claims.
	- Sensitive intelligence/ops/extensions routes enforce scope checks.
- Durable state:
	- In-memory runtime state snapshots persist to `STATE_FILE_PATH`.
	- Snapshot restore runs before the server starts listening. By default an absent file starts with empty state. Set `STATE_REQUIRE_EXISTING=true` for an established instance to fail startup if the snapshot or its directory is missing; the setting accepts only `true` or `false`. To bootstrap intentionally, start with `false` (the default), create and verify a snapshot, then enable `true` before subsequent starts. Restore missing files from a verified backup instead of disabling the guard to resume service.
	- Optionally set `STATE_EXCLUSIVE_LOCK=true` on **every** writer using the same snapshot path. Before restoring, the process exclusively creates `<absolute STATE_FILE_PATH>.lock` with owner-only permissions and PID, hostname, timestamp and random token metadata. Another opted-in process seeing that marker fails startup. A clean shutdown removes it only after draining requests, saving the snapshot and closing the database; a crash, failed shutdown or lock creation error can leave it behind. To recover, stop and independently verify that **all** writers are stopped (PID/hostname may be stale or reused), inspect the snapshot and any uncertain writes, then manually remove the specific `.lock` file before restarting. A failed restore normally releases the marker. Invalid flag values fail startup; the default is `false`.
	- This is a cooperative marker, not a distributed lease or fencing mechanism. Nonparticipating or older processes, different paths or aliases, manual marker removal, unreliable shared filesystems, and loss or replacement of the marker can bypass it. Use a trusted directory and verified filesystem semantics; never run multiple writers even with the guard. Storage and directories must support file and directory sync. If marker initialization or removal fails, inspect the marker and state before recovery.
	- Invalid JSON, non-object or unsupported-version snapshots, malformed map entries, duplicate map keys or session IDs, and invalid collection/session shapes cause startup to fail without rewriting the file. Version-2 snapshots require their original sections; later-added ID high-water and withdrawal-idempotency sections remain optional for compatibility. Version-1 snapshots may omit sections for backward compatibility and are rewritten as version 2 at the next save; this cannot restore missing legacy data. Preserve and inspect a rejected file before restoring a verified backup.
	- After verifying a version-2 migration and backup, set `STATE_REQUIRE_SNAPSHOT_V2=true` to reject version-1 snapshots before restore, including files whose version was downgraded and sections omitted. Set `STATE_VALIDATE_RECORD_IDS=true` to validate positive safe-integer keys against record IDs in the eleven numeric map collections and reject invalid or duplicate message IDs within each thread and reputation event IDs. Both checks also run before snapshot replacement. They default to `false` for legacy compatibility and accept only `true` or `false`. Neither setting requires a file to exist; use `STATE_REQUIRE_EXISTING=true` separately. Preserve and reconcile rejected historical data rather than renumbering it blindly; validation does not repair it.
	- These checks do not detect a stale but complete snapshot, all semantic errors, tampering, or a version-2 file rewritten with valid-looking fabricated data. They add full-snapshot scanning cost. On a failed write, existing in-memory mutations and any other snapshot write outcomes can still be uncertain.
	- Version 2 is not necessarily readable by older software; some older versions may silently accept and rewrite it. Before upgrade, take a verified backup and plan rollback with compatible tooling; restoring an old backup loses subsequent changes. Do not mix versions against a shared snapshot.
	- These structural checks are not a full domain validation, integrity check or backup: with the guard disabled an accidentally missing file starts empty, omitted version-1 sections can still appear empty, valid-looking incorrect records or version downgrades are not detected, and JSON duplicate object properties are not detected. The guard checks only at startup; it does not prevent deletion or replacement later, detect a stale but valid file, or coordinate instances. Use a protected, monitored storage path and independent verified backups.
	- Snapshot writes serialize, parse and validate the resulting data before replacing the old file; this adds whole-snapshot CPU and memory overhead. They use an owner-only temporary file, file sync, atomic rename, and directory sync. On SIGTERM/SIGINT, the server drains requests and exits nonzero if the final snapshot or database close fails. The filesystem must support syncing directories.
	- This is still single-instance storage: acknowledged writes can be lost before a snapshot, abrupt termination can leave temporary files, and separate instances must not share the snapshot path.
	- `POST /api/ops/ledger/reconcile` requires `admin:*` and is disabled (503): legacy reconciliation could credit streams repeatedly. Existing ledger balances are preserved but unverified; they must not be used as evidence of funds.
- Operational reconciliation:
	- `POST /api/ops/reconciliation/run` checks only streams where the caller is a participant, or all streams for an admin. `total` and `inconsistent` are counts for this page, not the entire system. Pass `limit` (integer 1–100, default 25) and the returned `nextCursor` as `cursor` until it is `null`; start a fresh scan to revisit earlier streams. Pagination is not a consistent snapshot.
	- Repeated scans reuse an unresolved system-generated job for each stream. These jobs are visible to admins, not participants. Missing cancellation or inclusion evidence, invalid accrual inputs (`invalid_stream_accrual`) and invalid withdrawal state (`invalid_withdrawn`) enter `manual_review` instead of automatic retries. Stats and withdrawals return 503 on malformed accrual or withdrawal state. After the underlying data is corrected, a new scan rechecks system-generated jobs, or an authorized owner/admin can retry a manually created job once its manual-review condition is absent. Prior duplicate jobs are not removed automatically.
	- `POST /api/ops/queue/process` uses the same limit and cursor contract, scoped to the job owner or an admin; unknown job types fail instead of completing. A `completed` reconciliation job means only these local checks passed, not that settlement or balances were verified.
	- Limits bound examined visible results, not full-map scans or wall-clock time. Job creation, processing, retry and scans flush the snapshot before acknowledgement, but remain in-memory, are not transactional or coordinated across instances, and can leave uncertain outcomes after errors. Retries and legacy duplicates require operator attention.
- Webhook reliability:
	- Domain events enqueue delivery jobs for matching hooks.
	- `POST /api/ops/webhooks/process` defaults to a non-mutating dry run; `results` contains each preview's status, signature and timestamp. Use `dryRun: false` to send. This changes previous dry-run behavior, which incorrectly marked deliveries delivered.
	- Each request returns at most `limit` eligible results (default 25, integer 1–100); blocked jobs count toward this limit. Pass the returned `nextCursor` as `cursor` to continue, until it is `null`. The cursor is a delivery ID string and is scoped by the caller's permissions. Start again without a cursor to revisit blocked or retried jobs and jobs that became eligible behind the cursor. Pagination is not a consistent snapshot; concurrent processing can change the results.
	- Live sends are blocked by default. Set `WEBHOOK_ALLOWED_ORIGINS` to a comma-separated list of operator-approved exact origins (for example `https://hooks.example.com,https://events.example.com:8443`). Paths, credentials, query strings and fragments are not allowed in the list. Existing jobs are checked at dispatch too; blocked origins and non-public IP literals stay unchanged and are reported in `blocked` and `results`. Redirects are rejected.
	- Live dispatch supports public IPv4 only. Each connection resolves IPv4 addresses and refuses empty or mixed public/non-public answers; its socket uses the validated result, preventing a second unchecked DNS lookup. IPv6 literals and IPv6-only destinations are unsupported.
	- Optionally set `WEBHOOK_ALLOWED_IPV4_CIDRS` to a comma-separated list of up to 128 IPv4 CIDRs with network addresses (for example `8.8.8.0/24,1.1.1.1/32`). It further restricts every resolved address and IPv4 literal across all approved origins; non-public addresses remain forbidden even if listed. Unset means no additional CIDR restriction. Empty, malformed or non-network entries fail startup. A disallowed literal stays pending and is reported as blocked; a disallowed DNS answer quarantines the attempted delivery as dead. DNS changes outside the ranges require operator review and configuration updates. This application-level filter is not independent network egress enforcement.
	- Before each real send, the in-flight status is saved to the local snapshot; a persistence failure aborts the send. Each attempt that fails, including DNS errors, timeouts and non-2xx responses, is placed in `dead` for manual review rather than automatically retried: even an error response may follow a side effect at the recipient. Existing `failed` jobs also require an explicit retry. Check the recipient and destination before invoking the retry endpoint; retry can duplicate effects. `WEBHOOK_MAX_ATTEMPTS` and the stored `maxAttempts` field no longer control automatic retry.
	- The result is saved before the request can succeed. Concurrent local dispatch and retry of a delivery are blocked until the result save completes. If saving the result fails, the request fails, the in-memory delivery is marked `dead` with `delivery_result_persistence_failed_outcome_unknown`, and the last durable state may still be in-flight; check the recipient before retrying. After a restart, persisted in-flight jobs become `dead` with `interrupted_delivery_outcome_unknown`.
	- Explicit retries are snapshot-synced before success, with local dispatch and duplicate retries blocked during the save. On a save error, the previous failure state is restored in memory, but the disk outcome is uncertain: a rename or another concurrent snapshot may already have saved the pending retry. After an error, check the stored state and recipient before processing or restarting; a restarted pending job can be sent. This safeguard does not coordinate multiple processes.
	- Batch limits bound returned jobs and sends, not queue scans or wall-clock time. Processing is sequential and each send requires whole-state snapshot writes; the queue is manual and single-instance.
	- Delivery is not exactly-once: timeouts, failures, retries and snapshot crash windows can cause duplicates or loss. Payloads now include `deliveryId` for deduplication within an instance's retained snapshot history; IDs are not globally unique across instances or lost snapshots. Previously dry-run-delivered jobs are indistinguishable from real deliveries and require manual investigation.
	- Outbound webhook payloads are signed as `x-paytray-signature` (`v1=` HMAC) when `WEBHOOK_SIGNING_SECRET` is configured.
	- Webhook delivery processing and visibility under `/api/ops/webhooks/*` are scoped to the hook owner wallet (unless admin scope is present).
	- IP classification cannot account for network-specific routing, public address space used internally, transparent proxies or future special-purpose ranges. Only approve trusted destinations and enforce outbound network policy independently, including blocks for private and metadata networks. HTTPS and a signing secret are recommended.
- Realtime reliability:
	- `POST /api/livekit/token` returns HTTP 503 when LiveKit credentials are missing instead of issuing placeholder auth tokens.
	- LiveKit session tokens are signed with `LIVEKIT_API_SECRET` rather than the core JWT auth secret.

- Sessions:
	- Login returns an access token and a refresh token tied to a server-side session. `POST /api/auth/refresh` rotates the refresh token; reusing an old one revokes the whole session.
	- Login and wallet-verification challenges each have a separate per-process pending cap (default 10,000). `AUTH_CHALLENGE_MAX_PENDING` sets both caps to an integer from 1 to 10,000. At capacity, expired challenges are reclaimed; if all slots are occupied, issuance returns 429 without evicting valid challenges. Expired entries can remain in memory until consumed or the store fills. Capacity exhaustion can deny legitimate users; the limit and existing per-wallet/IP rate limits are not shared across instances. Challenges are process-local and are lost on restart.
	- `POST /api/auth/logout`, `POST /api/auth/logout-all`, and `GET /api/auth/sessions` manage sessions. Access tokens without an active session are rejected.
	- Admin privileges require both an admin-scoped token and the wallet's presence in the instance's current `ADMIN_WALLETS` configuration. Removing a wallet takes effect for subsequent requests once every instance is restarted with the new configuration. Refreshing while removed strips admin scopes from that session and persists the reduction before returning tokens; re-adding the wallet does not grant those refreshed tokens admin access. An unexpired older admin access token can regain access if the wallet is re-added while its session remains active; revoke the session before re-adding the wallet when that is not acceptable. In-flight requests are not interrupted, and configuration is not dynamically shared across instances.
	- Login, refresh rotation, reuse revocation and logout synchronously persist the complete local snapshot before responding successfully (or, for detected reuse, returning 401). A persistence failure returns an error; a failed logout remains revoked in memory but may not survive restart. This adds disk latency and still requires a single instance.
	- Newly issued sessions track the latest expiration of every issued access and refresh token, and periodic self-review prunes a family only after that time. Shorter TTL changes or refresh rotations do not invalidate earlier, still-valid access tokens. Families restored from older snapshots without expiry history are retained even after rotation because their previous tokens cannot be reconstructed; this can grow state indefinitely until a safe migration or explicit session reset. Cleanup depends on the system clock and the review timer.

- On-chain verification:
	- Set `CHAIN_RPC_URL` (and optionally positive integer `CHAIN_MIN_CONFIRMATIONS`, default 3) so `POST /api/payments/streams/:id/confirm` requires a `txHash` and verifies the receipt against the stream's chain; `CHAIN_REQUIRE_VERIFICATION=true` returns 503 if no RPC is configured. A single RPC only supports streams on its own network.
	- A supplied `txHash` must be a 32-byte hexadecimal hash; without an RPC it returns 503 instead of being silently ignored. Reflection may omit the hash, but a supplied hash must match the inclusion binding. Streams with a recorded transaction or receipt verification cannot advance to reflection without a verifier, even when verification is not globally required. Hash-free prototype confirmations without prior verification remain client-driven when verification is optional.
	- Receipt checks do not validate amount, token or recipient, so they do not prove settlement. Reputation events are never marked `trusted` and the experimental learners do not train. A txHash can bind to only one stream within a single running instance.
	- Verification checks the receipt's transaction hash and compares its block hash with the RPC's current block at that height before accepting inclusion or reflection. It records the inclusion block and rejects reflection if it changes or is missing. A single RPC, cached responses and a reorg after the check can still give stale or incorrect results; confirmations are not finality. Previously included streams without recorded block hashes require reconciliation; no automatic recovery or post-reflection reorg watcher exists.
	- Confirmation changes and any verified transaction binding are snapshot-synced before success. If persistence fails, the request returns an error but the in-memory stream may already have advanced; inspect the stream and persistence state before retrying. This remains single-instance and does not provide transactional cross-instance uniqueness.

- Experimental learning:
	- Reputation and stream events currently do not train the experimental models because their outcomes are unverified. They must not control live ranking or payment risk.
	- Discovery uses fixed weights and neutral outcome features; payment risk uses rules. The exploration bonus is disabled.
	- Discovery's `semanticMatch` is an informational hashed lexical similarity, not a learned embedding or a ranking input. It uses a small conservative alias list and may have hash collisions or miss non-English terms; scores are not calibrated probabilities. Search `domain` must be a string no longer than 256 characters. Profile writes accept at most 50 expertise items of at most 128 characters each. Existing profiles are not migrated.
	- A process-local cache holds up to 1,024 recently used expertise and bio strings and their vectors; strings over 1,000 characters are not cached. Cached text may remain in memory until eviction or process restart, even after a profile is edited or deleted. Discovery still scans all profiles.
	- `GET /api/intelligence/learning/status` exposes `mode: experimental_only` and model diagnostics; rollback affects only the experimental model.
	- `POST /api/intelligence/learning/review` and an hourly timer (`LEARNING_REVIEW_INTERVAL_MS`) report staleness without reusing old observations for a new promotion.
	- `GET /metrics` (requires `ops:*`) exports Prometheus-format gauges.
	- See `SYSTEM_REPORT.md` for the full system report and gap register.

The old peerstream implementation, deployment cruft, and unrelated application surface have been removed so the team can build forward from a clean baseline.