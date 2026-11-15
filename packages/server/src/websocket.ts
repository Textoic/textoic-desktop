import {
  AbstractMessageReader,
  AbstractMessageWriter,
  type DataCallback,
  type Disposable,
  type Message,
  type MessageReader,
  type MessageWriter,
} from "vscode-jsonrpc/node";
import { createConnection, type Connection } from "vscode-languageserver/node";
import type { WebSocket } from "ws";

/**
 * Queues messages from the moment the socket is wrapped. The server awaits the
 * settings before it calls `listen()`, and a client's `initialize` can arrive in
 * that gap; dropping it leaves the client waiting for an answer forever.
 */
class WebSocketMessageReader extends AbstractMessageReader implements MessageReader {
  private readonly socket: WebSocket;
  private readonly early: unknown[] = [];
  private deliver: ((data: unknown) => void) | null = null;
  private readonly onMessage = (data: unknown) => (this.deliver ? this.deliver(data) : this.early.push(data));

  constructor(socket: WebSocket) {
    super();
    this.socket = socket;
    this.socket.on("message", this.onMessage);
  }

  listen(callback: DataCallback): Disposable {
    this.deliver = (data: unknown) => {
      try {
        callback(JSON.parse(String(data)) as Message);
      } catch (cause) {
        this.fireError(cause);
      }
    };
    this.early.splice(0).forEach(this.deliver);
    const onClose = () => this.fireClose();
    const onError = (error: Error) => this.fireError(error);
    this.socket.on("close", onClose);
    this.socket.on("error", onError);
    return {
      dispose: () => {
        this.deliver = null;
        this.socket.off("message", this.onMessage);
        this.socket.off("close", onClose);
        this.socket.off("error", onError);
      },
    };
  }
}

class WebSocketMessageWriter extends AbstractMessageWriter implements MessageWriter {
  private readonly socket: WebSocket;
  private errors = 0;

  constructor(socket: WebSocket) {
    super();
    this.socket = socket;
  }

  async write(message: Message): Promise<void> {
    if (this.socket.readyState !== this.socket.OPEN) {
      return;
    }

    await new Promise<void>((resolve) => {
      this.socket.send(JSON.stringify(message), (error) => {
        if (error) {
          this.errors += 1;
          this.fireError(error, message, this.errors);
        }

        resolve();
      });
    });
  }

  end(): void {
    return undefined;
  }
}

export const connectionOverWebSocket = (socket: WebSocket): Connection =>
  createConnection(new WebSocketMessageReader(socket), new WebSocketMessageWriter(socket));
