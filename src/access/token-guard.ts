/**
 * Tells whether a name the file gives a principal or a group has a bearer
 * token in it.
 *
 * An ID is printed: in the startup summary, in errors, in whatever records
 * who called. `id = "bot-${ALICE_TOKEN}"` would put Alice's token in all of
 * them, so an ID is refused when it has in it a token the file or the
 * operator defines.
 *
 * It looks for a token anywhere in the value, not for equality. The cost is
 * that a very short token (`dev`) also refuses IDs that happen to contain it,
 * with a message that says so.
 *
 * This is all it can check, because these are the only tokens whose text
 * DBHub has. A token the running configuration accepts and the file no longer
 * defines is known by its digest alone. That is why an error never quotes a
 * reference that matches nothing: see validateAccessConfig.
 */
export class TokenGuard {
  private readonly tokens: string[];

  /** @param tokens every bearer token DBHub is about to accept: the file's principals', and the operator's. */
  constructor(tokens: Iterable<unknown>) {
    this.tokens = [...new Set([...tokens].filter((token): token is string => typeof token === "string" && token !== ""))];
  }

  /** True when printing `value` would print a token. */
  holds(value: string): boolean {
    return this.tokens.some((token) => value.includes(token));
  }
}
