import type { Logger } from "pino";
import type { EventsRepository } from "./repository.js";
import type { BookingsRepository } from "../bookings/repository.js";

export class EventsService {
  constructor(
    private readonly repo: EventsRepository,
    private readonly bookingsRepo: BookingsRepository,
    private readonly logger: Logger,
  ) {}
  async ping(): Promise<number> {
    void this.bookingsRepo; void this.logger;
    return this.repo.countAll();
  }
}
