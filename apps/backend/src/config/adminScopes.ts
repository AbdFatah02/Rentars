/**
 * Admin Scope Definitions
 *
 * Every admin action requires a specific scope. Scopes follow the principle
 * of least privilege: a "moderator" can manage content and disputes but
 * cannot touch financial records or irreversible user actions.
 *
 * ROLE → SCOPES mapping:
 *
 *   admin       — all scopes (full platform access)
 *   moderator   — content moderation, dispute management, search analytics
 *   support     — read-only user/booking/property lookup, rate-limit summary
 *   finance     — refund approvals, reconciliation, ledger adjustments (dual-approval required)
 *
 * The JWT `role` claim carries one of: "admin" | "moderator" | "support" | "finance".
 * Sub-roles are additive: a user can only have one role.
 *
 * HIGH-RISK actions (DUAL_APPROVAL_REQUIRED) additionally require an
 * `X-Approval-Actor` header containing the ID of a second admin who has
 * pre-approved the action out-of-band. The approving actor must be different
 * from the requesting actor and must hold a role with the same scope.
 */

// ── Scope identifiers ─────────────────────────────────────────────────────────

export type AdminScope =
  // Dashboard & analytics
  | 'admin:dashboard:read'
  | 'admin:analytics:read'     // aggregate-only analytics (cohort suppression enforced)
  | 'admin:analytics:raw'      // ELEVATED: raw event access, documented purpose required (#983)
  // User management
  | 'admin:users:read'
  | 'admin:users:suspend'      // HIGH-RISK: irreversible user impact
  | 'admin:users:activate'
  | 'admin:users:role'         // role assignment: admin only, transition matrix enforced (#916)
  // Property management
  | 'admin:properties:read'
  | 'admin:properties:suspend'
  | 'admin:properties:activate'
  | 'admin:properties:feature'
  | 'admin:properties:moderate_images' // approve / reject / remove property photos (#922)
  | 'admin:properties:bulk_moderate'   // bulk status changes with version checks (#979)
  // Booking management
  | 'admin:bookings:read'
  // Dispute management
  | 'admin:disputes:read'
  | 'admin:disputes:evidence'  // access dispute evidence attachments (#980)
  | 'admin:disputes:resolve'   // HIGH-RISK: financial settlement
  // Audit logs
  | 'admin:audit:read'
  // Rate limits
  | 'admin:ratelimits:read'
  // Refund / financial
  | 'admin:refunds:approve'    // HIGH-RISK: financial action, dual-approval required
  | 'admin:reconciliation:read'
  | 'admin:reconciliation:write'  // retry / escalate reconciliation cases
  // Email delivery tracking (added: feature 1)
  | 'admin:email:read'
  // Notification monitoring (added: feature 2)
  | 'admin:notifications:read'
  // Abuse reports (added: feature 4)
  | 'admin:abuse:read'
  // Reported message evidence (issue #960): restricted to authorized reviewers
  | 'admin:moderation:messages:evidence';

// ── Scopes that require dual approval ────────────────────────────────────────

export const DUAL_APPROVAL_REQUIRED = new Set<AdminScope>([
  'admin:disputes:resolve',
  'admin:refunds:approve',
  'admin:users:suspend',
  'admin:ledger:adjust',
]);

// ── Role → Scope mapping ──────────────────────────────────────────────────────

export type AdminRole = 'admin' | 'moderator' | 'support' | 'finance';

export const ROLE_SCOPES: Record<AdminRole, AdminScope[]> = {
  admin: [
    'admin:dashboard:read',
    'admin:analytics:read',
    'admin:analytics:raw',
    'admin:users:read',
    'admin:users:suspend',
    'admin:users:activate',
    'admin:users:role',
    'admin:properties:read',
    'admin:properties:suspend',
    'admin:properties:activate',
    'admin:properties:feature',
    'admin:properties:moderate_images',
    'admin:properties:bulk_moderate',
    'admin:bookings:read',
    'admin:disputes:read',
    'admin:disputes:evidence',
    'admin:disputes:resolve',
    'admin:audit:read',
    'admin:ratelimits:read',
    'admin:refunds:approve',
    'admin:reconciliation:read',
    'admin:reconciliation:write',
    'admin:email:read',
    'admin:notifications:read',
    'admin:abuse:read',
    'admin:moderation:messages:evidence',
  ],
  moderator: [
    'admin:dashboard:read',
    'admin:analytics:read',
    'admin:users:read',
    'admin:properties:read',
    'admin:properties:suspend',
    'admin:properties:activate',
    'admin:properties:feature',
    'admin:properties:moderate_images',
    'admin:properties:bulk_moderate',
    'admin:bookings:read',
    'admin:disputes:read',
    'admin:disputes:evidence',
    'admin:disputes:resolve',
    'admin:audit:read',
    'admin:notifications:read',
    'admin:abuse:read',
    'admin:moderation:messages:evidence',
  ],
  support: [
    'admin:users:read',
    'admin:properties:read',
    'admin:bookings:read',
    'admin:disputes:read',
    'admin:ratelimits:read',
    'admin:audit:read',
    'admin:abuse:read',
    'admin:reconciliation:read',  // read-only view for support investigation (#772)
  ],
  finance: [
    'admin:bookings:read',
    'admin:disputes:read',
    'admin:refunds:approve',
    'admin:reconciliation:read',
    'admin:reconciliation:write', // retry / escalate / resolve (#772)
    'admin:audit:read',
  ],
};

/**
 * Returns true if the given role has the requested scope.
 *
 * Scopes are always matched against the explicit per-role list in
 * ROLE_SCOPES — there is no wildcard (`admin:*`) fallback. An unknown role
 * or an unlisted scope is denied.
 */
export function roleHasScope(role: string, scope: AdminScope): boolean {
  const known = role as AdminRole;
  if (!(known in ROLE_SCOPES)) return false;
  return ROLE_SCOPES[known].includes(scope);
}

/**
 * Returns the explicit, least-privilege scope list for a role.
 * Unknown roles receive an empty list (deny by default).
 */
export function getScopesForRole(role: string): AdminScope[] {
  const known = role as AdminRole;
  if (!(known in ROLE_SCOPES)) return [];
  return [...ROLE_SCOPES[known]];
}
