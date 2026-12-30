import type { Response } from "express";
import type { components } from "./openapi.js";

export function sendApiError(res: Response, action: string, error: unknown): void {
  console.error(`Error ${action}:`, error);
  res.status(500).json({
    error: error instanceof Error ? error.message : "Internal server error",
  } satisfies components["schemas"]["Error"]);
}
