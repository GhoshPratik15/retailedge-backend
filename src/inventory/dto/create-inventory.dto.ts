import { IsDecimal, IsInt, IsNotEmpty, IsString, Max, MaxLength, Min } from "class-validator";

/**
 * Whitelisted body for POST /inventory. store_id is deliberately absent: it comes from the JWT.
 * Money fields are decimal strings (max 4 decimal places), never JS numbers.
 */
export class CreateInventoryDto {
  @IsString() @IsNotEmpty() @MaxLength(64)
  productId!: string;

  @IsString() @IsNotEmpty() @MaxLength(64)
  sku!: string;

  @IsDecimal({ decimal_digits: "0,4" })
  unitPrice!: string;

  @IsDecimal({ decimal_digits: "0,4" })
  cost!: string;

  @IsInt() @Min(0) @Max(2147483647)
  quantityOnHand!: number;
}
