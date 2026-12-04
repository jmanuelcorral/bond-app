/**
 * Host-to-container TCP port tunnel over `docker exec -i` (no published Docker ports).
 *
 * Uses the same 9-byte binary frame protocol as `host-browser.ts`:
 *   [type: u8][connId: u32BE][length: u32BE][payload]
 *
 * Host listens on `127.0.0.1:0` (ephemeral loopback port) and forwards connections through
 * `docker exec -i` to `127.0.0.1:<containerPort>` inside the run container. Supports HTTP,
 * React/Vite HMR WebSockets, and any TCP stream without rewriting URLs or headers.
 */
import net from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';

const FRAME_OPEN = 1;
const FRAME_DATA = 2;
const FRAME_CLOSE = 3;

export interface TunnelInfo {
  run_id: string;
  container_port: number;
  local_port: number;
  url: string;
}

interface ActiveTunnel {
  info: TunnelInfo;
  containerName: string;
  server: net.Server;
  child: ChildProcess;
  conns: Map<number, net.Socket>;
}

function encodeFrame(type: number, id: number, payload?: Buffer): Buffer {
  const p = payload ?? Buffer.alloc(0);
  const h = Buffer.allocUnsafe(9);
  h.writeUInt8(type, 0);
  h.writeUInt32BE(id, 1);
  h.writeUInt32BE(p.length, 5);
  return p.length ? Buffer.concat([h, p]) : h;
}

function decodeFrames(
  buf: Buffer,
  onFrame: (frame: { type: number; id: number; payload: Buffer }) => void,
): Buffer {
  let rest = buf;
  while (rest.length >= 9) {
    const len = rest.readUInt32BE(5);
    if (rest.length < 9 + len) break;
    const type = rest.readUInt8(0);
    const id = rest.readUInt32BE(1);
    const payload = rest.subarray(9, 9 + len);
    rest = rest.subarray(9 + len);
    onFrame({ type, id, payload });
  }
  return rest;
}

/**
 * Container-side relay (`node -e`): connects to `127.0.0.1:<port>` inside the container
 * for each `FRAME_OPEN` received from stdin and multiplexes data back over stdout.
 */
function tunnelInContainer() {
  const netMod = require('net');
  const port = Number(process.argv[1]);
  const conns = new Map();

  const send = (type: number, id: number, payload?: Buffer) => {
    const p = payload || Buffer.alloc(0);
    const h = Buffer.alloc(9);
    h.writeUInt8(type, 0);
    h.writeUInt32BE(id, 1);
    h.writeUInt32BE(p.length, 5);
    process.stdout.write(Buffer.concat([h, p]));
  };

  let buf: Buffer = Buffer.alloc(0);
  process.stdin.on('data', (chunk: Buffer) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (buf.length >= 9) {
      const len = buf.readUInt32BE(5);
      if (buf.length < 9 + len) break;
      const type = buf.readUInt8(0);
      const id = buf.readUInt32BE(1);
      const payload = buf.subarray(9, 9 + len);
      buf = buf.subarray(9 + len);

      if (type === 1) {
        const sock = netMod.connect({ host: '127.0.0.1', port });
        conns.set(id, sock);
        sock.on('data', (d: Buffer) => send(2, id, d));
        sock.on('close', () => {
          if (conns.delete(id)) send(3, id);
        });
        sock.on('error', () => {
          if (conns.delete(id)) send(3, id);
          sock.destroy();
        });
      } else {
        const sock = conns.get(id);
        if (!sock) continue;
        if (type === 2) sock.write(payload);
        else if (type === 3) {
          conns.delete(id);
          sock.end();
        }
      }
    }
  });

  process.stdin.on('end', () => {
    for (const s of conns.values()) s.destroy();
    process.exit(0);
  });
}

export function tunnelCommand(port: number): string[] {
  return ['node', '-e', `(${tunnelInContainer.toString()})()`, String(port)];
}

export function validateTunnelPort(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error("'port' must be an integer between 1 and 65535");
  }
  return n;
}

export class PortTunnelManager {
  private tunnels = new Map<string, ActiveTunnel>();
  private inFlight = new Map<string, Promise<TunnelInfo>>();
  private stopped = false;

  private opts: {
    spawnTunnel?: (containerName: string, containerPort: number) => ChildProcess;
    log?: (line: string) => void;
  };

  constructor(
    opts: {
      spawnTunnel?: (containerName: string, containerPort: number) => ChildProcess;
      log?: (line: string) => void;
    } = {},
  ) {
    this.opts = opts;
  }

  private key(runId: string, containerPort: number): string {
    return `${runId}:${containerPort}`;
  }

  private log(line: string): void {
    (this.opts.log ?? ((l: string) => console.log(`[bond-app] tunnel: ${l}`)))(line);
  }

  private defaultSpawn(containerName: string, containerPort: number): ChildProcess {
    return spawn(
      'docker',
      ['exec', '-i', '-u', 'runner', containerName, ...tunnelCommand(containerPort)],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
  }

  /** Open (or reuse) a loopback tunnel to `127.0.0.1:<containerPort>` inside the run container. */
  async open(runId: string, containerName: string, rawPort: number, rawLocalPort?: number): Promise<TunnelInfo> {
    if (this.stopped) throw new Error('PortTunnelManager is stopped');
    const containerPort = validateTunnelPort(rawPort);
    const requestedLocalPort = rawLocalPort !== undefined ? validateTunnelPort(rawLocalPort) : 0;
    const k = this.key(runId, containerPort);

    const existing = this.tunnels.get(k);
    if (existing) {
      if (!requestedLocalPort || existing.info.local_port === requestedLocalPort) {
        return existing.info;
      }
      await this.close(runId, containerPort);
    }

    const pending = this.inFlight.get(k);
    if (pending) return pending;

    const promise = this.startTunnel(k, runId, containerName, containerPort, requestedLocalPort).finally(() => {
      this.inFlight.delete(k);
    });
    this.inFlight.set(k, promise);
    return promise;
  }

  private async startTunnel(
    k: string,
    runId: string,
    containerName: string,
    containerPort: number,
    requestedLocalPort: number,
  ): Promise<TunnelInfo> {
    const conns = new Map<number, net.Socket>();
    let nextId = 1;

    const child = (this.opts.spawnTunnel ?? ((c, p) => this.defaultSpawn(c, p)))(containerName, containerPort);
    const send = (type: number, id: number, payload?: Buffer) => {
      if (!child.stdin?.writable) return;
      try {
        child.stdin.write(encodeFrame(type, id, payload));
      } catch {
        // stream closed
      }
    };

    const server = net.createServer((sock) => {
      const id = nextId++;
      conns.set(id, sock);
      send(FRAME_OPEN, id);
      sock.on('data', (d) => send(FRAME_DATA, id, d));
      sock.on('close', () => {
        if (conns.delete(id)) send(FRAME_CLOSE, id);
      });
      sock.on('error', () => sock.destroy());
    });

    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(requestedLocalPort, '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      });
    } catch (err: unknown) {
      try { child.kill(); } catch {}
      const code = (err as { code?: string }).code;
      if (code === 'EADDRINUSE' && requestedLocalPort > 0) {
        throw new Error(`El puerto local ${requestedLocalPort} ya está ocupado en 127.0.0.1`);
      }
      throw err;
    }

    const addr = server.address() as net.AddressInfo;
    const localPort = addr.port;
    const info: TunnelInfo = {
      run_id: runId,
      container_port: containerPort,
      local_port: localPort,
      url: `http://127.0.0.1:${localPort}`,
    };

    const active: ActiveTunnel = { info, containerName, server, child, conns };
    this.tunnels.set(k, active);

    let buf: Buffer = Buffer.alloc(0);
    child.stdout?.on('data', (chunk: Buffer) => {
      buf = decodeFrames(buf.length ? Buffer.concat([buf, chunk]) : chunk, (f) => {
        const conn = conns.get(f.id);
        if (!conn) return;
        if (f.type === FRAME_DATA) conn.write(f.payload);
        else if (f.type === FRAME_CLOSE) {
          conns.delete(f.id);
          conn.end();
        }
      });
    });

    let stderr = '';
    child.stderr?.on('data', (d: Buffer) => {
      stderr = (stderr + String(d)).slice(-500);
    });

    const cleanup = () => {
      if (this.tunnels.get(k) === active) {
        this.tunnels.delete(k);
      }
      for (const c of conns.values()) c.destroy();
      conns.clear();
      try {
        server.close();
      } catch {
        // ignore
      }
    };

    child.on('exit', (code) => {
      cleanup();
      if (code && !this.stopped) {
        this.log(`tunnel ${runId}:${containerPort} exited (${code}): ${stderr.trim()}`);
      }
    });
    child.on('error', (err) => {
      cleanup();
      this.log(`tunnel ${runId}:${containerPort} error: ${err.message}`);
    });

    return info;
  }

  list(runId: string): TunnelInfo[] {
    const out: TunnelInfo[] = [];
    for (const t of this.tunnels.values()) {
      if (t.info.run_id === runId) out.push(t.info);
    }
    return out.sort((a, b) => a.container_port - b.container_port);
  }

  async close(runId: string, rawPort: number): Promise<boolean> {
    const port = validateTunnelPort(rawPort);
    const k = this.key(runId, port);
    const active = this.tunnels.get(k);
    if (!active) return false;
    this.tunnels.delete(k);
    for (const c of active.conns.values()) c.destroy();
    active.conns.clear();
    try {
      active.child.kill();
    } catch {
      // ignore
    }
    await new Promise<void>((resolve) => {
      try {
        active.server.close(() => resolve());
      } catch {
        resolve();
      }
    });
    return true;
  }

  async closeRun(runId: string): Promise<void> {
    const ports = this.list(runId).map((t) => t.container_port);
    await Promise.all(ports.map((p) => this.close(runId, p)));
  }

  async closeAll(): Promise<void> {
    this.stopped = true;
    const keys = [...this.tunnels.values()].map((t) => ({ runId: t.info.run_id, port: t.info.container_port }));
    await Promise.all(keys.map(({ runId, port }) => this.close(runId, port)));
  }
}
