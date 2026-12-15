/**
 * Application errors mapped to RFC 9457 problem details with stable codes (ARCHITECTURE.md §8.2).
 * No stack traces or internal messages reach clients.
 */
import type { ErrorCodeValue } from '@equip-gpu/shared/api';

const STATUS: Record<ErrorCodeValue, number> = {
  UNAUTHENTICATED: 401, FORBIDDEN: 403, VALIDATION_FAILED: 400, RATE_LIMITED: 429, GEO_RESTRICTED: 451, NOT_FOUND: 404,
  SKU_UNAVAILABLE: 409, QUOTE_EXPIRED: 409, QUOTE_CONSUMED: 409, PRICE_CHANGED: 409, CAP_EXCEEDED: 422, INSUFFICIENT_BALANCE: 422,
  INSUFFICIENT_CAPACITY: 409, HF_TOO_LOW: 422, TOKEN_DISABLED: 422, SWAP_UNAVAILABLE: 503, PROTOCOL_PAUSED: 503, ORACLE_STALE: 503,
  IDEMPOTENCY_CONFLICT: 409, UPSTREAM_UNAVAILABLE: 503, INTERNAL: 500, ADMISSION_REJECTED: 409, ADMISSION_PAUSED: 503,
  PERMIT_EXPIRED: 409, RESERVATION_NOT_FOUND: 404, INVALID_SSH_KEY: 422, CREDIT_UNAVAILABLE: 503, PRICE_UNAVAILABLE: 503,
  CSRF_FAILED: 403, CONFLICT: 409, NOT_IMPLEMENTED: 501, DISPUTE_WINDOW_CLOSED: 409,
};

const TITLE: Partial<Record<ErrorCodeValue, string>> = {
  UNAUTHENTICATED: 'Authentication required', FORBIDDEN: 'Forbidden', VALIDATION_FAILED: 'Validation failed', RATE_LIMITED: 'Too many requests',
  GEO_RESTRICTED: 'Unavailable in your jurisdiction', NOT_FOUND: 'Not found', QUOTE_EXPIRED: 'Quote expired', QUOTE_CONSUMED: 'Quote already used',
  ADMISSION_REJECTED: 'Order not admitted', ADMISSION_PAUSED: 'Order admission paused', INTERNAL: 'Internal error', CSRF_FAILED: 'CSRF check failed',
};

export class AppError extends Error {
  readonly status: number;
  constructor(
    readonly code: ErrorCodeValue,
    readonly detail?: string,
    readonly extra: { reason?: string; errors?: Array<{ path: string; message: string }> } = {},
  ) {
    super(detail ?? code);
    this.name = 'AppError';
    this.status = STATUS[code];
  }
  get title(): string {
    return TITLE[this.code] ?? this.code.toLowerCase().replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
  }
}

export const statusOf = (code: ErrorCodeValue) => STATUS[code];

export function problemBody(err: AppError, correlationId: string) {
  return {
    type: `https://equipgpu.com/errors/${err.code.toLowerCase().replace(/_/g, '-')}`,
    title: err.title, status: err.status, code: err.code,
    ...(err.detail ? { detail: err.detail } : {}),
    correlationId,
    ...(err.extra.reason ? { reason: err.extra.reason } : {}),
    errors: err.extra.errors ?? [],
  };
}
