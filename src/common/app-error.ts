export type ErrorCode =
  | "INVENTORY_NOT_FOUND"
  | "INVENTORY_ALREADY_EXISTS"
  | "INVALID_STOCK"
  | "INVALID_PRICE"
  | "STOCK_BELOW_ZERO"
  | "VERSION_CONFLICT"
  | "VALIDATION_FAILED"
  | "FORBIDDEN_RESOURCE"
  | "FORBIDDEN"
  | "FORBIDDEN_ADMIN_ONLY"
  | "CART_NOT_FOUND"
  | "SCAN_BATCH_FAILED"
  | "TOKEN_EXPIRED"
  | "UNAUTHORIZED"
  | "INTERNAL_ERROR";

export class AppError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    /** Optional non-sensitive context returned to the caller, e.g. the last committed scan cursor. */
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AppError";
  }
}
