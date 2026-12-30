import { afterEach, beforeEach, describe, expect, it, vi, type Mock, type MockInstance } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConnectorManager } from "../../connectors/manager.js";
import type { Connector } from "../../connectors/interface.js";
import * as loader from "../../utils/module-loader.js";
import { liveToolHandler } from "../../__fixtures__/helpers.js";
import type { Source } from "../live.js";
import { reloadConfig } from "../reload.js";
import { loadTomlConfig } from "../toml-loader.js";
import { omni, OmniError } from "../../utils/omni-runtime.js";
import { getToolsForSource } from "../../api/tools.js";
import { requestStore } from "../../requests/index.js";
import { NO_PRINCIPALS } from "../../access/grants.js";

/**
 * A reload from the file to the tool call, with the real loader, preparation,
 * manager and handlers. Only the database is a stub: a connector whose connect
 * and close the test can hold open, to stand where a reload overtakes them.
 */
interface StubConnector {
  id: string;
  /** The connection string and init script it was connected with. */
  dsn: string;
  initScript: string | undefined;
  connect: Mock;
  disconnect: Mock;
  executeSQL: Mock;
  /** Settle a connect that was held open. */
  finishConnect: (error?: Error) => void;
  /** Settle a close that was held open. */
  finishClose: () => void;
}

function stubConnectors() {
  const instances: StubConnector[] = [];
  /** What the next connector created does; each setting is used once. */
  const next: { holdConnect?: boolean; holdClose?: boolean; connectError?: Error; id?: string } = {};

  vi.spyOn(loader, "createConnector").mockImplementation(async () => {
    const { holdConnect, holdClose, connectError, id = "postgres" } = next;
    next.holdConnect = next.holdClose = next.connectError = next.id = undefined;
    let finishConnect: (error?: Error) => void = () => {};
    let finishClose: () => void = () => {};

    const instance: StubConnector = {
      id,
      dsn: "",
      initScript: undefined,
      connect: vi.fn((dsn: string, initScript?: string) => {
        instance.dsn = dsn;
        instance.initScript = initScript;
        if (connectError) return Promise.reject(connectError);
        if (!holdConnect) return Promise.resolve();
        return new Promise<void>((resolve, reject) => {
          finishConnect = (error) => (error ? reject(error) : resolve());
        });
      }),
      disconnect: vi.fn(() =>
        holdClose ? new Promise<void>((resolve) => { finishClose = resolve; }) : Promise.resolve()
      ),
      // Each row says which database answered.
      executeSQL: vi.fn(async (sql: string) => ({
        resultSets: [{ sql, rows: [{ answered_by: instance.dsn }], rowCount: 1 }],
      })),
      finishConnect: (error) => finishConnect(error),
      finishClose: () => finishClose(),
    };
    instances.push(instance);
    return instance as unknown as Connector;
  });
  return { instances, next };
}

const source = (id: string, host: string, extra = ""): string =>
  `[[sources]]\nid = "${id}"\ndsn = "postgres://u:p@${host}/${id}"\n${extra}\n`;

const tool = (name: string, sourceId: string, extra = ""): string =>
  `[[tools]]\nname = "${name}"\nsource = "${sourceId}"\n${extra}\n`;

const report = (sourceId: string, extra = ""): string =>
  tool("report", sourceId, `description = "Report"\nstatement = "SELECT 1"\n${extra}`);

const principal = (id: string, token = `${id}-token`): string => `[[principals]]\nid = "${id}"\ntoken = "${token}"\n`;

const grant = (sourceId: string, tools: string[], members: string[]): string =>
  `[[iam]]\nsource = "${sourceId}"\ntools = ${JSON.stringify(tools)}\nmembers = ${JSON.stringify(members)}\n`;

/** What a handler is given for a call the HTTP middleware found to be a named principal's. */
const as = (principalId: string) => ({ http: { authInfo: { token: "", clientId: principalId, scopes: [] } } });

const CONFIG_CHANGED = (toolName: string, sourceId: string) => ({
  isError: true,
  code: "CONFIG_CHANGED",
  error:
    `Tool '${toolName}' or its source '${sourceId}' was changed by a configuration reload before this call ran, ` +
    "so it was not run. Retry the call.",
});

describe("configuration reload", () => {
  let dir: string;
  let configPath: string;
  let manager: ConnectorManager;
  let instances: StubConnector[];
  let next: ReturnType<typeof stubConnectors>["next"];
  let errorSpy: MockInstance;

  /** Start the server's configuration from a file, as startup does. */
  async function startWith(toml: string, operatorTokens: string[] = []): Promise<void> {
    fs.writeFileSync(configPath, toml);
    const file = loadTomlConfig(configPath);
    await manager.start({ ...file, operatorTokens });
  }

  /** Save the file and reload it, as the watcher does once the file is quiet. */
  function reloadTo(toml: string, operatorTokens: string[] = []): void {
    fs.writeFileSync(configPath, toml);
    reloadConfig(manager, configPath, operatorTokens);
  }

  const liveSource = (id: string): Source => manager.config.sources.get(id)!;
  const servedToolNames = (): string[] => manager.config.tools.definitions.map((definition) => definition.name);
  const logged = (message: string): boolean => errorSpy.mock.calls.some(([first]) => first === message);
  const timesLogged = (message: string): number => errorSpy.mock.calls.filter(([first]) => first === message).length;

  /** Call a tool of the live configuration and parse its response. `extra` says who calls: see `as`. */
  const call = async (
    handler: (args: any, extra: any) => Promise<any>,
    args: Record<string, unknown>,
    extra?: unknown
  ) => {
    const response = await handler(args, extra);
    return { isError: response.isError === true, ...JSON.parse(response.content[0].text) };
  };
  const query = (sourceId: string) => call(liveToolHandler(manager, sourceId, "execute_sql"), { sql: "SELECT 1" });
  const answeredBy = (result: any): string => result.data.statements[0].rows[0].answered_by;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "dbhub-reload-"));
    configPath = path.join(dir, "dbhub.toml");
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    ({ instances, next } = stubConnectors());
    manager = new ConnectorManager();
  });

  afterEach(async () => {
    await manager.disconnect();
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("keeps the source type and tool mode of each call across reloads", async () => {
    const trace = vi.spyOn(requestStore, "add");
    const db = source("app", "db");
    await startWith(db + tool("execute_sql", "app", "readonly = true"));
    await query("app");
    reloadTo(db + tool("execute_sql", "app"));
    await query("app");
    expect(trace.mock.calls.map(([entry]) => entry)).toMatchObject([
      { sourceType: "postgres", readonly: true, success: true },
      { sourceType: "postgres", readonly: false, success: true },
    ]);
  });

  it("keeps handlers and publication hooks with their own manager, even for the same source id", async () => {
    await startWith(source("app", "first", "lazy = true"));
    const handler = liveToolHandler(manager, "app", "execute_sql");
    const published = vi.fn();
    manager.onPublish = published;

    const other = new ConnectorManager();
    try {
      fs.writeFileSync(configPath, source("app", "second"));
      await other.start(loadTomlConfig(configPath));
      expect(published).not.toHaveBeenCalled();
      expect(answeredBy(await call(handler, { sql: "SELECT 1" }))).toBe("postgres://u:p@first/app");
      expect(other.getConnector("app")).toBe(instances[0]);
    } finally {
      await other.disconnect();
    }

    expect(answeredBy(await query("app"))).toBe("postgres://u:p@first/app");
    expect(instances[1].disconnect).not.toHaveBeenCalled();
    reloadTo(source("app", "third"));
    expect(published).toHaveBeenCalledWith(manager.config);
  });

  it("closes a lazy connection that finishes while another source is shutting down", async () => {
    next.holdClose = true;
    await startWith(source("app", "db", "lazy = true") + source("logs", "db"));
    next.holdConnect = true;
    const waiting = query("app");
    await vi.waitFor(() => expect(instances).toHaveLength(2));

    const closing = manager.disconnect();
    expect(manager.getSourceIds()).toEqual([]);
    expect(() => reloadTo(source("app", "new"))).toThrow("Cannot reload without a live configuration");
    instances[1].finishConnect();
    expect(await waiting).toMatchObject(CONFIG_CHANGED("execute_sql_app", "app"));
    expect(instances[1].executeSQL).not.toHaveBeenCalled();
    expect(instances[1].disconnect).toHaveBeenCalledTimes(1);
    instances[0].finishClose();
    await closing;
    expect(instances[0].disconnect).toHaveBeenCalledTimes(1);
  });

  it.each(["mysql", "mariadb"])("can revoke access to a parameterized %s tool after parser failure", async (dialect) => {
    const app = source("app", "db", "lazy = true").replace("postgres://", dialect + "://") +
      tool("report", "app", 'description = "Report"\nstatement = "SELECT ? AS id"\n' +
        '[[tools.parameters]]\nname = "id"\ntype = "integer"\ndescription = "ID"');
    await startWith(app + principal("alice") + grant("app", ["report"], ["alice"]));
    const tools = () => getToolsForSource("app", manager.config);
    const scan = vi.spyOn(omni, "lex").mockImplementation(() => { throw new OmniError("unavailable"); });
    const expected = [{ start: 7, end: 8, parameter: "id" }];
    expect(tools()[0].placeholders).toEqual(expected);
    expect(scan).not.toHaveBeenCalled();
    reloadTo(app);
    expect(manager.config.access).toBe(NO_PRINCIPALS);
    // Reload independently classifies the SQL for its MCP read-only hint.
    scan.mockClear();
    expect(tools()[0].placeholders).toEqual(expected);
    expect(scan).not.toHaveBeenCalled();
    expect(() => reloadTo(app.replace("SELECT ?", "SELECT ?, ?"))).toThrow("unavailable");
    expect(() => reloadTo(app.replace(dialect + "://", "postgres://"))).toThrow(/parameter syntax/);
  });

  it("loads the first MySQL source on reload and can revoke access after parser failure", async () => {
    const app = source("app", "db", "lazy = true").replace("postgres://", "mysql://") + report("app", "readonly = true");
    const check = vi.spyOn(omni, "prepare");
    await startWith(source("other", "db", "lazy = true"));
    expect(check).not.toHaveBeenCalled();
    reloadTo(app + principal("alice") + grant("app", ["report"], ["alice"]));
    expect(check).toHaveBeenCalled();
    const hint = () => manager.config.tools.definitions.find((d) => d.name === "report")?.config.annotations?.readOnlyHint;
    expect(hint()).toBe(true);
    vi.spyOn(omni, "inspect").mockImplementation(() => { throw new OmniError("unavailable"); });
    const handler = liveToolHandler(manager, "app", "report");
    reloadTo(app + principal("alice"));
    expect(hint()).toBe(false);
    expect(await call(handler, {}, as("alice"))).toMatchObject(CONFIG_CHANGED("report", "app"));
  });

  describe("a file that is rejected", () => {
    it.each([
      ["is not valid TOML", "[[sources]\n", "Failed to load TOML configuration"],
      ["has no sources", "# nothing here\n", "Failed to load TOML configuration"],
      [
        "has two source ids that make one tool name",
        source("sales-eu", "db") + source("sales_eu", "db"),
        "both expose a tool named 'execute_sql_sales_eu'",
      ],
      [
        "names a tool the server cannot register",
        source("app", "db") + source("logs", "db") + tool("constructor", "app", 'description = "x"\nstatement = "SELECT 1"'),
        "Tool 'constructor' on source 'app' cannot be registered",
      ],
    ])("%s: the same sources, connections and tools are served", async (_reason, toml, message) => {
      await startWith(source("app", "db") + source("logs", "db"));
      const before = manager.config;
      const connections = [...before.sources.values()].map((entry) => entry.connection);

      expect(() => reloadTo(toml)).toThrow(message);

      expect(manager.config).toBe(before);
      expect([...manager.config.sources.values()].map((entry) => entry.connection)).toEqual(connections);
      expect(instances).toHaveLength(2);
      expect(instances.every((instance) => instance.disconnect.mock.calls.length === 0)).toBe(true);
      expect((await query("app")).success).toBe(true);
    });

    it("is gone: the reload fails and nothing changes", async () => {
      await startWith(source("app", "db"));
      const before = manager.config;
      fs.rmSync(configPath);

      expect(() => reloadConfig(manager, configPath)).toThrow("not found");
      expect(manager.config).toBe(before);
      expect(instances[0].disconnect).not.toHaveBeenCalled();
    });
  });

  describe("what an edit reconnects", () => {
    it("keeps every source and connection for an edit to tools alone", async () => {
      const sources = source("app", "db") + source("logs", "db");
      await startWith(sources + tool("execute_sql", "app", "readonly = true"));
      const [app, logs] = [liveSource("app"), liveSource("logs")];
      const tools = manager.config.tools;
      const logsSearch = tools.getEnabledToolConfigs("logs").find((config) => config.name === "search_objects");
      const appExecute = tools.getEnabledToolConfigs("app")[0];

      reloadTo(sources + tool("execute_sql", "app", "readonly = false") + report("app"));

      expect(liveSource("app")).toBe(app);
      expect(liveSource("logs")).toBe(logs);
      expect(instances).toHaveLength(2);
      expect(instances.every((instance) => instance.disconnect.mock.calls.length === 0)).toBe(true);
      expect(logged("Configuration reloaded: 0 sources added, 0 changed, 0 removed.")).toBe(true);
      expect(servedToolNames()).toEqual(["execute_sql_app", "report", "execute_sql_logs", "search_objects_logs"]);
      // A tool the edit left alone is the same object; an edited one is new.
      const reloaded = manager.config.tools;
      expect(reloaded.getEnabledToolConfigs("logs")).toContain(logsSearch);
      expect(reloaded.getEnabledToolConfigs("app")[0]).not.toBe(appExecute);
    });

    // The mark is how the file is opened, so the connection has to be made again.
    it.each(["sqlite", "duckdb"])(
      "replaces a file-backed %s source when a tool edit changes whether it is read-only",
      async (scheme) => {
        const shop = `[[sources]]\nid = "shop"\ndsn = "${scheme}://${dir}/shop.db"\n`;
        await startWith(shop + tool("execute_sql", "shop", "readonly = true"));
        const before = liveSource("shop");
        expect(before.config.tools_read_only).toBe(true);

        reloadTo(shop + tool("execute_sql", "shop", "readonly = false"));
        await manager.ensureConnected("shop");

        expect(liveSource("shop")).not.toBe(before);
        expect(logged("Configuration reloaded: 0 sources added, 1 changed, 0 removed.")).toBe(true);
        expect(instances).toHaveLength(2);
        expect(instances[0].disconnect).toHaveBeenCalledTimes(1);
        expect(instances[0].connect.mock.calls[0][2]).toMatchObject({ requireExistingFile: true });
        expect(instances[1].connect.mock.calls[0][2]).not.toHaveProperty("requireExistingFile");
        expect(liveSource("shop").connection?.connector).toBe(instances[1]);
      }
    );

    it("keeps an in-memory DuckDB database that is open across the same edit, and says so", async () => {
      const memory = `[[sources]]\nid = "mem"\ndsn = "duckdb:///:memory:"\n`;
      await startWith(memory + tool("execute_sql", "mem", "readonly = true"));
      const before = liveSource("mem");

      reloadTo(memory + tool("execute_sql", "mem", "readonly = false"));

      expect(liveSource("mem")).toBe(before);
      expect(instances).toHaveLength(1);
      expect(instances[0].disconnect).not.toHaveBeenCalled();
      expect(
        logged(
          "Config reload: source 'mem' is an in-memory DuckDB database; its read-only lockdown " +
            "stays on until restart, so its data is kept."
        )
      ).toBe(true);
    });

    it("gives an in-memory DuckDB database that was never opened the new setting", async () => {
      const memory = `[[sources]]\nid = "mem"\ndsn = "duckdb:///:memory:"\nlazy = true\n`;
      await startWith(memory + tool("execute_sql", "mem", "readonly = true"));
      const before = liveSource("mem");

      reloadTo(memory + tool("execute_sql", "mem", "readonly = false"));

      expect(liveSource("mem")).not.toBe(before);
      expect(liveSource("mem").config.tools_read_only).toBeUndefined();
      expect(instances).toHaveLength(0);
    });

    // An open under way holds no data yet. Kept, the source would open again
    // under the mark it was started with, without the lockdown the file asks for.
    it.each([
      ["fails", new Error("could not allocate")],
      ["succeeds", undefined],
    ])(
      "gives an in-memory DuckDB database that was still opening the new setting, when that open %s",
      async (_outcome, failure) => {
        const memory = `[[sources]]\nid = "mem"\ndsn = "duckdb:///:memory:"\nlazy = true\n`;
        await startWith(memory + tool("execute_sql", "mem", "readonly = false"));
        next.id = "duckdb";
        next.holdConnect = true;
        const waiting = query("mem");
        await vi.waitFor(() => expect(instances).toHaveLength(1));

        reloadTo(memory + tool("execute_sql", "mem", "readonly = true"));
        instances[0].finishConnect(failure);

        expect((await waiting).isError).toBe(true);
        expect(liveSource("mem").config.tools_read_only).toBe(true);

        next.id = "duckdb";
        expect((await query("mem")).success).toBe(true);
        expect(instances).toHaveLength(2);
        expect(instances[0].connect.mock.calls[0][2]).not.toHaveProperty("readonly");
        expect(instances[1].connect.mock.calls[0][2]).toMatchObject({ readonly: true });
        // What the first open produced, if anything, is not the database being served.
        expect(instances[0].disconnect).toHaveBeenCalledTimes(failure ? 0 : 1);
        expect(liveSource("mem").connection?.connector).toBe(instances[1]);
      }
    );

    it("renames the built-in tools when one source becomes two, and keeps the first one's connection", async () => {
      await startWith(source("app", "db"));
      const app = liveSource("app");
      const bareHandler = liveToolHandler(manager, "app", "execute_sql");
      expect(servedToolNames()).toEqual(["execute_sql", "search_objects"]);

      reloadTo(source("app", "db") + source("logs", "db"));
      await manager.ensureConnected("logs");

      expect(servedToolNames()).toEqual([
        "execute_sql_app",
        "search_objects_app",
        "execute_sql_logs",
        "search_objects_logs",
      ]);
      expect(liveSource("app")).toBe(app);
      expect(app.connection?.connector).toBe(instances[0]);
      expect(instances[0].disconnect).not.toHaveBeenCalled();
      // The source and the tool's settings are what they were, so a call
      // dispatched under the old name still runs.
      expect((await call(bareHandler, { sql: "SELECT 1" })).success).toBe(true);
    });
  });

  describe("a source that cannot connect", () => {
    it("fails its own calls with the error, leaves the others answering, and recovers with a corrected file", async () => {
      await startWith(source("app", "old") + source("logs", "db"));
      const refused = (): Error => new Error("password authentication failed for user \"u\"");

      next.connectError = refused();
      reloadTo(source("app", "wrong") + source("logs", "db"));
      await vi.waitFor(() =>
        expect(logged("Source 'app' failed to connect: password authentication failed for user \"u\"")).toBe(true)
      );
      expect(logged("Configuration reloaded: 0 sources added, 1 changed, 0 removed.")).toBe(true);
      expect(logged("Config reload: 'app' will retry on its next call.")).toBe(true);
      // The reload itself went through: the old connection is closed, not restored.
      expect(instances[0].disconnect).toHaveBeenCalledTimes(1);
      expect(manager.getSourceIds()).toEqual(["app", "logs"]);

      // Each call tries again and reports what the database said.
      for (let attempt = 0; attempt < 2; attempt++) {
        next.connectError = refused();
        const failed = await query("app");
        expect(failed.isError).toBe(true);
        expect(failed.error).toContain("password authentication failed");
      }
      expect(answeredBy(await query("logs"))).toContain("@db/logs");
      expect(instances[1].disconnect).not.toHaveBeenCalled();
      // The same line for each attempt: the reload's, then one per call. Only
      // the reload, which no call was waiting on, says what happens next.
      expect(timesLogged("Source 'app' failed to connect: password authentication failed for user \"u\"")).toBe(3);
      expect(timesLogged("Config reload: 'app' will retry on its next call.")).toBe(1);

      reloadTo(source("app", "fixed") + source("logs", "db"));
      expect(answeredBy(await query("app"))).toContain("@fixed/app");
    });
  });

  // A call answers a failure DBHub recognizes with a classified error, which
  // leaves out what the driver said. The log is where that is kept, and it is
  // the manager that writes it: connectors do not log a failed connect.
  describe("the log line of a failed connect", () => {
    const lazy = source("app", "db", "lazy = true");
    const failureLines = (): unknown[][] =>
      errorSpy.mock.calls.filter(([first]) => String(first).includes("failed to connect"));

    it("keeps what the driver said when the response leaves it out", async () => {
      await startWith(lazy);
      next.connectError = Object.assign(new Error('password authentication failed for user "u"'), { code: "28P01" });

      const failed = await query("app");

      expect(failed).toMatchObject({ isError: true, code: "AUTH_FAILED" });
      expect(failed.error).not.toContain("password authentication failed");
      // One line, and a string: not the driver's error object with its stack.
      expect(failureLines()).toEqual([["Source 'app' failed to connect: password authentication failed for user \"u\""]]);
    });

    it("is written once for calls that share an attempt", async () => {
      await startWith(lazy);
      next.holdConnect = true;
      const calls = [query("app"), query("app"), query("app")];
      await vi.waitFor(() => expect(instances).toHaveLength(1));

      instances[0].finishConnect(new Error("connection refused"));

      expect((await Promise.all(calls)).every((result) => result.isError)).toBe(true);
      expect(failureLines()).toEqual([["Source 'app' failed to connect: connection refused"]]);
    });

    it("names the addresses that refused when the error itself has no message", async () => {
      await startWith(lazy);
      next.connectError = new AggregateError([
        new Error("connect ECONNREFUSED ::1:5432"),
        new Error("connect ECONNREFUSED 127.0.0.1:5432"),
      ]);

      await query("app");

      expect(failureLines()).toEqual([
        ["Source 'app' failed to connect: connect ECONNREFUSED ::1:5432; connect ECONNREFUSED 127.0.0.1:5432"],
      ]);
    });

    it("carries the cause when the driver's own message leaves the reason out", async () => {
      await startWith(lazy);
      next.connectError = new Error("pool timeout: failed to retrieve a connection from pool after 10002ms", {
        cause: new Error("connect ECONNREFUSED ::1:3306"),
      });

      await query("app");

      expect(failureLines()).toEqual([
        [
          "Source 'app' failed to connect: pool timeout: failed to retrieve a connection from pool after 10002ms " +
            "(cause: connect ECONNREFUSED ::1:3306)",
        ],
      ]);
    });

    // Reporting the failure must not replace it: a tool call classifies the
    // error it is given, and a driver's error can carry a number as its code.
    it("hands the caller the driver's error, whatever that error holds", async () => {
      await startWith(lazy);
      const numbered = Object.assign(new Error(""), { code: 18 });
      next.connectError = numbered;

      await expect(manager.ensureConnected("app")).rejects.toBe(numbered);

      expect(failureLines()).toEqual([["Source 'app' failed to connect: 18"]]);
    });

    it("is the same at startup, which adds only that it stopped", async () => {
      const refused = new Error("connection refused");
      next.connectError = refused;

      await expect(startWith(source("app", "db"))).rejects.toBe(refused);

      expect(failureLines()).toEqual([["Source 'app' failed to connect: connection refused"]]);
      expect(logged("Startup: source 'app' could not connect, so DBHub will not start.")).toBe(true);
    });

    it("is the same after a reload, which adds only that the next call tries again", async () => {
      await startWith(source("app", "old"));
      next.connectError = new Error("connection refused");

      reloadTo(source("app", "new"));
      await vi.waitFor(() => expect(logged("Config reload: 'app' will retry on its next call.")).toBe(true));

      expect(failureLines()).toEqual([["Source 'app' failed to connect: connection refused"]]);
    });

    it("is not written for a source the reload replaced while it connected", async () => {
      await startWith(source("app", "old", "lazy = true"));
      next.holdConnect = true;
      const waiting = query("app");
      await vi.waitFor(() => expect(instances).toHaveLength(1));

      reloadTo(source("app", "new", "lazy = true"));
      instances[0].finishConnect(new Error("connection refused"));

      expect(await waiting).toMatchObject({ isError: true });
      expect(failureLines()).toEqual([]);
    });
  });

  describe("edits that overtake a connect", () => {
    it("keeps one connection, for the last file, after three edits to a source that is connecting", async () => {
      await startWith(source("app", "v0"));

      next.holdConnect = true;
      reloadTo(source("app", "v1"));
      await vi.waitFor(() => expect(instances).toHaveLength(2));
      reloadTo(source("app", "v2"));
      reloadTo(source("app", "v3"));

      instances[1].finishConnect();
      await manager.ensureConnected("app");

      // v1 closed what it opened, v2 never started, v3 is what is served.
      expect(instances.map((instance) => instance.dsn)).toEqual([
        "postgres://u:p@v0/app",
        "postgres://u:p@v1/app",
        "postgres://u:p@v3/app",
      ]);
      expect(instances[0].disconnect).toHaveBeenCalledTimes(1);
      expect(instances[1].disconnect).toHaveBeenCalledTimes(1);
      expect(instances[2].disconnect).not.toHaveBeenCalled();
      expect(liveSource("app").connection?.connector).toBe(instances[2]);
      expect(errorSpy.mock.calls.some(([first]) => String(first).includes("failed to connect"))).toBe(false);
    });

    it("never starts the middle connect when a source is replaced twice while its first close is pending", async () => {
      next.holdClose = true;
      await startWith(source("app", "v0"));

      reloadTo(source("app", "v1"));
      reloadTo(source("app", "v2"));
      instances[0].finishClose();
      await manager.ensureConnected("app");

      expect(instances.map((instance) => instance.dsn)).toEqual(["postgres://u:p@v0/app", "postgres://u:p@v2/app"]);
      expect(liveSource("app").connection?.connector).toBe(instances[1]);
    });
  });

  describe("what a call sees", () => {
    it("refuses a call to a removed tool on a lazy source without opening a connection", async () => {
      const app = source("app", "db", 'lazy = true\ninit_script = "CREATE TABLE t (id int)"');
      await startWith(app + tool("execute_sql", "app") + report("app"));
      const removed = liveToolHandler(manager, "app", "report");

      reloadTo(app + tool("execute_sql", "app"));
      const refusedCall = await call(removed, {});

      expect(refusedCall).toMatchObject({ isError: true, code: "CONFIG_CHANGED" });
      expect(refusedCall.error).toBe(
        "Tool 'report' or its source 'app' was changed by a configuration reload before this call ran, " +
          "so it was not run. Retry the call."
      );
      // No connection, so no login and no init_script, for a tool that is gone.
      expect(instances).toHaveLength(0);
    });

    it("refuses a call to a tool of a removed source", async () => {
      await startWith(source("app", "db") + source("logs", "db"));
      const removed = liveToolHandler(manager, "logs", "execute_sql");

      reloadTo(source("app", "db"));

      expect(await call(removed, { sql: "SELECT 1" })).toMatchObject({ isError: true, code: "CONFIG_CHANGED" });
      expect(instances[1].executeSQL).not.toHaveBeenCalled();
    });

    it("refuses a call that was waiting to connect when its tool was edited, and runs the retry", async () => {
      const app = source("app", "db", "lazy = true");
      await startWith(app + tool("execute_sql", "app", "readonly = true"));
      next.holdConnect = true;
      const handler = liveToolHandler(manager, "app", "execute_sql");
      expect(await call(handler, { sql: "DELETE FROM t" })).toMatchObject({ code: "READONLY_VIOLATION" });
      expect(instances).toHaveLength(0);
      const waiting = call(handler, { sql: "SELECT 1" });
      await vi.waitFor(() => expect(instances).toHaveLength(1));

      reloadTo(app + tool("execute_sql", "app", "readonly = false"));
      instances[0].finishConnect();

      // Checked under the read-only tool it was sent to, it must not run under the writable one.
      expect(await waiting).toMatchObject({ isError: true, code: "CONFIG_CHANGED" });
      expect(instances[0].executeSQL).not.toHaveBeenCalled();

      // The source was not edited: the retry uses the connection the first call opened.
      const retry = await call(liveToolHandler(manager, "app", "execute_sql"), { sql: "DELETE FROM t" });
      expect(retry.success).toBe(true);
      expect(instances).toHaveLength(1);
      expect(instances[0].executeSQL).toHaveBeenCalledWith("DELETE FROM t", expect.objectContaining({ readonly: false }));
    });

    it("refuses a call that was waiting to connect when its source was edited, and runs the retry", async () => {
      await startWith(source("app", "old", "lazy = true"));
      next.holdConnect = true;
      const waiting = query("app");
      await vi.waitFor(() => expect(instances).toHaveLength(1));

      reloadTo(source("app", "new", "lazy = true"));
      instances[0].finishConnect();

      expect(await waiting).toMatchObject({ isError: true, code: "CONFIG_CHANGED" });
      // The connection it opened belongs to settings that are gone.
      expect(instances[0].disconnect).toHaveBeenCalledTimes(1);
      expect(instances[0].executeSQL).not.toHaveBeenCalled();

      expect(answeredBy(await query("app"))).toContain("@new/app");
    });

    it("runs a call whose tool and source the reload did not touch", async () => {
      await startWith(source("app", "db", "lazy = true") + source("logs", "old", "lazy = true"));
      next.holdConnect = true;
      const waiting = query("app");
      await vi.waitFor(() => expect(instances).toHaveLength(1));

      reloadTo(source("app", "db", "lazy = true") + source("logs", "new", "lazy = true") + report("logs"));
      instances[0].finishConnect();

      expect(answeredBy(await waiting)).toContain("@db/app");
    });

    it("lets a call that already has its connection finish on it", async () => {
      await startWith(source("app", "old"));
      let finishQuery!: () => void;
      instances[0].executeSQL.mockReturnValueOnce(
        new Promise((resolve) => {
          finishQuery = () => resolve({ resultSets: [{ rows: [{ answered_by: "old" }], rowCount: 1 }] });
        })
      );
      const running = query("app");
      await vi.waitFor(() => expect(instances[0].executeSQL).toHaveBeenCalled());

      reloadTo(source("app", "new"));
      finishQuery();

      // Not recalled: the statement may already have run.
      expect(answeredBy(await running)).toBe("old");
    });

    // Arguments are parsed against the schema the call was sent to. Run under
    // the new settings, the argument that schema did not know would be dropped
    // and the new default used in its place, with nothing to say so.
    it("refuses a call sent to a custom tool before an edit that adds a parameter with a default", async () => {
      await startWith(source("app", "db") + report("app"));
      const before = liveToolHandler(manager, "app", "report");

      reloadTo(
        source("app", "db") +
          tool(
            "report",
            "app",
            'description = "Report"\nstatement = "SELECT * FROM t LIMIT $1"\n' +
              '[[tools.parameters]]\nname = "limit"\ntype = "integer"\ndescription = "Rows"\ndefault = 10'
          )
      );

      expect(await call(before, { limit: 500 })).toMatchObject({ isError: true, code: "CONFIG_CHANGED" });
      expect(instances[0].executeSQL).not.toHaveBeenCalled();

      const retry = await call(liveToolHandler(manager, "app", "report"), { limit: 500 });
      expect(retry.success).toBe(true);
      expect(instances[0].executeSQL).toHaveBeenCalledWith("SELECT * FROM t LIMIT $1", expect.any(Object), [500]);
    });
  });

  describe("access rules", () => {
    const ALICE_MAY_QUERY = principal("alice") + grant("app", ["execute_sql"], ["alice"]);
    const queryAs = (principalId: string, sourceId = "app") =>
      call(liveToolHandler(manager, sourceId, "execute_sql"), { sql: "SELECT 1" }, as(principalId));

    it("go live with an edit to them alone, which keeps every source, tool and connection", async () => {
      const sources = source("app", "db", "lazy = true") + source("logs", "db");
      await startWith(sources + ALICE_MAY_QUERY);
      const [app, logs] = [liveSource("app"), liveSource("logs")];
      const toolsBefore = ["app", "logs"].flatMap((id) => manager.config.tools.getEnabledToolConfigs(id));
      next.holdConnect = true;
      const waiting = queryAs("alice");
      await vi.waitFor(() => expect(instances).toHaveLength(2));

      reloadTo(sources + ALICE_MAY_QUERY + principal("bob") + grant("logs", ["search_objects"], ["bob"]));
      instances[1].finishConnect();

      expect(liveSource("app")).toBe(app);
      expect(liveSource("logs")).toBe(logs);
      const toolsAfter = ["app", "logs"].flatMap((id) => manager.config.tools.getEnabledToolConfigs(id));
      expect(toolsAfter).toHaveLength(toolsBefore.length);
      toolsAfter.forEach((config, index) => expect(config).toBe(toolsBefore[index]));
      expect(instances.every((instance) => instance.disconnect.mock.calls.length === 0)).toBe(true);
      // A call that was waiting to connect across the edit runs: its grant still stands.
      expect(answeredBy(await waiting)).toContain("@db/app");
      expect(manager.config.access!.summary).toMatchObject({ principals: 2, rules: 2 });
      // Nothing else would show that the edit took effect.
      expect(logged("Configuration reloaded: 0 sources added, 0 changed, 0 removed.")).toBe(true);
      expect(logged("Access control: 2 principals, 0 groups, 2 grants")).toBe(true);
    });

    it("are absent from a configuration that never had a principal, before and after a reload", async () => {
      await startWith(source("app", "db"));
      expect(manager.config.access).toBeUndefined();

      reloadTo(source("app", "db") + report("app"));

      expect(manager.config.access).toBeUndefined();
      expect(errorSpy.mock.calls.some(([first]) => String(first).startsWith("Access control:"))).toBe(false);
    });

    it.each([
      [
        "a rule for a principal that is not defined",
        ALICE_MAY_QUERY + grant("app", ["search_objects"], ["bob"]),
        "[[iam]] entry 2: member 1 is not a principal.",
      ],
      [
        "a rule for a tool its source does not have",
        ALICE_MAY_QUERY + grant("app", ["report"], ["alice"]),
        "[[iam]] entry 2: tool 1 is not a tool of source 'app'.",
      ],
      [
        "a principal with an operator's token",
        ALICE_MAY_QUERY + principal("bob", "the-operator-token"),
        "[[principals]] entry 2: its token is also an operator token",
      ],
    ])("change nothing when the file has %s", async (_name, access, message) => {
      await startWith(source("app", "db") + ALICE_MAY_QUERY, ["the-operator-token"]);
      const before = manager.config;

      expect(() => reloadTo(source("app", "db") + access, ["the-operator-token"])).toThrow(message);

      expect(manager.config).toBe(before);
      expect(manager.config.access).toBe(before.access);
      expect(instances[0].disconnect).not.toHaveBeenCalled();
      expect((await queryAs("alice")).success).toBe(true);
    });

    it("reject a file whole when a source changes engine and a rule still names its old tool", async () => {
      await startWith(source("app", "db", "lazy = true") + ALICE_MAY_QUERY);
      const before = manager.config;

      expect(() =>
        reloadTo(`[[sources]]\nid = "app"\ndsn = "mongodb://u:p@db:27017/app"\nlazy = true\n` + ALICE_MAY_QUERY)
      ).toThrow(`[[iam]] entry 1: tool 1 is not a tool of source 'app'. Its tools are execute_command, search_objects.`);

      expect(manager.config).toBe(before);
      expect(servedToolNames()).toEqual(["execute_sql", "search_objects"]);
    });

    it("stay, with nobody in them, when a file removes every principal", async () => {
      await startWith(source("app", "db") + ALICE_MAY_QUERY);

      reloadTo(source("app", "db"));

      // HTTP asks for a token as long as this is present, and no token is accepted.
      expect(manager.config.access).toBe(NO_PRINCIPALS);
      expect(
        logged(
          "Access control: the configuration has no principal left. HTTP authentication stays on until DBHub is restarted."
        )
      ).toBe(true);
      expect(await queryAs("alice")).toMatchObject(CONFIG_CHANGED("execute_sql", "app"));

      // Not for one reload only.
      const withLogs = source("app", "db") + source("logs", "db", "lazy = true");
      reloadTo(withLogs);
      expect(manager.config.access).toBe(NO_PRINCIPALS);

      // Principals written back are served again.
      reloadTo(withLogs + ALICE_MAY_QUERY);
      expect(manager.config.access!.summary.principals).toBe(1);
      expect((await queryAs("alice")).success).toBe(true);
    });

    it("do not apply to a call that is not a principal's", async () => {
      await startWith(source("app", "db") + principal("alice") + grant("app", ["search_objects"], ["alice"]));

      // An operator token, or stdio: the handler is given no principal.
      expect((await query("app")).success).toBe(true);
    });

    it("refuse a principal's call to a tool it holds no grant for, without opening a connection", async () => {
      await startWith(
        source("app", "db", "lazy = true") + principal("alice") + grant("app", ["search_objects"], ["alice"])
      );

      expect(await queryAs("alice")).toMatchObject(CONFIG_CHANGED("execute_sql", "app"));
      expect(await queryAs("nobody")).toMatchObject(CONFIG_CHANGED("execute_sql", "app"));
      expect(instances).toHaveLength(0);
    });

    it("let a call that has its connection finish when its grant is revoked", async () => {
      await startWith(source("app", "db") + ALICE_MAY_QUERY);
      let finishQuery: () => void = () => {};
      instances[0].executeSQL.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishQuery = () => resolve({ resultSets: [{ rows: [{ answered_by: "before the edit" }], rowCount: 1 }] });
          })
      );
      const running = queryAs("alice");
      await vi.waitFor(() => expect(instances[0].executeSQL).toHaveBeenCalled());

      reloadTo(source("app", "db") + principal("alice"));
      finishQuery();

      // Not recalled: the statement may already have run.
      expect(answeredBy(await running)).toBe("before the edit");
      expect(await queryAs("alice")).toMatchObject(CONFIG_CHANGED("execute_sql", "app"));
    });

    it("refuse a call that was waiting to connect when its grant was revoked, and only that caller's", async () => {
      const app = source("app", "db", "lazy = true");
      const bob = principal("bob") + grant("app", ["execute_sql"], ["bob"]);
      await startWith(app + ALICE_MAY_QUERY + bob);
      next.holdConnect = true;
      const [alice, stillGranted] = [queryAs("alice"), queryAs("bob")];
      await vi.waitFor(() => expect(instances).toHaveLength(1));

      reloadTo(app + principal("alice") + bob);
      instances[0].finishConnect();

      // The answer a removed tool gets, word for word.
      expect(await alice).toMatchObject(CONFIG_CHANGED("execute_sql", "app"));
      expect(answeredBy(await stillGranted)).toContain("@db/app");
      // The source was not edited: its connection is kept, and one call ran on it.
      expect(instances[0].disconnect).not.toHaveBeenCalled();
      expect(instances[0].executeSQL).toHaveBeenCalledTimes(1);
    });

    it("answer a revoked call with CONFIG_CHANGED, not the driver's error, when its connect fails", async () => {
      const app = source("app", "db", "lazy = true");
      const bob = principal("bob") + grant("app", ["execute_sql"], ["bob"]);
      await startWith(app + ALICE_MAY_QUERY + bob);
      next.holdConnect = true;
      const [alice, stillGranted] = [queryAs("alice"), queryAs("bob")];
      await vi.waitFor(() => expect(instances).toHaveLength(1));

      reloadTo(app + principal("alice") + bob);
      instances[0].finishConnect(new Error('password authentication failed for user "u"'));

      expect(await alice).toMatchObject(CONFIG_CHANGED("execute_sql", "app"));
      // The caller whose grant stands is told about the database.
      const failed = await stillGranted;
      expect(failed.isError).toBe(true);
      expect(failed.code).not.toBe("CONFIG_CHANGED");
    });

    it("never run a tool's replacement SQL under a grant the same edit took away", async () => {
      const app = source("app", "db", "lazy = true");
      await startWith(app + report("app") + principal("alice") + grant("app", ["report"], ["alice"]));
      next.holdConnect = true;
      const waiting = call(liveToolHandler(manager, "app", "report"), {}, as("alice"));
      await vi.waitFor(() => expect(instances).toHaveLength(1));

      // One edit: the tool now deletes, and it is Bob's, not Alice's.
      reloadTo(
        app +
          tool("report", "app", 'description = "Report"\nstatement = "DELETE FROM audit_log"') +
          principal("alice") +
          principal("bob") +
          grant("app", ["report"], ["bob"])
      );
      instances[0].finishConnect();

      expect(await waiting).toMatchObject(CONFIG_CHANGED("report", "app"));
      // Nor through the tool as it is now, which the server no longer lists for her.
      expect(await call(liveToolHandler(manager, "app", "report"), {}, as("alice"))).toMatchObject(CONFIG_CHANGED("report", "app"));
      expect(instances[0].executeSQL).not.toHaveBeenCalled();

      expect((await call(liveToolHandler(manager, "app", "report"), {}, as("bob"))).success).toBe(true);
      expect(instances[0].executeSQL).toHaveBeenCalledTimes(1);
      expect(instances[0].executeSQL.mock.calls[0][0]).toBe("DELETE FROM audit_log");
    });

    describe("with a parameter taken from the principal", () => {
      const APP = source("app", "db", "lazy = true");
      const APPROVE =
        tool("approve", "app", 'description = "Approve"\nstatement = "SELECT approve($1, $2)"') +
        '[[tools.parameters]]\nname = "order_id"\ntype = "integer"\ndescription = "Order"\n' +
        '[[tools.parameters]]\nname = "actor"\ntype = "integer"\nfrom = "principal.claims.employee_id"\n';
      const employee = (id: string, number: number | string) =>
        `${principal(id)}claims = { employee_id = ${JSON.stringify(number)} }\n`;
      const MAY_APPROVE = grant("app", ["approve"], ["alice", "bob"]);
      const approve = (id: string, order_id: number) =>
        call(liveToolHandler(manager, "app", "approve"), { order_id }, as(id));
      const boundValues = () => instances[0].executeSQL.mock.calls.map(([, , values]) => values);

      it("gives two principals calling at once each their own value", async () => {
        await startWith(APP + APPROVE + employee("alice", 42) + employee("bob", 7) + MAY_APPROVE);
        next.holdConnect = true;
        const calls = [approve("alice", 1), approve("bob", 2), approve("alice", 3)];
        await vi.waitFor(() => expect(instances).toHaveLength(1));
        instances[0].finishConnect();

        expect((await Promise.all(calls)).every((result) => result.success)).toBe(true);
        expect(boundValues().sort()).toEqual([[1, 42], [2, 7], [3, 42]]);
      });

      it("uses a claim edited, and refuses a grant revoked, while a call waits for its connection", async () => {
        await startWith(APP + APPROVE + employee("alice", 42) + employee("bob", 7) + MAY_APPROVE);
        next.holdConnect = true;
        const [alice, bob] = [approve("alice", 1), approve("bob", 2)];
        await vi.waitFor(() => expect(instances).toHaveLength(1));

        reloadTo(APP + APPROVE + employee("alice", 43) + employee("bob", 7) + grant("app", ["approve"], ["alice"]));
        instances[0].finishConnect();

        expect((await alice).success).toBe(true);
        expect(await bob).toMatchObject(CONFIG_CHANGED("approve", "app"));
        expect(boundValues()).toEqual([[1, 43]]);
        expect(
          logged("Access control: approve needs a named HTTP principal. Operator tokens and stdio do not list it.")
        ).toBe(true);
      });

      it.each([
        ["a claim has the wrong type", () => APP + APPROVE + employee("alice", "43") + employee("bob", 7) + MAY_APPROVE],
        ["no principal is left", () => APP + APPROVE],
        [
          "a claim holds a token",
          () => `${APP + APPROVE + employee("alice", 43)}${principal("bob")}claims = { employee_id = 7, email = "alice-token" }\n${MAY_APPROVE}`,
        ],
      ])("keeps the claims it had when a file is rejected because %s", async (_name, rejected) => {
        await startWith(APP + APPROVE + employee("alice", 42) + employee("bob", 7) + MAY_APPROVE);

        expect(() => reloadTo(rejected())).toThrow();

        expect((await approve("alice", 1)).success).toBe(true);
        expect(boundValues()).toEqual([[1, 42]]);
      });
    });
  });
});
