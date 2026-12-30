import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { OmniError, OmniRuntime, omni } from "../omni-runtime.js";
import { classifySQL, isSqlAllowed } from "../sql-access-policy.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Omni read-only gate", () => {
  it("loads the bundled parser within its size budget", () => {
    omni.prepare();
    const wasm = new URL("../../../omni/build/adapter.wasm", import.meta.url);
    // Every install downloads the parser. Compare compressed bytes at a
    // fixed gzip level (about 2.60 MB with both result rewriters).
    expect(gzipSync(readFileSync(wasm), { level: 6 }).length).toBeLessThan(2_750_000);
    expect(omni.inspect("mysql", "SELECT 1; SELECT 2")).toBeNull();
  });

  it.each(["mysql", "mariadb"] as const)("splits a %s batch at offsets into the string", (d) => {
    const sql = "SELECT 'é;😀' ; -- note\n; CREATE PROCEDURE p() BEGIN SELECT 1; END; SELECT (";
    const segments = omni.split(d, sql)!;
    expect(segments.map((s) => [sql.slice(s.start, s.end), s.empty])).toEqual([
      ["SELECT 'é;😀' ", false],
      [" -- note\n", true],
      [" CREATE PROCEDURE p() BEGIN SELECT 1; END", false],
      [" SELECT (", false],
    ]);
    expect(omni.split(d, "")).toEqual([]);
    expect(omni.split(d, " ".repeat(256 * 1024 + 1))).toBeNull();
    expect(omni.split(d, "SELECT 1")).toEqual([{ start: 0, end: 8, empty: false }]);
  });

  it("checks ambiguous batches and the original byte length before parsing the AST", () => {
    const parse = vi.spyOn(omni, "inspect");
    for (const sql of [
      "SELECT 1; /*! SELECT 2 */",
      "SELECT 1; DELIMITER $$",
      String.raw`SELECT 'it\'s'; SELECT 1`,
      String.raw`SELECT "a\"b"; SELECT 1`,
    ])
      expect(classifySQL(sql, "mysql")).toBe("unknown");
    const sized = (n: number) => "SELECT 'é'; SELECT 2" + " ".repeat(n - 21);
    expect(Buffer.byteLength(sized(102401))).toBe(102401);
    expect(() => isSqlAllowed(sized(102401), "mysql", true)).toThrow(OmniError);
    expect(isSqlAllowed(sized(102401), "mysql", false)).toBe(true);
    expect(parse).not.toHaveBeenCalled();
    for (const bytes of [102399, 102400]) expect(classifySQL(sized(bytes), "mysql")).toBe("read");
    expect(parse).toHaveBeenCalledTimes(4);
  });

  it.each(["mysql", "mariadb"] as const)("keeps %s ready after depth and syntax errors", (d) => {
    const parens = (n: number) => "SELECT " + "(".repeat(n) + "1" + ")".repeat(n);
    expect(classifySQL(parens(125), d)).toBe("read");
    expect(classifySQL("SELECT 1; " + parens(126), d)).toBe("unknown");
    expect(classifySQL("SELECT (", d)).toBe("unknown");
    expect(classifySQL("SELECT 1", d)).toBe("read");
  });

  it.each(["mysql", "mariadb"] as const)("visits every branch of deep %s expressions", (d) => {
    for (const operator of [" AND ", " OR ", "+"]) {
      const terms = Array(1000).fill("1");
      const sql = () => "SELECT " + terms.join(operator);
      expect(classifySQL(sql(), d)).toBe("read");
      for (const index of [0, 500, 999]) {
        terms[index] = "db.get_lock('x', 1)";
        expect(classifySQL(sql(), d)).toBe("admin");
        terms[index] = "1";
      }
    }
  });
});

// A minimal in-context Go glue substitute for host failures. Policy tests
// above always use the bundled parser.
function bridge(body: string) {
  const load = vi.fn(() => ({
    bytes: Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]),
    glue: `
      globalThis.fs = {};
      globalThis.Go = class {
        run() {
          let first = true;
          globalThis.inspectSQL = () => {
            if (first) { first = false; ${body} }
            return "parseError";
          };
          globalThis.lexSQL = () => JSON.stringify({ complete: true, spans: [] });
          globalThis.splitSQL = () => {
            if (first) { first = false; ${body} }
            return "[0,8,0]";
          };
          return new Promise(() => {});
        }
      };
    `,
  }));
  return { load, runtime: new OmniRuntime(load) };
}

describe("Omni lifecycle", () => {
  it("explains how to build missing assets in a source checkout", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const load = vi.fn(() => {
      throw new Error("missing");
    });
    const runtime = new OmniRuntime(load);
    expect(() => runtime.prepare()).toThrow("pnpm build:omni");
    expect(() => runtime.prepare()).toThrow(OmniError);
    expect(load).toHaveBeenCalledTimes(1);
    expect(log).not.toHaveBeenCalled();
  });

  it("keeps a recovered Go failure local to the call", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { runtime } = bridge('return "analysisError";');
    expect(() => runtime.inspect("mysql", "SELECT 1")).toThrow(
      "MySQL/MariaDB SQL analysis failed. No SQL was executed."
    );
    expect(runtime.inspect("mysql", "SELECT (")).toBeNull();
    expect(log).not.toHaveBeenCalled();
  });

  it.each([
    'throw new RangeError("private");',
    'return "{}";',
    'return JSON.stringify({form:"select", target:"delete", analyze:true, into:false, calls:[]});',
    "go.exit(1); go.exit(1);",
  ])("retires on %s and allows configuration preparation", (body) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { runtime, load } = bridge(body);
    expect(() => runtime.inspect("mysql", "SELECT 'secret'")).toThrow("restart DBHub");
    expect(() => runtime.prepare()).not.toThrow();
    expect(() => runtime.inspect("mariadb", "SELECT 1")).toThrow("restart DBHub");
    expect(load).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("restart DBHub"));
    expect(log.mock.calls.flat().join(" ")).not.toMatch(/private|secret/);
  });

  it.each(['return "[0,8]";', 'return "[0,-1,0]";', 'return "{}";', 'throw new RangeError("private");'])(
    "retires on a split reply of %s",
    (body) => {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const { runtime } = bridge(body);
      expect(() => runtime.split("mysql", "SELECT 'secret'")).toThrow("restart DBHub");
      expect(() => runtime.split("mysql", "SELECT 1")).toThrow("restart DBHub");
      expect(log.mock.calls.flat().join(" ")).not.toMatch(/private|secret/);
    }
  );

  it("keeps a recovered Go failure in a split local to the call", () => {
    const { runtime } = bridge('return "analysisError";');
    expect(() => runtime.split("mysql", "SELECT 1")).toThrow("SQL analysis failed");
    expect(runtime.split("mysql", "SELECT 1")).toEqual([{ start: 0, end: 8, empty: false }]);
  });

  it("contains a failing resume and cancels all outstanding timers", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.useFakeTimers();
    const { runtime } = bridge(
      'setTimeout(() => {throw new Error("resume");},1); setTimeout(() => {},100);'
    );
    expect(runtime.inspect("mysql", "SELECT (")).toBeNull();
    vi.advanceTimersByTime(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(log).toHaveBeenCalledTimes(1);
    expect(() => runtime.inspect("mysql", "SELECT 1")).toThrow("restart DBHub");
    expect(log).toHaveBeenCalledTimes(1);
  });
});
