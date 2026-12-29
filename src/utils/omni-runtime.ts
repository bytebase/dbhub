import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { z } from "zod";

const form = z.enum([
  "unknown",
  "select",
  "show",
  "plan",
  "insert",
  "update",
  "delete",
  "create",
  "alter",
  "drop",
  "rename",
  "truncate",
  "grant",
  "revoke",
]);
const facts = z
  .strictObject({
    form,
    target: form.or(z.literal("")),
    analyze: z.boolean(),
    into: z.boolean(),
    calls: z.array(z.string()),
    limit: z.object({ sql: z.string().optional(), parameter: z.int().nonnegative().optional() }).optional(),
  })
  .refine(({ form, target, analyze }) => {
    // Traversal can reject a plan after collecting facts about its target.
    if (form === "unknown") return true;
    if (form === "plan") return target !== "";
    return target === "" && !analyze;
  });

export type OmniFacts = z.infer<typeof facts>;
export type OmniDialect = "mysql" | "mariadb";

/**
 * A piece of a batch between two delimiters, as offsets into the text. It
 * leaves out the delimiter after it. `empty` means it holds only whitespace
 * and comments.
 */
export interface OmniSegment {
  start: number;
  end: number;
  empty: boolean;
}
const segmentNumbers = z.array(z.number().int().nonnegative());
const lexical = z.object({
  first: z.string(),
  definition: z.enum(["view", "routine"]).optional(),
  complete: z.boolean(),
  spans: z.array(z.tuple([z.number().int().nonnegative(), z.number().int().positive(), z.int().min(0).max(3)])),
});

type AdapterCall = (dialect: string, sql: string, mode: number, cap: number) => unknown;
type Calls = Record<"inspectSQL" | "splitSQL" | "lexSQL", AdapterCall>;

// TS runs directly in development and tests. The bundled server runs
// from dist/ or the MCP Bundle's server/ directory.
const fromSource = import.meta.filename.endsWith(".ts");
function loadAssets() {
  const base = new URL(fromSource ? "../../omni/build/" : "./omni/", import.meta.url);
  return {
    bytes: readFileSync(new URL("adapter.wasm", base)),
    glue: readFileSync(new URL("wasm_exec.cjs", base), "utf8"),
  };
}

export class OmniError extends Error {
  constructor(
    message: string,
    readonly code: "INVALID_INPUT" | "EXECUTION_ERROR" = "EXECUTION_ERROR"
  ) {
    super(message);
  }
}

const retiredMessage =
  "MySQL/MariaDB SQL analysis failed. An operator must restart DBHub to restore read-only queries.";

// A trap can leave the Go runtime midway through a call. Never resume or
// rebuild that instance, even when a timer fires outside the request.
export class OmniRuntime {
  private initialized = false;
  private failed = false;
  private calls?: Calls;
  private readonly timers = new Set<NodeJS.Timeout>();

  constructor(private readonly assets = loadAssets) {}

  private retire = () => {
    if (this.failed) return;
    this.failed = true;
    this.calls = undefined;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    // Startup already reports load failures. Never log SQL or raw runtime errors.
    if (this.initialized) console.error(retiredMessage);
  };

  private schedule = (resume: () => void, delay: number) => {
    if (this.failed) return;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (this.failed) return;
      try {
        resume();
      } catch {
        this.retire();
      }
    }, delay);
    this.timers.add(timer);
    return timer;
  };

  prepare(): void {
    // A later runtime failure must not prevent an access-only reload.
    if (this.initialized) return;
    if (!this.failed) {
      try {
        const { bytes, glue } = this.assets();
        const silent = () => {};
        const context = createContext({
          bytes,
          crypto: globalThis.crypto,
          performance,
          TextEncoder,
          TextDecoder,
          console: { log: silent, warn: silent, error: silent },
          fail: this.retire,
          setTimeout: this.schedule,
          clearTimeout: (timer: NodeJS.Timeout) => {
            this.timers.delete(timer);
            clearTimeout(timer);
          },
        });
        runInContext(glue, context);
        // The Go glue checks instanceof. Construct both bytes and instance
        // in its realm. Keep panic output away from the MCP transport.
        runInContext(
          `
          fs.writeSync = (_fd, data) => data.length;
          const go = new Go();
          go.exit = fail;
          const module = new WebAssembly.Module(new Uint8Array(bytes));
          delete globalThis.bytes;
          const instance = new WebAssembly.Instance(module, go.importObject);
          go.run(instance).then(fail, fail);
          if (go.exited || typeof inspectSQL !== "function" || typeof splitSQL !== "function" || typeof lexSQL !== "function") fail();
        `,
          context
        );
        if (!this.failed) {
          this.calls = { inspectSQL: context.inspectSQL, splitSQL: context.splitSQL, lexSQL: context.lexSQL };
          this.initialized = true;
          return;
        }
      } catch {
        this.retire();
      }
    }
    throw new OmniError(
      "Cannot load the bundled MySQL/MariaDB parser. " +
        (fromSource ? "Run pnpm build:omni and restart DBHub." : "Reinstall DBHub and restart.")
    );
  }

  /** One adapter call. `read` turns its reply into a result, and throws for a reply that is not one, which retires the runtime. */
  private call<T>(name: keyof Calls, dialect: OmniDialect, sql: string, read: (raw: string) => T, mode = 0, cap = 0): T {
    this.prepare();
    if (this.calls) {
      try {
        const raw = this.calls[name](dialect, sql, mode, cap);
        if (!this.failed && typeof raw === "string" && raw.length <= 512 * 1024) {
          // A recovered Go panic affects only this call.
          if (raw !== "analysisError") return read(raw);
        } else {
          this.retire();
        }
      } catch {
        this.retire();
      }
    }
    if (this.failed) throw new OmniError(retiredMessage + " No SQL was executed.");
    throw new OmniError("MySQL/MariaDB SQL analysis failed. No SQL was executed.");
  }

  inspect(dialect: OmniDialect, sql: string, mode = 0, cap = 0): OmniFacts | null {
    return this.call("inspectSQL", dialect, sql, (raw) => (raw === "parseError" ? null : facts.parse(JSON.parse(raw))), mode, cap);
  }

  lex(dialect: OmniDialect, sql: string, mode = 0) {
    return this.call("lexSQL", dialect, sql, (raw) => {
      if (raw === "tooLarge") return null;
      const result = lexical.parse(JSON.parse(raw));
      let last = 0;
      for (const [start, end] of result.spans) {
        if (start < last || end <= start || end > sql.length) throw new Error("invalid token range");
        last = end;
      }
      return result;
    }, mode);
  }

  /**
   * Split returns ranges even for text the parser rejects. Return null
   * for unsafe or oversized input.
   */
  split(dialect: OmniDialect, sql: string, mode = 0): OmniSegment[] | null {
    if (sql.includes("\0")) return null;
    return this.call("splitSQL", dialect, sql, (raw) => {
      if (raw === "tooLarge") return null;
      const numbers = segmentNumbers.parse(JSON.parse(raw));
      if (numbers.length % 3 !== 0) throw new Error("malformed");
      const segments: OmniSegment[] = [];
      for (let i = 0; i < numbers.length; i += 3) {
        segments.push({ start: numbers[i], end: numbers[i + 1], empty: numbers[i + 2] === 1 });
      }
      return segments;
    }, mode);
  }
}

export const omni = new OmniRuntime();

// Policy, tagging and execution ask the same questions about a batch.
// Keep only the current tool call's answers. Bound the number of retained
// replies even for scripts with many statements or quoting modes.
class Analysis {
  constructor(readonly cap: number) {}
  readonly tokens = new Map<string, ReturnType<OmniRuntime["lex"]>>();
  readonly segments = new Map<string, OmniSegment[] | null>();
  readonly facts = new Map<string, OmniFacts | null>();
}

const analysis = new AsyncLocalStorage<Analysis>();

export async function withMySQLAnalysis<T>(maxRows: number | undefined, run: () => Promise<T>): Promise<T> {
  const cap = maxRows ? maxRows + 1 : 0;
  const call = new Analysis(Number.isSafeInteger(cap) && cap > 0 ? cap : 0);
  try {
    return await analysis.run(call, run);
  } finally {
    // Driver timers can outlive the call.
    call.tokens.clear();
    call.segments.clear();
    call.facts.clear();
  }
}

function reuse<T>(map: Map<string, T> | undefined, key: string, read: () => T): T {
  if (map?.has(key)) return map.get(key)!;
  const value = read();
  if (map && map.size < 8 && key.length <= 256 * 1024) map.set(key, value);
  return value;
}

export function lexMySQL(dialect: OmniDialect, sql: string, mode = 0) {
  return reuse(analysis.getStore()?.tokens, `${dialect}:${mode}:${sql}`, () => omni.lex(dialect, sql, mode));
}

export function splitMySQL(dialect: OmniDialect, sql: string, mode = 0) {
  return reuse(analysis.getStore()?.segments, `${dialect}:${mode}:${sql}`, () => omni.split(dialect, sql, mode));
}

export function inspectMySQL(dialect: OmniDialect, sql: string, mode = 0, cap = analysis.getStore()?.cap ?? 0) {
  return reuse(analysis.getStore()?.facts, `${dialect}:${mode}:${cap}:${sql}`, () =>
    omni.inspect(dialect, sql, mode, cap)
  );
}
