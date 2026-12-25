import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import { startConfigWatcher, applySourceDiff, sourceConfigEquals, selectTools } from "../config-watcher.js";
import type { ConnectorManager } from "../../connectors/manager.js";
import type { SourceConfig, ToolConfig } from "../../types/config.js";

import { resolveTomlConfigPath, loadTomlConfig } from "../../config/toml-loader.js";
import * as registry from "../../tools/registry.js";

vi.mock("fs");
// Only reading the file is mocked; a reload builds each source's connection
// string with the loader's own buildDSNFromSource.
vi.mock("../../config/toml-loader.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/toml-loader.js")>()),
  resolveTomlConfigPath: vi.fn(),
  loadTomlConfig: vi.fn(),
}));

function createMockManager(overrides: Partial<ConnectorManager> = {}) {
  return {
    addSource: vi.fn().mockResolvedValue(undefined),
    removeSource: vi.fn().mockResolvedValue(undefined),
    reorderSources: vi.fn(),
    getAllSourceConfigs: vi.fn().mockReturnValue([]),
    ...overrides,
  } as unknown as ConnectorManager;
}

const dbA = { id: "a", type: "sqlite" as const, dsn: "sqlite:///:memory:" };
const dbB = { id: "b", type: "postgres" as const, dsn: "postgres://localhost/b" };
const changedB = { ...dbB, dsn: "postgres://unreachable/b" };
const toolA = { name: "execute_sql" as const, source: "a" };
const oldToolB = { name: "execute_sql" as const, source: "b", readonly: true };
const newToolB = { ...oldToolB, readonly: false };

describe("sourceConfigEquals", () => {
  it("ignores the read-only marker on an in-memory DuckDB source, so a reload keeps its data", () => {
    const memory: SourceConfig = { id: "m", type: "duckdb", dsn: "duckdb:///:memory:" };
    expect(sourceConfigEquals(memory, { ...memory, tools_read_only: true })).toBe(true);
    const file: SourceConfig = { id: "f", type: "duckdb", dsn: "duckdb:///tmp/x.duckdb" };
    expect(sourceConfigEquals(file, { ...file, tools_read_only: true })).toBe(false);
  });

  it("ignores key order and undefined fields", () => {
    expect(sourceConfigEquals(
      { id: "x", type: "postgres", dsn: "postgres://h/d", lazy: undefined },
      { type: "postgres", id: "x", dsn: "postgres://h/d" },
    )).toBe(true);
  });

  it("detects a changed field", () => {
    expect(sourceConfigEquals(
      { id: "x", type: "postgres", dsn: "postgres://h/d" },
      { id: "x", type: "postgres", dsn: "postgres://h/d", query_timeout: 5 },
    )).toBe(false);
  });

  it("compares session values by value and type, including bigint", () => {
    const source = (x: number | bigint) => ({ id: "x", type: "mysql" as const, session: { x } });
    const big = 9223372036854775807n;
    expect(sourceConfigEquals(source(big), source(big))).toBe(true);
    expect(sourceConfigEquals(source(big), source(big - 1n))).toBe(false);
    expect(sourceConfigEquals(source(5n), source(5))).toBe(false);
  });
});

describe("applySourceDiff", () => {
  it("leaves unchanged sources alone, adds new ones and removes dropped ones", async () => {
    const manager = createMockManager();
    const dbC = { id: "c", type: "mysql" as const, dsn: "mysql://localhost/c" };
    // A bigint session setting cannot go through JSON.stringify, so an
    // unchanged source carrying one must still compare equal, not throw.
    const big = { id: "big", type: "mysql" as const, dsn: "mysql://h/d", session: { max_heap_table_size: 9223372036854775807n } };

    // A reload parses the file afresh, so an unchanged source arrives as an
    // equal but distinct object.
    const { sources: applied, rolledBack } = await applySourceDiff(
      manager,
      [dbA, dbB, big],
      [{ ...dbA }, dbC, { ...big, session: { ...big.session } }]
    );

    expect(manager.removeSource).toHaveBeenCalledExactlyOnceWith("b");
    expect(manager.addSource).toHaveBeenCalledExactlyOnceWith(dbC);
    expect(manager.reorderSources).toHaveBeenCalledWith(["a", "c", "big"]);
    expect(applied).toEqual([dbA, dbC, big]);
    expect(rolledBack.size).toBe(0);
  });

  it("waits for a lazy source's first connection before deciding it has no data", async () => {
    const mem = { id: "m", type: "duckdb" as const, dsn: "duckdb:///:memory:" };
    const marked = { ...mem, tools_read_only: true };
    let pending = true;
    const manager = createMockManager({
      isLazyPending: vi.fn(() => pending),
      settleConnection: vi.fn(async () => {
        pending = false;
      }),
    });

    const { sources: applied } = await applySourceDiff(manager, [mem], [marked]);

    expect(manager.removeSource).not.toHaveBeenCalled();
    expect(applied).toEqual([mem]);
  });

  it("keeps a lazy DuckDB database that connects while another source is being removed", async () => {
    const mem: SourceConfig = { id: "m", type: "duckdb", database: ":memory:", lazy: true };
    const marked = { ...mem, tools_read_only: true };
    let pending = true;
    const manager = createMockManager({
      isLazyPending: vi.fn(() => pending),
      settleConnection: vi.fn(),
      removeSource: vi.fn(async () => { pending = false; }),
    });

    const { sources } = await applySourceDiff(manager, [mem, dbA], [marked]);

    expect(manager.removeSource).toHaveBeenCalledExactlyOnceWith(dbA.id);
    expect(manager.addSource).not.toHaveBeenCalled();
    expect(sources).toEqual([mem]);
  });

  it("only waits for the in-memory marker change and applies it if still lazy", async () => {
    const mem: SourceConfig = { id: "m", type: "duckdb", database: ":memory:", lazy: true };
    const marked = { ...mem, tools_read_only: true };
    const manager = createMockManager({
      isLazyPending: vi.fn(() => true),
      settleConnection: vi.fn(),
    });

    const { sources } = await applySourceDiff(manager, [dbB, mem], [dbB, marked]);

    expect(manager.settleConnection).toHaveBeenCalledExactlyOnceWith(mem.id);
    expect(manager.removeSource).toHaveBeenCalledExactlyOnceWith(mem.id);
    expect(manager.addSource).toHaveBeenCalledExactlyOnceWith(marked);
    expect(sources).toEqual([dbB, marked]);
  });

  it("reconnects only a source whose config changed", async () => {
    const manager = createMockManager();
    const updated = { ...dbB, query_timeout: 10 };

    const { sources: applied } = await applySourceDiff(manager, [dbA, dbB], [dbA, updated]);

    expect(manager.removeSource).toHaveBeenCalledExactlyOnceWith("b");
    expect(manager.addSource).toHaveBeenCalledExactlyOnceWith(updated);
    expect(applied).toEqual([dbA, updated]);
  });

  it("rolls back only the changed source when its new config fails to connect", async () => {
    const manager = createMockManager({
      addSource: vi.fn()
        .mockRejectedValueOnce(new Error("Connection refused"))
        .mockResolvedValueOnce(undefined),
    });

    const { sources: applied, rolledBack } = await applySourceDiff(manager, [dbA, dbB], [dbA, changedB]);

    expect(manager.removeSource).toHaveBeenCalledTimes(1);
    expect(manager.addSource).toHaveBeenNthCalledWith(1, changedB);
    expect(manager.addSource).toHaveBeenNthCalledWith(2, dbB);
    expect(applied).toEqual([dbA, dbB]);
    expect([...rolledBack]).toEqual(["b"]);
  });

  it("skips a new source that fails to connect and keeps the rest", async () => {
    const manager = createMockManager({
      addSource: vi.fn().mockRejectedValue(new Error("Connection refused")),
    });

    const { sources: applied, rolledBack } = await applySourceDiff(manager, [dbA], [dbA, dbB]);

    expect(manager.removeSource).not.toHaveBeenCalled();
    expect(applied).toEqual([dbA]);
    expect(rolledBack.size).toBe(0);
  });

  it("reorders sources so the file's first entry stays the default", async () => {
    const manager = createMockManager();

    const { sources: applied } = await applySourceDiff(manager, [dbA, dbB], [dbB, dbA]);

    expect(manager.removeSource).not.toHaveBeenCalled();
    expect(manager.addSource).not.toHaveBeenCalled();
    expect(manager.reorderSources).toHaveBeenCalledWith(["b", "a"]);
    expect(applied).toEqual([dbB, dbA]);
  });
});

describe("selectTools", () => {
  const toolC = { name: "execute_sql" as const, source: "c" };

  it("uses the new file's tools for live sources and drops tools of sources that are not live", () => {
    expect(selectTools([dbA], new Set(), [toolA, newToolB], [toolA, oldToolB])).toEqual([toolA]);
  });

  it("keeps the previous tools for a source that was rolled back", () => {
    expect(selectTools([dbA, dbB], new Set(["b"]), [toolA, newToolB], [toolA, oldToolB]))
      .toEqual([toolA, oldToolB]);
  });

  it("applies new tools to an unchanged source", () => {
    expect(selectTools([dbA, dbB], new Set(), [toolA, newToolB], [toolA, oldToolB]))
      .toEqual([toolA, newToolB]);
  });

  it("drops a rolled-back source's new tools even when it had none before", () => {
    expect(selectTools([dbB], new Set(["b"]), [newToolB, toolC], [])).toEqual([]);
  });

  it("returns undefined when neither config declares tools", () => {
    expect(selectTools([dbA], new Set(), undefined, undefined)).toBeUndefined();
  });
});

describe("startConfigWatcher", () => {
  const filename = "dbhub.toml";
  const configPath = `/path/to/${filename}`;
  const watcher = { on: vi.fn(), close: vi.fn(), unref: vi.fn() };
  let manager: ConnectorManager;
  let notify: fs.WatchListener<string>;

  function start(sources: SourceConfig[] = [], initialTools?: ToolConfig[]) {
    vi.mocked(manager.getAllSourceConfigs).mockReturnValue(sources);
    return startConfigWatcher({ connectorManager: manager, initialTools });
  }

  function setConfig(sources: SourceConfig[], tools: ToolConfig[] = []) {
    vi.mocked(loadTomlConfig).mockReturnValue({ sources, tools, source: filename });
  }

  async function triggerReload(event: fs.WatchEventType = "change", name = filename) {
    notify(event, name);
    await vi.advanceTimersByTimeAsync(500);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.spyOn(registry, "initializeToolRegistry");
    manager = createMockManager();
    vi.mocked(resolveTomlConfigPath).mockReturnValue(configPath);
    vi.mocked(fs.lstatSync).mockReturnValue({ isSymbolicLink: () => false } as fs.Stats);
    vi.mocked(fs.watch).mockImplementation((_path, callback) => {
      notify = callback!;
      return watcher as unknown as fs.FSWatcher;
    });
    setConfig([dbA]);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("skips watching without a TOML config", () => {
    vi.mocked(resolveTomlConfigPath).mockReturnValue(null);
    expect(start()).toBeNull();
    expect(fs.watch).not.toHaveBeenCalled();
  });

  it("watches only the config entry until cleanup", async () => {
    const stop = start()!;
    if (process.platform === "darwin") {
      expect(fs.watch).toHaveBeenCalledWith("/path/to", expect.any(Function));
      await triggerReload("rename", "dbhub.toml.tmp");
      expect(loadTomlConfig).not.toHaveBeenCalled();
    } else {
      expect(fs.watch).toHaveBeenCalledWith(configPath, expect.any(Function));
    }
    expect(watcher.unref).toHaveBeenCalled();
    expect(watcher.close).not.toHaveBeenCalled();
    stop();
    expect(watcher.close).toHaveBeenCalled();
  });

  it("follows a symlink to observe edits to its target", () => {
    vi.mocked(fs.lstatSync).mockReturnValue({ isSymbolicLink: () => true } as fs.Stats);
    const stop = start()!;
    expect(fs.watch).toHaveBeenCalledWith(configPath, expect.any(Function));
    stop();
  });

  it("keeps watching after a rename and a subsequent edit", async () => {
    start();
    await triggerReload("rename");
    expect(watcher.close).toHaveBeenCalledTimes(1);
    expect(fs.watch).toHaveBeenCalledTimes(2);
    expect(loadTomlConfig).toHaveBeenCalledTimes(1);

    await triggerReload();
    expect(fs.watch).toHaveBeenCalledTimes(3);
    expect(loadTomlConfig).toHaveBeenCalledTimes(2);
  });

  it("waits for the replacement file before reloading", async () => {
    vi.mocked(fs.lstatSync).mockReturnValue({ isSymbolicLink: () => true } as fs.Stats);
    start();
    vi.mocked(fs.watch).mockImplementationOnce(() => {
      throw Object.assign(new Error("File missing"), { code: "ENOENT" });
    });

    await triggerReload("rename");
    expect(loadTomlConfig).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(loadTomlConfig).toHaveBeenCalledTimes(1);
  });

  it("does not reopen a stopped watcher when a pending reload finishes", async () => {
    vi.mocked(manager.addSource).mockImplementation(() => new Promise((resolve) => setTimeout(resolve, 750)));
    const stop = start()!;
    await triggerReload();
    await triggerReload(); // Queued behind the in-flight addSource.
    stop();
    vi.mocked(fs.watch).mockClear();
    await vi.advanceTimersByTimeAsync(1000);

    expect(fs.watch).not.toHaveBeenCalled();
    expect(loadTomlConfig).toHaveBeenCalledTimes(1);
  });

  it("applies the diff and rebuilds the registry once after a burst of changes", async () => {
    start([dbA]);
    setConfig([dbA, dbB], [oldToolB]);
    notify("change", filename);
    await vi.advanceTimersByTimeAsync(300);
    notify("change", filename);
    await vi.advanceTimersByTimeAsync(499);
    expect(loadTomlConfig).not.toHaveBeenCalled();
    expect(manager.addSource).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(loadTomlConfig).toHaveBeenCalledTimes(1);
    expect(manager.removeSource).not.toHaveBeenCalled();
    expect(manager.addSource).toHaveBeenCalledExactlyOnceWith(dbB);
    expect(registry.initializeToolRegistry).toHaveBeenCalledExactlyOnceWith({ sources: [dbA, dbB], tools: [oldToolB] });
  });

  it("diffs successive reloads against the last applied config", async () => {
    start([dbA]);
    setConfig([dbA, dbB]);
    await triggerReload();
    setConfig([dbB]);
    await triggerReload();

    expect(manager.addSource).toHaveBeenCalledExactlyOnceWith(dbB);
    expect(manager.removeSource).toHaveBeenCalledExactlyOnceWith("a");
  });

  it("drops tools for a new source that failed to connect", async () => {
    start([dbA]);
    setConfig([dbA, dbB], [toolA, oldToolB]);
    vi.mocked(manager.addSource).mockRejectedValueOnce(new Error("Connection refused"));
    await triggerReload();
    expect(registry.initializeToolRegistry).toHaveBeenCalledWith({ sources: [dbA], tools: [toolA] });
  });

  it("keeps a rolled-back source's previous tools", async () => {
    start([dbA, dbB], [oldToolB]);
    setConfig([dbA, changedB], [newToolB]);
    vi.mocked(manager.addSource).mockRejectedValueOnce(new Error("Connection refused"));
    await triggerReload();
    expect(registry.initializeToolRegistry).toHaveBeenCalledWith({ sources: [dbA, dbB], tools: [oldToolB] });
  });

  it("takes a rolled-back source offline if its previous tools conflict with the new file", async () => {
    const oldTool = { name: "report", source: "b", description: "x", statement: "SELECT 1" };
    const newTool = { ...oldTool, source: "a", statement: "SELECT 2" };
    start([dbA, dbB], [oldTool]);
    setConfig([dbA, changedB], [newTool]);
    vi.mocked(manager.addSource).mockRejectedValueOnce(new Error("Connection refused"));
    await triggerReload();

    expect(registry.initializeToolRegistry).toHaveBeenNthCalledWith(1, { sources: [dbA, dbB], tools: [newTool, oldTool] });
    expect(manager.removeSource).toHaveBeenLastCalledWith("b");
    expect(registry.initializeToolRegistry).toHaveBeenNthCalledWith(2, { sources: [dbA], tools: [newTool] });

    // Only a remained live, so the next reload must add b again.
    setConfig([dbA, dbB]);
    await triggerReload();
    expect(manager.addSource).toHaveBeenLastCalledWith(dbB);
  });

  it.each<[string, typeof loadTomlConfig]>([
    ["invalid TOML", () => { throw new Error("Invalid TOML"); }],
    ["a missing config", () => null],
  ])("keeps connections and tools on %s", async (_reason, load) => {
    start([dbA]);
    vi.mocked(loadTomlConfig).mockImplementationOnce(load);
    await triggerReload();
    expect(manager.removeSource).not.toHaveBeenCalled();
    expect(manager.addSource).not.toHaveBeenCalled();
    expect(registry.initializeToolRegistry).not.toHaveBeenCalled();
  });

  it("validates custom tools against the incoming source before it connects", async () => {
    const tool = { name: "report", source: "b", description: "Report", statement: "SELECT 1" };
    start([dbA]);
    setConfig([dbA, dbB], [tool]);
    await triggerReload();
    expect(manager.addSource).toHaveBeenCalledExactlyOnceWith(dbB);
    expect(registry.getToolRegistry().getEnabledToolConfigs("b")).toEqual([tool]);
  });

  it("rejects invalid custom tool parameters before changing any connections", async () => {
    start([dbA]);
    setConfig([dbB], [{ name: "report", source: "b", description: "Report", statement: "SELECT $1" }]);
    await triggerReload();
    expect(manager.addSource).not.toHaveBeenCalled();
    expect(manager.removeSource).not.toHaveBeenCalled();
    expect(registry.initializeToolRegistry).not.toHaveBeenCalled();
  });

  // Each of these passed the loader and the registry, and failed only when
  // the tools were registered for a client.
  it.each<[string, SourceConfig[], ToolConfig[]]>([
    ["source ids that normalize to one tool name", [{ ...dbA, id: "sales-eu" }, { ...dbA, id: "sales_eu" }], []],
    [
      "a tool name the SDK cannot register",
      [dbB],
      [{ name: "constructor", source: "b", description: "Report", statement: "SELECT 1" }],
    ],
    ["a source with no way to connect", [{ id: "m", type: "mysql", host: "localhost", database: "app", user: "root" }], []],
  ])("rejects %s before changing any connections", async (_reason, sources, tools) => {
    start([dbA]);
    setConfig(sources, tools);
    await triggerReload();
    expect(manager.addSource).not.toHaveBeenCalled();
    expect(manager.removeSource).not.toHaveBeenCalled();
    expect(registry.initializeToolRegistry).not.toHaveBeenCalled();
  });
});
