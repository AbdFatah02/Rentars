/**
 * @deprecated Use `requireAdminRole` from `adminScope.middleware.ts` instead.
 *
 * This file is kept for backwards compatibility. It re-exports `requireAdminRole`
 * (which accepts the full admin-family role set: admin | moderator | support | finance)
 * and the `AdminRequest` type from the new scoped middleware.
 *
 * Old single-role check (role === 'admin' only) has been replaced with the
 * multi-role system. Any route that was previously using `requireAdmin` should
 * be migrated to `requireAdminRole` + `requireScope(scope)`.
 */

export {
  requireAdminRole as requireAdmin,
  type AdminRequest,
} from './adminScope.middleware.js';

import type { NextFunction, Response } from 'express';
import { requireAdminRole, requireScope, type AdminRequest } from './adminScope.middleware.js';

/**
 * Roles permitted to triage the moderation/report queue and resolve reports.
 * Support and finance roles are intentionally excluded: they must never see
 * reporter identifying details or resolve reports.
 */
export const REPORT_MODERATOR_ROLES = ['admin', 'moderator'] as const;

/**
 * Gate for report queue listing/filtering endpoints.
 * Requires an admin-family JWT AND a role within REPORT_MODERATOR_ROLES.
 */
export function requireReportQueueAccess(
  req: AdminRequest,
  res: Response,
  next: NextFunction,
): void {
  requireAdminRole(req, res, () => {
    const role = req.adminRole ?? '';
    if (!(REPORT_MODERATOR_ROLES as readonly string[]).includes(role)) {
      res.status(403).json({
        error: {
          code: 'FORBIDDEN',
          message: 'Moderator role required to access the report queue.',
        },
      });
      return;
    }
    next();
  });
}

/**
 * Gate for report resolution endpoints.
 * Requires an admin-family JWT, a moderator-family role, and the
 * `admin:reports:resolve` scope (which also enforces dual approval where configured).
 */
export function requireReportResolutionAccess() {
  return [
    requireAdminRole,
    (req: AdminRequest, res: Response, next: NextFunction): void => {
      const role = req.adminRole ?? '';
      if (!(REPORT_MODERATOR_ROLES as readonly string[]).includes(role)) {
        res.status(403).json({
          error: {
            code: 'FORBIDDEN',
            message: 'Moderator role required to resolve reports.',
          },
        });
        return;
      }
      next();
    },
    requireScope('admin:reports:resolve' as never),
  ] as const;
}
