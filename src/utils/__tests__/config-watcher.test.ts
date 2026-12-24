import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import { startConfigWatcher, applySourceDiff, sourceConfigEquals, selectTools } from "../config-watcher.js";
import type { ConnectorManager } from "../../connectors/manager.js";
import type { SourceConfig } from "../../types/config.js";

// Mock dependencies
vi.mock("fs");
vi.mock("../../config/toml-loader.js", () => ({
  resolveTomlConfigPath: vi.fn(),
  loadTomlConfig: vi.fn(),
}));
vi.mock("../../tools/registry.js", () => ({
  initializeToolRegistry: vi.fn(),
  ToolRegistry: vi.fn(),
}));

import { resolveTomlConfigPath, loadTomlConfig } from "../../config/toml-loader.js";
import { initializeToolRegistry, ToolRegistry } from "../../tools/registry.js";

function createMockManager(overrides: Partial<Record<string, any>> = {}) {
  return {
    addSource: vi.fn().mockResolvedValue(undefined),
    removeSource: vi.fn().mockResolvedValue(undefined),
    reorderSources: vi.fn(),
    getAllSourceConfigs: vi.fn().mockReturnValue([]),
    ...overrides,
  } as unknown as ConnectorManager;
}

function createOptions(connectorManager: ConnectorManager, initialTools?: any[]) {
  return { connectorManager, initialTools };
}

const dbA = { id: "a", type: "sqlite" as const, dsn: "sqlite:///:memory:" };
const dbB = { id: "b", type: "postgres" as const, dsn: "postgres://localhost/b" };

describe("sourceConfigEquals", () => {
  it("ignores the read-only marker on an in-memory DuckDB source, so a reload keeps its data", () => {
    const memory: SourceConfig = { id: "m", type: "duckdb", dsn: "duckdb:///:memory:" };
    expect(sourceConfigEquals(memory, { ...memory, tools_read_only: true })).toBe(true);
    const file: SourceConfig = { id: "f", type: "duckdb", dsn: "duckdb:///tmp/x.duckdb" };
    expect(sourceConfigEquals(file, { ...file, tools_read_only: true })).toBe(false);
    // A lazy source that never connected has no data to keep.
    expect(sourceConfigEquals(memory, { ...memory, tools_read_only: true }, false)).toBe(false);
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

  it("compares bigint session settings instead of throwing", () => {
    // A TOML integer beyond Number.MAX_SAFE_INTEGER is parsed as a bigint,
    // which JSON.stringify rejects.
    const big = { id: "x", type: "mysql" as const, dsn: "mysql://h/d", session: { max_heap_table_size: 9223372036854775807n } };
    expect(sourceConfigEquals(big, { ...big, session: { max_heap_table_size: 9223372036854775807n } })).toBe(true);
    expect(sourceConfigEquals(big, { ...big, session: { max_heap_table_size: 9223372036854775806n } })).toBe(false);
    expect(sourceConfigEquals(big, { ...big, session: { max_heap_table_size: 5 } })).toBe(false);
    // Same digits, different type.
    expect(sourceConfigEquals(
      { ...big, session: { x: 5n } },
      { ...big, session: { x: 5 } },
    )).toBe(false);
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

    expect(manager.removeSource).toHaveBeenCalledTimes(1);
    expect(manager.removeSource).toHaveBeenCalledWith("b");
    expect(manager.addSource).toHaveBeenCalledTimes(1);
    expect(manager.addSource).toHaveBeenCalledWith(dbC);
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
    const changedB = { ...dbB, query_timeout: 10 };

    const { sources: applied } = await applySourceDiff(manager, [dbA, dbB], [dbA, changedB]);

    expect(manager.removeSource).toHaveBeenCalledTimes(1);
    expect(manager.removeSource).toHaveBeenCalledWith("b");
    expect(manager.addSource).toHaveBeenCalledTimes(1);
    expect(manager.addSource).toHaveBeenCalledWith(changedB);
    expect(applied).toEqual([dbA, changedB]);
  });

  it("rolls back only the changed source when its new config fails to connect", async () => {
    const changedB = { ...dbB, dsn: "postgres://unreachable/b" };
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
  const toolA = { name: "execute_sql" as const, source: "a" };
  const oldToolB = { name: "execute_sql" as const, source: "b", readonly: true };
  const newToolB = { name: "execute_sql" as const, source: "b", readonly: false };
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
  let mockWatcher: { on: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn>; unref: ReturnType<typeof vi.fn> };
  let watchCallback: (eventType: string, filename: string | null) => void;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mockWatcher = {
      on: vi.fn().mockReturnThis(),
      close: vi.fn(),
      unref: vi.fn(),
    };
    vi.mocked(fs.lstatSync).mockReturnValue({ isSymbolicLink: () => false } as fs.Stats);
    vi.mocked(fs.watch).mockImplementation((_path: any, cb: any) => {
      watchCallback = cb;
      return mockWatcher as any;
    });
    vi.mocked(resolveTomlConfigPath).mockReturnValue("/path/to/dbhub.toml");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // The file changed and the debounce window has passed.
  const triggerReload = async (): Promise<void> => {
    watchCallback("change", "dbhub.toml");
    await vi.advanceTimersByTimeAsync(500);
  };

  it("should return null when no TOML config path exists", () => {
    vi.mocked(resolveTomlConfigPath).mockReturnValue(null);
    const cleanup = startConfigWatcher(createOptions(createMockManager()));

    expect(cleanup).toBeNull();
    expect(fs.watch).not.toHaveBeenCalled();
  });

  it("watches only the config entry until cleanup", async () => {
    const cleanup = startConfigWatcher(createOptions(createMockManager()));

    if (process.platform === "darwin") {
      expect(fs.watch).toHaveBeenCalledWith("/path/to", expect.any(Function));
      watchCallback("rename", "dbhub.toml.tmp");
      await vi.advanceTimersByTimeAsync(500);
      expect(loadTomlConfig).not.toHaveBeenCalled();
    } else {
      expect(fs.watch).toHaveBeenCalledWith("/path/to/dbhub.toml", expect.any(Function));
    }
    expect(mockWatcher.unref).toHaveBeenCalled();
    expect(mockWatcher.close).not.toHaveBeenCalled();

    cleanup!();

    expect(mockWatcher.close).toHaveBeenCalled();
  });

  it("follows a symlink to observe edits to its target", () => {
    vi.mocked(fs.lstatSync).mockReturnValue({ isSymbolicLink: () => true } as fs.Stats);
    const cleanup = startConfigWatcher(createOptions(createMockManager()));
    expect(fs.watch).toHaveBeenCalledWith("/path/to/dbhub.toml", expect.any(Function));
    cleanup!();
  });

  it("should keep reloading after the file is replaced by a rename", async () => {
    vi.mocked(loadTomlConfig).mockReturnValue({ sources: [dbA], tools: [], source: "dbhub.toml" });
    startConfigWatcher(createOptions(createMockManager()));

    watchCallback("rename", "dbhub.toml");
    await vi.advanceTimersByTimeAsync(500);

    expect(mockWatcher.close).toHaveBeenCalledTimes(1);
    expect(fs.watch).toHaveBeenCalledTimes(2);
    expect(loadTomlConfig).toHaveBeenCalledTimes(1);

    await triggerReload();

    expect(fs.watch).toHaveBeenCalledTimes(3);
    expect(loadTomlConfig).toHaveBeenCalledTimes(2);
  });

  it("should wait for a renamed file to be back in place before reloading", async () => {
    vi.mocked(loadTomlConfig).mockReturnValue({ sources: [dbA], tools: [], source: "dbhub.toml" });
    startConfigWatcher(createOptions(createMockManager()));
    vi.mocked(fs.lstatSync).mockReturnValue({ isSymbolicLink: () => true } as fs.Stats);
    vi.mocked(fs.watch).mockImplementationOnce(() => {
      throw Object.assign(new Error("File missing"), { code: "ENOENT" });
    });

    watchCallback("rename", "dbhub.toml");
    await vi.advanceTimersByTimeAsync(500);
    expect(loadTomlConfig).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(500);
    expect(loadTomlConfig).toHaveBeenCalledTimes(1);
  });

  it("does not reopen a stopped watcher when a pending reload finishes", async () => {
    const manager = createMockManager({
      addSource: () => new Promise<void>((resolve) => setTimeout(resolve, 750)),
    });
    vi.mocked(loadTomlConfig).mockReturnValue({ sources: [dbA], tools: [], source: "dbhub.toml" });
    const stop = startConfigWatcher(createOptions(manager))!;

    await triggerReload();
    await triggerReload(); // Queued behind the in-flight addSource.
    stop();
    vi.mocked(fs.watch).mockClear();
    await vi.advanceTimersByTimeAsync(1000);

    expect(fs.watch).not.toHaveBeenCalled();
    expect(loadTomlConfig).toHaveBeenCalledTimes(1);
  });

  it("should apply the diff and rebuild the tool registry after debounce", async () => {
    const newConfig = {
      sources: [dbA, dbB],
      tools: [{ name: "execute_sql" as const, source: "b", readonly: true }],
      source: "dbhub.toml",
    };
    vi.mocked(loadTomlConfig).mockReturnValue(newConfig);
    const mockManager = createMockManager({
      getAllSourceConfigs: vi.fn().mockReturnValue([dbA]),
    });

    startConfigWatcher(createOptions(mockManager));
    watchCallback("change", "dbhub.toml");

    // Before debounce, nothing should happen
    expect(mockManager.addSource).not.toHaveBeenCalled();

    // After debounce
    await vi.advanceTimersByTimeAsync(500);

    expect(loadTomlConfig).toHaveBeenCalled();
    expect(mockManager.removeSource).not.toHaveBeenCalled();
    expect(mockManager.addSource).toHaveBeenCalledTimes(1);
    expect(mockManager.addSource).toHaveBeenCalledWith(dbB);
    expect(initializeToolRegistry).toHaveBeenCalledWith({
      sources: newConfig.sources,
      tools: newConfig.tools,
    });
  });

  it("should diff successive reloads against the last applied config", async () => {
    const mockManager = createMockManager({
      getAllSourceConfigs: vi.fn().mockReturnValue([dbA]),
    });
    startConfigWatcher(createOptions(mockManager));

    vi.mocked(loadTomlConfig).mockReturnValue({ sources: [dbA, dbB], tools: [], source: "dbhub.toml" });
    await triggerReload();

    vi.mocked(loadTomlConfig).mockReturnValue({ sources: [dbB], tools: [], source: "dbhub.toml" });
    await triggerReload();

    expect(mockManager.addSource).toHaveBeenCalledTimes(1);
    expect(mockManager.addSource).toHaveBeenCalledWith(dbB);
    expect(mockManager.removeSource).toHaveBeenCalledTimes(1);
    expect(mockManager.removeSource).toHaveBeenCalledWith("a");
  });

  it("should drop tools that reference a source that failed to connect", async () => {
    vi.mocked(loadTomlConfig).mockReturnValue({
      sources: [dbA, dbB],
      tools: [
        { name: "execute_sql" as const, source: "a" },
        { name: "execute_sql" as const, source: "b", readonly: true },
      ],
      source: "dbhub.toml",
    });
    const mockManager = createMockManager({
      addSource: vi.fn().mockRejectedValue(new Error("Connection refused")),
      getAllSourceConfigs: vi.fn().mockReturnValue([dbA]),
    });

    startConfigWatcher(createOptions(mockManager));
    await triggerReload();

    expect(initializeToolRegistry).toHaveBeenCalledWith({
      sources: [dbA],
      tools: [{ name: "execute_sql", source: "a" }],
    });
  });

  it("should keep a rolled-back source's previous tools instead of the new file's", async () => {
    const changedB = { ...dbB, dsn: "postgres://unreachable/b" };
    const oldTools = [{ name: "execute_sql" as const, source: "b", readonly: true }];
    vi.mocked(loadTomlConfig).mockReturnValue({
      sources: [dbA, changedB],
      tools: [{ name: "execute_sql" as const, source: "b", readonly: false }],
      source: "dbhub.toml",
    });
    const mockManager = createMockManager({
      addSource: vi.fn()
        .mockRejectedValueOnce(new Error("Connection refused"))
        .mockResolvedValueOnce(undefined),
      getAllSourceConfigs: vi.fn().mockReturnValue([dbA, dbB]),
    });

    startConfigWatcher(createOptions(mockManager, oldTools));
    await triggerReload();

    expect(initializeToolRegistry).toHaveBeenCalledWith({ sources: [dbA, dbB], tools: oldTools });
  });

  it("should touch nothing when the new file fails registry validation", async () => {
    vi.mocked(loadTomlConfig).mockReturnValue({
      sources: [dbA, dbB],
      tools: [{ name: "bad_tool", source: "b", description: "x", statement: "SELECT 1", parameters: [{} as any] }],
      source: "dbhub.toml",
    });
    vi.mocked(ToolRegistry).mockImplementationOnce(() => {
      throw new Error("Tool 'bad_tool' has parameter missing 'name' field");
    });
    const mockManager = createMockManager({
      getAllSourceConfigs: vi.fn().mockReturnValue([dbA]),
    });

    startConfigWatcher(createOptions(mockManager));
    await triggerReload();

    expect(ToolRegistry).toHaveBeenCalledTimes(1);
    expect(mockManager.addSource).not.toHaveBeenCalled();
    expect(mockManager.removeSource).not.toHaveBeenCalled();
    expect(initializeToolRegistry).not.toHaveBeenCalled();
  });

  it("should take a rolled-back source offline when its previous tools conflict with the new file", async () => {
    const changedB = { ...dbB, dsn: "postgres://unreachable/b" };
    const oldTools = [{ name: "report", source: "b", description: "x", statement: "SELECT 1" }];
    const newTools = [{ name: "report", source: "a", description: "x", statement: "SELECT 2" }];
    vi.mocked(loadTomlConfig).mockReturnValue({ sources: [dbA, changedB], tools: newTools, source: "dbhub.toml" });
    vi.mocked(initializeToolRegistry)
      .mockImplementationOnce(() => { throw new Error("Duplicate tool name 'report'"); })
      .mockImplementationOnce(() => undefined);
    const mockManager = createMockManager({
      addSource: vi.fn()
        .mockRejectedValueOnce(new Error("Connection refused"))
        .mockResolvedValueOnce(undefined),
      getAllSourceConfigs: vi.fn().mockReturnValue([dbA, dbB]),
    });

    startConfigWatcher(createOptions(mockManager, oldTools));
    await triggerReload();

    // First attempt mixed b's old tool with a's new one and failed; b was then removed.
    expect(initializeToolRegistry).toHaveBeenNthCalledWith(1, { sources: [dbA, dbB], tools: [...newTools, ...oldTools] });
    expect(mockManager.removeSource).toHaveBeenLastCalledWith("b");
    expect(initializeToolRegistry).toHaveBeenNthCalledWith(2, { sources: [dbA], tools: newTools });

    // The next reload diffs against the state actually committed: only a is live.
    vi.mocked(loadTomlConfig).mockReturnValue({ sources: [dbA, dbB], tools: [], source: "dbhub.toml" });
    await triggerReload();
    expect(mockManager.addSource).toHaveBeenLastCalledWith(dbB);
  });

  it("should debounce rapid file changes", async () => {
    vi.mocked(loadTomlConfig).mockReturnValue({ sources: [dbA], tools: [], source: "dbhub.toml" });
    const mockManager = createMockManager();

    startConfigWatcher(createOptions(mockManager));
    watchCallback("change", "dbhub.toml");
    watchCallback("change", "dbhub.toml");
    await triggerReload();

    expect(loadTomlConfig).toHaveBeenCalledTimes(1);
    expect(mockManager.addSource).toHaveBeenCalledTimes(1);
  });

  it("should keep existing connections when new config is invalid", async () => {
    vi.mocked(loadTomlConfig).mockImplementation(() => {
      throw new Error("Invalid TOML");
    });
    const mockManager = createMockManager({
      getAllSourceConfigs: vi.fn().mockReturnValue([dbA]),
    });

    startConfigWatcher(createOptions(mockManager));
    await triggerReload();

    expect(mockManager.removeSource).not.toHaveBeenCalled();
    expect(mockManager.addSource).not.toHaveBeenCalled();
    expect(initializeToolRegistry).not.toHaveBeenCalled();
  });

  it("should keep existing connections when loadTomlConfig returns null", async () => {
    vi.mocked(loadTomlConfig).mockReturnValue(null);
    const mockManager = createMockManager();

    startConfigWatcher(createOptions(mockManager));
    await triggerReload();

    expect(mockManager.removeSource).not.toHaveBeenCalled();
    expect(mockManager.addSource).not.toHaveBeenCalled();
  });
});
