import type { Logger } from "pino";
import type { EventsRepository } from "../events/repository.js";
import type { BookingsRepository } from "./repository.js";

export class BookingsService {
  constructor(
    private readonly repo: BookingsRepository,
    private readonly eventsRepo: EventsRepository,
    private readonly logger: Logger,
  ) {}
  async ping(): Promise<number> {
    void this.eventsRepo; void this.logger;
    return this.repo.countAll();
  }
}
