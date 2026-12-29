import { describe, expect, it } from "vitest";
import { errorLine, errorText, fatalErrorText } from "../error-text.js";

describe("error text", () => {
  it.each<[unknown, string]>([
    [new Error("login failed"), "login failed"],
    ["refused", "refused"],
    [undefined, "undefined"],
    [Object.assign(new Error(), { code: "ECONNRESET" }), "ECONNRESET"],
    [Object.assign(new Error(), { code: 18 }), "18"],
    [new RangeError(), "RangeError"],
    [new Error("refused", { cause: { code: 18 } }), "refused"],
  ])("uses the message, code or name (%s)", (error, expected) => {
    expect(errorText(error)).toBe(expected);
    expect(errorLine(error)).toBe(expected);
  });

  it("lists each refused address once, including when the driver already quotes some", () => {
    const ipv6 = "connect ECONNREFUSED ::1:5432";
    const ipv4 = "connect ECONNREFUSED 127.0.0.1:5432";
    const cause = new AggregateError([new Error(ipv6), new Error(ipv4), new Error(ipv6)]);
    expect(errorText(cause)).toBe(`${ipv6}; ${ipv4}`);
    expect(errorText(new Error(`${ipv6}, ${ipv4}`, { cause }))).toBe(`${ipv6}, ${ipv4}`);
    expect(errorText(new Error(`failed: ${ipv6}`, { cause }))).toBe(
      `failed: ${ipv6} (cause: ${ipv4})`
    );
  });

  it("keeps new information from up to three causes and stops on cycles", () => {
    const root = new Error("refused");
    const middle = new Error("connect refused", { cause: root });
    const top = new Error("pool timeout", { cause: middle });
    expect(errorText(top)).toBe("pool timeout (cause: connect refused)");
    root.cause = top;
    expect(errorText(root)).toBe("refused (cause: pool timeout; connect refused)");
    const chain = ["four", "three", "two", "one", "top"].reduce<Error | undefined>(
      (cause, message) => new Error(message, { cause }),
      undefined
    );
    expect(errorText(chain)).toBe("top (cause: one; two; three)");
  });

  it("flattens messages for connection logs and keeps line breaks for startup failures", () => {
    const message = "pool timeout\n\n    (pool connections: active=0 idle=0 limit=10)";
    const error = Object.assign(
      new Error(message, { cause: new Error("connect ECONNREFUSED ::1:3306") }),
      {
        code: "ER_GET_CONNECTION_TIMEOUT",
        sql: "sensitive driver field",
      }
    );
    expect(errorLine(error)).toBe(
      "pool timeout (pool connections: active=0 idle=0 limit=10) (cause: connect ECONNREFUSED ::1:3306)"
    );
    expect(fatalErrorText(error)).toBe(`${message} (cause: connect ECONNREFUSED ::1:3306)`);
  });

  it.each([TypeError, ReferenceError, RangeError])(
    "keeps the stack of a %o only for a fatal error",
    (Bug) => {
      const error = new Bug("bug");
      expect(fatalErrorText(error)).toBe(error.stack);
      expect(errorLine(error)).toBe("bug");
    }
  );

  it("has a fallback for unreadable messages and values", () => {
    const hostile = Object.defineProperty(new Error(), "message", {
      get() {
        throw new Error("unreadable");
      },
    });
    for (const value of [hostile, Object.create(null)]) {
      expect(errorText(value)).toBe("an error that could not be described");
    }
  });
});
