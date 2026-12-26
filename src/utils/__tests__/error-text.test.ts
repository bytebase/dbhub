import { describe, expect, it } from "vitest";

import { errorLine, errorText, fatalErrorText } from "../error-text.js";

describe("errorText", () => {
  it("is the message of an error", () => {
    expect(errorText(new Error('password authentication failed for user "u"'))).toBe(
      'password authentication failed for user "u"'
    );
  });

  it("is the text of a value that is not an error", () => {
    expect(errorText("refused")).toBe("refused");
    expect(errorText(undefined)).toBe("undefined");
  });

  // What Node reports for a host that refuses on every address it resolves to.
  it("names the errors inside an AggregateError that has no message of its own", () => {
    const refused = new AggregateError([
      new Error("connect ECONNREFUSED ::1:5432"),
      new Error("connect ECONNREFUSED 127.0.0.1:5432"),
    ]);

    expect(errorText(refused)).toBe("connect ECONNREFUSED ::1:5432; connect ECONNREFUSED 127.0.0.1:5432");
  });

  it("says each inner message once", () => {
    const refused = new AggregateError([new Error("timed out"), new Error("timed out")]);

    expect(errorText(refused)).toBe("timed out");
  });

  it("falls back to the error code, then to the error's name", () => {
    expect(errorText(Object.assign(new Error(""), { code: "ECONNRESET" }))).toBe("ECONNRESET");
    expect(errorText(new RangeError(""))).toBe("RangeError");
  });

  // Drivers number their errors. The fallback must still be text, or the
  // caller formatting it for a log line throws in place of the real error.
  it("gives a numeric error code as text", () => {
    const numbered = Object.assign(new Error(""), { code: 18 });

    expect(errorText(numbered)).toBe("18");
    expect(errorLine(numbered)).toBe("18");
  });

  describe("an error that wraps its cause", () => {
    // What the mariadb pool rejects with when nothing listens on the port:
    // the message is about the pool, and only the cause says why.
    const poolTimeout = (): Error =>
      Object.assign(
        new Error(
          "(conn:-1, no: 45028, SQLState: HY000) pool timeout: failed to retrieve a connection from pool after 10002ms\n" +
            "    (pool connections: active=0 idle=0 limit=10)",
          { cause: Object.assign(new Error("connect ECONNREFUSED ::1:3306"), { code: "ECONNREFUSED" }) }
        ),
        { code: "ER_GET_CONNECTION_TIMEOUT", errno: 45028 }
      );

    it("says what the cause said", () => {
      expect(errorLine(poolTimeout())).toBe(
        "(conn:-1, no: 45028, SQLState: HY000) pool timeout: failed to retrieve a connection from pool after 10002ms " +
          "(pool connections: active=0 idle=0 limit=10) (cause: connect ECONNREFUSED ::1:3306)"
      );
    });

    it("does not repeat a cause the message already quotes", () => {
      const cause = new Error("ORA-01017: invalid username/password");
      const wrapped = new Error(`Failed to connect to Oracle: ${cause.message}`, { cause });

      expect(errorText(wrapped)).toBe("Failed to connect to Oracle: ORA-01017: invalid username/password");
    });

    // The MongoDB driver's shape for a refused localhost: the message joins
    // the addresses with a comma, and the cause is Node's AggregateError.
    it("does not repeat the errors inside a cause that the message already lists", () => {
      const cause = new AggregateError([
        new Error("connect ECONNREFUSED ::1:27017"),
        new Error("connect ECONNREFUSED 127.0.0.1:27017"),
      ]);
      const wrapped = new Error("connect ECONNREFUSED ::1:27017, connect ECONNREFUSED 127.0.0.1:27017", { cause });

      expect(errorText(wrapped)).toBe("connect ECONNREFUSED ::1:27017, connect ECONNREFUSED 127.0.0.1:27017");
    });

    it("follows a chain of causes, each said once", () => {
      const root = new Error("connect ECONNREFUSED 10.0.0.5:3306");
      const middle = new Error("Error during pool initialization", { cause: root });
      const top = new Error("pool timeout", { cause: middle });

      expect(errorText(top)).toBe(
        "pool timeout (cause: Error during pool initialization; connect ECONNREFUSED 10.0.0.5:3306)"
      );
    });

    it("stops at a cause that leads back to the error", () => {
      const first = new Error("first");
      const second = new Error("second", { cause: first });
      first.cause = second;

      expect(errorText(first)).toBe("first (cause: second)");
    });

    it("leaves out a cause that is not an error", () => {
      expect(errorText(new Error("refused", { cause: { code: 18 } }))).toBe("refused");
    });
  });

  it("does not throw for a value it cannot describe", () => {
    const hostile = new Error("unused");
    Object.defineProperty(hostile, "message", {
      get: () => {
        throw new Error("no message for you");
      },
    });

    expect(errorText(hostile)).toBe("an error that could not be described");
    expect(errorText(Object.create(null))).toBe("an error that could not be described");
  });
});

describe("errorLine", () => {
  it("puts a message of several lines on one", () => {
    expect(errorLine(new Error("Invalid TOML document:\n\n  3 | id = \n      ^"))).toBe("Invalid TOML document: 3 | id = ^");
  });
});

describe("fatalErrorText", () => {
  it("is the message alone for a wrong setting or a database that cannot be reached", () => {
    const refused = Object.assign(new Error('password authentication failed for user "u"'), {
      code: "28P01",
      severity: "FATAL",
      routine: "auth_failed",
    });

    expect(fatalErrorText(refused)).toBe('password authentication failed for user "u"');
  });

  it("keeps the lines of a message that has several", () => {
    const message = "Failed to load TOML configuration from dbhub.toml:\n  3 | id = ";

    expect(fatalErrorText(new Error(message))).toBe(message);
  });

  it.each([TypeError, ReferenceError, RangeError])("keeps the stack of a %o, which is a bug", (Bug) => {
    const bug = new Bug("Cannot read properties of undefined (reading 'id')");

    const text = fatalErrorText(bug);

    expect(text).toContain("Cannot read properties of undefined (reading 'id')");
    expect(text).toContain("error-text.test.ts");
  });
});
