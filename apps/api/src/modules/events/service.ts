import type { Logger } from "pino";
import type { CreateEventInput, SearchInput, UpdateEventInput } from "./types.js";
import type { BookingsRepository } from "../bookings/repository.js";
import { EventsRepository, toEventDto, type EventRecord } from "./repository.js";
import { withTransaction } from "../../infrastructure/db/pool.js";
import { AppError, isUniqueViolation } from "../../shared/errors.js";
import { rupeesToPaise } from "../../shared/money.js";
import { publishInventoryChange } from "../booking-queue/inventory-signals.js";

export class EventsService {
  constructor(
    private readonly repo: EventsRepository,
    private readonly bookingsRepo: BookingsRepository,
    private readonly logger: Logger,
  ) {}

  private async assertFuture(startsAt: Date): Promise<void> {
    const now = await this.repo.dbNow();
    if (startsAt.getTime() <= now.getTime()) {
      throw AppError.validation("Event must start in the future");
    }
  }

  async createEvent(input: CreateEventInput): Promise<EventRecord> {
    const startsAt = new Date(input.startsAt);
    await this.assertFuture(startsAt);
    try {
      const created = await this.repo.create(this.repo.getPool(), {
        code: input.code,
        name: input.name,
        venue: input.venue,
        category: input.category,
        startsAt,
        pricePaise: rupeesToPaise(input.ticketPrice),
        availableSeats: input.availableSeats,
        description: input.description ?? "",
      });
      if (!created) throw AppError.validation("Event must start in the future");
      return created;
    } catch (err) {
      if (isUniqueViolation(err, "events_code_unique")) {
        throw AppError.conflict("EVENT_CODE_EXISTS", "An event with this code already exists");
      }
      throw err;
    }
  }

  async getEvent(id: string): Promise<EventRecord> {
    const event = await this.repo.findById(id);
    if (!event || event.deletedAt) throw AppError.notFound("Event not found");
    return event;
  }

  async getCurrentSale(id: string) {
    const sale = await this.repo.findCurrentSale(id);
    if (!sale) throw AppError.notFound("Sale not found");
    return sale;
  }

  async listUpcoming(page: number, pageSize: number) {
    const { items, total } = await this.repo.list({ upcomingOnly: true }, page, pageSize);
    return { items: items.map(toEventDto), page, pageSize, total };
  }

  async listAdmin(page: number, pageSize: number) {
    const { items, total } = await this.repo.list({ upcomingOnly: false }, page, pageSize);
    return { items: items.map(toEventDto), page, pageSize, total };
  }

  async search(input: SearchInput) {
    const from = input.from ? new Date(input.from) : undefined;
    const to = input.to ? new Date(input.to) : undefined;
    if (from && to && from.getTime() >= to.getTime()) {
      throw AppError.validation("Invalid date range: 'from' must be before 'to'");
    }
    const min = input.minPrice !== undefined ? rupeesToPaise(input.minPrice) : undefined;
    const max = input.maxPrice !== undefined ? rupeesToPaise(input.maxPrice) : undefined;
    if (min !== undefined && max !== undefined && min > max) {
      throw AppError.validation("Invalid price range: 'minPrice' must not exceed 'maxPrice'");
    }
    const { items, total } = await this.repo.list(
      {
        upcomingOnly: true,
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.venue !== undefined ? { venue: input.venue } : {}),
        ...(input.category !== undefined ? { category: input.category } : {}),
        ...(from ? { from } : {}),
        ...(to ? { toExclusive: to } : {}),
        ...(min !== undefined ? { minPricePaise: min } : {}),
        ...(max !== undefined ? { maxPricePaise: max } : {}),
        ...(input.q !== undefined ? { q: input.q } : {}),
      },
      input.page,
      input.pageSize,
    );
    return { items: items.map(toEventDto), page: input.page, pageSize: input.pageSize, total };
  }

  async updateEvent(id: string, input: UpdateEventInput): Promise<EventRecord> {
    const startsAt = new Date(input.startsAt);
    return withTransaction(this.repo.getPool(), async (client) => {
      const existing = await this.repo.findByIdForUpdate(id, client);
      if (!existing || existing.deletedAt) throw AppError.notFound("Event not found");
      const now = await this.repo.dbNow(client);
      if (existing.startsAt.getTime() <= now.getTime()) {
        throw AppError.validation("Past events cannot be updated");
      }
      if (startsAt.getTime() <= now.getTime()) {
        throw AppError.validation("Event must start in the future");
      }
      if (startsAt.getTime() !== existing.startsAt.getTime()) {
        const hasBookings = await this.bookingsRepo.existsConfirmedForEvent(client, id);
        if (hasBookings) {
          throw AppError.conflict(
            "SCHEDULE_CHANGE_RESTRICTED",
            "Event schedule cannot change while confirmed bookings exist",
          );
        }
      }
      try {
        const updated = await this.repo.update(client, id, {
          code: input.code,
          name: input.name,
          venue: input.venue,
          category: input.category,
          startsAt,
          pricePaise: rupeesToPaise(input.ticketPrice),
          description: input.description ?? "",
        });
        if (!updated) {
          throw AppError.validation(
            existing.startsAt <= startsAt
              ? "Past events cannot be updated"
              : "Event must start in the future",
          );
        }
        return updated;
      } catch (err) {
        if (isUniqueViolation(err, "events_code_unique")) {
          throw AppError.conflict("EVENT_CODE_EXISTS", "An event with this code already exists");
        }
        throw err;
      }
    });
  }

  async addSeats(id: string, seats: number): Promise<EventRecord> {
    return withTransaction(this.repo.getPool(), async (client) => {
      const existing = await this.repo.findByIdForUpdate(id, client);
      if (!existing || existing.deletedAt) throw AppError.notFound("Event not found");
      const now = await this.repo.dbNow(client);
      if (existing.startsAt.getTime() <= now.getTime()) {
        throw AppError.validation("Cannot add seats to a past event");
      }
      if (existing.capacity + seats > 1_000_000) {
        throw AppError.validation("Capacity would exceed the maximum of 1000000");
      }
      this.logger.debug({ eventId: id, seats }, "adding seats");
      const updated = await this.repo.addSeats(client, id, seats);
      if (!updated) throw AppError.validation("Cannot add seats to a past event");
      await publishInventoryChange(client, id);
      return updated;
    });
  }

  async deleteEvent(id: string): Promise<void> {
    await withTransaction(this.repo.getPool(), async (client) => {
      const existing = await this.repo.findByIdForUpdate(id, client);
      if (!existing || existing.deletedAt) throw AppError.notFound("Event not found");
      const hasBookings = await this.bookingsRepo.existsConfirmedForEvent(client, id);
      if (hasBookings) {
        throw AppError.conflict("EVENT_HAS_BOOKINGS", "Event has confirmed bookings and cannot be deleted");
      }
      await this.repo.softDelete(client, id);
    });
  }
}
