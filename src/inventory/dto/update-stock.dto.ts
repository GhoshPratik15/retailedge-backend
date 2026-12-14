import { IsInt, Max, Min } from "class-validator";

/** Whitelisted body for PATCH /inventory/:id/stock. The upper bound is the Postgres `int` maximum. */
export class UpdateStockDto {
  @IsInt() @Min(0) @Max(2147483647)
  quantityOnHand!: number;
}
