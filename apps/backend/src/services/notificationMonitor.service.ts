/**
 * Notification Monitor Service
 *
 * Provides observability metrics for the notification delivery pipeline:
 *
 *  - recordDeliveryAttempt()  — called by notification workers before sending
 *  - updateDeliveryOutcome()  — called after send completes (success or failure)
 *  - rollupHourlyStats()      — aggregates raw log into notification_channel_stats
 *  - getDashboardMetrics()    — admin dashboard: queue depth, latency, failure rates
 *  - getChannelBreakdown()    — failure counts grouped by channel + template
 *  - getRetryBacklog()        — records pending retry past their scheduled time
 *
 * Payloads (message content) are never stored or returned.
 * User IDs are stored only for retention-policy targeting and never exposed
 * in aggregated dashboard responses.
 */

import { supabase } from '../config/supabase.js';
import type { ServiceResponse } from './index.js';
import {
  notificationWorkflowTotal,
  notificationWorkflowDuration,
  notificationBacklogSize,
} from '../observability/metrics.js';

// ─── Types ─────────────────────────────────────────────────────────────────────

export type NotificationChannel = 'in_app' | 'email' | 'push';
export type NotificationDeliveryStatus =
  | 'queued'
  | 'sent'
  | 'delivered'
  | 'failed'
  | 'suppressed'
  | 'skipped';

export type FailureCategory =
  | 'provider_unavailable'
  | 'rate_limited'
  | 'invalid_token'
  | 'suppressed'
  | 'timeout'
  | 'unknown';

export interface DeliveryLogRecord {
  id: string;
  notification_id: string | null;
  user_id: string | null;
  notification_type: string;
  channel: NotificationChannel;
  template_key: string | null;
  enqueued_at: string;
  sent_at: string | null;
  delivered_at: string | null;
  failed_at: string | null;
  queue_latency_ms: number | null;
  delivery_latency_ms: number | null;
  status: NotificationDeliveryStatus;
  attempt_count: number;
  last_error: string | null;
  next_retry_at: string | null;
  failure_category: FailureCategory | null;
}

export interface DashboardMetrics {
  windowHours: number;
  since: string;
  queueDepth: number;              // records in 'queued' state
  totalSent: number;
  totalDelivered: number;
  totalFailed: number;
  totalSuppressed: number;
  overallFailureRate: number;      // 0.0 – 1.0
  avgQueueLatencyMs: number | null;
  avgDeliveryLatencyMs: number | null;
  retryBacklogCount: number;       // queued records past their next_retry_at
  byChannel: ChannelMetrics[];
}

export interface ChannelMetrics {
  channel: NotificationChannel;
  sent: number;
  delivered: number;
  failed: number;
  suppressed: number;
  failureRate: number;
  avgQueueLatencyMs: number | null;
}

export interface FailureBreakdownRow {
  channel: NotificationChannel;
  notification_type: string;
  failure_category: FailureCategory | null;
  count: number;
}

export interface RetryBacklogRow {
  id: string;
  notification_type: string;
  channel: NotificationChannel;
  attempt_count: number;
  next_retry_at: string;
  last_error: string | null;
}

export interface DeadLetterRow {
  id: string;
  notification_type: string;
  channel: NotificationChannel;
  attempt_count: number;
  dead_lettered_at: string;
  failure_category: FailureCategory | null;
  age_minutes: number;
}

export interface DeadLetterSummary {
  total: number;
  agedCount: number;
  oldestAgeMinutes: number | null;
  byChannel: Array<{ channel: NotificationChannel; count: number }>;
  byFailureCategory: Array<{ failure_category: FailureCategory | null; count: number }>;
}

export interface RetryLagMetrics {
  backlogCount: number;
  oldestRetryAgeMinutes: number | null;
  p95RetryAgeMinutes: number | null;
  avgRetryAgeMinutes: number | null;
  maxAttemptsObserved: number;
}

export interface DeadLetterAlertThresholds {
  /** A dead letter older than this is considered "aged" and requires operator action. */
  agedMinutes: number;
  /** Total dead letters at or above this count triggers an alert. */
  totalCount: number;
}

export const DEFAULT_DEAD_LETTER_THRESHOLDS: DeadLetterAlertThresholds = {
  agedMinutes: 60,
  totalCount: 25,
};

export interface DeadLetterAlert {
  triggered: boolean;
  reasons: string[];
  agedCount: number;
  total: number;
  thresholds: DeadLetterAlertThresholds;
}

// ─── Recording ────────────────────────────────────────────────────────────────

export interface RecordAttemptInput {
  notificationId?: string;
  userId?: string;
  notificationType: string;
  channel: NotificationChannel;
  templateKey?: string;
}

/**
 * Insert a delivery log record in the 'queued' state.
 * Returns the record ID so the caller can later call updateDeliveryOutcome().
 */
export async function recordDeliveryAttempt(
  input: RecordAttemptInput,
): Promise<ServiceResponse<string>> {
  const { data, error } = await supabase
    .from('notification_delivery_log')
    .insert({
      notification_id: input.notificationId ?? null,
      user_id: input.userId ?? null,
      notification_type: input.notificationType,
      channel: input.channel,
      template_key: input.templateKey ?? null,
      status: 'queued',
      attempt_count: 1,
    })
    .select('id')
    .single();

  if (error) return { success: false, error: error.message };

  // Privacy-safe: only bounded channel/outcome labels, never IDs.
  notificationWorkflowTotal.inc({ channel: input.channel, outcome: 'queued' });

  return { success: true, data: (data as { id: string }).id };
}

export interface UpdateOutcomeInput {
  logId: string;
  status: NotificationDeliveryStatus;
  sentAt?: string;
  deliveredAt?: string;
  failedAt?: string;
  lastError?: string;
  failureCategory?: FailureCategory;
  nextRetryAt?: string | null;
}

/**
 * Update the delivery outcome for a previously queued record.
 * Computes and stores queue/delivery latency automatically.
 */
export async function updateDeliveryOutcome(input: UpdateOutcomeInput): Promise<ServiceResponse<void>> {
  // Fetch enqueued_at so we can compute latencies
  const { data: existing, error: fetchError } = await supabase
    .from('notification_delivery_log')
    .select('enqueued_at, sent_at, channel')
    .eq('id', input.logId)
    .single();

  if (fetchError || !existing) {
    return { success: false, error: fetchError?.message ?? 'Record not found' };
  }

  const row = existing as { enqueued_at: string; sent_at: string | null; channel: NotificationChannel };
  const now = new Date();
  const sentAt = input.sentAt ? new Date(input.sentAt) : (input.status !== 'queued' ? now : null);

  const queueLatencyMs = sentAt
    ? sentAt.getTime() - new Date(row.enqueued_at).getTime()
    : null;

  const deliveryLatencyMs =
    input.deliveredAt && sentAt
      ? new Date(input.deliveredAt).getTime() - sentAt.getTime()
      : null;

  const { error } = await supabase
    .from('notification_delivery_log')
    .update({
      status: input.status,
      sent_at: input.sentAt ?? (sentAt ? sentAt.toISOString() : null),
      delivered_at: input.deliveredAt ?? null,
      failed_at: input.failedAt ?? (input.status === 'failed' ? now.toISOString() : null),
      queue_latency_ms: queueLatencyMs,
      delivery_latency_ms: deliveryLatencyMs,
      last_error: input.lastError ?? null,
      failure_category: input.failureCategory ?? null,
      next_retry_at: input.nextRetryAt ?? null,
    })
    .eq('id', input.logId);

  if (error) return { success: false, error: error.message };

  // Emit exactly one outcome counter per logical event, with bounded labels.
  notificationWorkflowTotal.inc({ channel: row.channel, outcome: input.status });

  // Observe stored latencies (seconds) rather than recomputing from wall clock.
  if (queueLatencyMs !== null && queueLatencyMs >= 0) {
    notificationWorkflowDuration.observe({ channel: row.channel }, queueLatencyMs / 1000);
  }
  if (deliveryLatencyMs !== null && deliveryLatencyMs >= 0) {
    notificationWorkflowDuration.observe({ channel: row.channel }, deliveryLatencyMs / 1000);
  }

  return { success: true };
}

// ─── Aggregation ──────────────────────────────────────────────────────────────

/**
 * Roll up raw delivery log rows into notification_channel_stats for the given hour.
 * Called by a scheduled job; also called on-demand when the dashboard detects
 * the last rollup is stale.
 *
 * @param hourBucket - ISO timestamp truncated to the hour, e.g. "2026-10-16T14:00:00Z"
 */
export async function rollupHourlyStats(hourBucket: string): Promise<ServiceResponse<void>> {
  const hourStart = new Date(hourBucket);
  const hourEnd = new Date(hourStart.getTime() + 3_600_000);

  const { data, error } = await supabase
    .from('notification_delivery_log')
    .select(
      'channel, notification_type, status, queue_latency_ms, delivery_latency_ms, attempt_count',
    )
    .gte('enqueued_at', hourStart.toISOString())
    .lt('enqueued_at', hourEnd.toISOString());

  if (error) return { success: false, error: error.message };

  const rows = (data ?? []) as Array<{
    channel: NotificationChannel;
    notification_type: string;
    status: NotificationDeliveryStatus;
    queue_latency_ms: number | null;
    delivery_latency_ms: number | null;
    attempt_count: number;
  }>;

  // Aggregate by (channel, notification_type)
  const buckets = new Map<
    string,
    {
      channel: NotificationChannel;
      notification_type: string;
      sent: number; delivered: number; failed: number; suppressed: number; retries: number;
      queueLatencies: number[]; deliveryLatencies: number[];
      emailBounced: number;
    }
  >();

  for (const row of rows) {
    const key = `${row.channel}::${row.notification_type}`;
    if (!buckets.has(key)) {
      buckets.set(key, {
        channel: row.channel,
        notification_type: row.notification_type,
        sent: 0, delivered: 0, failed: 0, suppressed: 0, retries: 0,
        queueLatencies: [], deliveryLatencies: [],
        emailBounced: 0,
      });
    }
    const b = buckets.get(key)!;

    if (row.status === 'sent' || row.status === 'delivered') b.sent++;
    if (row.status === 'delivered') b.delivered++;
    if (row.status === 'failed') b.failed++;
    if (row.status === 'suppressed') b.suppressed++;
    if (row.attempt_count > 1) b.retries++;
    if (row.queue_latency_ms !== null) b.queueLatencies.push(row.queue_latency_ms);
    if (row.delivery_latency_ms !== null) b.deliveryLatencies.push(row.delivery_latency_ms);
  }

  for (const bucket of buckets.values()) {
    const avg = (arr: number[]) =>
      arr.length > 0 ? arr.reduce((s, n) => s + n, 0) / arr.length : null;

    const p95 = (arr: number[]) => {
      if (arr.length === 0) return null;
      const sorted = [...arr].sort((a, b) => a - b);
      const idx = Math.ceil(sorted.length * 0.95) - 1;
      return sorted[Math.max(0, idx)] ?? null;
    };

    const total = bucket.sent + bucket.failed + bucket.suppressed;
    const bounceRate =
      bucket.channel === 'email' && total > 0
        ? (bucket.emailBounced + bucket.failed) / total
        : null;

    await supabase.from('notification_channel_stats').upsert(
      {
        hour_bucket: hourBucket,
        channel: bucket.channel,
        notification_type: bucket.notification_type,
        sent_count: bucket.sent,
        delivered_count: bucket.delivered,
        failed_count: bucket.failed,
        suppressed_count: bucket.suppressed,
        retry_count: bucket.retries,
        avg_queue_latency_ms: avg(bucket.queueLatencies),
        avg_delivery_latency_ms: avg(bucket.deliveryLatencies),
        p95_queue_latency_ms: p95(bucket.queueLatencies),
        bounce_rate: bounceRate,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'hour_bucket,channel,notification_type' },
    );
  }

  return { success: true };
}

// ─── Dashboard queries ────────────────────────────────────────────────────────

/**
 * Compute dashboard metrics from the raw delivery log over the given window.
 * For windows longer than 2 hours the pre-aggregated stats table is preferred.
 */
export async function getDashboardMetrics(
  windowHours = 24,
): Promise<ServiceResponse<DashboardMetrics>> {
  const since = new Date(Date.now() - windowHours * 3_600_000);
  const sinceISO = since.toISOString();

  const [rawResult, retryBacklogResult] = await Promise.all([
    supabase
      .from('notification_delivery_log')
      .select('channel, status, queue_latency_ms, delivery_latency_ms')
      .gte('enqueued_at', sinceISO),
    supabase
      .from('notification_delivery_log')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'queued')
      .lte('next_retry_at', new Date().toISOString()),
  ]);

  if (rawResult.error) return { success: false, error: rawResult.error.message };

  const rows = (rawResult.data ?? []) as Array<{
    channel: NotificationChannel;
    status: NotificationDeliveryStatus;
    queue_latency_ms: number | null;
    delivery_latency_ms: number | null;
  }>;

  let totalSent = 0, totalDelivered = 0, totalFailed = 0, totalSuppressed = 0, queueDepth = 0;
  const allQueueLatencies: number[] = [];
  const allDeliveryLatencies: number[] = [];

  const channelMap = new Map<
    NotificationChannel,
    { sent: number; delivered: number; failed: number; suppressed: number; queueLatencies: number[] }
  >();

  for (const row of rows) {
    if (row.status === 'queued') { queueDepth++; continue; }
    if (row.status === 'sent' || row.status === 'delivered') totalSent++;
    if (row.status === 'delivered') totalDelivered++;
    if (row.status === 'failed') totalFailed++;
    if (row.status === 'suppressed') totalSuppressed++;

    if (row.queue_latency_ms !== null) allQueueLatencies.push(row.queue_latency_ms);
    if (row.delivery_latency_ms !== null) allDeliveryLatencies.push(row.delivery_latency_ms);

    if (!channelMap.has(row.channel)) {
      channelMap.set(row.channel, { sent: 0, delivered: 0, failed: 0, suppressed: 0, queueLatencies: [] });
    }
    const ch = channelMap.get(row.channel)!;
    if (row.status === 'sent' || row.status === 'delivered') ch.sent++;
    if (row.status === 'delivered') ch.delivered++;
    if (row.status === 'failed') ch.failed++;
    if (row.status === 'suppressed') ch.suppressed++;
    if (row.queue_latency_ms !== null) ch.queueLatencies.push(row.queue_latency_ms);
  }

  const avg = (arr: number[]) =>
    arr.length > 0 ? Math.round(arr.reduce((s, n) => s + n, 0) / arr.length) : null;

  const byChannel: ChannelMetrics[] = Array.from(channelMap.entries()).map(([channel, m]) => ({
    channel,
    sent: m.sent,
    delivered: m.delivered,
    failed: m.failed,
    suppressed: m.suppressed,
    failureRate: m.sent + m.failed > 0 ? m.failed / (m.sent + m.failed) : 0,
    avgQueueLatencyMs: avg(m.queueLatencies),
  }));

  const overallTotal = totalSent + totalFailed + totalSuppressed;

  return {
    success: true,
    data: {
      windowHours,
      since: sinceISO,
      queueDepth,
      totalSent,
      totalDelivered,
      totalFailed,
      totalSuppressed,
      overallFailureRate: overallTotal > 0 ? totalFailed / overallTotal : 0,
      avgQueueLatencyMs: avg(allQueueLatencies),
      avgDeliveryLatencyMs: avg(allDeliveryLatencies),
      retryBacklogCount: retryBacklogResult.count ?? 0,
      byChannel,
    },
  };
}

/**
 * Returns failure counts grouped by (channel, notification_type, failure_category).
 * Used to identify which channel + template combination is failing.
 */
export async function getChannelBreakdown(
  windowHours = 24,
): Promise<ServiceResponse<FailureBreakdownRow[]>> {
  const since = new Date(Date.now() - windowHours * 3_600_000).toISOString();

  const { data, error } = await supabase
    .from('notification_delivery_log')
    .select('channel, notification_type, failure_category')
    .eq('status', 'failed')
    .gte('enqueued_at', since);

  if (error) return { success: false, error: error.message };

  // Aggregate client-side to avoid a raw SQL GROUP BY
  const counts = new Map<string, FailureBreakdownRow>();
  for (const row of (data ?? []) as Array<{
    channel: NotificationChannel;
    notification_type: string;
    failure_category: FailureCategory | null;
  }>) {
    const key = `${row.channel}::${row.notification_type}::${row.failure_category ?? 'unknown'}`;
    if (!counts.has(key)) {
      counts.set(key, {
        channel: row.channel,
        notification_type: row.notification_type,
        failure_category: row.failure_category,
        count: 0,
      });
    }
    counts.get(key)!.count++;
  }

  return {
    success: true,
    data: Array.from(counts.values()).sort((a, b) => b.count - a.count),
  };
}

/**
 * Returns delivery log records that are scheduled for retry but haven't
 * been picked up yet (i.e., next_retry_at is in the past and status is 'queued').
 */
export async function getRetryBacklog(limit = 50): Promise<ServiceResponse<RetryBacklogRow[]>> {
  const { data, error } = await supabase
    .from('notification_delivery_log')
    .select('id, notification_type, channel, attempt_count, next_retry_at, last_error')
    .eq('status', 'queued')
    .not('next_retry_at', 'is', null)
    .lte('next_retry_at', new Date().toISOString())
    .order('next_retry_at', { ascending: true })
    .limit(Math.min(limit, 200));

  if (error) return { success: false, error: error.message };

  const backlog = (data ?? []) as RetryBacklogRow[];
  notificationBacklogSize.set(backlog.length);

  return { success: true, data: backlog };
}

// ─── Dead-letter visibility ───────────────────────────────────────────────────

/**
 * Returns dead-lettered delivery records (terminal failures that will not be
 * retried). Only bounded metadata is returned — never message content, payloads,
 * provider credentials, or recipient addresses.
 */
export async function getDeadLetters(
  limit = 50,
  minAgeMinutes = 0,
): Promise<ServiceResponse<DeadLetterRow[]>> {
  const cutoff = new Date(Date.now() - minAgeMinutes * 60_000).toISOString();

  const { data, error } = await supabase
    .from('notification_delivery_log')
    .select('id, notification_type, channel, attempt_count, dead_lettered_at, failure_category')
    .eq('status', 'dead_letter')
    .not('dead_lettered_at', 'is', null)
    .lte('dead_lettered_at', cutoff)
    .order('dead_lettered_at', { ascending: true })
    .limit(Math.min(limit, 200));

  if (error) return { success: false, error: error.message };

  const now = Date.now();
  const rows = ((data ?? []) as Array<{
    id: string;
    notification_type: string;
    channel: NotificationChannel;
    attempt_count: number;
    dead_lettered_at: string;
    failure_category: FailureCategory | null;
  }>).map((row) => ({
    ...row,
    age_minutes: Math.max(0, Math.round((now - new Date(row.dead_lettered_at).getTime()) / 60_000)),
  }));

  return { success: true, data: rows };
}

/**
 * Aggregate dead-letter counts by channel and failure category, plus aged counts.
 * Safe for operator dashboards: no user identifiers or message content.
 */
export async function getDeadLetterSummary(
  agedMinutes = DEFAULT_DEAD_LETTER_THRESHOLDS.agedMinutes,
): Promise<ServiceResponse<DeadLetterSummary>> {
  const { data, error } = await supabase
    .from('notification_delivery_log')
    .select('channel, failure_category, dead_lettered_at')
    .eq('status', 'dead_letter')
    .not('dead_lettered_at', 'is', null);

  if (error) return { success: false, error: error.message };

  const rows = (data ?? []) as Array<{
    channel: NotificationChannel;
    failure_category: FailureCategory | null;
    dead_lettered_at: string;
  }>;

  const now = Date.now();
  const agedCutoffMs = agedMinutes * 60_000;

  const byChannelMap = new Map<NotificationChannel, number>();
  const byCategoryMap = new Map<string, { failure_category: FailureCategory | null; count: number }>();

  let agedCount = 0;
  let oldestAgeMinutes: number | null = null;

  for (const row of rows) {
    byChannelMap.set(row.channel, (byChannelMap.get(row.channel) ?? 0) + 1);

    const catKey = row.failure_category ?? 'unknown';
    if (!byCategoryMap.has(catKey)) {
      byCategoryMap.set(catKey, { failure_category: row.failure_category, count: 0 });
    }
    byCategoryMap.get(catKey)!.count++;

    const ageMs = now - new Date(row.dead_lettered_at).getTime();
    if (ageMs >= agedCutoffMs) agedCount++;
    const ageMinutes = Math.max(0, Math.round(ageMs / 60_000));
    if (oldestAgeMinutes === null || ageMinutes > oldestAgeMinutes) oldestAgeMinutes = ageMinutes;
  }

  return {
    success: true,
    data: {
      total: rows.length,
      agedCount,
      oldestAgeMinutes,
      byChannel: Array.from(byChannelMap.entries())
        .map(([channel, count]) => ({ channel, count }))
        .sort((a, b) => b.count - a.count),
      byFailureCategory: Array.from(byCategoryMap.values()).sort((a, b) => b.count - a.count),
    },
  };
}

/**
 * Retry lag metrics: how far past their scheduled retry time queued records are,
 * plus the highest attempt count observed. Used to detect stuck retry workers.
 */
export async function getRetryLagMetrics(): Promise<ServiceResponse<RetryLagMetrics>> {
  const nowISO = new Date().toISOString();

  const { data, error } = await supabase
    .from('notification_delivery_log')
    .select('next_retry_at, attempt_count')
    .eq('status', 'queued')
    .not('next_retry_at', 'is', null)
    .lte('next_retry_at', nowISO)
    .order('next_retry_at', { ascending: true })
    .limit(1000);

  if (error) return { success: false, error: error.message };

  const rows = (data ?? []) as Array<{ next_retry_at: string; attempt_count: number }>;
  const now = Date.now();

  const ages = rows
    .map((r) => Math.max(0, (now - new Date(r.next_retry_at).getTime()) / 60_000))
    .sort((a, b) => a - b);

  const avg = ages.length > 0 ? ages.reduce((s, n) => s + n, 0) / ages.length : null;
  const p95 =
    ages.length > 0 ? ages[Math.max(0, Math.ceil(ages.length * 0.95) - 1)] ?? null : null;
  const maxAttemptsObserved = rows.reduce((m, r) => Math.max(m, r.attempt_count ?? 0), 0);

  return {
    success: true,
    data: {
      backlogCount: rows.length,
      oldestRetryAgeMinutes: ages.length > 0 ? Math.round(ages[ages.length - 1]) : null,
      p95RetryAgeMinutes: p95 !== null ? Math.round(p95) : null,
      avgRetryAgeMinutes: avg !== null ? Math.round(avg) : null,
      maxAttemptsObserved,
    },
  };
}

/**
 * Evaluate dead-letter alert thresholds. Returns a structured alert payload that
 * callers can forward to their alerting sink (e.g. PagerDuty, Slack, log-based alert).
 * Contains no message content or secrets.
 */
export async function evaluateDeadLetterAlerts(
  thresholds: DeadLetterAlertThresholds = DEFAULT_DEAD_LETTER_THRESHOLDS,
): Promise<ServiceResponse<DeadLetterAlert>> {
  const summaryResult = await getDeadLetterSummary(thresholds.agedMinutes);
  if (!summaryResult.success || !summaryResult.data) {
    return { success: false, error: summaryResult.error ?? 'Failed to load dead-letter summary' };
  }

  const summary = summaryResult.data;
  const reasons: string[] = [];

  if (summary.agedCount > 0) {
    reasons.push(
      `${summary.agedCount} dead-letter record(s) older than ${thresholds.agedMinutes} minute(s)`,
    );
  }
  if (summary.total >= thresholds.totalCount) {
    reasons.push(
      `dead-letter total ${summary.total} reached threshold ${thresholds.totalCount}`,
    );
  }

  return {
    success: true,
    data: {
      triggered: reasons.length > 0,
      reasons,
      agedCount: summary.agedCount,
      total: summary.total,
      thresholds,
    },
  };
}
