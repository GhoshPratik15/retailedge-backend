import { NextFunction, Request, RequestHandler, Response, Router } from "express";
import { isUUID } from "class-validator";
import { AuthenticatedRequest, requireRole } from "../auth/jwt.middleware";
import { AppError, ErrorCode } from "../common/app-error";
import { logger } from "../common/logger";
import { validateDto } from "../common/validate-dto";
import { CreateInventoryDto } from "./dto/create-inventory.dto";
import { UpdateStockDto } from "./dto/update-stock.dto";
import { InventoryService } from "./inventory.service";

const STATUS_BY_CODE: Record<ErrorCode, number> = {
  VALIDATION_FAILED: 400,
  INVALID_STOCK: 400,
  INVALID_PRICE: 400,
  UNAUTHORIZED: 401,
  TOKEN_EXPIRED: 401,
  FORBIDDEN: 403,
  FORBIDDEN_RESOURCE: 403,
  INVENTORY_NOT_FOUND: 404,
  INVENTORY_ALREADY_EXISTS: 409,
  VERSION_CONFLICT: 409,
  STOCK_BELOW_ZERO: 422,
  FORBIDDEN_ADMIN_ONLY: 403,
  CART_NOT_FOUND: 404,
  SCAN_BATCH_FAILED: 500,
  INTERNAL_ERROR: 500,
};

function sendError(res: Response, err: unknown): void {
  if (err instanceof AppError) {
    res.status(STATUS_BY_CODE[err.code]).json({ code: err.code, message: err.message });
    return;
  }
  logger.error("inventory.unhandled_error", { error: err instanceof Error ? err.name : "unknown" });
  res.status(500).json({ code: "INTERNAL_ERROR", message: "Unexpected error" });
}

function assertUuid(value: string, name: string): void {
  if (!isUUID(value)) {
    throw new AppError("VALIDATION_FAILED", `${name} must be a UUID`);
  }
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

/**
 * HTTP handling only. `authenticate` is the JWT middleware, applied to every route.
 * store_id always comes from the token, never from the request body or query.
 */
export function createInventoryRouter(service: InventoryService, authenticate: RequestHandler): Router {
  const router = Router();
  router.use(authenticate);

  router.post("/inventory", handle(async (req, res) => {
    const { storeId } = (req as AuthenticatedRequest).auth;
    const dto = await validateDto(CreateInventoryDto, req.body);
    const item = await service.createInventory(dto, storeId);
    res.status(201).json(item);
  }));

  router.get("/inventory", handle(async (req, res) => {
    const { storeId } = (req as AuthenticatedRequest).auth;
    const cursor = typeof req.query.cursor === "string" ? req.query.cursor : undefined;
    if (cursor !== undefined) assertUuid(cursor, "cursor");
    const limit = typeof req.query.limit === "string" ? Number(req.query.limit) : undefined;
    if (limit !== undefined && !Number.isInteger(limit)) {
      throw new AppError("VALIDATION_FAILED", "limit must be an integer");
    }
    res.json(await service.listInventory(storeId, cursor, limit));
  }));

  router.patch("/inventory/:id/stock", handle(async (req, res) => {
    const { storeId } = (req as AuthenticatedRequest).auth;
    const id = String(req.params.id);
    assertUuid(id, "id");
    const dto = await validateDto(UpdateStockDto, req.body);
    res.json(await service.updateStock(id, dto, storeId));
  }));

  router.get("/inventory/product/:productId", handle(async (req, res) => {
    const { storeId } = (req as AuthenticatedRequest).auth;
    const productId = String(req.params.productId);
    if (!productId || productId.length > 64) {
      throw new AppError("VALIDATION_FAILED", "productId must be between 1 and 64 characters");
    }
    res.json(await service.getByProduct(productId, storeId));
  }));

  // Admin-only: destructive operation.
  router.delete("/inventory/:id", requireRole("admin"), handle(async (req, res) => {
    const { storeId } = (req as AuthenticatedRequest).auth;
    const id = String(req.params.id);
    assertUuid(id, "id");
    await service.deleteInventory(id, storeId);
    res.status(204).send();
  }));

  return router;
}
