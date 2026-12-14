import Decimal from "decimal.js";
import { AppError } from "../common/app-error";
import { logger } from "../common/logger";
import { AbandonedCart, RecoveryStatus } from "./abandoned-cart.entity";
import { ICartAbandonmentRepository } from "./cart-abandonment.repository";
import { IAnalyticsLog, INotificationService, IVoucherService } from "./external-services";

export interface DetectionConfig {
  /** A pending cart untouched for this long is abandoned. Default in the brief: 30. */
  inactivityMinutes: number;
  /** Voucher threshold per ISO currency code. A currency with no entry never gets a voucher. */
  voucherThresholds: Record<string, Decimal>;
  /** Upper bound for batchSize. */
  maxBatchSize: number;
  /** A single scan request processes at most this many batches, then returns hasMore. */
  maxBatchesPerRequest: number;
}

export interface ScanResult {
  processed: number;
  nextCursor: string | null;
  hasMore: boolean;
}

interface PendingEvent {
  cart: AbandonedCart;
  voucher?: string;
}

const MS_PER_MINUTE = 60_000;

/** Business logic only: no database or Express imports. Persistence and external services are injected. */
export class CartAbandonmentDetectionService {
  constructor(
    private readonly repository: ICartAbandonmentRepository,
    private readonly notificationService: INotificationService,
    private readonly voucherService: IVoucherService,
    private readonly analyticsLog: IAnalyticsLog,
    private readonly config: DetectionConfig,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * Flags pending carts inactive for 30+ minutes as notified, in batches.
   * Each batch commits in its own transaction before the next starts. The cursor is the id of the last row
   * of the last committed batch, so a failed scan resumes by passing `nextCursor` back in.
   */
  async detectAbandonedCarts(batchSize: number, cursor?: string): Promise<ScanResult> {
    if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > this.config.maxBatchSize) {
      throw new AppError("VALIDATION_FAILED", `batchSize must be an integer between 1 and ${this.config.maxBatchSize}`);
    }

    const cutoff = new Date(this.now().getTime() - this.config.inactivityMinutes * MS_PER_MINUTE);
    let processed = 0;
    let lastCursor: string | undefined = cursor;
    let hasMore = false;

    for (let batches = 0; batches < this.config.maxBatchesPerRequest; batches++) {
      let outcome: { events: PendingEvent[]; lastId: string | undefined; moreRows: boolean };
      try {
        outcome = await this.repository.runInTransaction((repo) => this.processBatch(repo, cutoff, lastCursor, batchSize));
      } catch (err) {
        logger.error("cart.scan_batch_failed", { processed, cursor: lastCursor ?? null });
        throw new AppError("SCAN_BATCH_FAILED", "A scan batch failed and was rolled back", {
          processed,
          nextCursor: lastCursor ?? null,
          cause: err instanceof Error ? err.name : "unknown",
        });
      }

      // The batch is committed: advance the cursor and deliver the events.
      processed += outcome.events.length;
      lastCursor = outcome.lastId ?? lastCursor;
      for (const { cart, voucher } of outcome.events) {
        await this.triggerNotificationEvent(cart, voucher);
      }

      hasMore = outcome.moreRows;
      if (!hasMore) break;
    }

    return { processed, nextCursor: hasMore ? (lastCursor ?? null) : null, hasMore };
  }

  /** True only if the cart total exceeds the threshold. Decimal comparison, never float. */
  evaluateVoucherEligibility(cartTotal: Decimal, threshold: Decimal): boolean {
    return cartTotal.greaterThan(threshold);
  }

  /** Asks the voucher service for a one-time voucher code for the cart. */
  async generateVoucher(cartId: string): Promise<string> {
    const code = await this.voucherService.generate(cartId);
    if (!code) {
      throw new AppError("INTERNAL_ERROR", "Voucher service returned an empty code");
    }
    return code;
  }

  /** Emits the notification event. Logs only cart id, status and total: never customer identity or contact data. */
  async triggerNotificationEvent(cart: AbandonedCart, voucher?: string): Promise<void> {
    try {
      await this.notificationService.send({
        idempotencyKey: `${cart.id}:${cart.version}`,
        cartId: cart.id,
        customerId: cart.customerId,
        storeId: cart.storeId,
        itemCount: cart.items.length,
        cartTotal: cart.cartTotal.toFixed(4),
        currency: cart.currency,
        voucherCode: voucher,
      });
      await this.analyticsLog.record({ type: "cart.abandoned", cartId: cart.id, occurredAt: this.now() });
      logger.info("cart.notification_triggered", {
        cartId: cart.id,
        recoveryStatus: cart.recoveryStatus,
        cartTotal: cart.cartTotal.toFixed(4),
      });
    } catch (err) {
      // The cart is already committed as notified. Delivery failures are logged for retry, never rethrown.
      logger.error("cart.notification_failed", { cartId: cart.id, error: err instanceof Error ? err.name : "unknown" });
    }
  }

  private async processBatch(
    repo: ICartAbandonmentRepository,
    cutoff: Date,
    cursor: string | undefined,
    batchSize: number,
  ): Promise<{ events: PendingEvent[]; lastId: string | undefined; moreRows: boolean }> {
    // One extra row tells us whether more remain without a second query.
    const rows = await repo.findPendingInactive(cutoff, cursor, batchSize + 1);
    const moreRows = rows.length > batchSize;
    const batch = rows.slice(0, batchSize);
    const events: PendingEvent[] = [];

    for (const cart of batch) {
      // Only a customer's most recent cart triggers recovery; older pending carts are left untouched.
      if (await repo.hasNewerCart(cart.customerId, cart.storeId, cart.createdAt, cart.id)) {
        continue;
      }
      // Empty or zero-value carts are not worth a notification; take them out of the scan.
      if (cart.items.length === 0 || cart.cartTotal.isZero()) {
        await this.tryUpdate(repo, cart, { recoveryStatus: RecoveryStatus.EXPIRED });
        continue;
      }

      const voucher = await this.maybeGenerateVoucher(cart);
      const updated = await this.tryUpdate(repo, cart, {
        recoveryStatus: RecoveryStatus.NOTIFIED,
        abandonmentTimestamp: this.now(),
        voucherCode: voucher ?? null,
      });
      if (updated) {
        events.push({ cart: updated, voucher });
      }
    }

    return { events, lastId: batch.length > 0 ? batch[batch.length - 1].id : undefined, moreRows };
  }

  private async maybeGenerateVoucher(cart: AbandonedCart): Promise<string | undefined> {
    const threshold = this.config.voucherThresholds[cart.currency];
    if (!threshold || !this.evaluateVoucherEligibility(cart.cartTotal, threshold)) {
      return undefined;
    }
    try {
      return await this.generateVoucher(cart.id);
    } catch {
      // A voucher outage must not block the notification; the cart is notified without one.
      logger.warn("cart.voucher_generation_failed", { cartId: cart.id });
      return undefined;
    }
  }

  /** Applies a transition; a row that another process changed meanwhile is skipped, not treated as a failure. */
  private async tryUpdate(
    repo: ICartAbandonmentRepository,
    cart: AbandonedCart,
    patch: Parameters<ICartAbandonmentRepository["updateStatus"]>[1],
  ): Promise<AbandonedCart | null> {
    try {
      return await repo.updateStatus(cart, patch);
    } catch (err) {
      if (err instanceof AppError && err.code === "VERSION_CONFLICT") {
        logger.warn("cart.skipped_version_conflict", { cartId: cart.id });
        return null;
      }
      throw err;
    }
  }
}
