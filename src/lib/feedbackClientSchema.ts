import { z } from "zod"

/**
 * Optional browser context a feedback form sends along with a report.
 * Shared by the staff (`feedback.ts`) and public (`publicFeedback.ts`) actions.
 */
export const feedbackClientSchema = z
  .object({
    userAgent: z.string().max(500, "Too long").optional(),
    language: z.string().max(50, "Too long").optional(),
    viewport: z.string().max(40, "Too long").optional(),
    screen: z.string().max(40, "Too long").optional(),
    dpr: z.number().finite().optional(),
  })
  .optional()
