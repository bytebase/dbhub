// Node clamps delays above this limit to 1 ms.
export const MAX_TIMER_MS = 2_147_483_647;

// Timers and drivers take whole milliseconds. Rounding down to zero can disable a timeout.
export function toTimeoutMs(seconds: number): number;
export function toTimeoutMs(seconds: number | undefined): number | undefined;
export function toTimeoutMs(seconds: number | undefined): number | undefined {
  return seconds === undefined ? undefined : Math.ceil(seconds * 1000);
}
