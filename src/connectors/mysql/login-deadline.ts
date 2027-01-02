import net from "node:net";
import { DATABASES } from "../databases.js";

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
 * The sockets of one source's connections, each with a limit on its login,
 * and on the statements that set it up after that.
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
 *
 * A pool connection is sent its setup statements as soon as it is logged in,
 * ahead of its caller's first statement, and mysql2 times none of them (a
 * statement's own `timeout` starts only once it is the one being sent). A
 * server that went quiet under one held the caller, the pool slot and
 * `pool.end()` alike. So a connection `settingUp` has `timeoutMs` again to
 * answer them, and is destroyed the same way when it does not.
 */
export class LoginDeadline {
  /** The sockets opened here that have not closed. */
  private readonly sockets = new WeakSet<net.Socket>();
  /** The ones being waited on, each with the timer that ends the wait. */
  private readonly waiting = new Map<net.Socket, NodeJS.Timeout>();

  constructor(private readonly timeoutMs: number) {}

  /** mysql2's `stream` option: the socket for a new connection. */
  readonly open = ({ config }: StreamRequest): net.Socket => {
    const socket = this.connect(config);

    this.sockets.add(socket);
    this.limit(socket, () => this.loginOutOfTime(socket));
    socket.once("close", () => {
      this.settle(socket);
      this.sockets.delete(socket);
    });
    return socket;
  };

  /** As mysql2 opens its own socket (lib/base/connection.js). */
  private connect(config: StreamRequest["config"]): net.Socket {
    if (config.socketPath) {
      return net.connect(config.socketPath);
    }
    const socket = net.connect(config.port ?? DATABASES.mysql.port, config.host);
    if (config.enableKeepAlive) {
      socket.on("connect", () => socket.setKeepAlive(true, config.keepAliveInitialDelay));
    }
    // So that small packets are sent at once.
    socket.setNoDelay(true);
    return socket;
  }

  /** The login on a connection's `stream` is done. */
  loggedIn(stream: net.Socket): void {
    this.settle(this.socketOf(stream));
  }

  /**
   * The connection on `stream`, logged in, has been sent the statements that
   * set it up. Returns what to call once the server has answered the last of
   * them: until then the connection has `timeoutMs`.
   */
  settingUp(stream: net.Socket): () => void {
    const socket = this.socketOf(stream);
    // Only a socket opened here: there is no closing anything else.
    if (this.sockets.has(socket)) {
      this.limit(socket, () => this.outOfTime("Logged in, but the server did not answer the session setup"));
    }
    return () => this.settle(socket);
  }

  /**
   * The socket a connection's `stream` runs on. Over TLS, mysql2 up to 3.14.3
   * keeps the socket as the stream, and later versions put the TLS session in
   * its place. Node has the socket under a session in `_parent`, which its
   * typings leave out.
   */
  private socketOf(stream: net.Socket & { _parent?: net.Socket | null }): net.Socket {
    return stream._parent ?? stream;
  }

  /** Destroy `socket` with `error()` unless it is settled within `timeoutMs`. */
  private limit(socket: net.Socket, error: () => Error): void {
    this.settle(socket);
    this.waiting.set(
      socket,
      setTimeout(() => socket.destroy(error()), this.timeoutMs)
    );
  }

  private settle(socket: net.Socket): void {
    clearTimeout(this.waiting.get(socket));
    this.waiting.delete(socket);
  }

  /** How far a login that ran out of time got. */
  private loginOutOfTime(socket: net.Socket): Error {
    return this.outOfTime(
      socket.connecting
        ? "Could not reach the server"
        : socket.bytesRead === 0
          ? "The server accepted the connection, but sent nothing"
          : "The server accepted the connection, but did not finish the login"
    );
  }

  /**
   * ETIMEDOUT, which a caller reports as a source that cannot be reached.
   *
   * The code is a property that takes a write and keeps its value. While TLS
   * is negotiating, mysql2 gives whatever ended the connection the code
   * HANDSHAKE_SSL_ERROR, by assigning it on the error itself: a login that
   * ran out of time then read as a TLS failure, which is not reported as an
   * unreachable source. A TLS failure of its own (a certificate that does
   * not verify) is another error, and keeps that code.
   */
  private outOfTime(reached: string): Error {
    return Object.defineProperty(new Error(`${reached} within ${this.timeoutMs}ms`), "code", {
      get: () => "ETIMEDOUT",
      // Not left out: mysql2 assigns in strict mode, where a property with no
      // setter throws.
      set: () => {},
      enumerable: true,
    });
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
