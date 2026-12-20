/**
 * Operation-level permission checks for admin controllers.
 *
 * Controllers name the operation they perform (e.g. `disputes:resolve`); this
 * module maps each operation onto the scope that guards it at the route layer
 * and checks the caller's role against ROLE_SCOPES. Routes and controllers
 * therefore agree on who may do what, and a controller cannot grant itself
 * more than its route allows.
 */

import { roleHasScope, type AdminScope } from './adminScopes.js';

export type AdminOperation =
  | 'analytics:raw'
  | 'audit:read'
  | 'bookings:read'
  | 'bookings:escrow_read'
  | 'dashboard:read'
  | 'disputes:read'
  | 'disputes:evidence'
  | 'disputes:resolve'
  | 'properties:read'
  | 'properties:suspend'
  | 'properties:activate'
  | 'refunds:approve'
  | 'users:read'
  | 'users:suspend'
  | 'users:restore'
  | 'users:change_role';

const OPERATION_SCOPE: Record<AdminOperation, AdminScope> = {
  'analytics:raw': 'admin:analytics:raw',
  'audit:read': 'admin:audit:read',
  'bookings:read': 'admin:bookings:read',
  'bookings:escrow_read': 'admin:bookings:read',
  'dashboard:read': 'admin:dashboard:read',
  'disputes:read': 'admin:disputes:read',
  'disputes:evidence': 'admin:disputes:evidence',
  'disputes:resolve': 'admin:disputes:resolve',
  'properties:read': 'admin:properties:read',
  'properties:suspend': 'admin:properties:suspend',
  'properties:activate': 'admin:properties:activate',
  'refunds:approve': 'admin:refunds:approve',
  'users:read': 'admin:users:read',
  'users:suspend': 'admin:users:suspend',
  'users:restore': 'admin:users:activate',
  'users:change_role': 'admin:users:role',
};

/** Returns true when `role` holds the scope that guards `operation`. */
export function canPerform(role: string | null | undefined, operation: AdminOperation): boolean {
  if (!role) return false;
  return roleHasScope(role, OPERATION_SCOPE[operation]);
}

/** The scope that guards an operation (exposed for tests and audit metadata). */
export function scopeForOperation(operation: AdminOperation): AdminScope {
  return OPERATION_SCOPE[operation];
}
