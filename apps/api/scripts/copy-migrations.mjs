import { cpSync } from "node:fs";
cpSync(
  new URL("../src/infrastructure/db/migrations", import.meta.url).pathname.replace(/^\/([a-zA-Z]:)/, "$1"),
  new URL("../dist/infrastructure/db/migrations", import.meta.url).pathname.replace(/^\/([a-zA-Z]:)/, "$1"),
  { recursive: true },
);
