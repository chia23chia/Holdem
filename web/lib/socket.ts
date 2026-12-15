import { io, type Socket } from 'socket.io-client';
import type {
  ClientToServerEvents,
  ServerToClientEvents,
} from '@holdem/shared';

export type TypedSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

const SOCKET_URL =
  process.env.NEXT_PUBLIC_SOCKET_URL ?? 'http://localhost:3001';

async function fetchSocketToken(): Promise<string> {
  const res = await fetch('/api/socket-token');
  if (!res.ok) throw new Error(`socket-token ${res.status}`);
  const { token } = (await res.json()) as { token: string };
  return token;
}

// Opens the socket with a short-lived JWT from /api/socket-token.
//
// `auth` is a function so every (re)connect handshakes with a FRESH token: the
// JWT only lives 60s, and Socket.IO does not retry after the server rejects a
// handshake, so reusing the first token left players stuck on 「連線中…」 after
// any network drop.
export async function connectSocket(): Promise<TypedSocket> {
  const socket: TypedSocket = io(SOCKET_URL, {
    auth: (cb) => {
      const engine = socket.io.engine;
      fetchSocketToken().then(
        (token) => {
          // Connection dropped again while fetching — the next one has its
          // own auth call; answering here would handshake twice.
          if (socket.io.engine === engine) cb({ token });
        },
        (err) => {
          console.error('socket token refresh failed', err);
          // Drop this connection so Socket.IO's normal reconnect loop retries.
          if (socket.io.engine === engine) engine.close();
        },
      );
    },
    transports: ['websocket'],
  });
  return socket;
}
