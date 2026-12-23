# Release Record — vX.Y.Z

> **Instructions:** Copy this file to `RELEASE_RECORD_<version>_<YYYY-MM-DD>.md` before
> starting the deployment.  Fill in every field.  Do not deploy to production until all
> required approvals are collected and all preflight checklist items are checked.
> See `docs/releases/RELEASE_PROCEDURE.md` for the full policy.

---

## 1. Release identity

| Field | Value |
|---|---|
| Release version | `vX.Y.Z` |
| Release candidate tag | `vX.Y.Z-rc1 @ <full commit SHA>` |
| Release manager | @github-handle |
| Planned production time (UTC) | `YYYY-MM-DDTHH:MMZ` |
| Monitoring window end (UTC) | `YYYY-MM-DDTHH:MMZ` _(minimum 2 h after go-live)_ |
| Monitoring owner | @github-handle _(must be online for the full window)_ |

---

## 2. Component and dependency references

| Field | Value |
|---|---|
| Latest applied migration | `NNNNN_<name>.sql` _(or "none" if no schema change)_ |
| New migrations in this release | List or "none" |
| Contract manifest path | `docs/releases/manifest-X.Y.Z.json` _(or "none")_ |
| Contracts deployed/upgraded | List contract names and new IDs, or "none" |
| Rollback procedure reference | `docs/releases/rollback.md` §Rollback procedure _(or inline notes)_ |

**Migration compatibility check** (required for any schema change):
- [ ] `bun run validate:migrations` exits `0` on the release branch
- [ ] New migrations are additive — no column drops or type changes without a preceding compatibility migration
- [ ] Staging database has all new migrations applied and backend starts cleanly

**Contract ABI check** (required for any contract change):
- [ ] `docs/releases/manifest-X.Y.Z.json` generated and committed (`bun run release:manifest --version X.Y.Z`)
- [ ] `CONTRACT_OVERVIEW.md` updated for any new entry points or parameter changes
- [ ] Existing on-chain data (live bookings, escrow IDs) compatible with the new version — blockchain lead sign-off

---

## 3. Approvals

> See `RELEASE_PROCEDURE.md` §1 for the full approver matrix. Payment and contract changes require two approvers minimum, one of whom must be the release manager.

| Scope | Required approver role | GitHub handle | Date |
|---|---|---|---|
| Any release | Release manager | @___ | YYYY-MM-DD |
| Backend service change | Functional lead | @___ | YYYY-MM-DD |
| Database migration | Functional lead + Platform lead | @___ / @___ | YYYY-MM-DD |
| Soroban contract deploy | Blockchain lead | @___ | YYYY-MM-DD |
| Payment flow change | Payments lead + Release manager | @___ / @___ | YYYY-MM-DD |
| Auth / RLS change | Security lead | @___ | YYYY-MM-DD |

_Delete rows that do not apply to this release._

---

## 4. Pre-deployment checklist

Complete every item before triggering the production deploy.

- [ ] Release record created and committed (this file)
- [ ] All required approvals collected (section 3)
- [ ] `bun run validate:migrations` passes on the release branch
- [ ] `bun run test:contract` passes against the staging API
- [ ] CI pipeline green: all jobs in `ci.yml` pass on the release tag
- [ ] Staging smoke tests complete (section 5) with evidence recorded below
- [ ] Rollback plan reviewed and rehearsed in staging
- [ ] Monitoring owner confirmed and reachable
- [ ] On-call engineer briefed on what changed and what to watch

---

## 5. Smoke-test evidence

Run these tests against **production** immediately after deploy using dedicated test accounts.
Record the actual observed output for each check. See `RELEASE_PROCEDURE.md §5` for full instructions.

> **Safety rules:** Every check is read-only or uses test accounts / Stellar testnet.
> Never create real bookings, transfer production funds, or run with production service-role keys during smoke tests.

### 5.1 Authentication and identity

| # | Test | Expected | Observed | Pass? |
|---|---|---|---|---|
| 1 | Log in with test account via email/password | Successful session, redirects to dashboard | _record output_ | ☐ |
| 2 | `GET /api/v1/bookings` without session token | HTTP 401 | _record output_ | ☐ |
| 3 | Log out | Session cleared; subsequent request returns 401 | _record output_ | ☐ |

### 5.2 Public search and listing

| # | Test | Expected | Observed | Pass? |
|---|---|---|---|---|
| 4 | `GET /api/v1/properties?limit=1` | HTTP 200, JSON array with ≥1 property | _record output_ | ☐ |
| 5 | Search with city filter from the frontend | Results render; no console errors | _record output_ | ☐ |
| 6 | Open a property detail page | Page loads; images, price, availability calendar render | _record output_ | ☐ |

### 5.3 Booking availability

| # | Test | Expected | Observed | Pass? |
|---|---|---|---|---|
| 7 | `GET /api/v1/properties/:id/availability` for a known-available test property | `is_available: true`, valid nightly breakdown | _record output_ | ☐ |
| 8 | Same endpoint for a blocked date range | `is_available: false` | _record output_ | ☐ |

### 5.4 Booking creation and idempotency

| # | Test | Expected | Observed | Pass? |
|---|---|---|---|---|
| 9 | Submit a booking for the test property with a valid future date range | HTTP 201, status `Pending`, escrow ID present | _record output_ | ☐ |
| 10 | Same request again with the same `Idempotency-Key` | HTTP 200 or 201, same booking ID, `Idempotent-Replayed: true` | _record output_ | ☐ |
| 11 | Same `Idempotency-Key` with a different payload | HTTP 422 | _record output_ | ☐ |

### 5.5 Payment and escrow status

| # | Test | Expected | Observed | Pass? |
|---|---|---|---|---|
| 12 | `GET /api/v1/bookings/:id` for the test booking | Booking returned with correct status and escrow ID | _record output_ | ☐ |
| 13 | `GET /api/v1/bookings/idempotency-status` with the key from step 9 | `{ status: "completed", booking: { … } }` | _record output_ | ☐ |
| 14 | Cancel the test booking | Status → `Cancelled`; refund policy applied | _record output_ | ☐ |

### 5.6 Notifications

| # | Test | Expected | Observed | Pass? |
|---|---|---|---|---|
| 15 | Complete step 9; check notifications for test tenant | `booking_created` in-app notification exists | _record output_ | ☐ |
| 16 | Update a material property field (e.g. `check_in_time`) on a test property with a confirmed booking | `property_updated` notification appears for the test tenant | _record output_ | ☐ |
| 17 | Update only a cosmetic field (e.g. `description`) on the same property | No new `property_updated` notification | _record output_ | ☐ |

### 5.7 Health endpoints

| # | Test | Expected | Observed | Pass? |
|---|---|---|---|---|
| 18 | `GET /health` | HTTP 200, `{ status: "ok" }` | _record output_ | ☐ |
| 19 | `GET /health/deep` | HTTP 200, all dependencies `connected` | _record output_ | ☐ |

### 5.8 Offline resilience (frontend only)

| # | Test | Expected | Observed | Pass? |
|---|---|---|---|---|
| 20 | Open booking form, disable network in DevTools, attempt to submit | Offline message shown; no fetch fired; form draft saved | _record output_ | ☐ |
| 21 | Re-enable network; observe the reconnect request | App queries `/api/v1/bookings/idempotency-status`, does **not** re-POST | _record output_ | ☐ |
| 22 | Navigate to a property page while offline | Cached data shown with stale indicator; booking CTA disabled | _record output_ | ☐ |

---

## 6. Post-deployment health gate results

Run the health gate evaluator every 5 minutes for the duration of the monitoring window.

```bash
bun run scripts/release-health-gate.ts --metrics metrics-snapshot.json
```

| Window | Error rate | p99 latency (ms) | Transaction failure ratio | Decision |
|---|---|---|---|---|
| +5 min | _n/a_ | _n/a_ | _n/a_ | — |
| +10 min | | | | |
| +20 min | | | | |
| +30 min | | | | |
| +60 min | | | | |
| +120 min (window end) | | | | |

**Final gate status:** ☐ All green → release complete  ☐ Gate breached → (record action taken below)

**Notification outbox backlog check** (run once during the window):
```bash
psql "$DATABASE_URL" -c "SELECT COUNT(*) FROM notification_outbox WHERE processed_at IS NULL;"
```
Observed row count: _____

---

## 7. Rollback / fix-forward record

_Complete this section only if a rollback or fix-forward was taken._

| Field | Value |
|---|---|
| Trigger | Gate name or smoke-test number that failed |
| Decision | Rollback / Fix-forward |
| Decision time (UTC) | `YYYY-MM-DDTHH:MMZ` |
| Second approver | @github-handle |
| Target manifest (rollback) | `docs/releases/manifest-X.Y.Z.json` |
| Patch PR (fix-forward) | https://github.com/Rentars/Rentars/pull/___ |
| Root-cause summary | _one or two sentences_ |
| Post-rollback smoke tests | ☐ Passed / ☐ Failed — link: ___ |

---

## 8. Monitoring outcome

| Field | Value |
|---|---|
| Monitoring window closed at (UTC) | `YYYY-MM-DDTHH:MMZ` |
| Final health status | ✅ All gates green / ⚠️ See section 7 |
| Release status | Complete / Rolled back / Fix-forward deployed |
| Notes | _any observations worth recording_ |
