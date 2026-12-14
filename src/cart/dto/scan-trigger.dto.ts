import { IsInt, IsOptional, IsUUID, Max, Min } from "class-validator";

/** Whitelisted body for POST /scan/abandoned-carts. The cursor is the id of the last processed cart. */
export class ScanTriggerDto {
  @IsOptional() @IsInt() @Min(1) @Max(1000)
  batchSize?: number;

  @IsOptional() @IsUUID()
  cursor?: string;
}
