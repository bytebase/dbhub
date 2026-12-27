import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

// Numbers count active parser entries, calibrated against the pinned parser.
// A scalar subquery and a derived table each consume two entries per level.
function queries(dialect, depth) {
  const n = depth - 3;
  const wrap = (before, after, count = n, value = "1") =>
    before.repeat(count) + value + after.repeat(count);
  const inner = n % 2 ? "SELECT (1)" : "SELECT 1";
  const cases = [
    ...["(", "ABS(", "CASE WHEN 1 THEN "].map(
      (s) => "SELECT " + wrap(s, s.startsWith("CASE") ? " END" : ")")
    ),
    ...["- ", "+ ", "~", "!", "NOT ", "BINARY ", "@a:="].map(
      (op) => "SELECT " + op.repeat(op === "+ " ? n + 1 : n) + "1"
    ),
    "SELECT " + wrap("INTERVAL ", " DAY + 1", n - 1),
    "SELECT " + wrap("{a ", "}"),
    "CREATE PROCEDURE p() " + wrap("BEGIN ", " END;", n - 1, "SELECT 1;").slice(0, -1),
    wrap("SELECT (", ")", Math.floor(n / 2), inner),
    wrap("SELECT * FROM (", ") AS t", Math.floor(n / 2), inner),
    wrap("WITH t AS (", ") SELECT * FROM t", n, "SELECT 1"),
    "SELECT * FROM " + wrap("(", ")", n + 1, "t"),
    "SELECT * FROM JSON_TABLE('[]', '$' COLUMNS (" +
      wrap("NESTED PATH '$' COLUMNS (", ")", n, "x INT PATH '$'") +
      ")) AS j",
  ];
  if (dialect === "mariadb") {
    cases.push(
      "SELECT 1 LIKE 1" + " NOT LIKE 1".repeat(depth - 6),
      "INSERT INTO t VALUES (1) UNION " +
        wrap("SELECT (", ")", Math.floor((depth - 4) / 2), depth % 2 ? "SELECT (1)" : "SELECT 1"),
      "SET STATEMENT max_statement_time=1 FOR ".repeat(n) + "SELECT 1"
    );
  }
  return cases;
}

const [, file, higher, dialect, level, index] = process.argv;
if (!dialect) {
  let count = 0;
  for (const d of ["mysql", "mariadb"]) {
    for (const depth of [127, 128, 129, 256]) {
      for (const i of queries(d, depth).keys()) {
        execFileSync(process.execPath, [file, higher, d, String(depth), String(i)], {
          timeout: 10000,
        });
        count++;
      }
    }
  }
  console.log(`${count} fresh-process checks passed on ${process.version}`);
} else {
  const context = {
    bytes: readFileSync(level === "256" ? higher : "build/adapter.wasm"),
    crypto,
    performance,
    TextEncoder,
    TextDecoder,
    setTimeout,
    clearTimeout,
  };
  runInNewContext(
    readFileSync("build/wasm_exec.cjs", "utf8") +
      `
    fs.writeSync = (_, data) => data.length;
    const go = new Go();
    go.run(new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(bytes)),go.importObject));
  `,
    context
  );
  const result = context.inspectSQL(dialect, queries(dialect, Number(level))[index]);
  if (level === "129") assert.equal(result, "parseError");
  else assert.ok(JSON.parse(result).form);
  assert.equal(JSON.parse(context.inspectSQL(dialect, "SELECT 1")).form, "select");
}
