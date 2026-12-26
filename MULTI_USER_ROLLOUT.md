# Multi-user pilot cutover

> **Owner shortcut:** if you are preparing the existing WineLog deployment and do not want to work through implementation details, use [GO_LIVE.md](GO_LIVE.md). It gives the exact Google OAuth and Cloudflare settings to complete **before merging**, so the app can be sign-in-ready immediately after deployment.

This change prepared an invite-only deployment with at most 25 accounts. It does
not deploy resources, open admission, grant initial member credits, or upgrade a
plan. The existing `owner` keys remain unchanged in D1 and R2.

Since then sign-up has been opened to anyone with a Google account, up to the
member limit in Owner controls. What that means for the limits is under
[Open sign-up: friends and guests](#open-sign-up-friends-and-guests).

## Configure before launch

1. Record the pre-merge time so D1 Time Travel can restore the database to a
   point before cutover if required. For an independent copy, export D1 with
   `npx wrangler d1 export DB --remote --output=winelog-before-multi-user.sql`.
   Record row counts, migration state and the R2 object inventory as a separate
   check. D1 Time Travel does not restore R2 objects.
2. Create a Google **web** OAuth client and register the exact HTTPS
   `APP_URL/api/auth/google/callback`. Configure `GOOGLE_CLIENT_ID`,
   `GOOGLE_CLIENT_SECRET`, `OWNER_EMAIL` (or `OWNER_GOOGLE_SUB`), `APP_URL`, `SUPPORT_EMAIL`, and a rotated
   `AUTH_SECRET`. `OWNER_EMAIL` is the address you sign in to Google with: it is
   checked against a Google-verified claim and only until the owner account has
   an identity bound, so it is a one-time claim rather than a standing key.
   `OWNER_GOOGLE_SUB` is exact and takes precedence when set, but you cannot read
   your own subject until you have signed in at least once, so it is optional
   post-launch hardening rather than a launch prerequisite. Ownership is never
   inferred from the first login alone. Configure production runtime values in
   Cloudflare **Settings → Variables and Secrets**, not only in Build Variables.
   Follow the complete [Google OAuth setup guide](docs/google-oauth-setup.md).
3. Apply migrations 0063 (accounts and credits), 0064 (storage and dispatch),
   0065 (provider receipts and cleanup), 0066 (friend codes and requests),
   0067 (adopted research), 0068 (the owner-scoped producer alias pool) and
   0069 (the initial current budget month), then deploy the new public entrypoint
   `worker/multiUserEntry.ts`. Never deploy the old entrypoints as separate public
   Workers. Password login returns 410, and public bearer tokens are rejected.
   For Cloudflare Git Builds, use `npm run build` as the Build command and
   `npm run db:migrate && npx wrangler deploy` as the Deploy command so the
   database schema advances before the new Worker is promoted. Drain/reconcile
   old queue jobs before cutover: new consumers require a member identity and a
   credit operation for credit-priced AI work.
4. Sign in with the configured owner. Check legacy wines, producers, cuvées,
   cellar holdings, tasting documents and photos against the pre-cutover checks.
   The owner continues to pay the provider directly: owner AI actions create
   zero-credit operation records but do not require a member price or a self-grant.
5. In **Account & friends → Owner controls**, configure the member-facing budget
   fields and every action price you intend members to use. Migration 0063 seeds
   deliberately conservative defaults - one member, no overages, small budgets -
   while migration 0069 seeds the current observation month only when blank so
   the existing owner's first AI action is not blocked. Member prices are positive
   integers, versioned, and disabled until configured. Grant member/test credits
   only when you are ready to admit them. Credits have no expiry, transfer, or
   cash value.
6. Run **Inventory R2 storage** and **Index existing research** to completion.
   Both jobs use resumable cursors. Unknown legacy object prefixes are charged
   conservatively to `owner`. Research indexing also visits producers with no
   journal wines. Existing research must pass the current quality gates before
   being made reusable. No friend admission is permitted before these tasks and
   all member prices are configured.
7. Verify live Cloudflare subscriptions, remaining allowances and provider
   budgets. Run the production workload checks below, then issue one test
   invitation tied to the member's verified email. Invitations expire in seven
   days and can be consumed once. Admission and friendship are separate steps.

Do not run `npm run deploy` until the recovery point, configuration, and
maintenance window are ready; that script applies remote migrations. Reverting
only the Worker to password authentication after admitting members is unsafe.
Keep the new boundary in place during any application rollback.

## How access works

Google's provider/subject pair maps to an internal user ID. Opaque session
secrets live only in Secure, HttpOnly, SameSite=Lax cookies; D1 stores hashes.
OAuth uses one-use state, nonce and PKCE. Mutations require the configured
Origin. Every nested API receives a short-lived internal identity only after
the outer Worker authenticates the session. Administration checks owner role
separately. Session revocation and suspension take effect on subsequent requests.

Each account receives a permanent friend code at creation, displayed as
`A1B2-C3D4-E5F6` in **Account & friends**. Migration 0066 assigns codes to existing
accounts too. Enter another member's code to send an in-app request. Only the
recipient can accept it; sending requests in both directions does not bypass
acceptance. Members can decline incoming requests or cancel sent requests.
The page refreshes requests when focused and offers a manual refresh button.
Friend codes do not admit new members. Old friend links are retired and cannot
create friendships. Existing accepted friendships remain unchanged.
Friendship is mutual and non-transitive.
The owner selects recipients on each wine. The source wine remains read-only to
the recipient, while the recipient's favorite, tasting notes, rating, date,
event, venue, location, price and perceived structure are stored separately as
their own experience. The explicit shared serializer publishes bottle identity
and other bottle facts, the source tasting date used for journal chronology,
published factual research and authorized wine-photo copies; it does not publish
the source owner's tasting notes, rating, venue, location, price, private tags,
cellar inventory or tasting documents. Shared wines can participate in the
recipient's Journal, Passport and Insights through that recipient-facing read
model without copying the source wine into their account. Unsharing, deleting or
unfriending revokes subsequent access. Downloaded content cannot be recalled.

Shared wine photos do not create a second R2 object family. After the recipient's
wine-level access is checked, the shared-photo route serves the source owner's
canonical image object; journal cards use the same permanent
`thumb/v1/<original-object-key>.webp` derivative used by the owner's own cards.
Sharing therefore adds no per-photo R2 storage, regardless of recipient count.
The route also verifies that the requested image belongs to the shared wine, so
knowing another image id from the same owner is not sufficient. A friend receives
the same picture without the details hidden inside the file: EXIF (place, time,
camera), XMP, comments, and anything a phone stores after the picture, such as a
motion photo's film, are removed as the photo is sent, and only its colours and
direction are kept (`src/lib/images/hiddenDetails.ts`). The stored original is not
changed, and its owner still gets it whole. A file that cannot be cleaned this way,
such as HEIC, is replaced by its thumbnail and is never sent as it is.
Unrelated group-source photos are never included merely because a wine is shared.
Reads remain authorization-checked.

Browser caches and draft/upload stores use the account ID. Authentication
changes invalidate in-flight responses and reload other tabs; old password
tokens are removed. Unscoped legacy browser drafts are not imported into a new
account. Export any unsaved legacy drafts before cutover.

## Research and credits

Private producer/cuvée records remain owned by their author. Reusable factual
records retain contributor, canonical subject, scope, source evidence, quality
version and research time. Reads prefer valid own results, then the newest
passing result from a currently accepted friend. Once a friend-contributed scope
has actually been shown to the reader, it is adopted into that reader's private
`research_cache`, tagged with `source_user_id`. Adoption never republishes the
scope as the reader's contribution and never overwrites research the reader paid
for independently. Ending the friendship blocks new reuse from that former friend,
but does not revoke research already shown and adopted.

Cross-account matching requires normalized Unicode names and sufficient
geography/style context. Vintage and release designations stay distinct; unknown
or ambiguous identities are not automatically reused. Correct the private wine
identity before asking for a new quote. Similar names alone do not merge records.
Manual producer aliases and producer merges are owner-scoped: they may expand
that owner's lookup against friend research, but are never published as another
member's correction. For non-vintage wines, automatic reuse covers stable
producer and terroir facts; exact-release findings stay private until an explicit
release identity can be represented. An unknown bottling or disgorgement is never
treated as the same release merely because its wine name matches.
Producer facts, cuvée terroir, vintage context, producer catalogue and vintage
windows retain their respective scopes.

Each credit-priced **member** AI action first receives an expiring server quote
bound to account, path, input and price versions. Execution supplies
`X-WineLog-Quote` and `Idempotency-Key`. Reservations, capture and release are
atomic D1 batches backed by an append-only ledger and wallet constraints.
Successful scan drafts are charged even if later discarded. Failed units are
released; successful research sections are captured separately. Verified
continuations of the same truncated sheet page are free and limited to four
continuations. Internal retries add no credit fee. Producer campaigns are limited
to eight producers per request to bound D1 queries; additional campaigns can
follow. The owner remains zero-credit because the owner pays provider costs
directly; owner requests still pass through the operation and usage accounting
paths so activity remains observable.

Smart Search embeddings are a deliberate zero-credit exception because their
cost is very low. Both query and document embedding provider attempts are still
recorded in the per-account AI usage ledger under `search_embedding`, including
the model and request count; document indexing also records the number of wines
embedded while query embeddings add zero wine units. This keeps usage and cost
visibility without deducting WineLog credits.

Wine identity and producer names are also bound to the quote. Background
submission and result saving reject a changed identity instead of researching
or filing results under a different wine after an edit.

Matching active friend research can be followed for zero credits. The initiating
member funds it. A failed contribution or lost friendship does not start new AI
work; a new explicit quote is required. Ordinary browsing never invokes AI;
Smart Search invokes only the zero-credit, usage-metered embeddings described
above. This includes matching vintage-window lookups. When only part of another
wine or campaign overlaps active friend work, admission waits for that work to finish;
the member then requests a new quote for the sections still missing. Scope locks
also prevent concurrent requests from paying twice for that overlapping work.

Queue dispatch goes through a durable outbox. Redelivery uses a lease and saved
provider receipts. A saved provider response can be replayed without another
submission; uncertain submissions hold credits for reconciliation. The five-minute
maintenance job redispatches expired deliveries, settles known terminal jobs,
releases reservations that never started, and prunes old completed receipts.
Completed raw provider receipts are retained for seven days; ledger entries and
operation results remain. Storage deletion also uses a durable cleanup list.

An operation in `review` is intentionally held. Inspect its provider receipt,
research/batch run, outbox and provider-side status. Do not manually decrement
wallets or release a reservation while the provider may still finish. Work is
never blindly resubmitted. Held work keeps its place at the AI, so maintenance
lets it go once nothing can arrive for it: a scan after 15 minutes, as it answers
within its own request, and everything else after two days. The owner can release
it sooner in Owner controls. Owner grants can compensate a member separately
without rewriting the original ledger.

## Open sign-up: friends and guests

Anyone with a verified Google account joins as a member while there is a place.
A suspended member does not take up a place. A member who is not one of the
**owner's friends** in WineLog is a **guest** (`worker/multiUser/guests.ts`).
Nothing is stored for it: becoming friends with the owner, or no longer being
friends, counts from the next request. Guests cannot use up what the owner's
friends need:

| | Owner's friends | Guests |
| --- | --- | --- |
| AI runs a week, per person | Per feature: without a limit, or a number | Per feature: always a number (`guest_weekly_limit`, migration 0098); a feature added later starts at 0 |
| AI actions at once and per day | `aiConcurrency`, `aiDailyOperations` | Counted apart: `guestAiConcurrency` (4), `guestAiDailyOperations` (50); one guest gets at most half |
| AI budget a month | `aiMonthlyBudgetUsd`, for everyone together | At most `guestAiMonthlyBudgetUsd` of it (40%), priced like the member list: searches at list price, also the month's free ones |
| Photo storage | `totalStorageBytes`, for everyone together | At most `guestStorageBytes` of it (a quarter) |

The numbers in brackets apply until the owner saves others in Owner controls →
Access & budgets. Any of the guests' three AI numbers at 0 closes the AI to them.
Extra runs for one person go through Grant extra runs.

Against scripts (`worker/multiUser/requestLimits.ts`), for every member but the
owner: 1,800 requests a minute and 2,000 changes a day (`member_changes`). Starting
a sign-in is limited to 20 a minute from one connection, as each start writes a
row before anyone has signed in. The limits per minute use Cloudflare's rate
limiting binding (`ratelimits` in `wrangler.jsonc`), which counts per location.

A sender sees only the user ID of someone they asked to be friends until that
person accepts, and cannot ask again for 30 days after being declined.

## Budgets and free allowances

Storage allowances apply per member and across the bucket. Member AI admission checks
concurrency, daily actions, measured monthly provider usage, and outstanding
estimated holds. `aiUnitBudgetUsd` must cover the entire unit including expected
retry/fallback costs and all producer catalogue slices. It is an estimate, not
a provider-enforced limit. Reading a photo holds at most US$0.10 of it. Owner AI bypasses app-level credit, concurrency, daily,
monthly-budget and Cloudflare usage gates, including stale measurement months.
Owner operations retain zero-credit ledger records, research locks, idempotency
and provider usage accounting; new owner operations do not reserve budget holds.
Global activity and recorded provider costs still inform member admission.
Reservation refusals distinguish insufficient credits (402), concurrency/daily
limits (429), budget gates (503), and overlapping research or reused quotes (409).
Unexpected database failures are logged and reported separately (503); policy
refusals write no partial operation, ledger or lock records.
Refresh `cloudflareObservedMonth` and the delayed
Cloudflare cost measurement every month. Disabling overages stops new AI when a
positive Cloudflare cost is recorded; warning/stop amounts do not override hard
free-plan limits. No setting upgrades a Cloudflare subscription.

The published free allowances include 100,000 Worker requests/day and 10 ms CPU
per request ([Workers limits](https://developers.cloudflare.com/workers/platform/limits/));
5 million D1 rows read/day, 100,000 written/day, and **500 MB per free database**
([D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/),
[D1 limits](https://developers.cloudflare.com/d1/platform/limits/)); and 10,000
queue operations/day with 24-hour retention
([Queues pricing](https://developers.cloudflare.com/queues/platform/pricing/)).
Queue writes, reads, deletes, retries and payload size all matter. Provider AI
charges are separate. The provider grounding allowance is applied once across
the deployment, while usage remains attributed to individual members.

Local fixture: 25 members, 2,500 wines and 2,500 sharing grants occupy 9,334,784
SQLite bytes. Twenty-five shared-list reads returned 625 wines using 25 read
statements and no writes; the recipient index is used. A scenario with two
1 MiB originals and two 256 KiB derivatives per wine would occupy 6.55 GB in R2.
This is a scenario, not measured production storage. Regenerate the report with
`npx vitest run tests/unit/pilotWorkload.test.ts`; output is
`.cache/pilot-workload.json`.

These measurements do **not** establish free-tier suitability. Before admission,
measure real Worker CPU (including OAuth, uploads and research processing), D1
`rows_read`/`rows_written` and database size, queue operations including retries,
and R2 bytes/operations over a representative pilot day. Include journal,
statistics, sharing, scans, catalogue work and polling. Reduce concurrency,
campaign size, uploads or polling if the free account cannot support the load.
The implementation session had no authenticated Wrangler account, so live plan
capacity and remaining allowances were not inspected.

## API and later phases

New API families: `/api/auth/*`, `/api/me`, `/api/friends/*` (including
`/api/friends/code`, `/api/friends/requests`, and `/api/friends/requests/:id/accept`),
`/api/wines/:id/shares`, `/api/shared/wines`,
`/api/credits`, `/api/credits/history`, `/api/credits/quotes?path=…`,
`/api/credits/operations/:id`, and owner-only `/api/admin/*`.
Existing private resource routes remain; credit-priced member AI routes require
the quote headers. Owner actions and Smart Search embeddings are zero-credit but
usage-metered as described above. Operation reads are scoped to their initiating
user.

The identity table supports provider-neutral subjects; Apple login and native
token exchange are deliberately deferred. Linking must prove both identities
while authenticated and must never merge accounts merely because email matches.
The ledger reserves unique `external_transaction_ref` values for later purchases;
checkout and payment processing are absent. Review current
[Apple login and purchase requirements](https://developer.apple.com/app-store/review/guidelines/)
when implementing the iOS phase.

Validation commands: `npm test`, `npm run build`, `npm run lint`, and
`npm run test:e2e`. Integration tests apply every migration to real SQLite and
mock provider calls. Browser tests exercise Google invitation navigation, mobile
sharing, and explicit quote confirmation/cancellation with mocked API responses.
Live Google OAuth and provider billing are separate rollout checks.
