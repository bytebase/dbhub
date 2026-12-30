import { ClickHouseError, type ClickHouseClient } from "@clickhouse/client";
import type { ConnectorConfig } from "../interface.js";
import { toTimeoutMs } from "../../utils/timeout.js";
import { APPLICATION_NAME } from "../../utils/app-identity.js";
import { DEFAULT_CONNECTION_TIMEOUT_SECONDS } from "../../utils/connect-timeout.js";
import type { queryTimeouts } from "../../utils/query-timeout.js";
import { toClickHouseSettings } from "../../utils/session-settings.js";
import { readCatalog, type ClickHouseConnection, type RequestContext } from "./request.js";

/**
 * Setting that makes the server report an error raised after it has started
 * sending rows as one more row of the output format, a one-string array in
 * ROW_FORMAT, which a single-column result cannot tell from data. Sent as 0
 * wherever settings can be sent, so such an error arrives as text no row can
 * be mistaken for.
 */
const EXCEPTION_IN_FORMAT_SETTING = "http_write_exception_in_output_format";

/**
 * The errors by which a server says the user may not send `log_comment`, by
 * code (the client reports it as a string): 164 READONLY, for a user whose
 * profile forbids changing settings; 452 SETTING_CONSTRAINT_VIOLATION, where a
 * constraint pins the setting; 115 UNKNOWN_SETTING, from a server older than it.
 */
const LOG_COMMENT_REFUSALS: ReadonlySet<string> = new Set(["164", "452", "115"]);

/** Probe without any settings before deciding which ones the user can send. */
export async function detectProfile(
  client: ClickHouseClient,
  sourceId: string,
  username: string,
  timeout: ReturnType<typeof queryTimeouts>,
  config?: ConnectorConfig
): Promise<ClickHouseConnection> {
  const { database, readonly: userReadonly } = await probe(
    client,
    config?.connectionTimeoutSeconds ?? DEFAULT_CONNECTION_TIMEOUT_SECONDS
  );
  const context: RequestContext = {
    client,
    clientDeadlineMs: timeout?.clientMs,
    userReadonly,
    baseSettings: {},
  };
  const sessionSettings = config?.sessionSettings;
  if (userReadonly === 1) {
    if (sessionSettings && Object.keys(sessionSettings).length > 0) {
      throw new Error(
        `ClickHouse user '${username}' is restricted to readonly = 1 and cannot change settings, ` +
          `so [sources.session] cannot be applied. Set these in the user's settings profile on the server instead.`
      );
    }
    if (timeout !== undefined) {
      console.error(
        `Source '${sourceId}': ClickHouse user '${username}' is restricted to readonly = 1, ` +
          `so query_timeout cannot be sent as max_execution_time. It applies on the client only.`
      );
    }
    const errorsAsRows = await profileWritesErrorsAsRows(context);
    return { ...context, database, sendsLogComment: false, errorsAsRows };
  }

  context.baseSettings = {
    // 64-bit integers as JSON numbers (parseClickHouseJson keeps the ones a
    // double cannot hold as text) and decimals as strings, whatever the
    // server's defaults, so results look the same on every version.
    output_format_json_quote_64bit_integers: 0,
    output_format_json_quote_decimals: 1,
    // Stop a read-only query when its request is dropped: a max_rows cap
    // that stops reading, or a client-side timeout.
    cancel_http_readonly_queries_on_client_close: 1,
    ...(timeout !== undefined && {
      max_execution_time: Math.ceil(timeout.serverMs / 1000),
    }),
    ...(sessionSettings !== undefined && toClickHouseSettings(sessionSettings)),
    [EXCEPTION_IN_FORMAT_SETTING]: 0,
  };
  await checkSettings(context);
  // A session log_comment takes precedence over the automatic tag.
  const sendsLogComment = !("log_comment" in context.baseSettings) && (await acceptsLogComment(context, sourceId));
  return { ...context, database, sendsLogComment, errorsAsRows: false };
}

/**
 * First round trip: proves the credentials work and reads the database the
 * session landed in and the user's own `readonly` level. Bounded by
 * connection_timeout, reported the way a refused connection is.
 */
async function probe(client: ClickHouseClient, connectionTimeoutSeconds: number) {
  const signal = AbortSignal.timeout(toTimeoutMs(connectionTimeoutSeconds));
  try {
    const resultSet = await client.query({
      query: "SELECT currentDatabase() AS database, toString(getSetting('readonly')) AS readonly",
      format: "JSONEachRow",
      abort_signal: signal,
    });
    const rows = await resultSet.json<{ database: string; readonly: string }>();
    return { database: rows[0]?.database ?? "", readonly: Number(rows[0]?.readonly ?? 0) || 0 };
  } catch (error) {
    if (signal.aborted) {
      throw Object.assign(
        new Error(`Timed out connecting to ClickHouse after ${connectionTimeoutSeconds}s`),
        { code: "ETIMEDOUT", cause: error }
      );
    }
    throw error;
  }
}

/** Fail at connect time if any setting would fail every statement. */
async function checkSettings(context: RequestContext): Promise<void> {
  try {
    await readCatalog(context, "SELECT 1");
  } catch (error) {
    // A server from before the setting existed never writes an error as
    // a row, so there is nothing to turn off: go on without it.
    if (!isUnknownSetting(error, EXCEPTION_IN_FORMAT_SETTING)) {
      throw error;
    }
    delete context.baseSettings[EXCEPTION_IN_FORMAT_SETTING];
    await readCatalog(context, "SELECT 1");
  }
}

function isUnknownSetting(error: unknown, setting: string): boolean {
  return (
    error instanceof ClickHouseError &&
    error.type === "UNKNOWN_SETTING" &&
    error.message.includes(setting)
  );
}

/**
 * Whether the server takes `log_comment` from this user. A settings
 * constraint can pin it, and the refusal would otherwise fail every tagged
 * statement, so it is asked once here and the tag dropped if the answer is no.
 * Any other failure is a failed connection: an error that is not about the
 * setting (memory, too many queries) must not turn tagging off until the
 * next reconnect.
 */
async function acceptsLogComment(context: RequestContext, sourceId: string): Promise<boolean> {
  try {
    await readCatalog(context, "SELECT 1", {}, `application='${APPLICATION_NAME}'`);
    return true;
  } catch (error) {
    if (!(error instanceof ClickHouseError && LOG_COMMENT_REFUSALS.has(error.code))) {
      throw error;
    }
    console.error(
      `Source '${sourceId}': ClickHouse refused the log_comment setting, ` +
        `so statements will not be tagged with the tool that sent them: ${error.message}`
    );
    return false;
  }
}

/**
 * For a user who cannot change settings: whether their profile has the
 * server write errors as rows. Anything short of a clear "no" counts as
 * yes, which only costs the extra scrutiny runStatement gives a last row.
 */
async function profileWritesErrorsAsRows(context: RequestContext): Promise<boolean> {
  try {
    const rows = await readCatalog<{ value: string }>(
      context,
      "SELECT value FROM system.settings WHERE name = {name:String}",
      { name: EXCEPTION_IN_FORMAT_SETTING }
    );
    // No such setting: a server from before it existed.
    return rows.length > 0 && rows[0].value !== "0";
  } catch {
    return true;
  }
}
