/**
 * User moderation service: suspension and restoration of user accounts (#1173).
 *
 * The decisions are made by the pure policy functions in
 * `config/roleTransitions.ts` (`evaluateSuspension`, `evaluateRestoration`).
 * This module loads the facts those functions need (active bookings, open
 * disputes), applies the change with a compare-and-set write, and records the
 * outcome in the audit trail with the reason and request id.
 *
 * Effects of `users.status = 'suspended'` (see roleTransitions.ts):
 *   - login is refused (auth.service checks status and suspended_at);
 *   - new bookings are refused (booking.service calls isUserSuspended);
 *   - sending messages is refused (message.service calls isUserSuspended);
 *   - new payments are refused (payment.service);
 *   - existing bookings are NOT cancelled, and held funds are NOT released.
 */

import { supabase } from '@/config/supabase.js';
import {
  evaluateRestoration,
  evaluateSuspension,
  type ModerationDecision,
} from '@/config/roleTransitions.js';
import { ACTIVE_BOOKING_STATUSES } from '@/utils/bookingStatus.js';
import { auditLogger } from '@/services/auditLogger.service.js';

/** Statuses that mean the account is restricted. */
const SUSPENDED = 'suspended';
const ACTIVE = 'active';

/** Human-readable consequences returned to the operator and shown in the UI. */
export const SUSPENSION_EFFECTS = [
  'The user cannot sign in until the account is restored.',
  'The user cannot create new bookings or send new messages.',
  'New payments from the user are refused.',
  'Existing bookings are not cancelled, and funds already held are not released.',
] as const;

export const RESTORATION_EFFECTS = [
  'The user can sign in, book, message and receive payouts again.',
  'Bookings, messages and payments are not changed retroactively.',
  'Funds held in escrow are not released by this action.',
] as const;

export interface ModerationParams {
  actorId: string;
  actorRole: string | null | undefined;
  targetId: string;
  reason: string | null | undefined;
  requestId?: string;
  ip?: string;
}

export type ModerationResult =
  | {
      ok: true;
      previousStatus: string;
      status: string;
      effects: readonly string[];
    }
  | {
      ok: false;
      status: 403 | 404 | 409 | 422 | 500;
      code: string;
      message: string;
    };

/** HTTP status for each policy denial code. */
const STATUS_BY_DENIAL: Record<string, 403 | 409 | 422> = {
  ACTOR_NOT_ADMIN: 403,
  SELF_SUSPENSION: 403,
  SELF_RESTORATION: 403,
  UNKNOWN_STATUS: 409,
  ALREADY_SUSPENDED: 409,
  NOT_SUSPENDED: 409,
  ACTIVE_BOOKINGS: 409,
  ACTIVE_DISPUTES: 409,
  REASON_REQUIRED: 422,
};

function denial(decision: Extract<ModerationDecision<string>, { allowed: false }>): ModerationResult {
  return {
    ok: false,
    status: STATUS_BY_DENIAL[decision.code] ?? 409,
    code: decision.code,
    message: decision.message,
  };
}

/**
 * Whether a user account is currently restricted. Fails closed: if the status
 * cannot be read, the account is treated as suspended rather than allowed to act.
 */
export async function isUserSuspended(userId: string): Promise<boolean> {
  if (!userId) return false;
  const { data, error } = await supabase
    .from('users')
    .select('status, suspended_at')
    .eq('id', userId)
    .maybeSingle();
  if (error) return true;
  const row = data as { status?: string; suspended_at?: string | null } | null;
  if (!row) return false;
  return row.status === SUSPENDED || Boolean(row.suspended_at);
}

/**
 * Count the user's bookings whose status is in `statuses`, counting both
 * bookings made by the user and bookings on properties the user owns.
 */
async function countBookingsFor(
  userId: string,
  statuses: readonly string[],
): Promise<{ count: number; error?: string }> {
  const { data: owned, error: ownedError } = await supabase
    .from('properties')
    .select('id')
    .eq('owner_id', userId);
  if (ownedError) return { count: 0, error: ownedError.message };

  const propertyIds = ((owned ?? []) as Array<{ id: string }>).map((p) => p.id);

  const [asTenant, asHost] = await Promise.all([
    supabase.from('bookings').select('id').eq('user_id', userId).in('status', [...statuses]),
    propertyIds.length > 0
      ? supabase.from('bookings').select('id').in('property_id', propertyIds).in('status', [...statuses])
      : Promise.resolve({ data: [], error: null }),
  ]);

  if (asTenant.error) return { count: 0, error: asTenant.error.message };
  if (asHost.error) return { count: 0, error: asHost.error.message };

  const ids = new Set<string>();
  for (const row of (asTenant.data ?? []) as Array<{ id: string }>) ids.add(row.id);
  for (const row of (asHost.data ?? []) as Array<{ id: string }>) ids.add(row.id);
  return { count: ids.size };
}

async function auditModeration(
  params: ModerationParams,
  action: 'admin.user_suspend' | 'admin.user_activate',
  outcome: { success: boolean; error?: string },
  meta: Record<string, unknown>,
): Promise<void> {
  await auditLogger.log({
    actorId: params.actorId,
    actorRole: params.actorRole ?? undefined,
    action,
    resourceType: 'user',
    resourceId: params.targetId,
    ip: params.ip,
    requestId: params.requestId,
    success: outcome.success,
    error: outcome.error,
    meta: { reason: params.reason ?? null, ...meta },
  });
}

interface TargetRow {
  id: string;
  status: string;
}

async function loadTarget(targetId: string): Promise<{ target?: TargetRow; error?: string }> {
  const { data, error } = await supabase
    .from('users')
    .select('id, status')
    .eq('id', targetId)
    .maybeSingle();
  if (error) return { error: error.message };
  return { target: (data as TargetRow | null) ?? undefined };
}

/**
 * Suspend a user account. Requires an admin actor (checked here against the
 * role the caller supplies from the verified token), a non-blank reason, a
 * different target, and no active bookings. The update is a compare-and-set on
 * the status that was read, so a concurrent change is reported, not overwritten.
 */
export async function suspendUserAccount(params: ModerationParams): Promise<ModerationResult> {
  const { target, error } = await loadTarget(params.targetId);
  if (error) return { ok: false, status: 500, code: 'DB_ERROR', message: 'Could not load the user.' };
  if (!target) return { ok: false, status: 404, code: 'USER_NOT_FOUND', message: 'User not found.' };

  const bookings = await countBookingsFor(target.id, ACTIVE_BOOKING_STATUSES);
  if (bookings.error) {
    return { ok: false, status: 500, code: 'DB_ERROR', message: 'Could not check active bookings.' };
  }

  const decision = evaluateSuspension({
    actorRole: params.actorRole,
    actorId: params.actorId,
    targetId: target.id,
    targetStatus: target.status,
    activeBookingCount: bookings.count,
    reason: params.reason,
  });
  if (!decision.allowed) {
    await auditModeration(params, 'admin.user_suspend', { success: false, error: decision.code }, {
      previous_status: target.status,
      denial: decision.code,
    });
    return denial(decision);
  }

  const now = new Date().toISOString();
  const { data: updated, error: updateError } = await supabase
    .from('users')
    .update({
      status: SUSPENDED,
      suspended_at: now,
      suspended_by: params.actorId,
      suspension_reason: params.reason?.trim(),
    })
    .eq('id', target.id)
    .eq('status', target.status)
    .select('id')
    .maybeSingle();

  if (updateError) {
    return { ok: false, status: 500, code: 'DB_ERROR', message: 'Suspension could not be saved.' };
  }
  if (!updated) {
    return {
      ok: false,
      status: 409,
      code: 'CONCURRENT_UPDATE',
      message: 'The account changed while this request was processing. Reload and try again.',
    };
  }

  await auditModeration(params, 'admin.user_suspend', { success: true }, {
    previous_status: target.status,
    new_status: SUSPENDED,
    reversible: true,
    active_bookings_checked: bookings.count,
  });

  return { ok: true, previousStatus: target.status, status: SUSPENDED, effects: SUSPENSION_EFFECTS };
}

/**
 * Restore a suspended account. Blocked while the user is party to an open
 * dispute, so held funds cannot be released before the dispute is resolved.
 * Clears `suspended_at` so login is allowed again.
 */
export async function restoreUserAccount(params: ModerationParams): Promise<ModerationResult> {
  const { target, error } = await loadTarget(params.targetId);
  if (error) return { ok: false, status: 500, code: 'DB_ERROR', message: 'Could not load the user.' };
  if (!target) return { ok: false, status: 404, code: 'USER_NOT_FOUND', message: 'User not found.' };

  const disputes = await countBookingsFor(target.id, ['Disputed']);
  if (disputes.error) {
    return { ok: false, status: 500, code: 'DB_ERROR', message: 'Could not check open disputes.' };
  }

  const decision = evaluateRestoration({
    actorRole: params.actorRole,
    actorId: params.actorId,
    targetId: target.id,
    targetStatus: target.status,
    activeDisputeCount: disputes.count,
    reason: params.reason,
  });
  if (!decision.allowed) {
    await auditModeration(params, 'admin.user_activate', { success: false, error: decision.code }, {
      previous_status: target.status,
      denial: decision.code,
    });
    return denial(decision);
  }

  const now = new Date().toISOString();
  const { data: updated, error: updateError } = await supabase
    .from('users')
    .update({
      status: ACTIVE,
      suspended_at: null,
      restored_by: params.actorId,
      restored_at: now,
      restoration_reason: params.reason?.trim(),
    })
    .eq('id', target.id)
    .eq('status', target.status)
    .select('id')
    .maybeSingle();

  if (updateError) {
    return { ok: false, status: 500, code: 'DB_ERROR', message: 'Restoration could not be saved.' };
  }
  if (!updated) {
    return {
      ok: false,
      status: 409,
      code: 'CONCURRENT_UPDATE',
      message: 'The account changed while this request was processing. Reload and try again.',
    };
  }

  await auditModeration(params, 'admin.user_activate', { success: true }, {
    previous_status: target.status,
    new_status: ACTIVE,
    funds_restored: false,
    open_disputes_checked: disputes.count,
  });

  return { ok: true, previousStatus: target.status, status: ACTIVE, effects: RESTORATION_EFFECTS };
}
