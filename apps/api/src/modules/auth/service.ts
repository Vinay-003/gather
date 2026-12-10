import argon2 from "argon2";
import jwt from "jsonwebtoken";
import type { Logger } from "pino";
import type { Config } from "../../config/env.js";
import { AppError, isUniqueViolation } from "../../shared/errors.js";
import type { AuthRepository, UserRecord } from "./repository.js";

const ARGON_OPTS = { memoryCost: 19 * 1024, timeCost: 2, parallelism: 1 } as const;
const TOKEN_TTL_SECONDS = 30 * 60;
// Valid argon2id hash of a throwaway password; verified against for unknown
// emails so login timing does not reveal whether an account exists.
const DUMMY_HASH = "$argon2id$v=19$m=19456,t=2,p=1$RohZvMR3tKlsk1siSlB6cA$uOPjg0edIs6eZo+NSUcuKURk/RRE1b8mncS8ztsIO3c";

export interface AuthResult {
  accessToken: string;
  expiresIn: number;
  user: { id: string; email: string; displayName: string; role: string };
}

export function toUserDto(u: UserRecord) {
  return { id: u.id, email: u.email, displayName: u.displayName, role: u.role };
}

export class AuthService {
  constructor(
    private readonly repo: AuthRepository,
    private readonly config: Config,
    private readonly logger: Logger,
  ) {}

  private sign(user: UserRecord): AuthResult {
    const accessToken = jwt.sign(
      { role: user.role },
      this.config.jwtSecret,
      {
        algorithm: "HS256",
        issuer: this.config.jwtIssuer,
        audience: this.config.jwtAudience,
        subject: user.id,
        expiresIn: TOKEN_TTL_SECONDS,
      },
    );
    return { accessToken, expiresIn: TOKEN_TTL_SECONDS, user: toUserDto(user) };
  }

  async hashPassword(password: string): Promise<string> {
    return argon2.hash(password, ARGON_OPTS);
  }

  async register(input: { displayName: string; email: string; password: string }): Promise<AuthResult> {
    const passwordHash = await this.hashPassword(input.password);
    try {
      const user = await this.repo.create({
        email: input.email,
        displayName: input.displayName,
        passwordHash,
        role: "CUSTOMER",
      });
      this.logger.info({ userId: user.id }, "user registered");
      return this.sign(user);
    } catch (err) {
      if (isUniqueViolation(err, "users_email_unique")) {
        throw AppError.conflict("EMAIL_EXISTS", "An account with this email already exists");
      }
      throw err;
    }
  }

  async login(input: { email: string; password: string }): Promise<AuthResult> {
    const user = await this.repo.findByEmail(input.email);
    const ok = await argon2.verify(user?.passwordHash ?? DUMMY_HASH, input.password);
    if (!user || !ok) {
      throw new AppError(401, "INVALID_CREDENTIALS", "Invalid email or password");
    }
    return this.sign(user);
  }

  async createAdmin(input: { displayName: string; email: string; password: string }): Promise<UserRecord> {
    const passwordHash = await this.hashPassword(input.password);
    return this.repo.create({ email: input.email, displayName: input.displayName, passwordHash, role: "ADMIN" });
  }
}
