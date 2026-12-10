import express from "express";
import { randomUUID } from "node:crypto";
import type { Config } from "./config/env.js";

export interface AppDeps {
  config: Config;
}

export function createApp(_deps: AppDeps) {
  const app = express();
  app.use((_req, res, next) => {
    res.setHeader("x-request-id", randomUUID());
    next();
  });
  app.use((_req, res) => {
    res.status(404).json({
      error: { code: "NOT_FOUND", message: "Route not found", requestId: res.getHeader("x-request-id") },
    });
  });
  return app;
}
