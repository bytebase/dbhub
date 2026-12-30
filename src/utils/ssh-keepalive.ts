import { MAX_TIMER_MS } from "./timeout.js";

// ssh2 schedules a Node timer in milliseconds. DBHub accepts whole seconds.
export const MAX_KEEPALIVE_SECONDS = Math.floor(MAX_TIMER_MS / 1000);

export function validKeepalive(value: number, max = Number.MAX_SAFE_INTEGER): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= max;
}
