export const RUN_STATES = [
  'ready',
  'queued',
  // P5: the run's hub is mounted and being analysed; no repo agent runs yet.
  'analyzing',
  'running',
  'verifying',
  // P7: finished work (user asks for PR via bond-app pr; no auto delivery).
  'finished',
  'pr_ready',
  'failed',
  'blocked',
  'waiting',
] as const;

export type RunState = (typeof RUN_STATES)[number];

/** Active execution states where wall-clock execution timeout accumulates (P7). */
export const ACTIVE_TIMEOUT_STATES = new Set<RunState>(['running', 'verifying', 'analyzing']);

export type FailureReason =
  | 'budget_exceeded'
  | 'timeout'
  | 'cancelled'
  | 'container_error'
  | 'verification_failed'
  | 'orphaned_on_restart'
  | 'agent_exited'
  | 'no_changes'
  | 'delivery_failed'
  // P5: the hub misses something the ticket needs (the card shows the analysis).
  | 'hub_incomplete'
  | 'hub_mount_failed'
  // P7: issue registration failure
  | 'invalid_issue_url'
  | 'issue_inaccessible';

export const SUPPORTED_AGENTS = ['pi', 'claude', 'codex', 'copilot', 'agy'] as const;
export type SupportedAgent = (typeof SUPPORTED_AGENTS)[number];

export function isValidAgent(agent: string): agent is SupportedAgent {
  return (SUPPORTED_AGENTS as readonly string[]).includes(agent);
}

/**
 * Wizard plan (D-W3, image plan D-B): the agents runner/setup.sh can bake into the image,
 * which are the ones the setup wizard offers and `agents_selected` validates against.
 * Since 2026-11-24 the same five as SUPPORTED_AGENTS (opencode and crush were dropped).
 */
export const SETUP_AGENTS = ['pi', 'claude', 'codex', 'copilot', 'agy'] as const;
export type SetupAgent = (typeof SETUP_AGENTS)[number];

export function isSetupAgent(agent: string): agent is SetupAgent {
  return (SETUP_AGENTS as readonly string[]).includes(agent);
}

export function validateBranchName(name: string): boolean {
  if (!name || typeof name !== 'string') return false;
  const trimmed = name.trim();
  if (trimmed.startsWith('-') || trimmed.endsWith('/') || trimmed.includes('..')) return false;
  return /^[a-zA-Z0-9_./-]+$/.test(trimmed);
}

/** P5: one repo of a ticket's session (a list of repos creates a hub). */
export interface TicketRepo {
  url: string;
  base_branch: string;
  /** Agent for this repo in the team; the ticket's agent if absent. */
  agent?: string;
}

/**
 * P5: how a ticket's run is laid out.
 * - `single`: one repo, no hub (the P4 flow; the old one-repo tickets).
 * - `hub`: an existing hub (`hub_url`), or a hub the run creates from `repos` (two or more).
 */
export type TicketMode = 'single' | 'hub';

/**
 * LOOP P1 (issue #2): the ticket's autonomous mode. When enabled, gru supervises the team and
 * the plan runs on its own (the engine is P3). `max_iterations`: gru's review rounds before the
 * loop stops; null = no limit (the ticket's timeout and the stall check still stop it).
 */
export interface TicketLoop {
  enabled: boolean;
  max_iterations: number | null;
}

/** LOOP defaults (Ajustes): iterations of a new ticket's loop, and rounds without progress = stall. */
export const LOOP_DEFAULT_MAX_ITERATIONS = 10;
export const LOOP_DEFAULT_STALL_ITERATIONS = 3;
export const LOOP_MAX_ITERATIONS_LIMIT = 1000;

/** Ticket 4ba169ec: per-ticket container memory. A fixed size is at least this many GiB. */
export const MEMORY_GIB_MIN = 2;
/** Ceiling for a fixed size: enough for any ticket, small enough to be a guardrail. */
export const MEMORY_GIB_MAX = 64;

/**
 * Ticket 4ba169ec: the ticket's fixed memory in GiB. `null` (the default) inherits the
 * orchestrator's `BOND_APP_MEMORY`; a number is the whole GiB, from MEMORY_GIB_MIN to
 * MEMORY_GIB_MAX.
 */
export function normalizeMemoryGib(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < MEMORY_GIB_MIN || n > MEMORY_GIB_MAX) {
    throw new Error(`Field 'memory_gib' must be an integer from ${MEMORY_GIB_MIN} to ${MEMORY_GIB_MAX} GiB, or null to inherit the orchestrator's memory`);
  }
  return n;
}

export interface Ticket {
  id: string;
  title: string;
  description?: string;
  /** P7: linked GitHub issue URL for user story and registration. */
  issue_url?: string | null;
  /** P7: user story read from the linked issue (or given). */
  story?: string | null;
  /**
   * Plan bond-app-ticket-desde-pr (D3): the remote work the ticket starts from — a PR's web
   * URL, or a branch URL (GitHub `/tree/<b>`, Azure `?version=GB<b>`) when it has no PR.
   * With it, `target_branch` is that existing branch and the run works on it.
   */
  source_pr_url?: string | null;
  /** The single repo (mode `single`), or the first one of the session for display. */
  repo_url: string;
  base_branch: string;
  /** P5: an existing hub (a repo with hub.toml) and its base. */
  hub_url?: string | null;
  hub_base?: string | null;
  /** P5: the session's repos (old tickets read as a list of one). */
  repos: TicketRepo[];
  /** P5: agent per repo of an existing hub (hub.toml name -> agent); the ticket's otherwise. */
  repo_agents: Record<string, string>;
  mode: TicketMode;
  target_branch: string;
  budget_usd: number;
  /** Max minutes before the watchdog terminates the run; 0 (the default) = no timeout. */
  timeout_minutes: number;
  agent: string;
  model?: string;
  prompt?: string;
  /** P4: shell commands run in the clone (as `runner`) before the push; all must pass. */
  verify_commands: string[];
  /** P4 (D-U): auto-bondify the cloned repo if not already bondified; default true. */
  bondify: boolean;
  /** Ticket 4ba169ec: the run container's memory in whole GiB; null = the orchestrator's default. */
  memory_gib?: number | null;
  /** Plan bond-app-ajustes-imagen P4: Docker inside the run (privileged container); default false. */
  docker?: boolean;
  /** «Navegador del host»: the run's agents drive a Chrome on the host (its own profile) through an MCP; default false. */
  host_browser?: boolean;
  /** «Comprimir contexto (headroom)»: pi's own providers (API key, OpenAI-style) go through a headroom proxy in the run; default false. */
  compress_context?: boolean;
  /** Issue #4 (P2): the person's Azure session in the run (az without az login); false unless sent (the form ticks it while there is a session). */
  azure_login?: boolean;
  /** Issue #4 (P2, D4): the subscription for this ticket; null = the default of Ajustes. */
  azure_subscription?: string | null;
  /** LOOP P1: the autonomous mode (hub tickets only, v1); disabled by default. */
  loop?: TicketLoop;
  /** P9: engine for bond team inside run container: 'hc' (default, native panes) or 'herdr' (TUI mode). */
  team_engine?: 'hc' | 'herdr';
  status: RunState;
  created_at: string;
  updated_at: string;
}

export interface CreateTicketInput {
  id?: string;
  title: string;
  description?: string;
  /** P7: linked GitHub issue URL. */
  issue_url?: string;
  story?: string;
  /**
   * Plan bond-app-ticket-desde-pr (D3): a PR or branch URL to start from. `POST /tickets`
   * resolves it and fills repo, branches, id and (if missing) title and story from it.
   */
  source_pr_url?: string;
  /** One of: repo_url (single repo), repos (list; two or more create a hub) or hub_url. */
  repo_url?: string;
  base_branch?: string;
  repos?: Array<{ url: string; base_branch?: string; agent?: string }>;
  hub_url?: string;
  hub_base?: string;
  repo_agents?: Record<string, string>;
  target_branch?: string;
  budget_usd?: number;
  /** Timeout in minutes; 0 (the default) = no timeout, negative is rejected. */
  timeout_minutes?: number;
  agent?: string;
  model?: string;
  prompt?: string;
  verify_commands?: string[];
  /** P4 (D-U): auto-bondify the cloned repo if not already bondified; default true. */
  bondify?: boolean;
  /** Ticket 4ba169ec: the run container's memory in whole GiB; omitted/null = the orchestrator's default. */
  memory_gib?: number | null;
  /** Plan bond-app-ajustes-imagen P4: Docker inside the run (privileged container); default false. */
  docker?: boolean;
  /** «Navegador del host»; default false. */
  host_browser?: boolean;
  /** «Comprimir contexto (headroom)»; default false. */
  compress_context?: boolean;
  /** Issue #4 (P2): «Login de Azure»; default false. */
  azure_login?: boolean;
  /** Issue #4 (P2): a subscription id (GUID) of the session, or null for the default. */
  azure_subscription?: string | null;
  /**
   * LOOP P1: `{ enabled, max_iterations? }`; without max_iterations the default from Ajustes,
   * null = no limit. Hub tickets only (v1, decision D7).
   */
  loop?: { enabled?: boolean; max_iterations?: number | null };
  /** P9: engine for bond team inside run container: 'hc' (default) or 'herdr'. */
  team_engine?: 'hc' | 'herdr';
}

export function validateVerifyCommands(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= 20 &&
    value.every((c) => typeof c === 'string' && c.trim().length > 0 && c.length <= 2000)
  );
}

export function validateGitHubUrl(url: string): boolean {
  if (!url || typeof url !== 'string') return false;
  return /^https:\/\/github\.com\/[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+(?:\.git)?$/.test(url.trim());
}

/** P7: validate GitHub issue URL: https://github.com/<owner>/<repo>/issues/<number> */
export function validateGitHubIssueUrl(url: string): boolean {
  if (!url || typeof url !== 'string') return false;
  const clean = url.trim().replace(/[#?].*$/, '');
  return /^https:\/\/github\.com\/[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+\/issues\/[1-9][0-9]*$/.test(clean);
}

/** P7: parse GitHub issue URL into owner, repo and issue number. */
export function parseGitHubIssueUrl(url: string): { owner: string; repo: string; issueNumber: number; repoUrl: string } {
  const clean = url.trim().replace(/[#?].*$/, '');
  const m = /^https:\/\/github\.com\/([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+)\/issues\/([1-9][0-9]*)$/.exec(clean);
  if (!m) throw new Error(`Not a GitHub issue URL: '${url}'`);
  return {
    owner: m[1],
    repo: m[2],
    issueNumber: parseInt(m[3], 10),
    repoUrl: `https://github.com/${m[1]}/${m[2]}.git`,
  };
}

/** Plan bond-app-azure-jira P2: validate Jira issue URL: https://<site>.atlassian.net/browse/<KEY-123> */
export function validateJiraIssueUrl(url: string): boolean {
  if (!url || typeof url !== 'string') return false;
  const clean = url.trim().replace(/[#?].*$/, '');
  return /^https:\/\/[a-zA-Z0-9_-]+\.atlassian\.net\/browse\/[a-zA-Z0-9_-]+$/.test(clean);
}

/** Plan bond-app-azure-jira P2: parse Jira issue URL into site and issueKey. */
export function parseJiraIssueUrl(url: string): { site: string; issueKey: string } {
  const clean = url.trim().replace(/[#?].*$/, '');
  const m = /^https:\/\/([a-zA-Z0-9_-]+\.atlassian\.net)\/browse\/([a-zA-Z0-9_-]+)$/.exec(clean);
  if (!m) throw new Error(`Not a Jira issue URL: '${url}'`);
  return {
    site: `https://${m[1]}`,
    issueKey: m[2],
  };
}

export interface Run {
  id: string;
  ticket_id: string;
  state: RunState;
  failure_reason?: FailureReason | string | null;
  container_id?: string | null;
  container_name?: string | null;
  /** P3 (D19): the run's hc machine (`bond-<runId>`) and its agent terminal (`<machine>/t1`). */
  hc_machine?: string | null;
  hc_terminal?: string | null;
  /**
   * Issue #3: the agent (and pi model) of this run after «Relanzar con resumen» with another
   * one; null = the ticket's. Only the run changes, not the ticket (decision in the issue).
   */
  agent_override?: string | null;
  model_override?: string | null;
  /** Issue #3 P4: when to resume an agent whose budget ran out (ISO), and which one. */
  resume_at?: string | null;
  resume_agent?: string | null;
  /** LOOP P3 (issue #2): the loop's state (none until «Iniciar loop»), review rounds and stalls. */
  loop_state?: 'running' | 'paused' | 'finishing' | 'finished' | 'stopped' | null;
  loop_iteration?: number;
  loop_stalls?: number;
  /** The person's set-up of the loop at «Iniciar loop» (plan, instructions, iterations) and their later messages to gru. */
  loop_config?: LoopConfig | null;
  cost_usd: number;
  cleanup_pending?: boolean;
  /** P4: consecutive verification failures; at the limit the run goes to `blocked`. */
  verify_failures?: number;
  /** P4: the pull request opened for the run's branch. */
  pr_url?: string | null;
  pr_number?: number | null;
  /** P5: the last hub analysis (see HubAnalysis), as stored. */
  hub_analysis?: HubAnalysis | null;
  /** P5: delivery state of each repo of a hub run (and of the hub), by name. */
  repo_states?: Record<string, RepoDelivery> | null;
  /** P7: accumulated execution time in active states (running, verifying, analyzing), in ms. */
  active_ms?: number;
  /** P7: timestamp when the current active segment started. Null when paused (waiting, blocked, finished). */
  last_active_at?: string | null;
  started_at?: string | null;
  finished_at?: string | null;
  created_at: string;
  updated_at: string;
}


/** P5: where each repo of a hub run stands in its delivery. */
export interface RepoDelivery {
  url: string;
  base: string;
  branch: string;
  /** pending: not delivered yet; pushed: branch on GitHub, no PR yet; pr_opened: done. */
  status: 'pending' | 'pushed' | 'pr_opened' | 'no_changes' | 'failed';
  sha?: string;
  pr_url?: string;
  pr_number?: number;
  error?: string;
  /** The hub itself, not one of its repos. */
  hub?: boolean;
}

/** P5: one thing the hub misses for the ticket, with the fix bond-app can apply. */
export interface HubGap {
  id: string;
  kind:
    | 'repo_without_url'
    | 'unsupported_url'
    | 'repo_inaccessible'
    | 'base_missing'
    | 'agent_missing'
    | 'hub_check'
    | 'missing_repo'
    | 'agent_not_ready';
  /** The repo's name in hub.toml (or the proposed name for a missing one). */
  repo?: string;
  message: string;
  /** What «Aprobar arreglos» does; null when only a person can fix it. */
  fix: HubFix | null;
}

export type HubFix =
  | { action: 'hub_add'; name: string; url: string; base_branch: string }
  | { action: 'set_url'; name: string; url: string };

export interface HubAnalysisRepo {
  name: string;
  path: string;
  url: string | null;
  base: string;
  link: string;
  agent?: string;
}

/** P5: what the run found before launching any repo agent. */
export interface HubAnalysis {
  status: 'ready' | 'gaps';
  hub: string;
  created: boolean;
  repos: HubAnalysisRepo[];
  gaps: HubGap[];
  /** Notes that do not stop the run (e.g. the hub agent gave no usable answer). */
  warnings: string[];
  /** What the hub agent said, in short (or why it could not say anything). */
  agent_summary: string | null;
  checked_at: string;
}

export interface RunStateChangedPayload {
  run_id: string;
  ticket_id: string;
  old_state: RunState;
  new_state: RunState;
  reason?: string | null;
  timestamp: number;
}

export interface RunCostUpdatedPayload {
  run_id: string;
  ticket_id: string;
  cost_usd: number;
  timestamp: number;
}

export interface AgentEventPayload {
  run_id: string;
  ticket_id: string;
  event: string;
  payload: Record<string, unknown>;
  timestamp: number;
}

export interface OrchestratorEvent {
  id?: number;
  run_id: string;
  ticket_id: string;
  type: 'run.state_changed' | 'run.cost_updated' | 'agent.event' | 'run.pr_opened' | 'hub.analysis';
  payload: RunStateChangedPayload | RunCostUpdatedPayload | AgentEventPayload | Record<string, unknown>;
  created_at: string;
}

export interface AgentCredential {
  agent: string;
  provider?: string;
  config_json: string;
  updated_at: string;
}

export interface AgentCredentialSummary {
  agent: string;
  provider?: string;
  configured: boolean;
  updated_at?: string;
  /** P1: account email for agy (read from id_token_email of antigravity-oauth-token; never the token). */
  email?: string;
  /** claude: when its `claude setup-token` token ends (one year after it was stored). */
  expires_at?: string;
}

/**
 * Issue #4: the person's Azure session (`az login --use-device-code` in Ajustes), as Ajustes
 * and doctor see it: who, which tenant, the subscriptions and the default one; never a token.
 */
export interface AzureLoginSummary {
  configured: boolean;
  user?: string;
  tenant_id?: string;
  /** That tenant's name, when known (az's profile or its tenant list at login). */
  tenant_name?: string;
  /** The default subscription for the runs (Ajustes; a ticket may pick another, P2). */
  subscription?: { id: string; name: string } | null;
  /** Every subscription the session sees, with its tenant (and the tenant's name when az knows it). */
  subscriptions?: Array<{ id: string; name: string; tenant_id: string; tenant_name?: string }>;
  updated_at?: string;
  /** The refresh token lapses about 90 days after the login (D5: runs never refresh the store). */
  expires_at?: string;
  expired?: boolean;
}

export type AgyLoginStatus =
  | 'idle'
  | 'starting'
  | 'waiting_code'
  | 'authenticating'
  | 'success'
  | 'error';

export interface AgyLoginSessionState {
  status: AgyLoginStatus;
  url?: string;
  /** Device flows (copilot): the code the person types at `url`; nothing to paste back. */
  user_code?: string;
  /** True when the login finishes by itself once authorized (no code to submit). */
  device?: boolean;
  /** The orchestrator catches the browser's return itself (codex); pasting is the fallback. */
  auto?: boolean;
  email?: string;
  error?: string;
}

/** Plan bond-app-azure-jira P1: what the API says about the Azure DevOps PAT (never the PAT). */
export interface AzureDevOpsCredentialSummary {
  configured: boolean;
  org_url?: string;
  account?: string;
  /** The PAT also reaches the run's agents (AZURE_DEVOPS_* variables). */
  agents_enabled?: boolean;
  updated_at?: string;
}

/** D20: what the API says about the stored GitHub credential (never the token). */
export interface GitHubCredentialSummary {
  configured: boolean;
  login?: string;
  updated_at?: string;
}

/** W-P1: what the API says about the runner image (presence and, when the image carries
 * the /opt/runner-agents manifest, the agents baked into it). */
export interface RunnerImageInfo {
  present: boolean;
  agents?: string[];
  /** Plan bond-app-ajustes-imagen P2: tool groups and extra apt packages it was built with. */
  tools?: string[];
  apt_extra?: string[];
  /** Filled by the setup state: what it lacks against the selection (⟳ in Ajustes). */
  stale?: boolean;
  missing_agents?: string[];
  missing_tools?: string[];
  extra_tools?: string[];
  apt_changed?: boolean;
  /** Fingerprint of the recipe it was built with (image label); absent on older images. */
  recipe?: string;
  /** The recipe (Dockerfile, setup.sh, versions.env…) changed since it was built. */
  recipe_changed?: boolean;
}

/** W-P1: the aggregated setup state the wizard and the Ajustes panel read. */
export interface SetupState {
  /** gh configured + at least one agent with credential + runner image present. */
  complete: boolean;
  setup_done: boolean;
  agents_selected: string[];
  agents: Array<{ agent: string; configured: boolean }>;
  github: { configured: boolean; login?: string };
  image: RunnerImageInfo;
  /** W-P4: model chosen for prompt suggestions (supi); null = «sin sugerencias». */
  suggestions_model: string | null;
  /** D-M1: default working model for pi; null = provider baked default. */
  default_model: string | null;
  /** P3: full model ids configured for pi (provider/id). */
  models: string[];
  /** Plan bond-app-ajustes-imagen P2: tool groups and extra apt packages chosen for the image. */
  tools_selected: string[];
  apt_extra: string[];
  /** The tool groups the image can carry (id, label, description, default, size_mb). */
  catalog: Array<{ id: string; label: string; description: string; default: boolean; size_mb: number }>;
}

/** gh / GitHub tokens: gho_…, ghp_…, github_pat_… — one word, no whitespace. */
export function validateGitHubToken(token: unknown): token is string {
  return typeof token === 'string' && /^[A-Za-z0-9_]{20,255}$/.test(token);
}

/** A GitHub login: 1-39 letters, digits or single hyphens. */
export function validateGitHubLogin(login: unknown): login is string {
  return typeof login === 'string' && /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(login);
}

/** Plan bond-app-azure-jira P2: Jira Cloud credential. */
export interface JiraCredential {
  site: string;
  email: string;
  token: string;
  agents_enabled: boolean;
  account_name?: string | null;
  updated_at: string;
}

export interface JiraCredentialSummary {
  configured: boolean;
  site?: string;
  email?: string;
  agents_enabled?: boolean;
  account_name?: string | null;
  updated_at?: string;
}

export function validateJiraSite(site: unknown): site is string {
  if (typeof site !== 'string') return false;
  return /^https:\/\/[a-zA-Z0-9_-]+\.atlassian\.net\/?$/.test(site.trim());
}

export function normalizeJiraSite(site: string): string {
  return site.trim().replace(/\/+$/, '');
}

export function validateJiraEmail(email: unknown): email is string {
  return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

export function validateJiraToken(token: unknown): token is string {
  return typeof token === 'string' && token.trim().length > 0;
}

/** P7: Row of `bond team status --json` inside the run's container. */
export interface TeamStatusRow {
  branch: string;
  path: string;
  state: 'trabajando' | 'bloqueado' | 'sin commitear' | 'lista' | 'integrada' | 'sin commits' | string;
  ahead: number;
  files: string[];
  dirty: number;
  integrated: boolean;
  worked?: boolean;
  managed?: boolean;
  repo?: string;
  base?: string;
  agent?: {
    name?: string;
    kind?: string;
    status?: string;
    question?: string;
    pane?: string;
    terminal?: string;
    notice?: boolean;
  };
}

/** P4: Live terminal of a run machine reported by hc. */
export interface RunTerminal {
  address: string;
  name: string;
  agent: string;
  state: string;
  status: unknown;
  turn: number;
  where: string;
  cwd: string;
  labels?: Record<string, string>;
  exit_code?: number | null;
}

/** LOOP (issue #2): what the person chose when starting the loop, and what they told gru later. */
export interface LoopConfig {
  /** The plan gru carries out, relative to the hub (docs/plans/<file>.md). */
  plan: string;
  /** The person's instructions for this loop (may be empty). */
  instructions: string;
  /** Maximum review rounds for this loop; null = no limit. */
  max_iterations: number | null;
  /** Messages the person sent gru while the loop ran. */
  messages: Array<{ at: string; text: string }>;
}
