import { z } from 'zod';

export const uuid = z.string().uuid();

export const orgParams = z.object({ orgId: uuid });
export const clientParams = orgParams.extend({ clientId: uuid });
export const sessionParams = orgParams.extend({ sessionId: uuid });

/** Optional trimmed text: empty strings become null. */
export const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => (v == null || v === '' ? null : v));

/** KRA PIN shape (letter, nine digits, letter). A format check only, not proof of registration. */
export const kraPin = z
  .string()
  .trim()
  .transform((v) => v.replace(/\s+/g, '').toUpperCase())
  .pipe(z.string().regex(/^[A-Z]\d{9}[A-Z]$/, 'KRA PIN must look like P051234567X (letter, 9 digits, letter).'));

export const optionalKraPin = z
  .string()
  .trim()
  .nullish()
  .transform((v) => (v == null || v === '' ? null : v.replace(/\s+/g, '').toUpperCase()))
  .pipe(z.string().regex(/^[A-Z]\d{9}[A-Z]$/, 'KRA PIN must look like P051234567X (letter, 9 digits, letter).').nullable());

export const optionalEmail = z
  .string()
  .trim()
  .nullish()
  .transform((v) => (v == null || v === '' ? null : v.toLowerCase()))
  .pipe(z.string().email('Enter a valid email address.').max(254).nullable());

export const optionalPhone = z
  .string()
  .trim()
  .nullish()
  .transform((v) => (v == null || v === '' ? null : v.replace(/[\s()-]/g, '')))
  .pipe(z.string().regex(/^\+?\d{9,15}$/, 'Enter a valid phone number, e.g. +254712345678.').nullable());

export const reconciliationDefaultsSchema = z.object({
  dateToleranceDays: z.number().int().min(0).max(90),
  amountToleranceCents: z.number().int().min(0).max(10_000_000),
  amountTolerancePercent: z.number().min(0).max(10),
  nameSimilarityThreshold: z.number().min(0.5).max(1),
});
