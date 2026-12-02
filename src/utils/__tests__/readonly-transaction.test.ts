import { describe, it, expect } from "vitest";
import { CLIENT_QUERY_TIMEOUT_CODE } from "../query-timeout.js";
import {
  detectReadOnlyBackstop,
  noBackstopWarning,
  readOnlyFlagQuery,
  readOnlyClose,
  READ_ONLY_OPEN,
  withReadOnlyTransaction,
  type ReadOnlyBackstop,
} from "../readonly-transaction.js";

describe("detectReadOnlyBackstop", () => {
  it.each([
    ["8.0.36", "transaction_read_only"],
    ["8.4.0", "transaction_read_only"],
    ["5.7.44-log", "transaction_read_only"],
    ["5.7.20", "transaction_read_only"],
    // transaction_read_only arrived in 5.7.20; older servers only have tx_read_only.
    ["5.7.19-log", "tx_read_only"],
    ["5.6.51", "tx_read_only"],
    // MariaDB kept tx_read_only (11.1 only added the new name as an alias).
    ["10.11.8-MariaDB-ubu2204", "tx_read_only"],
    ["11.4.2-MariaDB-ubu2404", "tx_read_only"],
  ])("picks the session variable for %s", (version, variable) => {
    expect(detectReadOnlyBackstop(version)).toEqual({ kind: "session", variable });
  });

  it("falls back to a rolled-back plain transaction on TiDB", () => {
    expect(detectReadOnlyBackstop("8.0.11-TiDB-v7.5.0")).toEqual({ kind: "rollback" });
  });

  it("drops the backstop only on a positive Apache Doris match", () => {
    // Doris reports a stock-looking VERSION(); @@version_comment identifies it.
    expect(detectReadOnlyBackstop("5.7.99", "Doris version doris-4.0.8-rc01")).toEqual({
      kind: "none",
    });
  });

  it.each([undefined, null, "", "MySQL Community Server - GPL", 42])(
    "keeps the transactional backstop when @@version_comment is %j",
    (comment) => {
      expect(detectReadOnlyBackstop("5.7.99", comment)).toEqual({
        kind: "session",
        variable: "transaction_read_only",
      });
    }
  );

  it("assumes a current MySQL when the version is unreadable", () => {
    expect(detectReadOnlyBackstop(undefined)).toEqual({
      kind: "session",
      variable: "transaction_read_only",
    });
  });
});

describe("noBackstopWarning", () => {
  it("names the MySQL source, the only connector that detects Doris", () => {
    expect(noBackstopWarning("analytics")).toContain('MySQL source "analytics": Apache Doris detected');
  });
});

describe("read-only guard statements", () => {
  it("reads the flag, raises it with the transaction, and restores it as a literal", () => {
    expect(readOnlyFlagQuery("tx_read_only")).toBe("SELECT @@session.tx_read_only AS ro");
    expect(READ_ONLY_OPEN).toBe("SET SESSION TRANSACTION READ ONLY; START TRANSACTION READ ONLY");
    // The restore carries the value DBHub read, not a server-side variable the
    // executed SQL could have overwritten.
    expect(readOnlyClose("tx_read_only", "ROLLBACK", 1)).toBe("ROLLBACK; SET SESSION tx_read_only = 1");
    expect(readOnlyClose("transaction_read_only", "COMMIT", 0)).toBe(
      "COMMIT; SET SESSION transaction_read_only = 0"
    );
  });
});

describe("withReadOnlyTransaction without the backstop", () => {
  const recordingConnection = (rejectWith?: Error) => {
    const sent: string[] = [];
    const conn = {
      query: async (sql: string) => {
        sent.push(sql);
        if (rejectWith) throw rejectWith;
      },
    };
    return { sent, conn };
  };

  const session: ReadOnlyBackstop = { kind: "session", variable: "transaction_read_only" };

  describe.each([
    ["a writable execution", false, session],
    ["a read-only execution on a server with no backstop", true, { kind: "none" } as const],
  ])("for %s", (_label, readonly, backstop) => {
    it("rolls back whatever a failed batch left open, then rethrows", async () => {
      const { sent, conn } = recordingConnection();
      const failure = new Error("Table 'app.no_such_table' doesn't exist");

      await expect(
        withReadOnlyTransaction(conn, readonly, backstop, async () => {
          throw failure;
        })
      ).rejects.toBe(failure);

      expect(sent).toEqual(["ROLLBACK"]);
    });

    it("sends nothing of its own when the batch succeeds", async () => {
      const { sent, conn } = recordingConnection();

      await expect(withReadOnlyTransaction(conn, readonly, backstop, async () => "rows")).resolves.toBe("rows");

      expect(sent).toEqual([]);
    });

    it("skips the rollback after a client-side timeout, whose connection is discarded", async () => {
      const { sent, conn } = recordingConnection();
      const timeout = Object.assign(new Error("Query timed out"), { code: CLIENT_QUERY_TIMEOUT_CODE });

      await expect(
        withReadOnlyTransaction(conn, readonly, backstop, async () => {
          throw timeout;
        })
      ).rejects.toBe(timeout);

      expect(sent).toEqual([]);
    });

    it("keeps the original error when the rollback itself fails", async () => {
      const { conn } = recordingConnection(new Error("Lost connection"));
      const failure = new Error("Duplicate entry '1' for key 'PRIMARY'");

      await expect(
        withReadOnlyTransaction(conn, readonly, backstop, async () => {
          throw failure;
        })
      ).rejects.toBe(failure);
    });
  });
});
