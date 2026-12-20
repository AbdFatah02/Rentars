# Admin permission matrix

This is the server-side source of truth for which admin role may perform which
operation (issue #1171). It is enforced in two places that must agree:

- **Routes** check the scope from `apps/backend/src/config/adminScopes.ts`
  (`requireScope`), before any handler runs.
- **Controllers** check `canPerform(role, operation)` from
  `apps/backend/src/config/adminPermissions.ts` after authentication and before
  any sensitive data is read or changed.

A unit test (`apps/backend/tests/unit/adminPermissions.test.ts`) fails if the two
tables drift apart, so a UI control, a route and a controller cannot silently
disagree.

Denied requests are answered with `403` and recorded in `audit_logs` with action
`admin.permission_denied`, the request ID, and the scope or operation. Successful
privileged changes are recorded by the handler that performs them.

## Operation → roles

| Operation | Scope | admin | moderator | support | finance | Dual approval |
|---|---|:-:|:-:|:-:|:-:|:-:|
| `dashboard:read` | `admin:dashboard:read` | ✓ | ✓ | | | |
| `users:read` | `admin:users:read` | ✓ | ✓ | ✓ | | |
| `users:suspend` | `admin:users:suspend` | ✓ | | | | ✓ |
| `users:restore` | `admin:users:activate` | ✓ | | | | |
| `users:change_role` | `admin:users:role` | ✓ | | | | |
| `properties:read` | `admin:properties:read` | ✓ | ✓ | ✓ | | |
| `properties:suspend` | `admin:properties:suspend` | ✓ | ✓ | | | |
| `properties:activate` | `admin:properties:activate` | ✓ | ✓ | | | |
| `properties:bulk_moderate` | `admin:properties:bulk_moderate` | ✓ | ✓ | | | |
| `bookings:read` | `admin:bookings:read` | ✓ | ✓ | ✓ | ✓ | |
| `bookings:escrow_read` | `admin:reconciliation:read` | ✓ | | ✓ | ✓ | |
| `disputes:read` | `admin:disputes:read` | ✓ | ✓ | ✓ | ✓ | |
| `disputes:resolve` | `admin:disputes:resolve` | ✓ | ✓ | | | ✓ |
| `audit:read` | `admin:audit:read` | ✓ | | | | |
| `refunds:approve` | `admin:refunds:approve` | ✓ | | | ✓ | ✓ |

## Rules behind the matrix

- **Deny by default.** Unknown roles, missing roles and unknown operations are denied.
- **Audit reads are admin-only.** Audit records are sensitive; no other role reads them.
- **Restoration mirrors suspension.** Only admins can suspend or restore a user, so
  reversing a restriction is never easier than applying it.
- **Dual approval** applies to high-risk operations (`X-Approval-Actor`, see
  `adminScope.middleware.ts`).
- **Self-action is refused** for suspension, restoration and role changes.

## Changing the matrix

Change `OPERATION_PERMISSIONS` in `adminPermissions.ts` and `ROLE_SCOPES` in
`adminScopes.ts` in the same change. The consistency test must pass.
