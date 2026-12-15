import type { WSContext } from "hono/ws";
import { sanitizeCommand } from "../utils/sanitize";
import { sanitizeAndMask, systemOutputSecrets } from "./output-masking";

export type WsMessage =
  | { type: "reset" }
  | { type: "started"; command: string; pkgManager: string; startedAt: string }
  | { type: "output"; data: string; stream: "stdout" | "stderr" }
  | { type: "phase"; phase: string }
  | {
      type: "done";
      success: boolean;
      warning?: boolean;
      /** How the last step ended, when that differs from the operation, such as a refresh after failed restarts. */
      stepStatus?: "success" | "warning" | "failed" | "cancelled" | "started";
      completedAt: string;
    }
  | { type: "error"; message: string }
  | { type: "warning"; message: string };

interface SystemStream {
  buffer: WsMessage[];
  subscribers: Set<WSContext>;
  /**
   * Masks the sudo password in the step that runs. It lasts until the step
   * ends, not only until a warning such as a lost connection: a password split
   * across a reconnect is still caught. Read anew for each step.
   */
  masking?: {
    secrets: string[];
    pending: Record<"stdout" | "stderr", string>;
  };
}

const streams = new Map<number, SystemStream>();

function getOrCreate(systemId: number): SystemStream {
  let stream = streams.get(systemId);
  if (!stream) {
    stream = { buffer: [], subscribers: new Set() };
    streams.set(systemId, stream);
  }
  return stream;
}

/** Subscribe a WebSocket client. Replays full buffered history immediately. */
export function subscribe(systemId: number, ws: WSContext): void {
  const stream = getOrCreate(systemId);
  stream.subscribers.add(ws);

  try {
    ws.send(JSON.stringify({ type: "reset" }));
  } catch {
    stream.subscribers.delete(ws);
    return;
  }

  for (const msg of stream.buffer) {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // client disconnected during replay
    }
  }
}

/** Remove a WebSocket client from a system's subscribers. */
export function unsubscribe(systemId: number, ws: WSContext): void {
  const stream = streams.get(systemId);
  if (stream) {
    stream.subscribers.delete(ws);
  }
}

function streamMasking(systemId: number, stream: SystemStream): NonNullable<SystemStream["masking"]> {
  if (!stream.masking) {
    const secrets = systemOutputSecrets(systemId);
    stream.masking = {
      secrets,
      pending: { stdout: "", stderr: "" },
    };
  }
  return stream.masking;
}

// Only complete lines are sanitized and masked: a chunk like "password=x" alone
// would hide the prefix the next chunk needs to match.
function maskOutput(text: string, secrets: string[]): string {
  return sanitizeAndMask(text, secrets);
}

// Keep an unfinished PEM block together even when its lines arrive separately.
const PRIVATE_KEY_START = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const PRIVATE_KEY_END = /-----END [A-Z ]*PRIVATE KEY-----/;

function maskMessage(systemId: number, stream: SystemStream, msg: WsMessage): WsMessage | null {
  switch (msg.type) {
    case "started":
      return { ...msg, command: sanitizeCommand(msg.command) };
    case "output": {
      const { pending, secrets } = streamMasking(systemId, stream);
      const end = Math.max(msg.data.lastIndexOf("\n"), msg.data.lastIndexOf("\r")) + 1;
      if (!end) {
        pending[msg.stream] += msg.data;
        return null;
      }
      let complete = pending[msg.stream] + msg.data.slice(0, end);
      pending[msg.stream] = msg.data.slice(end);
      const begin = complete.lastIndexOf("-----BEGIN ");
      if (begin >= 0 && PRIVATE_KEY_START.test(complete.slice(begin)) && !PRIVATE_KEY_END.test(complete.slice(begin))) {
        pending[msg.stream] = complete.slice(begin) + pending[msg.stream];
        complete = complete.slice(0, begin);
      }
      const data = maskOutput(complete, secrets);
      return data ? { ...msg, data } : null;
    }
    case "error":
    case "warning":
      return { ...msg, message: maskOutput(msg.message, streamMasking(systemId, stream).secrets) };
    default:
      return msg;
  }
}

/** Ends the step's masking, sending what it held back: the stream it belonged to has ended. */
function flushMasking(stream: SystemStream): void {
  const masking = stream.masking;
  if (!masking) return;
  stream.masking = undefined;
  for (const name of ["stdout", "stderr"] as const) {
    // At EOF even a truncated key must stay hidden.
    const tail = maskOutput(masking.pending[name], masking.secrets);
    const begin = tail.search(PRIVATE_KEY_START);
    const rest = begin < 0 ? tail : tail.slice(0, begin) + "[REDACTED PRIVATE KEY]";
    if (rest) send(stream, { type: "output", data: rest, stream: name });
  }
}

/** Push a message to all subscribers and append to buffer. */
export function publish(systemId: number, msg: WsMessage): void {
  const stream = getOrCreate(systemId);
  if (msg.type === "started" || msg.type === "done") flushMasking(stream);
  const masked = maskMessage(systemId, stream, msg);
  if (masked) send(stream, masked);
}

/** Sends a message that is already sanitized and masked. */
function send(stream: SystemStream, msg: WsMessage): void {
  stream.buffer.push(msg);
  const json = JSON.stringify(msg);
  for (const ws of stream.subscribers) {
    try {
      ws.send(json);
    } catch {
      stream.subscribers.delete(ws);
    }
  }
}

/** Clear buffer for a system. Called when a new operation starts.
 *  Broadcasts a "reset" message to existing subscribers so they clear local state. */
export function resetStream(systemId: number): void {
  const stream = streams.get(systemId);
  if (stream) {
    const json = JSON.stringify({ type: "reset" });
    for (const ws of stream.subscribers) {
      try {
        ws.send(json);
      } catch {
        stream.subscribers.delete(ws);
      }
    }
    stream.buffer = [];
    // What an earlier operation held back is not shown in the next one.
    stream.masking = undefined;
  }
}

/** Full cleanup: close all subscribers and remove the stream. */
export function removeStream(systemId: number): void {
  const stream = streams.get(systemId);
  if (stream) {
    for (const ws of stream.subscribers) {
      try {
        ws.close(1000, "stream removed");
      } catch {}
    }
    streams.delete(systemId);
  }
}
