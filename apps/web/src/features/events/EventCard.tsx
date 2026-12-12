import { Link } from "react-router-dom";
import type { EventCategory, EventDto } from "@gather/contracts";
import { formatDateTimeIST, formatPrice } from "../../lib/format.js";
import { CategoryArt } from "../../components/ui/CategoryArt.js";
import { Button } from "../../components/ui/ui.js";

export const CATEGORY_LABELS: Record<EventCategory, string> = {
  CONCERT: "Music",
  CONFERENCE: "Conference",
  SPORTS: "Sports",
  THEATRE: "Theatre",
  OTHER: "Other",
};

export function isSoldOut(event: EventDto): boolean {
  return event.availableSeats <= 0;
}

export function hasStarted(event: EventDto): boolean {
  return new Date(event.startsAt).getTime() <= Date.now();
}

export function EventCard({ event, onBook }: { event: EventDto; onBook: (event: EventDto) => void }) {
  const soldOut = isSoldOut(event);
  const started = hasStarted(event);
  return (
    <article className="flex flex-col overflow-hidden rounded-xl border border-line bg-surface">
      <Link to={`/events/${event.id}`} className="block" aria-label={`View ${event.name}`}>
        <CategoryArt category={event.category} className="aspect-[16/9] w-full" />
      </Link>
      <div className="flex flex-1 flex-col wrap-anywhere p-4">
        <p className="text-xs font-bold uppercase tracking-wide text-pine">
          {CATEGORY_LABELS[event.category]}
        </p>
        <h3 className="mt-1 text-lg font-bold leading-snug text-ink">
          <Link to={`/events/${event.id}`} className="hover:text-pine">
            {event.name}
          </Link>
        </h3>
        <p className="mt-1 text-sm text-muted">{formatDateTimeIST(event.startsAt)}</p>
        <p className="text-sm text-muted">{event.venue}</p>
        <div className="mt-3 flex flex-wrap items-baseline justify-between gap-2">
          <p className="text-lg font-extrabold text-ink">{formatPrice(event.ticketPrice)}</p>
          {soldOut ? (
            <p className="text-sm font-bold text-danger">Sold out</p>
          ) : event.availableSeats <= 5 ? (
            <p className="text-sm font-bold text-pine">Only {event.availableSeats} left</p>
          ) : (
            <p className="text-sm text-muted">{event.availableSeats} seats left</p>
          )}
        </div>
        <div className="mt-4 flex-1" />
        {started && !soldOut ? (
          <Button disabled className="w-full" aria-disabled="true">
            Event has started
          </Button>
        ) : (
          <Button className="w-full" disabled={soldOut} onClick={() => onBook(event)}>
            {soldOut ? "Sold out" : "Book tickets"}
          </Button>
        )}
      </div>
    </article>
  );
}
