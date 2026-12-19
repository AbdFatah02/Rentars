/**
 * Canonical Zod schemas for Notification API shapes.
 *
 * Keep in sync with openapi.json #/components/schemas/Notification*.
 */

import { z } from 'zod';

// ── Enums ─────────────────────────────────────────────────────────────────────

export const NotificationTypeSchema = z.enum([
  'booking_created',
  'booking_confirmed',
  'booking_cancelled',
  'booking_completed',
  'booking_disputed',
  'payment_received',
  'payment_failed',
  'review_received',
  'review_response',
  'system',
]);

export const NotificationCategorySchema = z.enum([
  'booking',
  'payment',
  'account',
  'system',
]);

// ── Single notification ───────────────────────────────────────────────────────

export const NotificationSchema = z.object({
  id: z.string().uuid(),
  user_id: z.string().uuid(),
  type: NotificationTypeSchema,
  category: NotificationCategorySchema,
  data: z.record(z.unknown()).optional(),
  deep_link: z.string().max(2048).nullable().optional(),
  event_id: z.string().max(255).nullable().optional(),
  read: z.boolean(),
  created_at: z.string().datetime(),
  expires_at: z.string().datetime().nullable().optional(),
});

// ── List query / filters ──────────────────────────────────────────────────────

export const NotificationListQuerySchema = z.object({
  category: NotificationCategorySchema.optional(),
  type: NotificationTypeSchema.optional(),
  unread_only: z.coerce.boolean().optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().min(1).max(512).optional(),
});

// ── List response envelope ────────────────────────────────────────────────────

export const NotificationListResponseSchema = z.object({
  data: z.array(NotificationSchema),
  unread_count: z.number().int().min(0).optional(),
  total: z.number().int().min(0).optional(),
  page: z.number().int().min(1).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  has_more: z.boolean().optional(),
  cursor: z.string().nullable().optional(),
});

// ── Unread count response ─────────────────────────────────────────────────────

export const NotificationUnreadCountResponseSchema = z.object({
  unread_count: z.number().int().min(0),
  by_category: z
    .object({
      booking: z.number().int().min(0),
      payment: z.number().int().min(0),
      account: z.number().int().min(0),
      system: z.number().int().min(0),
    })
    .optional(),
});

// ── Mark-read requests ────────────────────────────────────────────────────────

export const NotificationMarkReadParamsSchema = z.object({
  id: z.string().uuid(),
});

export const NotificationBulkMarkReadRequestSchema = z
  .object({
    ids: z.array(z.string().uuid()).min(1).max(200).optional(),
    category: NotificationCategorySchema.optional(),
    before: z.string().datetime().optional(),
    all: z.boolean().optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.ids !== undefined ||
      value.category !== undefined ||
      value.before !== undefined ||
      value.all === true,
    {
      message:
        'Provide ids, category, before, or all=true to select notifications to mark as read',
    },
  );

export const NotificationBulkMarkReadResponseSchema = z.object({
  updated: z.number().int().min(0),
  unread_count: z.number().int().min(0),
});

// ── Type exports ──────────────────────────────────────────────────────────────

export type NotificationType = z.infer<typeof NotificationTypeSchema>;
export type NotificationCategory = z.infer<typeof NotificationCategorySchema>;
export type Notification = z.infer<typeof NotificationSchema>;
export type NotificationListQuery = z.infer<typeof NotificationListQuerySchema>;
export type NotificationListResponse = z.infer<typeof NotificationListResponseSchema>;
export type NotificationUnreadCountResponse = z.infer<
  typeof NotificationUnreadCountResponseSchema
>;
export type NotificationMarkReadParams = z.infer<typeof NotificationMarkReadParamsSchema>;
export type NotificationBulkMarkReadRequest = z.infer<
  typeof NotificationBulkMarkReadRequestSchema
>;
export type NotificationBulkMarkReadResponse = z.infer<
  typeof NotificationBulkMarkReadResponseSchema
>;