# Host analytics metric definitions

This page defines every host earnings and dashboard figure. The same
definitions are implemented in `apps/backend/src/services/analytics/` and are
returned in each response's `metadata`, so a card, a chart and an export that
cover the same dates agree.

## Windows

- A window is a calendar-day range, `from` and `to` (both inclusive, `YYYY-MM-DD`).
- Days are interpreted in `timezone` (an IANA name). The default is `UTC`.
- A day starts at local midnight in that timezone, converted to a UTC instant
  (daylight-saving aware, so a spring-forward day is 23 hours).
- Windows are half-open: `start` is inclusive and `end` is exclusive. A booking
  at exactly `end` is not counted. `toInclusive` (end minus 1 ms) is provided for
  ledger queries that use a closed upper bound.
- The maximum window is 366 days. Reversed or impossible dates are rejected.

## Booking basis (earnings and dashboard)

A booking belongs to the period its `created_at` falls in.

| Figure | Definition |
|---|---|
| Counted statuses | `Pending`, `Confirmed`, `Completed`, `Disputed`, `dispute_resolved` |
| Excluded | `Cancelled`, `Expired`, `Rejected`, and refunded bookings. A refund cannot reappear as pending income. |
| `gross` / `total_revenue` | Sum of `total_price` for counted bookings, before fees. |
| `platform_fees` | 5% of gross. |
| `net` / `net_revenue` | gross − platform fees. |
| `released` | Net of counted bookings whose stay is `Completed` (or `dispute_resolved`). |
| `pending` / `pending_payout` | Net of counted bookings still in progress (`Pending`, `Confirmed`). Excludes disputed bookings. |
| `disputed` / `disputed_balance` | Net of bookings on hold in a dispute. Not withdrawable. |

`released + pending + disputed = net` for any window.

## Ledger basis (reconciled earnings and dashboard `available_balance`)

Ledger figures are derived from append-only ledger entries, filtered by the
entries' `created_at` in the window.

| Figure | Definition |
|---|---|
| `refunds` | Refunds issued to tenants, subtracted once from net. |
| `paid_out` | Funds already sent to the host wallet. |
| `available` / `available_balance` | `net − paid_out − disputed`. The only withdrawable balance. |

The two bases answer different questions. Booking-basis figures say how much
the host earned from stays booked in a period. Ledger-basis figures say what
has actually settled. Responses name the basis for each figure in
`metadata.bases` so the two are not mixed.

## Currency

Amounts are in the requested currency (currently `USDC`). They are never
converted implicitly. Every response includes the currency.
