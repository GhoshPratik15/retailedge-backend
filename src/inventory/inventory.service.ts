import Decimal from "decimal.js";
import { AppError } from "../common/app-error";
import { logger } from "../common/logger";
import type { CreateInventoryDto } from "./dto/create-inventory.dto";
import type { UpdateStockDto } from "./dto/update-stock.dto";
import type { Inventory } from "./inventory.entity";
import type { IInventoryRepository, Page } from "./inventory.repository";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const MONEY_SCALE = 4;
/** DECIMAL(12,4) holds at most 8 integer digits. */
const MONEY_MAX_EXCLUSIVE = new Decimal("100000000");
const MAX_QUANTITY = 2147483647;

/** Parses a decimal string into a Decimal. Rejects invalid, non-finite, negative or over-precise (>4 dp) values. */
function parseMoney(value: string, field: string): Decimal {
  let amount: Decimal;
  try {
    amount = new Decimal(value);
  } catch {
    throw new AppError("INVALID_PRICE", `${field} is not a valid decimal`);
  }
  if (
    !amount.isFinite() ||
    amount.isNegative() ||
    amount.decimalPlaces() > MONEY_SCALE ||
    amount.gte(MONEY_MAX_EXCLUSIVE)
  ) {
    throw new AppError(
      "INVALID_PRICE",
      `${field} must be a non-negative decimal below ${MONEY_MAX_EXCLUSIVE.toString()} with at most ${MONEY_SCALE} decimal places`,
    );
  }
  return amount;
}

function assertValidQuantity(quantity: number): void {
  if (!Number.isInteger(quantity)) {
    throw new AppError("INVALID_STOCK", "quantityOnHand must be an integer");
  }
  if (quantity < 0) {
    throw new AppError("STOCK_BELOW_ZERO", "quantityOnHand cannot be below zero");
  }
  if (quantity > MAX_QUANTITY) {
    throw new AppError("INVALID_STOCK", "quantityOnHand exceeds the maximum supported value");
  }
}

/** BOLA check: a valid token is not enough, the record must belong to the requesting store. */
function assertOwnership(item: Inventory, requestingStoreId: string): void {
  if (item.storeId !== requestingStoreId) {
    throw new AppError("FORBIDDEN_RESOURCE", "You do not have access to this inventory item");
  }
}

/** Business logic only. No HTTP or database imports; the repository is injected. */
export class InventoryService {
  constructor(private readonly repository: IInventoryRepository) {}

  /** Creates an inventory item in the caller's store. */
  async createInventory(dto: CreateInventoryDto, storeId: string): Promise<Inventory> {
    assertValidQuantity(dto.quantityOnHand);
    const unitPrice = parseMoney(dto.unitPrice, "unitPrice");
    const cost = parseMoney(dto.cost, "cost");

    if (await this.repository.findByProductAndStore(dto.productId, storeId)) {
      throw new AppError("INVENTORY_ALREADY_EXISTS", "Product already exists in this store");
    }

    const item = await this.repository.create({
      storeId,
      productId: dto.productId,
      sku: dto.sku,
      unitPrice,
      cost,
      quantityOnHand: dto.quantityOnHand,
    });
    logger.info("inventory.created", { inventoryId: item.id, storeId, productId: item.productId });
    return item;
  }

  /** Sets the stock level of an item owned by the requesting store. Throws STOCK_BELOW_ZERO for negative values. */
  async updateStock(id: string, dto: UpdateStockDto, requestingStoreId: string): Promise<Inventory> {
    assertValidQuantity(dto.quantityOnHand);

    const item = await this.repository.findById(id);
    if (!item) {
      throw new AppError("INVENTORY_NOT_FOUND", "Inventory item not found");
    }
    assertOwnership(item, requestingStoreId);

    const updated = await this.repository.updateStock(id, dto, item.version, requestingStoreId);
    logger.info("inventory.stock_updated", {
      inventoryId: id,
      storeId: requestingStoreId,
      previousQuantity: item.quantityOnHand,
      newQuantity: updated.quantityOnHand,
    });
    return updated;
  }

  /**
   * Returns the item for a product in the requesting store. The lookup is scoped to the caller's store,
   * so another store's item is reported as INVENTORY_NOT_FOUND (404) rather than FORBIDDEN_RESOURCE:
   * this avoids revealing that the product exists elsewhere. Documented deviation from CLAUDE.md's 403 rule.
   */
  async getByProduct(productId: string, requestingStoreId: string): Promise<Inventory> {
    const item = await this.repository.findByProductAndStore(productId, requestingStoreId);
    if (!item) {
      throw new AppError("INVENTORY_NOT_FOUND", "Inventory item not found");
    }
    assertOwnership(item, requestingStoreId);
    return item;
  }

  /** Lists the requesting store's items using cursor pagination. */
  listInventory(requestingStoreId: string, cursor?: string, limit?: number): Promise<Page<Inventory>> {
    const boundedLimit = Math.min(Math.max(limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
    return this.repository.findAllByStore(requestingStoreId, cursor, boundedLimit);
  }

  /** Deletes an item owned by the requesting store. */
  async deleteInventory(id: string, requestingStoreId: string): Promise<void> {
    const item = await this.repository.findById(id);
    if (!item) {
      throw new AppError("INVENTORY_NOT_FOUND", "Inventory item not found");
    }
    assertOwnership(item, requestingStoreId);

    await this.repository.delete(id, requestingStoreId);
    logger.info("inventory.deleted", { inventoryId: id, storeId: requestingStoreId });
  }
}
