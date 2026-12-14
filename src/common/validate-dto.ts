import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { AppError } from "./app-error";

/**
 * Converts a request body into a DTO instance and validates it. Unknown properties are rejected
 * (`forbidNonWhitelisted`), which prevents mass assignment. Error messages name fields only, never values.
 */
export async function validateDto<T extends object>(dtoClass: new () => T, body: unknown): Promise<T> {
  const instance = plainToInstance(dtoClass, (body ?? {}) as object);
  const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
  if (errors.length > 0) {
    const message = errors.map((e) => Object.values(e.constraints ?? {}).join(", ")).join("; ");
    throw new AppError("VALIDATION_FAILED", message);
  }
  return instance;
}
