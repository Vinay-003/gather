import { loadWorkspaceEnv } from "../src/config/local-env.js";

export function assertTestDatabase(name: string | undefined): void {
  if (!name?.endsWith("_test")) throw new Error("The test database name must end in _test");
}

export function testDatabaseUrl(): string {
  loadWorkspaceEnv();
  const value = process.env.TEST_DATABASE_URL;
  if (!value) throw new Error("Set TEST_DATABASE_URL to a dedicated PostgreSQL test database");
  let name: string;
  try {
    const url = new URL(value);
    if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname) throw new Error();
    // Disallow query options that can change the database or its routing.
    if (["database", "host", "port", "options"].some((key) => url.searchParams.has(key))) throw new Error();
    name = decodeURIComponent(url.pathname.slice(1));
  } catch {
    throw new Error("TEST_DATABASE_URL must be a PostgreSQL URL identifying a dedicated database");
  }
  assertTestDatabase(name);
  return value;
}
