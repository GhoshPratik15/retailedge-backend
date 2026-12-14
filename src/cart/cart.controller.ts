import { NextFunction, Request, RequestHandler, Response, Router } from "express";
import { isUUID } from "class-validator";
import { AuthenticatedRequest } from "../auth/jwt.middleware";
import { AppError, ErrorCode } from "../common/app-error";
import { logger } from "../common/logger";
import { validateDto } from "../common/validate-dto";
import { AbandonedCart } from "./abandoned-cart.entity";
import { CartAbandonmentDetectionService } from "./cart-abandonment-detection.service";
import { ScanTriggerDto } from "./dto/scan-trigger.dto";
import { RecoveryTrackingService } from "./recovery-tracking.service";

const DEFAULT_SCAN_BATCH_SIZE = 100;
const DEFAULT_ANALYTICS_LIMIT = 20;
const MAX_ANALYTICS_LIMIT = 100;

const STATUS_BY_CODE: Partial<Record<ErrorCode, number>> = {
  VALIDATION_FAILED: 400,
  UNAUTHORIZED: 401,
  TOKEN_EXPIRED: 401,
  FORBIDDEN_ADMIN_ONLY: 403,
  FORBIDDEN_RESOURCE: 403,
  CART_NOT_FOUND: 404,
  VERSION_CONFLICT: 409,
  SCAN_BATCH_FAILED: 500,
};

function sendError(res: Response, err: unknown): void {
  if (err instanceof AppError) {
    res.status(STATUS_BY_CODE[err.code] ?? 500).json({ error: err.code, message: err.message, ...err.details });
    return;
  }
  logger.error("cart.unhandled_error", { error: err instanceof Error ? err.name : "unknown" });
  res.status(500).json({ error: "INTERNAL_ERROR", message: "Unexpected error" });
}

/** Wraps an async handler so every failure maps to a coded JSON response. */
function handle(fn: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return async (req: Request, res: Response, _next: NextFunction): Promise<void> => {
    try {
      await fn(req, res);
    } catch (err) {
      sendError(res, err);
    }
  };
}

/** Admin guard with the response body required by the spec: { error: 'FORBIDDEN_ADMIN_ONLY', message }. */
const requireAdmin: RequestHandler = (req, res, next) => {
  if ((req as AuthenticatedRequest).auth?.role !== "admin") {
    res.status(403).json({ error: "FORBIDDEN_ADMIN_ONLY", message: "Admin role required" });
    return;
  }
  next();
};

/** What a customer sees about their own cart's recovery. No items and no voucher code. */
function toRecoveryStatus(cart: AbandonedCart) {
  return {
    cartId: cart.id,
    recoveryStatus: cart.recoveryStatus,
    abandonmentTimestamp: cart.abandonmentTimestamp,
    recoveryTimestamp: cart.recoveryTimestamp,
    hasVoucher: cart.voucherCode !== null,
  };
}

/** What an admin sees in analytics. Carries no customer identifiers. */
function toAnalyticsRow(cart: AbandonedCart) {
  return { ...toRecoveryStatus(cart), cartTotal: cart.cartTotal.toFixed(4), currency: cart.currency, createdAt: cart.createdAt };
}

/**
 * HTTP handling only. `authenticate` is the JWT middleware, applied to every route.
 * Identity (customer, store, role) always comes from the token, never from the request.
 */
export function createCartRouter(
  detectionService: CartAbandonmentDetectionService,
  recoveryService: RecoveryTrackingService,
  authenticate: RequestHandler,
): Router {
  const router = Router();
  router.use(authenticate);

  router.post("/scan/abandoned-carts", requireAdmin, handle(async (req, res) => {
    const dto = await validateDto(ScanTriggerDto, req.body);
    res.json(await detectionService.detectAbandonedCarts(dto.batchSize ?? DEFAULT_SCAN_BATCH_SIZE, dto.cursor));
  }));

  router.get("/carts/:id/recovery", handle(async (req, res) => {
    const { customerId, storeId } = (req as AuthenticatedRequest).auth;
    const cartId = String(req.params.id);
    if (!isUUID(cartId)) {
      throw new AppError("VALIDATION_FAILED", "id must be a UUID");
    }
    if (!customerId) {
      throw new AppError("UNAUTHORIZED", "Token has no customer identity");
    }
    // The service performs the BOLA check and throws FORBIDDEN_RESOURCE, which maps to 403 here.
    res.json(toRecoveryStatus(await recoveryService.getRecoveryStatus(cartId, customerId, storeId)));
  }));

  router.get("/analytics/recovery", requireAdmin, handle(async (req, res) => {
    const cursor = typeof req.query.cursor === "string" ? req.query.cursor : undefined;
    const rawLimit = typeof req.query.limit === "string" ? Number(req.query.limit) : DEFAULT_ANALYTICS_LIMIT;
    if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > MAX_ANALYTICS_LIMIT) {
      throw new AppError("VALIDATION_FAILED", `limit must be an integer between 1 and ${MAX_ANALYTICS_LIMIT}`);
    }
    const page = await recoveryService.listRecoveries(cursor, rawLimit);
    res.json({ data: page.items.map(toAnalyticsRow), nextCursor: page.nextCursor, hasMore: page.hasMore });
  }));

  return router;
}
