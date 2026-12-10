export interface Config {
  port: number;
  nodeEnv: string;
  databaseUrl: string;
  jwtSecret: string;
  jwtIssuer: string;
  jwtAudience: string;
  corsOrigins: string[];
  dbPoolMax: number;
  logLevel: string;
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  return {
    port: 4000,
    nodeEnv: "test",
    databaseUrl: process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? "",
    jwtSecret: "test-secret-for-local-tests-only-32bytes!",
    jwtIssuer: "gather",
    jwtAudience: "gather-web",
    corsOrigins: ["http://localhost:5173"],
    dbPoolMax: 5,
    logLevel: "silent",
    ...overrides,
  };
}
