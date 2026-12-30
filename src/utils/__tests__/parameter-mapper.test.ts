import { describe, it, expect } from "vitest";
import {
  findPlaceholders,
  validatePlaceholders,
  toDriverValues,
} from "../parameter-mapper.js";
import type { ParameterConfig } from "../../types/config.js";
import { CONNECTOR_TYPES, isSqlConnectorType, type SqlConnectorType } from "../../connectors/databases.js";

const idParam: ParameterConfig = { name: "id", type: "integer", description: "User ID" };
const statusParam: ParameterConfig = { name: "status", type: "string", description: "User status" };

const examples: Record<SqlConnectorType, string[]> = {
  postgres: ["$1", "$2", "$3"],
  mysql: ["?", "?", "?"],
  mariadb: ["?", "?", "?"],
  sqlserver: ["@p1", "@p2", "@p3"],
  sqlite: ["?", "?", "?"],
  oracle: [":1", ":2", ":3"],
  clickhouse: ["{p1:String}", "{p2:UInt32}"],
  duckdb: ["?", "?", "?"],
};

describe("Parameter Mapper", () => {
  it.each(CONNECTOR_TYPES.filter(isSqlConnectorType))("%s suggests placeholders that validate and preview in order", dialect => {
    const tokens = examples[dialect];
    const example = tokens.join(", ");
    expect(() => validatePlaceholders("SELECT 1", [idParam], dialect)).toThrow(`Placeholders for ${dialect} are ${example}.`);

    const sql = `SELECT ${example}`;
    const params = tokens.map((_, i) => ({ ...idParam, name: `p${i + 1}` }));
    expect(() => validatePlaceholders(sql, params, dialect)).not.toThrow();
    expect(findPlaceholders(sql, dialect).map(({ start, end, index }) => [sql.slice(start, end), index]))
      .toEqual(tokens.map((token, index) => [token, index]));
  });

  describe("validatePlaceholders", () => {
    it.each<[SqlConnectorType, string, number]>([
      ["postgres", "SELECT '$1 $2 $3', $1::int, $2, $1", 2],
      ["postgres", "SELECT '1'::int", 0],
      ["postgres", "SELECT col$2 FROM t WHERE id = $1", 1],
      ["postgres", "SELECT '{}'::jsonb ? $é$?$é$", 0],
      ["postgres", "SELECT data ? 'tags' FROM docs", 0],
      ["postgres", "SELECT data ?| array['a', 'b'] OR data ?& array['c'] FROM docs", 0],
      ["postgres", "SELECT data @? '$.tags' AND data ? ANY (SELECT name FROM tags) FROM docs", 0],
      ["postgres", "SELECT tags[1:2], tags[:3], tags[2:], matrix[1:2][2:3] FROM items", 0],
      ["postgres", "SELECT (ARRAY[1,2,3])[1:2], arr[idx[1]:3], tags[1:2]::text[] FROM t", 0],
      ["postgres", "SELECT tags[1:2] FROM t WHERE id = $1", 1],
      ["duckdb", "SELECT tags[1:2], {'n':1}, MAP {'k':1}, col$1 FROM items", 0],
      ["duckdb", "SELECT {'n': 1} AS s WHERE id = ?", 1],
      ["mysql", "SELECT @p1 := 5, name FROM users WHERE id = ? AND status = ?", 2],
      ["mariadb", "SELECT @p1 := MAX(id) FROM users", 0],
      ["sqlserver", "SELECT $1000.50", 0],
      ["sqlserver", "SELECT $100, @p1, @p2, @p1", 2],
      ["sqlserver", "DECLARE @p2_copy int = @p1; SELECT @p2_copy", 1],
      ["oracle", "SELECT name FROM users@p1", 0],
      ["oracle", "SELECT q'[it's :2]', tab$1.col$2 FROM tab$1 WHERE id = :1", 1],
      ["clickhouse", "SELECT {'p1': 1}, {tenant:String}, x > 0 ? 1 : 2 FROM t", 0],
      ["clickhouse", "SELECT '{p2:String}', a ? b : 1 /* {p3:String} */ FROM t WHERE id = {p1:UInt64} -- $1 @p1", 1],
      ["clickhouse", "SELECT {p1:String}, {p2 : Date}, {p3:Array(UInt32)}, {p1:String}", 3],
    ])("%s expects the right number of parameters in %s", (dialect, sql, count) => {
      const params = [idParam, statusParam, { ...idParam, name: "other" }].slice(0, count);
      expect(() => validatePlaceholders(sql, params, dialect)).not.toThrow();
      expect(() => validatePlaceholders(sql, [...params, idParam], dialect)).toThrow(/Parameter count mismatch/);
    });

    it.each<[SqlConnectorType, string, RegExp]>([
      ["postgres", "SELECT * FROM users WHERE id = ?", /Invalid parameter syntax for postgres/],
      ["postgres", "SELECT data ? 'tags' AND id = ? FROM docs", /Invalid parameter syntax/],
      ["postgres", "SELECT data ? 'tags' AND 2 = ? + 1 FROM docs", /Invalid parameter syntax/],
      ["postgres", "SELECT 1 WHERE 2=?+1", /Invalid parameter syntax/],
      ["postgres", "SELECT 2 = ? + 1 -- note\r AND '{}'::jsonb ? 'x'", /Invalid parameter syntax/],
      ["postgres", "SELECT tags[1:2] FROM items WHERE id = :1", /Expected numbered style .*but found colon style/],
      ["postgres", "SELECT @p1", /Invalid parameter syntax/],
      ["oracle", "SELECT * FROM users WHERE id = ?", /Expected colon style \(:1, :2, :3\)/],
      ["sqlserver", "SELECT $1", /has 0 parameter\(s\), but 1 .*Placeholders for sqlserver are @p1, @p2, @p3/],
      ["mysql", "SELECT @p1", /has 0 parameter\(s\), but 1 .*Placeholders for mysql are \?, \?, \?/],
      ["clickhouse", "SELECT ?", /has 0 parameter\(s\), but 1/],
    ])("%s rejects an incorrect placeholder in %s", (dialect, sql, message) => {
      expect(() => validatePlaceholders(sql, [idParam], dialect)).toThrow(message);
    });

    // SQLite silently binds NULL to a placeholder it gets no value for.
    it.each([
      ["sqlite", "SELECT ?, $1"],
      ["sqlite", "SELECT ?, :1"],
      ["sqlite", "SELECT ?, @p1"],
      ["mysql", "SELECT ?, $1"],
      ["mysql", "SELECT ?, :1"],
      ["oracle", "SELECT :1, $1 FROM dual"],
    ] as const)("%s rejects mixed styles in %s", (dialect, sql) => {
      expect(() => validatePlaceholders(sql, [idParam], dialect)).toThrow(`Invalid parameter syntax for ${dialect}`);
    });

    it.each([
      ["postgres", "$", ""],
      ["sqlserver", "@p", ""],
      ["oracle", ":", ""],
      ["clickhouse", "{p", ":String}"],
    ] as const)("%s requires consecutive indices starting at one", (dialect, prefix, suffix) => {
      const check = (...indices: number[]) => () =>
        validatePlaceholders(`SELECT ${indices.map((i) => prefix + i + suffix).join(", ")}`, [idParam], dialect);
      expect(check(1, 1)).not.toThrow();
      expect(check(0)).toThrow(`parameter ${prefix}0`);
      expect(check(3, 1)).toThrow(`missing ${prefix}2`);
      expect(check(2, 5, 7)).toThrow(`missing ${prefix}1`);
    });

    it.each(["mysql", "mariadb"] as const)("validates %s parameter positions in the default SQL mode", (dialect) => {
      const sql = "SELECT '😀?', /* ? */ ? AS n";
      expect(findPlaceholders(sql, dialect)).toEqual([{ start: sql.lastIndexOf("?"), end: sql.lastIndexOf("?") + 1, index: 0 }]);
      expect(() => validatePlaceholders("SELECT * FROM t WHERE a <> 'it\\'s' AND id = ?", [idParam], dialect)).not.toThrow();
      expect(() => validatePlaceholders("SELECT 'it\\'s ok?'", undefined, dialect)).not.toThrow();
      expect(() => validatePlaceholders("SELECT * FROM t /*!80000 FORCE INDEX (i) */ WHERE id = ?", [idParam], dialect)).not.toThrow();
      expect(() => validatePlaceholders("SELECT 1 /*! + ? */", [idParam], dialect)).toThrow(/version-dependent/);
    });

    it("accepts omitted parameters only for a statement without placeholders", () => {
      expect(() => validatePlaceholders("SELECT 1", undefined, "postgres")).not.toThrow();
      expect(() => validatePlaceholders("SELECT $1", undefined, "postgres")).toThrow(/Parameter count mismatch/);
    });
  });

  describe("findPlaceholders", () => {
    // Each placeholder is replaced by <index>, which shows its range and its parameter.
    const marked = (statement: string, type: SqlConnectorType): string => {
      let result = "";
      let end = 0;
      for (const placeholder of findPlaceholders(statement, type)) {
        result += `${statement.slice(end, placeholder.start)}<${placeholder.index}>`;
        end = placeholder.end;
      }
      return result + statement.slice(end);
    };

    it.each<[SqlConnectorType, string, string]>([
      ["sqlite", "SELECT '?' AS label, ? AS actor", "SELECT '?' AS label, <0> AS actor"],
      ["mysql", "SELECT ? /* ? */, `a?` -- ?\n, ?", "SELECT <0> /* ? */, `a?` -- ?\n, <1>"],
      ["mariadb", String.raw`SELECT 'it\'s ?', ?`, String.raw`SELECT 'it\'s ?', <0>`],
      ["duckdb", "SELECT $$ ? $$, ?", "SELECT $$ ? $$, <0>"],
      ["postgres", "SELECT '$1', $2, $1, $10 WHERE $2 > 0", "SELECT '$1', <1>, <0>, <9> WHERE <1> > 0"],
      ["postgres", "SELECT data ? 'k' FROM t WHERE id = $1", "SELECT data ? 'k' FROM t WHERE id = <0>"],
      ["postgres", "SELECT col$1, $1::int FROM t", "SELECT col$1, <0>::int FROM t"],
      ["sqlserver", "EXEC dbo.f @x = @p1, @p = @p2, @s = '@p1'", "EXEC dbo.f @x = <0>, @p = <1>, @s = '@p1'"],
      ["sqlserver", "DECLARE @p1_copy int = @p1; SELECT @p1_copy, @p1$, @p1#", "DECLARE @p1_copy int = <0>; SELECT @p1_copy, @p1$, @p1#"],
      ["oracle", "SELECT ':1', q'[:1]', :2, :1 FROM dual", "SELECT ':1', q'[:1]', <1>, <0> FROM dual"],
      ["clickhouse", "SELECT a ? 1 : 2, {p1:Enum8('}' = 1)}, {p2: String}", "SELECT a ? 1 : 2, <0>, <1>"],
      ["sqlite", "SELECT 1", "SELECT 1"],
    ])("finds the placeholders of a %s statement: %s", (type, statement, expected) => {
      expect(marked(statement, type)).toBe(expected);
    });
  });

  describe("toDriverValues", () => {
    const params: ParameterConfig[] = [
      idParam,
      { name: "ratio", type: "float", description: "Ratio" },
      { name: "active", type: "boolean", description: "Active" },
      { ...statusParam, required: false },
    ];

    it("should bind only integer and boolean parameters as BigInt for sqlite", () => {
      expect(toDriverValues(params, [5, 5, true, "5"], "sqlite")).toEqual([5n, 5, 1n, "5"]);
      expect(toDriverValues(params, [0, 0.5, false, null], "sqlite")).toEqual([0n, 0.5, 0n, null]);
      expect(toDriverValues(params, [null, null, null, null], "sqlite")).toEqual([
        null,
        null,
        null,
        null,
      ]);
      expect(toDriverValues(undefined, [], "sqlite")).toEqual([]);
    });

    it.each(["postgres", "mysql", "mariadb", "sqlserver", "oracle", "clickhouse", "duckdb"] as const)(
      "should leave values unchanged for %s",
      (connectorType) => {
        const values = [5, 5, true, "5"];
        expect(toDriverValues(params, values, connectorType)).toBe(values);
      }
    );
  });
});
