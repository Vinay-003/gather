import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, CalendarDays, MapPin } from "lucide-react";
import { api } from "../../lib/api.js";
import { formatDateTimeIST, formatPrice } from "../../lib/format.js";
import { CategoryArt } from "../../components/ui/CategoryArt.js";
import { Button, ErrorState } from "../../components/ui/ui.js";
import { CATEGORY_LABELS, hasStarted, isSoldOut } from "./EventCard.js";
import { BookingDialog } from "./BookingDialog.js";

export function EventDetailPage() {
  const { id } = useParams();
  const [dialogOpen, setDialogOpen] = useState(false);
  const {
    data: event,
    isLoading,
    error,
    refetch,
  } = useQuery({
    queryKey: ["event", id],
    queryFn: () => api.getEvent(id ?? ""),
    enabled: Boolean(id),
  });

  if (isLoading) {
    return (
      <main className="page-shell py-8" aria-busy="true">
        <div className="h-8 w-40 animate-pulse rounded bg-line/70" />
        <div className="mt-6 aspect-[16/9] animate-pulse rounded-xl bg-line/70" />
      </main>
    );
  }
  if (error || !event) {
    return (
      <main className="page-shell py-8">
        <ErrorState
          message={error instanceof Error ? error.message : "Event not found."}
          onRetry={() => void refetch()}
        />
      </main>
    );
  }

  const soldOut = isSoldOut(event);
  const started = hasStarted(event);

  return (
    <main className="page-shell py-8">
      <Link
        to="/events"
        className="inline-flex min-h-11 items-center gap-1 text-sm font-semibold text-pine hover:underline"
      >
        <ArrowLeft className="h-4 w-4" aria-hidden /> All events
      </Link>
      <div className="mt-4 grid grid-cols-1 gap-8 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
        <div className="min-w-0 wrap-anywhere">
          <div className="overflow-hidden rounded-xl border border-line">
            <CategoryArt category={event.category} className="aspect-[16/9] w-full" />
          </div>
          <p className="mt-4 text-xs font-bold uppercase tracking-wide text-pine">
            {CATEGORY_LABELS[event.category]}
          </p>
          <h1 className="mt-1 font-serif text-3xl text-ink sm:text-4xl">{event.name}</h1>
          <div className="mt-3 space-y-1 text-base text-muted">
            <p className="flex items-center gap-2">
              <CalendarDays className="h-5 w-5" aria-hidden /> {formatDateTimeIST(event.startsAt)}
            </p>
            <p className="flex items-center gap-2">
              <MapPin className="h-5 w-5 shrink-0" aria-hidden /> <span>{event.venue}</span>
            </p>
          </div>
          {event.description ? (
            <p className="mt-5 max-w-prose leading-relaxed text-ink">{event.description}</p>
          ) : null}
        </div>

        <aside
          className="h-fit rounded-xl border border-line bg-surface p-5 lg:sticky lg:top-6"
          aria-label="Booking panel"
        >
          <p className="text-sm text-muted">Ticket price</p>
          <p className="text-3xl font-extrabold text-ink">{formatPrice(event.ticketPrice)}</p>
          <p className="mt-2 text-sm">
            {soldOut ? (
              <span className="font-bold text-danger">Sold out</span>
            ) : (
              <span className="text-muted">
                {event.availableSeats} of {event.capacity} seats available
              </span>
            )}
          </p>
          {started ? (
            <Button disabled className="mt-4 w-full">
              Event has started
            </Button>
          ) : (
            <Button className="mt-4 w-full" disabled={soldOut} onClick={() => setDialogOpen(true)}>
              {soldOut ? "Sold out" : "Book tickets"}
            </Button>
          )}
          <p className="mt-3 text-xs leading-relaxed text-muted">
            Reservation confirmed instantly, no payment taken. Cancel any time before the event starts and
            your seats return to sale.
          </p>
        </aside>
      </div>

      <BookingDialog event={event} open={dialogOpen} onClose={() => setDialogOpen(false)} />
    </main>
  );
}
