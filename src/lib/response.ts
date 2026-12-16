import { z } from 'zod';

/**
 * Every JSON response uses one envelope:
 *   success: { data, meta? }
 *   failure: { error: { code, message, details? } }
 */
export const ok = <T>(data: T, meta?: Record<string, unknown>) => (meta ? { data, meta } : { data });

export const errorEnvelope = z.object({
  error: z.object({ code: z.string(), message: z.string(), details: z.unknown().optional() }),
});

export const envelope = <T extends z.ZodTypeAny>(data: T) => z.object({ data });
export const pagedEnvelope = <T extends z.ZodTypeAny>(item: T) =>
  z.object({
    data: z.array(item),
    meta: z.object({ page: z.number(), pageSize: z.number(), total: z.number(), totalPages: z.number() }),
  });
