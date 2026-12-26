import { vi } from 'vitest';

/** What a MySQL 8 server answers the two statements connect() sends. */
export function mysqlIdentityAnswer(sql: string): unknown {
  return sql.includes('version_comment')
    ? [[{ version_comment: 'MySQL Community Server - GPL' }], []]
    : [[{ version: '8.0.36' }], []];
}

/**
 * A stand-in for the connection MySQL's connect() opens, through mysql2's
 * callback API, to read the server's version before it creates the pool (see
 * readServerIdentity). The login goes as `login` says: done at once, never
 * answered, or failed with an error (a login that takes too long is failed by
 * the socket's LoginDeadline, with an error). Statements are answered by `query`.
 */
export function fakeMysqlProbe(
  query: (sql: string) => unknown = mysqlIdentityAnswer,
  login: 'done' | 'never' | Error = 'done'
) {
  const end = vi.fn(async () => {});
  const probe = {
    once(event: string, listener: (error?: Error) => void) {
      if (event === 'connect' && login === 'done') {
        queueMicrotask(() => listener());
      }
      if (event === 'error' && login instanceof Error) {
        queueMicrotask(() => listener(login));
      }
      return probe;
    },
    on: () => probe,
    destroy: vi.fn(),
    // The socket, which connect() closes outright: destroy() only half-closes it.
    stream: { destroy: vi.fn() },
    end,
    // The driver answers with a promise, whatever the statement does.
    query: vi.fn(async (sql: string) => query(sql)),
    promise: () => ({ query: probe.query, end }),
  };
  return probe;
}
