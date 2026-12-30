import type { components } from "../api/openapi.js";

export type Request = components["schemas"]["Request"];

/**
 * In-memory store for tracking requests per source
 * Uses FIFO eviction when max entries reached
 */
export class RequestStore {
  private store = new Map<string, Request[]>();
  private maxPerSource = 100;

  /**
   * Add a request to the store
   * Evicts oldest entry if at capacity
   */
  add(request: Request): void {
    const requests = this.store.get(request.sourceId) ?? [];
    requests.push(request);
    if (requests.length > this.maxPerSource) {
      requests.shift();
    }
    this.store.set(request.sourceId, requests);
  }

  /**
   * Get requests, optionally filtered by source
   * Returns newest first
   */
  getAll(sourceId?: string): Request[] {
    const requests = sourceId
      ? [...(this.store.get(sourceId) ?? [])]
      : Array.from(this.store.values()).flat();
    // The tracker writes UTC timestamps with toISOString(), so text order is chronological.
    return requests.sort((a, b) => {
      if (a.timestamp === b.timestamp) return 0;
      return a.timestamp > b.timestamp ? -1 : 1;
    });
  }

  /**
   * Clear all requests (useful for testing)
   */
  clear(): void {
    this.store.clear();
  }
}
