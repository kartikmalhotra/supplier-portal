import { ObjectId } from 'mongodb';
import { z } from 'zod';
import { AppError } from '../errors.js';

/**
 * Every request body, query and path parameter passes through a schema. Besides catching mistakes
 * this is the NoSQL-injection defence: a string field can only ever be a string, so an object such as
 * {"$ne": null} is rejected here and never reaches a query.
 */
export function parse<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new AppError(400, 'VALIDATION_ERROR', 'The request is not valid.', {
      issues: result.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
    });
  }
  return result.data;
}

export const objectId = z
  .string()
  .regex(/^[0-9a-fA-F]{24}$/, 'must be a 24-character id')
  .transform((value) => new ObjectId(value));

export function idParam(value: unknown): ObjectId {
  return parse(objectId, value);
}

export const currencyCode = z
  .string()
  .regex(/^[A-Za-z]{3}$/, 'must be a three-letter currency code')
  .transform((value) => value.toUpperCase());
