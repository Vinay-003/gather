import { useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import {
  createEventSchema,
  EVENT_CATEGORIES,
  ticketPriceSchema,
  type CreateEventInput,
  type EventCategory,
} from "@gather/contracts";
import { api, ApiError } from "../../lib/api.js";
import { isoToLocalInput, localInputToIso } from "../../lib/format.js";
import { Button, ErrorState, Field, Input } from "../../components/ui/ui.js";
import { CATEGORY_LABELS } from "../events/EventCard.js";
import { SalePanel } from "./SalePanel.js";

const formSchema = z.object({
  code: z.string().trim().min(1, "Code is required").max(32),
  name: z.string().trim().min(1, "Name is required").max(120),
  venue: z.string().trim().min(1, "Venue is required").max(160),
  category: z.enum(EVENT_CATEGORIES),
  startsAtLocal: z.string().min(1, "Date and time are required"),
  ticketPrice: ticketPriceSchema,
  availableSeats: z.number().int().min(0).max(1_000_000),
  description: z.string().max(1000).optional(),
});
const createFormSchema = formSchema.extend({
  availableSeats: createEventSchema.shape.availableSeats,
});
type FormValues = z.infer<typeof formSchema>;

export function EventFormPage({ mode }: { mode: "new" | "edit" }) {
  const { id } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [serverError, setServerError] = useState<string | null>(null);

  const eventQuery = useQuery({
    queryKey: ["event", id],
    queryFn: () => api.getEvent(id ?? ""),
    enabled: mode === "edit" && Boolean(id),
  });

  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<FormValues>({
    resolver: zodResolver(mode === "new" ? createFormSchema : formSchema),
    ...(mode === "edit" && eventQuery.data
      ? {
          values: {
            code: eventQuery.data.code,
            name: eventQuery.data.name,
            venue: eventQuery.data.venue,
            category: eventQuery.data.category,
            startsAtLocal: isoToLocalInput(eventQuery.data.startsAt),
            ticketPrice: eventQuery.data.ticketPrice,
            availableSeats: eventQuery.data.availableSeats,
            description: eventQuery.data.description,
          } satisfies FormValues,
        }
      : {}),
  });

  if (mode === "edit" && eventQuery.isLoading)
    return (
      <main className="mx-auto max-w-3xl px-4 py-8 sm:px-6">
        <p className="text-muted">Loading event…</p>
      </main>
    );
  if (mode === "edit" && eventQuery.error) {
    return (
      <main className="mx-auto max-w-3xl px-4 py-8 sm:px-6">
        <ErrorState
          message={
            eventQuery.error instanceof Error ? eventQuery.error.message : "Could not load this event."
          }
          onRetry={() => void eventQuery.refetch()}
        />
      </main>
    );
  }

  const onSubmit = async (values: FormValues) => {
    setServerError(null);
    const existingStartsAt = eventQuery.data?.startsAt;
    const startsAt =
      existingStartsAt && isoToLocalInput(existingStartsAt) === values.startsAtLocal
        ? existingStartsAt
        : localInputToIso(values.startsAtLocal);
    const base = {
      code: values.code,
      name: values.name,
      venue: values.venue,
      category: values.category as EventCategory,
      startsAt,
      ticketPrice: values.ticketPrice,
      description: values.description ?? "",
    };
    try {
      if (mode === "new") {
        const input: CreateEventInput = { ...base, availableSeats: values.availableSeats };
        await api.createEvent(input);
      } else {
        await api.updateEvent(id ?? "", base);
      }
      void queryClient.invalidateQueries({ queryKey: ["admin-events"] });
      void queryClient.invalidateQueries({ queryKey: ["events"] });
      if (id) void queryClient.invalidateQueries({ queryKey: ["event", id] });
      navigate("/admin/events");
    } catch (err) {
      setServerError(err instanceof ApiError ? err.message : "Could not save the event.");
    }
  };

  return (
    <main className="mx-auto max-w-3xl px-4 py-8 sm:px-6">
      <Link to="/admin/events" className="text-sm font-semibold text-pine hover:underline">
        ← All events
      </Link>
      <h1 className="mt-3 font-serif text-3xl text-ink sm:text-4xl">
        {mode === "new" ? "New event" : "Edit event"}
      </h1>
      <p className="mt-1 text-muted">
        Date and time are in Indian Standard Time (IST, UTC+05:30). Prices are in rupees, e.g. 499.00.
      </p>

      <form
        onSubmit={handleSubmit(onSubmit)}
        noValidate
        className="mt-6 space-y-4 rounded-xl border border-line bg-surface p-5"
      >
        {serverError ? (
          <p
            role="alert"
            className="rounded-lg border border-danger/40 bg-danger/5 px-3 py-2 text-sm font-medium text-danger"
          >
            {serverError}
          </p>
        ) : null}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Event code" htmlFor="ev-code" error={errors.code?.message}>
            {(control) => <Input {...control} placeholder="JAZZ-2026-01" {...register("code")} />}
          </Field>
          <Field label="Category" htmlFor="ev-category" error={errors.category?.message}>
            {(control) => (
              <select
                {...control}
                className="min-h-11 w-full rounded-lg border border-line bg-surface px-3 text-base"
                {...register("category")}
              >
                {EVENT_CATEGORIES.map((c) => (
                  <option key={c} value={c}>
                    {CATEGORY_LABELS[c]}
                  </option>
                ))}
              </select>
            )}
          </Field>
        </div>
        <Field label="Event name" htmlFor="ev-name" error={errors.name?.message}>
          {(control) => <Input {...control} placeholder="Monsoon Jazz Night" {...register("name")} />}
        </Field>
        <Field label="Venue" htmlFor="ev-venue" error={errors.venue?.message}>
          {(control) => (
            <Input {...control} placeholder="Riverfront Stage, Ahmedabad" {...register("venue")} />
          )}
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Starts at (IST)" htmlFor="ev-starts" error={errors.startsAtLocal?.message}>
            {(control) => <Input {...control} type="datetime-local" {...register("startsAtLocal")} />}
          </Field>
          <Field label="Ticket price (₹)" htmlFor="ev-price" error={errors.ticketPrice?.message}>
            {(control) => (
              <Input {...control} inputMode="decimal" placeholder="499.00" {...register("ticketPrice")} />
            )}
          </Field>
        </div>
        {mode === "new" ? (
          <Field
            label="Available seats"
            htmlFor="ev-seats"
            error={errors.availableSeats?.message}
            description="Initial capacity equals available seats; use “Add seats” later to grow it."
          >
            {(control) => (
              <Input
                {...control}
                type="number"
                min={1}
                {...register("availableSeats", { valueAsNumber: true })}
              />
            )}
          </Field>
        ) : (
          <p className="text-sm text-muted">
            Seat counts are managed with “Add seats” from the events list, and bookings already made keep
            their original price.
          </p>
        )}
        <Field label="Description (optional)" htmlFor="ev-desc" error={errors.description?.message}>
          {(control) => (
            <textarea
              {...control}
              rows={4}
              className="w-full rounded-lg border border-line bg-surface px-3 py-2 text-base focus:border-pine"
              placeholder="What should attendees expect?"
              {...register("description")}
            />
          )}
        </Field>
        <div className="flex gap-2 pt-1">
          <Button type="submit" className="flex-1" disabled={isSubmitting}>
            {isSubmitting ? "Saving…" : mode === "new" ? "Create event" : "Save changes"}
          </Button>
          <Button variant="outline" onClick={() => navigate("/admin/events")} disabled={isSubmitting}>
            Cancel
          </Button>
        </div>
      </form>
      {mode === "edit" && id ? <SalePanel eventId={id} /> : null}
    </main>
  );
}
