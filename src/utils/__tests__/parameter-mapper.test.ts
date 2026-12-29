import { describe, it, expect } from "vitest";
import {
  detectParameterStyle,
  validateParameterStyle,
  countParameters,
  findPlaceholders,
  validateParameters,
  mapArgumentsToArray,
  toDriverValues,
} from "../parameter-mapper.js";
import type { ParameterConfig } from "../../types/config.js";
import type { SqlConnectorType } from "../../connectors/interface.js";

const idParam: ParameterConfig = { name: "id", type: "integer", description: "User ID" };
const statusParam: ParameterConfig = { name: "status", type: "string", description: "User status" };

describe("Parameter Mapper", () => {
  // The masking rules themselves (comments, strings, escaped quotes, dialects)
  // are covered in sql-parser.test.ts. These two only prove that
  // detectParameterStyle and countParameters strip before matching.
  describe("comment and string masking", () => {
    it("should detect real parameter after string containing $1", () => {
      const sql = "SELECT 'cost is $1' AS label, * FROM products WHERE id = $1";
      expect(detectParameterStyle(sql)).toBe("numbered");
    });

    it("should not count parameters inside strings", () => {
      const sql = "SELECT '$1 $2 $3' AS text FROM test WHERE id = $1";
      expect(countParameters(sql)).toBe(1);
    });
  });

  describe("detectParameterStyle", () => {
    it.each([
      ["SELECT * FROM users WHERE id = $1 AND status = $2", "numbered"],
      ["SELECT * FROM users WHERE id = ? AND status = ?", "positional"],
      ["SELECT * FROM users WHERE id = @p1 AND status = @p2", "named"],
      ["SELECT * FROM users WHERE id = :1 AND status = :2", "colon"],
      ["SELECT * FROM users", "none"],
      // A PostgreSQL cast is not a colon parameter
      ["SELECT '1'::int FROM t", "none"],
      ["SELECT * FROM t WHERE id = $1 AND x = '5'::int", "numbered"],
    ])("should detect %j as %s", (sql, style) => {
      expect(detectParameterStyle(sql)).toBe(style);
    });
  });

  describe("validateParameterStyle", () => {
    it.each<[string, SqlConnectorType]>([
      ["SELECT * FROM users WHERE id = $1", "postgres"],
      ["SELECT * FROM users WHERE id = ?", "mysql"],
      ["SELECT * FROM users WHERE id = @p1", "sqlserver"],
      ["SELECT * FROM users WHERE id = :1", "oracle"],
      ["SELECT * FROM users WHERE id = {p1:UInt64}", "clickhouse"],
      // `?` and `:` are the conditional operator in ClickHouse, not placeholders
      ["SELECT x > 0 ? 1 : 2 FROM t", "clickhouse"],
      ["SELECT '{}'::jsonb ? $\u00e9$?$\u00e9$", "postgres"],
      // `?`, `?|` and `?&` are jsonb operators in PostgreSQL
      ["SELECT id FROM docs WHERE data ? 'tags'", "postgres"],
      ["SELECT id FROM docs WHERE data ?| array['a', 'b'] OR data ?& array['c']", "postgres"],
      ["SELECT id FROM docs WHERE data @? '$.tags' AND data ? ANY (SELECT name FROM tags)", "postgres"],
      // SQL without parameters is valid for any connector: the style check
      // returns before the connector is consulted
      ["SELECT * FROM users", "postgres"],
    ])("should accept %j for %s", (sql, connector) => {
      expect(() => validateParameterStyle(sql, connector)).not.toThrow();
    });

    it.each<[string, SqlConnectorType, RegExp]>([
      ["SELECT * FROM users WHERE id = ?", "postgres", /Invalid parameter syntax for postgres/],
      ["SELECT id FROM docs WHERE data ? 'tags' AND id = ?", "postgres", /Invalid parameter syntax for postgres/],
      // PostgreSQL's parser reads these placeholders as part of an operator
      ["SELECT id FROM docs WHERE data ? 'tags' AND 2 = ? + 1", "postgres", /Invalid parameter syntax for postgres/],
      ["SELECT 1 WHERE 2=?+1", "postgres", /Invalid parameter syntax for postgres/],
      // The comment ends at the carriage return, so the jsonb operator is not part of it
      ["SELECT 2 = ? + 1 -- note\r AND '{}'::jsonb ? 'x'", "postgres", /Invalid parameter syntax for postgres/],
      ["SELECT * FROM users WHERE id = $1", "mysql", /Invalid parameter syntax for mysql/],
      ["SELECT * FROM users WHERE id = ?", "oracle", /Expected colon style \(:1, :2, :3\)/],
    ])("should reject %j for %s", (sql, connector, message) => {
      expect(() => validateParameterStyle(sql, connector)).toThrow(message);
    });
  });

  describe("DuckDB list slices and struct literals", () => {
    it.each([
      "SELECT tags[1:2] FROM items",
      "SELECT {'n': 1} AS s",
      "SELECT MAP {'k': 1}",
    ])("should read %j as having no parameters", (sql) => {
      expect(countParameters(sql, "duckdb")).toBe(0);
      expect(() => validateParameters(sql, undefined, "duckdb")).not.toThrow();
    });

    it("should still bind a ? placeholder next to a struct literal", () => {
      const sql = "SELECT {'n': 1} AS s WHERE id = ?";
      expect(countParameters(sql, "duckdb")).toBe(1);
      expect(() => validateParameters(sql, [idParam], "duckdb")).not.toThrow();
    });
  });

  describe("PostgreSQL array slices", () => {
    const rejected =
      /Invalid parameter syntax for postgres\. Expected numbered style \(\$1, \$2, \$3\), but found colon style/;

    // `tags[1:2]` is a slice, not an Oracle-style `:2` placeholder
    it.each([
      "SELECT tags[1:2] AS first_two FROM items",
      "SELECT tags[:3] FROM items",
      "SELECT tags[2:] FROM items",
      "SELECT matrix[1:2][2:3] FROM grids",
      "SELECT (ARRAY[1,2,3])[1:2]",
      "SELECT arr[idx[1]:3] FROM t",
      "SELECT tags[1:2]::text[] FROM items",
    ])("should read %j as having no parameters", (sql) => {
      expect(detectParameterStyle(sql, "postgres")).toBe("none");
      expect(countParameters(sql, "postgres")).toBe(0);
      expect(() => validateParameterStyle(sql, "postgres")).not.toThrow();
      expect(() => validateParameters(sql, undefined, "postgres")).not.toThrow();
      expect(() => validateParameters(sql, [], "postgres")).not.toThrow();
    });

    it("should still bind a $N placeholder next to a slice", () => {
      const sql = "SELECT tags[1:2] FROM items WHERE id = $1";
      expect(detectParameterStyle(sql, "postgres")).toBe("numbered");
      expect(countParameters(sql, "postgres")).toBe(1);
      expect(() => validateParameters(sql, [idParam], "postgres")).not.toThrow();
    });

    it.each([
      "SELECT * FROM items WHERE id = :1",
      "SELECT tags[1:2] FROM items WHERE id = :1",
      "SELECT tags[:3] FROM items WHERE id = :1",
    ])("should still reject a :1 outside brackets in %j", (sql) => {
      expect(detectParameterStyle(sql, "postgres")).toBe("colon");
      expect(() => validateParameterStyle(sql, "postgres")).toThrow(rejected);
      expect(() => validateParameters(sql, [idParam], "postgres")).toThrow(rejected);
    });

    it("should not count slice bounds as placeholders", () => {
      expect(countParameters("SELECT tags[1:2] FROM items WHERE id = :1", "postgres")).toBe(1);
    });
  });

  describe("SQL that looks like another database's placeholder", () => {
    it.each<[string, string, SqlConnectorType, number]>([
      ["a money constant", "SELECT id FROM orders WHERE total > $100 AND customer_id = @p1", "sqlserver", 1],
      ["a money constant without parameters", "SELECT id FROM orders WHERE total > $1000.50", "sqlserver", 0],
      ["a longer variable name", "DECLARE @p2_copy int = @p1; SELECT @p2_copy", "sqlserver", 1],
      ["a user variable", "SELECT @p1 := 5, name FROM users WHERE id = ?", "mysql", 1],
      ["a user variable without parameters", "SELECT @p1 := MAX(id) FROM users", "mariadb", 0],
      ["a name with a $", "SELECT tab$1.col$2 FROM tab$1 WHERE id = :1", "oracle", 1],
      ["a name with a $ and its own placeholder", "SELECT col$2 FROM t WHERE id = $1", "postgres", 1],
      ["a name with a $ without parameters", "SELECT col$1 FROM t", "duckdb", 0],
      ["a database link", "SELECT name FROM users@p1", "oracle", 0],
    ])("should not read %s as a parameter: %j for %s", (_label, sql, connector, count) => {
      expect(countParameters(sql, connector)).toBe(count);
      expect(() => validateParameters(sql, [idParam].slice(0, count), connector)).not.toThrow();
    });

    it.each<[string, SqlConnectorType, RegExp]>([
      ["SELECT * FROM users WHERE id = $1", "sqlserver", /has 0 parameter\(s\), but 1 .*Placeholders for sqlserver are @p1, @p2, @p3/],
      ["SELECT * FROM users WHERE id = @p1", "mysql", /has 0 parameter\(s\), but 1 .*Placeholders for mysql are \?, \?, \?/],
      ["SELECT * FROM users WHERE id = @p1", "postgres", /Invalid parameter syntax for postgres/],
      ["SELECT * FROM users WHERE id = $1", "sqlite", /Invalid parameter syntax for sqlite/],
    ])("should still reject a tool whose parameter is not in its database's style: %j for %s", (sql, connector, message) => {
      expect(() => validateParameters(sql, [idParam], connector)).toThrow(message);
    });

    // SQLite binds NULL to a placeholder it gets no value for, so a mix that
    // loads returns no rows instead of an error
    it.each<[string, SqlConnectorType]>([
      ["SELECT * FROM users WHERE id = ? AND name = $1", "sqlite"],
      ["SELECT * FROM users WHERE id = ? AND name = :1", "sqlite"],
      ["SELECT * FROM users WHERE id = ? AND name = @p1", "sqlite"],
      ["SELECT * FROM users WHERE id = ? AND name = $1", "mysql"],
      ["SELECT * FROM users WHERE id = ? AND name = :1", "mysql"],
      ["SELECT * FROM users WHERE id = :1 AND name = $1", "oracle"],
    ])("should reject a mix of placeholder styles: %j for %s", (sql, connector) => {
      expect(() => validateParameters(sql, [idParam], connector)).toThrow(`Invalid parameter syntax for ${connector}`);
    });
  });

  describe("ClickHouse {pN:Type} placeholders", () => {
    it("should count placeholders by their highest index, whatever the type", () => {
      const sql =
        "SELECT * FROM events WHERE tenant = {p1:String} AND day >= {p2 : Date} " +
        "AND id IN {p3:Array(UInt32)} AND owner = {p1:String}";
      expect(detectParameterStyle(sql, "clickhouse")).toBe("braced");
      expect(countParameters(sql, "clickhouse")).toBe(3);
    });

    it("should ignore placeholders inside strings and comments, and other dialects' styles", () => {
      const sql = "SELECT '{p2:String}', a ? b : 1 /* {p3:String} */ FROM t WHERE id = {p1:UInt64} -- $1 @p1";
      expect(countParameters(sql, "clickhouse")).toBe(1);
    });

    it("should not read a map literal or a named placeholder as a positional one", () => {
      expect(detectParameterStyle("SELECT {'p1': 1} AS m, {tenant:String} AS t", "clickhouse")).toBe("none");
    });

    it("should require placeholders to be sequential from p1", () => {
      expect(() => countParameters("SELECT {p2:String}", "clickhouse")).toThrow(/missing \{p1/);
      expect(() => countParameters("SELECT {p0:String}", "clickhouse")).toThrow(/parameter \{p0/);
    });

    it("should validate the placeholder count against the tool's parameters", () => {
      const parameters = [{ name: "tenant", type: "string" as const, description: "tenant" }];
      expect(() =>
        validateParameters("SELECT * FROM t WHERE tenant = {p1:String}", parameters, "clickhouse")
      ).not.toThrow();
      // A `?` is not a placeholder here, so the statement has none to bind.
      expect(() => validateParameters("SELECT * FROM t WHERE tenant = ?", parameters, "clickhouse")).toThrow(
        /SQL statement has 0 parameter\(s\), but 1 parameter\(s\) defined/
      );
    });
  });

  describe("countParameters", () => {
    it("should ignore a :N inside an Oracle q-quoted literal when given the dialect", () => {
      const sql = "SELECT q'[it's :1]' AS s FROM t WHERE id = :1";
      expect(countParameters(sql, "oracle")).toBe(1);
      expect(() => validateParameters(sql, [{ name: "id", type: "integer", description: "id" }], "oracle")).not.toThrow();
    });

    it("should reject a zero index in every indexed style", () => {
      expect(() => countParameters("SELECT * FROM t WHERE id = $0")).toThrow(/parameter \$0/);
      expect(() => countParameters("SELECT * FROM t WHERE id = @p0")).toThrow(/parameter @p0/);
      expect(() => countParameters("SELECT * FROM t WHERE id = :0", "oracle")).toThrow(/parameter :0/);
    });

    it.each([
      // [style, placeholder for index n]
      ["numbered", (n: number) => `$${n}`],
      ["positional", () => "?"],
      ["named", (n: number) => `@p${n}`],
    ])("should count %s parameters correctly", (_style, p) => {
      expect(countParameters(`SELECT * FROM users WHERE id = ${p(1)}`)).toBe(1);
      expect(countParameters(`SELECT * FROM users WHERE id = ${p(1)} AND status = ${p(2)}`)).toBe(2);
      expect(
        countParameters(`SELECT * FROM users WHERE id = ${p(1)} AND status = ${p(2)} AND role = ${p(3)}`)
      ).toBe(3);
    });

    it("should return 0 for SQL without parameters", () => {
      expect(countParameters("SELECT * FROM users")).toBe(0);
    });

    // The three indexed styles share one rule: placeholders must run from 1
    // without gaps, and a reused placeholder counts once.
    it.each([
      // [style as named in the error, sigil]
      ["numbered", "$"],
      ["named", "@p"],
      ["colon-numbered", ":"],
    ])("should require %s parameters to be sequential from 1, counting a reused one once", (style, s) => {
      expect(countParameters(`SELECT * WHERE id = ${s}1 OR parent_id = ${s}1`)).toBe(1);
      expect(countParameters(`SELECT * WHERE (id = ${s}1 OR parent_id = ${s}1) AND status = ${s}2`)).toBe(2);
      // A gap: 1, 3 (missing 2)
      expect(() => countParameters(`SELECT * WHERE a = ${s}1 AND b = ${s}3`)).toThrow(
        `Non-sequential ${style} parameters detected. Found placeholders: ${s}1, ${s}3. ` +
          `Parameters must be sequential starting from ${s}1 (missing ${s}2).`
      );
      // Not starting from 1: 2, 5, 7
      expect(() => countParameters(`SELECT * WHERE a = ${s}2 AND b = ${s}5 AND c = ${s}7`)).toThrow(
        `Non-sequential ${style} parameters detected. Found placeholders: ${s}2, ${s}5, ${s}7. ` +
          `Parameters must be sequential starting from ${s}1 (missing ${s}1).`
      );
    });
  });

  describe("validateParameters", () => {
    it("should accept matching parameter count for postgres", () => {
      const sql = "SELECT * FROM users WHERE id = $1 AND status = $2";
      expect(() => validateParameters(sql, [idParam, statusParam], "postgres")).not.toThrow();
    });

    it("should reject mismatched parameter count", () => {
      const sql = "SELECT * FROM users WHERE id = $1";
      expect(() => validateParameters(sql, [idParam, statusParam], "postgres")).toThrow(
        /Parameter count mismatch/
      );
    });

    it("should accept SQL without parameters and empty params array", () => {
      const sql = "SELECT * FROM users";
      expect(() => validateParameters(sql, [], "postgres")).not.toThrow();
      expect(() => validateParameters(sql, undefined, "postgres")).not.toThrow();
    });

    it("should reject SQL with parameters but no params array", () => {
      const sql = "SELECT * FROM users WHERE id = $1";
      expect(() => validateParameters(sql, undefined, "postgres")).toThrow(
        /Parameter count mismatch/
      );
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

  describe("mapArgumentsToArray", () => {
    it("should map simple arguments to array in order", () => {
      const args = { id: 123, status: "active" };
      expect(mapArgumentsToArray([idParam, statusParam], args)).toEqual([123, "active"]);
    });

    it("should use default values for missing optional parameters", () => {
      const params: ParameterConfig[] = [idParam, { ...statusParam, default: "pending" }];
      expect(mapArgumentsToArray(params, { id: 123 })).toEqual([123, "pending"]);
    });

    it("should throw for missing required parameters without defaults", () => {
      expect(() => mapArgumentsToArray([idParam, statusParam], { id: 123 })).toThrow(
        /Required parameter 'status' is missing/
      );
    });

    it.each([
      ["empty", []],
      ["undefined", undefined],
    ])("should return an empty array for %s parameters", (_, params) => {
      expect(mapArgumentsToArray(params, {})).toEqual([]);
    });

    it("should use null for optional parameters without default", () => {
      const params: ParameterConfig[] = [idParam, { ...statusParam, required: false }];
      expect(mapArgumentsToArray(params, { id: 123 })).toEqual([123, null]);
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
