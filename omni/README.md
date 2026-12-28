# DBHub's bundled Omni parser

DBHub loads this Go WebAssembly adapter on the first MySQL or MariaDB
source. The adapter returns statement facts (`inspectSQL`) and where the
statements of a batch start and end (`splitSQL`). TypeScript owns the access
policy and what is sent to the database. Users get the parser in DBHub, including with `--omit=optional`.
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
   private `maxNestingDepth` symbols must still be Go ints with default
   value 10000.
3. Run `pnpm build:omni` from the root, then `go test -v ./...` and
   `sh verify.sh` here. The latter checks the shipping 128 limit and a
   temporary test build with twice the limit in fresh Node processes.
   Run `pnpm test:unit` from the root and check the packed size and notices.
4. From the repo root, run `node omni/prebuilt.mjs --update` with the
   pinned Go version and commit the updated `omni/prebuilt.json`. The
   [Omni workflow](../.github/workflows/omni.yml) rebuilds and checks the
   archive on pull requests. A push to main with parser changes uploads
   it under its checksum. The workflow also supports manual dispatch on
   main to retry the upload. Keep earlier files for older checkouts.
