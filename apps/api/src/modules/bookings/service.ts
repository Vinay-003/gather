import type { Logger } from "pino";
import type { EventRecord, EventsRepository, Executor } from "../events/repository.js";
import { BookingsRepository, toBookingDto, type BookingDto, type BookingRecord } from "./repository.js";
import { withTransaction } from "../../infrastructure/db/pool.js";
import { AppError, isLockTimeout, isUniqueViolation } from "../../shared/errors.js";
import { paiseToRupees } from "../../shared/money.js";
import { publishInventoryChange } from "../booking-queue/inventory-signals.js";

/** Build the DTO from rows already read inside the transaction (the event
 *  row is locked, so its metadata cannot change under us). */
function dtoFrom(event: EventRecord, booking: BookingRecord, cancelledAtOverride?: Date): BookingDto {
  return {
    id: booking.id,
    eventId: booking.eventId,
    event: {
      id: event.id,
      name: event.name,
      venue: event.venue,
      startsAt: event.startsAt.toISOString(),
      category: event.category,
    },
    tickets: booking.tickets,
    unitPrice: paiseToRupees(booking.unitPricePaise),
    totalPrice: paiseToRupees(booking.totalPricePaise),
    bookedAt: booking.bookedAt.toISOString(),
    status: booking.status,
    cancelledAt: (cancelledAtOverride ?? booking.cancelledAt)?.toISOString() ?? null,
  };
}

export interface BookOutcome {
  booking: BookingDto;
  replay: boolean;
}

export class BookingsService {
  constructor(
    private readonly repo: BookingsRepository,
    private readonly eventsRepo: EventsRepository,
    private readonly logger: Logger,
  ) {}

  private async dtoOrThrow(client: Executor, id: string): Promise<BookingDto> {
    const row = await this.repo.findDtoById(client, id);
    if (!row) throw new AppError(500, "INTERNAL_ERROR", "Booking disappeared inside transaction");
    return toBookingDto(row);
  }

  /**
   * Booking algorithm (spec 02): lock the event row first, then check
   * idempotency replay, DB-clock cutoff, and stock; guarded decrement;
   * insert with price snapshot from the locked row. Commit before reply.
   */
  async book(
    userId: string,
    eventId: string,
    tickets: number,
    idempotencyKey: string | null,
  ): Promise<BookOutcome> {
    const pool = this.repo.getPool();
    try {
      return await withTransaction(pool, async (client) => {
        const event = await this.eventsRepo.findByIdForUpdate(eventId, client);

        if (idempotencyKey) {
          const existing = await this.repo.findByIdempotencyKey(client, userId, idempotencyKey);
          if (existing) {
            if (existing.eventId === eventId && existing.tickets === tickets) {
              return { booking: await this.dtoOrThrow(client, existing.id), replay: true };
            }
            throw AppError.conflict(
              "IDEMPOTENCY_CONFLICT",
              "Idempotency key was already used for a different booking",
            );
          }
        }

        if (!event || event.deletedAt) throw AppError.notFound("Event not found");

        const sale = await client.query<{ booking_mode: string }>(
          "SELECT booking_mode FROM event_sales WHERE event_id = $1 AND is_current",
          [eventId],
        );
        if (sale.rows[0]?.booking_mode === "QUEUED") {
          throw AppError.conflict("WAITING_ROOM_REQUIRED", "Join the waiting room to book this event");
        }

        // DB clock read AFTER acquiring the lock: a request that waited on
        // the lock must be judged against the time when it actually holds
        // the lock, not when it started waiting.
        const now = await this.eventsRepo.dbNow(client);
        if (event.startsAt.getTime() <= now.getTime()) {
          throw AppError.conflict("EVENT_ALREADY_STARTED", "This event has already started");
        }
        if (event.availableSeats < tickets) {
          throw AppError.conflict("INSUFFICIENT_SEATS", "Not enough seats available");
        }

        const decremented = await this.eventsRepo.decrementIfAvailable(client, eventId, tickets);
        if (!decremented) {
          // The event lock keeps inventory and deletion unchanged since validation.
          throw AppError.conflict("EVENT_ALREADY_STARTED", "This event has already started");
        }

        const booking = await this.repo.insert(client, {
          userId,
          eventId,
          tickets,
          unitPricePaise: event.pricePaise,
          idempotencyKey,
        });
        this.logger.info({ bookingId: booking.id, eventId, tickets }, "booking confirmed");
        return { booking: dtoFrom(event, booking), replay: false };
      });
    } catch (err) {
      if (idempotencyKey && isUniqueViolation(err, "bookings_user_idempotency_unique")) {
        // Cross-event collision: the other transaction committed first.
        // The decrement above was rolled back with its transaction.
        const existing = await this.repo.findByIdempotencyKey(pool, userId, idempotencyKey);
        if (existing && existing.eventId === eventId && existing.tickets === tickets) {
          const row = await this.repo.findDtoById(pool, existing.id);
          if (row) return { booking: toBookingDto(row), replay: true };
        }
        throw AppError.conflict(
          "IDEMPOTENCY_CONFLICT",
          "Idempotency key was already used for a different booking",
        );
      }
      if (isLockTimeout(err)) throw AppError.unavailable();
      throw err;
    }
  }

  async cancel(userId: string, bookingId: string): Promise<BookingDto> {
    const pool = this.repo.getPool();
    // Pre-read only to learn the event id and hide other users' bookings.
    const probe = await this.repo.findById(pool, bookingId);
    if (!probe || probe.userId !== userId) throw AppError.notFound("Booking not found");

    try {
      return await withTransaction(pool, async (client) => {
        // Lock order: event first, then booking (same as booking path).
        const event = await this.eventsRepo.findByIdForUpdate(probe.eventId, client);
        if (!event) throw AppError.notFound("Booking not found");
        const booking = await this.repo.findByIdForUpdate(client, bookingId);
        if (!booking || booking.userId !== userId) throw AppError.notFound("Booking not found");
        if (booking.status === "CANCELLED") {
          throw AppError.conflict("ALREADY_CANCELLED", "Booking has already been cancelled");
        }
        const now = await this.eventsRepo.dbNow(client);
        if (event.startsAt.getTime() <= now.getTime()) {
          throw AppError.conflict("EVENT_ALREADY_STARTED", "This event has already started");
        }
        const cancelledAt = await this.repo.markCancelled(client, bookingId);
        if (!cancelledAt) {
          throw AppError.conflict("EVENT_ALREADY_STARTED", "This event has already started");
        }
        await this.eventsRepo.incrementSeats(client, booking.eventId, booking.tickets);
        await publishInventoryChange(client, booking.eventId);
        this.logger.info({ bookingId, eventId: booking.eventId }, "booking cancelled");
        return dtoFrom(event, { ...booking, status: "CANCELLED" }, cancelledAt);
      });
    } catch (err) {
      if (isLockTimeout(err)) throw AppError.unavailable();
      throw err;
    }
  }

  async listMine(userId: string, page: number, pageSize: number) {
    const { items, total } = await this.repo.listForUser(userId, page, pageSize);
    return { items: items.map(toBookingDto), page, pageSize, total };
  }
}
