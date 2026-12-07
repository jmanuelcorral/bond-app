import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { REPO_NAME_RE } from '../core/hub.ts';
import { azureRepoUrl, parseAzureRepoUrl } from '../core/repo-host.ts';
import { parseSourceUrl, prTicketId } from '../core/pr-source.ts';
import {
  validateGitHubUrl,
  isValidAgent,
  SUPPORTED_AGENTS,
  validateBranchName,
  validateVerifyCommands,
  LOOP_DEFAULT_MAX_ITERATIONS,
  LOOP_MAX_ITERATIONS_LIMIT,
  normalizeMemoryGib,
  type TicketLoop,
  type Ticket,
  type CreateTicketInput,
  type RunState,
  type TicketRepo,
  type TicketMode,
} from '../types.ts';

/** P5: at most this many repos in a ticket's list. */
export const MAX_TICKET_REPOS = 8;

interface TicketLayout {
  repo_url: string;
  base_branch: string;
  hub_url: string | null;
  hub_base: string | null;
  /** Stored list (null for an old-style single repo or an existing hub). */
  repos: TicketRepo[] | null;
}

type LayoutInput = Pick<CreateTicketInput, 'repo_url' | 'base_branch' | 'repos' | 'hub_url' | 'hub_base' | 'issue_url'>;

const LAYOUT_KEYS = ['repo_url', 'base_branch', 'repos', 'hub_url', 'hub_base'] as const;

/** `https://github.com/Org/Repo.git` and `.../org/repo` are the same repo. */
export function repoKey(url: string): string {
  return url.trim().toLowerCase().replace(/\.git$/, '');
}

/**
 * Plan bond-app-nuevo-ticket (D1): with a linked GitHub issue, the issue names the ticket
 * (`gh-<owner>-<repo>-<n>`) so the ticket, its id and the branch `feat/<id>` trace the issue.
 * Anything that is not a plain GitHub issue URL yields null (uuid id as before).
 */
export function issueTicketId(issueUrl?: string | null): string | null {
  const url = String(issueUrl ?? '').trim();
  const m = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/([1-9][0-9]*)(?:[#?].*)?$/.exec(url);
  if (m) {
    const slug = (s: string) => s.replace(/[^A-Za-z0-9_.-]/g, '-').replace(/^[-.]+|[-.]+$/g, '');
    const id = `gh-${slug(m[1])}-${slug(m[2])}-${m[3]}`.replace(/\.{2,}/g, '-');
    return id.length <= 80 ? id : null;
  }
  const j = /^https:\/\/([a-zA-Z0-9_-]+)\.atlassian\.net\/browse\/([a-zA-Z0-9_-]+)(?:[#?].*)?$/.exec(url);
  if (j) {
    const slug = (s: string) => s.replace(/[^A-Za-z0-9_.-]/g, '-').replace(/^[-.]+|[-.]+$/g, '');
    // The tenant is part of the id: two sites can share project keys (CORE-1 on two
    // sites are different issues).
    const id = `jira-${slug(j[1].toLowerCase())}-${slug(j[2].toLowerCase())}`.replace(/\.{2,}/g, '-');
    return id.length <= 80 ? id : null;
  }
  return null;
}

/**
 * P5: a ticket is exactly one of: a single repo (`repo_url`), a list of repos (`repos`; two
 * or more make the run create a hub) or an existing hub (`hub_url`, optional `hub_base`).
 */
export function normalizeLayout(rawInput: LayoutInput): TicketLayout {
  const input = { ...rawInput };
  let hasHub = input.hub_url !== undefined && input.hub_url !== null && input.hub_url !== '';
  let hasRepos = Array.isArray(input.repos);
  let hasRepo = typeof input.repo_url === 'string' && input.repo_url !== '';
  if (!hasHub && !hasRepos && !hasRepo && input.issue_url) {
    const m = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/([1-9][0-9]*)(?:[#?].*)?$/.exec(String(input.issue_url).trim());
    if (m) {
      input.repo_url = `https://github.com/${m[1]}/${m[2]}.git`;
      hasRepo = true;
    }
  }
  if ([hasHub, hasRepos, hasRepo].filter(Boolean).length !== 1) {
    throw new Error("A ticket needs exactly one of 'repo_url', 'repos' or 'hub_url'");
  }
  if (input.repos !== undefined && !hasRepos) throw new Error("Field 'repos' must be an array");

  if (hasHub) {
    const rawHubUrl = String(input.hub_url).trim();
    const azure = parseAzureRepoUrl(rawHubUrl);
    const hubUrl = azure ? azureRepoUrl(azure) : rawHubUrl;
    if (!validateGitHubUrl(hubUrl) && !azure) {
      throw new Error(`Invalid hub_url '${hubUrl}'. Only https://github.com/<owner>/<repo>[.git] or https://dev.azure.com/<org>/<project>/_git/<repo> URLs are allowed.`);
    }
    const hubBase = input.hub_base || 'main';
    if (!validateBranchName(hubBase)) throw new Error(`Invalid hub_base '${hubBase}'`);
    return { repo_url: hubUrl, base_branch: hubBase, hub_url: hubUrl, hub_base: hubBase, repos: null };
  }

  if (hasRepos) {
    const list = input.repos!;
    if (list.length === 0 || list.length > MAX_TICKET_REPOS) {
      throw new Error(`Field 'repos' must list 1 to ${MAX_TICKET_REPOS} repos`);
    }
    const seen = new Set<string>();
    const repos: TicketRepo[] = list.map((r, i) => {
      if (!r || typeof r !== 'object' || typeof r.url !== 'string') throw new Error(`repos[${i}] needs a 'url'`);
      const url = r.url.trim();
      if (!validateGitHubUrl(url)) {
        throw new Error(`Invalid repos[${i}].url '${url}'. Only https://github.com/<owner>/<repo>[.git] URLs are allowed.`);
      }
      // Review M3: each repo gets a folder named after it in the hub; the name must be
      // derivable and unique (o1/api and o2/api would share one).
      const name = /\/([A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(url)?.[1] ?? '';
      if (!REPO_NAME_RE.test(name)) throw new Error(`repos[${i}]: cannot name a hub repo from '${url}'`);
      const key = name.toLowerCase();
      if (seen.has(key)) throw new Error(`Repo '${name}' is listed twice`);
      seen.add(key);
      const base = r.base_branch || 'main';
      if (!validateBranchName(base)) throw new Error(`Invalid repos[${i}].base_branch '${base}'`);
      if (r.agent !== undefined && !isValidAgent(r.agent)) throw new Error(`Invalid repos[${i}].agent '${r.agent}'`);

      return r.agent ? { url, base_branch: base, agent: r.agent } : { url, base_branch: base };
    });
    return { repo_url: repos[0].url, base_branch: repos[0].base_branch, hub_url: null, hub_base: null, repos };
  }

  // Plan bond-app-azure-jira P1: a single-repo ticket may live on GitHub or Azure Repos
  // (kept in its canonical dev.azure.com form). Hubs and repo lists stay GitHub only.
  const rawRepoUrl = String(input.repo_url).trim();
  const azure = parseAzureRepoUrl(rawRepoUrl);
  const repoUrl = azure ? azureRepoUrl(azure) : rawRepoUrl;
  if (!validateGitHubUrl(repoUrl) && !azure) {
    throw new Error(`Invalid repo_url '${repoUrl}'. Only https://github.com/<owner>/<repo>[.git] or https://dev.azure.com/<org>/<project>/_git/<repo> URLs are allowed.`);
  }
  const base = input.base_branch || 'main';
  if (!validateBranchName(base)) throw new Error(`Invalid base_branch '${base}'`);
  return { repo_url: repoUrl, base_branch: base, hub_url: null, hub_base: null, repos: null };
}

/** The bases a run's branch must differ from (it only ever pushes its own branch). */
function layoutBases(l: TicketLayout): string[] {
  return [l.base_branch, ...(l.hub_base ? [l.hub_base] : []), ...(l.repos ?? []).map((r) => r.base_branch)];
}

/** P5: the agents the runner image carries (a hub team can only start these). */
export function imageAgents(): string[] {
  const raw = process.env.BOND_APP_IMAGE_AGENTS;
  const list = raw ? raw.split(',').map((a) => a.trim()).filter(Boolean) : ['pi'];
  return list.filter((a) => isValidAgent(a));
}

/** P5: agent per repo of an existing hub: hub.toml repo name -> agent. */
function normalizeRepoAgents(raw: unknown): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error("Field 'repo_agents' must be an object { repo: agent }");
  const out: Record<string, string> = {};
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_TICKET_REPOS * 4) throw new Error("Field 'repo_agents' lists too many repos");
  for (const [name, agent] of entries) {
    if (!REPO_NAME_RE.test(name)) throw new Error(`repo_agents: invalid repo name '${name}'`);
    if (typeof agent !== 'string' || !isValidAgent(agent)) throw new Error(`repo_agents.${name}: invalid agent '${String(agent)}'`);
    out[name] = agent;
  }
  return out;
}

export class TicketRepository {
  private db: DatabaseSync;
  private available: string[];

  constructor(db: DatabaseSync, opts: { imageAgents?: string[] } = {}) {
    this.db = db;
    this.available = opts.imageAgents ?? imageAgents();
  }

  /**
   * The agents the runner image really carries (its /opt/runner-agents manifest), as the
   * orchestrator reads it: the hub-team check used BOND_APP_IMAGE_AGENTS, which defaults to
   * pi only, and refused codex or claude in an image that carries them. That variable still
   * wins when it is set (tests, a pinned setup).
   */
  setImageAgents(list: string[]): void {
    if (process.env.BOND_APP_IMAGE_AGENTS) return;
    const valid = list.filter((a) => isValidAgent(a));
    if (valid.length > 0) this.available = valid;
  }

  /**
   * P5 (user, 2026-11-11): a hub team only starts agents the image carries; refuse the
   * others when the ticket is written, not when the run fails.
   */
  private assertTeamAgents(layout: TicketLayout, agent: string, repoAgents: Record<string, string>): void {
    if (!layout.hub_url && (layout.repos?.length ?? 0) < 2) return;
    const wanted = new Set([agent, ...(layout.repos ?? []).map((r) => r.agent).filter((a): a is string => Boolean(a)), ...Object.values(repoAgents)]);
    const missing = [...wanted].filter((a) => !this.available.includes(a));
    if (missing.length > 0) {
      throw new Error(`The runner image has no ${missing.join(', ')} (it carries ${this.available.join(', ') || 'no agent'}): pick one of those for the team`);
    }
  }

  create(input: CreateTicketInput): Ticket {
    if (!input.title || typeof input.title !== 'string' || !input.title.trim()) {
      throw new Error("Ticket 'title' is required");
    }

    const layout = normalizeLayout(input);

    // D1: the linked issue decides the id unless one is given explicitly; the same issue
    // cannot back two tickets.
    // Plan bond-app-ticket-desde-pr (D3): a PR names the ticket the same way, and a PR
    // backs one ticket only (the id, and the stored URL for a caller-given id).
    const sourceUrl = input.source_pr_url ? String(input.source_pr_url).trim() : null;
    const source = sourceUrl ? parseSourceUrl(sourceUrl) : null;
    if (sourceUrl && !source) throw new Error(`Invalid source_pr_url '${sourceUrl}': a GitHub or Azure Repos PR or branch URL`);
    if (source && !input.target_branch) throw new Error("A ticket from a PR or branch needs its 'target_branch'");
    if (source?.kind === 'pr' && this.db.prepare('SELECT id FROM tickets WHERE source_pr_url = ?').get(sourceUrl)) {
      throw new Error(`There is already a ticket for this pull request: ${sourceUrl}`);
    }
    const derivedId = input.id ? null : issueTicketId(input.issue_url) ?? prTicketId(source);
    if (derivedId && this.db.prepare('SELECT 1 FROM tickets WHERE id = ?').get(derivedId)) {
      throw new Error(source && !issueTicketId(input.issue_url)
        ? `There is already a ticket for this pull request: ${derivedId}`
        : `There is already a ticket for this issue: ${derivedId}`);
    }
    const id = input.id || derivedId || `ticket-${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const baseBranch = layout.base_branch;
    const targetBranch = input.target_branch || `feat/${id}`;

    if (!validateBranchName(targetBranch)) {
      throw new Error(`Invalid target_branch '${targetBranch}'`);
    }

    const budgetUsd = input.budget_usd !== undefined ? Number(input.budget_usd) : 1.0;
    if (isNaN(budgetUsd) || budgetUsd <= 0 || !isFinite(budgetUsd)) {
      throw new Error("Field 'budget_usd' must be a positive finite number");
    }

    // 0 (the default) means no timeout: the watchdog never terminates the run on time.
    const timeoutMinutes = input.timeout_minutes !== undefined ? Number(input.timeout_minutes) : 0;
    if (Number.isNaN(timeoutMinutes) || timeoutMinutes < 0 || !Number.isFinite(timeoutMinutes)) {
      throw new Error("Field 'timeout_minutes' must be a finite number >= 0 (0 = no timeout)");
    }

    const agent = input.agent || 'pi';
    if (!isValidAgent(agent)) {
      throw new Error(`Invalid agent '${agent}'. Supported agents are: ${SUPPORTED_AGENTS.join(', ')}`);
    }

    const repoAgents = normalizeRepoAgents(input.repo_agents);
    if (Object.keys(repoAgents).length > 0 && !layout.hub_url) {
      throw new Error("'repo_agents' is for an existing hub; in a list, give each repo its 'agent'");
    }
    this.assertTeamAgents(layout, agent, repoAgents);

    const verifyCommands = input.verify_commands ?? [];
    if (!validateVerifyCommands(verifyCommands)) {
      throw new Error("Field 'verify_commands' must be an array of at most 20 non-empty strings");
    }
    if (input.bondify !== undefined && typeof input.bondify !== 'boolean') {
      throw new Error("Field 'bondify' must be a boolean");
    }
    // Ticket 4ba169ec: a fixed container memory in whole GiB (>= 2), or null to inherit.
    const memoryGib = normalizeMemoryGib(input.memory_gib);
    const bondify = input.bondify !== false;
    if (input.docker !== undefined && typeof input.docker !== 'boolean') {
      throw new Error("Field 'docker' must be a boolean");
    }
    if (input.host_browser !== undefined && typeof input.host_browser !== 'boolean') {
      throw new Error("Field 'host_browser' must be a boolean");
    }
    if (input.compress_context !== undefined && typeof input.compress_context !== 'boolean') {
      throw new Error("Field 'compress_context' must be a boolean");
    }
    validateAzureFields(input);
    const loop = this.normalizeLoop(input.loop, Boolean(layout.hub_url) || (layout.repos?.length ?? 0) >= 2);
    if (layoutBases(layout).includes(targetBranch)) {
      throw new Error('target_branch must differ from base_branch: a run only pushes its own branch (P4)');
    }

    const status: RunState = 'ready';

    const stmt = this.db.prepare(`
      INSERT INTO tickets (
        id, title, description, repo_url, base_branch, target_branch,
        budget_usd, timeout_minutes, agent, model, prompt, verify_commands,
        hub_url, hub_base, repos, repo_agents, issue_url, story, source_pr_url, team_engine, bondify, memory_gib, docker,
        host_browser, compress_context, azure_login, azure_subscription, loop_enabled, loop_max_iterations, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const teamEngine = input.team_engine === 'herdr' ? 'herdr' : 'hc';

    stmt.run(
      id,
      input.title.trim(),
      input.description || null,
      layout.repo_url,
      baseBranch,
      targetBranch,
      budgetUsd,
      timeoutMinutes,
      agent,
      input.model || null,
      input.prompt || null,
      JSON.stringify(verifyCommands),
      layout.hub_url,
      layout.hub_base,
      layout.repos ? JSON.stringify(layout.repos) : null,
      Object.keys(repoAgents).length ? JSON.stringify(repoAgents) : null,
      input.issue_url ? String(input.issue_url).trim() : null,
      input.story ?? null,
      sourceUrl,
      teamEngine,
      bondify ? 1 : 0,
      memoryGib,
      input.docker === true ? 1 : 0,
      input.host_browser === true ? 1 : 0,
      input.compress_context === true ? 1 : 0,
      input.azure_login === true ? 1 : 0,
      input.azure_login === true && input.azure_subscription ? input.azure_subscription : null,
      loop.enabled ? 1 : 0,
      loop.max_iterations,
      status,
      now,
      now
    );

    return this.get(id)!;
  }

  /**
   * LOOP P1: `{ enabled, max_iterations? }` → TicketLoop. Without max_iterations, the current
   * one (an update) or Ajustes' default; null = no limit. Enabled only on hub tickets (v1, D7).
   */
  private normalizeLoop(raw: unknown, isHub: boolean, current?: TicketLoop): TicketLoop {
    if (raw === undefined || raw === null) return current ?? { enabled: false, max_iterations: this.loopDefaultMax() };
    if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error("Field 'loop' must be an object { enabled, max_iterations? }");
    const r = raw as { enabled?: unknown; max_iterations?: unknown };
    if (r.enabled !== undefined && typeof r.enabled !== 'boolean') throw new Error("Field 'loop.enabled' must be a boolean");
    const enabled = r.enabled === true;
    if (enabled && !isHub) throw new Error('El modo loop solo está disponible en tickets de hub');
    let max: number | null;
    if (r.max_iterations === undefined) max = current ? current.max_iterations : this.loopDefaultMax();
    else if (r.max_iterations === null) max = null;
    else if (typeof r.max_iterations === 'number' && Number.isInteger(r.max_iterations) && r.max_iterations >= 1 && r.max_iterations <= LOOP_MAX_ITERATIONS_LIMIT) max = r.max_iterations;
    else throw new Error(`Field 'loop.max_iterations' must be an integer from 1 to ${LOOP_MAX_ITERATIONS_LIMIT}, or null for no limit`);
    return { enabled, max_iterations: max };
  }

  /** Ajustes' default iterations for a new loop (app_settings), or the built-in one. */
  private loopDefaultMax(): number {
    try {
      const row = this.db.prepare("SELECT value FROM app_settings WHERE key = 'loop_default_max_iterations'").get() as { value?: string } | undefined;
      const v = Number(row?.value);
      if (Number.isInteger(v) && v >= 1 && v <= LOOP_MAX_ITERATIONS_LIMIT) return v;
    } catch {
      /* no settings table yet */
    }
    return LOOP_DEFAULT_MAX_ITERATIONS;
  }

  get(id: string): Ticket | null {
    const stmt = this.db.prepare('SELECT * FROM tickets WHERE id = ?');
    const row = stmt.get(id) as unknown as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.mapRow(row);
  }

  list(): Ticket[] {
    const stmt = this.db.prepare('SELECT * FROM tickets ORDER BY created_at DESC');
    const rows = stmt.all() as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRow(r));
  }

  updateStatus(id: string, status: RunState): void {
    const now = new Date().toISOString();
    const stmt = this.db.prepare('UPDATE tickets SET status = ?, updated_at = ? WHERE id = ?');
    stmt.run(status, now, id);
  }

  update(id: string, updates: Partial<Omit<Ticket, 'loop'>> & Partial<LayoutInput> & { loop?: CreateTicketInput['loop'] | TicketLoop }): Ticket | null {
    const existing = this.get(id);
    if (!existing) return null;

    // P5: changing where the ticket works replaces its whole layout (repo, list or hub);
    // a lone base_branch change keeps the single repo.
    let layout: TicketLayout = {
      repo_url: existing.repo_url,
      base_branch: existing.base_branch,
      hub_url: existing.hub_url ?? null,
      hub_base: existing.hub_base ?? null,
      repos: existing.hub_url || existing.mode === 'single' ? null : existing.repos,
    };
    const layoutKeys = LAYOUT_KEYS.filter((k) => (updates as Record<string, unknown>)[k] !== undefined);
    // Plan bond-app-ticket-desde-pr: a ticket bound to a PR or branch keeps that repo and
    // those branches (they are the PR's); the link itself is not editable either.
    if (existing.source_pr_url && (layoutKeys.length > 0 || (updates.target_branch !== undefined && updates.target_branch !== existing.target_branch))) {
      throw new Error('This ticket works on an existing PR or branch: its repo and branches come from it');
    }
    delete (updates as Record<string, unknown>).source_pr_url;
    if (layoutKeys.length > 0) {
      // Review M5: a partial change keeps the rest of the same kind of layout (a new
      // repo_url keeps its base, hub_base alone keeps the hub); another kind replaces it.
      const u = updates as LayoutInput;
      let next: LayoutInput;
      if (u.repos !== undefined) {
        next = { repos: u.repos };
      } else if (u.hub_url !== undefined || u.hub_base !== undefined) {
        if (!existing.hub_url && u.hub_url === undefined) {
          throw new Error("hub_base only applies to a ticket with 'hub_url'");
        }
        next = {
          hub_url: u.hub_url ?? existing.hub_url ?? undefined,
          hub_base: u.hub_base ?? (u.hub_url !== undefined && !existing.hub_url ? undefined : existing.hub_base ?? undefined),
        };
      } else {
        if (existing.mode !== 'single' && u.repo_url === undefined) {
          throw new Error("base_branch only applies to a single-repo ticket; change 'repos' or 'hub_base'");
        }
        const wasSingle = existing.mode === 'single';
        next = {
          repo_url: u.repo_url ?? existing.repo_url,
          base_branch: u.base_branch ?? (wasSingle ? existing.base_branch : undefined),
        };
      }
      layout = normalizeLayout(next);
    }
    const repoAgents = updates.repo_agents !== undefined ? normalizeRepoAgents(updates.repo_agents) : existing.repo_agents;
    if (Object.keys(repoAgents).length > 0 && !layout.hub_url) {
      throw new Error("'repo_agents' is for an existing hub; in a list, give each repo its 'agent'");
    }
    if (updates.agent !== undefined && !isValidAgent(updates.agent)) {
      throw new Error(`Invalid agent '${updates.agent}'. Supported agents are: ${SUPPORTED_AGENTS.join(', ')}`);
    }
    if (updates.target_branch !== undefined && !validateBranchName(updates.target_branch)) {
      throw new Error(`Invalid target_branch '${updates.target_branch}'`);
    }
    if (updates.verify_commands !== undefined && !validateVerifyCommands(updates.verify_commands)) {
      throw new Error("Field 'verify_commands' must be an array of at most 20 non-empty strings");
    }
    if (layoutBases(layout).includes(updates.target_branch ?? existing.target_branch)) {
      throw new Error('target_branch must differ from base_branch: a run only pushes its own branch (P4)');
    }
    if (updates.budget_usd !== undefined) {
      const b = Number(updates.budget_usd);
      if (isNaN(b) || b <= 0 || !isFinite(b)) {
        throw new Error("Field 'budget_usd' must be a positive finite number");
      }
    }
    if (updates.timeout_minutes !== undefined) {
      const t = Number(updates.timeout_minutes);
      if (Number.isNaN(t) || t < 0 || !Number.isFinite(t)) {
        throw new Error("Field 'timeout_minutes' must be a finite number >= 0 (0 = no timeout)");
      }
    }
    if (updates.bondify !== undefined && typeof updates.bondify !== 'boolean') {
      throw new Error("Field 'bondify' must be a boolean");
    }
    // Ticket 4ba169ec: null clears the fixed size (back to inheriting the orchestrator's).
    if (updates.memory_gib !== undefined) updates.memory_gib = normalizeMemoryGib(updates.memory_gib);
    if (updates.docker !== undefined && typeof updates.docker !== 'boolean') {
      throw new Error("Field 'docker' must be a boolean");
    }
    if (updates.host_browser !== undefined && typeof updates.host_browser !== 'boolean') {
      throw new Error("Field 'host_browser' must be a boolean");
    }
    if (updates.compress_context !== undefined && typeof updates.compress_context !== 'boolean') {
      throw new Error("Field 'compress_context' must be a boolean");
    }
    validateAzureFields(updates);
    const isHub = Boolean(layout.hub_url) || (layout.repos?.length ?? 0) >= 2;
    // A ticket that stops being a hub loses its loop (v1: hub only); otherwise it keeps it.
    const loop = updates.loop !== undefined
      ? this.normalizeLoop(updates.loop, isHub, existing.loop)
      : isHub ? (existing.loop ?? { enabled: false, max_iterations: LOOP_DEFAULT_MAX_ITERATIONS }) : { enabled: false, max_iterations: existing.loop?.max_iterations ?? null };

    // Preserve status: status is managed via run lifecycle, not arbitrary ticket patch
    const merged = { ...existing, ...updates, loop, status: existing.status, updated_at: new Date().toISOString() };
    this.assertTeamAgents(layout, merged.agent, repoAgents);
    const stmt = this.db.prepare(`
      UPDATE tickets SET
        title = ?, description = ?, repo_url = ?, base_branch = ?, target_branch = ?,
        budget_usd = ?, timeout_minutes = ?, agent = ?, model = ?, prompt = ?,
        verify_commands = ?, hub_url = ?, hub_base = ?, repos = ?, repo_agents = ?,
        issue_url = ?, story = ?, team_engine = ?, bondify = ?, memory_gib = ?, docker = ?, host_browser = ?, compress_context = ?, azure_login = ?, azure_subscription = ?,
        loop_enabled = ?, loop_max_iterations = ?, status = ?, updated_at = ?
      WHERE id = ?
    `);

    stmt.run(
      merged.title,
      merged.description || null,
      layout.repo_url,
      layout.base_branch,
      merged.target_branch,
      merged.budget_usd,
      merged.timeout_minutes,
      merged.agent,
      merged.model || null,
      merged.prompt || null,
      JSON.stringify(merged.verify_commands ?? []),
      layout.hub_url,
      layout.hub_base,
      layout.repos ? JSON.stringify(layout.repos) : null,
      Object.keys(repoAgents).length ? JSON.stringify(repoAgents) : null,
      merged.issue_url ? String(merged.issue_url).trim() : null,
      merged.story ?? null,
      merged.team_engine === 'herdr' ? 'herdr' : 'hc',
      merged.bondify ? 1 : 0,
      merged.memory_gib ?? null,
      merged.docker ? 1 : 0,
      merged.host_browser ? 1 : 0,
      merged.compress_context ? 1 : 0,
      merged.azure_login ? 1 : 0,
      merged.azure_login && merged.azure_subscription ? merged.azure_subscription : null,
      loop.enabled ? 1 : 0,
      loop.max_iterations,
      merged.status,
      merged.updated_at,
      id
    );

    return this.get(id);
  }

  delete(id: string): boolean {
    const stmt = this.db.prepare('DELETE FROM tickets WHERE id = ?');
    const res = stmt.run(id);
    return res.changes > 0;
  }

  private mapRow(row: Record<string, unknown>): Ticket {
    const repoUrl = String(row.repo_url);
    const baseBranch = String(row.base_branch);
    const hubUrl = row.hub_url ? String(row.hub_url) : null;
    // P5 migration: an old ticket (repos NULL) is a list of one.
    const repos = parseRepos(row.repos) ?? (hubUrl ? [] : [{ url: repoUrl, base_branch: baseBranch }]);
    const mode: TicketMode = hubUrl || repos.length >= 2 ? 'hub' : 'single';
    return {
      id: String(row.id),
      title: String(row.title),
      description: row.description ? String(row.description) : undefined,
      issue_url: row.issue_url ? String(row.issue_url) : null,
      story: row.story === null || row.story === undefined ? null : String(row.story),
      source_pr_url: row.source_pr_url ? String(row.source_pr_url) : null,
      repo_url: repoUrl,
      base_branch: baseBranch,
      hub_url: hubUrl,
      hub_base: row.hub_base ? String(row.hub_base) : null,
      repos,
      repo_agents: parseRepoAgents(row.repo_agents),
      mode,
      target_branch: String(row.target_branch),
      budget_usd: Number(row.budget_usd),
      timeout_minutes: Number(row.timeout_minutes),
      agent: String(row.agent),
      model: row.model ? String(row.model) : undefined,
      prompt: row.prompt ? String(row.prompt) : undefined,
      verify_commands: parseVerifyCommands(row.verify_commands),
      team_engine: (row.team_engine === 'hc' ? 'hc' : 'herdr') as 'hc' | 'herdr',
      bondify: row.bondify !== null && row.bondify !== undefined ? Number(row.bondify) !== 0 : true,
      memory_gib: row.memory_gib === null || row.memory_gib === undefined ? null : Number(row.memory_gib),
      docker: Number(row.docker ?? 0) !== 0,
      host_browser: Number(row.host_browser ?? 0) !== 0,
      compress_context: Number(row.compress_context ?? 0) !== 0,
      azure_login: Number(row.azure_login ?? 0) !== 0,
      azure_subscription: row.azure_subscription ? String(row.azure_subscription) : null,
      loop: {
        enabled: Number(row.loop_enabled ?? 0) !== 0,
        max_iterations: row.loop_max_iterations === null || row.loop_max_iterations === undefined ? null : Number(row.loop_max_iterations),
      },
      status: row.status as RunState,
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  }
}

function parseVerifyCommands(raw: unknown): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(String(raw));
    return validateVerifyCommands(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseRepos(raw: unknown): TicketRepo[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(String(raw));
    return Array.isArray(parsed) ? (parsed as TicketRepo[]) : null;
  } catch {
    return null;
  }
}

function parseRepoAgents(raw: unknown): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/** Issue #4 (P2): «Login de Azure» is a boolean; its subscription a GUID or null. */
function validateAzureFields(input: { azure_login?: unknown; azure_subscription?: unknown }): void {
  if (input.azure_login !== undefined && typeof input.azure_login !== 'boolean') {
    throw new Error("Field 'azure_login' must be a boolean");
  }
  const sub = input.azure_subscription;
  if (sub !== undefined && sub !== null && sub !== '' && !(typeof sub === 'string' && /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(sub))) {
    throw new Error("Field 'azure_subscription' must be a subscription id (GUID) or null");
  }
}
