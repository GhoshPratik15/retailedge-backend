import Decimal from "decimal.js";
import { QueryFailedError, Repository } from "typeorm";
import { AppError } from "../common/app-error";
import { UpdateStockDto } from "./dto/update-stock.dto";
import { Inventory } from "./inventory.entity";

const DEFAULT_LIMIT = 50;
const PG_UNIQUE_VIOLATION = "23505";

/** Data for a new row. Money is already a Decimal and storeId already comes from the authenticated context. */
export interface NewInventory {
  storeId: string;
  productId: string;
  sku: string;
  unitPrice: Decimal;
  cost: Decimal;
  quantityOnHand: number;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
  hasMore: boolean;
}

/** Data-access contract injected into the service. Contains no business rules. */
export interface IInventoryRepository {
  findById(id: string): Promise<Inventory | null>;
  findByProductAndStore(productId: string, storeId: string): Promise<Inventory | null>;
  findAllByStore(storeId: string, cursor?: string, limit?: number): Promise<Page<Inventory>>;
  create(data: NewInventory): Promise<Inventory>;
  updateStock(id: string, dto: UpdateStockDto, expectedVersion: number, storeId: string): Promise<Inventory>;
  delete(id: string, storeId: string): Promise<void>;
}

export class TypeOrmInventoryRepository implements IInventoryRepository {
  constructor(private readonly repo: Repository<Inventory>) {}

  findById(id: string): Promise<Inventory | null> {
    return this.repo.findOneBy({ id });
  }

  findByProductAndStore(productId: string, storeId: string): Promise<Inventory | null> {
    return this.repo.findOneBy({ productId, storeId });
  }

  /** Cursor pagination: the cursor is the id of the last item of the previous page; results are ordered by id. */
  async findAllByStore(storeId: string, cursor?: string, limit: number = DEFAULT_LIMIT): Promise<Page<Inventory>> {
    const query = this.repo
      .createQueryBuilder("inventory")
      .where("inventory.storeId = :storeId", { storeId })
      .orderBy("inventory.id", "ASC")
      .take(limit + 1);
    if (cursor) {
      query.andWhere("inventory.id > :cursor", { cursor });
    }

    const rows = await query.getMany();
    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;
    return { items, nextCursor: hasMore ? items[items.length - 1].id : null, hasMore };
  }

  async create(data: NewInventory): Promise<Inventory> {
    try {
      return await this.repo.save(this.repo.create(data));
    } catch (err) {
      if (err instanceof QueryFailedError && (err.driverError as { code?: string })?.code === PG_UNIQUE_VIOLATION) {
        throw new AppError("INVENTORY_ALREADY_EXISTS", "Product already exists in this store");
      }
      throw err;
    }
  }

  /**
   * Optimistic locking: the update only applies if the row is still at `expectedVersion`.
   * TypeORM increments the @VersionColumn automatically on update.
   */
  async updateStock(id: string, dto: UpdateStockDto, expectedVersion: number, storeId: string): Promise<Inventory> {
    const result = await this.repo.update(
      { id, storeId, version: expectedVersion },
      { quantityOnHand: dto.quantityOnHand },
    );
    if (!result.affected) {
      throw new AppError("VERSION_CONFLICT", "Inventory was modified by another request; reload and retry");
    }
    const updated = await this.repo.findOneBy({ id, storeId });
    if (!updated) {
      throw new AppError("INVENTORY_NOT_FOUND", "Inventory item not found");
    }
    return updated;
  }

  async delete(id: string, storeId: string): Promise<void> {
    const result = await this.repo.delete({ id, storeId });
    if (!result.affected) {
      throw new AppError("INVENTORY_NOT_FOUND", "Inventory item not found");
    }
  }
}
