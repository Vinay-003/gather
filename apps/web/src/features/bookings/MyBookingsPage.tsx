import { useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarDays } from "lucide-react";
import type { BookingDto } from "@gather/contracts";
import { api } from "../../lib/api.js";
import { formatDateTimeIST, formatPrice } from "../../lib/format.js";
import { Button, Dialog, ErrorState, SkeletonCard } from "../../components/ui/ui.js";

export function MyBookingsPage() {
  const queryClient = useQueryClient();
  const [page, setPage] = useState(1);
  const pageSize = 12;
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ["bookings", page],
    queryFn: () => api.myBookings(page, pageSize),
  });
  const [cancelling, setCancelling] = useState<BookingDto | null>(null);

  const cancelMutation = useMutation({
    mutationFn: (id: string) => api.cancelBooking(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["bookings"] });
      void queryClient.invalidateQueries({ queryKey: ["events"] });
      setCancelling(null);
    },
  });

  const now = Date.now();
  const canCancel = (b: BookingDto) => b.status === "CONFIRMED" && new Date(b.event.startsAt).getTime() > now;

  return (
    <main className="page-shell py-8">
      <h1 className="font-serif text-3xl text-ink sm:text-4xl">My bookings</h1>
      <p className="mt-2 text-muted">
        Your confirmed reservations and history. Cancel any time before the event starts.
      </p>

      <section aria-label="Your bookings" className="mt-6">
        {isLoading ? (
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {Array.from({ length: 3 }).map((_, i) => (
              <SkeletonCard key={i} />
            ))}
          </div>
        ) : error ? (
          <ErrorState
            message={error instanceof Error ? error.message : "Could not load your bookings."}
            onRetry={() => void refetch()}
          />
        ) : !data || data.items.length === 0 ? (
          <div className="rounded-xl border border-line bg-surface p-6 text-center sm:p-10">
            <p className="text-lg font-bold text-ink">No bookings yet</p>
            <p className="mt-1 text-sm text-muted">Find an event worth showing up for.</p>
            <Link
              to="/events"
              className="mt-4 inline-flex min-h-11 items-center rounded-lg bg-pine px-4 text-sm font-semibold text-white hover:bg-pine-deep"
            >
              Discover events
            </Link>
          </div>
        ) : (
          <>
            <ul className="space-y-4">
              {data.items.map((booking) => (
                <li key={booking.id} className="rounded-xl border border-line bg-surface p-4 sm:p-5">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1 basis-52 wrap-anywhere">
                      <h2 className="text-lg font-bold text-ink">{booking.event.name}</h2>
                      <p className="mt-0.5 flex items-start gap-1.5 text-sm text-muted">
                        <CalendarDays className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
                        <span>
                          {formatDateTimeIST(booking.event.startsAt)} · {booking.event.venue}
                        </span>
                      </p>
                      <p className="mt-1 text-sm text-muted">
                        Booked {formatDateTimeIST(booking.bookedAt)} · {booking.tickets}{" "}
                        {booking.tickets === 1 ? "ticket" : "tickets"} · {formatPrice(booking.totalPrice)}
                      </p>
                    </div>
                    <div className="flex flex-col items-end gap-2">
                      <span
                        className={`rounded-full px-3 py-1 text-xs font-bold uppercase tracking-wide ${
                          booking.status === "CONFIRMED" ? "bg-accent text-accent-ink" : "bg-line text-muted"
                        }`}
                      >
                        {booking.status === "CONFIRMED" ? "Confirmed" : "Cancelled"}
                      </span>
                      {canCancel(booking) ? (
                        <Button
                          variant="outline"
                          onClick={() => setCancelling(booking)}
                          disabled={cancelMutation.isPending && cancelMutation.variables === booking.id}
                        >
                          Cancel booking
                        </Button>
                      ) : null}
                    </div>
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
        open={cancelling !== null}
        onOpenChange={(open) => {
          if (!open && !cancelMutation.isPending) setCancelling(null);
        }}
        title="Cancel this booking?"
        description="Your tickets will be returned to the event's available seats immediately."
      >
        {cancelling ? (
          <div className="space-y-4">
            <p className="text-sm text-ink">
              <strong>{cancelling.event.name}</strong> · {cancelling.tickets}{" "}
              {cancelling.tickets === 1 ? "ticket" : "tickets"} · {formatPrice(cancelling.totalPrice)}
            </p>
            {cancelMutation.isError ? (
              <p
                role="alert"
                className="rounded-lg border border-danger/40 bg-danger/5 px-3 py-2 text-sm font-medium text-danger"
              >
                {cancelMutation.error instanceof Error
                  ? cancelMutation.error.message
                  : "Cancellation failed."}
              </p>
            ) : null}
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                className="flex-1 basis-32"
                disabled={cancelMutation.isPending}
                onClick={() => setCancelling(null)}
              >
                Keep booking
              </Button>
              <Button
                variant="danger"
                className="flex-1 basis-32"
                disabled={cancelMutation.isPending}
                onClick={() => cancelMutation.mutate(cancelling.id)}
              >
                {cancelMutation.isPending ? "Cancelling…" : "Yes, cancel booking"}
              </Button>
            </div>
          </div>
        ) : null}
      </Dialog>
    </main>
  );
}
