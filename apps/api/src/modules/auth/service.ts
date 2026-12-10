import type { Logger } from "pino";
import type { Config } from "../../config/env.js";
import type { AuthRepository } from "./repository.js";
import { AppError } from "../../shared/errors.js";

export class AuthService {
  constructor(
    private readonly repo: AuthRepository,
    private readonly config: Config,
    private readonly logger: Logger,
  ) {}
  async register(_input: unknown): Promise<never> {
    void this.repo; void this.config; void this.logger;
    throw new AppError(501, "NOT_IMPLEMENTED", "Not implemented yet");
  }
}
