import { useContext, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { QueryClientContext } from "@tanstack/react-query";
import type { BookingDto, EventDto } from "@gather/contracts";
import { api, ApiError } from "../../lib/api.js";
import { formatDateTimeIST, formatPaise, formatPrice, priceToPaise } from "../../lib/format.js";
import { Button, Dialog } from "../../components/ui/ui.js";
import { useAuthOptional, type BookingRecovery } from "../auth/auth-context.js";

type Phase =
  | { kind: "idle" }
  | { kind: "pending" }
  | { kind: "success"; booking: BookingDto }
  | { kind: "conflict"; message: string; eventUnavailable?: boolean }
  | { kind: "network"; message: string };

export function BookingDialog({
  event,
  open,
  onClose,
  onBooked,
}: {
  event: EventDto | null;
  open: boolean;
  onClose: () => void;
  onBooked?: (booking: BookingDto) => void;
}) {
  const queryClient = useContext(QueryClientContext);
  const [quantity, setQuantity] = useState(1);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const fallbackRecovery = useRef(new Map<string, BookingRecovery>());
  const recovery = useAuthOptional()?.bookingRecovery ?? fallbackRecovery.current;
  const inFlight = useRef(false);
  const eventId = event?.id;

  useEffect(() => {
    if (open && eventId) {
      const unresolved = recovery.get(eventId);
      setQuantity(unresolved?.tickets ?? 1);
      setPhase(unresolved ? { kind: "network", message: unresolved.message } : { kind: "idle" });
    }
  }, [open, eventId, recovery]);

  if (!event) return null;

  const unresolved = recovery.get(event.id);
  const max = Math.max(1, event.availableSeats);
  const clampedQty = unresolved?.tickets ?? Math.min(quantity, max);
  const pending = phase.kind === "pending";
  const quantityLocked = pending || unresolved !== undefined;
  const cannotStartNewBooking =
    !unresolved && (event.availableSeats === 0 || (phase.kind === "conflict" && phase.eventUnavailable));
  const unitPaise = priceToPaise(event.ticketPrice);

  const invalidate = () => {
    if (!queryClient) return;
    void queryClient.invalidateQueries({ queryKey: ["events"] });
    void queryClient.invalidateQueries({ queryKey: ["event", event.id] });
    void queryClient.invalidateQueries({ queryKey: ["bookings"] });
  };

  const confirm = async () => {
    if (inFlight.current || cannotStartNewBooking) return;
    inFlight.current = true;
    const intent = unresolved ?? { key: crypto.randomUUID(), tickets: clampedQty };
    setPhase({ kind: "pending" });
    try {
      const booking = await api.book(event.id, intent.tickets, intent.key);
      recovery.delete(event.id);
      setPhase({ kind: "success", booking });
      invalidate();
      onBooked?.(booking);
    } catch (err) {
      const message = err instanceof ApiError ? err.message : "Booking failed. Please try again.";
      if (!(err instanceof ApiError) || err.isNetworkError || err.status >= 500) {
        recovery.set(event.id, { ...intent, message });
        setPhase({ kind: "network", message });
      } else {
        recovery.delete(event.id);
        if (err.status === 409 || err.status === 404) invalidate();
        setPhase({
          kind: "conflict",
          message,
          eventUnavailable: err.status === 404 || err.code === "EVENT_ALREADY_STARTED",
        });
      }
    } finally {
      inFlight.current = false;
    }
  };

  const handleOpenChange = (next: boolean) => {
    if (!next && !pending) onClose();
  };

  return (
    <Dialog
      open={open}
      onOpenChange={handleOpenChange}
      title={
        phase.kind === "success"
          ? phase.booking.status === "CANCELLED"
            ? "Booking cancelled"
            : "Booking confirmed"
          : "Book tickets"
      }
    >
      {phase.kind === "success" ? (
        <div className="space-y-3">
          <p className="text-sm text-muted">
            {phase.booking.status === "CANCELLED"
              ? "This reservation was cancelled. You can find it in My bookings."
              : "Your reservation is confirmed. You can find it in My bookings. Gather does not take payment."}
          </p>
          <dl className="space-y-1 rounded-lg bg-paper p-3 text-sm">
            <div className="flex justify-between">
              <dt className="text-muted">Booking ID</dt>
              <dd className="font-mono font-semibold">{phase.booking.id}</dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-muted">Tickets</dt>
              <dd className="font-semibold">{phase.booking.tickets}</dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-muted">Total</dt>
              <dd className="font-semibold">{formatPrice(phase.booking.totalPrice)}</dd>
            </div>
          </dl>
          <div className="flex gap-2">
            <Link
              to="/bookings"
              onClick={onClose}
              className="inline-flex min-h-11 flex-1 items-center justify-center rounded-lg bg-pine px-4 text-sm font-semibold text-white hover:bg-pine-deep"
            >
              View my bookings
            </Link>
            <Button variant="outline" onClick={onClose}>
              Done
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="rounded-lg bg-paper p-3">
            <p className="font-bold text-ink">{event.name}</p>
            <p className="text-sm text-muted">
              {formatDateTimeIST(event.startsAt)} · {event.venue}
            </p>
          </div>

          <div>
            <label htmlFor="booking-qty" className="text-sm font-semibold text-ink">
              Tickets
            </label>
            <div className="mt-1.5 flex items-stretch gap-2">
              <Button
                variant="outline"
                aria-label="Fewer tickets"
                disabled={quantityLocked || clampedQty <= 1}
                onClick={() => setQuantity((q) => Math.max(1, Math.min(q, max) - 1))}
                className="min-w-11 px-0 text-lg"
              >
                −
              </Button>
              <input
                id="booking-qty"
                type="number"
                min={1}
                max={unresolved?.tickets ?? event.availableSeats}
                value={clampedQty}
                disabled={quantityLocked}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  if (Number.isFinite(v)) setQuantity(Math.max(1, Math.min(Math.trunc(v) || 1, max)));
                }}
                className="min-h-11 w-full rounded-lg border border-line bg-surface px-3 text-center text-base font-semibold"
              />
              <Button
                variant="outline"
                aria-label="Increase tickets"
                disabled={quantityLocked || clampedQty >= max}
                onClick={() => setQuantity((q) => Math.min(Math.max(q, 1) + 1, max))}
                className="min-w-11 px-0 text-lg"
              >
                +
              </Button>
            </div>
            <p className="mt-1 text-xs text-muted">{event.availableSeats} seats available</p>
          </div>

          <dl className="space-y-1 text-sm">
            <div className="flex justify-between">
              <dt className="text-muted">Ticket price</dt>
              <dd>{formatPrice(event.ticketPrice)}</dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-muted">Tickets</dt>
              <dd>× {clampedQty}</dd>
            </div>
            <div className="flex justify-between border-t border-line pt-2 text-base font-bold">
              <dt>Total</dt>
              <dd>{formatPaise(unitPaise * BigInt(clampedQty))}</dd>
            </div>
          </dl>

          {phase.kind === "conflict" ? (
            <p
              role="alert"
              className="rounded-lg border border-danger/40 bg-danger/5 px-3 py-2 text-sm font-medium text-danger"
            >
              {phase.message}
            </p>
          ) : null}
          {phase.kind === "network" ? (
            <p role="alert" className="rounded-lg border border-line bg-paper px-3 py-2 text-sm text-ink">
              {phase.message} Your booking intent is kept — retrying with the button below will not
              double-book.
            </p>
          ) : null}

          <div className="flex gap-2">
            <Button variant="outline" className="flex-1" disabled={pending} onClick={onClose}>
              Cancel
            </Button>
            <Button
              className="flex-1"
              disabled={pending || cannotStartNewBooking}
              onClick={() => void confirm()}
            >
              {pending ? "Booking…" : phase.kind === "network" ? "Retry booking" : "Confirm booking"}
            </Button>
          </div>
          <p className="text-xs text-muted">
            Reservation confirmed without payment processing. Cancel any time before the event starts.
          </p>
        </div>
      )}
    </Dialog>
  );
}
