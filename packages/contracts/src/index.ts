import { z } from "zod";

export * from "./high-demand.js";
export * from "./internal-signature.js";

export const USER_ROLES = ["CUSTOMER", "ADMIN"] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const EVENT_CATEGORIES = ["CONCERT", "CONFERENCE", "SPORTS", "THEATRE", "OTHER"] as const;
export type EventCategory = (typeof EVENT_CATEGORIES)[number];

export const BOOKING_STATUSES = ["CONFIRMED", "CANCELLED"] as const;
export type BookingStatus = (typeof BOOKING_STATUSES)[number];

export const uuidSchema = z.string().uuid();
export const emailSchema = z.string().trim().toLowerCase().email().max(254);
export const displayNameSchema = z.string().trim().min(1).max(80);
export const passwordSchema = z
  .string()
  .min(12)
  .max(128)
  .refine((v) => new TextEncoder().encode(v).length <= 512, "Password is too long");

export const registerSchema = z
  .object({
    displayName: displayNameSchema,
    email: emailSchema,
    password: passwordSchema,
  })
  .strict();
export type RegisterInput = z.infer<typeof registerSchema>;

export const loginSchema = z.object({ email: emailSchema, password: z.string().min(1).max(128) }).strict();
export type LoginInput = z.infer<typeof loginSchema>;

export const userSchema = z.object({
  id: uuidSchema,
  email: z.string(),
  displayName: z.string(),
  role: z.enum(USER_ROLES),
});
export type UserDto = z.infer<typeof userSchema>;

export const authResponseSchema = z.object({
  accessToken: z.string(),
  expiresIn: z.number().int().positive(),
  user: userSchema,
});
export type AuthResponse = z.infer<typeof authResponseSchema>;

/** Decimal rupees string, up to 2 fractional digits, e.g. "499.00". */
export const priceStringSchema = z
  .string()
  .regex(/^\d{1,7}(\.\d{1,2})?$/, "Price must be a decimal string with at most 2 fractional digits");

export const ticketPriceSchema = priceStringSchema.refine((value) => {
  const [rupees, paise = ""] = value.split(".");
  return Number(rupees) * 100 + Number(paise.padEnd(2, "0")) <= 100_000_000;
}, "Ticket price cannot exceed ₹1,000,000.00");

export const eventInputSchema = z
  .object({
    code: z
      .string()
      .trim()
      .transform((v) => v.toUpperCase())
      .pipe(
        z
          .string()
          .regex(/^[A-Z0-9-]+$/, "Code may contain letters, digits and hyphens")
          .max(32),
      ),
    name: z.string().trim().min(1).max(120),
    venue: z.string().trim().min(1).max(160),
    category: z.enum(EVENT_CATEGORIES),
    startsAt: z.string().datetime({ offset: true }),
    ticketPrice: ticketPriceSchema,
    description: z.string().max(1000).optional(),
  })
  .strict();

export const createEventSchema = eventInputSchema.extend({
  availableSeats: z.number().int().min(1, "Enter at least one initial seat").max(1_000_000),
});
export type CreateEventInput = z.infer<typeof createEventSchema>;

export const updateEventSchema = eventInputSchema;
export type UpdateEventInput = z.infer<typeof updateEventSchema>;

export const eventSchema = z.object({
  id: uuidSchema,
  code: z.string(),
  name: z.string(),
  venue: z.string(),
  category: z.enum(EVENT_CATEGORIES),
  startsAt: z.string(),
  ticketPrice: priceStringSchema,
  capacity: z.number().int(),
  availableSeats: z.number().int(),
  description: z.string(),
});
export type EventDto = z.infer<typeof eventSchema>;

export const bookTicketsSchema = z.object({ tickets: z.number().int().min(1).max(1_000_000) }).strict();
export type BookTicketsInput = z.infer<typeof bookTicketsSchema>;

export const addSeatsSchema = z.object({ seats: z.number().int().min(1).max(1_000_000) }).strict();
export type AddSeatsInput = z.infer<typeof addSeatsSchema>;

export const bookingEventRefSchema = z.object({
  id: uuidSchema,
  name: z.string(),
  venue: z.string(),
  startsAt: z.string(),
  category: z.enum(EVENT_CATEGORIES),
});

export const bookingSchema = z.object({
  id: uuidSchema,
  eventId: uuidSchema,
  event: bookingEventRefSchema,
  tickets: z.number().int(),
  unitPrice: priceStringSchema,
  totalPrice: priceStringSchema,
  bookedAt: z.string(),
  status: z.enum(BOOKING_STATUSES),
  cancelledAt: z.string().nullable(),
});
export type BookingDto = z.infer<typeof bookingSchema>;

export function paginated<T extends z.ZodTypeAny>(item: T) {
  return z.object({
    items: z.array(item),
    page: z.number().int().positive(),
    pageSize: z.number().int().positive(),
    total: z.number().int().nonnegative(),
  });
}
export type Paginated<T> = { items: T[]; page: number; pageSize: number; total: number };

export const paginationQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(12),
});

export const searchEventsQuerySchema = paginationQuerySchema.extend({
  name: z.string().max(120).optional(),
  venue: z.string().max(160).optional(),
  category: z.enum(EVENT_CATEGORIES).optional(),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  minPrice: priceStringSchema.optional(),
  maxPrice: priceStringSchema.optional(),
  q: z.string().max(160).optional(),
});

export const errorEnvelopeSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.unknown().optional(),
    requestId: z.string(),
  }),
});
