import "reflect-metadata";
import { DataSource } from "typeorm";
import { AbandonedCart } from "../cart/abandoned-cart.entity";
import { Inventory } from "../inventory/inventory.entity";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

export const AppDataSource = new DataSource({
  type: "postgres",
  host: process.env.DB_HOST ?? "localhost",
  port: Number(process.env.DB_PORT ?? 5432),
  username: required("DB_USER"),
  password: required("DB_PASSWORD"),
  database: required("DB_NAME"),
  entities: [Inventory, AbandonedCart],
  // Dev convenience only: creates the table, indexes and CHECK constraint. Use migrations in production.
  synchronize: process.env.DB_SYNCHRONIZE === "true",
});
