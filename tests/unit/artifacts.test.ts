import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import {
  ARTIFACTS_DIR,
  ArtifactNotFoundError,
  ArtifactTooLargeError,
  ArtifactValidationError,
  archiveArtifacts,
  listArtifacts,
  mimeForArtifact,
  readArtifact,
  renderArtifactsPage,
  sanitizeArtifactPath,
} from '../../src/core/artifacts.ts';
import { initDatabase } from '../../src/db/database.ts';
import { TicketRepository } from '../../src/db/ticket-repo.ts';
import { RunRepository } from '../../src/db/run-repo.ts';
import { SettingsRepository } from '../../src/db/settings-repo.ts';
import { EventRepository } from '../../src/db/event-repo.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import { DockerClient } from '../../src/runner/docker-client.ts';
import { Orchestrator } from '../../src/core/orchestrator.ts';
import { createServer } from '../../src/server/app.ts';
import { loadConfig } from '../../src/config.ts';
import { FakeHcClient } from '../helpers/fake-hc.ts';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

class FakeArtifactsDocker extends DockerClient {
  files = new Map<string, Buffer>([
    ['playwright-report/index.html', Buffer.from('<html><body><h1>OK</h1></body></html>', 'utf8')],
    ['screenshots/shot.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
  ]);
  override async exec(_ctr: string, command: string[]) {
    // List script
    if (command[0] === 'node' && command[1] === '-e' && command.length === 4 && command[3] === ARTIFACTS_DIR) {
      const list = [...this.files.entries()].map(([p, buf]) => ({
        path: p,
        size: buf.length,
        modified_at: '2026-12-01T07:00:00.000Z',
      }));
      return { stdout: JSON.stringify(list), stderr: '', exitCode: 0 };
    }
    // Read script
    if (command[0] === 'node' && command[1] === '-e' && command.length === 6 && command[3] === ARTIFACTS_DIR) {
      const rel = command[4];
      const max = Number(command[5]);
      if (rel === 'escape') return { stdout: '', stderr: '', exitCode: 3 };
      const buf = this.files.get(rel);
      if (!buf) return { stdout: '', stderr: '', exitCode: 2 };
      if (max > 0 && buf.length > max) return { stdout: '', stderr: `TOO_LARGE:${buf.length}`, exitCode: 4 };
      return { stdout: buf.toString('base64'), stderr: '', exitCode: 0 };
    }
    // Archive command
    if (command[0] === 'sh' && command[4] === ARTIFACTS_DIR) {
      return { stdout: Buffer.from('FAKE_TAR_GZ').toString('base64'), stderr: '', exitCode: 0 };
    }
    return { stdout: '', stderr: '', exitCode: 0 };
  }
}

describe('artifacts core helpers', () => {
  it('sanitizes relative paths and blocks traversal', () => {
    assert.strictEqual(sanitizeArtifactPath('report.html'), 'report.html');
    assert.strictEqual(sanitizeArtifactPath('playwright-report/index.html'), 'playwright-report/index.html');
    for (const bad of ['', '/', '../secret', 'a/../../secret', '%2e%2e/secret', 'a\\b', 'a\0b', 'dir/']) {
      assert.strictEqual(sanitizeArtifactPath(bad), null, bad);
    }
  });

  it('detects MIME types and lists/reads/archives via docker exec without binary corruption', async () => {
    assert.strictEqual(mimeForArtifact('index.html'), 'text/html; charset=utf-8');
    assert.strictEqual(mimeForArtifact('shot.png'), 'image/png');
    assert.strictEqual(mimeForArtifact('unknown.bin'), 'application/octet-stream');

    const docker = new FakeArtifactsDocker();
    const list = await listArtifacts(docker, 'ctr-1');
    assert.strictEqual(list.length, 2);
    const png = await readArtifact(docker, 'ctr-1', 'screenshots/shot.png');
    assert.deepStrictEqual(png.content, docker.files.get('screenshots/shot.png'));
    assert.strictEqual(png.mime, 'image/png');

    await assert.rejects(() => readArtifact(docker, 'ctr-1', '../etc/passwd'), ArtifactValidationError);
    await assert.rejects(() => readArtifact(docker, 'ctr-1', 'escape'), ArtifactValidationError);
    await assert.rejects(() => readArtifact(docker, 'ctr-1', 'missing.txt'), ArtifactNotFoundError);
    docker.files.set('huge.bin', Buffer.alloc(101 * 1024 * 1024));
    await assert.rejects(() => readArtifact(docker, 'ctr-1', 'huge.bin'), ArtifactTooLargeError);

    const tarGz = await archiveArtifacts(docker, 'ctr-1');
    assert.strictEqual(tarGz.toString('utf8'), 'FAKE_TAR_GZ');
  });

  it('escapes HTML in renderArtifactsPage', () => {
    const html = renderArtifactsPage({
      runId: 'run-1',
      title: '<script>alert(1)</script>',
      artifacts: [{ path: 'a<b>.html', size: 120, modified_at: '2026-12-01T07:00:00.000Z', mime: 'text/html; charset=utf-8' }],
    });
    assert.ok(!html.includes('<script>alert(1)</script>'));
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(html.includes('Ver / Imprimir'));
    assert.ok(html.includes('Descargar todo (.tar.gz)'));
  });
});

describe('artifacts HTTP API & web viewer', () => {
  it('serves API + cookie-authenticated web viewer while preserving N6 token rules', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-test-artifacts-'));
    cleanups.push(() => fs.rmSync(tempDir, { recursive: true, force: true }));
    const db = initDatabase(':memory:');
    const token = 'tok-' + 'a'.repeat(32);
    const orch = new Orchestrator(
      new TicketRepository(db),
      new RunRepository(db),
      new SettingsRepository(db),
      new EventBus(new EventRepository(db)),
      new FakeArtifactsDocker(),
      loadConfig({ dataDir: tempDir, dbPath: ':memory:', authToken: token, reconcileIntervalMs: 0 }),
      undefined,
      new FakeHcClient()
    );
    const tk = orch.ticketRepo.create({ id: 'tk-art', title: 'Tests report', repo_url: 'https://github.com/o/r.git', agent: 'pi' });
    const run = orch.createRun(tk.id);
    orch.runRepo.update(run.id, { state: 'running', container_name: 'ctr-art' });

    const server = createServer(orch);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    // Unauthenticated viewer & API return 401; ?token= is still rejected outside SSE.
    assert.strictEqual((await fetch(`${base}/api/v1/runs/${run.id}/artifacts`)).status, 401);
    assert.strictEqual((await fetch(`${base}/runs/${run.id}/artifacts/`)).status, 401);
    assert.strictEqual((await fetch(`${base}/runs/${run.id}/artifacts/?token=${token}`)).status, 401);

    // API list works with Bearer token.
    const apiRes = await fetch(`${base}/api/v1/runs/${run.id}/artifacts`, { headers: { Authorization: `Bearer ${token}` } });
    assert.strictEqual(apiRes.status, 200);
    const apiBody = (await apiRes.json()) as { dir: string; artifacts: Array<{ path: string }> };
    assert.strictEqual(apiBody.dir, ARTIFACTS_DIR);
    assert.strictEqual(apiBody.artifacts.length, 2);

    // Session handshake exchanges ?s= for an HttpOnly cookie and strips ?s= via 302.
    const sessRes = await fetch(`${base}/api/v1/runs/${run.id}/artifacts/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.strictEqual(sessRes.status, 200);
    const { url } = (await sessRes.json()) as { url: string };
    const authStep = await fetch(url, { redirect: 'manual' });
    assert.strictEqual(authStep.status, 302);
    const cookie = authStep.headers.get('set-cookie')?.split(';')[0] ?? '';
    assert.ok(cookie.startsWith('bond_artifacts_sid='));

    // Viewer HTML, raw binary PNG, download header, and tar.gz archive work with the cookie.
    const pageRes = await fetch(`${base}/runs/${run.id}/artifacts/`, { headers: { Cookie: cookie } });
    assert.strictEqual(pageRes.status, 200);
    assert.match(await pageRes.text(), /playwright-report\/index\.html/);

    const rawRes = await fetch(`${base}/runs/${run.id}/artifacts/raw/screenshots/shot.png`, { headers: { Cookie: cookie } });
    assert.strictEqual(rawRes.status, 200);
    assert.strictEqual(rawRes.headers.get('content-type'), 'image/png');
    assert.match(String(rawRes.headers.get('content-disposition')), /^inline;/);

    const dlRes = await fetch(`${base}/runs/${run.id}/artifacts/raw/playwright-report/index.html?download=1`, { headers: { Cookie: cookie } });
    assert.strictEqual(dlRes.status, 200);
    assert.match(String(dlRes.headers.get('content-disposition')), /^attachment;/);

    const tarRes = await fetch(`${base}/runs/${run.id}/artifacts/archive.tar.gz`, { headers: { Cookie: cookie } });
    assert.strictEqual(tarRes.status, 200);
    assert.strictEqual(await tarRes.text(), 'FAKE_TAR_GZ');
  });
});
