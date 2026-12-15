import { describe, expect, it } from 'vitest';
import { ALL_MACHINES, SM_ESCROW, SM_JOB, SM_ORDER, SM_RESERVATION, SM_SIGNERTX, InvalidTransitionError } from './index';

describe('state machines', () => {
  it('every machine has reachable states from its initial set', () => {
    for (const m of ALL_MACHINES) {
      const seen = new Set<string>(m.initial);
      const queue = [...m.initial] as string[];
      while (queue.length) {
        const s = queue.shift() as never;
        for (const n of m.next(s)) if (!seen.has(n)) { seen.add(n); queue.push(n); }
      }
      expect([...seen].sort(), m.name).toEqual([...m.states].sort());
    }
  });
  it('rejects transitions out of terminal escrow states except the approved dispute paths', () => {
    expect(SM_ESCROW.canTransition('Cancelled', 'Active')).toBe(false);
    expect(SM_ESCROW.canTransition('Stopped', 'Disputed')).toBe(true);
    expect(() => SM_ESCROW.assertTransition('Resolved', 'Disputed')).toThrow(InvalidTransitionError);
  });
  it('order cannot become Active without provisioning', () => {
    expect(SM_ORDER.canTransition('Escrowed', 'Active')).toBe(false);
    expect(SM_ORDER.canTransition('Submitted', 'Active')).toBe(false);
  });
  it('reservation release requires reconciliation, never directly from permit_issued', () => {
    expect(SM_RESERVATION.canTransition('permit_issued', 'released')).toBe(false);
    expect(SM_RESERVATION.canTransition('expired', 'released')).toBe(true);
    expect(SM_RESERVATION.canTransition('expired', 'order_detected')).toBe(true);
  });
  it('dead jobs return to pending only (audited replay)', () => {
    expect(SM_JOB.next('dead')).toEqual(['pending']);
  });
  it('signer intents never skip nonce assignment', () => {
    expect(SM_SIGNERTX.canTransition('Intent', 'Broadcast')).toBe(false);
  });
});
