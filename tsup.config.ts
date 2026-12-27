import { defineConfig } from 'tsup';
import fs from 'fs';
import path from 'path';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  target: 'node22', // Matches package.json; supports WASM initialization via top-level await.
  dts: true,
  clean: true,
  outDir: 'dist',
  // Keep the `node:` protocol on builtin imports. tsup strips it by default
  // (removeNodeProtocol), which rewrites `node:sqlite` to `sqlite` — and the
  // bare `sqlite` specifier is not a resolvable Node builtin, so the SQLite
  // connector would fail to load at runtime.
  removeNodeProtocol: false,
  // Optional runtime-loaded dependencies (database drivers and cloud auth
  // packages) are declared as optionalDependencies and loaded via dynamic
  // import(). Database drivers must be external so tsup does not bundle their
  // CJS code into ESM chunks (which causes "Dynamic require of X is not
  // supported"). Cloud auth packages are externalized to keep their large
  // dependency trees out of the bundle.
  external: [
    'libpg-query', // Preserve the WASM loader and its adjacent binary.
    'pg',
    'mysql2',
    'mariadb',
    'mssql',
    'oracledb',
    '@clickhouse/client',
    '@duckdb/node-api', // Native addon (platform-specific binary package).
    'mongodb',
    '@redis/client',
    '@aws-sdk/credential-providers',
    '@aws-sdk/rds-signer',
    '@azure/identity',
  ],
  async onSuccess() {
    // tsup cleans dist before each build. Ship the parser with every server.
    fs.mkdirSync('dist/omni', { recursive: true });
    for (const file of ['adapter.wasm', 'wasm_exec.cjs', 'NOTICES']) {
      fs.copyFileSync(path.join('omni/build', file), path.join('dist/omni', file));
    }

    // Create target directory
    const targetDir = path.join('dist', 'demo', 'employee-sqlite');
    fs.mkdirSync(targetDir, { recursive: true });

    // Copy all SQL files from demo/employee-sqlite to dist/demo/employee-sqlite
    const sourceDir = path.join('demo', 'employee-sqlite');
    const files = fs.readdirSync(sourceDir);

    for (const file of files) {
      if (file.endsWith('.sql')) {
        const sourcePath = path.join(sourceDir, file);
        const targetPath = path.join(targetDir, file);
        fs.copyFileSync(sourcePath, targetPath);
        console.log(`Copied ${sourcePath} to ${targetPath}`);
      }
    }
  },
});
