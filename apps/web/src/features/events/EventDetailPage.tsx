import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, CalendarDays, MapPin } from "lucide-react";
import { api, ApiError } from "../../lib/api.js";
import { formatDateTimeIST, formatPrice } from "../../lib/format.js";
import { CategoryArt } from "../../components/ui/CategoryArt.js";
import { Button, ErrorState } from "../../components/ui/ui.js";
import { CATEGORY_LABELS, hasStarted, isSoldOut } from "./EventCard.js";
import { BookingDialog } from "./BookingDialog.js";

declare global {
  interface Window {
    turnstile?: {
      render: (element: HTMLElement, options: Record<string, unknown>) => string;
      remove: (id: string) => void;
      reset: (id: string) => void;
    };
  }
}

export function EventDetailPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const key = useRef<string | null>(null);
  const [quantity, setQuantity] = useState(1);
  const [joining, setJoining] = useState(false);
  const [challenge, setChallenge] = useState("");
  const challengeRef = useRef<HTMLDivElement>(null);
  const [joinError, setJoinError] = useState("");
  const [dialogOpen, setDialogOpen] = useState(false);
  const queueEnabled = import.meta.env.VITE_HIGH_DEMAND_BOOKING_ENABLED === "true";
  const sale = useQuery({
    queryKey: ["sale", id],
    queryFn: async () => {
      try {
        return await api.getSale(id ?? "");
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
      }
    },
    enabled: queueEnabled && Boolean(id),
    retry: false,
  });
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
  const siteKey = import.meta.env.VITE_TURNSTILE_SITE_KEY as string | undefined;
  const widget = useRef<string | null>(null);
  useEffect(() => {
    if (sale.data?.bookingMode !== "QUEUED" || !siteKey || !event || isLoading || error) return;
    let cancelled = false;
    const render = () => {
      if (!cancelled && challengeRef.current && window.turnstile && !widget.current)
        widget.current = window.turnstile.render(challengeRef.current, {
          sitekey: siteKey,
          action: "join_waiting_room",
          callback: (token: string) => setChallenge(token),
          "expired-callback": () => setChallenge(""),
          "error-callback": () => setChallenge(""),
        });
    };
    let script = document.querySelector<HTMLScriptElement>("script[data-gather-turnstile]");
    if (!script) {
      script = document.createElement("script");
      script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
      script.async = true;
      script.dataset.gatherTurnstile = "true";
      document.head.appendChild(script);
    }
    script.addEventListener("load", render);
    render();
    return () => {
      cancelled = true;
      script.removeEventListener("load", render);
      if (widget.current) window.turnstile?.remove(widget.current);
      widget.current = null;
      setChallenge("");
    };
  }, [sale.data?.bookingMode, siteKey, Boolean(event), isLoading, Boolean(error)]);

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
  const queued = sale.data?.bookingMode === "QUEUED";

  async function join() {
    if (!id || joining) return;
    setJoining(true);
    setJoinError("");
    key.current ??= crypto.randomUUID();
    try {
      await api.joinWaitingRoom(id, {
        quantity,
        idempotencyKey: key.current,
        ...(challenge ? { turnstileToken: challenge } : {}),
      });
      void navigate(`/events/${id}/waiting-room`);
    } catch (error) {
      setJoinError(error instanceof Error ? error.message : "Could not join. Please retry.");
      if (widget.current) window.turnstile?.reset(widget.current);
      setChallenge("");
    } finally {
      setJoining(false);
    }
  }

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
          {queueEnabled && (sale.isLoading || sale.isError) ? (
            <p className="mt-4 text-sm text-danger" role="status">
              {sale.isLoading
                ? "Checking sale availability…"
                : "Sale availability is temporarily unavailable. Please retry."}
            </p>
          ) : queued ? (
            <div className="mt-4">
              <p className="font-semibold text-pine">High-demand sale</p>
              {sale.data?.saleOpensAt ? (
                <p className="mt-1 text-sm text-muted">
                  Sale opens {formatDateTimeIST(sale.data.saleOpensAt)}
                </p>
              ) : null}
              <label htmlFor="queue-quantity" className="mt-4 block text-sm font-semibold">
                Tickets
              </label>
              <input
                id="queue-quantity"
                type="number"
                min={1}
                max={sale.data?.maxTicketsPerUser}
                value={quantity}
                onChange={(e) => {
                  setQuantity(Number(e.target.value));
                  key.current = null;
                }}
                className="mt-1 min-h-11 w-full rounded-lg border border-line px-3"
              />
              {siteKey ? (
                <div className="mt-4" ref={challengeRef} aria-label="Security verification" />
              ) : null}
              <Button
                className="mt-4 w-full"
                disabled={
                  joining ||
                  Boolean(siteKey && !challenge) ||
                  !Number.isInteger(quantity) ||
                  quantity < 1 ||
                  quantity > (sale.data?.maxTicketsPerUser ?? 0)
                }
                onClick={() => void join()}
              >
                {joining ? "Joining…" : "Join waiting room"}
              </Button>
              <Link
                className="mt-3 inline-block text-sm font-semibold text-pine underline"
                to={`/events/${id}/waiting-room`}
              >
                Already joined? Check your place
              </Link>
              {joinError ? (
                <p className="mt-3 text-sm text-danger" role="alert">
                  {joinError}
                </p>
              ) : null}
              <p className="mt-3 text-sm text-muted">Joining does not guarantee a ticket.</p>
            </div>
          ) : started ? (
            <Button disabled className="mt-4 w-full">
              Event has started
            </Button>
          ) : (
            <Button className="mt-4 w-full" disabled={soldOut} onClick={() => setDialogOpen(true)}>
              {soldOut ? "Sold out" : "Book tickets"}
            </Button>
          )}
          {!queued && !sale.isError && (
            <p className="mt-3 text-xs leading-relaxed text-muted">
              Reservation confirmed instantly, no payment taken. Cancel any time before the event starts and
              your seats return to sale.
            </p>
          )}
        </aside>
      </div>

      <BookingDialog event={event} open={dialogOpen} onClose={() => setDialogOpen(false)} />
    </main>
  );
}
