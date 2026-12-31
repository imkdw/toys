import { createServer } from 'node:http';
import { connect, isIP, type AddressInfo, type Socket } from 'node:net';
import { guardedLookup, isPublicAddress } from './net.ts';

export interface Gate {
  port: number;
  close(): void;
}

export function mayConnect(target: string): { host: string; port: number } | null {
  if (!URL.canParse(`https://${target}`)) return null;
  const url = new URL(`https://${target}`);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if ((url.port || '443') !== '443' || !host || (isIP(host) !== 0 && !isPublicAddress(host))) return null;
  return { host, port: 443 };
}

export async function openGate(): Promise<Gate> {
  const sockets = new Set<Socket>();
  const server = createServer((_, res) => res.writeHead(403).end());
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('connect', (req, client: Socket, head: Buffer) => {
    client.on('error', () => client.destroy());
    const target = mayConnect(req.url ?? '');
    if (!target) return void client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    const remote = connect({ ...target, lookup: guardedLookup() });
    sockets.add(remote);
    remote.on('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) remote.write(head);
      remote.pipe(client).pipe(remote);
    });
    remote.on('error', () => client.destroy());
    remote.on('close', () => {
      sockets.delete(remote);
      client.destroy();
    });
    client.on('close', () => remote.destroy());
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    close() {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}
