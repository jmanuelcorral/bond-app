import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';

import { PortTunnelManager, tunnelCommand, validateTunnelPort } from '../../src/core/port-tunnel.ts';

describe('port-tunnel', () => {
  it('validateTunnelPort accepts 1..65535 and rejects invalid values', () => {
    assert.equal(validateTunnelPort(80), 80);
    assert.equal(validateTunnelPort('5173'), 5173);
    assert.equal(validateTunnelPort(65535), 65535);
    for (const bad of [0, -1, 65536, 1.5, 'abc', '', null, undefined]) {
      assert.throws(() => validateTunnelPort(bad), /port/i);
    }
  });

  it('tunnels HTTP traffic end-to-end over stdin/stdout relay, is idempotent, and closes cleanly', async () => {
    const target = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, path: req.url }));
    });
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    const targetPort = (target.address() as { port: number }).port;

    const mgr = new PortTunnelManager({
      spawnTunnel: (_containerName, containerPort) => {
        const [cmd, ...args] = tunnelCommand(containerPort);
        return spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
      },
      log: () => {},
    });

    try {
      const info1 = await mgr.open('run-1', 'fake-container', targetPort);
      assert.equal(info1.run_id, 'run-1');
      assert.equal(info1.container_port, targetPort);
      assert.match(info1.url, /^http:\/\/127\.0\.0\.1:\d+$/);

      // Idempotent second call returns the same tunnel.
      const info2 = await mgr.open('run-1', 'fake-container', targetPort);
      assert.equal(info2.local_port, info1.local_port);

      assert.equal(mgr.list('run-1').length, 1);

      const res = await fetch(`${info1.url}/qa/index.html`);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true, path: '/qa/index.html' });

      assert.equal(await mgr.close('run-1', targetPort), true);
      assert.equal(await mgr.close('run-1', targetPort), false);
      assert.equal(mgr.list('run-1').length, 0);

      // Explicit localPort (e.g. 1:1 mapping): find a free loopback port first.
      const probe = http.createServer();
      await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
      const wantedLocal = (probe.address() as { port: number }).port;
      await new Promise<void>((resolve) => probe.close(() => resolve()));

      const exactInfo = await mgr.open('run-1', 'fake-container', targetPort, wantedLocal);
      assert.equal(exactInfo.local_port, wantedLocal);
      assert.equal(exactInfo.url, `http://127.0.0.1:${wantedLocal}`);

      const resExact = await fetch(`${exactInfo.url}/exact`);
      assert.equal(resExact.status, 200);
      assert.deepEqual(await resExact.json(), { ok: true, path: '/exact' });

      // Attempting to bind another tunnel to the same busy localPort fails clearly.
      await assert.rejects(
        () => mgr.open('run-2', 'fake-container-2', targetPort, wantedLocal),
        /ya está ocupado/i,
      );
    } finally {
      await mgr.closeAll();
      await new Promise<void>((resolve) => target.close(() => resolve()));
    }
  });
});
