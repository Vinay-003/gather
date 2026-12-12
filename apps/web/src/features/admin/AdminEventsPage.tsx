import { useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Pencil, Plus, Trash2 } from "lucide-react";
import type { EventDto } from "@gather/contracts";
import { api } from "../../lib/api.js";
import { formatDateTimeIST, formatPrice } from "../../lib/format.js";
import { Button, Dialog, ErrorState, Field, Input } from "../../components/ui/ui.js";
import { CATEGORY_LABELS } from "../events/EventCard.js";

export function AdminEventsPage() {
  const queryClient = useQueryClient();
  const [page, setPage] = useState(1);
  const pageSize = 12;
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ["admin-events", page],
    queryFn: () => api.adminEvents(page, pageSize),
  });
  const [deleting, setDeleting] = useState<EventDto | null>(null);
  const [seating, setSeating] = useState<EventDto | null>(null);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["admin-events"] });
    void queryClient.invalidateQueries({ queryKey: ["events"] });
  };

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api.deleteEvent(id),
    onSuccess: () => {
      invalidate();
      setDeleting(null);
    },
  });

  return (
    <main className="page-shell py-8">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-serif text-3xl text-ink sm:text-4xl">Events</h1>
          <p className="mt-1 text-muted">Create and manage events, seats and schedules.</p>
        </div>
        <Link
          to="/admin/events/new"
          className="inline-flex min-h-11 items-center gap-1.5 rounded-lg bg-pine px-4 text-sm font-semibold text-white hover:bg-pine-deep"
        >
          <Plus className="h-4 w-4" aria-hidden /> New event
        </Link>
      </div>

      <section aria-label="All events" className="mt-6">
        {isLoading ? (
          <p className="text-muted">Loading events…</p>
        ) : error ? (
          <ErrorState
            message={error instanceof Error ? error.message : "Could not load events."}
            onRetry={() => void refetch()}
          />
        ) : !data || data.items.length === 0 ? (
          <div className="rounded-xl border border-line bg-surface p-10 text-center">
            <p className="text-lg font-bold text-ink">No events yet</p>
            <p className="mt-1 text-sm text-muted">Create the first event to start selling tickets.</p>
          </div>
        ) : (
          <>
            {/* Desktop table */}
            <div className="hidden overflow-hidden rounded-xl border border-line bg-surface xl:block">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-line bg-paper text-muted">
                  <tr>
                    <th className="px-4 py-3 font-semibold">Code</th>
                    <th className="px-4 py-3 font-semibold">Event</th>
                    <th className="px-4 py-3 font-semibold">Category</th>
                    <th className="px-4 py-3 font-semibold">Date</th>
                    <th className="px-4 py-3 font-semibold">Price</th>
                    <th className="px-4 py-3 font-semibold">Seats</th>
                    <th className="px-4 py-3 text-right font-semibold">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {data.items.map((event) => (
                    <tr key={event.id} className="border-b border-line/70 last:border-0">
                      <td className="wrap-anywhere px-4 py-3 font-mono font-semibold">{event.code}</td>
                      <td className="wrap-anywhere px-4 py-3 font-semibold text-ink">{event.name}</td>
                      <td className="px-4 py-3">{CATEGORY_LABELS[event.category]}</td>
                      <td className="px-4 py-3">{formatDateTimeIST(event.startsAt)}</td>
                      <td className="px-4 py-3">{formatPrice(event.ticketPrice)}</td>
                      <td className="px-4 py-3">
                        {event.availableSeats} / {event.capacity}
                      </td>
                      <td className="px-4 py-3">
                        <EventActions
                          event={event}
                          onAddSeats={() => setSeating(event)}
                          onDelete={() => setDeleting(event)}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Mobile stacked cards */}
            <ul className="space-y-3 xl:hidden">
              {data.items.map((event) => (
                <li key={event.id} className="rounded-xl border border-line bg-surface p-4">
                  <p className="wrap-anywhere font-mono text-xs font-bold text-muted">{event.code}</p>
                  <h2 className="mt-0.5 wrap-anywhere font-bold text-ink">{event.name}</h2>
                  <p className="mt-1 text-sm text-muted">
                    {CATEGORY_LABELS[event.category]} · {formatDateTimeIST(event.startsAt)}
                  </p>
                  <p className="text-sm text-muted">
                    {formatPrice(event.ticketPrice)} · {event.availableSeats} / {event.capacity} seats
                  </p>
                  <div className="mt-3">
                    <EventActions
                      event={event}
                      onAddSeats={() => setSeating(event)}
                      onDelete={() => setDeleting(event)}
                    />
                  </div>
                </li>
              ))}
            </ul>

            {data.total > pageSize ? (
              <nav aria-label="Pagination" className="mt-6 flex flex-wrap items-center justify-center gap-3">
                <Button variant="outline" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
                  Previous
                </Button>
                <span className="text-sm text-muted">Page {page}</span>
                <Button
                  variant="outline"
                  disabled={page * pageSize >= data.total}
                  onClick={() => setPage((p) => p + 1)}
                >
                  Next
                </Button>
              </nav>
            ) : null}
          </>
        )}
      </section>

      <Dialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open && !deleteMutation.isPending) setDeleting(null);
        }}
        title="Delete this event?"
        description="Deleted events disappear from discovery. Events with confirmed bookings cannot be deleted."
      >
        {deleting ? (
          <div className="space-y-4">
            <p className="text-sm text-ink">
              <strong>{deleting.name}</strong> ({deleting.code})
            </p>
            {deleteMutation.isError ? (
              <p
                role="alert"
                className="rounded-lg border border-danger/40 bg-danger/5 px-3 py-2 text-sm font-medium text-danger"
              >
                {deleteMutation.error instanceof Error ? deleteMutation.error.message : "Delete failed."}
              </p>
            ) : null}
            <div className="flex gap-2">
              <Button
                variant="outline"
                className="flex-1"
                disabled={deleteMutation.isPending}
                onClick={() => setDeleting(null)}
              >
                Keep event
              </Button>
              <Button
                variant="danger"
                className="flex-1"
                disabled={deleteMutation.isPending}
                onClick={() => deleteMutation.mutate(deleting.id)}
              >
                {deleteMutation.isPending ? "Deleting…" : "Delete event"}
              </Button>
            </div>
          </div>
        ) : null}
      </Dialog>

      <AddSeatsDialog event={seating} onClose={() => setSeating(null)} onDone={invalidate} />
    </main>
  );
}

function EventActions({
  event,
  onAddSeats,
  onDelete,
}: {
  event: EventDto;
  onAddSeats: () => void;
  onDelete: () => void;
}) {
  return (
    <div className="flex flex-wrap gap-1.5 xl:justify-end">
      <Link
        to={`/admin/events/${event.id}/edit`}
        className="inline-flex min-h-11 items-center gap-1 rounded-lg border border-line px-3 text-sm font-semibold hover:border-pine"
      >
        <Pencil className="h-4 w-4" aria-hidden /> Edit
      </Link>
      <Button variant="outline" onClick={onAddSeats}>
        Add seats
      </Button>
      <Button variant="outline" onClick={onDelete} aria-label={`Delete ${event.name}`}>
        <Trash2 className="h-4 w-4" aria-hidden /> Delete
      </Button>
    </div>
  );
}

function AddSeatsDialog({
  event,
  onClose,
  onDone,
}: {
  event: EventDto | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const [seats, setSeats] = useState("10");
  const [error, setError] = useState<string | null>(null);
  const mutation = useMutation({
    mutationFn: (n: number) => api.addSeats(event!.id, n),
    onSuccess: () => {
      onDone();
      onClose();
    },
    onError: (err) => setError(err instanceof Error ? err.message : "Could not add seats."),
  });

  return (
    <Dialog
      open={event !== null}
      onOpenChange={(o) => {
        if (!o) {
          setError(null);
          onClose();
        }
      }}
      title="Add seats"
      description={
        event
          ? `Currently ${event.availableSeats} of ${event.capacity} seats available for ${event.name}.`
          : undefined
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          setError(null);
          const n = Number(seats);
          if (!Number.isInteger(n) || n < 1) {
            setError("Enter a whole number of at least 1.");
            return;
          }
          mutation.mutate(n);
        }}
      >
        <Field label="Seats to add" htmlFor="add-seats-count" error={error ?? undefined}>
          {(control) => (
            <Input
              {...control}
              type="number"
              min={1}
              value={seats}
              onChange={(e) => setSeats(e.target.value)}
            />
          )}
        </Field>
        <div className="flex gap-2">
          <Button variant="outline" className="flex-1" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" className="flex-1" disabled={mutation.isPending}>
            {mutation.isPending ? "Adding…" : "Add seats"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
