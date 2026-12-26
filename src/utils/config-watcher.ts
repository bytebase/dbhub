import fs from "fs";
import path from "path";

const DEBOUNCE_MS = 500;

/**
 * Watch the TOML configuration file and call `reload` after each change, once
 * the file has been quiet for the debounce interval. Returns a function that
 * stops watching.
 *
 * `configPath` is the file startup loaded its sources from. The caller passes
 * it, and this module does not look for `--config` itself: `--demo` takes
 * priority over that flag, and a server that started on the demo database
 * must not move to the file's databases when the file is saved.
 *
 * `reload` is synchronous: it prepares the new file and publishes it, or
 * throws with nothing changed (see reloadConfig). Watching, debouncing and
 * following a file that is replaced are all this module does.
 */
export function startConfigWatcher(configPath: string, reload: () => void): () => void {
  let watcher: fs.FSWatcher | undefined;
  let debounceTimer: NodeJS.Timeout | null = null;

  const scheduleReload = () => {
    // A change can be reported after cleanup closed the watcher.
    if (!watcher) return;
    if (debounceTimer) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(onQuiet, DEBOUNCE_MS);
    debounceTimer.unref();
  };

  // macOS can miss a rename over a file before the first event loop turn.
  // Watch its directory entry there. Symlink targets and individual bind
  // mounts need a direct file watch to see changes outside the directory.
  const openWatcher = (): fs.FSWatcher => {
    if (process.platform === "darwin" && !fs.lstatSync(configPath).isSymbolicLink()) {
      const filename = path.basename(configPath);
      try {
        return fs.watch(path.dirname(configPath), (_event, name) => {
          if (!name || name === filename) scheduleReload();
        });
      } catch {
        // The file may be readable even when its directory cannot be listed.
      }
    }
    return fs.watch(configPath, scheduleReload);
  };

  // A direct watch follows the old inode after replacement, even when Linux
  // reports only a "change". Reopen the path before reading the new file.
  const watchFile = () => {
    const next = openWatcher();
    next.unref();
    next.on("error", (err) => {
      console.error("Config file watcher error:", err);
      scheduleReload();
    });
    watcher?.close();
    watcher = next;
  };

  const onQuiet = () => {
    try {
      watchFile();
    } catch (error) {
      // A replacement may not be in place yet. Keep the configuration that is live.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.error("Could not watch config file:", error);
      }
      scheduleReload();
      return;
    }

    console.error(`\nDetected change in ${configPath}, reloading configuration...`);
    try {
      reload();
    } catch (error) {
      console.error("Config reload failed, nothing changed:", error);
    }
  };

  watchFile();

  console.error(`Watching ${configPath} for changes (hot reload enabled)`);

  // Return cleanup function
  return () => {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
    }
    watcher?.close();
    watcher = undefined;
  };
}
