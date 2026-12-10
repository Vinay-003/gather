import type { ZodTypeAny, infer as ZodInfer } from "zod";
import { uuidSchema } from "@gather/contracts";
import { AppError } from "./errors.js";

export function parseBody<T extends ZodTypeAny>(schema: T, body: unknown): ZodInfer<T> {
  const result = schema.safeParse(body);
  if (!result.success) throw result.error;
  return result.data;
}

export function parseQuery<T extends ZodTypeAny>(schema: T, query: unknown): ZodInfer<T> {
  const result = schema.safeParse(query);
  if (!result.success) throw result.error;
  return result.data;
}

export function parseUuidParam(value: string | string[] | undefined, param = "id"): string {
  const result = uuidSchema.safeParse(value);
  if (!result.success) throw AppError.validation(`Invalid ${param}: expected a UUID`);
  return result.data;
}
