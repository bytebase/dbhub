/**
 * Keeps bearer tokens out of configuration errors.
 *
 * An error about the access sections quotes what the file says: the member
 * that is not a principal, the tool its source does not have. A token can end
 * up in any of those places. `members = ["${ALICE_TOKEN}"]`, written where
 * `"alice"` was meant, is a reference whose value is Alice's token, and a
 * rejected reload leaves that token working. So a value is quoted through
 * this, which gives its place in the file instead when the value has a token
 * in it.
 *
 * It checks for a token anywhere in the value, not for equality, so
 * `group:<token>` is caught too. The cost is that a very short token (`dev`)
 * also withholds unrelated values that happen to contain it. The message is
 * then less specific, and still says where to look.
 */
export class TokenGuard {
  private readonly tokens: string[];

  /** @param tokens every bearer token DBHub accepts or is about to: the file's principals', and the operator's. */
  constructor(tokens: Iterable<unknown>) {
    this.tokens = [...new Set([...tokens].filter((token): token is string => typeof token === "string" && token !== ""))];
  }

  /** True when printing `value` would print a token. */
  holds(value: string): boolean {
    return this.tokens.some((token) => value.includes(token));
  }

  /** True when `value` is itself a token. */
  isToken(value: string): boolean {
    return this.tokens.includes(value);
  }

  /**
   * How a message refers to the entry at `index` of a list: `member 'bob'`,
   * or `member 2 (not shown: it contains a bearer token)`.
   */
  entry(kind: string, value: string, index: number): string {
    return this.holds(value) ? `${kind} ${index + 1} ${NOT_SHOWN}` : `${kind} '${value}'`;
  }

  /** `'value'`, or undefined when it must not be printed. */
  quote(value: unknown): string | undefined {
    return typeof value === "string" && value !== "" && !this.holds(value) ? `'${value}'` : undefined;
  }
}

export const NOT_SHOWN = "(not shown: it contains a bearer token)";
