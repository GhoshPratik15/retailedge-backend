import { Brackets, Repository } from "typeorm";
import { AppError } from "../common/app-error";
import { AbandonedCart, RecoveryStatus } from "./abandoned-cart.entity";

/** Fields a status transition may write. */
export interface StatusPatch {
  recoveryStatus: RecoveryStatus;
  abandonmentTimestamp?: Date;
  voucherCode?: string | null;
  recoveryTimestamp?: Date;
}

/** Position in the analytics list: rows are ordered by (createdAt DESC, id DESC). */
export interface AnalyticsCursor {
  createdAt: Date;
  id: string;
}

/**
 * Data-access contract injected into the services. Contains no business rules.
 * `runInTransaction` hands the callback a repository bound to a single transaction; it commits when the
 * callback resolves and rolls back when it throws.
 */
export interface ICartAbandonmentRepository {
  runInTransaction<T>(work: (repo: ICartAbandonmentRepository) => Promise<T>): Promise<T>;
  findById(id: string): Promise<AbandonedCart | null>;
  /** Pending carts last touched at or before `cutoff`, ordered by id, after `cursor`. Rows locked by another scan are skipped. */
  findPendingInactive(cutoff: Date, cursor: string | undefined, limit: number): Promise<AbandonedCart[]>;
  /** True if the customer has a cart created after the given one. */
  hasNewerCart(customerId: string, storeId: string, createdAt: Date, id: string): Promise<boolean>;
  findLatestNotifiedByCustomer(customerId: string): Promise<AbandonedCart | null>;
  /** Notified carts whose abandonment_timestamp is at or before `cutoff`. Rows locked by another process are skipped. */
  findStaleNotified(cutoff: Date, limit: number): Promise<AbandonedCart[]>;
  /** Version-checked transition. Throws VERSION_CONFLICT if the row changed since it was read. */
  updateStatus(cart: AbandonedCart, patch: StatusPatch): Promise<AbandonedCart>;
  findForAnalytics(cursor: AnalyticsCursor | undefined, limit: number): Promise<AbandonedCart[]>;
}

export class TypeOrmCartAbandonmentRepository implements ICartAbandonmentRepository {
  constructor(private readonly repo: Repository<AbandonedCart>) {}

  runInTransaction<T>(work: (repo: ICartAbandonmentRepository) => Promise<T>): Promise<T> {
    return this.repo.manager.transaction((manager) =>
      work(new TypeOrmCartAbandonmentRepository(manager.getRepository(AbandonedCart))),
    );
  }

  findById(id: string): Promise<AbandonedCart | null> {
    return this.repo.findOneBy({ id });
  }

  findPendingInactive(cutoff: Date, cursor: string | undefined, limit: number): Promise<AbandonedCart[]> {
    const query = this.repo
      .createQueryBuilder("cart")
      .where("cart.recoveryStatus = :status", { status: RecoveryStatus.PENDING })
      .andWhere("cart.updatedAt <= :cutoff", { cutoff })
      .orderBy("cart.id", "ASC")
      .limit(limit)
      .setLock("pessimistic_write")
      .setOnLocked("skip_locked");
    if (cursor) {
      query.andWhere("cart.id > :cursor", { cursor });
    }
    return query.getMany();
  }

  async hasNewerCart(customerId: string, storeId: string, createdAt: Date, id: string): Promise<boolean> {
    const count = await this.repo
      .createQueryBuilder("cart")
      .where("cart.customerId = :customerId", { customerId })
      .andWhere("cart.storeId = :storeId", { storeId })
      .andWhere(
        new Brackets((qb) =>
          qb
            .where("cart.createdAt > :createdAt", { createdAt })
            .orWhere("cart.createdAt = :createdAt AND cart.id > :id", { createdAt, id }),
        ),
      )
      .getCount();
    return count > 0;
  }

  findLatestNotifiedByCustomer(customerId: string): Promise<AbandonedCart | null> {
    return this.repo.findOne({
      where: { customerId, recoveryStatus: RecoveryStatus.NOTIFIED },
      order: { createdAt: "DESC", id: "DESC" },
    });
  }

  findStaleNotified(cutoff: Date, limit: number): Promise<AbandonedCart[]> {
    return this.repo
      .createQueryBuilder("cart")
      .where("cart.recoveryStatus = :status", { status: RecoveryStatus.NOTIFIED })
      .andWhere("cart.abandonmentTimestamp <= :cutoff", { cutoff })
      .orderBy("cart.abandonmentTimestamp", "ASC")
      .addOrderBy("cart.id", "ASC")
      .limit(limit)
      .setLock("pessimistic_write")
      .setOnLocked("skip_locked")
      .getMany();
  }

  async updateStatus(cart: AbandonedCart, patch: StatusPatch): Promise<AbandonedCart> {
    // The WHERE clause carries the version and the current status: the update applies only if neither changed.
    const result = await this.repo.update(
      { id: cart.id, version: cart.version, recoveryStatus: cart.recoveryStatus },
      patch,
    );
    if (!result.affected) {
      throw new AppError("VERSION_CONFLICT", "Cart was modified by another process");
    }
    const updated = await this.repo.findOneBy({ id: cart.id });
    if (!updated) {
      throw new AppError("CART_NOT_FOUND", "Cart not found");
    }
    return updated;
  }

  findForAnalytics(cursor: AnalyticsCursor | undefined, limit: number): Promise<AbandonedCart[]> {
    const query = this.repo
      .createQueryBuilder("cart")
      .orderBy("cart.createdAt", "DESC")
      .addOrderBy("cart.id", "DESC")
      .limit(limit);
    if (cursor) {
      query.andWhere(
        new Brackets((qb) =>
          qb
            .where("cart.createdAt < :createdAt", { createdAt: cursor.createdAt })
            .orWhere("cart.createdAt = :createdAt AND cart.id < :id", { createdAt: cursor.createdAt, id: cursor.id }),
        ),
      );
    }
    return query.getMany();
  }
}
