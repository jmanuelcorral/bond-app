// Ticket 4ba169ec: the board model for per-ticket container memory («Memoria GiB» in the
// new-ticket form and the card's memoryGib for the «Memoria del contenedor…» menu).
import { describe, it } from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const modelPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'app', 'mods', 'bond-board', 'model.js');
const model = await import(modelPath);

const base = { title: 't', agent: 'pi' };
const repoForm = { ...base, mode: 'repo', repo: 'https://github.com/org/api', budget: '1' };

describe('Ticket 4ba169ec: board model — memory_gib', () => {
  it('an empty «Memoria GiB» sends nothing (the ticket inherits the orchestrator\'s)', () => {
    const r = model.validateNewTicket(repoForm);
    assert.ok(r.ok, JSON.stringify(r.errors));
    assert.strictEqual(r.body.memory_gib, undefined);
    const empty = model.validateNewTicket({ ...repoForm, memory_gib: '   ' });
    assert.strictEqual(empty.body.memory_gib, undefined);
  });

  it('sends whole GiB when typed', () => {
    const r = model.validateNewTicket({ ...repoForm, memory_gib: '4' });
    assert.ok(r.ok, JSON.stringify(r.errors));
    assert.strictEqual(r.body.memory_gib, 4);
  });

  it('rejects under the 2 GiB floor, above the 64 ceiling, and non-integers', () => {
    for (const bad of ['1', '0', '65', '3,5', 'ocho']) {
      const r = model.validateNewTicket({ ...repoForm, memory_gib: bad });
      assert.ok(!r.ok && r.errors.memory_gib, `«${bad}» must be rejected`);
      assert.match(r.errors.memory_gib, /entero de 2 a 64 GiB/);
    }
    const edges = model.validateNewTicket({ ...repoForm, memory_gib: '2' });
    assert.strictEqual(edges.body.memory_gib, 2);
    const top = model.validateNewTicket({ ...repoForm, memory_gib: '64' });
    assert.strictEqual(top.body.memory_gib, 64);
  });

  it('the card carries memoryGib (number, or null when the ticket has none)', () => {
    const ticket = (over = {}) => ({
      id: 't1', title: 'US', repo_url: 'https://github.com/o/r.git', mode: 'single',
      repos: [], target_branch: 'feat/t1', status: 'ready', agent: 'pi', budget_usd: 1, timeout_minutes: 0, ...over,
    });
    const plain = model.buildCards([ticket()], [])[0];
    assert.strictEqual(plain.memoryGib, null);
    const fixed = model.buildCards([ticket({ memory_gib: 8 })], [])[0];
    assert.strictEqual(fixed.memoryGib, 8);
    // Junk in the API response never reaches the dialog as a number.
    const junk = model.buildCards([ticket({ memory_gib: 'ocho' })], [])[0];
    assert.strictEqual(junk.memoryGib, null);
  });
});