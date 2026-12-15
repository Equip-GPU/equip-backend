/** Injectable clock so lifecycle logic and tests use deterministic time (UTC). */
export interface Clock {
  now(): Date;
}
export const systemClock: Clock = { now: () => new Date() };

export class ManualClock implements Clock {
  private t: number;
  constructor(start: Date | number) { this.t = typeof start === 'number' ? start : start.getTime(); }
  now(): Date { return new Date(this.t); }
  advance(ms: number): void { this.t += ms; }
  set(ms: number | Date): void { this.t = typeof ms === 'number' ? ms : ms.getTime(); }
}

export const toUnixSeconds = (d: Date): bigint => BigInt(Math.floor(d.getTime() / 1000));
export const fromUnixSeconds = (s: bigint): Date => new Date(Number(s) * 1000);
