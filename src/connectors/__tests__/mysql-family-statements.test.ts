import { describe, it, expect, vi } from 'vitest';
import { MySQLConnector } from '../mysql/index.js';
import type { ExecuteOptions } from '../interface.js';
import { bindTool, parseToolResponse } from '../../tools/__tests__/helpers.js';
import { createExecuteSqlToolHandler } from '../../tools/execute-sql.js';
import { OmniError, omni } from '../../utils/omni-runtime.js';

class RecordingConnector extends MySQLConnector {
  sent: string[] = [];
  /** What the driver returns, when it is not the rows of one statement */
  results: unknown;
  fields: unknown;

  override executeSQL(sql: string, options: ExecuteOptions) {
    return this.run(sql, options, [[1]]);
  }

  bind(sql: string, parameters: unknown[]) {
    return this.executeStatements(sql, { maxRows: 2 }, async (text) => {
      this.sent.push(text);
      return [[], []];
    }, { parameters, escape: String });
  }

  run(sql: string, options: ExecuteOptions, rows: number[][] = []) {
    return this.executeStatements(sql, options, async (text) => {
      this.sent.push(text);
      return this.results === undefined ? [rows, [{ name: 'n' }]] : [this.results, this.fields];
    });
  }
}

async function sentFor(sql: string, options: ExecuteOptions): Promise<string> {
  const connector = new RecordingConnector();
  await connector.run(sql, options);
  expect(connector.sent).toHaveLength(1);
  return connector.sent[0];
}

describe('MySQLFamilyConnector.executeStatements: what reaches the driver', () => {
  const sqlComment = "action='execute_sql',application='dbhub'";
  const tag = `\n/*${sqlComment}*/`;

  it('caps only outer counts, preserving nested counts and offsets', async () => {
    const connector = new RecordingConnector();
    await connector.bind('SELECT * FROM (SELECT 1 LIMIT ?) t LIMIT ? OFFSET ?', [55, 99n, 8]);
    expect(connector.sent).toEqual(['SELECT * FROM (SELECT 1 LIMIT 55) t LIMIT 3 OFFSET 8']);
  });

  it('does not dispatch a batch when binding cannot identify the markers', async () => {
    const connector = new RecordingConnector();
    await expect(connector.bind('SELECT ?, ?', [1])).rejects.toThrow('parameter count mismatch');
    await expect(connector.bind('SELECT ? /*! + ? */', [1])).rejects.toThrow();
    const lex = vi.spyOn(omni, 'lex').mockImplementation(() => { throw new OmniError('unavailable'); });
    try {
      await expect(connector.bind('SELECT ?', [1])).rejects.toThrow('unavailable');
    } finally {
      lex.mockRestore();
    }
    expect(connector.sent).toEqual([]);
  });

  it('shares the split, tokens and AST within a read-only tool call only', async () => {
    const connector = new RecordingConnector();
    const execute = createExecuteSqlToolHandler(bindTool(connector, {
      name: 'execute_sql', source: 'test_source', readonly: true, max_rows: 10,
    }));
    const lex = vi.spyOn(omni, 'lex');
    const split = vi.spyOn(omni, 'split');
    const inspect = vi.spyOn(omni, 'inspect');
    try {
      for (const n of [1, 2]) {
        const response = await execute({ sql: 'SELECT 1 AS n' }, null);
        expect(parseToolResponse(response)).toMatchObject({ success: true });
        expect(connector.sent[n - 1]).toContain('LIMIT 11');
        for (const call of [lex, split, inspect]) expect(call).toHaveBeenCalledTimes(n);
      }
    } finally {
      vi.restoreAllMocks();
    }
  });

  it.each([
    "SELECT 'é;😀' ;\n SELECT 2 ; ",
    'SELECT 1',
    '  SELECT 1 ;  \n',
    'SELECT 1;   SELECT 2 -- two\n;',
    '-- nothing to run',
    '',
  ])('sends %j untouched without a tag or row limit', async (sql) => {
    expect(await sentFor(sql, {})).toBe(sql);
    expect(await sentFor(sql, { readonly: true, toolName: 'execute_sql' })).toBe(sql);
  });

  it('tags a single statement, ahead of its semicolon', async () => {
    expect(await sentFor('SELECT 1', { sqlComment })).toBe(`SELECT 1${tag}`);
    expect(await sentFor('SELECT 1;', { sqlComment })).toBe(`SELECT 1${tag};`);
    expect(await sentFor('SELECT 1 -- note', { sqlComment })).toBe(`SELECT 1 -- note${tag}`);
  });

  it('tags each statement of a batch', async () => {
    expect(await sentFor('INSERT INTO t VALUES (1); SELECT 2;', { sqlComment })).toBe(
      `INSERT INTO t VALUES (1)${tag}; SELECT 2${tag};`
    );
  });

  it('puts the tag after the row limit', async () => {
    const limited = await sentFor('SELECT * FROM t', { maxRows: 5 });
    expect(limited).toMatch(/LIMIT 6$/);
    expect(await sentFor('SELECT * FROM t', { maxRows: 5, sqlComment })).toBe(`${limited}${tag}`);
  });

  // bytebase/dbhub#608 follow-up: the row limit is written into each statement
  // the default reading finds, and a server in another sql_mode would get a
  // different call from the rebuilt text.
  it.each([
    `SELECT 'a\\' -- '; x\n FROM dual`,
    `SELECT "a\\" -- "; DROP TABLE victim\n`,
    `SELECT 'it\\'s'; SELECT 2`,
  ])('sends %j as written under a row limit when sql_mode decides how it splits', async (sql) => {
    expect(await sentFor(sql, { maxRows: 2 })).toBe(sql);
    expect(await sentFor(sql, { maxRows: 2, sqlComment })).toBe(sql);
  });

  // The split depends on sql_mode, or MariaDB treats the conditional INTO
  // as a comment. Both cases must cap any rows returned without rewriting.
  it.each([`SELECT 'it\\'s'; SELECT 2`, 'SELECT n FROM t /*!80000 INTO @v */'])(
    'caps results locally for %j', async (sql) => {
      const connector = new RecordingConnector();
      for (const rows of [[[1], [2]], [[1], [2], [3]]]) {
        const { resultSets } = await connector.run(sql, { maxRows: 2 }, rows);
        expect(connector.sent.at(-1)).toBe(sql);
        expect(resultSets).toHaveLength(1);
        expect(resultSets[0].rows).toEqual([{ n: 1 }, { n: 2 }]);
        expect(resultSets[0].rowCount).toBe(2);
        expect(resultSets[0].truncated).toBe(rows.length > 2 ? true : undefined);
      }
    }
  );

  it('tags a batch that every sql_mode splits the same way', async () => {
    const batch = `SELECT 'it''s', "a;b" -- one; two\n; SELECT \`x;y\` /* ; */ FROM t # three\n`;
    expect(await sentFor(batch, { sqlComment })).toBe(
      `SELECT 'it''s', "a;b" -- one; two${tag}\n; SELECT \`x;y\` /* ; */ FROM t # three${tag}\n`
    );
  });

  // Only a statement that changes is replaced. The whitespace and comments
  // around it, and every statement that does not change, are the caller's.
  it('leaves the text around a rewritten statement as written', async () => {
    const batch = '  /* first */ SELECT * FROM t   ;\n\n\tUPDATE t SET a = 1 ;  -- last\n  SELECT 2 LIMIT 1;\n';
    expect(await sentFor(batch, { maxRows: 5 })).toBe(
      '  /* first */ SELECT * FROM t LIMIT 6   ;\n\n\tUPDATE t SET a = 1 ;  -- last\n  SELECT 2 LIMIT 1;\n'
    );
  });

  // bytebase/dbhub#699: joined again with "; ", the first statement's line
  // comment took the `;` and the INSERT after it, and the call reported success.
  it('keeps the line break that ends a line comment ahead of the next statement', async () => {
    const batch = 'CREATE VIEW v AS SELECT 1 AS a -- v1\n; INSERT INTO log VALUES (1); -- done';
    const sent = 'CREATE VIEW v AS SELECT 1 AS a -- v1\n; INSERT INTO log VALUES (1);';
    expect(await sentFor(batch, {})).toBe(sent);
    expect(await sentFor(batch, { maxRows: 5, sqlComment })).toBe(sent);
  });

  // The `;` that ends this comment is not the statement's. Moved behind the
  // limit and the tag it became one, and the batch's own `;` after it a
  // statement with nothing in it: a syntax error on both servers.
  it('does not take the `;` that ends a line comment for the end of the statement', async () => {
    expect(await sentFor('SELECT * FROM t -- all;\n; SELECT 2 -- two;', { maxRows: 5, sqlComment })).toBe(
      `SELECT * FROM t LIMIT 6 -- all;${tag}\n; SELECT 2 LIMIT 6 -- two;${tag}`
    );
    expect(await sentFor('SELECT * FROM t -- all;\n; UPDATE t SET a = 1 # one;', { maxRows: 5 })).toBe(
      'SELECT * FROM t LIMIT 6 -- all;\n; UPDATE t SET a = 1 # one;'
    );
  });

  // The servers answer a comment after the last `;` with an OK of its own, and
  // reject a piece without SQL anywhere else as a syntax error (MySQL 8.0.42,
  // MariaDB 10.11.20).
  it.each([
    ['SELECT 1; -- note', 'SELECT 1;'],
    ['SELECT 1; /* a */; SELECT 2', 'SELECT 1; SELECT 2'],
    ['SELECT 1;; SELECT 2', 'SELECT 1; SELECT 2'],
    ['/* a */; SELECT 1', ' SELECT 1'],
    [';SELECT 1', 'SELECT 1'],
    ['SELECT 1;;', 'SELECT 1;'],
    ['SELECT 1 ; # a\n;\n', 'SELECT 1 ;'],
  ])('leaves the pieces of %j that hold no SQL out', async (sql, expected) => {
    expect(await sentFor(sql, {})).toBe(expected);
  });

  // A body is one statement. Cut at each `;`, its SELECT got the LIMIT.
  it.each([
    'CREATE PROCEDURE p() BEGIN SELECT * FROM t; SELECT * FROM u; END',
    'CREATE TRIGGER g AFTER INSERT ON t FOR EACH ROW BEGIN INSERT INTO u SELECT * FROM t; END;',
    'DROP PROCEDURE IF EXISTS p; CREATE PROCEDURE p() BEGIN SELECT * FROM t; END',
    // Regression for a column named `end` (bytebase/omni#2437).
    'CREATE PROCEDURE p() BEGIN SELECT 1 AS end; SELECT * FROM t; END',
    'CREATE PROCEDURE p() BEGIN SELECT t.end FROM t; SELECT * FROM u; END;',
    'CREATE FUNCTION f() RETURNS INT BEGIN DECLARE end INT; SELECT COUNT(*) INTO end FROM t; RETURN end; END',
    'CREATE DEFINER=CURRENT_USER() TRIGGER g AFTER INSERT ON t FOR EACH ROW BEGIN SET @end = (SELECT 1 AS end); INSERT INTO u SELECT * FROM t; END',
    'ALTER EVENT e DO BEGIN SELECT 1 AS end; INSERT INTO u SELECT * FROM t; END',
    'SELECT * FROM t; CREATE PROCEDURE p() BEGIN SELECT * FROM t; END; SELECT * FROM u',
  ])('adds no row limit to a batch that defines a routine: %j', async (sql) => {
    expect(await sentFor(sql, { maxRows: 5 })).toBe(sql);
    expect(await sentFor(sql, { maxRows: 5, sqlComment })).toBe(sql);
  });

  it('caps the rows of a batch that defines a routine', async () => {
    const connector = new RecordingConnector();
    connector.results = [[[1], [2], [3]], { affectedRows: 0 }, [[4], [5], [6]]];
    connector.fields = [[{ name: 'n' }], undefined, [{ name: 'n' }]];
    const sql = 'SELECT n FROM t; CREATE PROCEDURE p() BEGIN SELECT * FROM t; END; SELECT n FROM u';
    const { resultSets } = await connector.run(sql, { maxRows: 2 });
    expect(resultSets.map((set) => [set.rows.length, set.truncated])).toEqual([[2, true], [0, undefined], [2, true]]);
  });

  // A view holds one SELECT and no statements of its own.
  it('still limits the statements beside a view', async () => {
    expect(await sentFor('CREATE VIEW v AS SELECT * FROM t; SELECT * FROM v', { maxRows: 5, sqlComment })).toBe(
      'CREATE VIEW v AS SELECT * FROM t; SELECT * FROM v LIMIT 6'
    );
  });

  it('names the result of a body by the whole statement', async () => {
    const connector = new RecordingConnector();
    const sql = 'CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END';
    connector.results = { affectedRows: 0 };
    const { resultSets } = await connector.run(sql, { maxRows: 5 });
    expect(resultSets).toEqual([{ sql, rows: [], rowCount: 0 }]);
  });

  it('attributes mixed results to the original SQL and caps only returned rows', async () => {
    const connector = new RecordingConnector();
    connector.results = [{ affectedRows: 9 }, [[1], [2], [3]], []];
    connector.fields = [undefined, [{ name: 'n' }], [{ name: 'n' }]];
    const sql = 'UPDATE t SET n = 1; SELECT n FROM t; SELECT n FROM u LIMIT 1';
    const { resultSets } = await connector.run(sql, { maxRows: 2, sqlComment });
    expect(resultSets).toEqual([
      { sql: 'UPDATE t SET n = 1', rows: [], rowCount: 9 },
      { sql: 'SELECT n FROM t', rows: [{ n: 1 }, { n: 2 }], rowCount: 2, truncated: true },
      { sql: 'SELECT n FROM u LIMIT 1', rows: [], rowCount: 0 },
    ]);
  });

  it('drops attribution and caps locally when fewer results arrive than expected', async () => {
    const connector = new RecordingConnector();
    const sql = 'UPDATE t SET n = 1; SELECT n FROM t';
    const { resultSets } = await connector.run(sql, { maxRows: 1 }, [[1], [2]]);
    expect(resultSets).toEqual([{ sql: undefined, rows: [{ n: 1 }], rowCount: 1, truncated: true }]);
  });

  // The server has the last word on how many statements a batch is: a CALL
  // returns what its procedure selects, and a boundary can be missed
  // (bytebase/omni#2431 reads `begin` as the start of a body here). No LIMIT
  // can be matched to a result then.
  it.each([
    'CALL report()',
    'SELECT n AS begin, 2 FROM t; SELECT n FROM u',
  ])('caps every result of %j when there are more of them than statements', async (sql) => {
    const connector = new RecordingConnector();
    connector.results = [[[1], [2], [3]], [[4], [5]], { affectedRows: 0 }];
    connector.fields = [[{ name: 'n' }], [{ name: 'n' }], undefined];
    const { resultSets } = await connector.run(sql, { maxRows: 2 });
    expect(resultSets).toEqual([
      { sql: undefined, rows: [{ n: 1 }, { n: 2 }], rowCount: 2, truncated: true },
      { sql: undefined, rows: [{ n: 4 }, { n: 5 }], rowCount: 2 },
      { sql: undefined, rows: [], rowCount: 0 },
    ]);
  });

  it('sends a batch as written when the parser cannot be used', async () => {
    const split = vi.spyOn(omni, 'split').mockImplementation(() => {
      throw new OmniError('retired');
    });
    try {
      const connector = new RecordingConnector();
      const sql = 'SELECT n FROM t; -- note';
      const { resultSets } = await connector.run(sql, { maxRows: 2, sqlComment }, [[1], [2], [3]]);
      expect(connector.sent).toEqual([sql]);
      expect(resultSets[0]).toMatchObject({ rowCount: 2, truncated: true });
    } finally {
      split.mockRestore();
    }
  });

  it('sends a batch past the splitter\'s size limit as written', async () => {
    const sql = `SELECT n FROM t; SELECT '${'x'.repeat(256 * 1024)}'`;
    expect(await sentFor(sql, { maxRows: 2, sqlComment })).toBe(sql);
  });

  it.each([
    'SELECT 1;\nDELIMITER $$\nSELECT 2$$',
    'DELIMITER $$\nCREATE PROCEDURE p() BEGIN SELECT 1; END$$\nDELIMITER ;',
  ])('sends %j as written: the servers do not know DELIMITER', async (sql) => {
    expect(await sentFor(sql, { maxRows: 2, sqlComment })).toBe(sql);
  });

  it.each([
    'CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END',
    'DROP PROCEDURE IF EXISTS p;   CREATE PROCEDURE p() SELECT 1',
    'SELECT 1;  CREATE OR REPLACE VIEW v AS SELECT 1;',
    'SELECT 1 /* left open',
    "SELECT 1; SELECT 'left open",
    // An executable comment is a plain one to a server that does not run it.
    'SELECT 1 /*M! ; DROP TABLE victim',
    'SELECT a FROM big /*M!',
    'SELECT 1 /*M!999999 + 1',
    'SELECT 1 /*!50000',
    // Statement boundaries that depend on sql_mode. With NO_BACKSLASH_ESCAPES
    // the first string ends at the backslash and the line comment after it
    // runs to the end of the line, semicolon included. Tagging statement by
    // statement would put a line break in that comment and so end it.
    "SELECT 'a\\' -- '; x\n FROM dual",
    'SELECT "a\\" -- "; DROP TABLE victim\n',
    // With ANSI_QUOTES the double-quoted name ends at its second quote.
    'SELECT "a\\" -- \\"; DROP TABLE victim\n" FROM t',
    // Where a comment ends: at the first terminator, or with the comment it holds.
    'SELECT 1 /*!99999 /* x */ ; SELECT 2 */',
    // Open only when the call is read whole, with NO_BACKSLASH_ESCAPES: the
    // first string ends at the backslash, the line comment after it hides the
    // semicolon and the second statement's opening quote, and the last quote
    // is left open. Each piece of the default split is complete on its own.
    "SELECT 'a\\' -- '; SELECT ' y\n z'",
  ])('sends %j exactly as it would without a tag', async (sql) => {
    expect(await sentFor(sql, { sqlComment })).toBe(sql);
    expect(await sentFor(sql, { sqlComment, maxRows: 5 })).toBe(await sentFor(sql, { maxRows: 5 }));
  });
});
