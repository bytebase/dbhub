/**
 * What a MongoDB command is, for the access policy.
 *
 * execute_command takes the document MongoDB's own `runCommand` takes. The
 * command name is its first key, which is what the server dispatches on, so
 * the class read here is the class of what the server will run. The class
 * goes to the same AccessPolicy execute_sql uses (sql-access-policy.ts); only
 * this classifier is MongoDB's own.
 *
 * MongoDB has no session-level read-only switch, so nothing in the engine
 * backs this check up. Read-only therefore allows a short list of commands
 * and denies every command it does not know.
 *
 * This module must not import the `mongodb` package (see mongodb-dsn.ts).
 */

import { stricterClass, type AccessPolicy, type AccessVerdict, type StatementClass } from "./sql-access-policy.js";

/** Input execute_command refuses in every mode. Reported as INVALID_INPUT. */
export class CommandInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CommandInputError";
  }
}

/**
 * A write the server reported as failed inside an `ok: 1` reply. The message
 * quotes the server, which can quote the document; `traceMessage` is the same
 * failure with nothing from the document in it.
 */
export class MongoWriteError extends Error {
  readonly traceMessage: string;

  constructor(message: string, traceMessage: string) {
    super(message);
    this.name = "MongoWriteError";
    this.traceMessage = traceMessage;
  }
}

/**
 * A failure as the request trace may record it. A server error message can
 * quote the document it failed on (a duplicate key's value, the field a
 * conversion choked on), so the trace keeps the error's code and code name
 * and drops its text. The caller's response still carries the full message.
 */
export function traceSafeErrorMessage(error: unknown): string {
  if (error instanceof MongoWriteError) {
    return error.traceMessage;
  }
  if (typeof error !== "object" || error === null) {
    return "Command failed";
  }
  const { name, code, codeName } = error as { name?: unknown; code?: unknown; codeName?: unknown };
  const label = typeof codeName === "string" && codeName ? codeName : typeof name === "string" && name ? name : "Error";
  return typeof code === "number" || typeof code === "string" ? `${label} (code ${code})` : label;
}

/**
 * Every command DBHub classifies. A command that is not here is `unknown`,
 * which read-only mode denies. mongodb-command-policy.test.ts has a row per
 * entry, typed so that adding one here without a row fails typecheck.
 */
export const MONGODB_COMMAND_CLASSES = {
  find: "read",
  aggregate: "read",
  count: "read",
  distinct: "read",
  listCollections: "read",
  listIndexes: "read",
  listDatabases: "read",
  // Takes the class of the command it wraps; see classifyCommand.
  explain: "read",
  insert: "dml",
  update: "dml",
  delete: "dml",
  findAndModify: "dml",
  create: "ddl",
  drop: "ddl",
  dropDatabase: "ddl",
  createIndexes: "ddl",
  dropIndexes: "ddl",
  collMod: "ddl",
  renameCollection: "ddl",
} as const satisfies Record<string, StatementClass>;

export type KnownMongodbCommand = keyof typeof MONGODB_COMMAND_CLASSES;

/** The commands a read-only tool runs, for its refusal message. */
export const MONGODB_READ_COMMANDS: readonly string[] = Object.entries(MONGODB_COMMAND_CLASSES)
  .filter(([, cls]) => cls === "read")
  .map(([name]) => name);

/** Cursor commands: their reply is a cursor to read, not a document. */
const CURSOR_COMMANDS: ReadonlySet<string> = new Set(["find", "aggregate", "listCollections", "listIndexes"]);

// Stages that write. The server accepts them only as the last top-level
// stage, but a key at any depth counts: scanning everything costs nothing and
// leaves no argument about where a stage may hide.
const WRITING_KEYS: ReadonlySet<string> = new Set(["$out", "$merge"]);
// Operators that run caller-supplied JavaScript on the server.
const JAVASCRIPT_KEYS: ReadonlySet<string> = new Set(["$where", "$function", "$accumulator"]);
// Cursors that never end would hold the tool call open.
const UNENDING_CURSOR_OPTIONS = ["tailable", "awaitData"] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Every key in the document, at any depth, inside arrays included. */
function* allKeys(document: unknown): Generator<string> {
  const pending: unknown[] = [document];
  while (pending.length > 0) {
    const value = pending.pop();
    if (Array.isArray(value)) {
      pending.push(...value);
    } else if (isPlainObject(value)) {
      for (const [key, child] of Object.entries(value)) {
        yield key;
        pending.push(child);
      }
    }
  }
}

/** The command's name: its first key, as the server reads it. */
export function commandName(command: Record<string, unknown>): string {
  const name = Object.keys(command)[0];
  if (name === undefined) {
    throw new CommandInputError(
      'The command is empty. Its first key names the command, e.g. {"find": "orders", "filter": {}}.'
    );
  }
  return name;
}

/** Whether the command's reply is a cursor (see CURSOR_COMMANDS). */
export function isCursorCommand(command: Record<string, unknown>): boolean {
  const name = commandName(command);
  // An aggregate with `explain` set replies with the plan as a document.
  if (name === "aggregate" && command.explain !== undefined && command.explain !== false) {
    return false;
  }
  return CURSOR_COMMANDS.has(name);
}

/**
 * Refuse what execute_command never runs, in read-only and read-write mode
 * alike. Throws CommandInputError.
 */
export function assertRunnableCommand(command: Record<string, unknown>): void {
  const name = commandName(command);
  if (name === "bulkWrite") {
    throw new CommandInputError(
      "The bulkWrite command is not supported: it reports failures in a cursor of per-operation results. " +
        "Use insert, update or delete, one command per call."
    );
  }
  const inner = name === "explain" && isPlainObject(command.explain) ? command.explain : undefined;
  for (const option of UNENDING_CURSOR_OPTIONS) {
    for (const document of [command, inner]) {
      if (document && document[option] !== undefined && document[option] !== false) {
        throw new CommandInputError(
          `'${option}' is not supported: a tailable cursor never ends, so the call would not return.`
        );
      }
    }
  }
  for (const key of allKeys(command)) {
    if (key === "$changeStream") {
      throw new CommandInputError(
        "$changeStream is not supported: a change stream never ends, so the call would not return."
      );
    }
    if (key.startsWith("$_internal")) {
      throw new CommandInputError(`'${key}' is an internal operator and is not supported.`);
    }
  }
}

/**
 * The command's StatementClass. A `read` command is raised to `ddl` by a
 * `$out` or `$merge` key and to `admin` by server-side JavaScript; `explain`
 * takes the class of the command it wraps.
 */
export function classifyCommand(command: Record<string, unknown>): StatementClass {
  const name = commandName(command);
  let cls: StatementClass = Object.prototype.hasOwnProperty.call(MONGODB_COMMAND_CLASSES, name)
    ? MONGODB_COMMAND_CLASSES[name as KnownMongodbCommand]
    : "unknown";
  if (name === "explain") {
    const inner = command.explain;
    cls = isPlainObject(inner) && Object.keys(inner)[0] !== "explain" ? classifyCommand(inner) : "unknown";
  }
  for (const key of allKeys(command)) {
    if (WRITING_KEYS.has(key)) {
      cls = stricterClass(cls, "ddl");
    } else if (JAVASCRIPT_KEYS.has(key)) {
      cls = stricterClass(cls, "admin");
    }
  }
  return cls;
}

/** The policy's verdict for a command. */
export function commandVerdict(policy: AccessPolicy, command: Record<string, unknown>): AccessVerdict {
  return policy[classifyCommand(command)];
}

const MAX_TRACE_NAME_LENGTH = 120;

function traceName(value: string): string {
  return value.length > MAX_TRACE_NAME_LENGTH ? `${value.substring(0, MAX_TRACE_NAME_LENGTH)}...` : value;
}

/**
 * What the request trace records for a command: its name, the database and
 * the collection when the command names one (`find shop.orders`). Never the
 * document: a `createUser` carries a password and an `insert` the documents.
 */
export function describeCommand(command: Record<string, unknown>, database: string | undefined): string {
  const name = Object.keys(command)[0];
  if (name === undefined) {
    return "(empty command)";
  }
  const target = command[name];
  if (name === "explain" && isPlainObject(target) && Object.keys(target)[0] !== "explain") {
    return `explain ${describeCommand(target, database)}`;
  }
  const collection = typeof target === "string" && target !== "" ? traceName(target) : undefined;
  const where = [database, collection].filter((part) => part !== undefined).join(".");
  return where ? `${traceName(name)} ${where}` : traceName(name);
}
