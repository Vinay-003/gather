import type { createEventSchema, searchEventsQuerySchema, updateEventSchema } from "@gather/contracts";
import type { z } from "zod";

export type CreateEventInput = z.infer<typeof createEventSchema>;
export type UpdateEventInput = z.infer<typeof updateEventSchema>;
export type SearchInput = z.infer<typeof searchEventsQuerySchema>;
