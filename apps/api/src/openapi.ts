import type { Config } from "./config/env.js";

export function createOpenApi(config: Config) {
  void config;
  return {
    openapi: "3.1.0",
    info: { title: "Gather API", version: "0.1.0" },
    paths: {},
  };
}
