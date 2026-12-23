import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import yaml from 'js-yaml';

interface AlertRule {
  alert?: string;
  expr?: string;
  for?: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
}

interface AlertGroup {
  name: string;
  rules: AlertRule[];
}

interface AlertDoc {
  groups: AlertGroup[];
}

describe('operational alert thresholds and ownership (#1218)', () => {
  const raw = readFileSync(resolve(import.meta.dir, '../docs/alert-rules.yml'), 'utf-8');
  const doc = yaml.load(raw) as AlertDoc;
  const allRules = doc.groups.flatMap((g) => g.rules.filter((r) => Boolean(r.alert)));

  it('requires severity, owner, runbook, and no PII in every alert rule', () => {
    expect(allRules.length).toBeGreaterThan(0);

    for (const rule of allRules) {
      expect(rule.labels?.severity).toBeDefined();
      expect(['warning', 'critical', 'page', 'info']).toContain(rule.labels?.severity);
      expect(rule.labels?.owner?.trim().length).toBeGreaterThan(0);
      expect(rule.annotations?.runbook?.trim().length).toBeGreaterThan(0);
      expect(rule.annotations?.runbook).not.toContain('Mansa147');

      const serialized = JSON.stringify(rule);
      expect(serialized).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
      expect(rule.expr ?? '').not.toMatch(/\b(user_id|email|booking_id|password|token|secret)\b/i);
    }
  });

  it('covers API errors, payment reconciliation, database health, queue/notification backlog, and resource exhaustion', () => {
    const names = allRules.map((r) => r.alert ?? '').join('\n');
    expect(names).toMatch(/Availability|Error/i);
    expect(names).toMatch(/Payment|Reconciliation|Escrow/i);
    expect(names).toMatch(/Db|Database|Pool/i);
    expect(names).toMatch(/Notification|Backlog|Queue/i);
    expect(names).toMatch(/Memory|Cpu|Eviction|Exhaustion|Disk|Heap/i);
  });

  it('enforces suppression windows (for:) on critical/page alerts', () => {
    const criticalRules = allRules.filter((r) =>
      ['critical', 'page'].includes(r.labels?.severity ?? ''),
    );
    expect(criticalRules.length).toBeGreaterThan(0);
    for (const rule of criticalRules) {
      expect(rule.for?.trim().length).toBeGreaterThan(0);
    }
  });
});
