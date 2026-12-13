import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";
import { api } from "../../lib/api.js";
import { formatDateTimeIST } from "../../lib/format.js";
import { CategoryArt } from "../../components/ui/CategoryArt.js";
import { ErrorState } from "../../components/ui/ui.js";

const labels: Record<string, string> = {
  PREQUEUED: "Pre-sale registration",
  WAITING: "Waiting for admission",
  ADMITTING: "Admission in progress",
  ADMITTED: "Admitted",
  PROCESSING: "Processing your request",
  CONFIRMED: "Booking confirmed",
  REJECTED: "Request could not be completed",
};

export function WaitingRoomPage() {
  const { id = "" } = useParams();
  const event = useQuery({ queryKey: ["event", id], queryFn: () => api.getEvent(id), enabled: Boolean(id) });
  const status = useQuery({
    queryKey: ["waiting-room", id],
    queryFn: () => api.waitingStatus(id),
    enabled: Boolean(id),
    retry: 2,
    refetchInterval: (query) => {
      const entry = query.state.data;
      if (entry?.status === "CONFIRMED" || entry?.status === "REJECTED") return false;
      const base = entry?.pollAfterMs ?? 30_000;
      return Math.min(120_000, Math.round(base * (1 + Math.random() * 0.2)));
    },
    refetchIntervalInBackground: false,
  });
  if (event.isLoading)
    return (
      <main className="page-shell py-8" aria-busy="true">
        Loading event…
      </main>
    );
  if (!event.data)
    return (
      <main className="page-shell py-8">
        <ErrorState message="Could not load this event." onRetry={() => void event.refetch()} />
      </main>
    );
  const entry = status.data;
  return (
    <main className="page-shell py-8">
      <Link className="text-sm font-semibold text-pine hover:underline" to={`/events/${id}`}>
        ← Event details
      </Link>
      <div className="mt-5 grid gap-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <div>
          <CategoryArt
            category={event.data.category}
            className="aspect-[16/9] w-full overflow-hidden rounded-xl"
          />
          <h1 className="mt-5 font-serif text-3xl text-ink sm:text-4xl">{event.data.name}</h1>
          <p className="mt-2 text-muted">
            {formatDateTimeIST(event.data.startsAt)} · {event.data.venue}
          </p>
        </div>
        <section
          className="h-fit rounded-xl border border-line bg-surface p-6"
          aria-labelledby="queue-heading"
        >
          <h2 id="queue-heading" className="font-serif text-2xl text-ink">
            Your waiting room
          </h2>
          <div className="mt-5" role="status" aria-live="polite">
            {entry ? (
              <>
                <p className="font-semibold text-ink">{labels[entry.status]}</p>
                {entry.position !== null ? (
                  <p className="mt-2 text-3xl font-bold text-pine">Position {entry.position}</p>
                ) : null}
                <p className="mt-3 text-muted">Requested tickets: {entry.requestedQuantity}</p>
                {entry.status === "REJECTED" ? (
                  <p className="mt-2 text-danger">{entry.failureCode?.replaceAll("_", " ")}</p>
                ) : null}
                {entry.status === "CONFIRMED" ? (
                  <Link className="mt-3 inline-block font-semibold text-pine underline" to="/bookings">
                    View your bookings
                  </Link>
                ) : null}
                <p className="mt-3 text-xs text-muted">
                  Last updated {new Date(status.dataUpdatedAt).toLocaleTimeString()}
                </p>
              </>
            ) : status.isPending ? (
              <p>Finding your place…</p>
            ) : null}
            {status.isError ? (
              <p className="mt-3 text-danger">
                {entry
                  ? "Connection interrupted. Your place is saved; we will retry."
                  : "Could not find your waiting-room entry. Return to the event to join or try again."}
              </p>
            ) : null}
          </div>
          <p className="mt-5 text-sm leading-relaxed text-muted">
            Your place in the queue is saved. Refreshing or opening another tab will not improve your
            position. Joining does not guarantee a ticket.
          </p>
          {status.isError ? (
            <button
              className="mt-4 min-h-11 font-semibold text-pine underline"
              onClick={() => void status.refetch()}
            >
              Try again
            </button>
          ) : null}
        </section>
      </div>
    </main>
  );
}
