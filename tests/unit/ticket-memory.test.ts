// Ticket 4ba169ec: per-ticket container memory (memory_gib, whole GiB, min 2).
// Repo validation + mapping, the container's memory at creation, and the live change
// through `docker update` without a restart.
import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { initDatabase } from '../../src/db/database.ts';
import { TicketRepository } from '../../src/db/ticket-repo.ts';
import { RunRepository } from '../../src/db/run-repo.ts';
import { EventRepository } from '../../src/db/event-repo.ts';
import { SettingsRepository } from '../../src/db/settings-repo.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import { Orchestrator, ticketMemory, NotFoundError } from '../../src/core/orchestrator.ts';
import { loadConfig } from '../../src/config.ts';
import type { DockerClient } from '../../src/runner/docker-client.ts';
import type { HcClient } from '../../src/runner/hc-client.ts';

function makeHarness() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-memory-unit-'));
  const db = initDatabase(':memory:');
  const ticketRepo = new TicketRepository(db);
  const runRepo = new RunRepository(db);
  const eventRepo = new EventRepository(db);
  const settingsRepo = new SettingsRepository(db);
  const eventBus = new EventBus(eventRepo);
  const config = loadConfig({ dataDir: tempDir, dbPath: ':memory:', agentCommand: ['bash'], memory: '3g' });

  const memoryUpdates: Array<{ container: string; memory: string }> = [];

  const dockerClient = {
    async updateContainerMemory(container: string, memory: string) {
      memoryUpdates.push({ container, memory });
    },
    async listManagedContainers() { return []; },
  } as unknown as DockerClient;

  const hcClient = {
    async listMachines() { return []; },
  } as unknown as HcClient;

  const orchestrator = new Orchestrator(ticketRepo, runRepo, settingsRepo, eventBus, dockerClient, config, undefined, hcClient);
  const cleanup = () => fs.rmSync(tempDir, { recursive: true, force: true });
  return { orchestrator, ticketRepo, runRepo, config, memoryUpdates, cleanup, db };
}

const ticketInput = { title: 't', repo_url: 'https://github.com/org/repo.git', bondify: false };

describe('Ticket 4ba169ec: memory_gib on the ticket', () => {
  it('defaults to null (inherits the orchestrator\'s memory) and round-trips through create/update', () => {
    const h = makeHarness();
    try {
      const plain = h.ticketRepo.create({ ...ticketInput, title: 'plain' });
      assert.strictEqual(plain.memory_gib, null);

      const big = h.ticketRepo.create({ ...ticketInput, title: 'big', memory_gib: 4 });
      assert.strictEqual(big.memory_gib, 4);
      assert.strictEqual(h.ticketRepo.get(big.id)?.memory_gib, 4);

      const changed = h.ticketRepo.update(big.id, { memory_gib: 16 });
      assert.strictEqual(changed?.memory_gib, 16);

      const back = h.ticketRepo.update(big.id, { memory_gib: null });
      assert.strictEqual(back?.memory_gib, null, 'null clears it: back to inheriting');
      // An update that does not touch memory keeps the fixed size.
      const kept = h.ticketRepo.update(big.id, { title: 'big again' });
      assert.strictEqual(kept?.memory_gib, null);
      h.ticketRepo.update(big.id, { memory_gib: 8 });
      assert.strictEqual(h.ticketRepo.update(big.id, { title: 'again' })?.memory_gib, 8);
    } finally {
      h.cleanup();
    }
  });

  it('rejects sizes under the 2 GiB floor, above the 64 GiB ceiling, and non-integers', () => {
    const h = makeHarness();
    try {
      for (const bad of [1, 0, -4, 65, 3.5, 'x', {}]) {
        assert.throws(() => h.ticketRepo.create({ ...ticketInput, title: 'bad', memory_gib: bad as unknown as number }),
          /memory_gib/, `${JSON.stringify(bad)} must be rejected`);
      }
      const t = h.ticketRepo.create({ ...ticketInput, title: 'ok' });
      assert.throws(() => h.ticketRepo.update(t.id, { memory_gib: 1 }), /memory_gib/);
      assert.throws(() => h.ticketRepo.update(t.id, { memory_gib: 100 }), /memory_gib/);
      assert.strictEqual(h.ticketRepo.update(t.id, { memory_gib: 64 })?.memory_gib, 64);
      assert.strictEqual(h.ticketRepo.update(t.id, { memory_gib: 2 })?.memory_gib, 2);
    } finally {
      h.cleanup();
    }
  });

  it('migrates a pre-existing database: old tickets read as null and can be given a size', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-memory-mig-'));
    const file = path.join(dir, 'orchestrator.db');
    try {
      // The tickets table before memory_gib existed (the full pre-migration schema, minus it).
      const raw = new DatabaseSync(file);
      raw.exec(`
        CREATE TABLE tickets (
          id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT,
          repo_url TEXT NOT NULL, base_branch TEXT NOT NULL DEFAULT 'main', target_branch TEXT NOT NULL,
          budget_usd REAL NOT NULL DEFAULT 1.0, timeout_minutes INTEGER NOT NULL DEFAULT 0,
          agent TEXT NOT NULL DEFAULT 'pi', model TEXT, prompt TEXT,
          verify_commands TEXT, issue_url TEXT, story TEXT,
          hub_url TEXT, hub_base TEXT, repos TEXT, repo_agents TEXT,
          team_engine TEXT DEFAULT 'hc', bondify INTEGER NOT NULL DEFAULT 1,
          docker INTEGER NOT NULL DEFAULT 0, host_browser INTEGER NOT NULL DEFAULT 0,
          compress_context INTEGER NOT NULL DEFAULT 0,
          azure_login INTEGER NOT NULL DEFAULT 0, azure_subscription TEXT, source_pr_url TEXT,
          loop_enabled INTEGER NOT NULL DEFAULT 0, loop_max_iterations INTEGER,
          status TEXT NOT NULL DEFAULT 'ready', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        INSERT INTO tickets (id, title, repo_url, target_branch, status, created_at, updated_at)
        VALUES ('old-1', 'old', 'https://github.com/org/repo.git', 'feat/old-1', 'ready', 'now', 'now');
      `);
      raw.close();

      const db = initDatabase(file);
      const repo = new TicketRepository(db);
      assert.strictEqual(repo.get('old-1')?.memory_gib, null, 'old tickets inherit');
      assert.strictEqual(repo.update('old-1', { memory_gib: 4 })?.memory_gib, 4);
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Ticket 4ba169ec: the run container gets the ticket memory', () => {
  it('ticketMemory() uses the fixed size when the ticket has one, the config otherwise', () => {
    assert.strictEqual(ticketMemory({ memory_gib: 8 }, '3g'), '8g');
    assert.strictEqual(ticketMemory({ memory_gib: null }, '3g'), '3g');
    assert.strictEqual(ticketMemory({ memory_gib: 2 }, '512m'), '2g');
  });

  it('setTicketMemory() stores the size and applies it to a live container with docker update', async () => {
    const h = makeHarness();
    try {
      const t = h.ticketRepo.create({ ...ticketInput, memory_gib: 4 });
      const run = h.orchestrator.createRun(t.id);
      h.runRepo.update(run.id, { state: 'running', container_name: 'bond-app-live' });

      const res = await h.orchestrator.setTicketMemory(t.id, 8);
      assert.strictEqual(res.ticket.memory_gib, 8);
      assert.strictEqual(res.appliedTo, 'bond-app-live');
      assert.deepStrictEqual(h.memoryUpdates, [{ container: 'bond-app-live', memory: '8g' }],
        'docker update --memory=8g, no restart');

      // Clearing the fixed size sends the container back to the orchestrator's memory.
      const back = await h.orchestrator.setTicketMemory(t.id, null);
      assert.strictEqual(back.ticket.memory_gib, null);
      assert.deepStrictEqual(h.memoryUpdates[1], { container: 'bond-app-live', memory: '3g' });

      // Invalid sizes are rejected and leave the ticket untouched.
      await assert.rejects(() => h.orchestrator.setTicketMemory(t.id, 1), /memory_gib/);
      assert.strictEqual(h.ticketRepo.get(t.id)?.memory_gib, null);
      await assert.rejects(() => h.orchestrator.setTicketMemory('nope', 4), NotFoundError);
    } finally {
      h.cleanup();
    }
  });

  it('setTicketMemory() without a live run only stores the size for the next launch', async () => {
    const h = makeHarness();
    try {
      const t = h.ticketRepo.create(ticketInput);
      const res = await h.orchestrator.setTicketMemory(t.id, 16);
      assert.strictEqual(res.ticket.memory_gib, 16);
      assert.strictEqual(res.appliedTo, undefined);
      assert.deepStrictEqual(h.memoryUpdates, []);
    } finally {
      h.cleanup();
    }
  });
});