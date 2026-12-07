import fs from 'node:fs';
import { piCompactionCommand, piCompactionOverrides } from './pi-compaction.ts';
import { promptArgs, unattendedFlags } from './agent-flags.ts';
import { isHerdrAgentWaiting, isLeaderHerdrAgent, isLeaderTerminal, isTerminalWaiting } from './agent-waiting.ts';
import { PI_SESSION_TAIL_SCRIPT, budgetExhaustedIn, compactionFailedIn, piContextStuck, resumeTimeFrom, stuckReason, type PiSessionTail, type StuckFinding, type StuckKind } from './stuck.ts';
import { ARTIFACTS_DIR, archiveArtifacts, listArtifacts, readArtifact, type ArtifactEntry } from './artifacts.ts';
import { attachedContainerUri, ensureAttachedContainerRunnerConfig } from './vscode.ts';
import { BOND_APP_LOOP_CLI, LOOP_ENV_OFF_COMMAND, LOOP_ENV_ON_COMMAND, LOOP_LOG_APPEND_SCRIPT, LOOP_PLANS_SCRIPT, LOOP_SKILLS_SCRIPT, LOOP_TEXT_MAX, PLAN_PATH_RE, askMessage, loopEnv, loopLogMessage, loopLogPath, loopLogStart, loopMessageText, loopStartMessage, nextRound, sortPlans, type LoopState } from './loop.ts';
import { HANDOFF_GATHER_SCRIPT, buildHandoff, decisionsBy, parseGather, redactSecrets } from './handoff.ts';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { TicketRepository } from '../db/ticket-repo.ts';
import { RunRepository } from '../db/run-repo.ts';
import { SettingsRepository, azureSubscriptions } from '../db/settings-repo.ts';
import { EventBus } from '../sse/event-bus.ts';
import { DockerClient, workspaceVolumeName, type DockerContainerSummary } from '../runner/docker-client.ts';
import { Watchdog } from './watchdog.ts';
import { CostTracker } from './cost-tracker.ts';
import { HcClient, HcError, machineNameForRun, type HcMachineInfo, type HcTerminalDetails } from '../runner/hc-client.ts';
import { validateTransition, InvalidStateTransitionError } from './state-machine.ts';
import { rebuildRunnerImage as rebuildRunnerImageImpl, runnerRecipeHash, type RunnerBuildOptions, type RunnerVersions } from '../runner/image-builder.ts';
import { GitHubApiError, GitHubClient, parseGitHubRepo } from '../runner/github-client.ts';
import { JiraClient } from '../runner/jira-client.ts';
import {
  assertHubPushTarget,
  assertPushTarget,
  bundlePathFor,
  BUNDLE_PATH,
  COMMIT_EXIT,
  COMMIT_SCRIPT,
  PUSH_EXIT,
  PUSH_SCRIPT,
  PushNotAllowedError,
  pullRequestBody,
  tail,
  TREE_SCRIPT,
  GIT_SETUP_COMMAND,
  BOND_SYNC_COMMIT_SCRIPT,
} from './delivery.ts';
import { HubMountError, HubSession, proposeUrls } from './hub-session.ts';
import { AzureDevOpsApiError, AzureDevOpsClient } from '../runner/azure-devops-client.ts';
import { azureRepoUrl, parseAzureRepoUrl, repoHostOf, repoLabel, validateRepoUrl } from './repo-host.ts';
import { parseSourceUrl, type PullRequestHit, type SourceHubInfo, type SourceHubRef, type SourceHubRepoStatus, type SourceInfo, type SourceRef } from './pr-source.ts';
import { UpdateChecker } from './updates.ts';
import { BOND_CONFIG_PREFIX, HubCreator, HubCreateError, type HubCreateInput, type HubJob } from './hub-create.ts';
import { HEADROOM_PROXY_SCRIPT, planHeadroomForPi } from './headroom.ts';
import { HOST_BROWSER_LOGIN_RULE, HOST_BROWSER_MCP_COMMAND, HOST_BROWSER_MCP_NAME, HostBrowser } from './host-browser.ts';
import { PortTunnelManager, validateTunnelPort, type TunnelInfo } from './port-tunnel.ts';
import { inspectCleanup, runCleanup, type CleanupReport, type CleanupResult } from './cleanup.ts';
import { AgyLoginManager, AZURE_LOGIN_SPEC, CLAUDE_LOGIN_SPEC, CODEX_LOGIN_SPEC, COPILOT_LOGIN_SPEC, type AgyLoginDriver } from './agy-login.ts';
import { buildSetupState, parseRunnerManifest } from './setup.ts';
import { HUB_DIR, NAME_RE, agentGaps, analysisPrompt, buildAnalysis, fixedGaps, parseAgentAnswer, parseHubToml, repoNameFromUrl, teamAgentFor, teamAgents, type HubToml } from './hub.ts';
import {
  validateGitHubUrl,
  validateGitHubIssueUrl,
  parseGitHubIssueUrl,
  validateJiraIssueUrl,
  parseJiraIssueUrl,
  normalizeJiraSite,
  isValidAgent,
  SUPPORTED_AGENTS,
  type SupportedAgent,
  type HubAnalysis,
  type HubFix,
  type RepoDelivery,
  type Run,
  type Ticket,
  type LoopConfig,
  type CreateTicketInput,
  type RunState,
  type FailureReason,
  type TeamStatusRow,
  type RunTerminal,
  type RunnerImageInfo,
  type SetupState,
  normalizeMemoryGib,
} from '../types.ts';
import type { AppConfig } from '../config.ts';

/** Gaps that are the hub agent's opinion, which a person may overrule («Seguir sin ellos»). */
const HUB_OPINION_GAPS = new Set(['missing_repo', 'agent_not_ready']);

/** Sentinel `resume_agent` for runs waiting to retry hub analysis after a budget reset. */
const ANALYSIS_RESUME_AGENT = 'hub-analysis';

/** Read-only / headless invocation per supported agent for hub analysis (pi first when available). */
const HEADLESS_ANALYSIS_ARGV: Record<SupportedAgent, string[]> = {
  pi: ['pi', '-p', '--no-session', '--no-approve', '--tools', 'read,grep,find,ls'],
  claude: ['claude', '-p', '--dangerously-skip-permissions'],
  codex: ['codex', 'exec', '--dangerously-bypass-approvals-and-sandbox', '--dangerously-bypass-hook-trust'],
  agy: ['agy', '-p', '--dangerously-skip-permissions'],
  copilot: ['copilot', '--yolo', '-p'],
};

class HubAnalysisBudgetError extends Error {
  readonly agent: string;
  readonly finding: StuckFinding;
  constructor(agent: string, finding: StuckFinding) {
    super(stuckReason(agent, finding));
    this.agent = agent;
    this.finding = finding;
  }
}

/** A full context is relaunched on its own once in this window per agent; a second time waits for the person. */
export const AUTO_RELAUNCH_WINDOW_MS = 30 * 60 * 1000;

/** Setting: azure-cli is wanted in the runner image (its login was tried without it). */
export const AZURE_CLI_WANTED = 'image_azure_cli';

/** az's config in a run: no prompts about subscriptions, no telemetry. */
const AZURE_RUN_CONFIG = '[core]\nlogin_experience_v2 = off\ncollect_telemetry = false\n';

/** azureProfile.json with `subscriptionId` as the default subscription (the others stay). */
export function azureProfileWithDefault(profileText: string, subscriptionId: string): string {
  const doc = JSON.parse(profileText.replace(/^\uFEFF/, '')) as { subscriptions?: Array<Record<string, unknown>> };
  for (const sub of doc.subscriptions ?? []) sub.isDefault = sub.id === subscriptionId;
  return JSON.stringify(doc);
}

/** The waits the loop puts the run in (loopWait): only the person ends them. */
export function isLoopWaitReason(reason: string | null | undefined): boolean {
  return /^(gru necesita a una persona|Loop parado|Loop terminado con evaluación negativa)/.test(String(reason ?? ''));
}

/**
 * Ticket 4ba169ec: the docker memory limit a run's container gets: the ticket's fixed size
 * in whole GiB when it has one, the orchestrator's BOND_APP_MEMORY otherwise.
 */
export function ticketMemory(ticket: Pick<Ticket, 'memory_gib'>, configMemory: string): string {
  return ticket.memory_gib ? `${ticket.memory_gib}g` : configMemory;
}

export class NotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotFoundError';
  }
}

export class ConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConflictError';
  }
}

export class JsonParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JsonParseError';
  }
}

export class PayloadTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PayloadTooLargeError';
  }
}

export class UnmergedBranchError extends Error {
  public readonly repo: string;
  public readonly branch: string;
  public readonly base: string;

  constructor(repo: string, branch: string, base: string) {
    super(`Remote branch '${branch}' in '${repo}' is not merged into '${base}'`);
    this.name = 'UnmergedBranchError';
    this.repo = repo;
    this.branch = branch;
    this.base = base;
  }
}

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

/**
 * D20: launching needs a GitHub credential (the user's gh session stored from Ajustes) or
 * an explicit token in the request. The message is shown as is by the launch dialog.
 */
/** Plan bond-app-azure-jira P1: a ticket on Azure Repos with no Azure DevOps PAT stored. */
export class AzureDevOpsCredentialMissingError extends ValidationError {
  code = 'azure_devops_credential_missing';
  constructor() {
    super('No hay credencial de Azure DevOps: añade la organización y el PAT en Ajustes → Azure DevOps antes de lanzar el run');
    this.name = 'AzureDevOpsCredentialMissingError';
  }
}

export class GitHubCredentialMissingError extends ValidationError {
  code = 'github_credential_missing';
  constructor() {
    super('No hay credencial de GitHub: conéctala en Ajustes («Usar mi sesión de gh») antes de lanzar el run');
    this.name = 'GitHubCredentialMissingError';
  }
}

/**
 * Plan bond-app-ticket-desde-pr P1: resolving a PR or branch failed; `code` is the API's
 * error (source_invalid, source_not_found, source_fork, source_closed, github_/azure_…).
 */
export class SourceError extends Error {
  code: string;
  status: number;
  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = 'SourceError';
    this.code = code;
    this.status = status;
  }
}

export { PushNotAllowedError };

export class RebuildInProgressError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RebuildInProgressError';
  }
}

export interface StartRunOptions {
  githubToken?: string;
  allowExistingRemoteBranch?: boolean;
}

/**
 * L5: Test-only options isolated behind startRunForTest factory.
 */
export interface TestStartRunOptions extends StartRunOptions {
  skipClone?: boolean;
  extraMounts?: string[];
  gitInsteadOf?: Record<string, string>;
}

/** E5: the notice of a run whose agent exited with a non-zero code (or was closed). */
/** Agents that need their own login in Ajustes, and the notice of a run without it. */
export const LOGIN_REQUIRED: Record<string, string> = {
  agy: 'sin sesion agy: haz Login OAuth en Ajustes',
  claude: 'sin sesión claude: haz «Login con Claude» en Ajustes',
  codex: 'sin sesión codex: haz «Login con ChatGPT» en Ajustes → Agentes',
  copilot: 'sin sesión copilot: haz «Login con Copilot» en Ajustes → Agentes',
};

/** The agent says it has no valid session (agy signed out; claude's token missing, expired
 *  or revoked). */
export function signedOutOn(agent: string, screen: string): boolean {
  if (agent === 'agy') return screen.includes('You are currently not signed in');
  if (agent === 'claude') {
    return /Not logged in|Please run \/login|Invalid API key|OAuth token (has expired|has been revoked|revoked)|authentication_error|Failed to authenticate/i.test(screen);
  }
  if (agent === 'codex') {
    // Its welcome screen without a session, or a session it could not refresh.
    return /Sign in with ChatGPT|Please (log|sign) in again|could not be refreshed|refresh token (was )?(already used|revoked|expired)|Not logged in/i.test(screen);
  }
  if (agent === 'copilot') {
    return /Please (run|use) \/login|No authentication information found|not (logged|signed) in to GitHub|Bad credentials|authentication failed/i.test(screen);
  }
  return false;
}

/** A ticket asks for Docker in the run and the runner image does not carry it. */
export const DOCKER_REQUIRED = 'el ticket pide Docker y la imagen no lo lleva: marca «Docker en el run» en Ajustes → Imagen y reconstruye';

/** What AGENT_ENV_SCRIPT holds: it exports every agent-env.d/*.env of the user. */
export const AGENT_ENV_SCRIPT_BODY = [
  '# bond-app: credenciales para los agentes del run (plan bond-app-azure-jira P0).',
  '# Lo carga el arranque del core de hc (viaCommandFor): lo heredan todas sus terminales.',
  'for _bond_env in "$HOME"/.config/bond-app/agent-env.d/*.env; do',
  '  [ -r "$_bond_env" ] && . "$_bond_env"',
  'done',
  'unset _bond_env',
  '',
].join('\n');

export const AGENT_VIA_SCRIPT_BODY = [
  '#!/bin/sh',
  '[ -r /home/runner/.config/bond-app/agent-env.sh ] && . /home/runner/.config/bond-app/agent-env.sh',
  'exec sh -c "$1"',
  '',
].join('\n');

/**
 * One agent-env file: `export NAME='value'` lines, shell-quoted. Names are upper-case
 * identifiers; values may not carry newlines or NUL (they would break the file).
 */
export function agentEnvFile(source: string, vars: Record<string, string>): string {
  if (!/^[a-z][a-z0-9-]{0,40}$/.test(source)) throw new ValidationError(`Invalid agent env source '${source}'`);
  const lines = [`# bond-app: ${source} (no editar: se reescribe en cada run)`];
  for (const [name, value] of Object.entries(vars)) {
    if (!/^[A-Z_][A-Z0-9_]{0,63}$/.test(name)) throw new ValidationError(`Invalid variable name '${name}'`);
    if (/[\n\r\0]/.test(value)) throw new ValidationError(`Variable '${name}' cannot contain line breaks`);
    lines.push(`export ${name}='${value.replace(/'/g, `'\\''`)}'`);
  }
  return lines.join('\n') + '\n';
}

export function agentExitedReason(exitCode: number | null | undefined): string {
  return `El agente se cerró (código ${exitCode ?? '?'}): escríbele para relanzarlo o márcalo terminado`;
}

export class Orchestrator {
  public ticketRepo: TicketRepository;
  public runRepo: RunRepository;
  public settingsRepo: SettingsRepository;
  public eventBus: EventBus;
  public dockerClient: DockerClient;
  public config: AppConfig;
  public watchdog: Watchdog;
  public costTracker: CostTracker;
  public portTunnels: PortTunnelManager = new PortTunnelManager();
  // P3 (D19): registers each run's container as an hc machine (docker exec, no SSH).
  public hcClient: HcClient;
  // P4: opens the run's pull request with the GitHub REST API (token in the header only).
  public github: GitHubClient;
  /** Plan bond-app-azure-jira P1: Azure Repos (PR and branches) with the stored PAT. */
  public azure: AzureDevOpsClient = new AzureDevOpsClient();

  private reconcileTimer: NodeJS.Timeout | null = null;
  /** Issue #3 P3: the stuck-agent sweep, and what it found per run (its waiting reason). */
  private stuckTimer: NodeJS.Timeout | null = null;
  private stuckByRun = new Map<string, { name: string; kind: StuckKind; reason: string; resets?: string | null }>();
  private budgetCooldowns = new Map<SupportedAgent, { until: Date; reason: string; resets: string | null; runId: string }>();
  private checkingStuck = false;
  private inFlightTerminations = new Set<string>();
  private startingRuns = new Set<string>();
  private isReconciling = false;
  // L2: Cancellation requested while run is starting
  private cancellationRequested = new Set<string>();

  get startingRunsCount(): number {
    return this.startingRuns.size;
  }

  get inFlightTerminationsCount(): number {
    return this.inFlightTerminations.size;
  }

  get isReconcilingInProgress(): boolean {
    return this.isReconciling;
  }
  // N-1 (P1 debt): strikes per run for consecutive periodic sweeps with the container not Up.
  private missingContainerStrikes = new Map<string, number>();
  // P2 criterion 7: guard against concurrent image rebuilds.
  private rebuildInFlight = false;
  /** The current or last image build, for Ajustes' progress bar (GET /system/rebuild). */
  private rebuildStatus: {
    running: boolean;
    started_at: string | null;
    finished_at: string | null;
    step: number;
    total: number;
    detail: string;
    ok: boolean | null;
    error: string | null;
  } = { running: false, started_at: null, finished_at: null, step: 0, total: 0, detail: '', ok: null, error: null };
  private rebuildImpl: (image: string, options?: RunnerBuildOptions) => Promise<void>;
  // P4: deliveries in progress (verify, commit, push, PR), one per run.
  private deliveries = new Map<string, Promise<Run>>();
  /** Issue #3: runs with an agent relaunch in progress (one at a time per run). */
  private relaunching = new Set<string>();
  /** When each run agent (`<run>/<name>`) was last relaunched on its own for a full context. */
  private autoRelaunchedAt = new Map<string, number>();
  // P4: a token given explicitly at start (not stored); delivery falls back to the stored one.
  private runTokens = new Map<string, string>();
  // P5: hub analyses in progress (fixed checks, hub agent, then the team), one per run.
  private analyses = new Map<string, Promise<Run>>();
  // P5: why each repo of a run's hub could not be mounted (lost on restart: then the
  // analysis only says it is not there).
  private mountFailures = new Map<string, Record<string, string>>();
  // P5 review H1: runs whose fixes are being applied (analyzing, but not stranded).
  private approving = new Set<string>();
  // Plan 2026-11-30 P1: runs whose container is being replaced with the current runner image.
  private upgrading = new Set<string>();
  // Plan 2026-11-30 P3: non-blocking cache of whether a live run's container uses an outdated image.
  private imageOutdatedCache = new Map<string, { at: number; containerId: string; image: string; outdated: boolean }>();
  private imageOutdatedInFlight = new Set<string>();
  // P5 review M-2: a person's instructions for the hub agent («Desbloquear»), per run.
  private analysisNotes = new Map<string, string>();
  // P7 / D6-rev (2026-11-25): per-run long-lived docker exec FIFO watcher for 'bond-app pr' channel
  private runPrWatchers = new Map<string, { token: string; stop: () => void }>();
  public agyLoginManager: AgyLoginManager;
  /** Plan bond-app-claude-agente P2: `claude setup-token` in a throwaway container. */
  public claudeLoginManager: AgyLoginManager;
  public codexLoginManager: AgyLoginManager;
  public copilotLoginManager: AgyLoginManager;
  public azureLoginManager: AgyLoginManager;
  /** «Hay versión nueva» (bond-app, bond): started by the real process (index.ts), not by tests. */
  public updates = new UpdateChecker();
  public jira: JiraClient;

  constructor(
    ticketRepo: TicketRepository,
    runRepo: RunRepository,
    settingsRepo: SettingsRepository,
    eventBus: EventBus,
    dockerClient: DockerClient,
    config: AppConfig,
    // P2 criterion 7: injectable for tests; the real docker build is never run in unit/UI tests.
    rebuildImpl: (image: string, options?: RunnerBuildOptions) => Promise<void> = rebuildRunnerImageImpl,
    hcClient: HcClient = new HcClient(),
    github: GitHubClient = new GitHubClient(),
    agyLoginDriver?: AgyLoginDriver,
    jira: JiraClient = new JiraClient()
  ) {
    this.github = github;
    this.jira = jira;
    this.rebuildImpl = rebuildImpl;
    this.hcClient = hcClient;
    this.ticketRepo = ticketRepo;
    this.runRepo = runRepo;
    this.settingsRepo = settingsRepo;
    this.eventBus = eventBus;
    this.dockerClient = dockerClient;
    this.config = config;
    this.watchdog = new Watchdog(runRepo, ticketRepo, config.watchdogIntervalMs);
    this.watchdog.setOrchestrator(this);
    this.costTracker = new CostTracker(runRepo, eventBus);
    this.agyLoginManager = new AgyLoginManager({
      runnerImage: config.runnerImage,
      dataDir: config.dataDir,
      driver: agyLoginDriver,
    });
    this.claudeLoginManager = new AgyLoginManager({
      runnerImage: config.runnerImage,
      dataDir: config.dataDir,
      driver: agyLoginDriver,
      spec: CLAUDE_LOGIN_SPEC,
      // The one-year token is the credential: kept like any other, injected per run (D7).
      onToken: (token) => this.settingsRepo.setCredential('claude', token, 'setup-token'),
    });
    // Plan bond-app-codex-copilot: the ChatGPT session and copilot's token, kept like any
    // credential and injected per run by stdin (D7).
    this.codexLoginManager = new AgyLoginManager({
      runnerImage: config.runnerImage,
      dataDir: config.dataDir,
      driver: agyLoginDriver,
      spec: CODEX_LOGIN_SPEC,
      maxDurationMs: 15 * 60 * 1000,
      onToken: (content) => this.settingsRepo.setCredential('codex', content, 'chatgpt'),
    });
    this.copilotLoginManager = new AgyLoginManager({
      runnerImage: config.runnerImage,
      dataDir: config.dataDir,
      driver: agyLoginDriver,
      spec: COPILOT_LOGIN_SPEC,
      maxDurationMs: 15 * 60 * 1000,
      onToken: (content) => this.settingsRepo.setCredential('copilot', content, 'copilot-login'),
    });
    // Issue #4 (P1): the person's Azure session (device code), kept in the credential store (D3).
    this.azureLoginManager = new AgyLoginManager({
      runnerImage: config.runnerImage,
      dataDir: config.dataDir,
      driver: agyLoginDriver,
      spec: AZURE_LOGIN_SPEC,
      maxDurationMs: 15 * 60 * 1000,
      // az missing from the image: the next rebuild puts azure-cli in.
      onMissingBinary: () => this.settingsRepo.setSetting(AZURE_CLI_WANTED, '1'),
      onToken: (content) => this.settingsRepo.setAzureLogin(JSON.parse(content)),
    });
    if (this.config.dataDir) {
      this.settingsRepo.setDataDir(this.config.dataDir);
    }
  }

  async start(): Promise<void> {
    await this.reconcile({ boot: true });
    void this.refreshImageAgents();
    // «Navegador del host»: the relays of the runs that were using it before the restart.
    if (this.config.dataDir) this.reattachHostBrowsers();
    this.watchdog.start();
    // Periodic reconcile for retry of cleanup_pending and orphan collection (H-A, N3, M3)
    if (this.config.reconcileIntervalMs > 0) {
      this.reconcileTimer = setInterval(() => {
        this.reconcile({ boot: false }).catch(() => {
          // Log or handle periodic reconcile background error
        });
      }, this.config.reconcileIntervalMs);
    }
    if (this.config.stuckCheckIntervalMs > 0) {
      this.stuckTimer = setInterval(() => {
        this.checkStuckAgents().catch(() => {});
      }, this.config.stuckCheckIntervalMs);
    }
  }

  async stop(): Promise<void> {
    this.watchdog.stop();
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    if (this.stuckTimer) {
      clearInterval(this.stuckTimer);
      this.stuckTimer = null;
    }
    await this.agyLoginManager.cancel();
    await this.claudeLoginManager.cancel();
    await this.codexLoginManager.cancel();
    await this.copilotLoginManager.cancel();
    await this.azureLoginManager.cancel();
    this.updates.stop();
    await this.hostBrowserImpl?.stop().catch(() => undefined);
    this.hostBrowserImpl = null;
    await this.portTunnels.closeAll().catch(() => undefined);
    for (const [, w] of this.runPrWatchers.entries()) {
      try { w.stop(); } catch {}
    }
    this.runPrWatchers.clear();
  }

  /**
   * Helper to determine agent configuration file path (M7, N8).
   * Validates strictly against SUPPORTED_AGENTS to prevent directory traversal.
   */
  getAgentConfigPath(agent: string): string {
    if (!isValidAgent(agent)) {
      throw new ValidationError(`Unsupported agent '${agent}' (N8)`);
    }
    switch (agent) {
      case 'pi':
        return '/home/runner/.pi/agent/models.json';
      case 'claude':
        // The `claude setup-token` token; the image's claude wrapper reads it (decision 2026-11-23).
        return '/home/runner/.claude/oauth-token';
      case 'codex':
        // The ChatGPT session of `codex login` (plan bond-app-codex-copilot).
        return '/home/runner/.codex/auth.json';
      case 'copilot':
        // `copilot login`'s token file (authTokens); its settings.json is baked, never overwritten.
        return '/home/runner/.copilot/config.json';
      case 'agy':
        return '/home/runner/.gemini/antigravity-cli/antigravity-oauth-token';
    }
  }

  /**
   * Write each agent's stored credential into the container as runner (0600), under
   * `home` (the runner's HOME, or the hub agent's throwaway one; review M-1).
   */
  /** Every agent with a stored credential (same user, same D7 regime). Runs inject all
   * of them because an agent inside a run may delegate to another (bond team in-container). */
  allConfiguredAgents(): string[] {
    return this.settingsRepo.listSummaries()
      .filter((s) => s.configured)
      .map((s) => s.agent);
  }

  /**
   * Plan bond-app-azure-jira P0: credentials meant for the agents of the run (their MCP
   * servers, skills, delegates), as environment variables. Each source becomes
   * `~/.config/bond-app/agent-env.d/<name>.env` (0600, by stdin) and the script BASH_ENV
   * points at (AGENT_ENV_SCRIPT, the hc core starts with it) exports them all. Never
   * through `docker -e`, arguments or the image (D7).
   */
  agentEnvSources(): Array<{ name: string; vars: Record<string, string> }> {
    const sources: Array<{ name: string; vars: Record<string, string> }> = [];
    // P1: the Azure DevOps PAT, for `az devops`/`az repos` and the user's PR skills.
    const azure = this.settingsRepo.getAzureDevOpsCredential?.();
    if (azure && azure.agents_enabled) {
      sources.push({
        name: 'azure-devops',
        vars: { AZURE_DEVOPS_ORG_URL: azure.org_url, AZURE_DEVOPS_PAT: azure.pat, AZURE_DEVOPS_EXT_PAT: azure.pat },
      });
    }
    // P2: the Jira API token, for the Jira MCP and skills.
    const jiraCred = this.settingsRepo.getJiraCredential();
    if (jiraCred && jiraCred.agents_enabled && jiraCred.site && jiraCred.email && jiraCred.token) {
      sources.push({
        name: 'jira',
        vars: {
          JIRA_URL: jiraCred.site,
          JIRA_USERNAME: jiraCred.email,
          JIRA_API_TOKEN: jiraCred.token,
        },
      });
    }
    return sources;
  }

  /** The org's Azure repos, cached a few minutes: the repo search asks on every keystroke. */
  private azureReposCache: { org: string; at: number; repos: Array<{ url: string; project: string; name: string; default_branch?: string }> } | null = null;
  private hubTomlCache = new Map<string, { at: number; toml: HubToml | null }>();

  /**
   * Alta de ticket (Qué · Dónde · Quién): the repos to offer for «Dónde», in this order —
   * favorites (★), recent ones (repos of the user's tickets, newest first), the Azure
   * organization's repos and, with a query, GitHub's search. Each with its host, a label
   * and the default branch when known; `q` filters by words (any order). A source that
   * fails reports its error and the rest still answer.
   */
  async suggestRepos(q: string): Promise<{
    repos: Array<{ url: string; label: string; host: 'github' | 'azure'; base?: string; favorite: boolean; recent: boolean; source: 'favorite' | 'recent' | 'azure' | 'github' }>;
    errors: Record<string, string>;
  }> {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const matches = (text: string) => words.every((w) => text.toLowerCase().includes(w));
    const key = (url: string) => url.trim().replace(/\.git$/, '').replace(/\/+$/, '').toLowerCase();
    const favorites = this.settingsRepo.getFavoriteRepos();
    const favKeys = new Set(favorites.map(key));
    const recents: string[] = [];
    for (const t of [...this.ticketRepo.list()].sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))) {
      if (t.mode === 'hub' || !t.repo_url || !validateRepoUrl(t.repo_url)) continue;
      if (!recents.some((r) => key(r) === key(t.repo_url))) recents.push(t.repo_url);
      if (recents.length >= 10) break;
    }
    const recentKeys = new Set(recents.map(key));
    const out = new Map<string, { url: string; label: string; host: 'github' | 'azure'; base?: string; favorite: boolean; recent: boolean; source: 'favorite' | 'recent' | 'azure' | 'github' }>();
    const add = (url: string, source: 'favorite' | 'recent' | 'azure' | 'github', base?: string) => {
      const host = repoHostOf(url);
      if (!host) return;
      const k = key(url);
      const prev = out.get(k);
      if (prev) {
        if (base && !prev.base) prev.base = base;
        return;
      }
      const label = repoLabel(url);
      if (!matches(`${label} ${url}`)) return;
      out.set(k, { url, label, host, ...(base ? { base } : {}), favorite: favKeys.has(k), recent: recentKeys.has(k), source });
    };
    for (const u of favorites) add(u, 'favorite');
    for (const u of recents) add(u, 'recent');
    const errors: Record<string, string> = {};
    const azure = this.settingsRepo.getAzureDevOpsCredential();
    if (azure) {
      try {
        if (!this.azureReposCache || this.azureReposCache.org !== azure.org_url || Date.now() - this.azureReposCache.at > 5 * 60_000) {
          this.azureReposCache = { org: azure.org_url, at: Date.now(), repos: await this.azure.listRepositories(azure.pat, azure.org_url) };
        }
        for (const r of this.azureReposCache.repos) add(r.url, 'azure', r.default_branch);
      } catch (err) {
        errors.azure = (err as Error).message;
      }
    }
    const gh = this.settingsRepo.getGitHubToken();
    if (gh && q.trim().length >= 2) {
      try {
        for (const r of await this.github.searchRepos(gh, q.trim())) add(`${r.url}`, 'github', r.default_branch);
      } catch (err) {
        errors.github = (err as Error).message;
      }
    }
    return { repos: [...out.values()].slice(0, 60), errors };
  }

  /** The token for a source's host: the gh session, or the PAT when the repo is in its org. */
  private sourceToken(ref: SourceRef): string {
    if (ref.host === 'github') {
      const t = this.settingsRepo.getGitHubToken();
      if (!t) throw new SourceError('github_not_configured', 409, 'No hay sesión de GitHub: conéctala en Ajustes');
      return t;
    }
    const t = this.repoAccessFor(ref.repo_url).token;
    if (!t) throw new SourceError('azure_not_configured', 409, 'No hay PAT de Azure DevOps para esa organización: añádelo en Ajustes');
    return t;
  }

  /** A host error as a SourceError: 401/403 = credential, 404 = not found, else upstream. */
  private sourceApiError(ref: SourceRef, err: unknown): SourceError {
    if (err instanceof SourceError) return err;
    const status = err instanceof GitHubApiError || err instanceof AzureDevOpsApiError ? err.status : 0;
    const host = ref.host === 'github' ? 'github' : 'azure';
    if (status === 401 || status === 403 || status === 203) return new SourceError(`${host}_not_configured`, 409, (err as Error).message);
    if (status === 404) return new SourceError('source_not_found', 404, 'No encuentro esa PR o rama (o la credencial no llega a ese repo)');
    return new SourceError(`${host}_api_error`, 502, (err as Error).message);
  }

  private canonicalRepoKey(url: string): string {
    const az = parseAzureRepoUrl(url);
    if (az) return azureRepoUrl(az).toLowerCase();
    return url.trim().replace(/\.git$/, '').replace(/\/+$/, '').toLowerCase();
  }

  /** P5: read and parse `hub.toml` of `repoUrl` at `ref` (cached for 5 minutes). */
  private async fetchHubToml(repoUrl: string, ref?: string): Promise<HubToml | null> {
    const cacheKey = `${this.canonicalRepoKey(repoUrl)}@${ref ?? ''}`;
    const cached = this.hubTomlCache.get(cacheKey);
    if (cached && Date.now() - cached.at <= 5 * 60_000) return cached.toml;
    const host = repoHostOf(repoUrl);
    let raw: string | null = null;
    if (host === 'github') {
      const token = this.settingsRepo.getGitHubToken();
      if (!token) return null;
      const { owner, repo } = parseGitHubRepo(repoUrl);
      raw = await this.github.getHubToml(token, owner, repo, ref);
    } else if (host === 'azure') {
      const token = this.repoAccessFor(repoUrl).token;
      if (!token) return null;
      raw = await this.azure.getHubToml(token, repoUrl, ref);
    }
    let toml: HubToml | null = null;
    if (raw) {
      try {
        toml = parseHubToml(raw, repoUrl);
      } catch {
        toml = null;
      }
    }
    this.hubTomlCache.set(cacheKey, { at: Date.now(), toml });
    return toml;
  }

  /** P5 (D8): known hubs on the same host that list `repoUrl` in their `hub.toml`. */
  private async findHubsForRepo(repoUrl: string, host: 'github' | 'azure'): Promise<SourceHubRef[]> {
    const targetKey = this.canonicalRepoKey(repoUrl);
    const candidates: string[] = [];
    const seen = new Set<string>([targetKey]);
    const pushCandidate = (u: string | null | undefined) => {
      if (!u || !validateRepoUrl(u)) return;
      if (repoHostOf(u) !== host) return;
      const k = this.canonicalRepoKey(u);
      if (seen.has(k)) return;
      seen.add(k);
      candidates.push(u);
    };

    if (host === 'azure') {
      const az = this.settingsRepo.getAzureDevOpsCredential();
      const refAz = parseAzureRepoUrl(repoUrl);
      if (az && refAz && refAz.orgUrl.toLowerCase() === az.org_url.toLowerCase()) {
        if (!this.azureReposCache || this.azureReposCache.org !== az.org_url || Date.now() - this.azureReposCache.at > 5 * 60_000) {
          this.azureReposCache = { org: az.org_url, at: Date.now(), repos: await this.azure.listRepositories(az.pat, az.org_url) };
        }
        for (const r of this.azureReposCache.repos) pushCandidate(r.url);
      }
    } else {
      for (const u of this.settingsRepo.getFavoriteRepos()) pushCandidate(u);
      for (const t of [...this.ticketRepo.list()].sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))) {
        pushCandidate(t.hub_url);
        pushCandidate(t.repo_url);
        if (candidates.length >= 25) break;
      }
    }

    const found: SourceHubRef[] = [];
    for (let i = 0; i < candidates.length; i += 6) {
      const batch = candidates.slice(i, i + 6);
      const results = await Promise.all(batch.map(async (u) => {
        const toml = await this.fetchHubToml(u).catch(() => null);
        if (!toml) return null;
        if (!toml.repos.some((r) => r.url && this.canonicalRepoKey(r.url) === targetKey)) return null;
        return { url: u, name: toml.name || repoLabel(u) };
      }));
      for (const r of results) if (r) found.push(r);
    }
    return found;
  }

  /** P5 (D6/D8): for each repo in a hub, check whether `branch` exists and has an open PR. */
  private async inspectHubRepos(
    hubUrl: string,
    hubToml: HubToml,
    branch: string,
    knownPr?: { repo_url: string; pr_url: string | null }
  ): Promise<SourceHubInfo> {
    const knownKey = knownPr ? this.canonicalRepoKey(knownPr.repo_url) : '';
    const repos: SourceHubRepoStatus[] = await Promise.all(hubToml.repos.map(async (r): Promise<SourceHubRepoStatus> => {
      if (!r.url || !validateRepoUrl(r.url)) {
        return { name: r.name, url: r.url, base: r.base, branch_exists: false, pr_url: null };
      }
      if (knownPr && this.canonicalRepoKey(r.url) === knownKey) {
        return { name: r.name, url: r.url, base: r.base, branch_exists: true, pr_url: knownPr.pr_url };
      }
      const access = this.repoAccessFor(r.url);
      if (!access.token) {
        return { name: r.name, url: r.url, base: r.base, branch_exists: false, pr_url: null };
      }
      try {
        const pr = access.findPullRequestByHead ? await access.findPullRequestByHead(branch) : null;
        if (pr) return { name: r.name, url: r.url, base: r.base, branch_exists: true, pr_url: pr.url };
        const branch_exists = await access.branchExists(branch);
        return { name: r.name, url: r.url, base: r.base, branch_exists, pr_url: null };
      } catch {
        return { name: r.name, url: r.url, base: r.base, branch_exists: false, pr_url: null };
      }
    }));
    return {
      url: hubUrl,
      name: hubToml.name || repoLabel(hubUrl),
      base: hubToml.base || 'main',
      repos,
    };
  }

  /**
   * Plan bond-app-ticket-desde-pr P1/P5: what a PR or branch URL holds — repo, branches,
   * state, fork, hub, title and description, plus hub repos & proposed hubs (D8).
   */
  async resolveSource(rawUrl: string, hubUrl?: string): Promise<SourceInfo> {
    const ref = parseSourceUrl(rawUrl);
    if (!ref) throw new SourceError('source_invalid', 400, 'No es la URL de una PR ni de una rama de GitHub o Azure Repos');
    const token = this.sourceToken(ref);
    let info: SourceInfo;
    try {
      if (ref.host === 'github') {
        const { owner, repo } = ref.github!;
        let number = ref.number;
        if (ref.kind === 'branch') number = (await this.github.findOpenPullRequestByHead(token, owner, repo, ref.branch!)) ?? undefined;
        if (number) {
          const pr = await this.github.getPullRequest(token, owner, repo, number);
          const is_hub = pr.is_fork || !pr.head ? false : await this.github.isHub(token, owner, repo, pr.head);
          info = { kind: 'pr', host: 'github', url: pr.url, repo_url: ref.repo_url, repo_label: repoLabel(ref.repo_url), number: pr.number,
            title: pr.title, body: pr.body, head: pr.head, base: pr.base, state: pr.state, draft: pr.draft, is_fork: pr.is_fork, is_hub,
            ...(pr.author ? { author: pr.author } : {}) };
        } else {
          if (!(await this.github.remoteBranchExists(token, owner, repo, ref.branch!))) {
            throw new SourceError('source_not_found', 404, `No existe la rama '${ref.branch}' en ${owner}/${repo}`);
          }
          const [base, is_hub] = await Promise.all([this.github.getDefaultBranch(token, owner, repo), this.github.isHub(token, owner, repo, ref.branch)]);
          info = { kind: 'branch', host: 'github', url: `https://github.com/${owner}/${repo}/tree/${ref.branch}`, repo_url: ref.repo_url,
            repo_label: repoLabel(ref.repo_url), title: ref.branch!, body: '', head: ref.branch!, base, state: 'open', draft: false, is_fork: false, is_hub };
        }
      } else {
        let number = ref.number;
        if (ref.kind === 'branch') number = (await this.azure.findActivePullRequestByHead(token, ref.repo_url, ref.branch!)) ?? undefined;
        if (number) {
          const pr = await this.azure.getPullRequest(token, ref.repo_url, number);
          const is_hub = pr.is_fork || !pr.head ? false : await this.azure.isHub(token, ref.repo_url, pr.head);
          info = { kind: 'pr', host: 'azure', url: pr.url, repo_url: ref.repo_url, repo_label: repoLabel(ref.repo_url), number: pr.number,
            title: pr.title, body: pr.body, head: pr.head, base: pr.base, state: pr.state, draft: pr.draft, is_fork: pr.is_fork, is_hub,
            ...(pr.author ? { author: pr.author } : {}) };
        } else {
          if (!(await this.azure.remoteBranchExists(token, ref.repo_url, ref.branch!))) {
            throw new SourceError('source_not_found', 404, `No existe la rama '${ref.branch}' en ${repoLabel(ref.repo_url)}`);
          }
          const [base, is_hub] = await Promise.all([this.azure.getDefaultBranch(token, ref.repo_url), this.azure.isHub(token, ref.repo_url, ref.branch)]);
          info = { kind: 'branch', host: 'azure', url: `${ref.repo_url}?version=GB${encodeURIComponent(ref.branch!)}`, repo_url: ref.repo_url,
            repo_label: repoLabel(ref.repo_url), title: ref.branch!, body: '', head: ref.branch!, base, state: 'open', draft: false, is_fork: false, is_hub };
        }
      }
    } catch (err) {
      throw this.sourceApiError(ref, err);
    }

    if (!info.is_fork && info.state === 'open' && info.head) {
      if (info.is_hub) {
        const toml = await this.fetchHubToml(info.repo_url, info.head).catch(() => null);
        if (toml) {
          info.hub = await this.inspectHubRepos(info.repo_url, toml, info.head);
        }
      } else {
        const hubs = await this.findHubsForRepo(info.repo_url, info.host).catch(() => []);
        if (hubs.length > 0) info.hubs = hubs;
        const chosenHubUrl = hubUrl?.trim() || hubs[0]?.url;
        if (chosenHubUrl) {
          const toml = await this.fetchHubToml(chosenHubUrl).catch(() => null);
          if (toml) {
            info.hub = await this.inspectHubRepos(chosenHubUrl, toml, info.head, {
              repo_url: info.repo_url,
              pr_url: info.kind === 'pr' ? info.url : null,
            });
          }
        }
      }
    }
    return info;
  }

  /**
   * P1 (D7): open PRs to start a ticket from. GitHub: the ones involving the user, or all
   * open ones of `repo` (`owner/repo` or a GitHub URL). Azure: the active ones of the repo
   * (an Azure URL) or of every project of the organization (at most 10). `q` filters by
   * words. Each host reports its own error; the other still answers.
   */
  /** The Azure DevOps user id of the PAT (cached per organization): «mías» / «asignadas a mí». */
  private azureMeCache: { org: string; id: string } | null = null;
  private async azureMe(pat: string, orgUrl: string): Promise<string> {
    if (this.azureMeCache?.org === orgUrl) return this.azureMeCache.id;
    const me = await this.azure.whoAmI(pat, orgUrl);
    if (!me.id) throw new AzureDevOpsApiError('Azure DevOps no devuelve el id del usuario del PAT', 502);
    this.azureMeCache = { org: orgUrl, id: me.id };
    return me.id;
  }

  async searchPullRequests(q: string, repo?: string, filters: { host?: 'github' | 'azure'; mine?: 'assigned' | 'author' } = {}): Promise<{ items: PullRequestHit[]; errors: Record<string, string> }> {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const matches = (text: string) => words.every((w) => text.toLowerCase().includes(w));
    const items: PullRequestHit[] = [];
    const errors: Record<string, string> = {};
    const repoArg = String(repo ?? '').trim();
    const ghRepo = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(repoArg) ?? /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(repoArg);
    const azRepo = parseAzureRepoUrl(repoArg);
    // Filtro de host (alta «Desde una PR»): solo GitHub o solo Azure.
    const wantGitHub = (!repoArg || Boolean(ghRepo)) && filters.host !== 'azure';
    const wantAzure = (!repoArg || Boolean(azRepo)) && filters.host !== 'github';

    const gh = this.settingsRepo.getGitHubToken();
    if (wantGitHub && gh) {
      try {
        for (const p of await this.github.searchPullRequests(gh, q, ghRepo ? { owner: ghRepo[1], repo: ghRepo[2] } : undefined, filters.mine)) {
          items.push({ url: p.url, host: 'github', number: p.number, title: p.title, repo_label: `${p.owner}/${p.repo}`,
            ...(p.author ? { author: p.author } : {}), ...(p.updated_at ? { updated_at: p.updated_at } : {}), draft: p.draft });
        }
      } catch (err) {
        errors.github = (err as Error).message;
      }
    } else if (wantGitHub && ghRepo) {
      errors.github = 'github_not_configured';
    }

    const az = this.settingsRepo.getAzureDevOpsCredential();
    if (wantAzure && az && (!azRepo || azRepo.orgUrl.toLowerCase() === az.org_url.toLowerCase())) {
      try {
        let rows: Awaited<ReturnType<AzureDevOpsClient['listActivePullRequests']>> = [];
        // «Mías» = las que creó el usuario del PAT; «asignadas a mí» = en las que es revisor.
        const me = filters.mine ? await this.azureMe(az.pat, az.org_url) : null;
        const who = filters.mine === 'author' ? { creatorId: me! } : filters.mine === 'assigned' ? { reviewerId: me! } : {};
        if (azRepo) {
          rows = await this.azure.listActivePullRequests(az.pat, az.org_url, { repoUrl: azureRepoUrl(azRepo), ...who });
        } else {
          if (!this.azureReposCache || this.azureReposCache.org !== az.org_url || Date.now() - this.azureReposCache.at > 5 * 60_000) {
            this.azureReposCache = { org: az.org_url, at: Date.now(), repos: await this.azure.listRepositories(az.pat, az.org_url) };
          }
          const projects = [...new Set(this.azureReposCache.repos.map((r) => r.project))].slice(0, 10);
          for (const lists of await Promise.all(projects.map((p) => this.azure.listActivePullRequests(az.pat, az.org_url, { project: encodeURIComponent(p), ...who })))) {
            rows.push(...lists);
          }
        }
        for (const p of rows) {
          const label = repoLabel(p.repo_url);
          if (!matches(`${label} ${p.title} #${p.number} ${p.author ?? ''}`)) continue;
          items.push({ url: p.url, host: 'azure', number: p.number, title: p.title, repo_label: label,
            ...(p.author ? { author: p.author } : {}), ...(p.updated_at ? { updated_at: p.updated_at } : {}), draft: p.draft });
        }
      } catch (err) {
        errors.azure = (err as Error).message;
      }
    } else if (wantAzure && azRepo) {
      errors.azure = 'azure_not_configured';
    }
    items.sort((a, b) => String(b.updated_at ?? '').localeCompare(String(a.updated_at ?? '')));
    return { items: items.slice(0, 60), errors };
  }

  /**
   * P1 (D3): create a ticket from a PR or branch — resolve it, refuse forks and closed PRs,
   * and take repo, branches, id and, when not given, title and story from it. A hub PR
   * becomes a hub ticket on that hub (GitHub or Azure DevOps).
   */
  async createTicketFromSource(input: CreateTicketInput): Promise<Ticket> {
    const info = await this.resolveSource(String(input.source_pr_url), input.hub_url);
    if (info.is_fork) throw new SourceError('source_fork', 400, 'La PR viene de un fork: bond-app no puede hacer push a su rama');
    if (info.state !== 'open') throw new SourceError('source_closed', 400, `La PR está ${info.state === 'merged' ? 'mergeada' : 'cerrada'}`);
    if (!info.head || !info.base) throw new SourceError('source_invalid', 400, 'La PR no tiene rama de origen o destino');
    let layout: Partial<CreateTicketInput>;
    if (info.is_hub) {
      layout = { hub_url: info.repo_url, hub_base: info.base };
    } else if (input.hub_url) {
      const rawHub = String(input.hub_url).trim();
      const az = parseAzureRepoUrl(rawHub);
      const canonicalHub = az ? azureRepoUrl(az) : rawHub;
      if (!validateGitHubUrl(canonicalHub) && !az) {
        throw new SourceError('ticket_invalid', 400, `URL de hub no válida: '${rawHub}'`);
      }
      const toml = info.hub && this.canonicalRepoKey(info.hub.url) === this.canonicalRepoKey(canonicalHub)
        ? { base: info.hub.base }
        : await this.fetchHubToml(canonicalHub);
      if (!toml) {
        throw new SourceError('ticket_invalid', 400, `El hub '${canonicalHub}' no tiene hub.toml`);
      }
      layout = { hub_url: canonicalHub, hub_base: toml.base || 'main' };
    } else {
      layout = { repo_url: info.repo_url, base_branch: info.base };
    }
    const story = info.kind === 'pr' ? `PR #${info.number}: ${info.title}\n${info.url}\n\n${info.body}`.trim() : undefined;
    const rest = { ...input };
    for (const k of ['repo_url', 'base_branch', 'repos', 'hub_url', 'hub_base', 'target_branch'] as const) delete rest[k];
    try {
      return this.ticketRepo.create({
        ...rest,
        ...layout,
        source_pr_url: info.url,
        target_branch: info.head,
        title: input.title?.trim() ? input.title : info.title || info.head,
        ...(input.story === undefined && story ? { story: story.slice(0, 8000) } : {}),
      } as CreateTicketInput);
    } catch (err) {
      throw new SourceError('ticket_invalid', 400, (err as Error).message);
    }
  }

  /**
   * Plan bond-app-azure-jira P1: what bond-app needs to act on a repo's host — the token
   * for its clone and push (stdin) and the API calls of the delivery and the ticket's
   * deletion — whether the repo is on GitHub or on Azure Repos. Null token = no credential.
   */
  repoAccessFor(repoUrl: string, runId?: string): {
    host: 'github' | 'azure';
    label: string;
    token: string | null;
    missing: () => ValidationError;
    branchExists: (branch: string) => Promise<boolean>;
    branchMerged: (branch: string, base: string) => Promise<boolean>;
    deleteBranch: (branch: string) => Promise<boolean>;
    findPullRequestByHead?: (branch: string) => Promise<{ number: number; url: string } | null>;
    openPullRequest: (pr: { head: string; base: string; title: string; body: string }) => Promise<{ number: number; url: string; created: boolean }>;
  } {
    const label = repoLabel(repoUrl);
    if (repoHostOf(repoUrl) === 'azure') {
      const cred = this.settingsRepo.getAzureDevOpsCredential();
      const ref = parseAzureRepoUrl(repoUrl)!;
      // A PAT is per organization: a repo of another one gets none (it would leak).
      const token = cred && cred.org_url.toLowerCase() === ref.orgUrl.toLowerCase() ? cred.pat : null;
      return {
        host: 'azure',
        label,
        token,
        missing: () => new AzureDevOpsCredentialMissingError(),
        branchExists: (b) => this.azure.remoteBranchExists(token!, repoUrl, b),
        branchMerged: (b, base) => this.azure.isBranchMerged(token!, repoUrl, b, base),
        deleteBranch: (b) => this.azure.deleteRemoteBranch(token!, repoUrl, b),
        findPullRequestByHead: async (b) => {
          const n = await this.azure.findActivePullRequestByHead(token!, repoUrl, b);
          return n ? { number: n, url: this.azure.pullRequestWebUrl(repoUrl, n) } : null;
        },
        openPullRequest: (pr) => this.azure.openPullRequest(token!, repoUrl, pr),
      };
    }
    const token = (runId ? this.runTokens.get(runId) : undefined) || this.settingsRepo.getGitHubToken() || null;
    const gh = () => parseGitHubRepo(repoUrl);
    return {
      host: 'github',
      label,
      token,
      missing: () => new GitHubCredentialMissingError(),
      branchExists: (b) => this.github.remoteBranchExists(token!, gh().owner, gh().repo, b),
      branchMerged: (b, base) => this.github.isBranchMerged(token!, gh().owner, gh().repo, b, base),
      deleteBranch: (b) => this.github.deleteRemoteBranch(token!, gh().owner, gh().repo, b),
      findPullRequestByHead: async (b) => {
        const { owner, repo } = gh();
        const n = await this.github.findOpenPullRequestByHead(token!, owner, repo, b);
        return n ? { number: n, url: `https://github.com/${owner}/${repo}/pull/${n}` } : null;
      },
      openPullRequest: (pr) => this.github.openPullRequest(token!, repoUrl, pr),
    };
  }

  /**
   * The person's git identity for a repo's host: on Azure Repos the account the PAT belongs
   * to, else the GitHub login with its noreply address. The delivery signs with it, and the
   * agents' own commits inside the run carry it too (decision 2026-11-25, «mi cuenta»).
   */
  // ---- «Nuevo hub» (menu Hubs) --------------------------------------------------------

  private hubCreatorImpl: HubCreator | null = null;

  /** Creates hubs from the UI (hub-create.ts); built on first use with this orchestrator's clients. */
  get hubCreator(): HubCreator {
    this.hubCreatorImpl ??= new HubCreator({
      docker: this.dockerClient,
      image: this.config.runnerImage,
      instanceId: this.config.instanceId,
      createRepo: async (target, description) => {
        if (target.kind === 'github') {
          const token = this.settingsRepo.getGitHubToken();
          if (!token) throw new HubCreateError('Sin sesión de GitHub: configúrala en Ajustes', 409);
          const login = this.settingsRepo.getGitHubSummary().login ?? (await this.github.listOwners(token)).login;
          return (await this.github.createRepo(token, { owner: target.owner, login, name: target.repo, private: target.private, description })).url;
        }
        const az = this.settingsRepo.getAzureDevOpsCredential();
        if (!az) throw new HubCreateError('Sin PAT de Azure DevOps: configúralo en Ajustes', 409);
        return (await this.azure.createRepository(az.pat, az.org_url, target.project, target.repo)).url;
      },
      tokenFor: (url) => (repoHostOf(url) === 'github' ? this.settingsRepo.getGitHubToken() : this.repoAccessFor(url).token) || null,
      identity: (url) => this.gitIdentityFor(url),
      findBondConfigPr: async (url) => {
        const access = this.repoAccessFor(url);
        if (!access.token) return null;
        if (access.host === 'github') {
          const { owner, repo } = parseGitHubRepo(url);
          return this.github.findOpenPullRequestByHeadPrefix(access.token, owner, repo, BOND_CONFIG_PREFIX);
        }
        return this.azure.findActivePullRequestByHeadPrefix(access.token, url, BOND_CONFIG_PREFIX);
      },
      openPullRequest: async (url, pr) => {
        const access = this.repoAccessFor(url);
        if (!access.token) throw access.missing();
        return (await access.openPullRequest(pr)).url;
      },
      addFavorite: (url) => {
        const favs = this.settingsRepo.getFavoriteRepos();
        if (!favs.some((f) => f.toLowerCase() === url.toLowerCase())) this.settingsRepo.setFavoriteRepos([...favs, url]);
      },
    });
    return this.hubCreatorImpl;
  }

  /** Where «Nuevo hub» can create the hub's repo: the GitHub user and orgs, the Azure org's projects. */
  async hubTargets(): Promise<{
    github: { login: string; orgs: string[] } | null;
    azure: { org_url: string; projects: string[] } | null;
    errors: Record<string, string>;
  }> {
    const errors: Record<string, string> = {};
    let github: { login: string; orgs: string[] } | null = null;
    let azure: { org_url: string; projects: string[] } | null = null;
    const token = this.settingsRepo.getGitHubToken();
    const az = this.settingsRepo.getAzureDevOpsCredential();
    await Promise.all([
      token
        ? this.github.listOwners(token).then((o) => { github = o; }, (e: Error) => { errors.github = e.message; })
        : Promise.resolve(),
      az
        ? this.azure.listProjects(az.pat, az.org_url).then((p) => { azure = { org_url: az.org_url, projects: p }; }, (e: Error) => { errors.azure = e.message; })
        : Promise.resolve(),
    ]);
    return { github, azure, errors };
  }

  /**
   * «Nuevo hub»: a repo's branches for its base combo, with the default one and whether it
   * has `develop` (gitflow). Sorted: default first, develop next, then by name.
   */
  async repoBranches(url: string): Promise<{ default_branch: string | null; branches: string[]; error?: string }> {
    try {
      let res: { default_branch: string; branches: string[] };
      if (repoHostOf(url) === 'github') {
        const token = this.settingsRepo.getGitHubToken();
        if (!token) return { default_branch: null, branches: [], error: 'Sin sesión de GitHub' };
        const { owner, repo } = parseGitHubRepo(url);
        res = await this.github.listBranches(token, owner, repo);
      } else {
        const token = this.repoAccessFor(url).token;
        if (!token) return { default_branch: null, branches: [], error: 'Sin PAT de Azure DevOps para esa organización' };
        res = await this.azure.listBranches(token, url);
      }
      const rank = (b: string) => (b === res.default_branch ? 0 : b === 'develop' ? 1 : 2);
      const branches = [...new Set(res.branches)].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
      return { default_branch: res.default_branch, branches };
    } catch (err) {
      return { default_branch: null, branches: [], error: (err as Error).message };
    }
  }

  /**
   * «Nuevo hub»: the person's other hubs (the favorites that are hubs) that already hold this
   * repo, with the base they give it, so a different base can be pointed out. hub.toml is read
   * from each hub's base (cached 5 min); a hub that cannot be read is skipped.
   */
  async hubsUsingRepo(url: string): Promise<Array<{ hub: string; hub_url: string; base: string }>> {
    const key = this.canonicalRepoKey(url);
    const out: Array<{ hub: string; hub_url: string; base: string }> = [];
    await Promise.all(this.settingsRepo.getFavoriteRepos().slice(0, 30).map(async (fav) => {
      if (this.canonicalRepoKey(fav) === key) return;
      let toml: HubToml | null = null;
      try {
        toml = await this.fetchHubToml(fav);
      } catch {
        toml = null;
      }
      const r = toml?.repos.find((x) => x.url && this.canonicalRepoKey(x.url) === key);
      if (toml && r) out.push({ hub: toml.name, hub_url: fav, base: r.base });
    }));
    return out.sort((a, b) => a.hub.localeCompare(b.hub));
  }

  /** «Usar uno vacío»: whether a repo can hold a new hub (no commits), or why it is not known. */
  async hubRepoEmpty(url: string): Promise<{ empty: boolean | null; error?: string }> {
    try {
      if (repoHostOf(url) === 'github') {
        const token = this.settingsRepo.getGitHubToken();
        if (!token) return { empty: null, error: 'Sin sesión de GitHub' };
        const { owner, repo } = parseGitHubRepo(url);
        return { empty: await this.github.isRepoEmpty(token, owner, repo) };
      }
      const token = this.repoAccessFor(url).token;
      if (!token) return { empty: null, error: 'Sin PAT de Azure DevOps para esa organización' };
      return { empty: await this.azure.isRepoEmpty(token, url) };
    } catch (err) {
      return { empty: null, error: (err as Error).message };
    }
  }

  createHubFromUi(input: HubCreateInput): HubJob {
    return this.hubCreator.start(input);
  }

  gitIdentityFor(repoUrl: string): { name: string; email: string } {
    const login = this.settingsRepo.getGitHubSummary().login;
    const azureAccount = repoHostOf(repoUrl) === 'azure' ? this.settingsRepo.getAzureDevOpsSummary().account : undefined;
    const azureMatch = azureAccount ? /^(.*?)\s*<([^<>\s]+@[^<>\s]+)>$/.exec(azureAccount) : null;
    const name = azureMatch ? azureMatch[1] : azureAccount || login || 'bond-app';
    const email = azureMatch ? azureMatch[2] : !azureAccount && login ? `${login}@users.noreply.github.com` : 'bond-app@localhost';
    return { name, email };
  }

  /**
   * Git inside the run (decision 2026-11-25): the person's identity, `push.default=current`
   * with autoSetupRemote, and — with `withCredentials` — a credential helper reading each
   * host's token from a 0600 file (written by stdin, never argv/env/image). No push
   * restrictions inside the run (decision 2026-11-27, the person's): the agents push as the
   * person would; bond-app's own delivery keeps its checks on its push.
   * `repos` are the run's checkouts with their base (bondapp.base, read by the handoff).
   */
  async prepareGit(
    containerName: string,
    ticket: Ticket,
    opts: { repos: Array<{ dir: string; base: string }>; withCredentials: boolean; runId?: string }
  ): Promise<void> {
    const { name, email } = this.gitIdentityFor(ticket.repo_url);
    const creds: Array<{ host: string; token: string }> = [];
    if (opts.withCredentials) {
      const urls = [ticket.repo_url, ticket.hub_url, ...(ticket.repos ?? []).map((r) => r.url)].filter((u): u is string => Boolean(u));
      const seen = new Set<string>();
      for (const url of urls) {
        const host = repoHostOf(url) === 'azure' ? 'dev.azure.com' : repoHostOf(url) === 'github' ? 'github.com' : null;
        if (!host || seen.has(host)) continue;
        const token = this.repoAccessFor(url, opts.runId).token;
        if (token) {
          creds.push({ host, token });
          seen.add(host);
        }
      }
      // A hub run may hold repos of the other host than its own url: GitHub too, when configured.
      if (!seen.has('github.com')) {
        const gh = this.settingsRepo.getGitHubToken();
        if (gh) creds.push({ host: 'github.com', token: gh });
      }
    }
    const config = JSON.stringify({ name, email, branch: ticket.target_branch, repos: opts.repos, creds });
    const res = await this.dockerClient.injectStdin(containerName, GIT_SETUP_COMMAND, config, 'runner', 30_000);
    if (res.exitCode !== 0) {
      const detail = creds.reduce((s, c) => s.split(c.token).join('***'), String(res.stderr || res.stdout));
      throw new Error(`git setup in the run failed (exit ${res.exitCode}): ${detail.slice(0, 300)}`);
    }
  }

  /**
   * Issue #4 (P2): why a ticket with «Login de Azure» cannot start (no session, expired, a
   * subscription the session does not have), or null when it can (or does not ask).
   */
  azureLoginProblem(ticket: Ticket): string | null {
    if (!ticket.azure_login) return null;
    const doc = this.settingsRepo.getAzureLogin();
    if (!doc) return 'el ticket pide «Login de Azure» y no hay sesión: inicia sesión en Ajustes → Azure';
    const summary = this.settingsRepo.getAzureLoginSummary();
    if (summary.expired) return 'la sesión de Azure ha caducado: vuelve a iniciar sesión en Ajustes → Azure';
    const sub = ticket.azure_subscription || doc.subscription_id;
    if (!sub || !azureSubscriptions(doc.profile).some((x) => x.id === sub)) {
      return `la suscripción de Azure del ticket (${sub ?? 'ninguna'}) no es de la sesión: elige otra en el ticket o en Ajustes → Azure`;
    }
    return null;
  }

  /**
   * Issue #4 (P2): the person's Azure session in the run, when the ticket asks: az's two files
   * in /home/runner/.azure (0600, as runner, by stdin; never in -e, arguments or the image),
   * with the ticket's subscription (or the default) as the default one. D5: what az renews in
   * the run stays there and goes with the container.
   */
  async injectAzureLogin(containerName: string, ticket: Ticket): Promise<boolean> {
    if (!ticket.azure_login) return false;
    const problem = this.azureLoginProblem(ticket);
    if (problem) throw new Error(problem);
    const doc = this.settingsRepo.getAzureLogin()!;
    const sub = (ticket.azure_subscription || doc.subscription_id)!;
    const write = (file: string, content: string) => this.dockerClient.injectStdin(containerName, ['sh', '-c',
      `set -eu; umask 077; mkdir -p /home/runner/.azure; cat > /home/runner/.azure/${file}; chmod 600 /home/runner/.azure/${file}`], content, 'runner');
    for (const [file, content] of [
      ['msal_token_cache.json', doc.msal],
      ['azureProfile.json', azureProfileWithDefault(doc.profile, sub)],
      ['config', AZURE_RUN_CONFIG],
    ] as const) {
      const res = await write(file, content);
      if (res.exitCode !== 0) throw new Error(`No se pudo dejar la sesión de Azure en el run (${file}): ${res.stderr.trim()}`);
    }
    return true;
  }

  async prepareAgentEnv(containerName: string, home = '/home/runner', withSources = true): Promise<string[]> {
    const write = async (dest: string, content: string, executable = false) => {
      const cmd = executable
        ? 'umask 077; mkdir -p "$(dirname "$1")" && cat > "$1" && chmod 0755 "$1"'
        : 'umask 077; mkdir -p "$(dirname "$1")" && cat > "$1"';
      const res = await this.dockerClient.injectStdin(
        containerName,
        ['sh', '-c', cmd, '--', dest],
        content,
        'runner'
      );
      if (res.exitCode !== 0) throw new Error(`Agent env injection failed with code ${res.exitCode}: ${res.stderr}`);
    };
    await write(`${home}/.config/bond-app/agent-env.sh`, AGENT_ENV_SCRIPT_BODY);
    await write(`${home}/.config/bond-app/via.sh`, AGENT_VIA_SCRIPT_BODY, true);
    const written: string[] = [];
    if (!withSources) return written;
    for (const source of this.agentEnvSources()) {
      const dest = `${home}/.config/bond-app/agent-env.d/${source.name}.env`;
      await write(dest, agentEnvFile(source.name, source.vars));
      written.push(dest);
    }
    return written;
  }

  // ---- «Navegador del host» (host-browser.ts) ------------------------------------------

  private hostBrowserImpl: HostBrowser | null = null;

  /** Chrome of the host with its own profile, behind Playwright MCP, reached by a docker exec relay. */
  get hostBrowser(): HostBrowser {
    this.hostBrowserImpl ??= new HostBrowser({
      dataDir: this.config.dataDir,
      stillWanted: (runId) => this.hostBrowserRun(runId) !== null,
    });
    return this.hostBrowserImpl;
  }

  /** The container of a live run whose ticket asked for the browser, or null. */
  private hostBrowserRun(runId: string): string | null {
    const run = this.runRepo.get(runId);
    if (!run || !run.container_name || !this.runRepo.listActive().some((r) => r.id === runId)) return null;
    return this.ticketRepo.get(run.ticket_id)?.host_browser === true ? run.container_name : null;
  }

  /**
   * A run with «Navegador del host»: the browser MCP in the user-level configs of pi, Claude
   * Code and Codex, and its relay (docker exec) open. Never blocks the run: what fails is
   * logged and the run goes on without the browser.
   */
  async injectHostBrowser(containerName: string, ticket: Ticket, runId: string): Promise<boolean> {
    if (!ticket.host_browser) return false;
    try {
      const mcp = await this.dockerClient.injectStdin(containerName, HOST_BROWSER_MCP_COMMAND, JSON.stringify({ name: HOST_BROWSER_MCP_NAME, url: this.hostBrowser.url, loginRule: HOST_BROWSER_LOGIN_RULE }), 'runner', 30_000);
      if (mcp.exitCode !== 0) throw new Error(`mcp config: ${mcp.stderr.trim().slice(0, 300)}`);
      this.hostBrowser.attach(runId, containerName);
      return true;
    } catch (err) {
      console.warn(`[bond-app] host browser for run ${runId} skipped: ${(err as Error).message}`);
      return false;
    }
  }

  /** After a restart: reopen the relays of the live runs that use the browser. */
  reattachHostBrowsers(): void {
    for (const r of this.runRepo.listActive()) {
      const ctr = this.hostBrowserRun(r.id);
      if (ctr) this.hostBrowser.attach(r.id, ctr);
    }
  }

  /**
   * «Comprimir contexto (headroom)»: pi's own providers (OpenAI-style, with an API key) go
   * through a headroom proxy in the run, and the container's pi models.json points at it.
   * Only pi and only those providers: never a subscription login (decision 2026-11-30). After
   * injectCredentials, which writes the original models.json. Never blocks the run.
   */
  /** For «Nuevo ticket»: which pi providers «Comprimir contexto» would put through headroom (names only, never keys). */
  headroomPiStatus(): { configured: boolean; providers: string[]; skipped: Array<{ provider: string; why: string }> } {
    const cred = this.settingsRepo.getCredential('pi');
    const plan = cred ? planHeadroomForPi(cred.config_json) : null;
    return { configured: Boolean(cred), providers: (plan?.proxies ?? []).map((p) => p.provider), skipped: plan?.skipped ?? [] };
  }

  async startHeadroomForPi(containerName: string, ticket: Ticket, home = '/home/runner'): Promise<boolean> {
    if (!ticket.compress_context) return false;
    const cred = this.settingsRepo.getCredential('pi');
    const plan = cred ? planHeadroomForPi(cred.config_json) : null;
    if (!plan || plan.proxies.length === 0) {
      if (cred) console.log(`[bond-app] headroom: no pi provider to compress (${(plan?.skipped ?? []).map((x) => `${x.provider}: ${x.why}`).join('; ') || 'none'})`);
      return false;
    }
    for (const p of plan.proxies) {
      const res = await this.dockerClient.exec(containerName, ['env', `HOME=${home}`, 'sh', '-c', HEADROOM_PROXY_SCRIPT, 'headroom-proxy', String(p.port), p.upstream], 'runner', 90_000);
      if (res.exitCode !== 0) {
        console.warn(`[bond-app] headroom proxy for pi skipped (${p.provider}): ${(res.stderr || res.stdout).trim().split('\n').pop()}`);
        return false;
      }
    }
    const destPath = home + this.getAgentConfigPath('pi').slice('/home/runner'.length);
    const wrote = await this.dockerClient.injectStdin(containerName, ['sh', '-c', 'umask 077; mkdir -p "$(dirname "$1")" && cat > "$1"', '--', destPath], plan.modelsJson, 'runner');
    if (wrote.exitCode !== 0) {
      console.warn(`[bond-app] headroom: pi models.json not rewritten: ${wrote.stderr.trim()}`);
      return false;
    }
    console.log(`[bond-app] headroom: pi through the proxy for ${plan.proxies.map((p) => p.provider).join(', ')}`);
    return true;
  }

  async injectCredentials(containerName: string, agents: string[], home = '/home/runner'): Promise<string[]> {
    const written: string[] = [];
    const wanted = new Set(agents);
    for (const agent of wanted) {
      const credential = this.settingsRepo.getCredential(agent);
      if (!credential) continue;
      const destPath = home + this.getAgentConfigPath(agent).slice('/home/runner'.length);
      const credRes = await this.dockerClient.injectStdin(
        containerName,
        ['sh', '-c', 'umask 077; mkdir -p "$(dirname "$1")" && cat > "$1"', '--', destPath],
        credential.config_json,
        'runner'
      );
      if (credRes.exitCode !== 0) {
        throw new Error(`Agent credential injection failed with code ${credRes.exitCode}: ${credRes.stderr}`);
      }
      written.push(destPath);
    }
    // bond#92: tune pi's compaction for the small-window models of that models.json, in the
    // container's settings.json (entries already there win). Failing here never blocks the run.
    if (wanted.has('pi')) {
      const models = this.settingsRepo.getCredential('pi')?.config_json;
      const overrides = models ? piCompactionOverrides(models) : {};
      if (Object.keys(overrides).length) {
        const res = await this.dockerClient.injectStdin(containerName, piCompactionCommand(`${home}/.pi/agent/settings.json`), JSON.stringify(overrides), 'runner');
        if (res.exitCode === 0) written.push(`${home}/.pi/agent/settings.json`);
        else console.warn(`[bond-app] pi compaction tuning skipped (exit ${res.exitCode}): ${res.stderr.trim()}`);
      }
    }
    // W-P4: prompt-suggestions config for supi, written next to pi's models.json when a
    // suggestions model is stored (null = «sin sugerencias» writes nothing). The supi
    // package itself comes with the runner image (image plan P2); until then the file is
    // simply inert, so this never depends on the image's contents.
    if (wanted.has('pi')) {
      const model = this.settingsRepo.getSetupSelection().suggestions_model;
      if (model) {
        const destPath = `${home}/.pi/agent/supi/config.json`;
        const res = await this.dockerClient.injectStdin(
          containerName,
          ['sh', '-c', 'umask 077; mkdir -p "$(dirname "$1")" && cat > "$1"', '--', destPath],
          JSON.stringify({ promptSuggestions: { model } }, null, 2),
          'runner'
        );
        if (res.exitCode !== 0) {
          throw new Error(`Supi suggestions config failed with code ${res.exitCode}: ${res.stderr}`);
        }
        written.push(destPath);
      }
    }
    return written;
  }

  private async injectArtifactsSkill(containerName: string, home = '/home/runner'): Promise<void> {
    const skillsDir = path.resolve(import.meta.dirname, '..', '..', '.agents', 'skills');
    for (const skillName of ['bond-artifacts', 'bond-preview']) {
      try {
        const skillPath = path.join(skillsDir, skillName, 'SKILL.md');
        if (!fs.existsSync(skillPath)) continue;
        const content = fs.readFileSync(skillPath, 'utf8');
        const b64 = Buffer.from(content, 'utf8').toString('base64');
        await this.dockerClient.exec(
          containerName,
          [
            'sh',
            '-c',
            'for d in "$1/.agents/skills/$2" "$1/.claude/skills/$2" "$1/.pi/agent/skills/$2"; do mkdir -p "$d" && printf "%s" "$3" | base64 -d > "$d/SKILL.md"; done',
            '--',
            home,
            skillName,
            b64,
          ],
          'runner',
          10_000
        );
      } catch {
        // Best-effort skill injection; never blocks container start.
      }
    }
  }

  private requireArtifactContainer(runId: string): { run: Run; containerName: string } {
    const run = this.runRepo.get(runId);
    if (!run) throw new NotFoundError(`Run '${runId}' not found`);
    if (!run.container_name) throw new ValidationError(`Run '${runId}' has no container`);
    return { run, containerName: run.container_name };
  }

  async openTunnel(runId: string, rawPort: number, rawLocalPort?: number): Promise<TunnelInfo> {
    const { run, containerName } = this.requireArtifactContainer(runId);
    let port: number;
    let localPort: number | undefined;
    try {
      port = validateTunnelPort(rawPort);
      if (rawLocalPort !== undefined) localPort = validateTunnelPort(rawLocalPort);
    } catch (err: unknown) {
      throw new ValidationError((err as Error).message);
    }
    let info: TunnelInfo;
    try {
      info = await this.portTunnels.open(runId, containerName, port, localPort);
    } catch (err: unknown) {
      throw new ValidationError((err as Error).message);
    }
    this.eventBus.publish(runId, run.ticket_id, 'agent.event', {
      run_id: runId,
      event: 'tunnel.opened',
      payload: {
        container_port: info.container_port,
        local_port: info.local_port,
        url: info.url,
      },
      timestamp: Date.now(),
    });
    return info;
  }

  listTunnels(runId: string): TunnelInfo[] {
    const run = this.runRepo.get(runId);
    if (!run) throw new NotFoundError(`Run '${runId}' not found`);
    return this.portTunnels.list(runId);
  }

  async closeTunnel(runId: string, rawPort: number): Promise<boolean> {
    const run = this.runRepo.get(runId);
    if (!run) throw new NotFoundError(`Run '${runId}' not found`);
    let port: number;
    try {
      port = validateTunnelPort(rawPort);
    } catch (err: unknown) {
      throw new ValidationError((err as Error).message);
    }
    const closed = await this.portTunnels.close(runId, port);
    if (closed) {
      this.eventBus.publish(runId, run.ticket_id, 'agent.event', {
        run_id: runId,
        event: 'tunnel.closed',
        payload: { container_port: port },
        timestamp: Date.now(),
      });
    }
    return closed;
  }

  async listRunArtifacts(runId: string): Promise<{ run: Run; dir: string; artifacts: ArtifactEntry[] }> {
    const { run, containerName } = this.requireArtifactContainer(runId);
    const artifacts = await listArtifacts(this.dockerClient, containerName);
    return { run, dir: ARTIFACTS_DIR, artifacts };
  }

  async readRunArtifact(runId: string, relPath: string): Promise<{ content: Buffer; mime: string; size: number; path: string }> {
    const { containerName } = this.requireArtifactContainer(runId);
    return readArtifact(this.dockerClient, containerName, relPath);
  }

  async archiveRunArtifacts(runId: string): Promise<Buffer> {
    const { containerName } = this.requireArtifactContainer(runId);
    return archiveArtifacts(this.dockerClient, containerName);
  }

  prepareRunVsCode(runId: string, configDir?: string): { uri: string; folder: string; container_name: string } {
    const { run, containerName } = this.requireArtifactContainer(runId);
    const ticket = this.ticketRepo.get(run.ticket_id);
    const folder = ticket?.mode === 'hub' ? '/workspace/hub' : '/workspace/repo';
    try {
      ensureAttachedContainerRunnerConfig(containerName, configDir);
    } catch {
      // Best-effort: opening VS Code still works even if host config dir is unwritable.
    }
    return {
      uri: attachedContainerUri(containerName, folder),
      folder,
      container_name: containerName,
    };
  }

  /**
   * Criterion 6 & H-A, H3, M6, N3: Reconcile runs, containers, networks and hc machines.
   * - boot: true runs the comprehensive restart reconciliation, resolving stranded runs.
   * - boot: false runs the periodic background sweep, which only retries cleanup_pending and collects old orphans.
   */
  async reconcile(options: { boot?: boolean } = { boot: true }): Promise<{
    orphanedContainersRemoved: string[];
    orphanedNetworksRemoved: string[];
    runsMarkedFailed: string[];
  }> {
    if (this.isReconciling) {
      return { orphanedContainersRemoved: [], orphanedNetworksRemoved: [], runsMarkedFailed: [] };
    }
    this.isReconciling = true;

    try {
      const isBoot = options.boot !== false;
      const orphanedContainersRemoved: string[] = [];
      const orphanedNetworksRemoved: string[] = [];
      const runsMarkedFailed: string[] = [];

      const activeRuns = this.runRepo.listActive();
      const managedContainers = await this.dockerClient.listManagedContainers(this.config.instanceId);

      const activeContainerNames = new Set(
        activeRuns.map((r) => r.container_name).filter((n): n is string => Boolean(n))
      );
      const activeRunIds = new Set(activeRuns.map((r) => r.id));

      if (isBoot) {
        // 1. Remove orphaned containers (no active run in DB). Skip runs currently in flight.
        for (const c of managedContainers) {
          if (c.runId && (this.startingRuns.has(c.runId) || this.inFlightTerminations.has(c.runId))) {
            continue;
          }
          if (!activeContainerNames.has(c.name)) {
            try {
              await this.dockerClient.stopAndRemoveContainer(c.name);
              orphanedContainersRemoved.push(c.name);
              if (c.runId) {
                try {
                  await this.hcClient.removeMachine(machineNameForRun(c.runId));
                } catch {
                  // ignore
                }
              }
            } catch {
              // Continue with next container (N3)
            }
          }
        }

        // 2. Mark active runs as failed if their container does not exist or exited (M6, H4)
        const liveContainersMap = new Map<string, string>();
        for (const c of managedContainers) {
          if (c.status.toLowerCase().includes('up')) {
            liveContainersMap.set(c.name, c.id);
          }
        }

        for (const r of activeRuns) {
          // Re-read run right before acting (H-A)
          const run = this.runRepo.get(r.id);
          if (!run) continue;
          if (this.startingRuns.has(run.id) || this.inFlightTerminations.has(run.id)) {
            continue;
          }
          if (
            run.state === 'running' ||
            run.state === 'analyzing' ||
            run.state === 'verifying' ||
            run.state === 'queued' ||
            run.state === 'blocked' ||
            run.state === 'waiting'
          ) {
            const isLive = run.container_name ? liveContainersMap.has(run.container_name) : false;
            if (!isLive) {
              // M6: If an exited container exists in Docker for this run, purge it!
              const exitedContainer = managedContainers.find((c) => c.name === run.container_name);
              if (exitedContainer) {
                try {
                  await this.dockerClient.stopAndRemoveContainer(exitedContainer.name);
                  orphanedContainersRemoved.push(exitedContainer.name);
                } catch {
                  // ignore
                }
              }

              // Teardown network and hc machine
              try {
                await this.teardownRunResources(run.id, run.container_name);
              } catch {
                // ignore
              }

              const oldState = run.state;
              const { updated } = this.runRepo.updateStateConditionally(
                run.id,
                oldState,
                'failed',
                {
                  failure_reason: 'orphaned_on_restart',
                  finished_at: new Date().toISOString(),
                }
              );

              if (updated) {
                this.ticketRepo.updateStatus(run.ticket_id, 'failed');
                this.eventBus.publish(run.id, run.ticket_id, 'run.state_changed', {
                  run_id: run.id,
                  ticket_id: run.ticket_id,
                  old_state: oldState,
                  new_state: 'failed',
                  reason: 'orphaned_on_restart',
                  timestamp: Date.now(),
                });
                runsMarkedFailed.push(run.id);
              }
            }
          }
        }

        // P7 / D6-rev: Re-establish per-run docker exec FIFO watchers for live runs with Up containers
        for (const r of activeRuns) {
          if (
            r.container_name &&
            liveContainersMap.has(r.container_name) &&
            ['running', 'analyzing', 'verifying', 'blocked', 'waiting', 'finished'].includes(r.state)
          ) {
            try {
              if (!this.runPrWatchers.has(r.id)) {
                await this.ensureRunPrWatcher(r.id, r.container_name);
              }
            } catch {
              // ignore
            }
          }
        }

        // 3. Remove orphaned networks that have no active run in the DB (M6)
        const updatedActiveRuns = this.runRepo.listActive();
        const updatedActiveRunIds = new Set(updatedActiveRuns.map((r) => r.id));
        const managedNetworks = await this.dockerClient.listManagedNetworks(this.config.instanceId);

        for (const n of managedNetworks) {
          if (!n.runId || !updatedActiveRunIds.has(n.runId)) {
            try {
              await this.dockerClient.removeNetwork(n.name);
              orphanedNetworksRemoved.push(n.name);
            } catch {
              // Continue (N3)
            }
          }
        }

        await this.sweepOrphanMachines();
        if (typeof this.dockerClient.listManagedVolumes === 'function') {
          try {
            const managedVolumes = await this.dockerClient.listManagedVolumes(this.config.instanceId);
            for (const v of managedVolumes) {
              if (v.runId && (activeRunIds.has(v.runId) || this.startingRuns.has(v.runId) || this.inFlightTerminations.has(v.runId) || this.upgrading.has(v.runId))) {
                continue;
              }
              await this.dockerClient.removeVolume(v.name).catch(() => {});
            }
          } catch {
            // ignore
          }
        }
        await this.reregisterLostMachines();

        // 4. Retry any cleanup_pending runs (N3, M3)
        const pendingCleanups = this.runRepo.listCleanupPending();
        for (const pendingRun of pendingCleanups) {
          try {
            await this.teardownRunResources(pendingRun.id, pendingRun.container_name);
            this.runRepo.update(pendingRun.id, { cleanup_pending: false });
          } catch {
            // Will retry on next reconcile interval
          }
        }
      } else {
        // H-A: Periodic sweep: ONLY retry cleanup_pending runs and collect old orphans
        // 1. Retry cleanup_pending runs
        const pendingCleanups = this.runRepo.listCleanupPending();
        for (const pendingRun of pendingCleanups) {
          if (this.startingRuns.has(pendingRun.id) || this.inFlightTerminations.has(pendingRun.id)) {
            continue;
          }
          const latest = this.runRepo.get(pendingRun.id);
          if (!latest || !latest.cleanup_pending) continue;
          try {
            await this.teardownRunResources(latest.id, latest.container_name);
            this.runRepo.update(latest.id, { cleanup_pending: false });
          } catch {
            // Retries next tick
          }
        }

        // 2. Collect orphans older than a grace period (60s)
        const gracePeriodMs = 60_000;
        for (const c of managedContainers) {
          if (c.runId && (activeRunIds.has(c.runId) || this.startingRuns.has(c.runId) || this.inFlightTerminations.has(c.runId))) {
            continue;
          }
          try {
            const insp = await this.dockerClient.inspectContainer(c.name);
            if (insp && typeof insp.Created === 'string') {
              const createdTime = new Date(insp.Created).getTime();
              if (Date.now() - createdTime > gracePeriodMs) {
                await this.dockerClient.stopAndRemoveContainer(c.name);
                orphanedContainersRemoved.push(c.name);
                if (c.runId) {
                  try {
                    await this.hcClient.removeMachine(machineNameForRun(c.runId));
                  } catch {
                    // ignore
                  }
                }
              }
            }
          } catch {
            // ignore
          }
        }

        const managedNetworks = await this.dockerClient.listManagedNetworks(this.config.instanceId);
        for (const n of managedNetworks) {
          if (n.runId && (activeRunIds.has(n.runId) || this.startingRuns.has(n.runId) || this.inFlightTerminations.has(n.runId))) {
            continue;
          }
          try {
            // Criterion 4: sweep networks with grace period, matching orphan container policy
            const insp = await this.dockerClient.inspectNetwork(n.name);
            if (!insp) continue;
            if (typeof insp.Created === 'string') {
              const createdTime = new Date(insp.Created).getTime();
              if (Date.now() - createdTime <= gracePeriodMs) {
                continue;
              }
            }
            await this.dockerClient.removeNetwork(n.name);
            orphanedNetworksRemoved.push(n.name);
          } catch {
            // ignore
          }
        }

        await this.sweepOrphanMachines();
        if (typeof this.dockerClient.listManagedVolumes === 'function') {
          try {
            const managedVolumes = await this.dockerClient.listManagedVolumes(this.config.instanceId);
            for (const v of managedVolumes) {
              if (v.runId && (activeRunIds.has(v.runId) || this.startingRuns.has(v.runId) || this.inFlightTerminations.has(v.runId) || this.upgrading.has(v.runId))) {
                continue;
              }
              await this.dockerClient.removeVolume(v.name).catch(() => {});
            }
          } catch {
            // ignore
          }
        }
        await this.reregisterLostMachines();
        // P4 criterion 6 (M-3): an agent that ended mid-run ends the run's work.
        await this.checkAgentExits();
        // P7 criterion 3 (HIGH-1): an agent waiting for user input moves run to waiting and back.
        await this.checkAgentWaiting();
        this.resumeStrandedDeliveries();
        this.resumeStrandedAnalyses();

        // 3. N-1 (P1 debt): detect containers that died while the orchestrator was running
        // (e.g. OOM kill). An active run (running, verifying, blocked, waiting) whose container is not
        // Up on two consecutive sweeps is terminated as failed/container_error through the
        // shared terminateRun path (teardown, conditional update, event).
        const strikeStates: RunState[] = ['running', 'analyzing', 'verifying', 'blocked', 'waiting'];
        const liveContainerNames = new Set(
          managedContainers
            .filter((c) => c.status.toLowerCase().includes('up'))
            .map((c) => c.name)
        );

        for (const r of activeRuns) {
          if (!strikeStates.includes(r.state)) continue;
          if (this.startingRuns.has(r.id) || this.inFlightTerminations.has(r.id)) continue;

          const recheck = this.runRepo.get(r.id);
          if (!recheck || !strikeStates.includes(recheck.state)) continue;

          if (recheck.container_name && liveContainerNames.has(recheck.container_name)) {
            this.missingContainerStrikes.delete(r.id);
            continue;
          }

          const strikes = (this.missingContainerStrikes.get(r.id) || 0) + 1;
          if (strikes < 2) {
            this.missingContainerStrikes.set(r.id, strikes);
            continue;
          }

          this.missingContainerStrikes.delete(r.id);
          try {
            const terminated = await this.terminateRun(r.id, 'failed', 'container_error');
            if (terminated.state === 'failed') {
              runsMarkedFailed.push(r.id);
            }
          } catch {
            // Termination failure: retried on the next sweep
          }
        }

        // Prune strikes for runs that left the strike states (terminated, cancelled, etc.)
        for (const strikeRunId of this.missingContainerStrikes.keys()) {
          const latest = this.runRepo.get(strikeRunId);
          if (!latest || !strikeStates.includes(latest.state)) {
            this.missingContainerStrikes.delete(strikeRunId);
          }
        }
      }

      return { orphanedContainersRemoved, orphanedNetworksRemoved, runsMarkedFailed };
    } finally {
      this.isReconciling = false;
    }
  }

  /**
   * Review M2: forget `bond-<run>` hc machines whose run is in this database but no longer
   * active (e.g. its ticket and runs were removed mid-run, or a crash between steps).
   * Machines of runs this database doesn't know (another instance, the user's own) are
   * left alone. Best effort: without hc, nothing to do.
   */
  private async sweepOrphanMachines(): Promise<string[]> {
    const removed: string[] = [];
    let machines: HcMachineInfo[];
    try {
      machines = await this.hcClient.listMachinesDetails();
    } catch {
      return removed;
    }
    const bond = machines.filter((m) => m.name.startsWith('bond-'));
    if (bond.length === 0) return removed;
    const byMachine = new Map<string, Run>();
    for (const r of this.runRepo.list()) {
      try {
        byMachine.set(machineNameForRun(r.id), r);
        if (r.hc_machine) {
          byMachine.set(r.hc_machine.toLowerCase(), r);
        }
      } catch {
        // run id that cannot name a machine: never had one
      }
    }
    const active: RunState[] = ['ready', 'queued', 'analyzing', 'running', 'verifying', 'blocked', 'waiting', 'finished'];

    let allContainers: DockerContainerSummary[] = [];
    try {
      allContainers = await this.dockerClient.listManagedContainers();
    } catch {
      // ignore
    }
    const containerByName = new Map<string, DockerContainerSummary>();
    for (const c of allContainers) {
      containerByName.set(c.name, c);
    }

    for (const m of bond) {
      let targetContainerName: string | undefined;
      if (m.target) {
        const match = m.target.match(/docker exec .*?\s+([a-zA-Z0-9_.-]+)\s+sh -c/);
        if (match) {
          targetContainerName = match[1];
        }
      }

      const r = byMachine.get(m.name);
      if (!targetContainerName && r?.container_name) {
        targetContainerName = r.container_name;
      }

      if (targetContainerName) {
        const cSummary = containerByName.get(targetContainerName);
        if (cSummary?.instanceId && cSummary.instanceId !== this.config.instanceId) {
          // Machine belongs to a container of another instance: never touch!
          continue;
        }
        if (!cSummary) {
          try {
            const insp = await this.dockerClient.inspectContainer(targetContainerName);
            const instId = (insp?.Config as { Labels?: Record<string, string> } | undefined)?.Labels?.['bond-app-instance'];
            if (instId && instId !== this.config.instanceId) {
              // Machine belongs to a container of another instance: never touch!
              continue;
            }
          } catch {
            // Container doesn't exist
          }
        }
      }

      // If run is not in our database, it's not ours (another instance or user manual machine)
      if (!r || active.includes(r.state)) continue;
      if (this.startingRuns.has(r.id) || this.inFlightTerminations.has(r.id)) continue;
      try {
        await this.hcClient.removeMachine(m.name);
        removed.push(m.name);
      } catch {
        // retried on the next sweep
      }
    }
    return removed;
  }

  /**
   * P4 criterion 5 (P3 debt M-1): when the host's hc core restarts and comes back without
   * a live run's machine (a herdr-app update did it in the P3 manual test), add it again
   * with the same name and `--via`. The agent terminal keeps running inside the container
   * (its own hc core holds it), so the same address (`bond-<run>/t1`) answers again.
   * Best effort and never fatal for the run: with hc down, the next sweep retries.
   */
  async reregisterLostMachines(): Promise<string[]> {
    const reregistered: string[] = [];
    const candidates = this.runRepo
      .listActive()
      .filter(
        (r) =>
          (r.state === 'running' ||
            r.state === 'analyzing' ||
            r.state === 'verifying' ||
            r.state === 'blocked' ||
            r.state === 'waiting' ||
            r.state === 'finished') &&
          r.hc_machine &&
          r.container_name
      )
      .filter((r) => !this.startingRuns.has(r.id) && !this.inFlightTerminations.has(r.id));
    if (candidates.length === 0) return reregistered;
    let machines: Set<string>;
    try {
      machines = new Set(await this.hcClient.listMachines());
    } catch {
      return reregistered;
    }
    for (const r of candidates) {
      if (machines.has(r.hc_machine!)) continue;
      const latest = this.runRepo.get(r.id);
      if (!latest || latest.hc_machine !== r.hc_machine || this.inFlightTerminations.has(r.id)) continue;
      try {
        await this.hcClient.addMachine(r.hc_machine!, r.container_name!);
      } catch (err) {
        // Added meanwhile by someone else: it is there, which is what we want.
        if (!(err instanceof HcError && err.kind === 'name_taken')) continue;
      }
      reregistered.push(r.id);
      this.eventBus.publish(r.id, r.ticket_id, 'agent.event', {
        run_id: r.id,
        ticket_id: r.ticket_id,
        event: 'hc.machine_reregistered',
        payload: { machine: r.hc_machine },
        timestamp: Date.now(),
      });
    }
    return reregistered;
  }

  /**
   * Move a run between non-terminal states atomically, with the ticket status and the
   * `run.state_changed` event. False if the run was no longer in `from`.
   */
  private setState(runId: string, from: RunState, to: RunState, reason: string | null, extra: Partial<Run> = {}): boolean {
    validateTransition(from, to);
    const { updated, run } = this.runRepo.updateStateConditionally(runId, from, to, {
      ...extra,
      failure_reason: reason !== undefined ? reason : (from === 'blocked' && to !== 'blocked' ? null : undefined),
    });
    if (!updated || !run) return false;
    this.ticketRepo.updateStatus(run.ticket_id, to);
    this.eventBus.publish(runId, run.ticket_id, 'run.state_changed', {
      run_id: runId,
      ticket_id: run.ticket_id,
      old_state: from,
      new_state: to,
      reason,
      timestamp: Date.now(),
    });
    return true;
  }

  private agentEvent(run: Run, event: string, payload: Record<string, unknown>): void {
    this.eventBus.publish(run.id, run.ticket_id, 'agent.event', {
      run_id: run.id,
      ticket_id: run.ticket_id,
      event,
      payload,
      timestamp: Date.now(),
    });
  }

  /**
   * P4 criterion 6 (P3 debt M-3): a `running` run whose agent terminal finished leaves
   * `running` at once: exit code 0 finishes it; any other code (a crash, or its tab closed
   * in herdr-app, which ends the terminal) moves it to `waiting` with a notice, keeping the
   * container and its work: a message (nudge) starts a new agent terminal (plan
   * bond-app-pestanas-paneles, E5). Without hc (or with the machine lost, which M-1
   * fixes) nothing is decided: the next sweep looks again.
   */
  async checkAgentExits(): Promise<string[]> {
    const ended: string[] = [];
    for (const r of this.runRepo.list({ state: 'running' })) {
      if (!r.hc_terminal) continue;
      if (this.startingRuns.has(r.id) || this.inFlightTerminations.has(r.id) || this.deliveries.has(r.id)) continue;
      // P5: a hub run's terminal is herdr with the team, not one agent: its end decides nothing.
      if (this.ticketRepo.get(r.ticket_id)?.mode === 'hub') continue;
      let t: { state: string | null; exit_code: number | null };
      try {
        t = await this.hcClient.getTerminal(r.hc_terminal);
      } catch {
        continue;
      }
      if (t.state !== 'finished') continue;
      const latest = this.runRepo.get(r.id);
      if (!latest || latest.state !== 'running' || latest.hc_terminal !== r.hc_terminal) continue;
      ended.push(r.id);
      this.agentEvent(latest, 'agent.exited', { terminal: r.hc_terminal, exit_code: t.exit_code });
      if (t.exit_code === 0) {
        // P7: End of automatic delivery!
        // The run transitions to 'finished'. Container and session stay alive.
        if (this.setState(r.id, 'running', 'finished', null, { finished_at: new Date().toISOString() })) {
          this.ticketRepo.updateStatus(r.ticket_id, 'finished');
          await this.syncAgyTokenFromContainer(r);
        }
      } else {
        const reason = agentExitedReason(t.exit_code);
        if (this.setState(r.id, 'running', 'waiting', reason)) {
          this.ticketRepo.updateStatus(r.ticket_id, 'waiting');
          this.agentEvent(latest, 'agent.waiting', { reason, exit_code: t.exit_code });
        }
      }
    }
    return ended;
  }

  /**
   * P7 criterion 3 (HIGH-1): an agent waiting for the user moves the run to `waiting`
   * and back to `running` when answered.
   * - single-repo runs: hc agent status of the run terminal (`blocked`, or `idle`/`done` with turn > 0).
   * - hub runs: `herdr agent list` inside the container as `runner`, checking for any agent
   *   with `agent_status === 'blocked'` or `idle`/`done` with `completion_seq > 0`.
   */
  async checkAgentWaiting(): Promise<string[]> {
    const transitioned: string[] = [];
    const loginBlockedReasons = new Set(Object.values(LOGIN_REQUIRED));
    const candidates = this.runRepo
      .listActive()
      .filter((r) =>
        r.state === 'running' ||
        r.state === 'waiting' ||
        (r.state === 'blocked' && Boolean(r.failure_reason && loginBlockedReasons.has(r.failure_reason)))
      );

    for (const r of candidates) {
      if (this.startingRuns.has(r.id) || this.inFlightTerminations.has(r.id) || this.deliveries.has(r.id)) {
        continue;
      }
      const ticket = this.ticketRepo.get(r.ticket_id);
      if (!ticket) continue;

      let isBlocked = false;
      let waitingAgentName: string | null = null;
      let notSignedInBlocked = false;

      if (ticket.mode === 'hub') {
        if (ticket.team_engine === 'herdr') {
          if (!r.container_name) continue;
          try {
            const res = await this.dockerClient.exec(r.container_name, ['herdr', 'agent', 'list'], 'runner', 5000);
            if (res.exitCode === 0) {
              const data = JSON.parse(res.stdout);
              const agents = (data.result?.agents || []) as Array<{
                name?: string;
                agent?: string;
                agent_status?: string;
                completion_seq?: number;
                cwd?: string;
                pane_id?: string;
                question?: unknown;
              }>;
              const anyWorking = agents.some((a) => a.agent_status === 'working');
              if (anyWorking) {
                isBlocked = false;
              } else if (agents.length > 0) {
                const isWaiting = isHerdrAgentWaiting;
                const isLeader = isLeaderHerdrAgent;
                const waiting = agents.filter(isWaiting);
                const leader = agents.find(isLeader);
                const leaderWaiting = Boolean(leader && isWaiting(leader));

                // P7 criterion 9: with any agent working, the run is Running; if all agents wait, Waiting
                // (the orchestrator asks the user, or is idle after a turn and each repo agent is idle/done/blocked).
                const activeAgents = agents.filter(
                  (a) => (a.completion_seq || 0) > 0 || a.agent_status === 'blocked' || a.agent_status === 'waiting' || Boolean(a.question)
                );
                if (
                  waiting.length > 0 &&
                  (leaderWaiting || waiting.length === activeAgents.length)
                ) {
                  isBlocked = true;
                  waitingAgentName = waiting
                    .map((a) => (isLeader(a) ? 'hub leader' : (a.name || a.agent || 'agente')))
                    .join(', ');
                }
              }
            }
          } catch {
            continue;
          }
        } else {
          // P9: HC engine - query hcClient directly with NO docker exec
          const machine = r.hc_machine || machineNameForRun(r.id);
          try {
            const terminals = await this.hcClient.getMachineTerminals(machine);
            const live = terminals.filter((t) => t.state === 'live');
            const anyWorking = live.some((t) => t.status === 'working');
            if (anyWorking) {
              isBlocked = false;
            } else if (live.length > 0) {
              const isWaiting = isTerminalWaiting;
              const isLeader = isLeaderTerminal;
              const waiting = live.filter(isWaiting);
              const leader = live.find(isLeader);
              const leaderWaiting = Boolean(leader && isWaiting(leader));
              const activeAgents = live.filter(
                (t) => (t.turn ?? 0) > 0 || t.status === 'blocked' || t.status === 'waiting' || t.status === 'working'
              );
              if (
                waiting.length > 0 &&
                (leaderWaiting || waiting.length === activeAgents.length)
              ) {
                isBlocked = true;
                waitingAgentName = waiting
                  .map((t) => (isLeader(t) ? 'hub leader' : (t.labels?.['bond.repo']?.replace(/^repos\//, '') || t.name || 'agente')))
                  .join(', ');
              }
            }
          } catch {
            continue;
          }
        }
      } else {
        if (!r.hc_terminal) continue;
        try {
          const t = await this.hcClient.getTerminal(r.hc_terminal);
          // E5: an agent that exited leaves the run waiting (checkAgentExits) until a nudge
          // starts a new one; it must not bounce back to running here.
          if (t.state === 'finished') continue;
          if (t.state === 'live') {
            if (LOGIN_REQUIRED[ticket.agent] && t.status !== 'working') {
              try {
                const screen = await this.hcClient.readTerminal(r.hc_terminal);
                if (signedOutOn(ticket.agent, screen)) {
                  notSignedInBlocked = true;
                }
              } catch {}
            }
            if (!notSignedInBlocked) {
              const isWaiting = isTerminalWaiting(t);
              if (isWaiting) {
                isBlocked = true;
                waitingAgentName = ticket.agent || 'agente';
              }
            }
          }
        } catch {
          continue;
        }
      }

      const latest = this.runRepo.get(r.id);
      if (!latest || (latest.state !== 'running' && latest.state !== 'waiting' && !(latest.state === 'blocked' && latest.failure_reason && loginBlockedReasons.has(latest.failure_reason)))) continue;

      if (notSignedInBlocked) {
        if (latest.state === 'blocked') continue;
        const reason = LOGIN_REQUIRED[ticket.agent] ?? LOGIN_REQUIRED.agy;
        if (this.setState(r.id, latest.state, 'blocked', reason)) {
          this.ticketRepo.updateStatus(r.ticket_id, 'blocked');
          this.agentEvent(latest, 'agent.blocked', { reason });
          transitioned.push(r.id);
          continue;
        }
      } else if (latest.state === 'blocked') {
        const nextState = isBlocked ? 'waiting' : 'running';
        const nextReason = isBlocked ? (this.stuckByRun.get(r.id)?.reason ?? `Esperando respuesta: ${waitingAgentName || ticket.agent || 'agente'}`) : null;
        if (this.setState(r.id, 'blocked', nextState, nextReason)) {
          this.ticketRepo.updateStatus(r.ticket_id, nextState);
          this.agentEvent(latest, 'agent.resumed', {});
          transitioned.push(r.id);
        }
        continue;
      }

      // The loop is waiting for the person (gru's needs-human, a stall, a negative evaluation):
      // that wait is the person's to end («Reanudar», «Iniciar loop»), not the agents' screens.
      if (latest.state === 'waiting' && isLoopWaitReason(latest.failure_reason)) continue;

      if (isBlocked) {
        // A stuck agent (issue #3 P3) has a more precise reason than «waiting for an answer».
        const reason = latest.resume_at && latest.failure_reason
          ? latest.failure_reason
          : this.stuckByRun.get(r.id)?.reason ?? `Esperando respuesta: ${waitingAgentName}`;
        if (latest.state === 'running') {
          if (this.setState(r.id, 'running', 'waiting', reason)) {
            this.ticketRepo.updateStatus(r.ticket_id, 'waiting');
            this.agentEvent(latest, 'agent.waiting', { agent: waitingAgentName, reason });
            transitioned.push(r.id);
          }
        } else if (latest.state === 'waiting' && latest.failure_reason !== reason) {
          this.runRepo.update(r.id, { failure_reason: reason });
        }
      } else if (latest.state === 'waiting') {
        // Every agent is working again (answered or resumed)
        this.stuckByRun.delete(r.id);
        if (this.setState(r.id, 'waiting', 'running', null)) {
          this.ticketRepo.updateStatus(r.ticket_id, 'running');
          this.agentEvent(latest, 'agent.resumed', {});
          transitioned.push(r.id);
        }
      }
    }

    return transitioned;
  }

  private recordBudgetCooldown(agent: SupportedAgent | null, finding: StuckFinding, runId: string): Date | null {
    const when = resumeTimeFrom(finding.resets);
    const now = Date.now();
    if (!agent || !when || when.getTime() <= now || when.getTime() > now + 7 * 24 * 3_600_000) return when;
    this.budgetCooldowns.set(agent, {
      until: when,
      reason: finding.detail ?? 'presupuesto agotado',
      resets: finding.resets ?? null,
      runId,
    });
    return when;
  }

  isAgentInBudgetCooldown(agent: string, now: Date = new Date()): boolean {
    if (!isValidAgent(agent)) return false;
    const entry = this.budgetCooldowns.get(agent);
    if (!entry) return false;
    if (entry.until.getTime() <= now.getTime()) {
      this.budgetCooldowns.delete(agent);
      return false;
    }
    return true;
  }

  getAgentBudgetCooldowns(now: Date = new Date()): Record<string, { until: string; reason: string; resets: string | null; runId: string }> {
    const out: Record<string, { until: string; reason: string; resets: string | null; runId: string }> = {};
    for (const [agent, entry] of this.budgetCooldowns) {
      if (entry.until.getTime() <= now.getTime()) {
        this.budgetCooldowns.delete(agent);
        continue;
      }
      out[agent] = { until: entry.until.toISOString(), reason: entry.reason, resets: entry.resets, runId: entry.runId };
    }
    return out;
  }

  /**
   * Issue #3 P3: find the run agents that are stuck (a full context with compaction no longer
   * able to help, or an exhausted budget), never asking them anything: the screen and, for pi,
   * the tail of its session file. A finding becomes the run's waiting reason
   * («<name>: contexto lleno…»), on which the Agents panel offers «Relanzar con resumen». Only
   * agents that are not working are looked at. Returns the runs whose reason it set.
   */
  async checkStuckAgents(): Promise<string[]> {
    if (this.checkingStuck) return [];
    this.checkingStuck = true;
    const changed: string[] = [];
    try {
      changed.push(...(await this.runScheduledResumes()));
      for (const r of this.runRepo.listActive().filter((x) => x.state === 'running' || x.state === 'waiting')) {
        if (!r.hc_machine || !r.container_name) continue;
        // A resume is scheduled (P4): its reason says when; nothing to look at until then.
        if (r.resume_at) continue;
        if (this.startingRuns.has(r.id) || this.inFlightTerminations.has(r.id) || this.deliveries.has(r.id) || this.relaunching.has(r.id) || this.upgrading.has(r.id)) continue;
        let found: { name: string; kind: StuckKind; reason: string; resets?: string | null } | null = null;
        try {
          const terms = (await this.hcClient.getMachineTerminals(r.hc_machine)).filter(
            (t) => t.state === 'live' && t.status !== 'working' && Boolean(t.address) && /^[a-z][a-z0-9_-]{0,31}$/.test(String(t.name ?? ''))
          );
          for (const t of terms) {
            const name = String(t.name);
            let screen = '';
            try {
              screen = await this.hcClient.readTerminal(t.address!, 60);
            } catch {
              screen = '';
            }
            let argv: string[] | undefined;
            const loadArgv = async () => {
              if (argv !== undefined) return argv;
              try {
                argv = (await this.hcClient.getTerminal(t.address!)).argv;
              } catch {
                argv = [];
              }
              return argv;
            };
            let finding = budgetExhaustedIn(screen) ?? compactionFailedIn(screen);
            if (!finding) {
              if (agentKindOfArgv(await loadArgv()) === 'pi') {
                const res = await this.dockerClient.exec(r.container_name, ['node', '-e', PI_SESSION_TAIL_SCRIPT, t.cwd || '/workspace/repo'], 'runner', 20_000);
                let tail: Partial<PiSessionTail> | null = null;
                try {
                  tail = res.exitCode === 0 ? JSON.parse(res.stdout || '{}') : null;
                } catch {
                  tail = null;
                }
                finding = piContextStuck(tail);
              }
            }
            if (finding) {
              let kindAgent: SupportedAgent | null = null;
              if (finding.kind === 'budget') {
                const parsed = agentKindOfArgv(await loadArgv());
                if (parsed) kindAgent = parsed;
                else if (name === 'gru') {
                  const ticketAgent = this.ticketRepo.get(r.ticket_id)?.agent;
                  if (ticketAgent && isValidAgent(ticketAgent)) kindAgent = ticketAgent;
                }
                this.recordBudgetCooldown(kindAgent, finding, r.id);
              }
              found = { name, kind: finding.kind, reason: stuckReason(name, finding), resets: finding.resets ?? null };
              break;
            }
          }
        } catch {
          continue;
        }
        const previous = this.stuckByRun.get(r.id);
        if (!found) {
          this.stuckByRun.delete(r.id);
          continue;
        }
        this.stuckByRun.set(r.id, found);
        const latest = this.runRepo.get(r.id);
        if (!latest) continue;
        if (latest.state === 'running') {
          if (this.setState(r.id, 'running', 'waiting', found.reason)) {
            this.ticketRepo.updateStatus(r.ticket_id, 'waiting');
            changed.push(r.id);
          }
        } else if (latest.state === 'waiting' && latest.failure_reason !== found.reason) {
          this.runRepo.update(r.id, { failure_reason: found.reason });
          changed.push(r.id);
        }
        if (previous?.reason !== found.reason) this.agentEvent(latest, 'agent.stuck', { agent: found.name, kind: found.kind, reason: found.reason });
        if (found.kind === 'budget' && found.resets && !this.runRepo.get(r.id)?.resume_at) {
          const when = resumeTimeFrom(found.resets);
          const now = Date.now();
          if (when && when.getTime() > now && when.getTime() <= now + 7 * 24 * 3_600_000) {
            try {
              await this.scheduleResume(r.id, found.name, when.toISOString());
              if (!changed.includes(r.id)) changed.push(r.id);
            } catch {
              // If auto-scheduling fails, the run remains waiting for manual action.
            }
          }
        }
        // A full context (or a compaction that failed) is relaunched with a handoff on its own,
        // with the same kind; twice in AUTO_RELAUNCH_WINDOW_MS for the same agent waits for the person.
        if (found.kind === 'context' && this.config.autoRelaunchContext !== false) {
          const key = `${r.id}/${found.name}`;
          const last = this.autoRelaunchedAt.get(key) ?? 0;
          if (Date.now() - last >= AUTO_RELAUNCH_WINDOW_MS) {
            this.autoRelaunchedAt.set(key, Date.now());
            try {
              const from = (await this.relaunchOptions(r.id, found.name)).from;
              await this.relaunchAgent(r.id, found.name, { agent: from, reason: `automático: ${found.reason}` });
              this.agentEvent(this.runRepo.get(r.id) ?? latest, 'agent.auto_relaunched', { agent: found.name, kind: from, reason: found.reason });
              changed.push(r.id);
            } catch (err) {
              this.agentEvent(latest, 'agent.auto_relaunch_failed', { agent: found.name, error: String((err as Error).message || err).slice(0, 300) });
            }
          }
        }
      }
    } finally {
      this.checkingStuck = false;
    }
    return changed;
  }

  /**
   * Issue #3 P4 «Reanudar al restablecerse»: keep the same agent and tell it to go on when its
   * budget comes back. The time comes from its screen («resets 3pm», «try again in 2 hours»)
   * or from `at` (ISO), within the next 7 days. Survives a restart (on the run).
   */
  async scheduleResume(runId: string, name: string, at?: unknown): Promise<Run> {
    const run = this.runRepo.get(runId);
    if (!run) throw new NotFoundError(`Run '${runId}' not found`);
    if (run.state !== 'waiting') throw new ValidationError(`Only a waiting run can schedule a resume (this one is '${run.state}')`);
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(name)) throw new ValidationError(`Invalid agent name '${name}'`);
    let when: Date | null = null;
    if (typeof at === 'string' && at.trim()) {
      when = new Date(at);
      if (Number.isNaN(when.getTime())) throw new ValidationError(`Invalid time '${at}'`);
    } else {
      const stuck = this.stuckByRun.get(runId);
      if (!stuck || stuck.name !== name || stuck.kind !== 'budget') {
        throw new ValidationError(`${name} is not waiting for its budget: give the time ('at')`);
      }
      when = resumeTimeFrom(stuck.resets);
      if (!when) throw new ValidationError(`Cannot tell when the budget of ${name} comes back: give the time ('at')`);
    }
    const now = Date.now();
    if (when.getTime() <= now || when.getTime() > now + 7 * 24 * 3_600_000) {
      throw new ValidationError('The resume time must be within the next 7 days');
    }
    const hhmm = when.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
    const base = this.stuckByRun.get(runId)?.reason ?? `${name}: presupuesto agotado.`;
    const reason = `${base.replace(/ Relánzalo[^]*$/, '')} Se reanudará a las ${hhmm}.`;
    this.runRepo.update(runId, { resume_at: when.toISOString(), resume_agent: name, failure_reason: reason });
    this.agentEvent(run, 'agent.resume_scheduled', { agent: name, at: when.toISOString() });
    return this.runRepo.get(runId)!;
  }

  /** P4: the scheduled resumes that are due: tell the agent to go on, the run runs again. */
  async runScheduledResumes(now: Date = new Date()): Promise<string[]> {
    const resumed: string[] = [];
    for (const r of this.runRepo.listActive()) {
      if (!r.resume_at || new Date(r.resume_at).getTime() > now.getTime()) continue;
      const name = r.resume_agent || 'gru';
      this.runRepo.update(r.id, { resume_at: null, resume_agent: null });
      this.stuckByRun.delete(r.id);
      if (name === ANALYSIS_RESUME_AGENT) {
        const latest = this.runRepo.get(r.id)!;
        this.agentEvent(latest, 'agent.resumed', { agent: name, after: 'budget' });
        if (latest.state === 'waiting' && this.setState(r.id, 'waiting', 'analyzing', null)) {
          this.ticketRepo.updateStatus(r.ticket_id, 'analyzing');
          this.startAnalysis(r.id);
        }
        resumed.push(r.id);
        continue;
      }
      let address: string | undefined;
      try {
        address = (await this.hcClient.getMachineTerminals(r.hc_machine!)).find((t) => t.name === name && t.state === 'live')?.address;
      } catch {
        address = undefined;
      }
      if (!address) {
        this.runRepo.update(r.id, { failure_reason: `${name}: no se pudo reanudar, el agente ya no está. Relánzalo con resumen.` });
        continue;
      }
      try {
        await this.hcClient.sendText(address, 'Tu presupuesto se ha restablecido: continúa con la tarea donde la dejaste.');
      } catch {
        this.runRepo.update(r.id, { failure_reason: `${name}: no se pudo reanudar (no acepta mensajes). Relánzalo con resumen.` });
        continue;
      }
      const latest = this.runRepo.get(r.id)!;
      this.agentEvent(latest, 'agent.resumed', { agent: name, after: 'budget' });
      if (latest.state === 'waiting' && this.setState(r.id, 'waiting', 'running', null)) {
        this.ticketRepo.updateStatus(r.ticket_id, 'running');
      }
      resumed.push(r.id);
    }
    return resumed;
  }

  // ---- LOOP P3 (issue #2): the loop engine --------------------------------------------

  /** Per run: the next question number and the questions waiting for gru's answer. */
  private loopAsks = new Map<string, { next: number; pending: Map<number, { agent: string; reply: (r: Record<string, unknown>) => Promise<void> }> }>();

  /** gru's live terminal in the run, or null. */
  private async gruAddress(run: Run): Promise<string | null> {
    if (!run.hc_machine) return null;
    try {
      const terms = await this.hcClient.getMachineTerminals(run.hc_machine);
      const live = terms.filter((t) => t.state === 'live');
      return live.find((t) => t.name === 'gru')?.address ?? live.find((t) => t.address === run.hc_terminal)?.address ?? null;
    } catch {
      return null;
    }
  }

  private loopRun(runId: string): { run: Run; ticket: Ticket } {
    const run = this.runRepo.get(runId);
    if (!run) throw new NotFoundError(`Run '${runId}' not found`);
    const ticket = this.ticketRepo.get(run.ticket_id);
    if (!ticket) throw new NotFoundError(`Ticket '${run.ticket_id}' not found`);
    return { run, ticket };
  }

  /** Tell gru something about the loop (best effort: the loop state is what matters). */
  private async tellGru(run: Run, text: string): Promise<void> {
    const gru = await this.gruAddress(run);
    if (!gru) return;
    try {
      await this.hcClient.sendText(gru, text);
    } catch {
      /* gru will read the state with bond-app loop status */
    }
  }

  /** The questions still waiting when the loop ends get an answer that says so. */
  private async dropLoopAsks(runId: string, why: string): Promise<void> {
    const asks = this.loopAsks.get(runId);
    this.loopAsks.delete(runId);
    for (const p of asks?.pending.values() ?? []) await p.reply({ ok: false, message: why }).catch(() => {});
  }

  /**
   * D6: «Iniciar loop» from the run. The ticket must have the loop enabled (hub, D7) and gru must
   * be there. Installs the loop commands and skills in the run, turns on BOND_LOOP for every
   * agent (loop.env through agent-env.sh: running agents see it from their next command), and
   * tells gru to start with loop-lead.
   */
  async startLoop(runId: string, opts: { plan?: unknown; instructions?: unknown; max_iterations?: unknown } = {}): Promise<Run> {
    const { run, ticket } = this.loopRun(runId);
    if (!ticket.loop?.enabled) throw new ValidationError('Este ticket no tiene el modo loop activado');
    if (ticket.mode !== 'hub') throw new ValidationError('El modo loop solo está disponible en tickets de hub');
    if (run.state !== 'running' && run.state !== 'waiting') throw new ValidationError(`El loop arranca con el run en marcha o en espera (este está '${run.state}')`);
    if (run.loop_state === 'running' || run.loop_state === 'paused' || run.loop_state === 'finishing') throw new ValidationError('El loop ya está en marcha');
    if (!run.container_name || !run.hc_machine) throw new ValidationError('El run no tiene contenedor o sesión de hc');
    const instructions = opts.instructions === undefined || opts.instructions === null ? '' : String(opts.instructions).trim();
    if (instructions.length > LOOP_TEXT_MAX) throw new ValidationError(`Las instrucciones pasan de ${LOOP_TEXT_MAX} caracteres`);
    let max: number | null = ticket.loop.max_iterations;
    if (opts.max_iterations !== undefined) {
      const m = opts.max_iterations;
      if (m !== null && !(Number.isInteger(m) && (m as number) >= 1 && (m as number) <= 1000)) throw new ValidationError('Iteraciones: un entero de 1 a 1000, o null (sin límite)');
      max = m as number | null;
    }
    const gru = await this.gruAddress(run);
    if (!gru) throw new ValidationError('gru no está en marcha: relánzalo antes de iniciar el loop');
    // No plan file: the plan is the ticket's story (gru writes it in docs/plans/ first).
    let plan = '';
    if (opts.plan !== undefined && opts.plan !== null && opts.plan !== '') {
      plan = String(opts.plan);
      const plans = PLAN_PATH_RE.test(plan) ? await this.listLoopPlans(run.id) : [];
      if (!plans.includes(plan)) throw new ValidationError(`El plan '${plan.slice(0, 120)}' no está en docs/plans/ del hub`);
    }

    await this.installBondAppCli(run.container_name);
    await this.ensureRunPrWatcher(run.id, run.container_name);
    const skills = await this.dockerClient.exec(run.container_name, ['sh', '-c', LOOP_SKILLS_SCRIPT, 'bond-loop-skills', HUB_DIR], 'runner', 60_000);
    if (skills.exitCode === 4) {
      throw new ValidationError('La imagen del run trae un bond sin las skills del loop (loop-lead, loop-member): reconstruye la imagen con un bond que las incluya');
    }
    if (skills.exitCode !== 0) throw new Error(`No se pudieron instalar las skills del loop: ${skills.stderr.trim() || skills.stdout.trim()}`);
    const env = await this.dockerClient.injectStdin(run.container_name, LOOP_ENV_ON_COMMAND, loopEnv(run.id), 'runner');
    if (env.exitCode !== 0) throw new Error(`No se pudo activar el entorno del loop: ${env.stderr.trim()}`);
    // The person's set-up at the top of the loop log: gru rereads it every round (it survives
    // a compaction or a relaunch, unlike the first message).
    await this.appendLoopLog(run, loopLogStart(new Date().toISOString(), plan, max, instructions));

    const loopConfig: LoopConfig = { plan, instructions, max_iterations: max, messages: [] };
    this.runRepo.update(run.id, { loop_state: 'running', loop_iteration: 0, loop_stalls: 0, loop_config: loopConfig });
    this.loopAsks.set(run.id, { next: 1, pending: new Map() });
    // A run left waiting by the previous loop (a stall, a negative evaluation) goes on.
    const fresh = this.runRepo.get(run.id)!;
    if (fresh.state === 'waiting' && isLoopWaitReason(fresh.failure_reason) && this.setState(run.id, 'waiting', 'running', null)) {
      this.ticketRepo.updateStatus(fresh.ticket_id, 'running');
    }
    await this.hcClient.sendText(gru, loopStartMessage(run.id, max, plan, instructions));
    this.agentEvent(run, 'loop.started', { max_iterations: max, plan, instructions: Boolean(instructions) });
    return this.runRepo.get(run.id)!;
  }

  /** The plans gru can carry out (docs/plans/*.md of the hub), newest first. */
  async listLoopPlans(runId: string): Promise<string[]> {
    const { run } = this.loopRun(runId);
    if (!run.container_name) return [];
    const res = await this.dockerClient.exec(run.container_name, ['sh', '-c', LOOP_PLANS_SCRIPT, 'bond-loop-plans', HUB_DIR], 'runner', 30_000);
    return res.exitCode === 0 ? sortPlans(res.stdout) : [];
  }

  /**
   * «Mensaje a gru»: the person's instruction while the loop runs. It goes to the loop log
   * (so gru keeps it across rounds) and to gru's terminal.
   */
  async messageLoop(runId: string, textIn: unknown): Promise<Run> {
    const { run } = this.loopRun(runId);
    if (run.loop_state !== 'running' && run.loop_state !== 'paused' && run.loop_state !== 'finishing') {
      throw new ValidationError('No hay un loop en marcha al que mandar instrucciones');
    }
    const text = typeof textIn === 'string' ? textIn.trim() : '';
    if (!text) throw new ValidationError('El mensaje está vacío');
    if (text.length > LOOP_TEXT_MAX) throw new ValidationError(`El mensaje pasa de ${LOOP_TEXT_MAX} caracteres`);
    const gru = await this.gruAddress(run);
    if (!gru) throw new ValidationError('gru no está en marcha: relánzalo antes de mandarle instrucciones');
    const at = new Date().toISOString();
    await this.appendLoopLog(run, loopLogMessage(at, text));
    const cfg: LoopConfig = run.loop_config ?? { plan: '', instructions: '', max_iterations: null, messages: [] };
    this.runRepo.update(run.id, { loop_config: { ...cfg, messages: [...(cfg.messages ?? []), { at, text }].slice(-50) } });
    await this.hcClient.sendText(gru, loopMessageText(run.id, text));
    this.agentEvent(run, 'loop.message', { text });
    return this.runRepo.get(run.id)!;
  }

  /** Append to the loop log in the hub (as runner). */
  private async appendLoopLog(run: Run, block: string): Promise<void> {
    const res = await this.dockerClient.injectStdin(run.container_name!, ['sh', '-c', LOOP_LOG_APPEND_SCRIPT, 'bond-loop-log', HUB_DIR, loopLogPath(run.id), run.id], block, 'runner');
    if (res.exitCode !== 0) throw new Error(`No se pudo escribir el registro del loop: ${res.stderr.trim()}`);
  }

  /** The loop's iteration limit: the one chosen at «Iniciar loop», else the ticket's. */
  private loopMax(run: Run, ticket: Ticket): number | null {
    if (run.loop_config && run.loop_config.max_iterations !== undefined) return run.loop_config.max_iterations;
    return ticket.loop?.max_iterations ?? null;
  }

  async pauseLoop(runId: string): Promise<Run> {
    const { run } = this.loopRun(runId);
    if (run.loop_state !== 'running' && run.loop_state !== 'finishing') throw new ValidationError('No hay un loop en marcha que pausar');
    this.runRepo.update(run.id, { loop_state: 'paused' });
    await this.tellGru(run, '[bond-app loop] Pausa: termina el paso en curso, no repartas más trabajo y espera.');
    this.agentEvent(run, 'loop.paused', { by: 'person' });
    return this.runRepo.get(run.id)!;
  }

  async resumeLoop(runId: string): Promise<Run> {
    const { run } = this.loopRun(runId);
    if (run.loop_state !== 'paused') throw new ValidationError('El loop no está en pausa');
    this.runRepo.update(run.id, { loop_state: 'running' });
    if (!this.loopAsks.has(run.id)) this.loopAsks.set(run.id, { next: 1, pending: new Map() });
    await this.tellGru(run, '[bond-app loop] La persona ha reanudado el loop: sigue donde lo dejaste.');
    this.agentEvent(run, 'loop.resumed', {});
    const fresh = this.runRepo.get(run.id)!;
    if (fresh.state === 'waiting' && this.setState(run.id, 'waiting', 'running', null)) this.ticketRepo.updateStatus(fresh.ticket_id, 'running');
    return this.runRepo.get(run.id)!;
  }

  /** Stop the loop (the person, or a stall): no more rounds; BOND_LOOP off; the run waits. */
  async stopLoop(runId: string, reason = 'la persona lo ha parado'): Promise<Run> {
    const { run } = this.loopRun(runId);
    if (!run.loop_state || run.loop_state === 'finished' || run.loop_state === 'stopped') throw new ValidationError('No hay un loop que parar');
    this.runRepo.update(run.id, { loop_state: 'stopped' });
    if (run.container_name) await this.dockerClient.exec(run.container_name, LOOP_ENV_OFF_COMMAND, 'runner').catch(() => undefined);
    await this.dropLoopAsks(run.id, 'El loop se ha parado: sigue sin gru y cuéntalo en tu informe.');
    await this.tellGru(run, `[bond-app loop] El loop se ha parado (${reason}): no repartas más trabajo, deja el registro del loop al día y espera a la persona.`);
    this.agentEvent(run, 'loop.stopped', { reason });
    // The person ended the loop: a wait the loop had put the run in is over (a stall sets its own after this).
    const fresh = this.runRepo.get(run.id)!;
    if (fresh.state === 'waiting' && isLoopWaitReason(fresh.failure_reason) && this.setState(run.id, 'waiting', 'running', null)) {
      this.ticketRepo.updateStatus(fresh.ticket_id, 'running');
    }
    return this.runRepo.get(run.id)!;
  }

  /** The run waits for the person, with a reason (from running; or the reason changes). */
  private loopWait(runId: string, reason: string): void {
    const run = this.runRepo.get(runId);
    if (!run) return;
    if (run.state === 'running') {
      if (this.setState(runId, 'running', 'waiting', reason)) this.ticketRepo.updateStatus(run.ticket_id, 'waiting');
    } else if (run.state === 'waiting') {
      this.runRepo.update(runId, { failure_reason: reason });
    }
  }

  /**
   * A request from the run's `bond-app ask|answer|loop` (FIFO). Returns the answer to write
   * back, or null when it comes later (a question waits for gru's answer).
   */
  async handleLoopRequest(runId: string, req: Record<string, unknown>, reply: (r: Record<string, unknown>) => Promise<void>): Promise<Record<string, unknown> | null> {
    const { run, ticket } = this.loopRun(runId);
    const state = run.loop_state ?? null;
    const active = state === 'running' || state === 'finishing';
    const agent = typeof req.agent === 'string' ? req.agent.slice(0, 64) : '';
    const text = (v: unknown) => (typeof v === 'string' ? v.trim().slice(0, LOOP_TEXT_MAX) : '');
    const max = this.loopMax(run, ticket);
    // The leader's commands: from gru (BOND_AGENT <kind>/gru), or with no identity at all.
    const isLead = !agent || agent.endsWith('/gru');
    const lead = () => (isLead ? null : { ok: false, message: 'Solo gru, el líder del loop, puede usar este comando.' });

    switch (req.cmd) {
      case 'loop-status':
        return { ok: true, message: `loop: ${state ?? 'sin iniciar'} · iteración ${run.loop_iteration ?? 0}${max === null ? ' (sin límite)' : ` de ${max}`}` };
      case 'ask': {
        if (!active) return { ok: false, message: 'No hay un loop en marcha: no hay líder al que preguntar.' };
        const question = text(req.question);
        if (!question) return { ok: false, message: 'La pregunta está vacía.' };
        const gru = await this.gruAddress(run);
        if (!gru) return { ok: false, message: 'gru no está en marcha: no hay a quién preguntar.' };
        const asks = this.loopAsks.get(run.id) ?? { next: 1, pending: new Map() };
        this.loopAsks.set(run.id, asks);
        const n = asks.next++;
        const who = agent.split('/').pop() || 'agente';
        asks.pending.set(n, { agent: who, reply });
        await this.hcClient.sendText(gru, askMessage(n, who, question));
        this.agentEvent(run, 'loop.ask', { n, agent: who, question });
        return null;
      }
      case 'answer': {
        const denied = lead();
        if (denied) return denied;
        const n = Number(req.n);
        const p = this.loopAsks.get(run.id)?.pending.get(n);
        if (!p) return { ok: false, message: `No hay ninguna pregunta #${n} pendiente.` };
        const answer = text(req.text);
        if (!answer) return { ok: false, message: 'La respuesta está vacía.' };
        this.loopAsks.get(run.id)!.pending.delete(n);
        await p.reply({ ok: true, message: answer });
        this.agentEvent(run, 'loop.answer', { n, agent: p.agent, answer });
        return { ok: true, message: `Respuesta #${n} entregada a ${p.agent}.` };
      }
      case 'loop-next': {
        const denied = lead();
        if (denied) return denied;
        if (!active) return { ok: false, message: `El loop no está en marcha (${state ?? 'sin iniciar'}).` };
        const stallLimit = this.settingsRepo.getLoopDefaults().stall_iterations;
        const round = nextRound({ iteration: run.loop_iteration ?? 0, stalls: run.loop_stalls ?? 0 }, req.progress === true, max, stallLimit);
        this.runRepo.update(run.id, { loop_iteration: round.iteration, loop_stalls: round.stalls });
        this.agentEvent(run, 'loop.iteration', { iteration: round.iteration, progress: req.progress === true, summary: text(req.summary) });
        if (round.action === 'stall') {
          const why = `${round.stalls} vueltas seguidas sin avance`;
          await this.stopLoop(run.id, why);
          this.loopWait(run.id, `Loop parado: ${why}. gru necesita a una persona.`);
          return { ok: true, message: `Loop parado: ${why}. La persona decide cómo seguir.` };
        }
        if (round.action === 'finish') {
          this.runRepo.update(run.id, { loop_state: 'finishing' });
          return { ok: true, message: `Límite de ${max} iteraciones alcanzado: escribe la evaluación en el registro del loop y termina con bond-app loop finish --result pass|fail --report <ruta>.` };
        }
        return { ok: true, message: `Vuelta ${round.iteration}${max === null ? '' : ` de ${max}`} registrada. Sigue con la siguiente.` };
      }
      case 'loop-needs-human': {
        const denied = lead();
        if (denied) return denied;
        if (!active) return { ok: false, message: `El loop no está en marcha (${state ?? 'sin iniciar'}).` };
        const why = text(req.why) || 'sin motivo';
        this.runRepo.update(run.id, { loop_state: 'paused' });
        this.loopWait(run.id, `gru necesita a una persona: ${why}`);
        this.agentEvent(run, 'loop.needs_human', { why });
        return { ok: true, message: 'Avisada la persona: espera su respuesta (el loop queda en pausa).' };
      }
      case 'loop-finish': {
        const denied = lead();
        if (denied) return denied;
        if (!active) return { ok: false, message: `El loop no está en marcha (${state ?? 'sin iniciar'}).` };
        const result = req.result === 'pass' ? 'pass' : 'fail';
        const report = text(req.report);
        this.runRepo.update(run.id, { loop_state: 'finished' });
        if (run.container_name) await this.dockerClient.exec(run.container_name, LOOP_ENV_OFF_COMMAND, 'runner').catch(() => undefined);
        await this.dropLoopAsks(run.id, 'El loop ha terminado.');
        this.agentEvent(run, 'loop.finished', { result, report, iteration: run.loop_iteration ?? 0 });
        if (result === 'pass') {
          // D5: a positive evaluation delivers as usual (verification, push, PR).
          void this.deliverRun(run.id).catch(() => {});
          return { ok: true, message: 'Evaluación positiva: bond-app entrega el run (verificación, push y PR).' };
        }
        this.loopWait(run.id, `Loop terminado con evaluación negativa: revisa ${report || 'el registro del loop'}.`);
        return { ok: true, message: 'Evaluación negativa: el run espera a la persona.' };
      }
      default:
        return { ok: false, message: `Comando de loop desconocido: ${String(req.cmd)}` };
    }
  }

  /**
   * The run's `bond-app` command (as root): the shell script (`pr`) and, for LOOP P3, the node
   * CLI it hands `ask`, `answer` and `loop` to. Installed at start, and again when a loop
   * starts on a run from before the loop existed.
   */
  async installBondAppCli(containerName: string): Promise<void> {
    await this.dockerClient.injectStdin(containerName, ['sh', '-c', 'cat > /usr/local/bin/bond-app && chmod 0755 /usr/local/bin/bond-app'], BOND_APP_SCRIPT, 'root');
    await this.dockerClient.injectStdin(
      containerName,
      ['sh', '-c', 'mkdir -p /usr/local/lib && cat > /usr/local/lib/bond-app-loop.js && chmod 0755 /usr/local/lib/bond-app-loop.js'],
      BOND_APP_LOOP_CLI,
      'root'
    );
  }

  /** A `verifying` run with no delivery in progress (e.g. after a restart): resume it. */
  private resumeStrandedDeliveries(): void {
    for (const r of this.runRepo.list({ state: 'verifying' })) {
      if (this.deliveries.has(r.id) || this.inFlightTerminations.has(r.id)) continue;
      this.deliverRun(r.id).catch(() => {});
    }
  }

  /** The delivery in progress for a run, if any (tests wait on it). */
  deliveryOf(runId: string): Promise<Run> | undefined {
    return this.deliveries.get(runId);
  }

  /**
   * P4: verify, commit, push `feat/<ticket>` and open the PR. Started when the agent exits
   * with 0 (M-3) or on request (`POST /runs/:id/deliver`, the card's «Entregar»). The run
   * is `verifying` as soon as this returns; the promise settles with the final run:
   * `pr_ready` with its PR, back to `running` after a verification failure under the
   * limit (the agent is told why), `blocked` at the limit or if the delivery fails, or
   * `failed/no_changes` when the branch has nothing to deliver.
   */
  deliverRun(runId: string): Promise<Run> {
    const existing = this.deliveries.get(runId);
    if (existing) return existing;
    const run = this.runRepo.get(runId);
    if (!run) throw new NotFoundError(`Run '${runId}' not found`);
    if (run.state !== 'running' && run.state !== 'verifying' && run.state !== 'finished') {
      throw new InvalidStateTransitionError(run.state, 'verifying');
    }
    if ((run.state === 'running' || run.state === 'finished') && !this.setState(runId, run.state, 'verifying', null)) {
      throw new InvalidStateTransitionError(this.runRepo.get(runId)?.state ?? run.state, 'verifying');
    }
    const p = this.runDelivery(runId).finally(() => this.deliveries.delete(runId));
    this.deliveries.set(runId, p);
    return p;
  }

  /**
   * D2: Retry a delivery step (push, PR) up to 3 times with growing backoff.
   * If exhausted, throws the last error so delivery blocks with the failure reason.
   */
  private async retryDeliveryStep<T>(
    stepName: string,
    run: Run,
    fn: (attempt: number) => Promise<T>,
    delays: number[] = this.config.deliveryRetryDelaysMs ?? [1000, 2000],
    shouldRetry: (err: unknown) => boolean = () => true
  ): Promise<T> {
    let attempt = 1;
    const maxAttempts = delays.length + 1;
    while (true) {
      try {
        return await fn(attempt);
      } catch (err) {
        if (attempt >= maxAttempts || !shouldRetry(err)) {
          throw err;
        }
        const delayMs = delays[attempt - 1] ?? 1000;
        this.agentEvent(run, `delivery.${stepName}_retry`, {
          attempt,
          maxAttempts,
          delayMs,
          error: String((err as Error).message || err).slice(0, 200),
        });
        if (delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
        attempt++;
      }
    }
  }

  private async runDelivery(runId: string): Promise<Run> {
    const run = this.runRepo.get(runId)!;
    const ticket = this.ticketRepo.get(run.ticket_id);
    const current = () => this.runRepo.get(runId)!;
    const stillVerifying = () => this.runRepo.get(runId)?.state === 'verifying';
    if (!ticket || !run.container_name) {
      this.setState(runId, 'verifying', 'blocked', 'delivery_failed: the run has no ticket or container');
      return current();
    }
    if (ticket.mode === 'hub') return this.runHubDelivery(runId, ticket);
    const ctr = run.container_name;
    try {
      // 1. Verification (criterion 3): every command must pass, as runner, in the clone.
      // MEDIUM-2: capture working tree before running verification commands
      let expectedTree = '';
      if (ticket.verify_commands.length > 0) {
        const treeRes = await this.dockerClient.exec(
          ctr,
          ['sh', '-c', TREE_SCRIPT, 'runner-tree', '/workspace/repo'],
          'runner',
          30_000
        );
        if (treeRes.exitCode === 0) {
          expectedTree = /tree=([0-9a-f]{40})\b/.exec(treeRes.stdout)?.[1] || '';
        }
        // M-1: Fail closed if tree capture fails with non-empty verify_commands
        if (!expectedTree) {
          this.setState(runId, 'verifying', 'blocked', `delivery_failed: working tree capture failed before verification (exit ${treeRes.exitCode}): ${treeRes.stderr || treeRes.stdout}`);
          return current();
        }
      }

      const verification: string[] = [];
      for (const cmd of ticket.verify_commands) {
        let res: { stdout: string; stderr: string; exitCode: number };
        try {
          // `timeout` inside the container too: killing the docker CLI would not stop it.
          const secs = Math.max(1, Math.floor(this.config.verifyTimeoutMs / 1000));
          res = await this.dockerClient.exec(
            ctr,
            ['timeout', '-k', '5', String(secs), 'sh', '-c', `cd /workspace/repo && ${cmd}`],
            'runner',
            this.config.verifyTimeoutMs + 15_000
          );
        } catch (err) {
          res = { stdout: '', stderr: (err as Error).message, exitCode: 124 };
        }
        if (!stillVerifying()) return current();
        if (res.exitCode !== 0) {
          return await this.verificationFailed(runId, ticket, cmd, res);
        }
        // M-3: Verify intermediate tree after each verification command to close flip-flops
        if (expectedTree) {
          const intermediateTreeRes = await this.dockerClient.exec(
            ctr,
            ['sh', '-c', TREE_SCRIPT, 'runner-tree', '/workspace/repo'],
            'runner',
            30_000
          );
          const intermediateTree = intermediateTreeRes.exitCode === 0
            ? /tree=([0-9a-f]{40})\b/.exec(intermediateTreeRes.stdout)?.[1] || ''
            : '';
          if (intermediateTree !== expectedTree) {
            return await this.verificationFailed(runId, ticket, `intermediate working tree check after '${cmd}'`, {
              stdout: intermediateTreeRes.stdout,
              stderr: `working tree changed during verification (${intermediateTree || 'capture failed'} != ${expectedTree})`,
              exitCode: COMMIT_EXIT.treeChanged,
            });
          }
        }
        verification.push(`\`${cmd}\`: OK`);
      }
      this.agentEvent(run, 'verification.passed', { commands: ticket.verify_commands.length });

      // 2. Commit what the agent left on the run's branch and bundle it.
      // The commit's author: the GitHub login (noreply address) or, on Azure Repos, the
      // account the PAT belongs to (P1, plan bond-app-azure-jira).
      const { name: authorName, email: authorEmail } = this.gitIdentityFor(ticket.repo_url);
      const commit = await this.dockerClient.exec(
        ctr,
        [
          'sh', '-c', COMMIT_SCRIPT, 'bond-commit',
          ticket.target_branch,
          `${ticket.title}\n\nbond-app run ${runId} (ticket ${ticket.id})`,
          authorName,
          authorEmail,
          '/workspace/repo',
          BUNDLE_PATH,
          expectedTree,
        ],
        'runner',
        120_000
      );
      if (!stillVerifying()) return current();
      if (commit.exitCode !== 0) {
        throw new Error(`commit failed (exit ${commit.exitCode}): ${tail(commit.stderr || commit.stdout, 5)}`);
      }
      // Only the head sha comes from the clone, and only to pin what root may push.
      const headSha = /head=([0-9a-f]{40})\b/.exec(commit.stdout)?.[1];
      if (!headSha) throw new Error('commit step gave no head sha');

      // 3. Push only the ticket's branch to the ticket's repo (criterion 2). Root decides
      // on the exact object pushed: it is the committed head, adds commits to the real base
      // from GitHub and changes nothing under .github/workflows (review HIGH-1).
      // D2: push retries up to 3 times with growing backoff; exhausted -> blocked.
      const access = this.repoAccessFor(ticket.repo_url, runId);
      const token = access.token;
      if (!token) throw access.missing();
      const shouldRetryPush = (err: unknown) => {
        const msg = String((err as Error).message || err);
        return (
          !msg.includes('nothing to deliver') &&
          !msg.includes('.github/workflows') &&
          !msg.includes('does not match the committed head') &&
          !msg.includes('not fast-forward')
        );
      };
      const pushed = await this.retryDeliveryStep(
        'push',
        run,
        () => this.pushRunBranch(runId, ticket.repo_url, ticket.target_branch, headSha, token),
        this.config.deliveryRetryDelaysMs,
        shouldRetryPush
      );
      if (pushed === 'nothing_to_deliver') {
        this.agentEvent(run, 'delivery.no_changes', { branch: ticket.target_branch });
        return await this.terminateRun(runId, 'failed', 'no_changes');
      }
      // LOW-4: record pushed branch immediately so a cancel between push and PR leaves branch linked
      this.runRepo.update(runId, {
        repo_states: {
          [ticket.repo_url]: {
            url: ticket.repo_url,
            base: ticket.base_branch,
            branch: ticket.target_branch,
            status: 'pushed',
            sha: headSha,
          },
        },
      });
      if (!stillVerifying()) return current();

      // 4. The pull request, with the ticket summary (criterion 1 & D2).
      // D2: PR retries up to 3 times with growing backoff; an existing PR is linked.
      const pr = await this.retryDeliveryStep(
        'pr',
        run,
        () => access.openPullRequest({
          head: ticket.target_branch,
          base: ticket.base_branch,
          title: ticket.title,
          body: pullRequestBody(ticket, run, verification),
        }),
        this.config.deliveryRetryDelaysMs
      );
      this.runRepo.update(runId, {
        pr_url: pr.url,
        pr_number: pr.number,
        repo_states: {
          [ticket.repo_url]: {
            url: ticket.repo_url,
            base: ticket.base_branch,
            branch: ticket.target_branch,
            status: 'pr_opened',
            sha: headSha,
            pr_url: pr.url,
            pr_number: pr.number,
          },
        },
      });
      if (!stillVerifying()) {
        // Cancelled while the PR was being opened: keep its link, but the run is over.
        this.agentEvent(run, 'delivery.pr_after_cancel', { pr_url: pr.url });
        return current();
      }
      this.eventBus.publish(runId, ticket.id, 'run.pr_opened', {
        run_id: runId,
        ticket_id: ticket.id,
        pr_url: pr.url,
        pr_number: pr.number,
        created: pr.created,
        branch: ticket.target_branch,
        timestamp: Date.now(),
      });
      this.runRepo.update(runId, {
        pr_url: pr.url,
        pr_number: pr.number,
        finished_at: new Date().toISOString(),
      });
      this.setState(runId, 'verifying', 'finished', null);
      this.ticketRepo.updateStatus(ticket.id, 'finished');
      return current();
    } catch (err) {
      if (!stillVerifying()) return current();
      const message = String((err as Error).message || err).slice(0, 300);
      this.agentEvent(run, 'delivery.failed', { error: message });
      this.setState(runId, 'verifying', 'blocked', `delivery_failed: ${message}`);
      return current();
    }
  }

  /**
   * Criterion 3: count the failure. Under the limit the run goes back to `running` and the
   * agent gets the failing command and its output; at the limit it goes to `blocked`
   * (`verification_failed`) and waits for a person's nudge.
   */
  private async verificationFailed(
    runId: string,
    ticket: Ticket,
    cmd: string,
    res: { stdout: string; stderr: string; exitCode: number }
  ): Promise<Run> {
    const run = this.runRepo.get(runId)!;
    const failures = (run.verify_failures || 0) + 1;
    const max = this.config.maxVerifyFailures;
    const output = tail(`${res.stdout}\n${res.stderr}`);
    this.agentEvent(run, 'verification.failed', { command: cmd, exit_code: res.exitCode, attempt: failures, max, output });
    if (failures >= max) {
      this.setState(runId, 'verifying', 'blocked', 'verification_failed', { verify_failures: failures });
      return this.runRepo.get(runId)!;
    }
    if (this.setState(runId, 'verifying', 'running', null, { verify_failures: failures })) {
      const message =
        `La verificación de bond-app falló (intento ${failures} de ${max}): el comando "${cmd}" salió con código ${res.exitCode}.\n` +
        `${output}\nCorrígelo en la rama ${ticket.target_branch}; cuando termines, sal para que bond-app vuelva a verificar.`;
      try {
        if (ticket.mode === 'hub') await this.messageTeam(run, ticket, message);
        else await this.notifyAgent(runId, ticket, message);
      } catch (err) {
        // Review L6: without an agent to fix it, retrying is pointless: a person decides.
        const error = String((err as Error).message || err).slice(0, 200);
        this.agentEvent(run, 'agent.notify_failed', { error });
        this.setState(runId, 'running', 'blocked', `verification_failed: the agent could not be told (${error})`);
      }
    }
    return this.runRepo.get(runId)!;
  }

  /**
   * Get a message to the run's agent: typed into its terminal if it is still alive, else
   * a new agent terminal on the run's machine with the message as its first prompt.
   */
  private async notifyAgent(runId: string, ticket: Ticket, message: string): Promise<string> {
    const run = this.runRepo.get(runId)!;
    if (!run.hc_machine) throw new Error('The run has no hc session');
    if (run.hc_terminal) {
      let state: string | null = null;
      try {
        state = (await this.hcClient.getTerminal(run.hc_terminal)).state;
      } catch {
        state = null;
      }
      if (state === 'live') {
        await this.hcClient.sendText(run.hc_terminal, message);
        return run.hc_terminal;
      }
    }
    const n = Number(/\/t(\d+)$/.exec(run.hc_terminal || '')?.[1] || '1') + 1;
    const terminal = await this.hcClient.startTerminal(
      run.hc_machine,
      await this.resolveAgentCommand(run.container_name, this.effectiveTicket(run, ticket), message),
      '/workspace/repo',
      `agent-${n}`
    );
    this.runRepo.update(runId, { hc_terminal: terminal });
    return terminal;
  }

  /**
   * Criterion 4: a person's nudge from herdr-app. It reaches the agent (typed into its
   * terminal, or a new agent terminal if it had exited) and a `blocked` run goes back to
   * `running` with its failure count reset. A `running` run just gets the message.
   */
  async nudgeRun(runId: string, message: string): Promise<Run> {
    const run = this.runRepo.get(runId);
    if (!run) throw new NotFoundError(`Run '${runId}' not found`);
    const text = typeof message === 'string' ? message.trim() : '';
    if (!text || text.length > 4000) throw new ValidationError("'message' must be 1 to 4000 characters");
    if (this.deliveries.has(runId)) {
      throw new ValidationError('The run is being verified or delivered: wait for it to finish before nudging');
    }
    if (run.state !== 'blocked' && run.state !== 'running' && run.state !== 'waiting') {
      throw new ValidationError(`Only a blocked or running run can be nudged (this one is '${run.state}')`);
    }
    const ticket = this.ticketRepo.get(run.ticket_id);
    if (!ticket) throw new NotFoundError(`Ticket '${run.ticket_id}' not found`);
    if (ticket.mode === 'hub') return this.nudgeTeam(run, ticket, text);
    const terminal = await this.notifyAgent(runId, ticket, text);
    this.agentEvent(run, 'nudge', { terminal, message: text, from_state: run.state });
    if (run.state === 'blocked' || run.state === 'waiting') {
      this.setState(runId, run.state, 'running', null, { verify_failures: 0 });
      this.ticketRepo.updateStatus(ticket.id, 'running');
    }
    return this.runRepo.get(runId)!;
  }

  /** Issue #3: the ticket as this run sees it (a relaunch may have changed agent and model). */
  effectiveTicket(run: Run, ticket: Ticket): Ticket {
    if (!run.agent_override || !isValidAgent(run.agent_override)) return ticket;
    return { ...ticket, agent: run.agent_override, model: run.model_override ?? undefined };
  }

  /** Issue #3: which run terminal `name` is, its agent kind, cwd and leader. */
  private async relaunchTarget(runId: string, name: string) {
    const run = this.runRepo.get(runId);
    if (!run) throw new NotFoundError(`Run '${runId}' not found`);
    const ticket = this.ticketRepo.get(run.ticket_id);
    if (!ticket) throw new NotFoundError(`Ticket '${run.ticket_id}' not found`);
    if (!['running', 'waiting', 'blocked'].includes(run.state)) {
      throw new ValidationError(`Only a running, waiting or blocked run can relaunch an agent (this one is '${run.state}')`);
    }
    if (this.deliveries.has(runId)) throw new ValidationError('The run is being verified or delivered: wait for it to finish');
    if (!run.hc_machine || !run.container_name) throw new ValidationError('The run has no container or hc session');
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(name)) throw new ValidationError(`Invalid agent name '${name}'`);
    const terms = (await this.hcClient.getMachineTerminals(run.hc_machine, { all: true })).filter((t) => t.name === name);
    const term = terms.find((t) => t.state === 'live') ?? terms.at(-1);
    if (!term?.address) throw new NotFoundError(`No agent '${name}' in this run`);
    let argv: string[] | undefined;
    try {
      argv = (await this.hcClient.getTerminal(term.address)).argv;
    } catch {
      argv = undefined;
    }
    const eff = this.effectiveTicket(run, ticket);
    const fromKind = agentKindOfArgv(argv) ?? (name === 'gru' ? eff.agent : 'pi');
    const cwd = term.cwd || (ticket.mode === 'hub' ? HUB_DIR : '/workspace/repo');
    const leader = ticket.mode === 'hub' && name !== 'gru' ? 'gru' : null;
    return { run, ticket, term: { ...term, address: term.address }, fromKind, cwd, leader, container: run.container_name, machine: run.hc_machine };
  }

  /** Issue #3: the agents a run can relaunch with (in its image and with credentials). */
  async relaunchOptions(runId: string, name: string): Promise<{
    name: string;
    from: string;
    cwd: string;
    agents: Array<{ agent: string; available: boolean; reason?: string; cooldown?: { until: string; reason: string; resets: string | null; runId: string } | null }>;
    default_model: string | null;
  }> {
    const t = await this.relaunchTarget(runId, name);
    let installed: string[] | null = null;
    try {
      const res = await this.dockerClient.exec(t.container, ['cat', '/opt/runner-agents']);
      if (res.exitCode === 0) installed = parseRunnerManifest(res.stdout);
    } catch {
      installed = null;
    }
    const cooldowns = this.getAgentBudgetCooldowns();
    const agents = SUPPORTED_AGENTS.map((agent) => {
      if (installed && !installed.includes(agent)) return { agent, available: false, reason: 'no está en la imagen del run' };
      if (!this.settingsRepo.getCredential(agent)) return { agent, available: false, reason: 'sin credenciales: configúralo en Ajustes' };
      return { agent, available: true, cooldown: cooldowns[agent] ?? null };
    });
    return { name, from: t.fromKind, cwd: t.cwd, agents, default_model: this.settingsRepo?.getSetupSelection?.()?.default_model ?? null };
  }

  /** The run's secrets that must never reach a handoff. */
  private runSecrets(ticket: Ticket, runId: string): string[] {
    const urls = [ticket.repo_url, ticket.hub_url, ...(ticket.repos ?? []).map((r) => r.url)].filter((u): u is string => Boolean(u));
    const out = new Set<string>();
    for (const url of urls) {
      try {
        const token = this.repoAccessFor(url, runId).token;
        if (token) out.add(token);
      } catch {
        /* no access configured */
      }
    }
    const gh = this.settingsRepo.getGitHubToken();
    if (gh) out.add(gh);
    return [...out];
  }

  /** Issue #3: the handoff for relaunching `name` (preview for the dialog, or the real one). */
  async relaunchHandoff(runId: string, name: string, toKind: string, reason: string): Promise<string> {
    const t = await this.relaunchTarget(runId, name);
    const base = t.ticket.mode === 'hub' ? t.ticket.hub_base || 'main' : t.ticket.base_branch || 'main';
    let raw = '';
    try {
      const res = await this.dockerClient.exec(t.container, ['sh', '-c', HANDOFF_GATHER_SCRIPT, 'bond-handoff', t.cwd, t.fromKind, base], 'runner', 60_000);
      raw = res.stdout;
    } catch {
      raw = '';
    }
    const gather = parseGather(raw);
    const text = buildHandoff({
      ticketTitle: t.ticket.title,
      task: t.ticket.story || t.ticket.prompt || '',
      agentName: name,
      fromKind: t.fromKind,
      toKind,
      reason,
      cwd: t.cwd,
      leader: t.leader,
      gather,
      decisions: decisionsBy(gather.decisions, name, t.run.started_at ?? t.run.created_at),
    });
    return redactSecrets(text, this.runSecrets(t.ticket, runId));
  }

  /**
   * Issue #3 «Relanzar con resumen»: replace a run's agent (gru or a team member) with a new
   * one, of the same kind or another, that starts from a handoff. The stuck agent is never
   * asked for anything: its session files, git and the run's decisions make the handoff, and it
   * is ended from outside (`hc kill`), so a Claude at its usage limit or a pi with a full
   * context can be replaced. The new agent keeps the name, folder and labels.
   */
  async relaunchAgent(
    runId: string,
    name: string,
    body: { agent?: unknown; model?: unknown; reason?: unknown; handoff?: unknown }
  ): Promise<Run> {
    const toKind = typeof body.agent === 'string' ? body.agent : '';
    if (!isValidAgent(toKind)) throw new ValidationError(`Unsupported agent '${toKind}'`);
    const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 200) : 'relanzado a mano';
    const model = toKind === 'pi' && typeof body.model === 'string' && body.model.trim() ? body.model.trim() : null;
    if (model && !/^[A-Za-z0-9_.:/@+-]{1,200}$/.test(model)) throw new ValidationError(`Invalid model '${model}'`);
    if (body.handoff !== undefined && (typeof body.handoff !== 'string' || body.handoff.length > 60_000)) {
      throw new ValidationError("'handoff' must be text up to 60000 characters");
    }
    if (this.relaunching.has(runId)) throw new ValidationError('An agent of this run is already being relaunched');
    this.relaunching.add(runId);
    try {
      const options = await this.relaunchOptions(runId, name);
      const choice = options.agents.find((a) => a.agent === toKind);
      if (!choice?.available) throw new ValidationError(`Cannot relaunch with ${toKind}: ${choice?.reason ?? 'not available'}`);
      const t = await this.relaunchTarget(runId, name);
      // Relaunching pi as pi without a model keeps the ticket's.
      const runModel = model ?? (toKind === 'pi' && t.ticket.agent === 'pi' ? t.ticket.model ?? null : null);
      const handoff = typeof body.handoff === 'string'
        ? redactSecrets(body.handoff, this.runSecrets(t.ticket, runId))
        : await this.relaunchHandoff(runId, name, toKind, reason);
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const handoffPath = `/home/runner/.bond/handoff/${stamp}-${name}.md`;
      const wrote = await this.dockerClient.injectStdin(
        t.container,
        ['sh', '-c', 'umask 077; mkdir -p "$(dirname "$1")" && cat > "$1"', '--', handoffPath],
        handoff,
        'runner'
      );
      if (wrote.exitCode !== 0) throw new Error(`Could not write the handoff: ${wrote.stderr.trim()}`);
      // The new agent's credentials (and pi's compaction tuning) in this container.
      await this.injectCredentials(t.container, [toKind]);
      if (toKind === 'pi') await this.startHeadroomForPi(t.container, t.ticket);
      await this.hcClient.killTerminal(t.term.address);

      const prompt = `Retomas el trabajo de ${name}: lee el traspaso en ${handoffPath} antes de nada y continúa desde ahí.`;
      const inner = this.bareAgentCommand({ ...t.ticket, agent: toKind, model: runModel ?? undefined }, [prompt]);
      const hubEnv = t.ticket.mode === 'hub' ? 'export BOND_TEAM_ENGINE=hc BOND_TEAM_NO_TABLE=1 && ' : '';
      const argv = [
        'sh', '-c', `cd "$1" && export BOND_AGENT="$2" && shift 2 && ${hubEnv}exec "$@"`,
        'bond-relaunch', t.cwd, `${toKind}/${name}`, ...inner,
      ];
      const labels = Object.fromEntries(
        Object.entries(t.term.labels ?? {}).filter(([k]) => k.startsWith('bond.') || k === 'herdr.space' || k === 'herdr.tab' || k === 'role')
      );
      const address = await this.hcClient.startTerminal(t.machine, argv, t.cwd, name, labels);

      this.stuckByRun.delete(runId);
      if (t.run.resume_at) this.runRepo.update(runId, { resume_at: null, resume_agent: null });
      const isMain = name === 'gru' || t.run.hc_terminal === t.term.address;
      if (isMain) this.runRepo.update(runId, { hc_terminal: address, agent_override: toKind, model_override: runModel });
      this.agentEvent(t.run, 'agent.relaunched', { name, from: t.fromKind, to: toKind, model: runModel, reason, handoff: handoffPath, terminal: address });
      const fresh = this.runRepo.get(runId)!;
      if (fresh.state === 'waiting' || fresh.state === 'blocked') {
        this.setState(runId, fresh.state, 'running', null, { verify_failures: 0 });
        this.ticketRepo.updateStatus(t.ticket.id, 'running');
      }
      return this.runRepo.get(runId)!;
    } finally {
      this.relaunching.delete(runId);
    }
  }

  /**
   * Plan 2026-11-30 P3: non-blocking check of whether a live run's container uses a different
   * image than `this.config.runnerImage`. Returns the cached value immediately and refreshes
   * in the background when stale.
   */
  isRunImageOutdated(run: Run): boolean {
    if (!run.container_name || !['running', 'waiting', 'blocked'].includes(run.state)) return false;
    const cached = this.imageOutdatedCache.get(run.id);
    const now = Date.now();
    const fresh = cached && cached.containerId === (run.container_id || '') && cached.image === this.config.runnerImage && now - cached.at < 30_000;
    if (!fresh && !this.imageOutdatedInFlight.has(run.id)) {
      this.imageOutdatedInFlight.add(run.id);
      void this.refreshImageOutdated(run).finally(() => this.imageOutdatedInFlight.delete(run.id));
    }
    return cached?.containerId === (run.container_id || '') && cached?.image === this.config.runnerImage ? cached.outdated : false;
  }

  annotateRun(run: Run): Run & { image_outdated?: boolean } {
    return this.isRunImageOutdated(run) ? { ...run, image_outdated: true } : run;
  }

  private async refreshImageOutdated(run: Run): Promise<void> {
    if (!run.container_name) return;
    try {
      const targetImage = this.config.runnerImage;
      const [ctr, targetId] = await Promise.all([
        this.dockerClient.inspectContainer(run.container_name),
        typeof this.dockerClient.inspectImageId === 'function' ? this.dockerClient.inspectImageId(targetImage) : Promise.resolve(null),
      ]);
      const ctrImageId = typeof ctr?.Image === 'string' ? ctr.Image : null;
      const outdated = Boolean(ctrImageId && targetId && ctrImageId !== targetId);
      this.imageOutdatedCache.set(run.id, {
        at: Date.now(),
        containerId: run.container_id || '',
        image: targetImage,
        outdated,
      });
    } catch {
      // Non-blocking: leave cache untouched if Docker is unavailable.
    }
  }

  /**
   * Plan 2026-11-30 P1: replace a waiting/blocked run's container with a fresh one running
   * `this.config.runnerImage`, preserving `/workspace` and agent sessions with rollback on failure.
   */
  async upgradeRunContainer(
    runId: string,
    options: { host_browser?: unknown; compress_context?: unknown; docker?: unknown; apply_defaults?: unknown } = {}
  ): Promise<Run> {
    if (this.upgrading.has(runId)) {
      throw new ValidationError('Run container upgrade is already in progress');
    }
    if (this.deliveries.has(runId) || this.relaunching.has(runId) || this.approving.has(runId)) {
      throw new ValidationError('Cannot upgrade container while delivery, relaunch, or hub approval is in progress');
    }
    for (const k of ['host_browser', 'compress_context', 'docker', 'apply_defaults'] as const) {
      if (options[k] !== undefined && typeof options[k] !== 'boolean') {
        throw new ValidationError(`Field '${k}' must be a boolean`);
      }
    }
    const run = this.runRepo.get(runId);
    if (!run) throw new NotFoundError(`Run '${runId}' not found`);
    if (run.state !== 'waiting' && run.state !== 'blocked') {
      throw new ValidationError(`Only a waiting or blocked run can upgrade its container (this one is '${run.state}')`);
    }
    if (!run.container_name) {
      throw new ValidationError(`Run '${runId}' has no container to upgrade`);
    }
    const baseTicket = this.ticketRepo.get(run.ticket_id);
    if (!baseTicket) throw new NotFoundError(`Ticket '${run.ticket_id}' not found`);

    const imgInfo = await this.dockerClient.inspectRunnerImage(this.config.runnerImage);
    if (!imgInfo.present) {
      throw new ValidationError(`Runner image '${this.config.runnerImage}' is not built locally`);
    }

    const applyDefaults = options.apply_defaults === true;
    const isHub = baseTicket.mode === 'hub';
    const leadKindPreview = run.agent_override || baseTicket.agent || 'pi';
    const hasDockerTool = Boolean(imgInfo.tools?.includes('docker'));
    const hasPiHeadroom = leadKindPreview === 'pi' && this.headroomPiStatus().providers.length > 0;

    const nextHostBrowser =
      typeof options.host_browser === 'boolean'
        ? options.host_browser
        : Boolean(baseTicket.host_browser || (applyDefaults && isHub));
    const nextDocker =
      typeof options.docker === 'boolean'
        ? options.docker
        : Boolean(baseTicket.docker || (applyDefaults && isHub && hasDockerTool));
    const nextCompressContext =
      typeof options.compress_context === 'boolean'
        ? options.compress_context && hasPiHeadroom
        : Boolean((baseTicket.compress_context || (applyDefaults && isHub)) && hasPiHeadroom);

    const ticketUpdates: { host_browser?: boolean; docker?: boolean; compress_context?: boolean } = {};
    if (nextHostBrowser !== Boolean(baseTicket.host_browser)) ticketUpdates.host_browser = nextHostBrowser;
    if (nextDocker !== Boolean(baseTicket.docker)) ticketUpdates.docker = nextDocker;
    if (nextCompressContext !== Boolean(baseTicket.compress_context)) ticketUpdates.compress_context = nextCompressContext;
    const ticket: Ticket = { ...baseTicket, ...ticketUpdates };

    this.upgrading.add(runId);
    let newContainer: Awaited<ReturnType<DockerClient['createAndStartContainer']>> | null = null;
    let newHcMachine: string | null = null;
    let oldStopped = false;
    const oldContainer = run.container_name;
    try {
      const oldHcMachine = run.hc_machine || machineNameForRun(run.id);
      const oldInspect = await this.dockerClient.inspectContainer(oldContainer);
      const oldNetKeys = Object.keys(((oldInspect?.NetworkSettings as Record<string, unknown> | undefined)?.Networks as Record<string, unknown> | undefined) ?? {});
      const oldNetwork = oldNetKeys[0] || `bond-net-${run.id}`;
      const volName = workspaceVolumeName(run.id);
      const mounts = Array.isArray(oldInspect?.Mounts) ? (oldInspect.Mounts as Array<{ Type?: string; Name?: string }>) : [];
      const hasWorkspaceVolume = mounts.some((m) => m?.Type === 'volume' && m?.Name === volName);

      const isHubPreTeam = ticket.mode === 'hub' && run.state === 'blocked' && run.failure_reason === 'hub_incomplete';
      const leadKind = run.agent_override || ticket.agent || 'pi';
      const leadModel = run.model_override ?? (leadKind === 'pi' ? ticket.model ?? undefined : undefined);

      let handoffText = '';
      if (!isHubPreTeam) {
        const name = ticket.mode === 'hub' ? 'gru' : leadKind;
        try {
          handoffText = await this.relaunchHandoff(runId, name, leadKind, 'actualización de imagen del contenedor');
        } catch {
          handoffText = 'El contenedor del run se ha actualizado a la nueva imagen manteniendo /workspace y las sesiones. Revisa el estado actual en el workspace y continúa.';
        }
      }

      const sessionPaths = [
        '/home/runner/.pi/agent/sessions',
        '/home/runner/.claude/projects',
        '/home/runner/.codex/sessions',
        '/home/runner/.copilot',
      ];
      const bufferedSessions: Array<{ path: string; data: Buffer }> = [];
      if (hasWorkspaceVolume) {
        if (typeof this.dockerClient.readArchive === 'function') {
          for (const sp of sessionPaths) {
            const buf = await this.dockerClient.readArchive(oldContainer, sp);
            if (buf) bufferedSessions.push({ path: sp, data: buf });
          }
        }
        await this.dockerClient.stopContainer(oldContainer);
        oldStopped = true;
      }

      const stamp = Date.now().toString(36).slice(-5);
      const networkName = await this.dockerClient.createNetwork(run.id, this.config.instanceId, `bond-net-${run.id}-${stamp}`);
      const extraMounts: string[] = [];
      if (ticket.host_browser === true) {
        extraMounts.push(`${this.hostBrowser.prepareRunDownloads(run.id)}:/home/runner/descargas:ro`);
        extraMounts.push(`${this.hostBrowser.prepareRunCaptures(run.id)}:/home/runner/capturas:ro`);
      }
      newContainer = await this.dockerClient.createAndStartContainer({
        runId: run.id,
        ticketId: ticket.id,
        instanceId: this.config.instanceId,
        containerName: `bond-app-${run.id}-${stamp}`,
        image: this.config.runnerImage,
        network: networkName,
        cpus: this.config.cpus,
        memory: ticketMemory(ticket, this.config.memory),
        pidsLimit: this.config.pidsLimit,
        docker: ticket.docker === true,
        extraMounts,
        ...(hasWorkspaceVolume ? { workspaceVolume: volName } : {}),
      });

      const healthy = await this.dockerClient.waitForHealthy(newContainer.containerName);
      if (!healthy) {
        throw new Error(`Upgraded container '${newContainer.containerName}' failed healthcheck`);
      }

      if (hasWorkspaceVolume) {
        if (typeof this.dockerClient.writeArchive === 'function') {
          for (const s of bufferedSessions) {
            await this.dockerClient.writeArchive(newContainer.containerName, s.path, s.data);
          }
        }
      } else {
        await this.dockerClient.copyPathBetweenContainers(oldContainer, '/workspace', newContainer.containerName, '/workspace');
        for (const sessionDir of sessionPaths) {
          await this.dockerClient.copyPathBetweenContainers(oldContainer, sessionDir, newContainer.containerName, sessionDir, { optional: true });
        }
      }

      const shortRun = run.id.replace(/^run-/i, '').replace(/[^a-z0-9]/gi, '').toLowerCase().slice(-18);
      newHcMachine = `bu-${shortRun}-${stamp}`;
      await this.prepareAgentEnv(newContainer.containerName, '/home/runner', !isHubPreTeam);
      await this.hcClient.addMachine(newHcMachine, newContainer.containerName);

      if (isHubPreTeam) {
        const session = new HubSession(this.dockerClient, newContainer.containerName);
        await session.prepare(this.settingsRepo.getGitHubSummary().login);
        await this.dockerClient.exec(newContainer.containerName, ['sh', '-c', `cd ${HUB_DIR} && bond sync`], 'runner', 60_000);
        this.hostBrowser.detach(run.id);
        this.runRepo.update(run.id, {
          container_id: newContainer.containerId,
          container_name: newContainer.containerName,
          hc_machine: newHcMachine,
          hc_terminal: null,
        });
      } else {
        const handoffStamp = new Date().toISOString().replace(/[:.]/g, '-');
        const handoffPath = `/home/runner/.bond/handoff/${handoffStamp}-upgrade.md`;
        const wrote = await this.dockerClient.injectStdin(
          newContainer.containerName,
          ['sh', '-c', 'umask 077; mkdir -p "$(dirname "$1")" && cat > "$1"', '--', handoffPath],
          handoffText,
          'runner'
        );
        if (wrote.exitCode !== 0) throw new Error(`Could not write upgrade handoff: ${wrote.stderr.trim()}`);

        await this.injectCredentials(newContainer.containerName, this.allConfiguredAgents());
        await this.startHeadroomForPi(newContainer.containerName, ticket);
        await this.injectAzureLogin(newContainer.containerName, ticket);
        if (ticket.host_browser === true) {
          this.hostBrowser.detach(run.id);
          await this.injectHostBrowser(newContainer.containerName, ticket, run.id);
        }
        await this.injectArtifactsSkill(newContainer.containerName);

        const prompt = `El contenedor del run se actualizó a la nueva imagen. Lee el traspaso en ${handoffPath} y continúa desde ahí.`;
        const inner = this.bareAgentCommand({ ...ticket, agent: leadKind, model: leadModel }, [prompt]);
        let newHcTerminal: string;

        if (ticket.mode === 'hub') {
          const analysis = run.hub_analysis;
          const repos = analysis
            ? [{ dir: HUB_DIR, base: ticket.hub_base || 'main' }, ...analysis.repos.map((r) => ({ dir: `${HUB_DIR}/${r.path}`, base: r.base }))]
            : [{ dir: HUB_DIR, base: ticket.hub_base || 'main' }];
          await this.prepareGit(newContainer.containerName, ticket, { repos, withCredentials: true, runId: run.id });
          const session = new HubSession(this.dockerClient, newContainer.containerName, this.hcClient, newHcMachine);
          await session.prepare(this.settingsRepo.getGitHubSummary().login);
          await this.dockerClient.exec(newContainer.containerName, ['sh', '-c', `cd ${HUB_DIR} && bond sync`], 'runner', 60_000);
          const argv = [
            'sh', '-c', 'cd "$1" && export BOND_AGENT="$2" && shift 2 && export BOND_TEAM_ENGINE=hc BOND_TEAM_NO_TABLE=1 && exec "$@"',
            'bond-upgrade', HUB_DIR, `${leadKind}/gru`, ...inner,
          ];
          newHcTerminal = await this.hcClient.startTerminal(newHcMachine, argv, HUB_DIR, 'gru', {
            'bond.run': run.id,
            'bond.branch': ticket.target_branch,
            role: 'orchestrator',
          });
        } else {
          await this.prepareGit(newContainer.containerName, ticket, {
            repos: [{ dir: '/workspace/repo', base: ticket.base_branch || 'main' }],
            withCredentials: true,
            runId: run.id,
          });
          await this.syncBondRepo(newContainer.containerName, ticket, run.id);
          const argv = [
            'sh', '-c', 'cd "$1" && export BOND_AGENT="$2" && shift 2 && exec "$@"',
            'bond-upgrade', '/workspace/repo', `${leadKind}/agent`, ...inner,
          ];
          newHcTerminal = await this.hcClient.startTerminal(newHcMachine, argv, '/workspace/repo');
        }
        await this.hcClient.assertTerminalAlive(newHcTerminal);

        this.runRepo.update(run.id, {
          container_id: newContainer.containerId,
          container_name: newContainer.containerName,
          hc_machine: newHcMachine,
          hc_terminal: newHcTerminal,
          state: 'running',
          failure_reason: null,
          resume_at: null,
          resume_agent: null,
          verify_failures: 0,
        });
        this.ticketRepo.updateStatus(ticket.id, 'running');
      }

      this.stuckByRun.delete(runId);
      if (Object.keys(ticketUpdates).length > 0) {
        this.ticketRepo.update(ticket.id, ticketUpdates);
      }
      this.imageOutdatedCache.set(runId, {
        at: Date.now(),
        containerId: newContainer.containerId,
        image: this.config.runnerImage,
        outdated: false,
      });
      const updated = this.runRepo.get(runId)!;
      this.agentEvent(updated, 'run.container_upgraded', {
        from_container: oldContainer,
        to_container: newContainer.containerName,
        image: this.config.runnerImage,
      });

      // Best-effort cleanup of the old container, network, and hc machine after SQLite commit.
      try { await this.hcClient.removeMachine(oldHcMachine); } catch { /* ignore */ }
      try { await this.dockerClient.stopAndRemoveContainer(oldContainer, oldNetwork); } catch { /* ignore */ }

      return updated;
    } catch (err) {
      if (newHcMachine) {
        try { await this.hcClient.removeMachine(newHcMachine); } catch { /* ignore */ }
      }
      if (newContainer) {
        try { await this.dockerClient.stopAndRemoveContainer(newContainer.containerName, newContainer.networkName); } catch { /* ignore */ }
      }
      if (oldStopped) {
        try { await this.dockerClient.startContainer(oldContainer); } catch { /* ignore */ }
      }
      throw err;
    } finally {
      this.upgrading.delete(runId);
    }
  }

  /**
   * P7: mark a running or waiting run as finished (keeping container and session alive).
   * Called by the user via the card action «Terminado» or POST /api/v1/runs/:id/finish.
   */
  async finishRun(runId: string): Promise<Run> {
    const run = this.runRepo.get(runId);
    if (!run) throw new ValidationError(`Run '${runId}' not found`);
    if (run.state !== 'running' && run.state !== 'waiting') {
      throw new ValidationError(`Only a running or waiting run can be marked finished (this one is '${run.state}')`);
    }
    if (this.deliveries.has(runId)) {
      throw new ValidationError('The run is being verified or delivered: wait for it to finish before marking finished');
    }
    const finishedAt = new Date().toISOString();
    if (!this.setState(runId, run.state, 'finished', null, { finished_at: finishedAt })) {
      throw new ValidationError(`Run state changed concurrently (now '${this.runRepo.get(runId)?.state}')`);
    }
    this.ticketRepo.updateStatus(run.ticket_id, 'finished');
    const updated = this.runRepo.get(runId)!;
    this.agentEvent(updated, 'agent.finished', { manual: true });
    await this.syncAgyTokenFromContainer(updated);
    return updated;
  }

  /**
   * P2: After agy run finishes, re-read token from container and sync to dataDir if changed.
   * Best-effort: catches and ignores all errors.
   */
  private async syncAgyTokenFromContainer(run: Run): Promise<void> {
    try {
      const ticket = this.ticketRepo.get(run.ticket_id);
      if (!ticket) return;
      const isAgy =
        ticket.agent === 'agy' ||
        (ticket.repos && ticket.repos.some((r: any) => teamAgentFor(ticket, r.name) === 'agy'));
      if (!isAgy || !run.container_name) return;

      const containerTokenPath = this.getAgentConfigPath('agy');
      const execRes = await this.dockerClient.exec(run.container_name, ['cat', containerTokenPath], 'runner');
      if (execRes.exitCode !== 0 || !execRes.stdout.trim()) return;

      const newContent = execRes.stdout.trim();
      try {
        JSON.parse(newContent);
      } catch {
        return;
      }

      const currentCred = this.settingsRepo.getCredential('agy');
      if (!currentCred || currentCred.config_json.trim() !== newContent) {
        this.settingsRepo.setCredential('agy', newContent);
      }
    } catch {
      // Best-effort without propagating errors
    }
  }

  /**
   * P2: Build the orchestrator / leader row for a run, used in getRunTeamStatus.
   * Guarantees that any run (hub or single, running or waiting or queued,
   * modern or legacy bare agent) returns an orchestrator row.
   */
  private async buildOrchestratorRow(
    run: Run,
    ticket: Ticket | null,
    terminalInfo?: HcTerminalDetails | null
  ): Promise<TeamStatusRow> {
    const isHub = ticket?.mode === 'hub';
    const agentKind = ticket?.agent || 'pi';

    let t = terminalInfo ?? null;
    if (!t && run.hc_terminal) {
      try {
        t = await this.hcClient.getTerminal(run.hc_terminal);
      } catch {}
    }
    if (!t && run.hc_machine) {
      try {
        const terminals = await this.hcClient.getMachineTerminals(run.hc_machine);
        t =
          terminals.find(
            (x) =>
              x.name === 'hub leader' ||
              x.name === 'orquestador' ||
              x.address?.endsWith('/t1')
          ) ||
          terminals[0] ||
          null;
      } catch {}
    }

    const isGenericAgent = (name?: string) => !name || name === 'agent' || name === 'gru' || /^t\d+$/.test(name);

    let listedAgent: string | undefined;
    if (isGenericAgent(t?.agent) && (run.hc_machine || run.hc_terminal || t?.address)) {
      try {
        const listed = await this.hcClient.listTerminals(run.hc_machine || undefined);
        const match = listed.find(
          (x) => x.address === (t?.address || run.hc_terminal) || x.address?.endsWith('/t1')
        );
        if (match?.agent && !isGenericAgent(match.agent)) {
          listedAgent = match.agent;
        }
      } catch {}
    }

    if (t && listedAgent && isGenericAgent(t.agent)) {
      t.agent = listedAgent;
    }

    const detectedAgent =
      t?.agent && !isGenericAgent(t.agent)
        ? t.agent
        : listedAgent && !isGenericAgent(listedAgent)
        ? listedAgent
        : ticket?.agent || 'pi';
    const agentName = isHub ? 'hub leader' : detectedAgent;
    const pane =
      t?.address ||
      run.hc_terminal ||
      (run.hc_machine ? `${run.hc_machine}/t1` : undefined);

    let state = 'trabajando';
    let status = 'working';
    let question: string | undefined = undefined;

    if (run.state === 'queued' || run.state === 'ready') {
      state = 'arrancando';
      status = 'arrancando';
    } else if (run.state === 'waiting') {
      state = 'bloqueado';
      status = 'en espera';
      question = run.failure_reason || (agentName ? `Esperando respuesta: ${agentName}` : undefined);
    } else if (t) {
      const isWaiting =
        t.status === 'blocked' ||
        ((t.status === 'idle' || t.status === 'done') && (t.turn ?? 0) > 0);

      if (isWaiting) {
        state = 'bloqueado';
        status = 'en espera';
        question = run.failure_reason || (agentName ? `Esperando respuesta: ${agentName}` : undefined);
      } else if (t.status === 'working') {
        state = 'trabajando';
        status = 'working';
      } else if (t.status === 'idle') {
        state = 'idle';
        status = 'idle';
      } else if (t.status === 'live') {
        state = 'live';
        status = 'live';
      } else if (t.status) {
        state = t.status;
        status = t.status;
      } else if (t.state === 'live') {
        // Live terminal without agent status hook (e.g. p6 with bond tui, or bare pi)
        state = 'live';
        status = 'live';
      } else {
        state = 'sin estado';
        status = 'sin estado';
      }
    } else {
      if (run.state === 'running') {
        state = 'arrancando';
        status = 'arrancando';
      } else if (run.state === 'finished') {
        state = 'lista';
        status = 'finished';
      } else if (run.state === 'failed') {
        state = 'bloqueado';
        status = 'failed';
      } else {
        state = 'sin estado';
        status = 'sin estado';
      }
    }

    return {
      branch: ticket?.target_branch || '',
      path: isHub ? '/workspace/hub' : '/workspace/repo',
      repo: 'orquestador',
      state,
      ahead: 0,
      files: [],
      dirty: 0,
      integrated: false,
      agent: {
        name: agentName,
        kind: agentKind,
        status,
        question,
        pane,
        terminal: pane,
      },
    };
  }

  /**
   * P7 (criterion 8 & Ampliación) & P2: get the team status for a run.
   * For hub runs, includes the hub orchestrator agent (pi in hub root) at the top,
   * labelled as «hub leader» (orquestador), merged with repo agents from `bond team status --json`.
   * For single runs, returns the orchestrator agent row.
   */
  async getRunTeamStatus(runId: string): Promise<TeamStatusRow[]> {
    const run = this.runRepo.get(runId);
    if (!run) throw new ValidationError(`Run '${runId}' not found`);

    const ticket = this.ticketRepo.get(run.ticket_id);
    const isHub = ticket?.mode === 'hub';

    if (!run.container_name) {
      return [await this.buildOrchestratorRow(run, ticket)];
    }

    // P9: HC engine - get status directly from hc, NO docker exec
    if (ticket?.team_engine !== 'herdr') {
      if (isHub) {
        try {
          const machine = run.hc_machine || machineNameForRun(run.id);
          const terminals = await this.hcClient.getMachineTerminals(machine);

          const isLeader = isLeaderTerminal;

          const rows: TeamStatusRow[] = [];
          const leader = terminals.find(isLeader);
          if (leader) {
            rows.push(await this.buildOrchestratorRow(run, ticket, leader));
          }

          const repoRows: TeamStatusRow[] = terminals
            .filter((t) => !isLeader(t))
            .map((t) => {
              const repoName = t.labels?.['bond.repo']?.replace(/^repos\//, '') || t.name || 'agente';
              const branch = t.labels?.['bond.branch'] || ticket?.target_branch || '';
              let state = 'trabajando';
              if (t.status === 'blocked') state = 'bloqueado';
              else if ((t.status === 'idle' || t.status === 'done') && (t.turn ?? 0) > 0) state = 'lista';
              else if (t.status === 'working') state = 'trabajando';
              return {
                branch,
                path: t.cwd || '',
                repo: repoName,
                state,
                ahead: 0,
                files: [],
                dirty: 0,
                integrated: false,
                agent: {
                  name: t.name || repoName,
                  kind: t.agent || ticket?.agent || 'pi',
                  status: t.status || 'unknown',
                  pane: t.address,
                  terminal: t.address,
                },
              };
            });

          return [...rows, ...repoRows];
        } catch {
          return [await this.buildOrchestratorRow(run, ticket)];
        }
      } else {
        return [await this.buildOrchestratorRow(run, ticket)];
      }
    }

    try {
      const teamStatusPromise = this.dockerClient
        .exec(
          run.container_name,
          ['sh', '-c', 'cd /workspace/hub && exec bond team status --json </dev/null'],
          'runner',
          15_000
        )
        .catch(() => ({ stdout: '[]', stderr: '', exitCode: 1 }));

      const agentListPromise = isHub
        ? this.dockerClient
            .exec(run.container_name, ['herdr', 'agent', 'list'], 'runner', 15_000)
            .catch(() => ({ stdout: '{}', stderr: '', exitCode: 1 }))
        : Promise.resolve(null);

      const [teamRes, agentRes] = await Promise.all([teamStatusPromise, agentListPromise]);

      let rows: TeamStatusRow[] = [];
      if (teamRes.exitCode === 0) {
        try {
          const parsed = JSON.parse(teamRes.stdout);
          if (Array.isArray(parsed)) rows = parsed as TeamStatusRow[];
        } catch {}
      }

      if (isHub) {
        const isLeader = isLeaderHerdrAgent;

        let leaderAgent: any = null;
        if (agentRes && agentRes.exitCode === 0) {
          try {
            const data = JSON.parse(agentRes.stdout);
            const agents = (data.result?.agents || []) as any[];
            leaderAgent = agents.find(isLeader) || null;

            // Enrich any repo agents with pending questions from herdr agent list if missing
            for (const row of rows) {
              if (row.agent && !row.agent.question) {
                const match = agents.find(
                  (a) =>
                    (a.name && a.name === row.agent?.name) ||
                    (a.pane_id && a.pane_id === row.agent?.pane)
                );
                if (match?.question) {
                  row.agent.question =
                    typeof match.question === 'object' && match.question !== null
                      ? match.question.text || JSON.stringify(match.question)
                      : String(match.question);
                }
              }
            }
          } catch {}
        }

        let leaderState = 'trabajando';
        let leaderStatus = 'working';
        let question: string | undefined = undefined;

        if (leaderAgent) {
          if (leaderAgent.question) {
            question =
              typeof leaderAgent.question === 'object' && leaderAgent.question !== null
                ? leaderAgent.question.text || JSON.stringify(leaderAgent.question)
                : String(leaderAgent.question);
          }

          const seq =
            typeof leaderAgent.completion_seq === 'number'
              ? leaderAgent.completion_seq
              : Number(leaderAgent.completion_seq || 0);

          if (leaderAgent.agent_status === 'blocked') {
            leaderState = 'bloqueado';
            leaderStatus = 'blocked';
          } else if ((leaderAgent.agent_status === 'idle' || leaderAgent.agent_status === 'done') && seq > 0) {
            leaderState = 'bloqueado';
            leaderStatus = 'en espera';
          } else if (leaderAgent.agent_status === 'working') {
            leaderState = 'trabajando';
            leaderStatus = 'working';
          } else {
            leaderState = 'trabajando';
            leaderStatus = leaderAgent.agent_status || 'working';
          }
        }

        const leaderRow: TeamStatusRow = {
          branch: ticket?.target_branch || '',
          path: '/workspace/hub',
          repo: 'orquestador',
          state: leaderState,
          ahead: 0,
          files: [],
          dirty: 0,
          integrated: false,
          agent: {
            name: 'hub leader',
            kind: leaderAgent?.agent || ticket?.agent || 'pi',
            status: leaderStatus,
            question,
            pane: leaderAgent?.pane_id || 'w1:p1',
          },
        };

        rows = [
          leaderRow,
          ...rows.filter(
            (r) =>
              r.path !== '/workspace/hub' &&
              r.repo !== 'orquestador' &&
              r.agent?.name !== 'hub leader'
          ),
        ];
      } else if (rows.length === 0) {
        rows = [await this.buildOrchestratorRow(run, ticket)];
      }

      return rows;
    } catch {
      return [await this.buildOrchestratorRow(run, ticket)];
    }
  }

  /**
   * P4: Proxy hc ls for the run's machine, returning live terminals with agent, state,
   * turn, and where (cwd). Returns an empty list if machine is down or unreachable without breaking.
   */
  /**
   * Issue #3: the run's named agents whose program has ended and that no live terminal
   * replaced (NAV-4588's gru), so the Agents panel can offer «Relanzar con resumen» on them.
   */
  async getClosedAgents(runId: string): Promise<Array<{ name: string; address: string; exit_code: number | null }>> {
    const run = this.runRepo.get(runId);
    if (!run) throw new NotFoundError(`Run '${runId}' not found`);
    if (!run.hc_machine || !['running', 'waiting', 'blocked'].includes(run.state)) return [];
    let listed: Awaited<ReturnType<HcClient['listTerminals']>> = [];
    try {
      listed = await this.hcClient.listTerminals(run.hc_machine, { all: true });
    } catch {
      return [];
    }
    const named = (n?: string) => Boolean(n && n !== 'agent' && !/^t\d+$/.test(n));
    const isLive = (t: { state?: string; exit_code?: number | null }) => (!t.state || t.state === 'live') && (t.exit_code === null || t.exit_code === undefined);
    const liveNames = new Set(listed.filter(isLive).map((t) => t.name));
    const out = new Map<string, { name: string; address: string; exit_code: number | null }>();
    for (const t of listed) {
      if (isLive(t) || !named(t.name) || liveNames.has(t.name)) continue;
      out.set(t.name!, { name: t.name!, address: t.address, exit_code: t.exit_code ?? null });
    }
    return [...out.values()];
  }

  async getRunTerminals(runId: string): Promise<RunTerminal[]> {
    const run = this.runRepo.get(runId);
    if (!run) throw new ValidationError(`Run '${runId}' not found`);

    const machine = run.hc_machine || (run.container_name ? machineNameForRun(run.id) : null);
    if (!machine || !this.hcClient) {
      return [];
    }

    try {
      const listed = await this.hcClient.listTerminals(machine);
      const ticket = this.ticketRepo.get(run.ticket_id);
      const isLeaderTerminal = (t: { address?: string; name?: string }) =>
        t.address?.endsWith('/t1') || t.name === 'gru' || t.name === 'agent' || t.name === 'hub leader';

      // Accept only live terminals: exit_code must be null/undefined, state not dead/exited/closed/inactive
      const live = (listed || []).filter((t) => {
        if (t.exit_code !== null && t.exit_code !== undefined) return false;
        if (t.state && t.state !== 'live') return false;
        return true;
      });

      return live.map((t) => {
        let agent = t.agent;
        // The orchestrator's terminal is named gru (agent in older runs): a name, not a program.
        if (!agent || agent === 'agent' || agent === 'gru' || /^t\d+$/.test(agent)) {
          if (t.name && t.name !== 'agent' && t.name !== 'gru' && !/^t\d+$/.test(t.name)) {
            agent = t.name;
          } else if (isLeaderTerminal(t)) {
            agent = ticket?.mode === 'hub' ? 'hub leader' : (ticket?.agent || 'pi');
          } else {
            agent = t.name || 'agent';
          }
        }

        const cwd = t.cwd || '';
        return {
          address: t.address,
          name: t.name || t.address.split('/').pop() || 'agent',
          agent,
          state: t.state || 'live',
          status: t.status ?? null,
          turn: typeof t.turn === 'number' ? t.turn : 0,
          where: cwd,
          cwd,
          labels: t.labels,
          exit_code: t.exit_code ?? null,
        };
      });
    } catch (err) {
      console.warn(`[bond-app] Warning: unable to list terminals for run '${runId}' on machine '${machine}':`, err);
      return [];
    }
  }

  /**
   * Criterion 2: push the run's bundled branch from the container, as root, with the token
   * on stdin (D8). Refuses (PushNotAllowedError) any repo or branch but the ticket's.
   */
  async pushRunBranch(
    runId: string,
    repoUrl: string,
    branch: string,
    expectedSha: string,
    token?: string
  ): Promise<'pushed' | 'nothing_to_deliver'> {
    const run = this.runRepo.get(runId);
    if (!run) throw new NotFoundError(`Run '${runId}' not found`);
    const ticket = this.ticketRepo.get(run.ticket_id);
    if (!ticket) throw new NotFoundError(`Ticket '${run.ticket_id}' not found`);
    assertPushTarget(ticket, repoUrl, branch);
    if (!/^[0-9a-f]{40}$/.test(expectedSha)) throw new Error('Invalid expected head sha');
    if (!run.container_name) throw new Error('The run has no container');
    const access = this.repoAccessFor(repoUrl, runId);
    const secret = token || access.token;
    if (!secret) throw access.missing();
    return this.pushBundle(run, repoUrl, branch, BUNDLE_PATH, expectedSha, ticket.base_branch, secret);
  }

  /**
   * Push a bundled branch from the container as root, with the token on stdin (D8). Root
   * decides on the exact object: it is the expected sha, it adds commits to the real base
   * fetched from GitHub and it changes nothing under .github/workflows (P4 review HIGH-1).
   * Callers check the target first (assertPushTarget / assertHubPushTarget).
   */
  private async pushBundle(
    run: Run,
    repoUrl: string,
    branch: string,
    bundle: string,
    expectedSha: string,
    base: string,
    secret: string
  ): Promise<'pushed' | 'nothing_to_deliver'> {
    if (!/^[0-9a-f]{40}$/.test(expectedSha)) throw new Error('Invalid expected head sha');
    if (!run.container_name) throw new Error('The run has no container');
    const res = await this.dockerClient.injectStdin(
      run.container_name,
      ['bash', '-c', PUSH_SCRIPT, 'runner-push', repoUrl, branch, bundle, expectedSha, base],
      `${secret}\n`,
      undefined,
      180_000
    );
    // Review LOW-6: mask the whole output first, then cut it.
    const out = tail(`${res.stdout}\n${res.stderr}`.split(secret).join('***'), 6);
    if (res.exitCode === PUSH_EXIT.nothingToDeliver) return 'nothing_to_deliver';
    if (res.exitCode === PUSH_EXIT.workflows) {
      throw new Error(`not pushed: ${out.replace(/^runner-push: /m, '')}; review it by hand`);
    }
    if (res.exitCode === PUSH_EXIT.mismatch) {
      throw new Error(`not pushed: the bundle does not match the committed head ${expectedSha}`);
    }
    if (res.exitCode === PUSH_EXIT.nonFastForward) {
      throw new Error(`not pushed: remote branch '${branch}' has new commits (not fast-forward); bundle preserved at ${bundle}`);
    }
    if (res.exitCode !== 0) {
      throw new Error(`push of ${branch} failed (exit ${res.exitCode}): ${out}`);
    }
    this.agentEvent(run, 'branch.pushed', { repo: repoUrl, branch, sha: expectedSha });
    return 'pushed';
  }

  /**
   * P5: deliver a hub run, repo by repo and then the hub (if it has a remote and its run
   * branch adds commits): verify in each repo's worktree, commit what its agent left,
   * push `feat/<ticket>` (root, exact sha, real base, workflows guard: P4's guarantees per
   * repo; only the run's repos and branch) and open its PR. Each repo's state is kept on
   * the run: a retry never pushes or opens again what is already delivered. A repo that
   * fails blocks the run naming it; the run is PR Ready only when every repo with changes
   * has its PR. bond's own config commits (bond init in a repo of the hub) are changes too.
   */
  private async runHubDelivery(runId: string, ticket: Ticket): Promise<Run> {
    const current = () => this.runRepo.get(runId)!;
    const stillVerifying = () => this.runRepo.get(runId)?.state === 'verifying';
    const run = current();
    const analysis = run.hub_analysis;
    if (!analysis || !run.container_name) {
      this.setState(runId, 'verifying', 'blocked', 'delivery_failed: the run has no hub analysis or container');
      return current();
    }
    const session = this.hubSessionOf(run);
    const branch = ticket.target_branch;
    const HUB_KEY = '_hub_';
    const targets = analysis.repos
      .filter((r) => r.url && validateRepoUrl(r.url))
      .map((r) => ({ key: r.name, dir: `${HUB_DIR}/${r.path}`, url: r.url!, base: r.base, hub: false }));
    if (ticket.hub_url) {
      targets.push({ key: HUB_KEY, dir: HUB_DIR, url: ticket.hub_url, base: ticket.hub_base || 'main', hub: true });
    }
    const allowedUrls = targets.map((t) => t.url);
    const states: Record<string, RepoDelivery> = { ...(run.repo_states ?? {}) };
    for (const t of targets) {
      states[t.key] ??= { url: t.url, base: t.base, branch, status: 'pending', ...(t.hub ? { hub: true } : {}) };
    }
    const save = () => this.runRepo.update(runId, { repo_states: states });
    save();
    const done = (k: string) => states[k].status === 'pr_opened' || states[k].status === 'no_changes';
    const nameOf = (t: { key: string }) => (t.key === HUB_KEY ? 'hub' : t.key);

    try {
      // 1. Verification in each repo still to deliver (criterion 3 of P4, per repo).
      // MEDIUM-2: capture working tree before running verification commands
      const expectedTrees: Record<string, string> = {};
      const verification: string[] = [];
      const secs = Math.max(1, Math.floor(this.config.verifyTimeoutMs / 1000));
      for (const t of targets.filter((x) => !x.hub && !done(x.key))) {
        const wt = await session.worktreeOf(t.dir, branch);
        if (!wt) continue;
        if (ticket.verify_commands.length > 0) {
          const treeRes = await this.dockerClient.exec(
            run.container_name,
            ['sh', '-c', TREE_SCRIPT, 'runner-tree', wt],
            'runner',
            30_000
          );
          let tree = '';
          if (treeRes.exitCode === 0) {
            tree = /tree=([0-9a-f]{40})\b/.exec(treeRes.stdout)?.[1] || '';
            if (tree) expectedTrees[t.key] = tree;
          }
          // M-1: Fail closed if tree capture fails with non-empty verify_commands
          if (!tree) {
            return await this.verificationFailed(runId, ticket, `${t.key}: working tree capture failed before verification (exit ${treeRes.exitCode})`, treeRes);
          }
        }
        for (const cmd of ticket.verify_commands) {
          let res: { stdout: string; stderr: string; exitCode: number };
          try {
            res = await this.dockerClient.exec(
              run.container_name,
              ['timeout', '-k', '5', String(secs), 'sh', '-c', 'cd "$0" && eval "$1"', wt, cmd],
              'runner',
              this.config.verifyTimeoutMs + 15_000
            );
          } catch (err) {
            res = { stdout: '', stderr: (err as Error).message, exitCode: 124 };
          }
          if (!stillVerifying()) return current();
          if (res.exitCode !== 0) return await this.verificationFailed(runId, ticket, `${t.key}: ${cmd}`, res);
          // M-3: Verify intermediate tree after each verification command to close flip-flops
          if (expectedTrees[t.key]) {
            const intermediateTreeRes = await this.dockerClient.exec(
              run.container_name,
              ['sh', '-c', TREE_SCRIPT, 'runner-tree', wt],
              'runner',
              30_000
            );
            const intermediateTree = intermediateTreeRes.exitCode === 0
              ? /tree=([0-9a-f]{40})\b/.exec(intermediateTreeRes.stdout)?.[1] || ''
              : '';
            if (intermediateTree !== expectedTrees[t.key]) {
              return await this.verificationFailed(runId, ticket, `${t.key}: intermediate working tree check after '${cmd}'`, {
                stdout: intermediateTreeRes.stdout,
                stderr: `working tree changed during verification (${intermediateTree || 'capture failed'} != ${expectedTrees[t.key]})`,
                exitCode: COMMIT_EXIT.treeChanged,
              });
            }
          }
          verification.push(`${t.key}: \`${cmd}\`: OK`);
        }
      }

      // 2. Commit and push, repo by repo (so every pushed repo is known before opening PRs).
      const login = this.settingsRepo.getGitHubSummary().login;
      const failed: string[] = [];
      for (const t of targets) {
        if (!stillVerifying()) return current();
        const st = states[t.key];
        if (done(t.key)) continue;
        try {
          assertHubPushTarget(ticket, allowedUrls, t.url, branch, t.base);
          const access = this.repoAccessFor(t.url, runId);
          if (!access.token) throw access.missing();
          const repoToken = access.token;
          if (!(st.status === 'pushed' && st.sha)) {
            if (!(await session.hasBranch(t.dir, branch))) {
              st.status = 'no_changes';
              save();
              continue;
            }
            const bundle = bundlePathFor(t.key);
            const wt = t.hub ? null : await session.worktreeOf(t.dir, branch);
            let sha: string;
            if (wt) {
              const commit = await this.dockerClient.exec(
                run.container_name,
                [
                  'sh', '-c', COMMIT_SCRIPT, 'bond-commit', branch,
                  `${ticket.title}\n\nbond-app run ${runId} (ticket ${ticket.id})`,
                  login || 'bond-app',
                  login ? `${login}@users.noreply.github.com` : 'bond-app@localhost',
                  wt, bundle, expectedTrees[t.key] || '',
                ],
                'runner',
                120_000
              );
              if (commit.exitCode !== 0) throw new Error(`commit failed (exit ${commit.exitCode}): ${tail(commit.stderr || commit.stdout, 5)}`);
              const head = /head=([0-9a-f]{40})\b/.exec(commit.stdout)?.[1];
              if (!head) throw new Error('commit step gave no head sha');
              sha = head;
            } else {
              // The hub (its working tree is the run's, not an agent's) or a repo with no
              // worktree: what is committed on the branch.
              sha = await session.bundleBranch(t.dir, branch, bundle);
            }
            if (!stillVerifying()) return current();
            const shouldRetryPush = (err: unknown) => {
              const msg = String((err as Error).message || err);
              return !msg.includes('nothing to deliver')
                && !msg.includes('.github/workflows')
                && !msg.includes('does not match the committed head')
                && !msg.includes('not fast-forward');
            };
            const pushed = await this.retryDeliveryStep(
              `push_${t.key}`,
              run,
              () => this.pushBundle(run, t.url, branch, bundle, sha, t.base, repoToken),
              this.config.deliveryRetryDelaysMs,
              shouldRetryPush
            );
            st.sha = sha;
            if (pushed === 'nothing_to_deliver') {
              st.status = 'no_changes';
              save();
              continue;
            }
            st.status = 'pushed';
            delete st.error;
            save();
          }
        } catch (err) {
          const message = String((err as Error).message || err).slice(0, 300);
          if (st.status !== 'pushed') st.status = 'failed';
          st.error = message;
          save();
          failed.push(nameOf(t));
          this.agentEvent(run, 'delivery.repo_failed', { repo: nameOf(t), error: message });
        }
      }

      // 3. Pre-discover existing open PRs (D6) so new PR bodies can link sibling PR URLs.
      if (ticket.source_pr_url) {
        await Promise.all(targets.map(async (t) => {
          const st = states[t.key];
          if (st.status !== 'pushed' || st.pr_url) return;
          try {
            const access = this.repoAccessFor(t.url, runId);
            if (!access.token || !access.findPullRequestByHead) return;
            const existing = await access.findPullRequestByHead(branch);
            if (existing) {
              st.pr_url = existing.url;
              st.pr_number = existing.number;
            }
          } catch {}
        }));
      }

      // 4. Open or link PRs for every pushed repo.
      for (const t of targets) {
        if (!stillVerifying()) return current();
        const st = states[t.key];
        if (st.status !== 'pushed') continue;
        try {
          const access = this.repoAccessFor(t.url, runId);
          if (!access.token) throw access.missing();
          const others = targets
            .filter((o) => o !== t && states[o.key].status !== 'no_changes' && states[o.key].status !== 'failed')
            .map((o) => ({ name: nameOf(o), url: states[o.key].pr_url ?? null }));
          const pr = await this.retryDeliveryStep(
            `pr_${t.key}`,
            run,
            () => access.openPullRequest({
              head: branch,
              base: t.base,
              title: ticket.title,
              body: pullRequestBody(ticket, run, verification, { base: t.base, others }),
            }),
            this.config.deliveryRetryDelaysMs
          );
          st.status = 'pr_opened';
          st.pr_url = pr.url;
          st.pr_number = pr.number;
          delete st.error;
          save();
          this.eventBus.publish(runId, ticket.id, 'run.pr_opened', {
            run_id: runId,
            ticket_id: ticket.id,
            repo: nameOf(t),
            pr_url: pr.url,
            pr_number: pr.number,
            created: pr.created,
            branch,
            timestamp: Date.now(),
          });
        } catch (err) {
          const message = String((err as Error).message || err).slice(0, 300);
          st.error = message;
          save();
          failed.push(nameOf(t));
          this.agentEvent(run, 'delivery.repo_failed', { repo: nameOf(t), error: message });
        }
      }
      if (!stillVerifying()) return current();
      if (failed.length > 0) {
        const first = states[targets.find((t) => nameOf(t) === failed[0])!.key].error ?? '';
        this.setState(runId, 'verifying', 'blocked', `delivery_failed: ${failed.join(', ')}: ${first}`.slice(0, 400));
        return current();
      }
      const opened = targets.filter((t) => states[t.key].status === 'pr_opened');
      if (opened.length === 0) {
        this.agentEvent(run, 'delivery.no_changes', { branch });
        return await this.terminateRun(runId, 'failed', 'no_changes');
      }
      const firstPr = states[opened[0].key];
      this.runRepo.update(runId, {
        pr_url: firstPr.pr_url,
        pr_number: firstPr.pr_number,
        finished_at: new Date().toISOString(),
      });
      this.setState(runId, 'verifying', 'finished', null);
      this.ticketRepo.updateStatus(ticket.id, 'finished');
      return current();
    } catch (err) {
      if (!stillVerifying()) return current();
      const message = String((err as Error).message || err).slice(0, 300);
      this.agentEvent(run, 'delivery.failed', { error: message });
      this.setState(runId, 'verifying', 'blocked', `delivery_failed: ${message}`);
      return current();
    }
  }

  /** P5: the hub analysis in progress for a run, if any (tests wait on it). */
  analysisOf(runId: string): Promise<Run> | undefined {
    return this.analyses.get(runId);
  }

  private startAnalysis(runId: string): Promise<Run> {
    const existing = this.analyses.get(runId);
    if (existing) return existing;
    const p = this.runAnalysis(runId).finally(() => this.analyses.delete(runId));
    this.analyses.set(runId, p);
    p.catch(() => {});
    return p;
  }

  /** An `analyzing` run with no analysis in progress (e.g. after a restart): resume it. */
  private resumeStrandedAnalyses(): void {
    for (const r of this.runRepo.list({ state: 'analyzing' })) {
      if (this.analyses.has(r.id) || this.approving.has(r.id) || this.inFlightTerminations.has(r.id) || this.startingRuns.has(r.id)) continue;
      this.startAnalysis(r.id);
    }
  }

  private hubSessionOf(run: Run): HubSession {
    if (!run.container_name) throw new HubMountError('The run has no container');
    return new HubSession(this.dockerClient, run.container_name, this.hcClient, run.hc_machine || machineNameForRun(run.id));
  }

  private tokenFor(runId: string): string {
    const token = this.runTokens.get(runId) || this.settingsRepo.getGitHubToken();
    if (!token) throw new GitHubCredentialMissingError();
    return token;
  }

  /**
   * P5: analyse the mounted hub. First the fixed checks (bond hub sync and check, repos
   * without url or that the token cannot read, missing bases and agents), then the hub
   * agent on the ticket's story. With gaps the run goes to `blocked/hub_incomplete` and no
   * repo agent starts; without them, the team starts and the run is `running`.
   */
  async analyzeHub(runId: string): Promise<HubAnalysis> {
    const run = this.runRepo.get(runId);
    if (!run) throw new NotFoundError(`Run '${runId}' not found`);
    const ticket = this.ticketRepo.get(run.ticket_id);
    if (!ticket) throw new NotFoundError(`Ticket '${run.ticket_id}' not found`);
    const session = this.hubSessionOf(run);
    const warnings: string[] = [];

    const syncError = await session.sync();
    const checked = await session.check((name) => teamAgentFor(ticket, name));
    warnings.push(...checked.warnings);
    const hub: HubToml = await session.readHubToml(ticket.hub_url);
    // Review H2: a created hub only lists the repos it could add; the ticket's other repos
    // are still part of the session and must show up as gaps.
    if (!ticket.hub_url) {
      for (const r of ticket.repos) {
        const name = repoNameFromUrl(r.url);
        if (!hub.repos.some((h) => h.name === name)) {
          hub.repos.push({ name, path: `repos/${name}`, url: r.url, base: r.base_branch, link: 'symlink' });
        }
      }
    }

    // Mounted or not: each repo with a supported url must be in the hub, with its base.
    const known = this.mountFailures.get(runId) ?? {};
    const inaccessible: Record<string, string> = {};
    const missingBases: string[] = [];
    for (const r of hub.repos) {
      if (!r.url || !validateRepoUrl(r.url)) continue;
      // Review M1: an empty submodule dir would answer with the hub's own .git.
      const present = await session.runner(['test', '-e', `${HUB_DIR}/${r.path}/.git`]);
      if (present.exitCode !== 0) {
        inaccessible[r.name] = known[r.name] || 'no se montó en el contenedor';
        continue;
      }
      const base = await session.runner(['git', '-C', `${HUB_DIR}/${r.path}`, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${r.base}`]);
      if (base.exitCode !== 0) missingBases.push(r.name);
    }
    const token = this.runTokens.get(runId) || this.settingsRepo.getGitHubToken() || '';
    const proposedUrls = token
      ? await proposeUrls(hub, ticket, (owner, repo) => this.github.canReadRepo(token, owner, repo))
      : {};
    const checkFailures = [...(syncError ? [`bond hub sync: ${syncError}`] : []), ...checked.failures];
    // A repo that is not mounted fails its own checks too: say it once.
    const unmounted = new Set([...Object.keys(inaccessible), ...hub.repos.filter((r) => !r.url).map((r) => r.name)]);
    const gaps = fixedGaps({
      hub,
      inaccessible,
      missingBases,
      missingAgents: await session.missingAgents(teamAgents(ticket, hub)),
      checkFailures: checkFailures.filter((f) => !unmounted.has(f.split(':')[0])),
      proposedUrls,
    });

    let agentSummary: string | null = null;
    const argv = this.analysisArgv(ticket);
    if (argv) {
      const analysisAgent = isValidAgent(argv[0]) ? argv[0] : null;
      // Review M-1: the hub agent reads untrusted hub content. It runs with a throwaway HOME
      // holding only its own provider config, before any team credential is in the
      // container, and that HOME is removed right after.
      const home = `/tmp/bond-app-analysis-${runId.replace(/[^A-Za-z0-9_-]/g, '')}`;
      await session.makePrivateDir(home);
      let res: { stdout: string; stderr: string; exitCode: number };
      try {
        if (analysisAgent) await this.injectCredentials(run.container_name!, [analysisAgent], home);
        const note = this.analysisNotes.get(runId);
        this.analysisNotes.delete(runId);
        res = await session.runAgent(argv, analysisPrompt(ticket, hub, note), this.config.analysisTimeoutMs, home);
      } finally {
        await session.removeDir(home);
      }
      const answer = res.exitCode === 0 ? parseAgentAnswer(res.stdout) : null;
      if (answer) {
        agentSummary = answer.summary || (answer.ready ? 'El hub cubre la historia' : null);
        gaps.push(...agentGaps(answer, hub, gaps.length));
      } else {
        const budget = budgetExhaustedIn(`${res.stdout}\n${res.stderr}`);
        if (budget) {
          this.recordBudgetCooldown(analysisAgent, budget, runId);
          throw new HubAnalysisBudgetError(analysisAgent ?? argv[0] ?? 'agente', budget);
        }
        const why = res.exitCode === 0 ? 'no dio una respuesta en JSON' : `salió con código ${res.exitCode}`;
        // P7 (Criterion 2, fixes P5 debt): hub analysis agent failure must fail closed (Waiting)
        gaps.push({
          id: `gap-analysis-agent-${gaps.length + 1}`,
          kind: 'agent_not_ready',
          message: `El agente de análisis de hub falló (${why})`,
          fix: null,
        });
        warnings.push(`El agente de hub ${why}: el análisis requiere revisión`);
        agentSummary = null;
      }
    } else {
      warnings.push('Sin agente de hub: solo cuentan las comprobaciones fijas');
    }

    if (!ticket.hub_url) {
      warnings.push('El hub se creó desde una lista de repositorios y no tiene URL remota: los cambios en el hub no se entregarán');
    }

    return buildAnalysis({ hub, created: !ticket.hub_url, gaps, warnings, agentSummary });
  }

  /** Pick an available agent for headless hub analysis without assuming every user configures pi. */
  private pickAnalysisAgent(ticket: Ticket): SupportedAgent {
    const configured = this.allConfiguredAgents().filter((a): a is SupportedAgent => isValidAgent(a));
    if (configured.length === 0) return 'pi';
    if (configured.includes('pi') && !this.isAgentInBudgetCooldown('pi')) return 'pi';
    const candidates = [
      ...(isValidAgent(ticket.agent) && configured.includes(ticket.agent) ? [ticket.agent] : []),
      ...configured,
    ].filter((a, i, arr) => arr.indexOf(a) === i);
    return candidates.find((a) => !this.isAgentInBudgetCooldown(a)) ?? candidates[0] ?? 'pi';
  }

  /** The hub agent's command: the override, or a configured agent in read-only/print mode. */
  private analysisArgv(ticket: Ticket): string[] | null {
    const cmd = this.config.analysisCommand;
    if (cmd === 'off') return null;
    if (cmd) return [...cmd];
    const agent = this.pickAnalysisAgent(ticket);
    const argv = [...HEADLESS_ANALYSIS_ARGV[agent]];
    // Review L-4 / M-4: pass model only when ticket.agent matches the chosen analysis agent.
    const defaultModel = agent === 'pi' ? this.settingsRepo?.getSetupSelection?.()?.default_model : null;
    const model = ticket.agent === agent ? (ticket.model || defaultModel) : null;
    if ((agent === 'pi' || agent === 'claude') && model && /^[A-Za-z0-9_./:@-]{1,120}$/.test(model)) {
      argv.push('--model', model);
    }
    return argv;
  }

  private async runAnalysis(runId: string): Promise<Run> {
    const current = () => this.runRepo.get(runId)!;
    const stillAnalyzing = () => this.runRepo.get(runId)?.state === 'analyzing';
    let analysis: HubAnalysis;
    try {
      analysis = await this.analyzeHub(runId);
    } catch (err) {
      if (!stillAnalyzing()) return current();
      if (err instanceof HubAnalysisBudgetError) {
        const run = current();
        const when = resumeTimeFrom(err.finding.resets);
        const now = Date.now();
        let reason = err.message;
        let resumeAt: string | null = null;
        if (when && when.getTime() > now && when.getTime() <= now + 7 * 24 * 3_600_000) {
          const hhmm = when.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
          reason = `${reason.replace(/ Relánzalo[^]*$/, '')} Se reanudará a las ${hhmm}.`;
          resumeAt = when.toISOString();
        }
        if (this.setState(runId, 'analyzing', 'waiting', reason)) {
          this.ticketRepo.updateStatus(run.ticket_id, 'waiting');
          if (resumeAt) this.runRepo.update(runId, { resume_at: resumeAt, resume_agent: ANALYSIS_RESUME_AGENT });
        }
        this.agentEvent(run, 'agent.stuck', { agent: err.agent, kind: 'budget', reason, phase: 'analyzing' });
        if (resumeAt) {
          this.agentEvent(run, 'agent.resume_scheduled', { agent: ANALYSIS_RESUME_AGENT, at: resumeAt });
        }
        return current();
      }
      const message = String((err as Error).message || err).slice(0, 300);
      const run = current();
      this.agentEvent(run, 'hub.analysis_failed', { error: message });
      return this.terminateRun(runId, 'failed', 'hub_mount_failed');
    }
    if (!stillAnalyzing()) return current();
    const run = this.runRepo.update(runId, { hub_analysis: analysis })!;
    this.eventBus.publish(runId, run.ticket_id, 'hub.analysis', {
      run_id: runId,
      ticket_id: run.ticket_id,
      status: analysis.status,
      gaps: analysis.gaps.length,
      fixable: analysis.gaps.filter((g) => g.fix).length,
      timestamp: Date.now(),
    });
    if (analysis.status === 'gaps') {
      this.setState(runId, 'analyzing', 'blocked', 'hub_incomplete');
      return current();
    }
    return this.launchHubTeam(runId, analysis);
  }

  /**
   * «Seguir sin ellos»: the person reads the hub analysis and starts the team anyway. Only
   * when every gap is the hub agent's opinion (a repo it thinks is missing, or "not ready");
   * a fixed check (a repo not mounted, a base missing…) still has to be fixed first.
   */
  async proceedHub(runId: string): Promise<Run> {
    const run = this.runRepo.get(runId);
    if (!run) throw new NotFoundError(`Run '${runId}' not found`);
    if (run.state !== 'blocked' || run.failure_reason !== 'hub_incomplete' || !run.hub_analysis) {
      throw new ValidationError('Solo se sigue adelante con un run bloqueado por un hub incompleto');
    }
    if (this.analyses.has(runId) || this.approving.has(runId)) throw new ValidationError('El hub ya se está analizando');
    const fixed = run.hub_analysis.gaps.filter((g) => !HUB_OPINION_GAPS.has(g.kind));
    if (fixed.length > 0) {
      throw new ValidationError(`El hub tiene problemas que hay que arreglar antes: ${fixed.map((g) => g.message).join('; ').slice(0, 300)}`);
    }
    this.approving.add(runId);
    try {
      if (!this.setState(runId, 'blocked', 'analyzing', null)) {
        throw new ValidationError('El run cambió de estado mientras se seguía adelante');
      }
      this.agentEvent(run, 'hub.proceed', { gaps: run.hub_analysis.gaps.map((g) => g.id) });
      return await this.launchHubTeam(runId, run.hub_analysis);
    } finally {
      this.approving.delete(runId);
    }
  }

  /** The hub covers the story (or the person said to go on): the team, one agent per repo, on the ticket's branch. */
  private async launchHubTeam(runId: string, analysis: HubAnalysis): Promise<Run> {
    const current = () => this.runRepo.get(runId)!;
    const stillAnalyzing = () => this.runRepo.get(runId)?.state === 'analyzing';
    const run = current();
    const ticket = this.ticketRepo.get(run.ticket_id)!;
    const teamAgentsList = analysis.repos.map((r) => teamAgentFor(ticket, r.name));
    const missingLogin = teamAgentsList.find((a) => LOGIN_REQUIRED[a] && !this.settingsRepo.getCredential(a));
    if (missingLogin) {
      this.setState(runId, 'analyzing', 'blocked', LOGIN_REQUIRED[missingLogin]);
      return current();
    }
    try {
      // Review M-1: the team's credentials go in only now, after the analysis.
      // A team member may delegate to another configured agent in-container, so every
      // configured credential goes in (same user, D7), not just the team's own agents.
      await this.injectCredentials(run.container_name!, [
        ...new Set([...teamAgentsList, ...this.allConfiguredAgents()]),
      ]);
      await this.startHeadroomForPi(run.container_name!, ticket);
      // P0 (plan bond-app-azure-jira): the agent credentials arrive with the team too; every
      // bash of the run re-reads them through BASH_ENV.
      await this.prepareAgentEnv(run.container_name!);
      await this.injectHostBrowser(run.container_name!, ticket, runId);
      // Issue #4 (P2): the person's Azure session, with the team (M-1), when the ticket asks.
      await this.injectAzureLogin(run.container_name!, ticket);
      // Git with the person's identity and credentials for gru (the analysis is over, M-1).
      await this.prepareGit(run.container_name!, ticket, {
        repos: [{ dir: HUB_DIR, base: ticket.hub_base || 'main' }, ...analysis.repos.map((r) => ({ dir: `${HUB_DIR}/${r.path}`, base: r.base }))],
        withCredentials: true,
        runId,
      });
      if (!stillAnalyzing()) return current();
      const session = this.hubSessionOf(run);
      // Review L-2: a restart during the launch left the team open: keep it, do not relaunch.
      let reused = false;
      if (run.hc_terminal) {
        let live = false;
        try {
          live = (await this.hcClient.getTerminal(run.hc_terminal)).state === 'live';
        } catch {
          live = false;
        }
        // hc: the run is one session, its leader (gru); a live leader is the run already open.
        // herdr (legacy TUI): the whole team must be open.
        reused = live && ((ticket.team_engine || 'hc') === 'hc'
          || (await session.teamOpen(ticket.target_branch, analysis.repos.length, 'herdr', this.hcClient, run.hc_machine || machineNameForRun(run.id))));
      }
      if (!reused) {
        const terminal = await session.launchTeam(this.hcClient, run.hc_machine!, ticket, analysis.repos, {
          onTerminal: (address) => this.runRepo.update(runId, { hc_terminal: address }),
          defaultModel: this.settingsRepo?.getSetupSelection?.()?.default_model,
        });
        this.runRepo.update(runId, { hc_terminal: terminal });
      } else {
        this.agentEvent(run, 'team.reused', { terminal: run.hc_terminal });
      }
    } catch (err) {
      if (!stillAnalyzing()) return current();
      const message = String((err as Error).message || err).slice(0, 300);
      this.agentEvent(run, 'team.launch_failed', { error: message });
      return this.terminateRun(runId, 'failed', `team_launch_failed: ${message}`);
    }
    if (!this.setState(runId, 'analyzing', 'running', null)) return current();
    void this.injectArtifactsSkill(run.container_name!);
    this.agentEvent(run, 'team.started', {
      branch: ticket.target_branch,
      repos: analysis.repos.map((r) => ({ name: r.name, agent: teamAgentFor(ticket, r.name) })),
    });
    return current();
  }

  /**
   * P5 «Aprobar arreglos»: apply the fixes the analysis proposed on the hub's run branch,
   * commit them in the hub and analyse again. Only for a `blocked/hub_incomplete` run with
   * at least one fix bond-app can apply; the rest stay as gaps for a person.
   */
  async approveHubFixes(runId: string): Promise<{ run: Run; applied: string[]; failed: string[] }> {
    const run = this.runRepo.get(runId);
    if (!run) throw new NotFoundError(`Run '${runId}' not found`);
    if (run.state !== 'blocked' || run.failure_reason !== 'hub_incomplete' || !run.hub_analysis) {
      throw new ValidationError('Solo se aprueban arreglos de un run bloqueado por un hub incompleto');
    }
    if (this.analyses.has(runId) || this.approving.has(runId)) throw new ValidationError('El hub ya se está analizando');
    const fixes: HubFix[] = run.hub_analysis.gaps.map((g) => g.fix).filter((f): f is HubFix => Boolean(f));
    if (fixes.length === 0) {
      throw new ValidationError('El análisis no propone arreglos automáticos: arregla el hub a mano y relanza el run');
    }
    const ticket = this.ticketRepo.get(run.ticket_id)!;
    const token = (url: string) => this.repoAccessFor(url, runId).token;
    this.approving.add(runId);
    let result: { applied: string[]; failed: string[] };
    try {
      if (!this.setState(runId, 'blocked', 'analyzing', null)) {
        throw new ValidationError('El run cambió de estado mientras se aprobaba');
      }
      try {
        result = await this.hubSessionOf(run).applyFixes(fixes, ticket.target_branch, token);
      } catch (err) {
        const message = String((err as Error).message || err).slice(0, 300);
        this.agentEvent(run, 'hub.fixes_failed', { error: message });
        this.setState(runId, 'analyzing', 'blocked', 'hub_incomplete');
        throw new ValidationError(`No se pudieron aplicar los arreglos: ${message}`);
      }
      this.agentEvent(run, 'hub.fixes_applied', { applied: result.applied, failed: result.failed });
      // Nothing applied (issue #9): analysing again would find the same gaps and look like
      // «nothing happened». Back to blocked, saying why each fix failed.
      if (result.applied.length === 0) {
        this.setState(runId, 'analyzing', 'blocked', 'hub_incomplete');
        throw new ValidationError(`No se pudo aplicar ningún arreglo: ${result.failed.join('; ').slice(0, 600) || 'sin motivo'}`);
      }
      if (this.runRepo.get(runId)?.state === 'analyzing') this.startAnalysis(runId);
    } finally {
      this.approving.delete(runId);
    }
    return { run: this.runRepo.get(runId)!, ...result };
  }

  /**
   * P5: a person's message on a hub run.
   * - blocked by an incomplete hub («Desbloquear», review M-2): the message goes to the hub
   *   agent as instructions, repos that are not mounted are tried again, and the hub is
   *   analysed again (also when no gap had an automatic fix);
   * - blocked for another reason (delivery, verification): to the team, and back to running;
   * - running: to the team (every agent of the branch).
   */
  private async nudgeTeam(run: Run, ticket: Ticket, text: string): Promise<Run> {
    if (run.state === 'blocked' && run.failure_reason === 'hub_incomplete') {
      return this.unblockHub(run, ticket, text);
    }

    // P7 (Criterion 3): If an agent in the team is waiting for input, deliver the nudge
    // directly to that agent's pane instead of broadcasting bond team prompt (which rejects
    // while any agent is waiting).
    let deliveredToPane = false;
    if (run.state === 'waiting') {
      if (ticket.team_engine !== 'herdr') {
        const machine = run.hc_machine || machineNameForRun(run.id);
        try {
          const terminals = await this.hcClient.getMachineTerminals(machine);
          const isWaiting = (t: { state: string | null; status: string | null; turn?: number }) => t.state === 'live' && isTerminalWaiting(t);
          const isLeader = isLeaderTerminal;
          const waitingList = terminals.filter(isWaiting);
          if (waitingList.length > 0) {
            const target = waitingList.find(isLeader) || waitingList[0];
            if (target.address) {
              await this.hcClient.sendText(target.address, text);
              deliveredToPane = true;
            }
          }
        } catch {
          // fallback to messageTeam below
        }
      } else if (run.container_name) {
        try {
          const listRes = await this.dockerClient.exec(run.container_name, ['herdr', 'agent', 'list'], 'runner', 5000);
          if (listRes.exitCode === 0) {
            const data = JSON.parse(listRes.stdout);
            const agents = (data.result?.agents || []) as Array<{
              pane_id?: string;
              agent_status?: string;
              agent?: string;
              completion_seq?: number;
            }>;
            const waitingList = agents.filter((a) => Boolean(a.pane_id) && isHerdrAgentWaiting(a as Parameters<typeof isHerdrAgentWaiting>[0]));
            if (waitingList.length > 0) {
              const isLeader = isLeaderHerdrAgent;

              // M-4: deliver only to the single agent that is waiting (leader first if multiple)
              const target = waitingList.find(isLeader) || waitingList[0];
              await this.dockerClient.exec(run.container_name, ['herdr', 'pane', 'send-text', target.pane_id!, `${text}\n`], 'runner', 5000);
              try {
                await this.dockerClient.exec(
                  run.container_name,
                  ['herdr', 'pane', 'report-agent', '--source', 'cli', '--agent', target.agent || 'pi', '--state', 'working', target.pane_id!],
                  'runner',
                  5000
                );
              } catch {
                // ignore
              }
              deliveredToPane = true;
            }
          }
        } catch {
          // fallback to messageTeam below
        }
      }
    }

    if (!deliveredToPane) {
      await this.messageTeam(run, ticket, text);
    }

    this.agentEvent(run, 'nudge', { team: ticket.target_branch, message: text, from_state: run.state });
    if (run.state === 'blocked' || run.state === 'waiting') {
      this.setState(run.id, run.state, 'running', null, { verify_failures: 0 });
      this.ticketRepo.updateStatus(ticket.id, 'running');
    }
    return this.runRepo.get(run.id)!;
  }

  /** `bond team prompt <branch> <text>` to every agent of the hub run's branch. */
  private async messageTeam(run: Run, ticket: Ticket, text: string): Promise<void> {
    if (ticket.team_engine !== 'herdr') {
      try {
        const machine = run.hc_machine || machineNameForRun(run.id);
        const terminals = await this.hcClient.getMachineTerminals(machine);
        const branchTerminals = terminals.filter(
          (t) => t.state === 'live' && t.labels?.['bond.branch'] === ticket.target_branch && t.address
        );
        if (branchTerminals.length > 0) {
          const errors: string[] = [];
          for (const term of branchTerminals) {
            try {
              await this.hcClient.sendText(term.address!, text);
            } catch (err) {
              errors.push(`${term.address}: ${(err as Error).message || String(err)}`);
            }
          }
          if (errors.length > 0) {
            throw new ValidationError(`Fallo al enviar mensaje a terminales: ${errors.join(', ')}`);
          }
          return;
        }
        const leader = terminals.find(
          (t) => t.state === 'live' && (t.name === 'hub-leader' || t.name === 'hub leader' || t.address?.endsWith('/t1')) && t.address
        );
        if (leader) {
          try {
            await this.hcClient.sendText(leader.address!, text);
            return;
          } catch (err) {
            throw new ValidationError(`Fallo al enviar mensaje al líder ${leader.address}: ${(err as Error).message || String(err)}`);
          }
        }
      } catch (err) {
        if (err instanceof ValidationError) throw err;
        // Fall back to bond team prompt with BOND_TEAM_ENGINE=hc below
      }
    }

    const engineEnv = ticket.team_engine && ticket.team_engine !== 'herdr' ? 'BOND_TEAM_ENGINE=hc ' : '';
    const res = await this.hubSessionOf(run).runner(
      // Review L3: bond team prompt has no end of options; a message never starts with '-'.
      // Review r2: engineEnv must precede exec in shell syntax (VAR=val exec cmd).
      ['sh', '-c', `cd ${HUB_DIR} && ${engineEnv}exec bond team prompt "$@" </dev/null`, '--', ticket.target_branch, text.startsWith('-') ? `Mensaje: ${text}` : text, '--no-record'],
      60_000
    );
    if (res.exitCode !== 0) {
      throw new ValidationError(`bond team prompt failed: ${(res.stderr || res.stdout).trim().split('\n')[0].slice(0, 200)}`);
    }
  }

  private async unblockHub(run: Run, ticket: Ticket, text: string): Promise<Run> {
    const runId = run.id;
    if (this.analyses.has(runId) || this.approving.has(runId)) throw new ValidationError('El hub ya se está analizando');
    const token = (url: string) => this.repoAccessFor(url, runId).token;
    this.approving.add(runId);
    try {
      if (!this.setState(runId, 'blocked', 'analyzing', null)) {
        throw new ValidationError('El run cambió de estado mientras se desbloqueaba');
      }
      this.analysisNotes.set(runId, text);
      this.agentEvent(run, 'hub.unblock', { message: text });
      const session = this.hubSessionOf(run);
      try {
        // Whatever the person fixed outside (access, a base branch...): mount it again.
        const hub = await session.readHubToml(ticket.hub_url);
        const missing = new Set<string>();
        for (const r of hub.repos) {
          // P5 debt L-1: validate repo names in unblockHub and prevent _hub_ collision
          if (!NAME_RE.test(r.name) || r.name === '_hub_') continue;
          if (!r.url || !validateRepoUrl(r.url)) continue;
          const present = await session.runner(['test', '-e', `${HUB_DIR}/${r.path}/.git`]);
          if (present.exitCode !== 0) {
            await session.removeDir(`/workspace/repos/${r.name}`);
            missing.add(r.name);
          }
        }
        if (missing.size > 0) {
          const res = await session.mountRepos(hub, token, missing);
          const failures = { ...(this.mountFailures.get(runId) ?? {}) };
          for (const name of missing) delete failures[name];
          this.mountFailures.set(runId, { ...failures, ...res.inaccessible });
        }
        if (!ticket.hub_url) {
          const adds: HubFix[] = ticket.repos
            .map((r) => ({ name: repoNameFromUrl(r.url), url: r.url, base: r.base_branch }))
            .filter((r) => NAME_RE.test(r.name) && r.name !== '_hub_' && !hub.repos.some((h) => h.name === r.name))
            .map((r) => ({ action: 'hub_add' as const, name: r.name, url: r.url, base_branch: r.base }));
          for (const fix of adds) await session.removeDir(`/workspace/repos/${fix.name}`);
          if (adds.length > 0) await session.applyFixes(adds, ticket.target_branch, token);
        }
      } catch (err) {
        // The analysis below says what is still missing.
        this.agentEvent(run, 'hub.remount_failed', { error: String((err as Error).message || err).slice(0, 300) });
      }
      if (this.runRepo.get(runId)?.state === 'analyzing') this.startAnalysis(runId);
    } finally {
      this.approving.delete(runId);
    }
    return this.runRepo.get(runId)!;
  }

  /**
   * Create a run for a ticket. Rejects if the ticket already has an active run (M10).
   */
  createRun(ticketId: string): Run {
    const ticket = this.ticketRepo.get(ticketId);
    if (!ticket) {
      throw new NotFoundError(`Ticket '${ticketId}' not found`);
    }

    // M10: Refuse second active run per ticket
    const activeRuns = this.runRepo.listActive();
    const existingActive = activeRuns.find((r) => r.ticket_id === ticketId);
    if (existingActive) {
      throw new ValidationError(`Cannot create a new run: ticket '${ticketId}' already has an active run '${existingActive.id}'`);
    }

    const run = this.runRepo.create(ticketId);
    this.ticketRepo.updateStatus(ticketId, 'ready');
    return run;
  }

  /**
   * Start executing a run. Filters options so test-only options cannot be passed (P3 criterion 4).
   */
  async startRun(runId: string, options: StartRunOptions = {}): Promise<Run> {
    const filtered: StartRunOptions = {
      githubToken: typeof options?.githubToken === 'string' ? options.githubToken : undefined,
      allowExistingRemoteBranch: Boolean(options?.allowExistingRemoteBranch),
    };
    return this.internalStartRun(runId, filtered);
  }

  /**
   * L5: Test-only factory to start runs with mock/offline options.
   */
  async startRunForTest(runId: string, options: TestStartRunOptions = {}): Promise<Run> {
    return this.internalStartRun(runId, options);
  }

  /**
   * 2026-11-25-el-canal-bond-app-pr-va-por-docker-exec-fifo-en-el-contenedor-sin-red:
   * Dedicated per-run long-lived docker exec FIFO watcher for 'bond-app pr' channel.
   * Requires zero network reachability from container to host (works with ufw/firewalls
   * and Docker Desktop alike). Token is written via stdin (0600, runner) and validated
   * in constant time on each request; results are written back via stdin (0600, runner).
   */
  async ensureRunPrWatcher(
    runId: string,
    containerName: string
  ): Promise<{ token: string }> {
    const existing = this.runPrWatchers.get(runId);
    if (existing) {
      return { token: existing.token };
    }

    const token = crypto.randomBytes(32).toString('hex');
    const safeCompare = (a: string, b: string): boolean => {
      const bufA = Buffer.from(a);
      const bufB = Buffer.from(b);
      if (bufA.length !== bufB.length) return false;
      return crypto.timingSafeEqual(bufA, bufB);
    };

    const prEnvContent = `BOND_APP_PR_TOKEN=${token}\n`;
    await this.dockerClient.injectStdin(
      containerName,
      ['sh', '-c', 'mkdir -p /var/run/bond-app && chown runner:runner /var/run/bond-app && chmod 0700 /var/run/bond-app && cat > /var/run/bond-app/pr.env && chown runner:runner /var/run/bond-app/pr.env && chmod 0600 /var/run/bond-app/pr.env'],
      prEnvContent,
      'root'
    );

    if (typeof this.dockerClient.execStream !== 'function') {
      this.runPrWatchers.set(runId, { token, stop: () => {} });
      return { token };
    }

    const fifoReaderScript = [
      'trap "exit 0" TERM INT',
      'mkdir -p /var/run/bond-app',
      'chown runner:runner /var/run/bond-app',
      'chmod 0700 /var/run/bond-app',
      'FIFO="/var/run/bond-app/pr.fifo"',
      'rm -f "$FIFO"',
      'mkfifo -m 0600 "$FIFO"',
      'chown runner:runner "$FIFO"',
      'while true; do',
      '  if IFS= read -r line < "$FIFO"; then',
      '    printf "%s\\n" "$line"',
      '  fi',
      'done',
    ].join('\n');

    const handle = this.dockerClient.execStream(containerName, ['sh', '-c', fifoReaderScript], 'root');
    let stopped = false;
    let buffer = '';

    const writeResult = async (reqId: string, result: Record<string, unknown>) => {
      if (stopped) return;
      const resultPath = `/var/run/bond-app/pr-${reqId}.json`;
      try {
        await this.dockerClient.injectStdin(
          containerName,
          ['sh', '-c', `cat > "${resultPath}.tmp" && chown runner:runner "${resultPath}.tmp" && chmod 0600 "${resultPath}.tmp" && mv "${resultPath}.tmp" "${resultPath}"`],
          JSON.stringify(result),
          'root'
        );
      } catch {
        // the container may have stopped
      }
    };

    const handleLine = async (rawLine: string) => {
      // `<token> <reqId>` is `bond-app pr`; `<token> <reqId> <base64 json>` a LOOP P3 request.
      const match = /^([a-f0-9]+)\s+([A-Za-z0-9_-]{1,64})(?:\s+([A-Za-z0-9+/=]{1,8000}))?$/.exec(rawLine.trim());
      if (!match) return;
      const [, providedToken, reqId, payload] = match;
      if (!safeCompare(providedToken, token)) return;
      if (payload) {
        let req: Record<string, unknown>;
        try {
          req = JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
        } catch {
          return;
        }
        let out: Record<string, unknown> | null;
        try {
          if (req.kind === 'preview.open') {
            const lp = req.local_port !== undefined && req.local_port !== null ? Number(req.local_port) : undefined;
            const info = await this.openTunnel(runId, Number(req.port), lp);
            out = { ok: true, ...info };
          } else if (req.kind === 'preview.close') {
            const closed = await this.closeTunnel(runId, Number(req.port));
            out = { ok: true, closed };
          } else if (req.kind === 'preview.list') {
            out = { ok: true, tunnels: this.listTunnels(runId) };
          } else {
            out = await this.handleLoopRequest(runId, req, (r) => writeResult(reqId, r));
          }
        } catch (err) {
          out = { ok: false, message: String((err as Error).message || err) };
        }
        if (out) await writeResult(reqId, out);
        return;
      }

      let result: Record<string, unknown>;
      try {
        const delivered = await this.deliverRun(runId);
        const isSuccess = delivered.state === 'finished' && Boolean(delivered.pr_url);
        result = {
          ok: isSuccess,
          state: delivered.state,
          pr_url: delivered.pr_url,
          pr_number: delivered.pr_number,
          error: delivered.failure_reason,
        };
      } catch (err) {
        result = { ok: false, error: String((err as Error).message || err) };
      }

      if (stopped) return;
      const resultPath = `/var/run/bond-app/pr-${reqId}.json`;
      try {
        await this.dockerClient.injectStdin(
          containerName,
          ['sh', '-c', `cat > "${resultPath}.tmp" && chown runner:runner "${resultPath}.tmp" && chmod 0600 "${resultPath}.tmp" && mv "${resultPath}.tmp" "${resultPath}"`],
          JSON.stringify(result),
          'root'
        );
      } catch {
        // container may have stopped during delivery
      }
    };

    handle.stdout.on('data', (chunk: Buffer | string) => {
      if (stopped) return;
      buffer += chunk.toString();
      let idx: number;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (line.trim()) {
          void handleLine(line);
        }
      }
    });

    const stop = () => {
      if (stopped) return;
      stopped = true;
      handle.kill();
    };

    void handle.done.then(() => {
      if (!stopped && this.runPrWatchers.get(runId)?.stop === stop) {
        this.runPrWatchers.delete(runId);
      }
    });

    this.runPrWatchers.set(runId, { token, stop });
    return { token };
  }

  private async internalStartRun(runId: string, options: TestStartRunOptions = {}): Promise<Run> {
    const run = this.runRepo.get(runId);
    if (!run) {
      throw new NotFoundError(`Run '${runId}' not found`);
    }
    let ticket = this.ticketRepo.get(run.ticket_id);
    if (!ticket) {
      throw new NotFoundError(`Ticket '${run.ticket_id}' not found`);
    }

    // L1: Validate input BEFORE creating any resources (network, container, hc machine).
    // D20: an explicit token in the request wins; else the stored GitHub credential (the
    // user's gh session); without either the launch is refused (N4). It still reaches the
    // container only on stdin (D8).
    // P1 (plan bond-app-azure-jira): the clone token is the one of the repo's host — the
    // GitHub token as always, or the Azure DevOps PAT for an Azure Repos ticket.
    const onAzure = repoHostOf(ticket.repo_url) === 'azure';
    const githubToken = options.skipClone
      ? undefined
      : onAzure
        ? this.repoAccessFor(ticket.repo_url).token || undefined
        : options.githubToken || this.settingsRepo.getGitHubToken() || undefined;
    if (!options.skipClone) {
      if (!githubToken) {
        throw onAzure ? new AzureDevOpsCredentialMissingError() : new GitHubCredentialMissingError();
      }
      if (options.githubToken && !onAzure) this.runTokens.set(runId, options.githubToken);
      if (!validateRepoUrl(ticket.repo_url)) {
        throw new ValidationError(`Invalid repo_url '${ticket.repo_url}'`);
      }
    } else if (ticket.mode === 'hub') {
      throw new ValidationError('A hub run needs its repos: it cannot start without cloning');
    }

    // Validate transition: ready -> queued
    validateTransition(run.state, 'queued');
    this.runRepo.update(run.id, { state: 'queued' });
    this.ticketRepo.updateStatus(ticket.id, 'queued');
    this.eventBus.publish(run.id, ticket.id, 'run.state_changed', {
      run_id: run.id,
      ticket_id: ticket.id,
      old_state: run.state,
      new_state: 'queued',
      reason: null,
      timestamp: Date.now(),
    });

    this.startingRuns.add(runId);

    // P7 / P2: Registration with linked GitHub or Jira issue URL (read on host with session/credential, never in container)
    if (ticket.issue_url) {
      const isGh = validateGitHubIssueUrl(ticket.issue_url);
      const isJira = validateJiraIssueUrl(ticket.issue_url);
      if (!isGh && !isJira) {
        this.setState(run.id, 'queued', 'blocked', 'invalid_issue_url');
        this.startingRuns.delete(runId);
        return this.runRepo.get(run.id)!;
      }
      if (isGh) {
        const { owner, repo, issueNumber } = parseGitHubIssueUrl(ticket.issue_url);
        // La historia solo se inyecta si el ticket no trae ya una (check del alta
        // <<Llevar el cuerpo de la issue>>): desmarcado = story vacía = sin re-fetch.
        // Solo re-fetch si no hay historia alguna (ticket antiguo o URL manual: null). Un ""
        // explícito significa «cuerpo desmarcado a propósito»: no se fetchea ni se inyecta.
        if (ticket.story === null || ticket.story === undefined) {
          const token = githubToken || this.settingsRepo.getGitHubToken() || '';
          try {
            const issue = await this.github.getIssue(token, owner, repo, issueNumber);
            const updated = this.ticketRepo.update(ticket.id, {
              story: issue.title + (issue.body ? '\n\n' + issue.body : ''),
              title: ticket.title || issue.title,
            });
            if (updated) ticket = updated;
          } catch (err) {
            const msg = String((err as Error).message || err);
            this.setState(run.id, 'queued', 'blocked', `issue_inaccessible: ${msg}`);
            this.startingRuns.delete(runId);
            return this.runRepo.get(run.id)!;
          }
        }
      } else if (isJira) {
        const { site, issueKey } = parseJiraIssueUrl(ticket.issue_url);
        const cred = this.settingsRepo.getJiraCredential();
        // P2 review: the stored token never travels to a site other than the configured
        // one (both normalized). A mismatch means the linked issue belongs to another
        // Jira Cloud site: block instead of sending credentials there.
        if (cred && normalizeJiraSite(cred.site) !== normalizeJiraSite(site)) {
          this.setState(run.id, 'queued', 'blocked', 'issue_inaccessible: jira_site_mismatch');
          this.startingRuns.delete(runId);
          return this.runRepo.get(run.id)!;
        }
        if (ticket.story === null || ticket.story === undefined) {
          if (!cred) {
            this.setState(run.id, 'queued', 'blocked', 'issue_inaccessible: jira_not_configured');
            this.startingRuns.delete(runId);
            return this.runRepo.get(run.id)!;
          }
          try {
            const issue = await this.jira.getIssue(site, cred.email, cred.token, issueKey);
            const updated = this.ticketRepo.update(ticket.id, {
              story: issue.summary + (issue.description ? '\n\n' + issue.description : ''),
              title: ticket.title || issue.summary,
            });
            if (updated) ticket = updated;
          } catch (err) {
            const msg = String((err as Error).message || err);
            this.setState(run.id, 'queued', 'blocked', `issue_inaccessible: ${msg}`);
            this.startingRuns.delete(runId);
            return this.runRepo.get(run.id)!;
          }
        }
      }
    }

    // P4 (plan bond-app-ajustes-imagen): «Docker en el run» needs the image's docker group.
    if (ticket.docker === true) {
      let tools: string[] | undefined;
      try {
        tools = (await this.dockerClient.inspectRunnerImage(this.config.runnerImage)).tools;
      } catch {}
      if (tools && !tools.includes('docker')) {
        this.setState(run.id, 'queued', 'blocked', DOCKER_REQUIRED);
        this.startingRuns.delete(runId);
        return this.runRepo.get(run.id)!;
      }
    }

    // Issue #4 (P2): «Login de Azure» without a usable session: BLOCKED before launch.
    const azureProblem = this.azureLoginProblem(ticket);
    if (azureProblem) {
      this.setState(run.id, 'queued', 'blocked', azureProblem);
      this.startingRuns.delete(runId);
      return this.runRepo.get(run.id)!;
    }

    // P2: an agent that needs its own login (agy, claude) without a stored one: BLOCKED before launch
    if (LOGIN_REQUIRED[ticket.agent] && !this.settingsRepo.getCredential(ticket.agent)) {
      this.setState(run.id, 'queued', 'blocked', LOGIN_REQUIRED[ticket.agent]);
      this.startingRuns.delete(runId);
      return this.runRepo.get(run.id)!;
    }

    const assertQueued = () => {
      const current = this.runRepo.get(runId);
      if (!current || current.state !== 'queued') {
        throw new Error(
          `Run '${runId}' aborted during start: run state is '${current?.state}' (no longer 'queued')`
        );
      }
    };

    let containerName: string | undefined;
    let startError: unknown = null;

    try {
      assertQueued();

      const extraMounts = [...(options.extraMounts ?? [])];
      // «Navegador del host»: this run's downloads, read-only (its own folder, never shared).
      if (ticket.host_browser === true) {
        extraMounts.push(`${this.hostBrowser.prepareRunDownloads(run.id)}:/home/runner/descargas:ro`);
        extraMounts.push(`${this.hostBrowser.prepareRunCaptures(run.id)}:/home/runner/capturas:ro`);
      }

      // 1. Create dedicated user-defined network and exclusive workspace volume per run
      const networkName = await this.dockerClient.createNetwork(run.id, this.config.instanceId);
      const workspaceVolume = typeof this.dockerClient.ensureWorkspaceVolume === 'function'
        ? await this.dockerClient.ensureWorkspaceVolume(run.id, this.config.instanceId)
        : undefined;

      assertQueued();

      // 2. Provision Docker container attached to dedicated network
      const containerInfo = await this.dockerClient.createAndStartContainer({
        runId: run.id,
        ticketId: ticket.id,
        instanceId: this.config.instanceId,
        image: this.config.runnerImage,
        network: networkName,
        cpus: this.config.cpus,
        memory: ticketMemory(ticket, this.config.memory),
        pidsLimit: this.config.pidsLimit,
        extraMounts,
        docker: ticket.docker === true,
        workspaceVolume,
      });

      containerName = containerInfo.containerName;
      this.runRepo.update(run.id, {
        container_id: containerInfo.containerId,
        container_name: containerInfo.containerName,
      });

      assertQueued();

      // 3. Healthcheck
      const healthy = await this.dockerClient.waitForHealthy(containerInfo.containerName);
      if (!healthy) {
        throw new Error('Container failed healthcheck');
      }

      assertQueued();

      // P7 / D6-rev (2026-11-25): per-run docker exec FIFO watcher + 0600 token via stdin + CLI
      await this.ensureRunPrWatcher(run.id, containerInfo.containerName);


      await this.installBondAppCli(containerInfo.containerName);

      // Offline git rewrites for tests (L5), before any clone.
      if (!options.skipClone && options.gitInsteadOf) {
        await this.dockerClient.exec(
          containerInfo.containerName,
          ['git', 'config', '--system', '--add', 'safe.directory', '*'],
          undefined,
          15000
        );
        for (const [url, target] of Object.entries(options.gitInsteadOf)) {
          await this.dockerClient.exec(
            containerInfo.containerName,
            ['git', 'config', '--system', `url.${target}.insteadOf`, url],
            undefined,
            15000
          );
          await this.dockerClient.exec(
            containerInfo.containerName,
            ['git', 'config', '--system', `url.${target}/.insteadOf`, `${url}/`],
            undefined,
            15000
          );
        }
      }

      // 4. Clone and Branch Checkout (Criterion 4, 10, M1, D14, N4, M-C). P5: a hub run
      // mounts its hub instead (below, after the hc machine).
      if (!options.skipClone && ticket.mode === 'single') {
        const cloneRes = await this.dockerClient.injectStdin(
          containerInfo.containerName,
          ['sh', '-c', 'if [ "$1" = "--" ]; then shift; fi; exec runner-clone "$@"', '--', '--', ticket.repo_url, '/workspace/repo'],
          githubToken!
        );
        if (cloneRes.exitCode !== 0) {
          throw new Error(`Git clone failed with code ${cloneRes.exitCode}: ${cloneRes.stderr}`);
        }

        assertQueued();

        // N4, D14, M-C: Branch checkout from origin/<base_branch> (or origin/<target_branch> for PR/branch tickets, D4)
        const targetBranch = ticket.target_branch || `feat/${ticket.id}`;
        const baseBranch = ticket.base_branch || 'main';
        const fromRemoteBranch = Boolean(ticket.source_pr_url);

        if (!fromRemoteBranch && !options.allowExistingRemoteBranch) {
          // M-C: Use local rev-parse to check remote branch existence locally and fail closed
          const revParseRes = await this.dockerClient.exec(
            containerInfo.containerName,
            ['git', '-C', '/workspace/repo', 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${targetBranch}`],
            'runner',
            15000
          );
          if (revParseRes.exitCode === 0) {
            throw new ValidationError(`Remote branch '${targetBranch}' already exists on origin (N4)`);
          } else if (revParseRes.exitCode > 1) {
            throw new Error(`Failed to check remote branch: ${revParseRes.stderr}`);
          }
        }

        const startPoint = fromRemoteBranch ? `origin/${targetBranch}` : `origin/${baseBranch}`;
        const branchRes = await this.dockerClient.exec(
          containerInfo.containerName,
          // --no-track: the run's branch never follows its base (a bare `git pull`/`push` would
          // hit main). A PR's branch follows its own remote branch.
          ['git', '-C', '/workspace/repo', 'checkout', '--no-track', '-B', targetBranch, startPoint],
          'runner',
          15000
        );
        if (branchRes.exitCode !== 0) {
          throw new Error(`Git branch checkout failed with code ${branchRes.exitCode}: ${branchRes.stderr}`);
        }
        if (fromRemoteBranch) {
          await this.dockerClient.exec(containerInfo.containerName,
            ['git', '-C', '/workspace/repo', 'branch', `--set-upstream-to=origin/${targetBranch}`, targetBranch], 'runner', 15000);
        }
        await this.prepareGit(containerInfo.containerName, ticket, { repos: [{ dir: '/workspace/repo', base: baseBranch }], withCredentials: true, runId: run.id });

        assertQueued();
      }

      // 5. Inject Agent credentials (D7, M7, L6). P5 review M-1: a hub run gets them only
      // when its team starts, after the analysis (the hub agent reads untrusted content).
      // All configured credentials go into every run: the ticket's agent may delegate to
      // another one inside the container (bond team panes), and they all belong to the user.
      if (ticket.mode !== 'hub') {
        await this.injectCredentials(containerInfo.containerName, this.allConfiguredAgents());
        await this.startHeadroomForPi(containerInfo.containerName, ticket);
        // Issue #4 (P2): the person's Azure session, when the ticket asks («Login de Azure»).
        await this.injectAzureLogin(containerInfo.containerName, ticket);
      }
      // P0 (plan bond-app-azure-jira): the BASH_ENV script always (the hc core starts with
      // it); the agent credentials too, except in a hub before its team starts (M-1).
      await this.prepareAgentEnv(containerInfo.containerName, '/home/runner', ticket.mode !== 'hub');
      // «Navegador del host»: a hub gets it with the team (after the analysis), like the rest.
      if (ticket.mode !== 'hub') {
        await this.injectHostBrowser(containerInfo.containerName, ticket, run.id);
        await this.injectArtifactsSkill(containerInfo.containerName);
      }

      assertQueued();

      // 6. P3 (D19): register the container as an hc machine (docker exec, no SSH) and start
      // the agent in an hc terminal there as `runner`. The machine name is stored BEFORE it
      // is added, so every teardown path (start failure, cancel, reconcile) forgets it.
      const hcMachine = machineNameForRun(run.id);
      this.runRepo.update(run.id, { hc_machine: hcMachine });
      await this.hcClient.addMachine(hcMachine, containerInfo.containerName);

      assertQueued();

      if (ticket.mode === 'hub') {
        // P5: mount (or create) the hub, then analyse it in the background: the start
        // answers once the run is `analyzing`; the team only starts if the hub is complete.
        const session = new HubSession(this.dockerClient, containerInfo.containerName);
        await session.prepare(this.settingsRepo.getGitHubSummary().login);
        assertQueued();
        // Review H3: every repo mounted refreshes the run, so the queued watchdog (which
        // looks at updated_at) does not kill a hub with many repos halfway.
        session.onProgress = () => {
          assertQueued();
          this.runRepo.update(run.id, {});
        };
        const tokenForRepo = (url: string) =>
          repoHostOf(url) === 'github' && options.githubToken ? options.githubToken : this.repoAccessFor(url, runId).token;
        const mounted = ticket.hub_url
          ? await session.mountExisting(
              ticket.hub_url,
              ticket.hub_base || 'main',
              tokenForRepo,
              ticket.source_pr_url ? ticket.target_branch : undefined
            )
          : await session.createHub(ticket, tokenForRepo);
        this.mountFailures.set(runId, mounted.inaccessible);
        assertQueued();
        if (!this.setState(run.id, 'queued', 'analyzing', null, { started_at: new Date().toISOString() })) {
          assertQueued();
        }
        this.startAnalysis(run.id);
        return this.runRepo.get(run.id)!;
      }

      if (!options.skipClone) {
        await this.bondifyRepo(containerInfo.containerName, ticket, run.id);
        await this.syncBondRepo(containerInfo.containerName, ticket, run.id);
      }

      assertQueued();

      const agentCwd = options.skipClone ? '/workspace' : '/workspace/repo';
      const hcTerminal = await this.hcClient.startTerminal(hcMachine, await this.resolveAgentCommand(containerInfo.containerName, ticket), agentCwd);
      this.runRepo.update(run.id, { hc_terminal: hcTerminal });
      await this.hcClient.assertTerminalAlive(hcTerminal);

      assertQueued();

      // 7. Atomic transition: queued -> running (N2)
      const { updated, run: runningRun } = this.runRepo.updateStateConditionally(
        run.id,
        'queued',
        'running',
        { started_at: new Date().toISOString() }
      );

      if (!updated) {
        assertQueued(); // throws abort error
      }

      this.ticketRepo.updateStatus(ticket.id, 'running');
      this.eventBus.publish(run.id, ticket.id, 'run.state_changed', {
        run_id: run.id,
        ticket_id: ticket.id,
        old_state: 'queued',
        new_state: 'running',
        reason: null,
        timestamp: Date.now(),
      });

      return runningRun!;
    } catch (err: unknown) {
      startError = err;
      throw err;
    } finally {
      try {
        if (startError) {
          this.runTokens.delete(runId);
          this.mountFailures.delete(runId);
          this.analysisNotes.delete(runId);
          // M-D: Teardown resources unconditionally in finally
          try {
            await this.teardownRunResources(runId, containerName);
          } catch {
            // teardown failure sets cleanup_pending in DB
          }

          // L2: Wait for in-flight termination so we do not race with concurrent cancelRun
          while (this.inFlightTerminations.has(runId)) {
            await new Promise((r) => setTimeout(r, 20));
          }

          // L2: Mark run failed if not already terminal, preserving any concurrent cancellation reason
          const latest = this.runRepo.get(runId);
          if (latest && latest.state !== 'failed' && latest.state !== 'pr_ready') {
            const oldState = latest.state;
            const failureReason =
              this.cancellationRequested.has(runId)
                ? 'cancelled'
                : startError instanceof ValidationError
                  ? 'validation_error'
                  : startError instanceof HubMountError
                    ? 'hub_mount_failed'
                    : startError instanceof HcError && startError.kind === 'agent_exited'
                      ? 'agent_exited'
                      : 'container_error';
            if (startError instanceof HubMountError) {
              this.agentEvent(latest, 'hub.mount_failed', { error: startError.message.slice(0, 300) });
            }
            // The start error used to be lost (only the launch dialog saw it): keep it as an
            // event and in the orchestrator's log, so a failed run says why.
            const message = startError instanceof Error ? startError.message : String(startError);
            this.agentEvent(latest, 'run.start_failed', { reason: failureReason, error: message.slice(0, 500) });
            console.error(`[bond-app] run ${runId} failed to start (${failureReason}): ${message}`);
            const { updated } = this.runRepo.updateStateConditionally(
              runId,
              oldState,
              'failed',
              {
                failure_reason: failureReason,
                finished_at: new Date().toISOString(),
              }
            );
            if (updated) {
              this.ticketRepo.updateStatus(ticket.id, 'failed');
              this.eventBus.publish(runId, ticket.id, 'run.state_changed', {
                run_id: runId,
                ticket_id: ticket.id,
                old_state: oldState,
                new_state: 'failed',
                reason: failureReason,
                timestamp: Date.now(),
              });
            }
          }
        }
      } finally {
        this.startingRuns.delete(runId);
        this.cancellationRequested.delete(runId);
      }
    }
  }

  /** Initial prompt text for a ticket, adding PR/branch context when `source_pr_url` is set. */
  private initialPromptFor(ticket: Ticket, promptOverride?: string): string {
    if (promptOverride !== undefined) return promptOverride.trim();
    const parts: string[] = [];
    if (ticket.source_pr_url) {
      const ref = parseSourceUrl(ticket.source_pr_url);
      if (ref?.kind === 'pr') {
        parts.push(
          `Trabajas sobre la PR ${ticket.source_pr_url} (${ticket.title}), en su rama '${ticket.target_branch}'. Al entregar, tus commits se subirán a esta rama y la PR existente se actualizará.`
        );
      } else {
        parts.push(`Trabajas sobre la rama existente '${ticket.target_branch}' (${ticket.source_pr_url}).`);
      }
      if (ticket.story?.trim()) parts.push(ticket.story.trim());
      else if (ticket.description?.trim()) parts.push(ticket.description.trim());
      if (ticket.prompt?.trim()) parts.push(ticket.prompt.trim());
      return parts.join('\n\n');
    }
    return [ticket.story ?? '', ticket.prompt ?? ''].filter((s) => s.trim()).join('\n\n').trim();
  }

  /**
   * P3: the command for the run's hc terminal: BOND_APP_AGENT_COMMAND if set, else the
   * ticket's agent with the ticket prompt as its first message (interactive, so the user
   * can watch and steer it from herdr-app).
   */
  agentCommandFor(ticket: Ticket, promptOverride?: string): string[] {
    if (this.config.agentCommand && this.config.agentCommand.length > 0) {
      return [...this.config.agentCommand];
    }
    if (!isValidAgent(ticket.agent)) {
      throw new ValidationError(`Unsupported agent '${ticket.agent}'`);
    }
    const prompt = this.initialPromptFor(ticket, promptOverride);
    // P4 & D-M1: the ticket's model for pi (`--model provider/id`), or default_model if ticket has none.
    const defaultModel = ticket.agent === 'pi' ? this.settingsRepo?.getSetupSelection?.()?.default_model : null;
    const model = ticket.agent === 'pi' ? (ticket.model || defaultModel) : null;
    if (ticket.agent === 'pi' && model) {
      return prompt ? ['pi', '--model', model, prompt] : ['pi', '--model', model];
    }
    return prompt ? [ticket.agent, prompt] : [ticket.agent];
  }

  /**
   * Workaround (herdr 0.9.3, reportado upstream): `agent.start` falla si un elemento del
   * argv del agente contiene `\n`, y bond se queda en la shell sin agente. Un prompt
   * multilínea nunca viaja como argumento: para pi se escribe a TASK_FILE en el contenedor
   * y el agente arranca con `@fichero` + una instrucción de una línea; otros agentes
   * reciben el prompt con los saltos colapsados a espacios (mejor esfuerzo). Los prompts
   * de una línea viajan literales como siempre.
   */
  static readonly TASK_FILE = '/home/runner/.bond-task.md';

  private async writeTaskFile(containerName: string, prompt: string): Promise<boolean> {
    try {
      const res = await this.dockerClient.injectStdin(
        containerName,
        ['sh', '-c', `cat > ${Orchestrator.TASK_FILE}`],
        prompt
      );
      return res.exitCode === 0;
    } catch {
      return false;
    }
  }

  /** Elementos del argv con el prompt inicial, garantizados sin `\n`. */
  async promptArgvFor(
    containerName: string | null | undefined,
    ticket: Ticket,
    promptOverride?: string
  ): Promise<string[]> {
    const prompt = this.initialPromptFor(ticket, promptOverride);
    if (!prompt) return [];
    if (!prompt.includes('\n')) return [prompt];
    if (ticket.agent === 'pi' && containerName && (await this.writeTaskFile(containerName, prompt))) {
      return [`@${Orchestrator.TASK_FILE}`, 'Trabaja la tarea del ticket adjunta en el fichero.'];
    }
    return [prompt.replace(/\s*\n\s*/g, ' ')];
  }

  /** Comando pelado (sin bond) a partir de los elementos de prompt ya resueltos. */
  bareAgentCommand(ticket: Ticket, promptArgv: string[]): string[] {
    if (this.config.agentCommand && this.config.agentCommand.length > 0) {
      return [...this.config.agentCommand];
    }
    if (!isValidAgent(ticket.agent)) {
      throw new ValidationError(`Unsupported agent '${ticket.agent}'`);
    }
    if (ticket.agent !== 'pi') {
      // Unattended in the run's container (LOOP P0: one table for every launch, agent-flags.ts).
      // agy and copilot take the first message after `-i`, and only with one: a bare `-i`
      // makes agy print its usage and exit 2.
      return [ticket.agent, ...unattendedFlags(ticket.agent).before, ...promptArgs(ticket.agent, promptArgv)];
    }
    const defaultModel = ticket.agent === 'pi' ? this.settingsRepo?.getSetupSelection?.()?.default_model : null;
    const model = ticket.agent === 'pi' ? (ticket.model || defaultModel) : null;
    const head = ticket.agent === 'pi' && model ? [ticket.agent, '--model', model] : [ticket.agent];
    return [...head, ...promptArgv];
  }

  /**
   * P4 (D-U): Auto-bondify repository if it lacks .bond/bond.toml.
   * If config.runnerLauncher === 'bond' and ticket.bondify !== false:
   * Probes `command -v bond >/dev/null 2>&1 && [ ! -f /workspace/repo/.bond/bond.toml ]`.
   * If true, runs in /workspace/repo `bond init --yes --agents <ticket.agent>`, then commits
   * the MINIMAL bondification à la bond-hub: only `.bond/bond.toml` (and `AGENTS.md` when bond
   * init created or modified it). The runtime output of bond init (`.agents/`, `.pi/`, ...)
   * stays on disk for the agent but is appended to `.git/info/exclude` so neither this commit
   * nor the agent's own `git add -A` ever carries it into the PR.
   * Emits agentEvent on completion or failure.
   *
   * Pi non-interactive trust: /workspace is already trusted in /home/runner/.pi/agent/trust.json
   * (baked into the runner image in runner/Dockerfile via runner/pi-trust.json). Because pi and
   * bond match the nearest ancestor directory when checking trust, any path inside /workspace/repo
   * inherits project trust automatically without user prompts or confirmation dialogs.
   *
   * If .bond/bond.toml already exists, does nothing.
   * If ticket.bondify === false, does not probe at all.
   * If bond init or commit fails, logs and records an event, but continues without throwing.
   */
  async bondifyRepo(
    containerName: string | null | undefined,
    ticket: Ticket,
    runId: string
  ): Promise<boolean> {
    if (this.config.runnerLauncher !== 'bond' || ticket.bondify === false || !containerName) {
      return false;
    }

    try {
      const probe = await this.dockerClient.exec(
        containerName,
        ['sh', '-c', 'command -v bond >/dev/null 2>&1 && [ ! -f /workspace/repo/.bond/bond.toml ]'],
        'runner',
        15000
      );
      if (probe.exitCode !== 0) {
        return false;
      }

      const initRes = await this.dockerClient.exec(
        containerName,
        ['sh', '-c', `cd /workspace/repo && bond init --yes --agents ${ticket.agent}`],
        'runner',
        30000
      );
      if (initRes.exitCode !== 0) {
        if (this.eventBus) {
          const run = this.runRepo?.get?.(runId);
          if (run) {
            this.agentEvent(run, 'bond.init_failed', { exitCode: initRes.exitCode, stderr: initRes.stderr });
          } else {
            this.eventBus.publish(runId, ticket.id, 'agent.event', {
              run_id: runId,
              ticket_id: ticket.id,
              event: 'bond.init_failed',
              exitCode: initRes.exitCode,
              stderr: initRes.stderr,
            });
          }
        }
        return false;
      }

      const commitRes = await this.dockerClient.exec(
        containerName,
        [
          'sh',
          '-c',
          'cd /workspace/repo && printf "%s\\n" /.agents/ /.pi/ /.claude/ /.codex/ >> .git/info/exclude'
            + ' && git add .bond/bond.toml'
            + ' && { git add AGENTS.md 2>/dev/null || true; }'
            + ' && { git diff --cached --quiet || git -c user.name=bond-app -c user.email=bond-app@localhost commit -q -m "chore: bond init"; }',
        ],
        'runner',
        15000
      );
      if (commitRes.exitCode !== 0) {
        if (this.eventBus) {
          const run = this.runRepo?.get?.(runId);
          if (run) {
            this.agentEvent(run, 'bond.commit_failed', { exitCode: commitRes.exitCode, stderr: commitRes.stderr });
          } else {
            this.eventBus.publish(runId, ticket.id, 'agent.event', {
              run_id: runId,
              ticket_id: ticket.id,
              event: 'bond.commit_failed',
              exitCode: commitRes.exitCode,
              stderr: commitRes.stderr,
            });
          }
        }
        return false;
      }

      if (this.eventBus) {
        const run = this.runRepo?.get?.(runId);
        if (run) {
          this.agentEvent(run, 'bond.init_done', { agent: ticket.agent, commit: 'chore: bond init' });
        } else {
          this.eventBus.publish(runId, ticket.id, 'agent.event', {
            run_id: runId,
            ticket_id: ticket.id,
            event: 'bond.init_done',
            agent: ticket.agent,
            commit: 'chore: bond init',
          });
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Decision 2026-11-25 (usuario: «una vez usemos las nuevas skills de bond, esas quedan en el
   * repo»): before the agent starts, `bond sync` with the image's bond in a repo that already
   * uses bond, and what it rewrote (catalog skills, agent config, manifest, AGENTS.md) goes in
   * its own commit, `chore: bond sync (bond X.Y.Z)`, signed with the person's identity. The
   * PR carries it apart from the ticket's work and the agent starts on a clean tree (before,
   * `bond tui` synced after the start and the changes ended up mixed in the delivery).
   * Only on a clean tree; a failure is an event, never a stop. Returns whether it committed.
   */
  async syncBondRepo(containerName: string | null | undefined, ticket: Ticket, runId: string): Promise<boolean> {
    if (this.config.runnerLauncher !== 'bond' || ticket.bondify === false || !containerName) return false;
    try {
      const res = await this.dockerClient.exec(
        containerName,
        ['sh', '-c', BOND_SYNC_COMMIT_SCRIPT],
        'runner',
        60000
      );
      const run = this.runRepo?.get?.(runId);
      const committed = /^committed$/m.test(res.stdout);
      if (res.exitCode !== 0) {
        if (run) this.agentEvent(run, 'bond.sync_failed', { exitCode: res.exitCode, stderr: String(res.stderr).slice(0, 500) });
        return false;
      }
      if (committed && run) this.agentEvent(run, 'bond.sync_done', { commit: /^message=(.*)$/m.exec(res.stdout)?.[1] ?? 'chore: bond sync' });
      return committed;
    } catch {
      return false;
    }
  }

  /**
   * D-G (image plan): the launch command is `bond tui --agent <agente>` - bond is the
   * harness (skills, AGENTS.md, sync, decisions, the rich agent bar); the ticket prompt
   * travels after `--` so it reaches the agent as its first message (runner/SPIKE-BOND.md).
   * Falls back to the bare launcher (agentCommandFor) when runner_launcher is "pi", an
   * explicit BOND_APP_AGENT_COMMAND wins, the image has no bond with `tui`, or the clone
   * is not a bond repo - there bond would stop to offer `bond init`.
   */
  async resolveAgentCommand(
    containerName: string | null | undefined,
    ticket: Ticket,
    promptOverride?: string
  ): Promise<string[]> {
    // Workaround herdr: el argv nunca lleva '\n' (ver promptArgvFor); se resuelve antes
    // porque escribir el fichero de tarea necesita el contenedor.
    const promptArgv = await this.promptArgvFor(containerName, ticket, promptOverride);
    if (this.config.runnerLauncher !== 'bond' || this.config.agentCommand || !containerName) {
      return this.bareAgentCommand(ticket, promptArgv);
    }
    try {
      const probe = await this.dockerClient.exec(containerName, [
        'sh', '-c',
        'command -v bond >/dev/null 2>&1 && bond tui --help >/dev/null 2>&1 && [ -f "/workspace/repo/.bond/bond.toml" ]',
      ]);
      if (probe.exitCode !== 0) return this.bareAgentCommand(ticket, promptArgv);
    } catch {
      return this.bareAgentCommand(ticket, promptArgv);
    }
    if (!isValidAgent(ticket.agent)) {
      throw new ValidationError(`Unsupported agent '${ticket.agent}'`);
    }
    const argv = ['bond', 'tui', '--agent', ticket.agent, '--'];
    // P4 (D-D) & D-M1: el modelo solo aplica a pi; default_model si el ticket no trae modelo.
    const defaultModel = ticket.agent === 'pi' ? this.settingsRepo?.getSetupSelection?.()?.default_model : null;
    const model = ticket.agent === 'pi' ? (ticket.model || defaultModel) : null;
    if (ticket.agent === 'pi' && model) argv.push('--model', model);
    argv.push(...unattendedFlags(ticket.agent).before, ...promptArgs(ticket.agent, promptArgv));
    return argv;
  }

  /**
   * Teardown the run's hc machine, container and network (N1, M3, M4, P3).
   * The hc machine is forgotten first; the container and network are removed even if
   * that fails, and the failure is rethrown so the run stays cleanup_pending and the
   * periodic sweep retries it.
   */
  async teardownRunResources(runId: string, containerName?: string | null): Promise<void> {
    const w = this.runPrWatchers.get(runId);
    if (w) {
      try { w.stop(); } catch {}
      this.runPrWatchers.delete(runId);
    }

    await this.portTunnels.closeRun(runId).catch(() => {});

    const cName = containerName || `bond-app-${runId}`;
    const nName = `bond-net-${runId}`;
    const hcMachine = this.runRepo.get(runId)?.hc_machine || null;

    let hcError: unknown = null;
    if (hcMachine) {
      try {
        await this.hcClient.removeMachine(hcMachine);
      } catch (err) {
        hcError = err;
      }
    }

    try {
      await this.dockerClient.stopAndRemoveContainer(cName, nName);
      if (typeof this.dockerClient.removeVolume === 'function') {
        await this.dockerClient.removeVolume(workspaceVolumeName(runId));
      }
    } catch (err: unknown) {
      const e = err as { stderr?: string; message?: string };
      const msg = (e.stderr || e.message || '').toLowerCase();
      if (!msg.includes('no such container') && !msg.includes('not found')) {
        this.runRepo.update(runId, { cleanup_pending: true });
        throw err;
      }
    }

    if (hcError) {
      this.runRepo.update(runId, { cleanup_pending: true });
      throw hcError;
    }
    if (hcMachine) {
      this.runRepo.update(runId, { hc_machine: null, hc_terminal: null });
    }
  }

  /**
   * Criterion 5 & N1, L2: Cancel a run.
   * Delegates to terminateRun to guarantee single-path teardown, conditional updates, and event consistency.
   */
  async cancelRun(runId: string, reason: FailureReason = 'cancelled'): Promise<{ durationMs: number; run: Run }> {
    const run = this.runRepo.get(runId);
    if (!run) {
      throw new NotFoundError(`Run '${runId}' not found`);
    }

    const t0 = Date.now();

    // If run is already in terminal state, teardown and return current run without overwriting state/reason (L1, L2)
    if (run.state === 'failed' || run.state === 'pr_ready') {
      await this.teardownRunResources(runId, run.container_name);
      return { durationMs: Date.now() - t0, run: this.runRepo.get(runId)! };
    }

    this.cancellationRequested.add(runId);
    try {
      const updated = await this.terminateRun(runId, 'failed', reason);
      return {
        durationMs: Date.now() - t0,
        run: updated,
      };
    } finally {
      if (!this.startingRuns.has(runId)) {
        this.cancellationRequested.delete(runId);
      }
    }
  }

  /**
   * Ticket 4ba169ec: change a ticket's container memory (whole GiB, or null to inherit the
   * orchestrator's BOND_APP_MEMORY). New runs pick it up at creation; a run already up gets
   * the new limit through `docker update` without a restart.
   */
  async setTicketMemory(ticketId: string, memoryGib: unknown): Promise<{ ticket: Ticket; appliedTo?: string }> {
    const gib = normalizeMemoryGib(memoryGib);
    const ticket = this.ticketRepo.update(ticketId, { memory_gib: gib });
    if (!ticket) {
      throw new NotFoundError(`Ticket '${ticketId}' not found`);
    }
    const active = this.runRepo.listActive().find((r) => r.ticket_id === ticketId && r.container_name);
    if (active?.container_name) {
      // Back to inheriting: the running container goes back to the orchestrator's memory.
      await this.dockerClient.updateContainerMemory(active.container_name, gib ? `${gib}g` : this.config.memory);
      return { ticket, appliedTo: active.container_name };
    }
    return { ticket };
  }

  /**
   * P7 Criterion 5: delete a ticket and all its runs in any column.
   * Cleans up Docker container, network, hc machine, worktrees, and local branch.
   * In Finished: checks remote branch 'feat/<ticket>' on GitHub:
   * - if merged into base: deletes remote branch from GitHub.
   * - if not merged: throws UnmergedBranchError unless options.force is true (borrar igualmente).
   */
  async deleteTicket(ticketId: string, options: { force?: boolean } = {}): Promise<{ success: boolean }> {
    const ticket = this.ticketRepo.get(ticketId);
    if (!ticket) {
      throw new NotFoundError(`Ticket '${ticketId}' not found`);
    }

    const runs = this.runRepo.list({ ticketId });
    const isFinished = ticket.status === 'finished' || ticket.status === 'pr_ready' || runs.some((r) => r.state === 'finished' || r.state === 'pr_ready');

    if (isFinished) {
      const token = this.settingsRepo.getGitHubToken() || '';
      const reposToCheck = new Set<string>();
      if (ticket.mode === 'hub') {
        const latestRun = runs[0];
        if (latestRun?.repo_states) {
          for (const st of Object.values(latestRun.repo_states)) {
            if (st.status === 'pushed' || st.status === 'pr_opened') reposToCheck.add(st.url);
          }
        }
        if (reposToCheck.size === 0) {
          for (const r of ticket.repos) reposToCheck.add(r.url);
          if (ticket.hub_url) reposToCheck.add(ticket.hub_url);
        }
      } else {
        reposToCheck.add(ticket.repo_url);
      }

      const branch = ticket.target_branch;
      const base = ticket.base_branch || 'main';

      {
        const unmerged: string[] = [];
        const toDelete: Array<ReturnType<Orchestrator['repoAccessFor']>> = [];

        for (const repoUrl of reposToCheck) {
          // P1 (plan bond-app-azure-jira): GitHub or Azure Repos, each with its own token.
          if (!validateRepoUrl(repoUrl)) continue;
          const access = this.repoAccessFor(repoUrl);
          if (!access.token) continue;

          let exists = false;
          try {
            exists = await access.branchExists(branch);
          } catch {
            continue;
          }

          if (exists) {
            let merged = false;
            try {
              merged = await access.branchMerged(branch, base);
            } catch {
              // Fail closed: if check fails or throws, treat as unmerged so user work is protected
              merged = false;
            }

            if (!merged) {
              unmerged.push(access.label);
            }
            toDelete.push(access);
          }
        }

        if (unmerged.length > 0 && !options.force) {
          throw new UnmergedBranchError(unmerged.join(', '), branch, base);
        }

        for (const access of toDelete) {
          try {
            await access.deleteBranch(branch);
          } catch {
            // ignore API errors
          }
        }
      }
    }

    for (const r of runs) {
      try {
        await this.teardownRunResources(r.id, r.container_name);
      } catch {}
      this.runRepo.delete(r.id);
    }

    try {
      this.eventBus.eventRepo.deleteByTicketId(ticketId);
    } catch {}

    this.ticketRepo.delete(ticketId);
    return { success: true };
  }

  /**
   * P7: preview what will be deleted and check remote branches merge status.
   */
  async getDeletePreview(ticketId: string): Promise<{
    ticket_id: string;
    ticket_title: string;
    container: string | null;
    container_name: string | null;
    network: string | null;
    hc_machine: string | null;
    local_branch: string;
    local_branches: string[];
    worktrees: string[];
    remote_branches: Array<{ repo: string; branch: string; base: string; exists: boolean; merged: boolean }>;
    requires_force: boolean;
  }> {
    const ticket = this.ticketRepo.get(ticketId);
    if (!ticket) throw new NotFoundError(`Ticket '${ticketId}' not found`);

    const runs = this.runRepo.list({ ticketId });
    const latestRun = runs[0] ?? null;
    const isFinished = ticket.status === 'finished' || ticket.status === 'pr_ready' || runs.some((r) => r.state === 'finished' || r.state === 'pr_ready');

    const remoteBranches: Array<{ repo: string; branch: string; base: string; exists: boolean; merged: boolean }> = [];
    let requiresForce = false;

    if (isFinished) {
      const token = this.settingsRepo.getGitHubToken() || '';
      const reposToCheck = new Set<string>();
      if (ticket.mode === 'hub') {
        if (latestRun?.repo_states) {
          for (const st of Object.values(latestRun.repo_states)) {
            if (st.status === 'pushed' || st.status === 'pr_opened') reposToCheck.add(st.url);
          }
        }
        if (reposToCheck.size === 0) {
          for (const r of ticket.repos) reposToCheck.add(r.url);
          if (ticket.hub_url) reposToCheck.add(ticket.hub_url);
        }
      } else {
        reposToCheck.add(ticket.repo_url);
      }

      const branch = ticket.target_branch;
      const base = ticket.base_branch || 'main';

      {
        for (const repoUrl of reposToCheck) {
          try {
            if (!validateRepoUrl(repoUrl)) continue;
            const access = this.repoAccessFor(repoUrl);
            if (!access.token) continue;
            let exists = false;
            try {
              exists = await access.branchExists(branch);
            } catch {
              exists = true;
            }
            let merged = false;
            if (exists) {
              try {
                merged = await access.branchMerged(branch, base);
              } catch {
                merged = false;
              }
              if (!merged) requiresForce = true;
            }
            remoteBranches.push({ repo: access.label, branch, base, exists, merged });
          } catch {
            // ignore
          }
        }
      }
    }

    return {
      ticket_id: ticketId,
      ticket_title: ticket.title,
      container: latestRun?.container_name ?? null,
      container_name: latestRun?.container_name ?? null,
      network: latestRun?.id ? `bond-net-${latestRun.id}` : null,
      hc_machine: latestRun?.hc_machine ?? null,
      local_branch: ticket.target_branch,
      local_branches: [ticket.target_branch],
      worktrees: ticket.mode === 'hub' ? (ticket.repos ?? []).map((r) => r.url) : [ticket.repo_url],
      remote_branches: remoteBranches,
      requires_force: requiresForce,
    };
  }

  /**
   * N2, L2: Shared atomic termination path used by watchdog, cancelRun, and transitionRun.
   * Features:
   * - In-flight termination lock per run (returns settled terminal state).
   * - Teardown of hc machine, container and network.
   * - State re-read after await.
   * - Atomic conditional update: UPDATE runs ... WHERE id = ? AND state = ?.
   */
  async terminateRun(
    runId: string,
    targetState: 'failed' | 'pr_ready' | 'finished',
    reason?: FailureReason | string | null
  ): Promise<Run> {
    if (this.inFlightTerminations.has(runId)) {
      // L2: Wait for in-flight termination to complete rather than returning stale state
      while (this.inFlightTerminations.has(runId)) {
        await new Promise((r) => setTimeout(r, 20));
      }
      return this.runRepo.get(runId)!;
    }
    this.inFlightTerminations.add(runId);
    this.runTokens.delete(runId);
    this.mountFailures.delete(runId);
    this.analysisNotes.delete(runId);

    try {
      const run = this.runRepo.get(runId);
      if (!run) {
        throw new NotFoundError(`Run '${runId}' not found`);
      }

      if (run.state === 'failed' || run.state === 'pr_ready' || run.state === 'finished') {
        await this.teardownRunResources(runId, run.container_name);
        return run;
      }

      validateTransition(run.state, targetState);

      // Teardown resources
      await this.syncAgyTokenFromContainer(run);
      let teardownFailed = false;
      try {
        await this.teardownRunResources(runId, run.container_name);
      } catch {
        teardownFailed = true;
      }

      // Re-read run state after async teardown
      const latest = this.runRepo.get(runId);
      if (!latest || latest.state === 'pr_ready' || latest.state === 'finished') {
        return latest || run;
      }
      if (latest.state === 'failed') {
        if (reason && latest.failure_reason !== reason) {
          this.runRepo.update(runId, { failure_reason: reason });
          this.eventBus.publish(runId, latest.ticket_id, 'run.state_changed', {
            run_id: runId,
            ticket_id: latest.ticket_id,
            old_state: 'failed',
            new_state: 'failed',
            reason: reason,
            timestamp: Date.now(),
          });
          return this.runRepo.get(runId)!;
        }
        return latest;
      }

      const oldState = latest.state;
      const updates: Partial<Run> = {
        failure_reason: reason || undefined,
        finished_at: new Date().toISOString(),
        cleanup_pending: teardownFailed,
      };

      const { updated, run: updatedRun } = this.runRepo.updateStateConditionally(
        runId,
        oldState,
        targetState,
        updates
      );

      if (updated && updatedRun) {
        this.ticketRepo.updateStatus(updatedRun.ticket_id, targetState);
        this.eventBus.publish(runId, updatedRun.ticket_id, 'run.state_changed', {
          run_id: runId,
          ticket_id: updatedRun.ticket_id,
          old_state: oldState,
          new_state: targetState,
          reason: reason || null,
          timestamp: Date.now(),
        });
        return updatedRun;
      }

      return this.runRepo.get(runId)!;
    } finally {
      this.inFlightTerminations.delete(runId);
      if (!this.startingRuns.has(runId)) {
        this.cancellationRequested.delete(runId);
      }
    }
  }

  /**
   * P2 criterion 7 (D7): rebuild the runner image with the new pinned versions of
   * bond, hc and the agents. Image plan P2: the body may also pick the agent list and
   * optional staged config/credentials; the data dir root for their validation is
   * injected here, never taken from the request.
   * Credentials are never touched by a plain rebuild: they never live in the image
   * unless explicitly staged (D-A) and nothing secret goes on the docker command line.
   */
  async rebuildRunnerImage(
    versions: RunnerVersions = {},
    extras: {
      agents?: string[];
      skip_az?: boolean;
      skip_gh?: boolean;
      tools?: string[];
      apt_extra?: string[];
      config_dir?: string;
      credentials_file?: string;
    } = {}
  ): Promise<{ image: string; rebuilt_at: string; credentials_touched: boolean }> {
    if (this.rebuildInFlight) {
      throw new RebuildInProgressError('A rebuild is already in progress');
    }
    this.rebuildInFlight = true;
    this.rebuildStatus = { running: true, started_at: new Date().toISOString(), finished_at: null, step: 0, total: 0, detail: 'Preparando el build…', ok: null, error: null };
    try {
      // Without an explicit list, the image keeps the agents chosen in the wizard: a bare
      // «Rebuild…» from Ajustes used to drop to the minimal image (pi), losing agy/claude.
      const agents = extras.agents ?? this.selectedImageAgents();
      // azure-cli is heavy and left out by default (SKIP_AZ=1), but Azure DevOps, the Azure
      // session in runs and its login need it: in when any of them is set up or was tried.
      if (extras.skip_az === undefined && this.wantsAzureCli()) extras = { ...extras, skip_az: false };
      // Same for the developer tools (plan bond-app-ajustes-imagen P2): the chosen groups
      // and extra packages unless the request names its own.
      const sel = this.settingsRepo?.getSetupSelection?.();
      const tools = extras.tools ?? sel?.tools_selected;
      const aptExtra = extras.apt_extra ?? sel?.apt_extra;
      await this.rebuildImpl(this.config.runnerImage, {
        ...versions,
        ...extras,
        ...(agents ? { agents } : {}),
        ...(tools ? { tools } : {}),
        ...(aptExtra ? { apt_extra: aptExtra } : {}),
        data_dir: this.config.dataDir,
        on_progress: (p) => {
          this.rebuildStatus = { ...this.rebuildStatus, step: p.step, total: p.total, detail: p.detail };
        },
      });
      this.rebuildStatus = { ...this.rebuildStatus, running: false, finished_at: new Date().toISOString(), ok: true, detail: 'Imagen lista' };
      await this.refreshImageAgents();
      return {
        image: this.config.runnerImage,
        rebuilt_at: new Date().toISOString(),
        credentials_touched: extras.credentials_file !== undefined,
      };
    } catch (err) {
      this.rebuildStatus = { ...this.rebuildStatus, running: false, finished_at: new Date().toISOString(), ok: false, error: (err as Error).message };
      throw err;
    } finally {
      this.rebuildInFlight = false;
    }
  }

  /** azure-cli goes in the image: Azure DevOps or an Azure session configured, or its login tried (issue: Azure login timing out). */
  wantsAzureCli(): boolean {
    try {
      return Boolean(this.settingsRepo.getAzureDevOpsSummary()?.configured)
        || Boolean(this.settingsRepo.getAzureLogin())
        || this.settingsRepo.getSetting(AZURE_CLI_WANTED) === '1';
    } catch {
      return false;
    }
  }

  /**
   * Tell the ticket checks which agents the runner image carries (its manifest; cached by
   * image id, so cheap). Before writing a ticket, at start and after a rebuild.
   */
  async refreshImageAgents(): Promise<void> {
    try {
      const info = await this.dockerClient.inspectRunnerImage(this.config.runnerImage);
      if (info.agents?.length) this.ticketRepo.setImageAgents(info.agents);
    } catch {}
  }

  /** Where the image build is (or how the last one ended), for Ajustes' progress bar. */
  getRebuildStatus(): typeof this.rebuildStatus {
    return { ...this.rebuildStatus };
  }

  /** The wizard's agent selection, or undefined when nothing was chosen (setup.sh's default). */
  private selectedImageAgents(): string[] | undefined {
    try {
      const sel = this.settingsRepo?.getSetupSelection?.()?.agents_selected ?? [];
      return sel.length ? [...sel] : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * W-P1 (wizard): the aggregated setup state — selection, per-agent credentials, the gh
   * session and the runner image. Recomputed on every call (a stored credential shows up
   * without a restart); a docker that is not there or fails reads as image absent.
   */
  async getSetupState(): Promise<SetupState> {
    let image: RunnerImageInfo;
    try {
      image = await this.dockerClient.inspectRunnerImage(this.config.runnerImage);
    } catch {
      image = { present: false };
    }
    if (image.agents?.length) this.ticketRepo.setImageAgents(image.agents);
    const selection = this.settingsRepo.getSetupSelection();
    return buildSetupState({
      setup_done: selection.setup_done,
      agents_selected: selection.agents_selected,
      credentials: this.settingsRepo.listSummaries(),
      github: this.settingsRepo.getGitHubSummary(),
      image,
      suggestions_model: selection.suggestions_model,
      default_model: selection.default_model,
      models: selection.models,
      tools_selected: selection.tools_selected,
      apt_extra: selection.apt_extra,
      recipe: this.currentRecipe(),
    });
  }

  /** The runner recipe's fingerprint; null when the build context is not readable here. */
  private currentRecipe(): string | undefined {
    try {
      return runnerRecipeHash();
    } catch {
      return undefined;
    }
  }

  private protectedRunIds(): Set<string> {
    return new Set<string>([
      ...this.runRepo.listActive().map((r) => r.id),
      ...this.startingRuns,
      ...this.inFlightTerminations,
      ...this.upgrading,
    ]);
  }

  /** Inspect orphaned bond-app resources (containers, dangling volumes, networks, captures, dangling images). */
  async inspectCleanup(opts?: { allInstances?: boolean }): Promise<CleanupReport> {
    return inspectCleanup({
      dockerClient: this.dockerClient,
      dataDir: this.config.dataDir,
      instanceId: this.config.instanceId,
      protectedRunIds: this.protectedRunIds(),
      allInstances: opts?.allInstances,
    });
  }

  /** Remove orphaned bond-app resources (and optionally dangling Docker images), never touching active runs. */
  async runCleanup(opts?: { includeDanglingImages?: boolean; allInstances?: boolean }): Promise<CleanupResult> {
    return runCleanup({
      dockerClient: this.dockerClient,
      dataDir: this.config.dataDir,
      instanceId: this.config.instanceId,
      protectedRunIds: this.protectedRunIds(),
      allInstances: opts?.allInstances,
      includeDanglingImages: opts?.includeDanglingImages,
      sweepMachines: () => this.sweepOrphanMachines(),
    });
  }

  /** W-P1: persists the wizard's selection; only the given fields change (validated by the API). */
  saveSetup(selection: {
    agents_selected?: string[];
    setup_done?: boolean;
    suggestions_model?: string | null;
    default_model?: string | null;
    models?: string[];
    tools_selected?: string[];
    apt_extra?: string[];
  }): void {
    this.settingsRepo.saveSetupSelection(selection);
  }

  /**
   * State transitions. Terminal transitions delegate directly to terminateRun (H4, N2).
   */
  async transitionRun(runId: string, newState: RunState, reason?: string | null): Promise<Run> {
    const run = this.runRepo.get(runId);
    if (!run) {
      throw new NotFoundError(`Run '${runId}' not found`);
    }

    if (newState === 'failed' || newState === 'pr_ready') {
      return this.terminateRun(runId, newState, reason);
    }

    validateTransition(run.state, newState);

    const oldState = run.state;
    const updates: Partial<Run> = {
      failure_reason: reason !== undefined ? (reason || null) : (oldState === 'blocked' && newState !== 'blocked' ? null : undefined),
    };
    if (newState === 'running' && !run.started_at) {
      updates.started_at = new Date().toISOString();
    }

    const { updated, run: updatedRun } = this.runRepo.updateStateConditionally(
      runId,
      oldState,
      newState,
      updates
    );

    if (updated && updatedRun) {
      this.ticketRepo.updateStatus(updatedRun.ticket_id, newState);
      this.eventBus.publish(runId, updatedRun.ticket_id, 'run.state_changed', {
        run_id: runId,
        ticket_id: updatedRun.ticket_id,
        old_state: oldState,
        new_state: newState,
        reason: reason || null,
        timestamp: Date.now(),
      });
      return updatedRun;
    }

    return this.runRepo.get(runId)!;
  }
}

/**
 * Issue #3: the agent kind a terminal runs, from its argv (`bond tui --agent X`, a bare
 * `claude …`, or a `sh -c '… exec pi …'` launch), or null.
 */
export function agentKindOfArgv(argv: string[] | undefined): SupportedAgent | null {
  if (!argv?.length) return null;
  const joined = argv.join(' ');
  const flag = /--agent\s+([a-z]+)/.exec(joined)?.[1];
  if (flag && isValidAgent(flag)) return flag;
  let best: { kind: SupportedAgent; at: number } | null = null;
  for (const kind of SUPPORTED_AGENTS) {
    const m = new RegExp(`(^|[\\s/"'])${kind}(?=$|[\\s"'])`).exec(joined);
    if (m && (!best || m.index < best.at)) best = { kind, at: m.index };
  }
  return best?.kind ?? null;
}

/** The run's `bond-app` command (P7 `pr`; LOOP P3 `ask`, `answer`, `loop` via the node CLI). */
const BOND_APP_SCRIPT = `#!/bin/sh
set -e

case "$1" in
  pr) ;;
  preview)
    CMD="preview.open"
    PORT="\${2:-}"
    LOCAL_PORT=""
    if [ "\${2:-}" = "close" ]; then
      CMD="preview.close"
      PORT="\${3:-}"
    elif [ "\${2:-}" = "list" ]; then
      CMD="preview.list"
      PORT="0"
    elif [ "\${3:-}" = "--same" ]; then
      LOCAL_PORT="$PORT"
    elif [ -n "\${3:-}" ]; then
      LOCAL_PORT="\${3:-}"
    fi
    if [ "$CMD" != "preview.list" ] && [ -z "$PORT" ]; then
      echo "Usage: bond-app preview <port> [local_port|--same] | bond-app preview close <port> | bond-app preview list" >&2
      exit 1
    fi
    PR_ENV="/var/run/bond-app/pr.env"
    FIFO="/var/run/bond-app/pr.fifo"
    [ -f "$PR_ENV" ] || { echo "Error: bond-app channel not configured at $PR_ENV" >&2; exit 1; }
    . "$PR_ENV"
    [ -n "$BOND_APP_PR_TOKEN" ] || { echo "Error: bond-app token missing" >&2; exit 1; }
    [ -p "$FIFO" ] || { echo "Error: bond-app FIFO not available at $FIFO" >&2; exit 1; }
    REQ_ID="$(date +%s)-$$-$(head -c 6 /dev/urandom | od -An -tx1 | tr -d ' \\n')"
    RES_FILE="/var/run/bond-app/pr-\${REQ_ID}.json"
    rm -f "$RES_FILE"
    PAYLOAD=$(node -e 'const o={kind:process.argv[1],port:Number(process.argv[2]||0)};if(process.argv[3])o.local_port=Number(process.argv[3]);process.stdout.write(Buffer.from(JSON.stringify(o)).toString("base64"))' "$CMD" "$PORT" "$LOCAL_PORT")
    printf '%s %s %s\\n' "$BOND_APP_PR_TOKEN" "$REQ_ID" "$PAYLOAD" > "$FIFO"
    WAITED=0
    while [ "$WAITED" -lt 300 ]; do
      if [ -f "$RES_FILE" ]; then
        RES=$(cat "$RES_FILE")
        rm -f "$RES_FILE"
        echo "$RES"
        echo "$RES" | grep -q '"ok":true' && exit 0 || exit 1
      fi
      sleep 0.1
      WAITED=$((WAITED + 1))
    done
    echo "Error: timed out waiting for bond-app preview response" >&2
    exit 1
    ;;
  # LOOP P3 (issue #2): the loop's commands go to the node CLI next to this script.
  ask|answer|loop) exec node /usr/local/lib/bond-app-loop.js "$@" ;;
  *)
    echo "bond-app: unknown command '$1'. Available: pr, preview, ask, answer, loop" >&2
    exit 1
    ;;
esac

if [ "$#" -gt 1 ]; then
  echo "Error: bond-app pr takes no parameters (repo or branch). It delivers only the current run." >&2
  exit 1
fi

PR_ENV="/var/run/bond-app/pr.env"
FIFO="/var/run/bond-app/pr.fifo"
if [ ! -f "$PR_ENV" ]; then
  echo "Error: bond-app PR channel not configured at $PR_ENV" >&2
  exit 1
fi

. "$PR_ENV"
if [ -z "$BOND_APP_PR_TOKEN" ]; then
  echo "Error: bond-app PR token missing" >&2
  exit 1
fi

WAITED_FIFO=0
while [ ! -p "$FIFO" ] && [ "$WAITED_FIFO" -lt 10 ]; do
  sleep 0.2
  WAITED_FIFO=$((WAITED_FIFO + 1))
done
if [ ! -p "$FIFO" ]; then
  echo "Error: bond-app PR FIFO not available at $FIFO" >&2
  exit 1
fi

REQ_ID="$(date +%s)-$$-$(head -c 6 /dev/urandom | od -An -tx1 | tr -d ' \\n')"
RES_FILE="/var/run/bond-app/pr-\${REQ_ID}.json"
rm -f "$RES_FILE"

printf '%s %s\\n' "$BOND_APP_PR_TOKEN" "$REQ_ID" > "$FIFO"

WAITED=0
while [ "$WAITED" -lt 600 ]; do
  if [ -f "$RES_FILE" ]; then
    RES=$(cat "$RES_FILE")
    rm -f "$RES_FILE"
    echo "$RES"
    if echo "$RES" | grep -q '"ok":true' && echo "$RES" | grep -q '"pr_url"'; then
      exit 0
    else
      exit 1
    fi
  fi
  sleep 1
  WAITED=$((WAITED + 1))
done

echo "Error: timed out waiting for bond-app PR response after 600s" >&2
exit 1
`;
