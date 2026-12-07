import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { restrictPathSync } from '../core/permissions.ts';

export function initDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ':memory:') {
    const dir = path.dirname(path.resolve(dbPath));
    // N8: Only create with 0700 / user ACL if directory does not exist yet; never alter pre-existing directories
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      try {
        restrictPathSync(dir, 0o700);
      } catch {
        // ignore
      }
    }
  }

  const db = new DatabaseSync(dbPath);

  // Enable WAL mode for file-based databases for fast concurrency
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
    try {
      if (fs.existsSync(dbPath)) restrictPathSync(dbPath, 0o600);
      const walPath = `${dbPath}-wal`;
      if (fs.existsSync(walPath)) restrictPathSync(walPath, 0o600);
      const shmPath = `${dbPath}-shm`;
      if (fs.existsSync(shmPath)) restrictPathSync(shmPath, 0o600);
    } catch {
      // ignore permission errors
    }
  }
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS tickets (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT,
      repo_url TEXT NOT NULL,
      base_branch TEXT NOT NULL DEFAULT 'main',
      target_branch TEXT NOT NULL,
      budget_usd REAL NOT NULL DEFAULT 1.0,
      timeout_minutes INTEGER NOT NULL DEFAULT 0,
      agent TEXT NOT NULL DEFAULT 'pi',
      model TEXT,
      prompt TEXT,
      verify_commands TEXT,
      issue_url TEXT,
      story TEXT,
      hub_url TEXT,
      hub_base TEXT,
      repos TEXT,
      repo_agents TEXT,
      team_engine TEXT DEFAULT 'hc',
      bondify INTEGER NOT NULL DEFAULT 1,
      memory_gib INTEGER,
      docker INTEGER NOT NULL DEFAULT 0,
      loop_enabled INTEGER NOT NULL DEFAULT 0,
      loop_max_iterations INTEGER,
      status TEXT NOT NULL DEFAULT 'ready',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY,
      ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      state TEXT NOT NULL DEFAULT 'ready',
      failure_reason TEXT,
      container_id TEXT,
      container_name TEXT,
      hc_machine TEXT,
      hc_terminal TEXT,
      agent_override TEXT,
      model_override TEXT,
      resume_at TEXT,
      resume_agent TEXT,
      loop_state TEXT,
      loop_iteration INTEGER NOT NULL DEFAULT 0,
      loop_stalls INTEGER NOT NULL DEFAULT 0,
      loop_config TEXT,
      cost_usd REAL NOT NULL DEFAULT 0.0,
      cleanup_pending INTEGER NOT NULL DEFAULT 0,
      verify_failures INTEGER NOT NULL DEFAULT 0,
      pr_url TEXT,
      pr_number INTEGER,
      hub_analysis TEXT,
      repo_states TEXT,
      active_ms INTEGER NOT NULL DEFAULT 0,
      last_active_at TEXT,
      started_at TEXT,
      finished_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL,
      ticket_id TEXT NOT NULL,
      type TEXT NOT NULL,
      payload TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agent_credentials (
      agent TEXT PRIMARY KEY,
      provider TEXT,
      config_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    -- D20 (P3): the GitHub credential for the runs' clones, from the user's gh session.
    -- One row; same 0600 database as the agent credentials; never returned by the API.
    CREATE TABLE IF NOT EXISTS github_credential (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      token TEXT NOT NULL,
      login TEXT,
      updated_at TEXT NOT NULL
    );

    -- Plan bond-app-azure-jira P1: the Azure DevOps PAT for Azure Repos (clone, push, PR).
    -- One row; never returned by the API. agents_enabled: it also reaches the run's agents.
    CREATE TABLE IF NOT EXISTS azure_devops_credential (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      org_url TEXT NOT NULL,
      pat TEXT NOT NULL,
      account TEXT,
      agents_enabled INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );

    -- Plan bond-app-azure-jira (P2): Jira Cloud credential (email + API token)
    CREATE TABLE IF NOT EXISTS jira_credential (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      site TEXT NOT NULL,
      email TEXT NOT NULL,
      token TEXT NOT NULL,
      agents_enabled INTEGER NOT NULL DEFAULT 1,
      account_name TEXT,
      updated_at TEXT NOT NULL
    );

    -- W-P1 (wizard): key/value store for the orchestrator's own setup state
    -- (agents_selected, setup_done). Small strings only; never credentials.
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_runs_ticket_id ON runs(ticket_id);
    CREATE INDEX IF NOT EXISTS idx_runs_state ON runs(state);
    CREATE INDEX IF NOT EXISTS idx_events_run_id ON events(run_id);
    CREATE INDEX IF NOT EXISTS idx_events_ticket_id ON events(ticket_id);
  `);

  // H2 & M-E: Migration and schema updates on pre-existing database files.
  // Throws on migration errors; wipes old key bytes via secure_delete, VACUUM and wal_checkpoint(TRUNCATE).
  const cols = db.prepare('PRAGMA table_info(runs)').all() as unknown as Array<{ name: string }>;
  const colNames = new Set(cols.map((c) => c.name));

  if (colNames.has('ssh_private_key')) {
    db.exec('PRAGMA secure_delete = ON;');
    db.exec('ALTER TABLE runs DROP COLUMN ssh_private_key;');
    db.exec('VACUUM;');
    if (dbPath !== ':memory:') {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    }
  }
  // P3 (D19): the SSH attach is gone. Drop its columns from older databases and add the
  // hc session columns.
  for (const col of ['ssh_port', 'private_key_path']) {
    if (colNames.has(col)) {
      db.exec(`ALTER TABLE runs DROP COLUMN ${col};`);
    }
  }
  for (const col of ['hc_machine', 'hc_terminal', 'agent_override', 'model_override', 'resume_at', 'resume_agent', 'loop_state', 'loop_config']) {
    if (!colNames.has(col)) {
      db.exec(`ALTER TABLE runs ADD COLUMN ${col} TEXT;`);
    }
  }
  // LOOP P3 (issue #2): the loop's counters (review rounds; rounds in a row without progress).
  for (const col of ['loop_iteration', 'loop_stalls']) {
    if (!colNames.has(col)) {
      db.exec(`ALTER TABLE runs ADD COLUMN ${col} INTEGER NOT NULL DEFAULT 0;`);
    }
  }
  if (!colNames.has('cleanup_pending')) {
    db.exec('ALTER TABLE runs ADD COLUMN cleanup_pending INTEGER NOT NULL DEFAULT 0;');
  }
  // P4: delivery (verification failures, the PR) and the ticket's verify commands.
  if (!colNames.has('verify_failures')) {
    db.exec('ALTER TABLE runs ADD COLUMN verify_failures INTEGER NOT NULL DEFAULT 0;');
  }
  if (!colNames.has('pr_url')) db.exec('ALTER TABLE runs ADD COLUMN pr_url TEXT;');
  if (!colNames.has('pr_number')) db.exec('ALTER TABLE runs ADD COLUMN pr_number INTEGER;');
  // P5: the hub analysis of a run.
  if (!colNames.has('hub_analysis')) db.exec('ALTER TABLE runs ADD COLUMN hub_analysis TEXT;');
  if (!colNames.has('repo_states')) db.exec('ALTER TABLE runs ADD COLUMN repo_states TEXT;');
  // P7: active execution time tracking (paused in waiting, blocked and finished).
  if (!colNames.has('active_ms')) db.exec('ALTER TABLE runs ADD COLUMN active_ms INTEGER NOT NULL DEFAULT 0;');
  if (!colNames.has('last_active_at')) db.exec('ALTER TABLE runs ADD COLUMN last_active_at TEXT;');
  const ticketCols = db.prepare('PRAGMA table_info(tickets)').all() as unknown as Array<{ name: string }>;
  if (!ticketCols.some((c) => c.name === 'verify_commands')) {
    db.exec('ALTER TABLE tickets ADD COLUMN verify_commands TEXT;');
  }
  // P5: a ticket points at an existing hub or lists its repos. Old one-repo tickets keep
  // `repos` NULL and read as a list of one (repo_url, base_branch): nothing to rewrite.
  // Plan bond-app-ticket-desde-pr: source_pr_url (the PR or branch a ticket starts from).
  for (const col of ['hub_url', 'hub_base', 'repos', 'repo_agents', 'issue_url', 'story', 'source_pr_url']) {
    if (!ticketCols.some((c) => c.name === col)) db.exec(`ALTER TABLE tickets ADD COLUMN ${col} TEXT;`);
  }
  // P9: team_engine ('hc' | 'herdr'). Existing tickets are backfilled to 'herdr' (legacy TUI mode);
  // only new tickets default to 'hc'.
  if (!ticketCols.some((c) => c.name === 'team_engine')) {
    db.exec("ALTER TABLE tickets ADD COLUMN team_engine TEXT DEFAULT 'hc';");
    db.exec("UPDATE tickets SET team_engine = 'herdr';");
  } else {
    db.exec("UPDATE tickets SET team_engine = 'herdr' WHERE team_engine IS NULL;");
  }
  // P4 (D-U): bondify (auto-bondify non-bondified repos on run start; default true = 1).
  if (!ticketCols.some((c) => c.name === 'bondify')) {
    db.exec('ALTER TABLE tickets ADD COLUMN bondify INTEGER DEFAULT 1;');
    db.exec('UPDATE tickets SET bondify = 1 WHERE bondify IS NULL;');
  }
  // Ticket 4ba169ec: the run container's fixed memory in whole GiB; NULL inherits the
  // orchestrator's BOND_APP_MEMORY.
  if (!ticketCols.some((c) => c.name === 'memory_gib')) {
    db.exec('ALTER TABLE tickets ADD COLUMN memory_gib INTEGER;');
  }
  // Plan bond-app-ajustes-imagen P4: «Docker en el run» (privileged container + dockerd); off.
  if (!ticketCols.some((c) => c.name === 'docker')) {
    db.exec('ALTER TABLE tickets ADD COLUMN docker INTEGER NOT NULL DEFAULT 0;');
  }
  // «Navegador del host» (the run's agents drive a Chrome of the host through an MCP; off).
  if (!ticketCols.some((c) => c.name === 'host_browser')) {
    db.exec('ALTER TABLE tickets ADD COLUMN host_browser INTEGER NOT NULL DEFAULT 0;');
  }
  // «Comprimir contexto (headroom)»: pi's own providers through a headroom proxy in the run; off.
  if (!ticketCols.some((c) => c.name === 'compress_context')) {
    db.exec('ALTER TABLE tickets ADD COLUMN compress_context INTEGER NOT NULL DEFAULT 0;');
  }
  // Issue #4 (P2): «Login de Azure» (the person's Azure session in the run; off) and its subscription.
  if (!ticketCols.some((c) => c.name === 'azure_login')) {
    db.exec('ALTER TABLE tickets ADD COLUMN azure_login INTEGER NOT NULL DEFAULT 0;');
  }
  if (!ticketCols.some((c) => c.name === 'azure_subscription')) {
    db.exec('ALTER TABLE tickets ADD COLUMN azure_subscription TEXT;');
  }
  // LOOP P1 (issue #2): the ticket's autonomous mode; off. NULL iterations = no limit.
  if (!ticketCols.some((c) => c.name === 'loop_enabled')) {
    db.exec('ALTER TABLE tickets ADD COLUMN loop_enabled INTEGER NOT NULL DEFAULT 0;');
  }
  if (!ticketCols.some((c) => c.name === 'loop_max_iterations')) {
    db.exec('ALTER TABLE tickets ADD COLUMN loop_max_iterations INTEGER;');
  }

  // Plan bond-app-azure-jira P2: Jira Cloud credential table for pre-existing databases
  db.exec(`
    CREATE TABLE IF NOT EXISTS jira_credential (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      site TEXT NOT NULL,
      email TEXT NOT NULL,
      token TEXT NOT NULL,
      agents_enabled INTEGER NOT NULL DEFAULT 1,
      account_name TEXT,
      updated_at TEXT NOT NULL
    );
  `);

  return db;
}
