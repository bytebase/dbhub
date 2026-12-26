import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import { startConfigWatcher } from "../config-watcher.js";
import { resolveTomlConfigPath } from "../../config/toml-loader.js";

vi.mock("fs");
vi.mock("../../config/toml-loader.js", () => ({ resolveTomlConfigPath: vi.fn() }));

// What a reload does with the file is reload.test.ts; this is when it runs.
describe("startConfigWatcher", () => {
  const filename = "dbhub.toml";
  const configPath = `/path/to/${filename}`;
  const watcher = { on: vi.fn(), close: vi.fn(), unref: vi.fn() };
  const reload = vi.fn();
  let notify: fs.WatchListener<string>;

  async function triggerReload(event: fs.WatchEventType = "change", name = filename) {
    notify(event, name);
    await vi.advanceTimersByTimeAsync(500);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    reload.mockReset();
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(resolveTomlConfigPath).mockReturnValue(configPath);
    vi.mocked(fs.lstatSync).mockReturnValue({ isSymbolicLink: () => false } as fs.Stats);
    vi.mocked(fs.watch).mockImplementation((_path, callback) => {
      notify = callback!;
      return watcher as unknown as fs.FSWatcher;
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("skips watching without a TOML config", () => {
    vi.mocked(resolveTomlConfigPath).mockReturnValue(null);
    expect(startConfigWatcher(reload)).toBeNull();
    expect(fs.watch).not.toHaveBeenCalled();
  });

  it("watches only the config entry until cleanup", async () => {
    const stop = startConfigWatcher(reload)!;
    if (process.platform === "darwin") {
      expect(fs.watch).toHaveBeenCalledWith("/path/to", expect.any(Function));
      await triggerReload("rename", "dbhub.toml.tmp");
      expect(reload).not.toHaveBeenCalled();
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
    const stop = startConfigWatcher(reload)!;
    expect(fs.watch).toHaveBeenCalledWith(configPath, expect.any(Function));
    stop();
  });

  it("keeps watching after a rename and a subsequent edit", async () => {
    startConfigWatcher(reload);
    await triggerReload("rename");
    expect(watcher.close).toHaveBeenCalledTimes(1);
    expect(fs.watch).toHaveBeenCalledTimes(2);
    expect(reload).toHaveBeenCalledTimes(1);

    await triggerReload();
    expect(fs.watch).toHaveBeenCalledTimes(3);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("waits for the replacement file before reloading", async () => {
    vi.mocked(fs.lstatSync).mockReturnValue({ isSymbolicLink: () => true } as fs.Stats);
    startConfigWatcher(reload);
    vi.mocked(fs.watch).mockImplementationOnce(() => {
      throw Object.assign(new Error("File missing"), { code: "ENOENT" });
    });

    await triggerReload("rename");
    expect(reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("reloads once after a burst of changes", async () => {
    startConfigWatcher(reload);
    notify("change", filename);
    await vi.advanceTimersByTimeAsync(300);
    notify("change", filename);
    await vi.advanceTimersByTimeAsync(499);
    expect(reload).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("does not reload or reopen the watcher once stopped", async () => {
    const stop = startConfigWatcher(reload)!;
    notify("change", filename);
    stop();
    // A change can also be reported after the watcher was closed.
    notify("change", filename);
    vi.mocked(fs.watch).mockClear();
    await vi.advanceTimersByTimeAsync(1000);

    expect(fs.watch).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it("logs a reload that throws as having changed nothing, and reloads the next edit", async () => {
    const failure = new Error("Invalid TOML");
    reload.mockImplementationOnce(() => {
      throw failure;
    });
    startConfigWatcher(reload);

    await triggerReload();
    expect(console.error).toHaveBeenCalledWith("Config reload failed, nothing changed:", failure);

    await triggerReload();
    expect(reload).toHaveBeenCalledTimes(2);
  });
});
