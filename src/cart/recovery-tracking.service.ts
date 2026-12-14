import { AppError } from "../common/app-error";
import { logger } from "../common/logger";
import { AbandonedCart, RecoveryStatus } from "./abandoned-cart.entity";
import { AnalyticsCursor, ICartAbandonmentRepository } from "./cart-abandonment.repository";
import { IAnalyticsLog } from "./external-services";

export interface RecoveryConfig {
  /** Hours after abandonment_timestamp during which an order counts as a recovery. Default in the brief: 24. */
  recoveryWindowHours: number;
  /** Rows per transaction when expiring stale carts. */
  expiryBatchSize: number;
}

export interface AnalyticsPage {
  items: AbandonedCart[];
  nextCursor: string | null;
  hasMore: boolean;
}

const MS_PER_HOUR = 3_600_000;
const MAX_ANALYTICS_LIMIT = 100;
const MAX_ATTEMPTS = 2;

/** Cursor for the analytics list: opaque base64url of { t: createdAt ISO, id }. */
function encodeCursor(cart: AbandonedCart): string {
  return Buffer.from(JSON.stringify({ t: cart.createdAt.toISOString(), id: cart.id })).toString("base64url");
}

function decodeCursor(cursor: string): AnalyticsCursor {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { t?: unknown; id?: unknown };
    const createdAt = new Date(String(parsed.t));
    if (typeof parsed.id !== "string" || Number.isNaN(createdAt.getTime())) throw new Error("bad cursor");
    return { createdAt, id: parsed.id };
  } catch {
    throw new AppError("VALIDATION_FAILED", "cursor is not valid");
  }
}

/** Business logic only: no database or Express imports. */
export class RecoveryTrackingService {
  constructor(
    private readonly repository: ICartAbandonmentRepository,
    private readonly analyticsLog: IAnalyticsLog,
    private readonly config: RecoveryConfig,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * Called when a customer completes an order. Marks their latest notified cart converted if the order is
   * inside the recovery window, or expired if the window has already lapsed.
   */
  async handleOrderCompletion(orderId: string, customerId: string, requestingUserId: string): Promise<void> {
    // BOLA check first, before any data access.
    if (requestingUserId !== customerId) {
      throw new AppError("FORBIDDEN_RESOURCE", "You do not have access to this customer's carts");
    }

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const cart = await this.repository.findLatestNotifiedByCustomer(customerId);
      if (!cart || !cart.abandonmentTimestamp) {
        return; // The order was not related to a recovery.
      }

      const now = this.now();
      const withinWindow = now.getTime() - cart.abandonmentTimestamp.getTime() <= this.config.recoveryWindowHours * MS_PER_HOUR;
      try {
        if (withinWindow) {
          await this.repository.updateStatus(cart, { recoveryStatus: RecoveryStatus.CONVERTED, recoveryTimestamp: now });
          await this.recordAnalytics({ type: "cart.recovered", cartId: cart.id, orderId, occurredAt: now });
          logger.info("cart.status_changed", { cartId: cart.id, recoveryStatus: RecoveryStatus.CONVERTED });
        } else {
          // Never count an order outside the window as a recovery.
          await this.repository.updateStatus(cart, { recoveryStatus: RecoveryStatus.EXPIRED });
          await this.recordAnalytics({ type: "cart.expired", cartId: cart.id, occurredAt: now });
          logger.info("cart.status_changed", { cartId: cart.id, recoveryStatus: RecoveryStatus.EXPIRED });
        }
        return;
      } catch (err) {
        // Another process changed the cart: reload once and re-evaluate.
        if (!(err instanceof AppError && err.code === "VERSION_CONFLICT") || attempt === MAX_ATTEMPTS) throw err;
      }
    }
  }

  /** Marks notified carts older than the recovery window as expired, one transaction per batch. */
  async expireStaleRecoveries(): Promise<{ expired: number }> {
    const cutoff = new Date(this.now().getTime() - this.config.recoveryWindowHours * MS_PER_HOUR);
    let expired = 0;

    for (;;) {
      const expiredIds = await this.repository.runInTransaction(async (repo) => {
        const stale = await repo.findStaleNotified(cutoff, this.config.expiryBatchSize);
        const ids: string[] = [];
        for (const cart of stale) {
          try {
            await repo.updateStatus(cart, { recoveryStatus: RecoveryStatus.EXPIRED });
            ids.push(cart.id);
          } catch (err) {
            if (!(err instanceof AppError && err.code === "VERSION_CONFLICT")) throw err;
          }
        }
        return ids;
      });

      expired += expiredIds.length;
      for (const cartId of expiredIds) {
        logger.info("cart.status_changed", { cartId, recoveryStatus: RecoveryStatus.EXPIRED });
        await this.recordAnalytics({ type: "cart.expired", cartId, occurredAt: this.now() });
      }
      if (expiredIds.length === 0) break; // No more stale carts (or no progress possible).
    }

    return { expired };
  }

  /** Returns a cart's recovery record to its owner only (BOLA), within the owner's store. */
  async getRecoveryStatus(cartId: string, requestingUserId: string, requestingStoreId: string): Promise<AbandonedCart> {
    const cart = await this.repository.findById(cartId);
    if (!cart) {
      throw new AppError("CART_NOT_FOUND", "Cart not found");
    }
    // A valid token is not enough: the cart must belong to the requesting customer and store.
    if (cart.customerId !== requestingUserId || cart.storeId !== requestingStoreId) {
      throw new AppError("FORBIDDEN_RESOURCE", "You do not have access to this cart");
    }
    return cart;
  }

  /** Admin analytics list with cursor pagination (newest first). */
  async listRecoveries(cursor?: string, limit?: number): Promise<AnalyticsPage> {
    const bounded = Math.min(Math.max(limit ?? 20, 1), MAX_ANALYTICS_LIMIT);
    const rows = await this.repository.findForAnalytics(cursor ? decodeCursor(cursor) : undefined, bounded + 1);
    const hasMore = rows.length > bounded;
    const items = hasMore ? rows.slice(0, bounded) : rows;
    return { items, nextCursor: hasMore ? encodeCursor(items[items.length - 1]) : null, hasMore };
  }

  /** Analytics are best effort: a failure is logged and never undoes a committed state change. */
  private async recordAnalytics(event: Parameters<IAnalyticsLog["record"]>[0]): Promise<void> {
    try {
      await this.analyticsLog.record(event);
    } catch (err) {
      logger.error("cart.analytics_failed", { cartId: event.cartId, error: err instanceof Error ? err.name : "unknown" });
    }
  }
}
