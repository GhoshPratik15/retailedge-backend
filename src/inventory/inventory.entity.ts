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

@Entity("inventory")
// Index 1 (B-tree, composite, unique): supports findByProductAndStore(productId, storeId) and prevents duplicate products per store.
@Index("UQ_inventory_store_product", ["storeId", "productId"], { unique: true })
// Index 2 (B-tree, composite): supports cursor pagination, WHERE store_id = ? AND id > ? ORDER BY id.
@Index("IDX_inventory_store_id_cursor", ["storeId", "id"])
// Index 3 (partial): supports "out of stock items for a store" queries; only indexes rows with quantity_on_hand = 0.
@Index("IDX_inventory_store_out_of_stock", ["storeId"], { where: "quantity_on_hand = 0" })
@Check("CHK_inventory_quantity_non_negative", "quantity_on_hand >= 0")
export class Inventory {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  @Column({ name: "product_id", type: "varchar", length: 64 })
  productId!: string;

  @Column({ name: "store_id", type: "varchar", length: 64 })
  storeId!: string;

  @Column({ type: "varchar", length: 64 })
  sku!: string;

  @Column({ name: "unit_price", type: "decimal", precision: 12, scale: 4, transformer: decimalTransformer })
  unitPrice!: Decimal;

  @Column({ type: "decimal", precision: 12, scale: 4, transformer: decimalTransformer })
  cost!: Decimal;

  @Column({ name: "quantity_on_hand", type: "int" })
  quantityOnHand!: number;

  /** Optimistic concurrency control: TypeORM increments this on every update. */
  @VersionColumn({ default: 1 })
  version!: number;

  @CreateDateColumn({ name: "created_at" })
  createdAt!: Date;

  @UpdateDateColumn({ name: "updated_at" })
  updatedAt!: Date;
}
