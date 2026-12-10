import { useContext, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { QueryClientContext } from "@tanstack/react-query";
import type { BookingDto, EventDto } from "@gather/contracts";
import { api, ApiError } from "../../lib/api.js";
import { formatDateTimeIST, formatPaise, formatPrice, priceToPaise } from "../../lib/format.js";
import { Button, Dialog } from "../../components/ui/ui.js";

type Phase =
  | { kind: "idle" }
  | { kind: "pending" }
  | { kind: "success"; booking: BookingDto }
  | { kind: "conflict"; message: string }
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
  // One idempotency key per booking intent: generated when the dialog
  // opens, retained across network retries of the same intent, replaced
  // only for a genuinely new intent (after a stock conflict or reopen).
  const keyRef = useRef<string>(crypto.randomUUID());

  useEffect(() => {
    if (open) {
      keyRef.current = crypto.randomUUID();
      setQuantity(1);
      setPhase({ kind: "idle" });
    }
  }, [open, event?.id]);

  if (!event) return null;

  const max = Math.max(1, event.availableSeats);
  const clampedQty = Math.min(quantity, max);
  const pending = phase.kind === "pending";
  const unitPaise = priceToPaise(event.ticketPrice);

  const invalidate = () => {
    if (!queryClient) return;
    void queryClient.invalidateQueries({ queryKey: ["events"] });
    void queryClient.invalidateQueries({ queryKey: ["event", event.id] });
    void queryClient.invalidateQueries({ queryKey: ["bookings"] });
  };

  const confirm = async () => {
    setPhase({ kind: "pending" });
    try {
      const booking = await api.book(event.id, clampedQty, keyRef.current);
      setPhase({ kind: "success", booking });
      invalidate();
      onBooked?.(booking);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        // Seats moved: refresh availability and start a fresh intent.
        keyRef.current = crypto.randomUUID();
        invalidate();
        setPhase({ kind: "conflict", message: err.message });
      } else if (err instanceof ApiError && err.status === 503) {
        setPhase({ kind: "network", message: err.message });
      } else if (err instanceof ApiError && err.isNetworkError) {
        setPhase({ kind: "network", message: err.message });
      } else {
        setPhase({ kind: "conflict", message: err instanceof ApiError ? err.message : "Booking failed. Please try again." });
      }
    }
  };

  const handleOpenChange = (next: boolean) => {
    if (!next && !pending) onClose();
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange} title={phase.kind === "success" ? "Booking confirmed" : "Book tickets"}>
      {phase.kind === "success" ? (
        <div className="space-y-3">
          <p className="text-sm text-muted">
            Your reservation is confirmed — no payment is taken by Gather. Show this booking in My bookings.
          </p>
          <dl className="space-y-1 rounded-lg bg-paper p-3 text-sm">
            <div className="flex justify-between"><dt className="text-muted">Booking ID</dt><dd className="font-mono font-semibold">{phase.booking.id}</dd></div>
            <div className="flex justify-between"><dt className="text-muted">Tickets</dt><dd className="font-semibold">{phase.booking.tickets}</dd></div>
            <div className="flex justify-between"><dt className="text-muted">Total</dt><dd className="font-semibold">{formatPrice(phase.booking.totalPrice)}</dd></div>
          </dl>
          <div className="flex gap-2">
            <Link to="/bookings" onClick={onClose} className="inline-flex min-h-11 flex-1 items-center justify-center rounded-lg bg-pine px-4 text-sm font-semibold text-white hover:bg-pine-deep">
              View my bookings
            </Link>
            <Button variant="outline" onClick={onClose}>Done</Button>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="rounded-lg bg-paper p-3">
            <p className="font-bold text-ink">{event.name}</p>
            <p className="text-sm text-muted">{formatDateTimeIST(event.startsAt)} · {event.venue}</p>
          </div>

          <div>
            <label htmlFor="booking-qty" className="text-sm font-semibold text-ink">Tickets</label>
            <div className="mt-1.5 flex items-stretch gap-2">
              <Button
                variant="outline"
                aria-label="Fewer tickets"
                disabled={pending || clampedQty <= 1}
                onClick={() => setQuantity((q) => Math.max(1, Math.min(q, max) - 1))}
                className="min-w-11 px-0 text-lg"
              >
                −
              </Button>
              <input
                id="booking-qty"
                type="number"
                min={1}
                max={event.availableSeats}
                value={clampedQty}
                disabled={pending}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  if (Number.isFinite(v)) setQuantity(Math.max(1, Math.min(Math.trunc(v) || 1, max)));
                }}
                className="min-h-11 w-full rounded-lg border border-line bg-surface px-3 text-center text-base font-semibold"
              />
              <Button
                variant="outline"
                aria-label="Increase tickets"
                disabled={pending || clampedQty >= max}
                onClick={() => setQuantity((q) => Math.min(Math.max(q, 1) + 1, max))}
                className="min-w-11 px-0 text-lg"
              >
                +
              </Button>
            </div>
            <p className="mt-1 text-xs text-muted">{event.availableSeats} seats available</p>
          </div>

          <dl className="space-y-1 text-sm">
            <div className="flex justify-between"><dt className="text-muted">Ticket price</dt><dd>{formatPrice(event.ticketPrice)}</dd></div>
            <div className="flex justify-between"><dt className="text-muted">Tickets</dt><dd>× {clampedQty}</dd></div>
            <div className="flex justify-between border-t border-line pt-2 text-base font-bold">
              <dt>Total</dt>
              <dd>{formatPaise(unitPaise * BigInt(clampedQty))}</dd>
            </div>
          </dl>

          {phase.kind === "conflict" ? (
            <p role="alert" className="rounded-lg border border-danger/40 bg-danger/5 px-3 py-2 text-sm font-medium text-danger">
              {phase.message} Availability has been refreshed — choose your tickets again.
            </p>
          ) : null}
          {phase.kind === "network" ? (
            <p role="alert" className="rounded-lg border border-line bg-paper px-3 py-2 text-sm text-ink">
              {phase.message} Your booking intent is kept — retrying with the button below will not double-book.
            </p>
          ) : null}

          <div className="flex gap-2">
            <Button variant="outline" className="flex-1" disabled={pending} onClick={onClose}>Cancel</Button>
            <Button className="flex-1" disabled={pending || event.availableSeats === 0} onClick={() => void confirm()}>
              {pending ? "Booking…" : phase.kind === "network" ? "Retry booking" : "Confirm booking"}
            </Button>
          </div>
          <p className="text-xs text-muted">Reservation confirmed without payment processing. Cancel any time before the event starts.</p>
        </div>
      )}
    </Dialog>
  );
}
