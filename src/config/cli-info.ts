/**
 * `--version`: answered before any connector loads or any configuration is
 * read, so it works without a DSN and prints nothing else.
 */

/**
 * What to print for an informational flag, or null when there is none and the
 * server should start.
 */
export function cliInfoOutput(args: readonly string[], version: string): string | null {
  if (args.includes("--version") || args.includes("-v")) {
    return `${version}\n`;
  }
  return null;
}
