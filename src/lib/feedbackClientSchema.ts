import { z } from "zod"

/**
 * Optional browser context a feedback form sends along with a report.
 * Shared by the staff (`feedback.ts`) and public (`publicFeedback.ts`) actions.
 */
export const feedbackClientSchema = z
  .object({
    userAgent: z.string().max(500, "Must be 500 characters or fewer").optional(),
    language: z.string().max(50, "Must be 50 characters or fewer").optional(),
    viewport: z.string().max(40, "Must be 40 characters or fewer").optional(),
    screen: z.string().max(40, "Must be 40 characters or fewer").optional(),
    dpr: z.number().finite().optional(),
  })
  .optional()
