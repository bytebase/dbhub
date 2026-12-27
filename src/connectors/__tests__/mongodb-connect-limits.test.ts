import { describe, expect, it } from 'vitest';

import { createMongoClient } from '../mongodb/index.js';

/**
 * The limits the client is built with, read back from the driver: what it
 * made of the connection string, and of what connect() set over it. A second
 * reading of the string in DBHub would only approximate the driver's.
 */
describe("the MongoDB driver's limits on a connect", () => {
  const DEFAULT_MS = 30_000;
  const limits = (query: string, connectionTimeoutMs?: number): [number, number] => {
    const { serverSelectionTimeoutMS, connectTimeoutMS } = createMongoClient(
      `mongodb://127.0.0.1:27017/db${query}`,
      connectionTimeoutMs,
      DEFAULT_MS
    ).options;
    return [serverSelectionTimeoutMS, connectTimeoutMS];
  };

  // [server selection, a socket's connect and handshake]
  it.each<[string, string, [number, number]]>([
    ["are the driver's defaults when the string sets none", '', [30_000, 30_000]],
    ['replace a limit that is turned off', '?serverSelectionTimeoutMS=0&connectTimeoutMS=0', [30_000, 30_000]],
    ['replace a longer limit', '?serverSelectionTimeoutMS=60000&connectTimeoutMS=45000', [30_000, 30_000]],
    ['keep shorter limits', '?serverSelectionTimeoutMS=5000&connectTimeoutMS=2000', [5000, 2000]],
    // Closing the client leaves a handshake under way to run out its own time.
    ["keep a socket's limit within a shorter server selection", '?serverSelectionTimeoutMS=1000', [1000, 1000]],
    ["keep a shorter socket limit of its own", '?connectTimeoutMS=2000', [30_000, 2000]],
    // As the driver reads them: names percent-decoded, a number's integer part.
    ['read an option name that is percent-encoded', '?serverSelectionTimeout%4DS=0&connectTimeout%4DS=0', [30_000, 30_000]],
    ['read 0.5 as the driver does, as 0', '?serverSelectionTimeoutMS=0.5&connectTimeoutMS=0.5', [30_000, 30_000]],
    ['read an option name in any case', '?SERVERSELECTIONTIMEOUTMS=0&connecttimeoutms=0', [30_000, 30_000]],
  ])('%s', (_name, query, expected) => {
    expect(limits(query)).toEqual(expected);
  });

  it('are both connection_timeout when the source sets one', () => {
    expect(limits('?serverSelectionTimeoutMS=0&connectTimeoutMS=500', 2000)).toEqual([2000, 2000]);
  });
});
