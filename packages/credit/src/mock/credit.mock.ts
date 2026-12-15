/** Mock credit adapter for tests only (deterministic fixtures; not a real lending integration). */
import type { BorrowingCapacity, CreditResult, DebtPosition, ICreditAdapter } from '../index';

export class MockCreditAdapter implements ICreditAdapter {
  readonly protocol = 'morpho' as const;
  readonly enabled = true;
  constructor(private readonly fixture: { capacity: BorrowingCapacity[]; positions: DebtPosition[]; appEnv: string }) {
    if (fixture.appEnv === 'production') throw new Error('MockCreditAdapter cannot be used in production');
  }
  async getBorrowingCapacity(): Promise<CreditResult<BorrowingCapacity[]>> { return { ok: true, value: this.fixture.capacity }; }
  async getPositions(): Promise<CreditResult<DebtPosition[]>> { return { ok: true, value: this.fixture.positions }; }
}
