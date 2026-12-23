import { describe, expect, it } from 'bun:test';
import {
  bookingWorkflowTotal,
  notificationBacklogSize,
  notificationWorkflowTotal,
  paymentWorkflowTotal,
  recordWorkflowMetric,
  syncRetriesTotal,
  syncWorkflowTotal,
  toBoundedLabel,
} from '../../src/middleware/metrics.middleware.js';

describe('business-critical workflow metrics (#1217)', () => {
  it('collapses high-cardinality or unknown labels to "other"', () => {
    expect(toBoundedLabel('paymentOperation', 'create')).toBe('create');
    expect(toBoundedLabel('paymentOperation', 'booking-12345-uuid')).toBe('other');
    expect(toBoundedLabel('providerClass', 'stellar')).toBe('stellar');
    expect(toBoundedLabel('providerClass', 'GABC123SECRETADDRESS')).toBe('other');
    expect(toBoundedLabel('notificationChannel', 'email')).toBe('email');
    expect(toBoundedLabel('syncWorkflow', 'escrow_reconciliation')).toBe('escrow_reconciliation');
  });

  it('records booking, payment, notification, and sync metrics without leaking IDs', () => {
    recordWorkflowMetric({
      kind: 'booking',
      stage: 'confirmed',
      outcome: 'success',
      durationSeconds: 0.42,
    });
    recordWorkflowMetric({
      kind: 'payment',
      operation: 'release',
      providerClass: 'stellar',
      outcome: 'success',
      durationSeconds: 1.25,
    });
    recordWorkflowMetric({
      kind: 'notification',
      channel: 'email',
      outcome: 'failure',
      backlogSize: 4,
    });
    recordWorkflowMetric({
      kind: 'sync',
      workflow: 'escrow_reconciliation',
      outcome: 'retry',
      durationSeconds: 0.8,
      retry: true,
    });

    expect(
      bookingWorkflowTotal.values.get('outcome="success",stage="confirmed"')?.value,
    ).toBeGreaterThanOrEqual(1);
    expect(
      paymentWorkflowTotal.values.get(
        'operation="release",outcome="success",provider_class="stellar"',
      )?.value,
    ).toBeGreaterThanOrEqual(1);
    expect(
      notificationWorkflowTotal.values.get('channel="email",outcome="failure"')?.value,
    ).toBeGreaterThanOrEqual(1);
    expect(notificationBacklogSize.values.get('channel="email"')?.value).toBe(4);
    expect(
      syncWorkflowTotal.values.get('outcome="retry",workflow="escrow_reconciliation"')?.value,
    ).toBeGreaterThanOrEqual(1);
    expect(
      syncRetriesTotal.values.get('workflow="escrow_reconciliation"')?.value,
    ).toBeGreaterThanOrEqual(1);
  });
});
