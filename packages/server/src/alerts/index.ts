/**
 * Essential operator alerts (FR-NTF-06) and the audit log (FR-ADM-06). Alerts are deduplicated while
 * open; repeated occurrences increment a counter. Optional webhook delivery is handled by the worker's
 * alerts module (ALERT_WEBHOOK_URL); nothing here sends network traffic.
 */
import type { Sql } from '@equip-gpu/db';

export type AlertSeverity = 'info' | 'warning' | 'critical';

export interface AlertInput { kind: string; severity: AlertSeverity; dedupeKey: string; details: Record<string, unknown> }

export async function raiseAlert(c: Sql, a: AlertInput): Promise<void> {
  await c.query(
    `insert into equip.alerts (kind, severity, dedupe_key, details) values ($1, $2, $3, $4)
     on conflict (dedupe_key) where resolved_at is null
     do update set occurrences = equip.alerts.occurrences + 1, last_seen_at = now(), details = excluded.details`,
    [a.kind, a.severity, a.dedupeKey, JSON.stringify(a.details)],
  );
}

export interface AuditInput {
  actorType: 'user' | 'admin' | 'worker' | 'system';
  actorId: string;
  action: string;
  targetType: string;
  targetId: string;
  before?: unknown;
  after?: unknown;
  reason?: string;
  correlationId?: string;
}

export async function audit(c: Sql, a: AuditInput): Promise<void> {
  await c.query(
    `insert into equip.audit_log (actor_type, actor_id, action, target_type, target_id, before, after, reason, correlation_id) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [a.actorType, a.actorId, a.action, a.targetType, a.targetId, a.before === undefined ? null : JSON.stringify(a.before), a.after === undefined ? null : JSON.stringify(a.after), a.reason ?? null, a.correlationId ?? null],
  );
}

export interface FindingInput { kind: string; severity: AlertSeverity; dedupeKey: string; orderId?: string | null; instanceId?: string | null; details: Record<string, unknown>; autoAction?: string; runId?: bigint | null }

export async function recordFinding(c: Sql, f: FindingInput): Promise<void> {
  await c.query(
    `insert into equip.reconciliation_findings (run_id, kind, severity, dedupe_key, order_id, instance_id, details, auto_action) values ($1,$2,$3,$4,$5,$6,$7,$8)
     on conflict (dedupe_key) where status = 'open' do update set details = excluded.details`,
    [f.runId?.toString() ?? null, f.kind, f.severity, f.dedupeKey, f.orderId ?? null, f.instanceId ?? null, JSON.stringify(f.details), f.autoAction ?? null],
  );
}
