# DBHub's bundled Omni parser

DBHub loads this Go WebAssembly adapter on the first MySQL or MariaDB
source. Omni supplies statement boundaries (`splitSQL`), quote, comment
and parameter ranges (`lexSQL`), and AST facts with an optional row-limit rewrite
(`inspectSQL`). DBHub applies its access rules to those facts. It compares
Omni's readings under `ANSI_QUOTES` and `NO_BACKSLASH_ESCAPES` because a
pooled connection's settings can change, even within a batch. If boundaries
disagree, read-only calls fail closed. Writable calls send the original
text and cap returned rows locally.

The parser ships with DBHub even with `--omit=optional`.
No Go installation or separate parser package is needed at runtime.

## Development

`pnpm test`, `pnpm test:unit`, `pnpm test:integration`, `pnpm test:watch`
and the backend build prepare the parser automatically. For direct use
with `pnpm dev` or Vitest, run `pnpm build:omni` once from the repo root.

With no local Go toolchain, `pnpm test:unit` and `pnpm test:watch` fetch
the matching ZIP from the public `omni-assets` prerelease. The first run
needs network access. No GitHub credentials are required. The downloader
checks the source fingerprint and archive SHA-256 against
[prebuilt.json](prebuilt.json) before unpacking. A checksum mismatch
stops the run.

If the adapter changed or its archive hasn't been published, use Go or
Docker BuildKit to compile it locally. Full builds and integration tests
use these same tools when the cache is empty. The [Dockerfile](../Dockerfile)
can export just the parser files. CI builds the parser from source.

The build writes `adapter.wasm`, `wasm_exec.cjs` and `NOTICES` to the
ignored `omni/build/` directory. The server build copies these files to
`dist/omni/` for npm, Docker and the MCP Bundle. Never commit them.
The cache key covers the adapter sources, module files and build script.
With a matching cache, unit tests can run without Go, Docker or a download.
Integration tests still use Docker for databases.

## Upgrading Omni

1. Update the Go module pin and checksums. If the Go version changes,
   update the [Docker builder](../Dockerfile) to match.
2. Review the upstream diff for changes to recursion, read effects and
   traversal. Inspect the manifest diff from
   `UPDATE_MANIFEST=1 go test -run TestManifest` in this directory. Both
   dialects use `ParseOptions.MaxNestingDepth` for inspection and rewriting.
3. Run `pnpm build:omni` from the root, then `go test -v ./...` and
   `sh verify.sh` here. The latter checks the shipping 128 limit and a
   temporary test build with twice the limit in fresh Node processes.
   Run `pnpm test:unit` from the root. The regression check measures the
   adapter compressed with gzip level 6 to track its download cost. Review
   changes to the packed size and notices.
4. From the repo root, run `node omni/prebuilt.mjs --update` with the
   pinned Go version and commit the updated `omni/prebuilt.json`. The
   [Omni workflow](../.github/workflows/omni.yml) rebuilds and checks the
   archive on pull requests. A push to main with parser changes uploads
   it under its checksum. The workflow also supports manual dispatch on
   main to retry the upload. Keep earlier files for older checkouts.
