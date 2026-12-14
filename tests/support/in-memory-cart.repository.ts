import "reflect-metadata";
import Decimal from "decimal.js";
import { AbandonedCart, RecoveryStatus } from "../../src/cart/abandoned-cart.entity";
import { AnalyticsCursor, ICartAbandonmentRepository, StatusPatch } from "../../src/cart/cart-abandonment.repository";
import { AppError } from "../../src/common/app-error";

/** Test double for the repository: same contract as the TypeORM one, no database. */
export class InMemoryCartRepository implements ICartAbandonmentRepository {
  constructor(public readonly carts: AbandonedCart[] = []) {}

  runInTransaction<T>(work: (repo: ICartAbandonmentRepository) => Promise<T>): Promise<T> {
    return work(this);
  }

  async findById(id: string): Promise<AbandonedCart | null> {
    return this.carts.find((c) => c.id === id) ?? null;
  }

  async findPendingInactive(cutoff: Date, cursor: string | undefined, limit: number): Promise<AbandonedCart[]> {
    return this.carts
      .filter((c) => c.recoveryStatus === RecoveryStatus.PENDING && c.updatedAt <= cutoff && (!cursor || c.id > cursor))
      .sort((a, b) => a.id.localeCompare(b.id))
      .slice(0, limit);
  }

  async hasNewerCart(customerId: string, storeId: string, createdAt: Date, id: string): Promise<boolean> {
    return this.carts.some(
      (c) =>
        c.customerId === customerId &&
        c.storeId === storeId &&
        (c.createdAt > createdAt || (c.createdAt.getTime() === createdAt.getTime() && c.id > id)),
    );
  }

  async findLatestNotifiedByCustomer(customerId: string): Promise<AbandonedCart | null> {
    return (
      this.carts
        .filter((c) => c.customerId === customerId && c.recoveryStatus === RecoveryStatus.NOTIFIED)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0] ?? null
    );
  }

  async findStaleNotified(cutoff: Date, limit: number): Promise<AbandonedCart[]> {
    return this.carts
      .filter((c) => c.recoveryStatus === RecoveryStatus.NOTIFIED && c.abandonmentTimestamp !== null && c.abandonmentTimestamp <= cutoff)
      .slice(0, limit);
  }

  async updateStatus(cart: AbandonedCart, patch: StatusPatch): Promise<AbandonedCart> {
    const stored = this.carts.find((c) => c.id === cart.id);
    if (!stored || stored.version !== cart.version || stored.recoveryStatus !== cart.recoveryStatus) {
      throw new AppError("VERSION_CONFLICT", "Cart was modified by another process");
    }
    Object.assign(stored, patch, { version: stored.version + 1 });
    return stored;
  }

  async findForAnalytics(_cursor: AnalyticsCursor | undefined, limit: number): Promise<AbandonedCart[]> {
    return [...this.carts].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).slice(0, limit);
  }
}

let nextId = 0;

/** Builds a cart fixture. All money is Decimal; timestamps default to "now". */
export function makeCart(overrides: Partial<AbandonedCart> & { now: Date }): AbandonedCart {
  const { now, ...rest } = overrides;
  nextId += 1;
  return Object.assign(new AbandonedCart(), {
    id: `00000000-0000-4000-8000-${String(nextId).padStart(12, "0")}`,
    customerId: "customer-A",
    storeId: "store-1",
    sessionId: "session-1",
    items: [{ product_id: "sku-1", quantity: 2, unit_price: "75.0000" }],
    cartTotal: new Decimal("150.0000"),
    currency: "USD",
    abandonmentTimestamp: null,
    recoveryStatus: RecoveryStatus.PENDING,
    voucherCode: null,
    recoveryTimestamp: null,
    version: 1,
    createdAt: now,
    updatedAt: now,
    ...rest,
  });
}
