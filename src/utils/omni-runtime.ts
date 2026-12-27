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
  })
  .refine(({ form, target, analyze }) => {
    // Traversal can reject a plan after collecting facts about its target.
    if (form === "unknown") return true;
    if (form === "plan") return target !== "";
    return target === "" && !analyze;
  });

export type OmniFacts = z.infer<typeof facts>;
export type OmniDialect = "mysql" | "mariadb";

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
  private callback?: (dialect: string, sql: string) => unknown;
  private readonly timers = new Set<NodeJS.Timeout>();

  constructor(private readonly assets = loadAssets) {}

  private retire = () => {
    if (this.failed) return;
    this.failed = true;
    this.callback = undefined;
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
          if (go.exited || typeof inspectSQL !== "function") fail();
        `,
          context
        );
        if (!this.failed) {
          this.callback = context.inspectSQL;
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

  inspect(dialect: OmniDialect, sql: string): OmniFacts | null {
    this.prepare();
    if (this.callback) {
      try {
        const raw = this.callback(dialect, sql);
        if (!this.failed && typeof raw === "string" && raw.length <= 512 * 1024) {
          if (raw === "parseError") return null;
          // A recovered Go panic affects only this call.
          if (raw !== "analysisError") return facts.parse(JSON.parse(raw));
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
}

export const omni = new OmniRuntime();
