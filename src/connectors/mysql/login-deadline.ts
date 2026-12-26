import net from "node:net";

/** What mysql2 hands its `stream` option: the settings of the connection it is opening. */
interface StreamRequest {
  config: {
    host?: string;
    port?: number;
    socketPath?: string;
    enableKeepAlive?: boolean;
    keepAliveInitialDelay?: number;
  };
}

/**
 * The sockets of one source's connections, each with a limit on its login.
 *
 * mysql2 drops its `connectTimeout` at the first packet from the server, so a
 * server that sent its greeting and never answered the login kept the
 * connection for good. In a pool that connection holds a slot: with
 * `pool_max_connections = 1` every call then timed out waiting for a free
 * connection, on every retry, and nothing could reach the one in the way,
 * because a pool hands a connection out only once it is logged in. Opening
 * the socket here is what gives a handle on it before that.
 *
 * `open` is mysql2's `stream` option. A socket not reported `loggedIn` within
 * `timeoutMs` of being opened is destroyed with an ETIMEDOUT error. mysql2
 * takes that as it does any network failure: the connect fails with the
 * error, and a pool drops the connection, so its next request opens another.
 */
export class LoginDeadline {
  private readonly loggingIn = new Map<net.Socket, NodeJS.Timeout>();

  constructor(private readonly timeoutMs: number) {}

  /** mysql2's `stream` option: the socket for a new connection. */
  readonly open = ({ config }: StreamRequest): net.Socket => {
    const socket = this.connect(config);

    const timer = setTimeout(() => socket.destroy(this.outOfTime(socket)), this.timeoutMs);
    this.loggingIn.set(socket, timer);
    socket.once("close", () => this.settle(socket));
    return socket;
  };

  /** As mysql2 opens its own socket (lib/base/connection.js). */
  private connect(config: StreamRequest["config"]): net.Socket {
    if (config.socketPath) {
      return net.connect(config.socketPath);
    }
    const socket = net.connect(config.port ?? 3306, config.host);
    if (config.enableKeepAlive) {
      socket.on("connect", () => socket.setKeepAlive(true, config.keepAliveInitialDelay));
    }
    // So that small packets are sent at once.
    socket.setNoDelay(true);
    return socket;
  }

  /**
   * The login on a connection's `stream` is done. That is the socket opened
   * here, over TLS too: mysql2 keeps it as the connection's stream and runs
   * the TLS session on top.
   */
  loggedIn(stream: net.Socket): void {
    this.settle(stream);
  }

  private settle(socket: net.Socket): void {
    clearTimeout(this.loggingIn.get(socket));
    this.loggingIn.delete(socket);
  }

  /** ETIMEDOUT, which a caller reports as a source that cannot be reached, saying how far the connect got. */
  private outOfTime(socket: net.Socket): Error {
    const reached = socket.connecting
      ? "Could not reach the server"
      : socket.bytesRead === 0
        ? "The server accepted the connection, but sent nothing"
        : "The server accepted the connection, but did not finish the login";
    return Object.assign(new Error(`${reached} within ${this.timeoutMs}ms`), { code: "ETIMEDOUT" });
  }
}

/**
 * Close a connection's socket now. mysql2's own `destroy()` only ends the
 * write side and waits for the server to close its end, which a server that
 * has gone quiet never does: the socket stayed open, half closed, one for
 * every attempt.
 */
export function closeSocket(connection: { destroy(): void; stream: { destroy(): void } }): void {
  connection.destroy();
  connection.stream.destroy();
}
