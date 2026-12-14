import Decimal from "decimal.js";
import { ValueTransformer } from "typeorm";

/** Maps DECIMAL(12,4) columns (returned by pg as strings) to/from Decimal. */
export const decimalTransformer: ValueTransformer = {
  to: (value?: Decimal | null): string | null | undefined =>
    value === null || value === undefined ? (value as null | undefined) : value.toFixed(4),
  from: (value?: string | null): Decimal | null =>
    value === null || value === undefined ? null : new Decimal(value),
};
