import type { ClickHouseClient, ClickHouseSettings } from "@clickhouse/client";
import type { ExecuteOptions } from "../interface.js";
import { ClientQueryTimeoutError } from "../../utils/query-timeout.js";
import { readStatementResponse, RESPONSE_BUFFER_BYTES, ROW_FORMAT } from "./response.js";

/** Available as soon as the first probe returns, including for the remaining checks. */
export interface RequestContext {
  client: ClickHouseClient;
  clientDeadlineMs?: number;
  userReadonly: number;
  baseSettings: ClickHouseSettings;
}

export interface ClickHouseConnection extends RequestContext {
  database: string;
  sendsLogComment: boolean;
  errorsAsRows: boolean;
}

/**
 * A readonly=1 user cannot change settings. A readonly=2 user can change
 * settings except readonly. Only a writable profile needs the extra guard.
 * Session settings take precedence over a statement's attribution tag.
 */
function settingsFor(
  { baseSettings, userReadonly }: RequestContext,
  readonly: boolean | undefined,
  logComment?: string
): ClickHouseSettings {
  return {
    ...(logComment !== undefined && { log_comment: logComment }),
    ...baseSettings,
    ...(readonly && userReadonly === 0 && { readonly: "1" }),
    buffer_size: String(RESPONSE_BUFFER_BYTES),
  };
}

/** One elapsed-time limit covers waiting for headers and reading the response. */
async function withDeadline<Response extends { close(): void }, T>(
  timeoutMs: number | undefined,
  send: (signal: AbortSignal | undefined) => Promise<Response>,
  read: (response: Response) => Promise<T>
): Promise<T> {
  let response: Response | undefined;
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  if (timeoutMs !== undefined) {
    timer = setTimeout(() => {
      controller.abort();
      response?.close();
    }, timeoutMs);
  }

  try {
    response = await send(timeoutMs === undefined ? undefined : controller.signal);
    controller.signal.throwIfAborted();
    return await read(response);
  } catch (error) {
    if (controller.signal.aborted && timeoutMs !== undefined) {
      throw new ClientQueryTimeoutError(timeoutMs);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    // Release the socket when reading stopped at the row cap.
    response?.close();
  }
}

export function readCatalog<T>(
  context: RequestContext,
  query: string,
  params: Record<string, unknown> = {},
  logComment?: string
): Promise<T[]> {
  return withDeadline(
    context.clientDeadlineMs,
    signal => context.client.query({
      query,
      format: "JSONEachRow",
      query_params: params,
      clickhouse_settings: settingsFor(context, true, logComment),
      abort_signal: signal,
    }),
    response => response.json<T>()
  );
}

export function runStatement(
  connection: ClickHouseConnection,
  statement: string,
  options: ExecuteOptions,
  queryParams?: Record<string, unknown>
): ReturnType<typeof readStatementResponse> {
  const tag = connection.sendsLogComment ? options.sqlComment : undefined;
  return withDeadline(
    connection.clientDeadlineMs,
    signal => connection.client.query({
      query: statement,
      format: ROW_FORMAT,
      query_params: queryParams,
      clickhouse_settings: settingsFor(connection, options.readonly, tag),
      abort_signal: signal,
    }),
    response => readStatementResponse(response, statement, options.maxRows, connection.errorsAsRows)
  );
}
