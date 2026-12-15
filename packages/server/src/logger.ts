/**
 * Structured JSON logging with redaction (ARCHITECTURE.md §5.2). Secrets, cookies, signatures, raw
 * transactions, SIWE messages, SSH keys and ciphertext are never logged.
 */
import pino, { type Logger } from 'pino';

export const REDACT_PATHS = [
  'req.headers.authorization', 'req.headers.cookie', 'req.headers["x-csrf-token"]', 'req.headers["x-equip-geo-sig"]', 'res.headers["set-cookie"]',
  '*.password', '*.secret', '*.apiKey', '*.api_key', '*.privateKey', '*.private_key', '*.signature', '*.rawTx', '*.raw_tx', '*.token', '*.sessionToken',
  '*.message', '*.publicKey', '*.sshPublicKey', '*.ciphertext', '*.connectionString', '*.databaseUrl',
  'signature', 'rawTx', 'token', 'sessionToken', 'apiKey', 'privateKey', 'sshPublicKey', 'siweMessage',
  '*.ADMISSION_SIGNER_PRIVATE_KEY', '*.PROVISIONER_PRIVATE_KEY', 'ADMISSION_SIGNER_PRIVATE_KEY', 'PROVISIONER_PRIVATE_KEY', '*.rpcUrl', 'rpcUrl',
];

export function createLogger(opts: { level: string; service: string; version?: string; destination?: pino.DestinationStream }): Logger {
  return pino({
    level: opts.level,
    base: { service: opts.service, version: opts.version ?? '0.1.0' },
    redact: { paths: REDACT_PATHS, censor: '[redacted]' },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label) => ({ level: label }) },
  }, opts.destination);
}

/** Masks any credential embedded in a URL (for error messages). */
export function maskUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.password) u.password = '***';
    if (u.username) u.username = u.username.replace(/^([^.]+).*/, '$1');
    u.search = '';
    return u.toString();
  } catch {
    return '[invalid url]';
  }
}

export type { Logger };
