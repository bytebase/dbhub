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
