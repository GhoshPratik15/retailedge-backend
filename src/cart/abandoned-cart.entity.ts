import Decimal from "decimal.js";
import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
  VersionColumn,
} from "typeorm";
import { decimalTransformer } from "../common/decimal.transformer";

export enum RecoveryStatus {
  PENDING = "pending",
  NOTIFIED = "notified",
  CONVERTED = "converted",
  EXPIRED = "expired",
}

/** One cart line. `unit_price` is a decimal string, never a JS number. */
export interface CartItem {
  product_id: string;
  quantity: number;
  unit_price: string;
}

@Entity("abandoned_cart")
// Index 1 (B-tree, composite): per-customer lookups, i.e.
//   WHERE customer_id = ? AND recovery_status = 'notified' ORDER BY created_at DESC  (most recent notified cart for an order)
//   WHERE customer_id = ? AND created_at > ?                                          (is there a newer cart for this customer?)
// Note: the leading column is customer_id, so this does not serve the global detection scan; Index 3 does.
@Index("IDX_abandoned_cart_customer_status_created", ["customerId", "recoveryStatus", "createdAt"])
// Index 2 (B-tree): expiry scan, i.e.
//   WHERE recovery_status = 'notified' AND abandonment_timestamp <= :now - 24h ORDER BY abandonment_timestamp
@Index("IDX_abandoned_cart_status_abandonment", ["recoveryStatus", "abandonmentTimestamp"])
// Index 3 (partial B-tree): abandonment detection scan with id cursor, i.e.
//   WHERE recovery_status = 'pending' AND updated_at <= :now - 30 min AND id > :cursor ORDER BY id LIMIT :batchSize
// Only pending rows are indexed, so the index stays small as carts reach a terminal status.
@Index("IDX_abandoned_cart_pending_scan", ["id", "updatedAt"], { where: "recovery_status = 'pending'" })
// Index 4 (B-tree, composite): admin analytics list with cursor paging, i.e.
//   WHERE (created_at, id) < (:cursorTime, :cursorId) ORDER BY created_at DESC, id DESC LIMIT :limit
@Index("IDX_abandoned_cart_created_id", ["createdAt", "id"])
// Index 5 (partial unique B-tree): a voucher code can be attached to at most one cart.
@Index("UQ_abandoned_cart_voucher_code", ["voucherCode"], { unique: true, where: "voucher_code IS NOT NULL" })
@Check("CHK_abandoned_cart_total_non_negative", "cart_total >= 0")
@Check("CHK_abandoned_cart_currency_upper", "currency = upper(currency)")
@Check("CHK_abandoned_cart_converted_has_timestamp", "recovery_status <> 'converted' OR recovery_timestamp IS NOT NULL")
export class AbandonedCart {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  @Column({ name: "customer_id", type: "varchar", length: 64 })
  customerId!: string;

  /** Added beyond the brief: CLAUDE.md requires store_id on customer-facing data. See SPEC.md section 9. */
  @Column({ name: "store_id", type: "varchar", length: 64 })
  storeId!: string;

  @Column({ name: "session_id", type: "varchar", length: 128 })
  sessionId!: string;

  @Column({ type: "jsonb" })
  items!: CartItem[];

  @Column({ name: "cart_total", type: "decimal", precision: 12, scale: 4, transformer: decimalTransformer })
  cartTotal!: Decimal;

  @Column({ type: "char", length: 3 })
  currency!: string;

  @Column({ name: "abandonment_timestamp", type: "timestamptz", nullable: true })
  abandonmentTimestamp!: Date | null;

  @Column({ name: "recovery_status", type: "enum", enum: RecoveryStatus, default: RecoveryStatus.PENDING })
  recoveryStatus!: RecoveryStatus;

  @Column({ name: "voucher_code", type: "varchar", length: 64, nullable: true })
  voucherCode!: string | null;

  @Column({ name: "recovery_timestamp", type: "timestamptz", nullable: true })
  recoveryTimestamp!: Date | null;

  /** Optimistic concurrency control: TypeORM increments this on every update. */
  @VersionColumn({ default: 1 })
  version!: number;

  @CreateDateColumn({ name: "created_at", type: "timestamptz" })
  createdAt!: Date;

  @UpdateDateColumn({ name: "updated_at", type: "timestamptz" })
  updatedAt!: Date;
}
