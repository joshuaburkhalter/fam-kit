import type { Server as HttpServer } from 'node:http';
import type { Server as HttpsServer } from 'node:https';
import type { WebSocketServer } from 'ws';

export interface SondeAgentOptions {
  path?: string;
  token?: string | null;
  intervalMs?: number;
}

export function attachSondeAgent(
  server: HttpServer | HttpsServer,
  options?: SondeAgentOptions
): WebSocketServer;
