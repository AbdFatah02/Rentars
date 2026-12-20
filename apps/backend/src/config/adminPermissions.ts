/**
 * Operation-to-role permission matrix for admin operations (issue #1171).
 *
 * Every privileged admin operation has exactly one entry here. Controllers
 * call `canPerform(role, operation)` after authentication and before any
 * sensitive data is read or mutated, and route guards enforce the matching
 * scope from `adminScopes.ts`. The two must agree: the consistency test in
 * `tests/unit/adminPermissions.test.ts` fails if a role is granted an
 * operation here without the matching scope in `ROLE_SCOPES` (or vice versa),
 * so a UI control, a route and a controller cannot drift apart silently.
 *
 * Least privilege, in short:
 *  - admin      : every operation.
 *  - moderator  : content and dispute operations, plus read-only user lookup.
 *  - support    : read-only lookup plus escrow reconciliation read.
 *  - finance    : bookings/disputes read and refund approval.
 *
 * Restoring a suspended account is admin-only on purpose: reversing a
 * restriction must never be easier than applying it (see #1173).
 */

import type { AdminRole, AdminScope } from './adminScopes.js';

export type AdminOperation =
  | 'dashboard:read'
  | 'users:read'
  | 'users:suspend'
  | 'users:restore'
  | 'users:change_role'
  | 'properties:read'
  | 'properties:suspend'
  | 'properties:activate'
  | 'properties:bulk_moderate'
  | 'bookings:read'
  | 'bookings:escrow_read'
  | 'disputes:read'
  | 'disputes:resolve'
  | 'audit:read'
  | 'refunds:approve';

export interface OperationPermission {
  /** Scope a route guard must also enforce for this operation. */
  scope: AdminScope;
  /** Roles permitted to perform the operation. Deny by default. */
  roles: readonly AdminRole[];
  /** True when the operation is high-risk and needs dual approval at the route. */
  dualApproval: boolean;
}

export const OPERATION_PERMISSIONS: Record<AdminOperation, OperationPermission> = {
  'dashboard:read': { scope: 'admin:dashboard:read', roles: ['admin', 'moderator'], dualApproval: false },
  'users:read': { scope: 'admin:users:read', roles: ['admin', 'moderator', 'support'], dualApproval: false },
  'users:suspend': { scope: 'admin:users:suspend', roles: ['admin'], dualApproval: true },
  'users:restore': { scope: 'admin:users:activate', roles: ['admin'], dualApproval: false },
  'users:change_role': { scope: 'admin:users:role', roles: ['admin'], dualApproval: false },
  'properties:read': { scope: 'admin:properties:read', roles: ['admin', 'moderator', 'support'], dualApproval: false },
  'properties:suspend': { scope: 'admin:properties:suspend', roles: ['admin', 'moderator'], dualApproval: false },
  'properties:activate': { scope: 'admin:properties:activate', roles: ['admin', 'moderator'], dualApproval: false },
  'properties:bulk_moderate': {
    scope: 'admin:properties:bulk_moderate',
    roles: ['admin', 'moderator'],
    dualApproval: false,
  },
  'bookings:read': { scope: 'admin:bookings:read', roles: ['admin', 'moderator', 'support', 'finance'], dualApproval: false },
  'bookings:escrow_read': {
    scope: 'admin:reconciliation:read',
    roles: ['admin', 'support', 'finance'],
    dualApproval: false,
  },
  'disputes:read': { scope: 'admin:disputes:read', roles: ['admin', 'moderator', 'support', 'finance'], dualApproval: false },
  'disputes:resolve': { scope: 'admin:disputes:resolve', roles: ['admin', 'moderator'], dualApproval: true },
  'audit:read': { scope: 'admin:audit:read', roles: ['admin'], dualApproval: false },
  'refunds:approve': { scope: 'admin:refunds:approve', roles: ['admin', 'finance'], dualApproval: true },
};

/**
 * True only if `role` is explicitly listed for `operation`.
 * Unknown roles, missing roles and unknown operations are all denied.
 */
export function canPerform(role: string | null | undefined, operation: AdminOperation): boolean {
  const entry = OPERATION_PERMISSIONS[operation];
  if (!entry || typeof role !== 'string') return false;
  return (entry.roles as readonly string[]).includes(role);
}
