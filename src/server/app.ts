import { AZURE_TENANT_RE } from '../core/agy-login.ts';
import http, { IncomingMessage, ServerResponse, Server } from 'node:http';
import path from 'node:path';
import { URL } from 'node:url';
import crypto from 'node:crypto';
import {
  ArtifactNotFoundError,
  ArtifactTooLargeError,
  ArtifactValidationError,
  renderArtifactsPage,
} from '../core/artifacts.ts';
import {
  Orchestrator,
  ValidationError,
  RebuildInProgressError,
  GitHubCredentialMissingError,
  SourceError,
  UnmergedBranchError,
  NotFoundError,
  ConflictError,
  JsonParseError,
  PayloadTooLargeError,
} from '../core/orchestrator.ts';
import { InvalidBuildOptionsError, InvalidVersionError, type RunnerVersions } from '../runner/image-builder.ts';
import { GitHubApiError } from '../runner/github-client.ts';
import { JiraApiError } from '../runner/jira-client.ts';
import { validateAptExtra, validateToolGroups } from '../runner/tool-catalog.ts';
import { normalizeAzureOrgUrl } from '../runner/azure-devops-client.ts';
import { githubParts } from '../core/hub.ts';
import { azureRepoUrl, parseAzureRepoUrl, validateRepoUrl } from '../core/repo-host.ts';
import { keepPiKeys } from '../db/settings-repo.ts';
import { listProviderModels, normalizeProviderBase, ProviderModelsError } from '../core/setup.ts';
import { runDoctor, type DoctorDeps, type DoctorOptions, type DoctorReport } from '../core/doctor.ts';
import { InvalidStateTransitionError } from '../core/state-machine.ts';
import { HubCreateError, parseCatalogCreateInput, parseHubCreateInput } from '../core/hub-create.ts';
import {
  isValidAgent,
  isSetupAgent,
  SETUP_AGENTS,
  validateGitHubLogin,
  validateGitHubToken,
  validateJiraSite,
  validateJiraEmail,
  validateJiraToken,
  type CreateTicketInput,
  type RunState,
} from '../types.ts';

/** What the server can ask of the process that runs it. */
export interface ServerHooks {
  /** Stop like Ctrl+C and start again with the same argv and environment (Ajustes «Reiniciar»). */
  onRestart?: () => void;
  /** Injectable doctor runner / deps for tests. */
  runDoctor?: (opts: DoctorOptions) => Promise<DoctorReport>;
  doctorDeps?: DoctorDeps;
}

export function createServer(orchestrator: Orchestrator, hooks: ServerHooks = {}): Server {
  const artifactSessions = new Map<string, { runId: string; expiresAt: number }>();
  const artifactCookies = new Map<string, { runId: string; expiresAt: number }>();
  const ARTIFACT_TTL_MS = 60 * 60 * 1000;
  const parseCookies = (raw: string | undefined): Record<string, string> => {
    const out: Record<string, string> = {};
    if (!raw) return out;
    for (const part of raw.split(';')) {
      const idx = part.indexOf('=');
      if (idx <= 0) continue;
      out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
    return out;
  };
  return http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const sendJson = (statusCode: number, data: unknown) => {
      res.writeHead(statusCode, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };

    // D13 & H1: Loopback Host header validation
    const hostHeader = req.headers.host || '';
    const isLoopbackHost = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(hostHeader);
    if (!isLoopbackHost) {
      sendJson(403, { error: 'Access forbidden: Host header must be loopback (D13)' });
      return;
    }

    // No CORS for any origin (P2 review H1). P3 (D19): the web board is gone; the
    // frontend is herdr-app, whose mods call this API with the D13 token from its file.

    const host = req.headers.host || '127.0.0.1';
    const parsedUrl = new URL(req.url || '/', `http://${host}`);
    const pathname = parsedUrl.pathname;
    const method = req.method?.toUpperCase();

    // N6: Timing safe comparison
    const safeCompare = (a: string, b: string): boolean => {
      const bufA = Buffer.from(a);
      const bufB = Buffer.from(b);
      if (bufA.length !== bufB.length) return false;
      return crypto.timingSafeEqual(bufA, bufB);
    };

    // N6: Deny-by-default authentication: only GET /health is unauthenticated
    const isHealthEndpoint = (pathname === '/health' || pathname === '/api/v1/health') && method === 'GET';
    const artifactWebMatch = method === 'GET' ? pathname.match(/^\/runs\/([^/]+)\/artifacts(?:\/(.*))?$/) : null;
    if (artifactWebMatch && !parsedUrl.searchParams.has('token')) {
      const artRunId = decodeURIComponent(artifactWebMatch[1]);
      const artSub = artifactWebMatch[2] ?? '';
      const authHeader = req.headers.authorization;
      const bearer = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
      const bearerOk = Boolean(bearer && safeCompare(bearer, orchestrator.config.authToken));
      const sid = parseCookies(req.headers.cookie).bond_artifacts_sid;
      const cookieEntry = sid ? artifactCookies.get(sid) : undefined;
      const cookieOk = Boolean(cookieEntry && cookieEntry.runId === artRunId && cookieEntry.expiresAt > Date.now());
      const code = parsedUrl.searchParams.get('s');
      if (code && (!artSub || artSub === '')) {
        const entry = artifactSessions.get(code);
        artifactSessions.delete(code);
        if (entry && entry.runId === artRunId && entry.expiresAt > Date.now()) {
          const newSid = crypto.randomBytes(24).toString('hex');
          artifactCookies.set(newSid, { runId: artRunId, expiresAt: Date.now() + ARTIFACT_TTL_MS });
          res.writeHead(302, {
            'Set-Cookie': `bond_artifacts_sid=${newSid}; HttpOnly; SameSite=Strict; Path=/runs/${encodeURIComponent(artRunId)}/artifacts`,
            Location: `/runs/${encodeURIComponent(artRunId)}/artifacts/`,
          });
          res.end();
          return;
        }
      }
      if (!bearerOk && !cookieOk) {
        sendJson(401, { error: 'Unauthorized: valid session or Bearer token required' });
        return;
      }
    } else if (!isHealthEndpoint) {
      const authHeader = req.headers.authorization;
      const tokenFromHeader = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;

      // N6: Query parameter token is strictly restricted to SSE streams (/events)
      const isSseStream = pathname === '/api/v1/events' || pathname === '/events';
      const tokenFromQuery = isSseStream ? parsedUrl.searchParams.get('token') : null;
      const providedToken = tokenFromHeader || tokenFromQuery;

      if (!providedToken || !safeCompare(providedToken, orchestrator.config.authToken)) {
        sendJson(401, { error: 'Unauthorized: valid Bearer token required (D13, N6)' });
        return;
      }
    }

    // M10: 1MB size limit and structured JSON parsing
    const readJson = async (maxBytes = 1024 * 1024): Promise<Record<string, unknown>> => {
      return new Promise((resolve, reject) => {
        let body = '';
        let bytes = 0;
        req.on('data', (chunk) => {
          bytes += chunk.length;
          if (bytes > maxBytes) {
            req.pause();
            reject(new PayloadTooLargeError('Payload too large'));
            return;
          }
          body += chunk.toString();
        });
        req.on('end', () => {
          if (!body.trim()) {
            resolve({});
            return;
          }
          try {
            const parsed = JSON.parse(body);
            if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
              reject(new JsonParseError('JSON body must be an object'));
              return;
            }
            resolve(parsed);
          } catch {
            reject(new JsonParseError('Invalid JSON'));
          }
        });
        req.on('error', reject);
      });
    };

    try {
      // 1. Health
      if (isHealthEndpoint) {
        sendJson(200, { status: 'ok', timestamp: new Date().toISOString() });
        return;
      }

      // 2. SSE Events stream
      if ((pathname === '/api/v1/events' || pathname === '/events') && method === 'GET') {
        const runIdFilter = parsedUrl.searchParams.get('run_id') || undefined;
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        orchestrator.eventBus.addSubscriber(res, runIdFilter);
        return;
      }

      // 3. Event History
      if (pathname === '/api/v1/events/history' && method === 'GET') {
        const runId = parsedUrl.searchParams.get('run_id') || undefined;
        const ticketId = parsedUrl.searchParams.get('ticket_id') || undefined;
        const limitStr = parsedUrl.searchParams.get('limit');
        const limit = limitStr ? parseInt(limitStr, 10) : undefined;
        const events = orchestrator.ticketRepo ? orchestrator.eventBus['eventRepo'].list({ runId, ticketId, limit }) : [];
        sendJson(200, events);
        return;
      }

      // 4. Tickets
      if (pathname === '/api/v1/tickets') {
        if (method === 'GET') {
          const tickets = orchestrator.ticketRepo.list();
          sendJson(200, tickets);
          return;
        }
        if (method === 'POST') {
          const body = (await readJson()) as unknown as CreateTicketInput;
          // P5: a ticket names one repo (repo_url), a list (repos) or an existing hub (hub_url).
          if (!body.source_pr_url && (!body.title || (!body.repo_url && !body.repos && !body.hub_url))) {
            sendJson(400, { error: "Field 'title' and one of 'repo_url', 'repos' or 'hub_url' are required" });
            return;
          }
          // The hub-team check needs the agents the image really carries.
          await orchestrator.refreshImageAgents();
          try {
            // Plan bond-app-ticket-desde-pr P1: from a PR or branch, bond-app resolves it and
            // takes repo, branches, id (and title/story if missing) from it.
            const ticket = body.source_pr_url
              ? await orchestrator.createTicketFromSource(body)
              : orchestrator.ticketRepo.create(body);
            sendJson(201, ticket);
          } catch (err: unknown) {
            if (err instanceof SourceError) {
              sendJson(err.status, { error: err.code === 'ticket_invalid' ? err.message : err.code, code: err.code, detail: err.message });
            } else {
              sendJson(400, { error: (err as Error).message });
            }
          }
          return;
        }
      }

      // Plan bond-app-nuevo-ticket (P1, D2): issues to link a new ticket to — the ones
      // assigned to the user (GitHub session from Ajustes, or Jira Cloud), open, `ready` first.
      if (pathname === '/api/v1/issues/assigned' && method === 'GET') {
        const provider = parsedUrl.searchParams.get('provider') || 'github';
        if (provider !== 'github' && provider !== 'jira') {
          sendJson(400, { error: `Unknown issue provider: ${provider}` });
          return;
        }
        if (provider === 'jira') {
          const jiraCred = orchestrator.settingsRepo.getJiraCredential();
          if (!jiraCred) {
            sendJson(409, { error: 'jira_not_configured' });
            return;
          }
          try {
            const issues = await orchestrator.jira.listAssigned(jiraCred.site, jiraCred.email, jiraCred.token);
            const summary = orchestrator.settingsRepo.getJiraSummary();
            sendJson(200, {
              ok: true,
              provider: 'jira',
              login: summary.account_name ?? summary.email ?? null,
              site: summary.site,
              issues,
            });
          } catch (err: unknown) {
            const status = err instanceof JiraApiError ? err.status : 0;
            if (status === 401 || status === 403) {
              sendJson(409, { error: 'jira_not_configured', detail: (err as Error).message });
            } else {
              sendJson(502, { error: 'jira_api_error', detail: (err as Error).message });
            }
          }
          return;
        }
        const ghToken = orchestrator.settingsRepo.getGitHubToken();
        if (!ghToken) {
          sendJson(409, { error: 'github_not_configured' });
          return;
        }
        try {
          const issues = await orchestrator.github.listAssigned(ghToken);
          const summary = orchestrator.settingsRepo.getGitHubSummary();
          sendJson(200, { ok: true, provider: 'github', login: summary.login ?? null, issues });
        } catch (err: unknown) {
          const status = err instanceof GitHubApiError ? err.status : 0;
          if (status === 401 || status === 403 || status === 404) {
            sendJson(409, { error: 'github_not_configured' });
          } else {
            sendJson(502, { error: 'github_api_error', detail: (err as Error).message });
          }
        }
        return;
      }

      // Plan bond-app-azure-jira (P2): búsqueda de issues de Jira por texto y/o proyecto
      if (pathname === '/api/v1/issues/jira/search' && method === 'GET') {
        const q = String(parsedUrl.searchParams.get('q') || '').trim();
        const project = String(parsedUrl.searchParams.get('project') || '').trim();
        const mine = parsedUrl.searchParams.get('mine') === '1';
        const jiraCred = orchestrator.settingsRepo.getJiraCredential();
        if (!jiraCred) {
          sendJson(409, { error: 'jira_not_configured' });
          return;
        }
        try {
          const issues = await orchestrator.jira.search(jiraCred.site, jiraCred.email, jiraCred.token, { q, project, mine });
          sendJson(200, { ok: true, provider: 'jira', issues });
        } catch (err: unknown) {
          const status = err instanceof JiraApiError ? err.status : 0;
          if (status === 401 || status === 403) {
            sendJson(409, { error: 'jira_not_configured', detail: (err as Error).message });
          } else {
            sendJson(502, { error: 'jira_api_error', detail: (err as Error).message });
          }
        }
        return;
      }

      // Plan bond-app-nuevo-ticket (P2): primer paso de la búsqueda combinada del diálogo —
      // repos por nombre (buscador de GitHub), con la misma sesión de gh de Ajustes.
      if (pathname === '/api/v1/repos/search' && method === 'GET') {
        const q = String(parsedUrl.searchParams.get('q') || '').trim();
        if (!q) {
          sendJson(400, { error: 'q_required' });
          return;
        }
        const ghToken = orchestrator.settingsRepo.getGitHubToken();
        if (!ghToken) {
          sendJson(409, { error: 'github_not_configured' });
          return;
        }
        try {
          const repos = await orchestrator.github.searchRepos(ghToken, q);
          sendJson(200, { ok: true, provider: 'github', repos });
        } catch (err: unknown) {
          const status = err instanceof GitHubApiError ? err.status : 0;
          if (status === 401 || status === 403 || status === 404) {
            sendJson(409, { error: 'github_not_configured' });
          } else {
            sendJson(502, { error: 'github_api_error', detail: (err as Error).message });
          }
        }
        return;
      }

      // Plan bond-app-ticket-desde-pr P1: PRs abiertas para empezar un ticket (GitHub: las que
      // te implican o las de un repo; Azure: las activas del repo o de los proyectos de la org).
      if (pathname === '/api/v1/prs/search' && method === 'GET') {
        const q = String(parsedUrl.searchParams.get('q') || '').slice(0, 200);
        const repo = String(parsedUrl.searchParams.get('repo') || '').slice(0, 500) || undefined;
        // Filtros del alta: host (github | azure) y de quién (assigned = asignadas a mí, author = mías).
        const hostParam = parsedUrl.searchParams.get('host');
        const mineParam = parsedUrl.searchParams.get('mine');
        const host = hostParam === 'github' || hostParam === 'azure' ? hostParam : undefined;
        const mine = mineParam === 'assigned' || mineParam === 'author' ? mineParam : undefined;
        sendJson(200, await orchestrator.searchPullRequests(q, repo, { host, mine }));
        return;
      }
      // P1: qué hay detrás de la URL de una PR o rama (repo, ramas, estado, fork, hub, texto).
      if (pathname === '/api/v1/prs/resolve' && method === 'GET') {
        const url = String(parsedUrl.searchParams.get('url') || '').trim();
        const hubUrl = String(parsedUrl.searchParams.get('hub_url') || '').trim() || undefined;
        try {
          sendJson(200, await orchestrator.resolveSource(url, hubUrl));
        } catch (err: unknown) {
          if (err instanceof SourceError) sendJson(err.status, { error: err.code, detail: err.message });
          else throw err;
        }
        return;
      }

      // Alta de ticket (Dónde): favoritos, recientes, Azure Repos y GitHub en una lista.
      if (pathname === '/api/v1/repos/suggest' && method === 'GET') {
        const q = String(parsedUrl.searchParams.get('q') || '').slice(0, 100);
        sendJson(200, await orchestrator.suggestRepos(q));
        return;
      }
      if (pathname === '/api/v1/repos/favorites') {
        if (method === 'GET') {
          sendJson(200, { favorites: orchestrator.settingsRepo.getFavoriteRepos() });
          return;
        }
        if (method === 'PUT') {
          const body = await readJson();
          const list: unknown = body.favorites;
          if (!Array.isArray(list) || list.some((u) => typeof u !== 'string' || !validateRepoUrl(u))) {
            sendJson(400, { error: "'favorites' must be a list of GitHub or Azure Repos URLs" });
            return;
          }
          sendJson(200, { favorites: orchestrator.settingsRepo.setFavoriteRepos(list as string[]) });
          return;
        }
      }

      // Plan bond-app-ajustes-imagen P4: ¿trae el repo devcontainer? (pre-marca «Docker en el run»).
      // Alta en tres bloques: y ¿es un hub (hub.toml)? (el alta pasa sola a modo hub).
      if (pathname === '/api/v1/repos/devcontainer' && method === 'GET') {
        const rawUrl = String(parsedUrl.searchParams.get('url') || '').trim();
        const ref = String(parsedUrl.searchParams.get('ref') || '').trim() || undefined;
        if (ref && !/^[A-Za-z0-9._\/-]{1,200}$/.test(ref)) {
          sendJson(400, { error: 'repo_invalid' });
          return;
        }
        let owner = String(parsedUrl.searchParams.get('owner') || '');
        let repo = String(parsedUrl.searchParams.get('repo') || '');
        if (rawUrl) {
          const az = parseAzureRepoUrl(rawUrl);
          if (az) {
            const repoUrl = azureRepoUrl(az);
            const access = orchestrator.repoAccessFor(repoUrl);
            if (!access.token) {
              sendJson(200, { devcontainer: false, hub: false, checked: false });
              return;
            }
            try {
              const hub = await orchestrator.azure.isHub(access.token, repoUrl, ref);
              sendJson(200, { devcontainer: false, hub, checked: true });
            } catch {
              sendJson(200, { devcontainer: false, hub: false, checked: false });
            }
            return;
          }
          const gh = githubParts(rawUrl);
          if (!gh) {
            sendJson(400, { error: 'repo_invalid' });
            return;
          }
          owner = gh.owner;
          repo = gh.repo;
        }
        if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) {
          sendJson(400, { error: 'repo_invalid' });
          return;
        }
        const ghToken = orchestrator.settingsRepo.getGitHubToken();
        if (!ghToken) {
          sendJson(200, { devcontainer: false, hub: false, checked: false });
          return;
        }
        try {
          const [devcontainer, hub] = await Promise.all([
            orchestrator.github.hasDevcontainer(ghToken, owner, repo, ref),
            orchestrator.github.isHub(ghToken, owner, repo, ref),
          ]);
          sendJson(200, { devcontainer, hub, checked: true });
        } catch {
          sendJson(200, { devcontainer: false, hub: false, checked: false });
        }
        return;
      }

      // Segundo paso: issues abiertas de un repo (ready primero, las mías asignadas después).
      if (pathname === '/api/v1/issues/repo' && method === 'GET') {
        const owner = String(parsedUrl.searchParams.get('owner') || '');
        const repo = String(parsedUrl.searchParams.get('repo') || '');
        if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) {
          sendJson(400, { error: 'repo_invalid' });
          return;
        }
        const ghToken = orchestrator.settingsRepo.getGitHubToken();
        if (!ghToken) {
          sendJson(409, { error: 'github_not_configured' });
          return;
        }
        try {
          const summary = orchestrator.settingsRepo.getGitHubSummary();
          const issues = await orchestrator.github.listRepoIssues(ghToken, owner, repo, summary.login ?? null);
          sendJson(200, { ok: true, provider: 'github', owner, repo, issues });
        } catch (err: unknown) {
          const status = err instanceof GitHubApiError ? err.status : 0;
          if (status === 401 || status === 403 || status === 404) {
            sendJson(409, { error: 'github_not_configured' });
          } else {
            sendJson(502, { error: 'github_api_error', detail: (err as Error).message });
          }
        }
        return;
      }

      const ticketPreviewMatch = pathname.match(/^\/api\/v1\/tickets\/([^/]+)\/delete_preview$/);
      if (ticketPreviewMatch && method === 'GET') {
        const ticketId = ticketPreviewMatch[1];
        try {
          const preview = await orchestrator.getDeletePreview(ticketId);
          sendJson(200, preview);
        } catch (err: unknown) {
          if (err instanceof NotFoundError) {
            sendJson(404, { error: (err as Error).message });
          } else {
            sendJson(500, { error: (err as Error).message });
          }
        }
        return;
      }

      const ticketMatch = pathname.match(/^\/api\/v1\/tickets\/([^/]+)$/);
      if (ticketMatch) {
        const ticketId = ticketMatch[1];
        if (method === 'GET') {
          const ticket = orchestrator.ticketRepo.get(ticketId);
          if (!ticket) {
            sendJson(404, { error: 'Ticket not found' });
            return;
          }
          sendJson(200, ticket);
          return;
        }
        if (method === 'PATCH') {
          const body = await readJson();
          // P4 review M1: the delivery pushes to the ticket's repo and branch; they cannot
          // change under a run that cloned the old ones.
          const pinned = ['repo_url', 'target_branch', 'base_branch', 'repos', 'hub_url', 'hub_base', 'repo_agents', 'loop'].filter((k) => body[k] !== undefined);
          const active = orchestrator.runRepo.listActive().find((r) => r.ticket_id === ticketId);
          if (pinned.length > 0 && active) {
            throw new ConflictError(`Cannot change ${pinned.join(', ')} while run '${active.id}' is active`);
          }
          try {
            await orchestrator.refreshImageAgents();
            // Ticket 4ba169ec: memory_gib goes through setTicketMemory so a run already up
            // also gets the new limit live (docker update, no restart).
            const { memory_gib: memoryGib, ...rest } = (body ?? {}) as Record<string, unknown>;
            let updated = orchestrator.ticketRepo.update(ticketId, rest as Parameters<typeof orchestrator.ticketRepo.update>[1]);
            if (memoryGib !== undefined && updated) {
              await orchestrator.setTicketMemory(ticketId, memoryGib);
              updated = orchestrator.ticketRepo.get(ticketId);
            }
            if (!updated) {
              sendJson(404, { error: 'Ticket not found' });
              return;
            }
            sendJson(200, updated);
          } catch (err: unknown) {
            sendJson(400, { error: (err as Error).message });
          }
          return;
        }
        if (method === 'DELETE') {
          const force = parsedUrl.searchParams.get('force') === 'true';
          try {
            await orchestrator.deleteTicket(ticketId, { force });
            sendJson(200, { success: true });
          } catch (err: unknown) {
            if (err instanceof UnmergedBranchError) {
              sendJson(409, {
                error: 'unmerged_branch',
                message: err.message,
                repo: err.repo,
                branch: err.branch,
                base: err.base,
              });
            } else if (err instanceof NotFoundError) {
              sendJson(404, { error: (err as Error).message });
            } else {
              sendJson(500, { error: (err as Error).message });
            }
          }
          return;
        }
      }

      // 5. Runs
      if (pathname === '/api/v1/runs') {
        if (method === 'GET') {
          const ticketId = parsedUrl.searchParams.get('ticket_id') || undefined;
          const state = (parsedUrl.searchParams.get('state') as RunState) || undefined;
          const runs = orchestrator.runRepo.list({ ticketId, state });
          sendJson(200, runs.map((r) => orchestrator.annotateRun(r)));
          return;
        }
        if (method === 'POST') {
          const body = await readJson();
          const ticketId = String(body.ticket_id || '');
          if (!ticketId) {
            sendJson(400, { error: "'ticket_id' is required" });
            return;
          }
          try {
            const run = orchestrator.createRun(ticketId);
            sendJson(201, run);
          } catch (err: unknown) {
            if (err instanceof NotFoundError) {
              sendJson(404, { error: (err as Error).message });
            } else if (err instanceof ValidationError) {
              sendJson(400, { error: (err as Error).message });
            } else {
              sendJson(500, { error: (err as Error).message });
            }
          }
          return;
        }
      }

      const runStartMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/start$/);
      if (runStartMatch && method === 'POST') {
        const runId = runStartMatch[1];
        const existingRun = orchestrator.runRepo.get(runId);
        if (!existingRun) {
          sendJson(404, { error: `Run '${runId}' not found` });
          return;
        }
        const body = await readJson();
        const githubToken = body.github_token ? String(body.github_token) : undefined;
        const allowExistingRemoteBranch = Boolean(body.allow_existing_remote_branch);
        try {
          const run = await orchestrator.startRun(runId, { githubToken, allowExistingRemoteBranch });
          sendJson(200, run);
        } catch (err: unknown) {
          const message = (err as Error).message || 'Failed to start run';
          if (err instanceof GitHubCredentialMissingError) {
            sendJson(400, { error: message, code: err.code });
          } else if (
            err instanceof ValidationError ||
            err instanceof InvalidStateTransitionError
          ) {
            sendJson(400, { error: message });
          } else if (err instanceof NotFoundError) {
            sendJson(404, { error: message });
          } else {
            // L1: Return 500 for infrastructure errors
            sendJson(500, { error: message });
          }
        }
        return;
      }

      const runCancelMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/cancel$/);
      if (runCancelMatch && method === 'POST') {
        const runId = runCancelMatch[1];
        const existingRun = orchestrator.runRepo.get(runId);
        if (!existingRun) {
          sendJson(404, { error: `Run '${runId}' not found` });
          return;
        }
        const resObj = await orchestrator.cancelRun(runId, 'cancelled');
        sendJson(200, resObj);
        return;
      }

      // P4: «Entregar»: verify, commit, push the ticket branch and open the PR. Answers
      // 202 once the run is `verifying`; the outcome arrives as events (run.pr_opened...).
      const runDeliverMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/deliver$/);
      if (runDeliverMatch && method === 'POST') {
        const runId = runDeliverMatch[1];
        if (!orchestrator.runRepo.get(runId)) {
          sendJson(404, { error: `Run '${runId}' not found` });
          return;
        }
        try {
          orchestrator.deliverRun(runId).catch(() => {
            // the delivery records its own failures on the run (blocked, failed)
          });
        } catch (err: unknown) {
          if (err instanceof ValidationError) {
            sendJson(400, { error: (err as Error).message });
            return;
          }
          throw err;
        }
        sendJson(202, orchestrator.runRepo.get(runId));
        return;
      }

      // Plan 2026-11-30 P1: replace a waiting/blocked run's container with the current runner image.
      const runUpgradeMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/upgrade-container$/);
      if (runUpgradeMatch && method === 'POST') {
        const runId = runUpgradeMatch[1];
        if (!orchestrator.runRepo.get(runId)) {
          sendJson(404, { error: `Run '${runId}' not found` });
          return;
        }
        const body = await readJson();
        try {
          sendJson(200, await orchestrator.upgradeRunContainer(runId, body));
        } catch (err: unknown) {
          if (err instanceof ValidationError) {
            sendJson(400, { error: (err as Error).message });
            return;
          }
          throw err;
        }
        return;
      }

      // «Seguir sin ellos»: start the hub team despite the hub agent's gaps.
      const runProceedMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/hub\/proceed$/);
      if (runProceedMatch && method === 'POST') {
        const runId = runProceedMatch[1];
        if (!orchestrator.runRepo.get(runId)) {
          sendJson(404, { error: `Run '${runId}' not found` });
          return;
        }
        try {
          sendJson(200, await orchestrator.proceedHub(runId));
        } catch (err: unknown) {
          if (err instanceof ValidationError) {
            sendJson(400, { error: (err as Error).message });
            return;
          }
          throw err;
        }
        return;
      }

      // P5 «Aprobar arreglos»: apply the fixes of the hub analysis and analyse again.
      const runApproveMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/hub\/approve$/);
      if (runApproveMatch && method === 'POST') {
        const runId = runApproveMatch[1];
        if (!orchestrator.runRepo.get(runId)) {
          sendJson(404, { error: `Run '${runId}' not found` });
          return;
        }
        try {
          sendJson(200, await orchestrator.approveHubFixes(runId));
        } catch (err: unknown) {
          if (err instanceof ValidationError) {
            const code = err instanceof GitHubCredentialMissingError ? { code: err.code } : {};
            sendJson(400, { error: (err as Error).message, ...code });
            return;
          }
          throw err;
        }
        return;
      }

      // P4 criterion 4: a person's nudge reaches the agent; a blocked run goes back to running.
      const runNudgeMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/nudge$/);
      if (runNudgeMatch && method === 'POST') {
        const runId = runNudgeMatch[1];
        if (!orchestrator.runRepo.get(runId)) {
          sendJson(404, { error: `Run '${runId}' not found` });
          return;
        }
        const body = await readJson(64 * 1024);
        try {
          sendJson(200, await orchestrator.nudgeRun(runId, typeof body.message === 'string' ? body.message : ''));
        } catch (err: unknown) {
          if (err instanceof ValidationError) {
            sendJson(400, { error: (err as Error).message });
            return;
          }
          throw err;
        }
        return;
      }

      // LOOP P3 (issue #2): «Iniciar loop» and the person's pause, resume and stop.
      // «Iniciar loop» dialog: the plans gru can carry out (docs/plans/ of the hub).
      const loopPlansMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/loop\/plans$/);
      if (loopPlansMatch && method === 'GET') {
        try {
          sendJson(200, { plans: await orchestrator.listLoopPlans(loopPlansMatch[1]) });
        } catch (err: unknown) {
          if (err instanceof NotFoundError) {
            sendJson(404, { error: (err as Error).message });
            return;
          }
          throw err;
        }
        return;
      }

      const loopMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/loop\/(start|pause|resume|stop|message)$/);
      if (loopMatch && method === 'POST') {
        const [, runId, action] = loopMatch;
        const body = action === 'start' || action === 'message' ? await readJson(16 * 1024) : {};
        try {
          const run = action === 'start' ? await orchestrator.startLoop(runId, { plan: body.plan, instructions: body.instructions, max_iterations: body.max_iterations })
            : action === 'message' ? await orchestrator.messageLoop(runId, body.text)
            : action === 'pause' ? await orchestrator.pauseLoop(runId)
            : action === 'resume' ? await orchestrator.resumeLoop(runId)
            : await orchestrator.stopLoop(runId);
          sendJson(200, run);
        } catch (err: unknown) {
          if (err instanceof NotFoundError) {
            sendJson(404, { error: (err as Error).message });
            return;
          }
          if (err instanceof ValidationError) {
            sendJson(400, { error: (err as Error).message });
            return;
          }
          throw err;
        }
        return;
      }

      // Issue #3 P4: «Reanudar al restablecerse»: the same agent goes on when its budget is back.
      const resumeMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/agents\/([^/]+)\/resume$/);
      if (resumeMatch && method === 'POST') {
        const body = await readJson(4 * 1024);
        try {
          sendJson(200, await orchestrator.scheduleResume(resumeMatch[1], decodeURIComponent(resumeMatch[2]), body.at));
        } catch (err: unknown) {
          if (err instanceof NotFoundError) {
            sendJson(404, { error: (err as Error).message });
            return;
          }
          if (err instanceof ValidationError) {
            sendJson(400, { error: (err as Error).message });
            return;
          }
          throw err;
        }
        return;
      }

      // Issue #3: the run's agents that ended and were not replaced (the panel's «Cerrados»).
      const closedMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/closed-agents$/);
      if (closedMatch && method === 'GET') {
        try {
          sendJson(200, await orchestrator.getClosedAgents(closedMatch[1]));
        } catch (err: unknown) {
          if (err instanceof NotFoundError) {
            sendJson(404, { error: (err as Error).message });
            return;
          }
          throw err;
        }
        return;
      }

      const vscodeMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/vscode$/);
      if (vscodeMatch && method === 'POST') {
        const runId = decodeURIComponent(vscodeMatch[1]);
        try {
          sendJson(200, orchestrator.prepareRunVsCode(runId));
        } catch (err: unknown) {
          if (err instanceof NotFoundError) { sendJson(404, { error: err.message }); return; }
          if (err instanceof ValidationError) { sendJson(400, { error: err.message }); return; }
          throw err;
        }
        return;
      }

      const tunnelsMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/tunnels$/);
      if (tunnelsMatch) {
        const runId = decodeURIComponent(tunnelsMatch[1]);
        try {
          if (method === 'GET') {
            sendJson(200, { run_id: runId, tunnels: orchestrator.listTunnels(runId) });
            return;
          }
          if (method === 'POST') {
            const body = await readJson(4 * 1024);
            const localPort = body?.local_port !== undefined && body?.local_port !== null && String(body.local_port).trim() !== ''
              ? Number(body.local_port)
              : undefined;
            sendJson(200, await orchestrator.openTunnel(runId, Number(body?.port), localPort));
            return;
          }
        } catch (err: unknown) {
          if (err instanceof NotFoundError) { sendJson(404, { error: err.message }); return; }
          if (err instanceof ValidationError) { sendJson(400, { error: err.message }); return; }
          throw err;
        }
      }

      const tunnelPortMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/tunnels\/([^/]+)$/);
      if (tunnelPortMatch && method === 'DELETE') {
        const runId = decodeURIComponent(tunnelPortMatch[1]);
        const port = Number(decodeURIComponent(tunnelPortMatch[2]));
        try {
          sendJson(200, { closed: await orchestrator.closeTunnel(runId, port) });
        } catch (err: unknown) {
          if (err instanceof NotFoundError) { sendJson(404, { error: err.message }); return; }
          if (err instanceof ValidationError) { sendJson(400, { error: err.message }); return; }
          throw err;
        }
        return;
      }

      // Artifacts API & web viewer for container reports (/workspace/artifacts)
      const artifactsApiMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/artifacts$/);
      if (artifactsApiMatch && method === 'GET') {
        const runId = decodeURIComponent(artifactsApiMatch[1]);
        try {
          const listed = await orchestrator.listRunArtifacts(runId);
          sendJson(200, { run_id: runId, dir: listed.dir, artifacts: listed.artifacts });
        } catch (err: unknown) {
          if (err instanceof NotFoundError) { sendJson(404, { error: err.message }); return; }
          if (err instanceof ValidationError) { sendJson(400, { error: err.message }); return; }
          throw err;
        }
        return;
      }

      const artifactsSessionMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/artifacts\/session$/);
      if (artifactsSessionMatch && method === 'POST') {
        const runId = decodeURIComponent(artifactsSessionMatch[1]);
        const run = orchestrator.runRepo.get(runId);
        if (!run) {
          sendJson(404, { error: `Run '${runId}' not found` });
          return;
        }
        const now = Date.now();
        for (const [k, v] of artifactSessions) if (v.expiresAt <= now) artifactSessions.delete(k);
        for (const [k, v] of artifactCookies) if (v.expiresAt <= now) artifactCookies.delete(k);
        const code = crypto.randomBytes(18).toString('hex');
        artifactSessions.set(code, { runId, expiresAt: now + 5 * 60 * 1000 });
        sendJson(200, { url: `http://${host}/runs/${encodeURIComponent(runId)}/artifacts/?s=${code}` });
        return;
      }

      if (artifactWebMatch && method === 'GET') {
        const runId = decodeURIComponent(artifactWebMatch[1]);
        const sub = artifactWebMatch[2] ?? '';
        if (pathname === `/runs/${artifactWebMatch[1]}/artifacts`) {
          res.writeHead(302, { Location: `/runs/${encodeURIComponent(runId)}/artifacts/` });
          res.end();
          return;
        }
        try {
          if (sub === '' || sub === 'index.html') {
            const listed = await orchestrator.listRunArtifacts(runId);
            const ticket = orchestrator.ticketRepo.get(listed.run.ticket_id);
            const html = renderArtifactsPage({
              runId,
              title: ticket?.title || runId,
              artifacts: listed.artifacts,
            });
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(html);
            return;
          }
          if (sub === 'archive.tar.gz') {
            const tarGz = await orchestrator.archiveRunArtifacts(runId);
            res.writeHead(200, {
              'Content-Type': 'application/gzip',
              'Content-Disposition': `attachment; filename="${runId.replace(/[^A-Za-z0-9_.-]/g, '_')}-artifacts.tar.gz"`,
              'Content-Length': String(tarGz.length),
            });
            res.end(tarGz);
            return;
          }
          if (sub.startsWith('raw/')) {
            const relPath = sub.slice(4);
            const file = await orchestrator.readRunArtifact(runId, relPath);
            const download = parsedUrl.searchParams.get('download') === '1';
            const filename = path.posix.basename(file.path).replace(/"/g, '_');
            res.writeHead(200, {
              'Content-Type': file.mime,
              'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="${filename}"`,
              'Content-Length': String(file.size),
            });
            res.end(file.content);
            return;
          }
          sendJson(404, { error: 'Not found' });
        } catch (err: unknown) {
          if (err instanceof NotFoundError || err instanceof ArtifactNotFoundError) {
            sendJson(404, { error: err.message });
            return;
          }
          if (err instanceof ValidationError || err instanceof ArtifactValidationError) {
            sendJson(400, { error: err.message });
            return;
          }
          if (err instanceof ArtifactTooLargeError) {
            sendJson(413, { error: err.message });
            return;
          }
          throw err;
        }
        return;
      }

      // Issue #3 «Relanzar con resumen»: GET the options and the handoff preview for one agent of
      // the run; POST relaunches it (same kind or another) from that handoff.
      const relaunchMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/agents\/([^/]+)\/relaunch$/);
      if (relaunchMatch && (method === 'GET' || method === 'POST')) {
        const runId = relaunchMatch[1];
        const name = decodeURIComponent(relaunchMatch[2]);
        try {
          if (method === 'GET') {
            const options = await orchestrator.relaunchOptions(runId, name);
            const to = parsedUrl.searchParams.get('agent') || options.from;
            const reason = parsedUrl.searchParams.get('reason') || 'relanzado a mano';
            const handoff = await orchestrator.relaunchHandoff(runId, name, to, reason.slice(0, 200));
            sendJson(200, { ...options, handoff });
          } else {
            const body = await readJson(128 * 1024);
            sendJson(200, await orchestrator.relaunchAgent(runId, name, body));
          }
        } catch (err: unknown) {
          if (err instanceof NotFoundError) {
            sendJson(404, { error: (err as Error).message });
            return;
          }
          if (err instanceof ValidationError) {
            sendJson(400, { error: (err as Error).message });
            return;
          }
          throw err;
        }
        return;
      }

      // P7: «Terminado»: mark a running or waiting run as finished keeping container and session alive.
      const runFinishMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/finish$/);
      if (runFinishMatch && method === 'POST') {
        const runId = runFinishMatch[1];
        if (!orchestrator.runRepo.get(runId)) {
          sendJson(404, { error: `Run '${runId}' not found` });
          return;
        }
        try {
          const run = await orchestrator.finishRun(runId);
          sendJson(200, run);
        } catch (err: unknown) {
          if (err instanceof ValidationError) {
            sendJson(400, { error: (err as Error).message });
            return;
          }
          throw err;
        }
        return;
      }

      // P7 (criterion 8): get the team status for a run
      const runTeamStatusMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/team-status$/);
      if (runTeamStatusMatch && method === 'GET') {
        const runId = runTeamStatusMatch[1];
        if (!orchestrator.runRepo.get(runId)) {
          sendJson(404, { error: `Run '${runId}' not found` });
          return;
        }
        try {
          const status = await orchestrator.getRunTeamStatus(runId);
          sendJson(200, status);
        } catch (err: unknown) {
          if (err instanceof ValidationError) {
            sendJson(400, { error: (err as Error).message });
            return;
          }
          sendJson(500, { error: (err as Error).message });
        }
        return;
      }

      // P4: endpoint GET /runs/:id/terminals (proxy hc ls for the run's machine)
      const runTerminalsMatch = pathname.match(/^(?:\/api\/v1)?\/runs\/([^/]+)\/terminals$/);
      if (runTerminalsMatch && method === 'GET') {
        const runId = runTerminalsMatch[1];
        if (!orchestrator.runRepo.get(runId)) {
          sendJson(404, { error: `Run '${runId}' not found` });
          return;
        }
        try {
          const terminals = await orchestrator.getRunTerminals(runId);
          sendJson(200, terminals);
        } catch (err: unknown) {
          if (err instanceof ValidationError) {
            sendJson(400, { error: (err as Error).message });
            return;
          }
          sendJson(500, { error: (err as Error).message });
        }
        return;
      }

      const runTransitionMatch =pathname.match(/^\/api\/v1\/runs\/([^/]+)\/transition$/);
      if (runTransitionMatch && method === 'POST') {
        const runId = runTransitionMatch[1];
        const existingRun = orchestrator.runRepo.get(runId);
        if (!existingRun) {
          sendJson(404, { error: `Run '${runId}' not found` });
          return;
        }
        const body = await readJson();
        const newState = body.state as RunState;
        const reason = body.reason ? String(body.reason) : undefined;
        if (!newState) {
          sendJson(400, { error: "'state' is required" });
          return;
        }
        // D1: /transition only allows cancel and transitions that do not skip verification or PR
        const DISALLOWED_STATES = new Set<RunState>(['finished', 'pr_ready', 'verifying']);
        if (DISALLOWED_STATES.has(newState)) {
          sendJson(400, {
            error: `Transition to '${newState}' is not allowed: /transition only allows cancel and transitions that do not skip verification or PR (D1)`,
          });
          return;
        }
        const run = await orchestrator.transitionRun(runId, newState, reason);
        sendJson(200, run);
        return;
      }

      const runCostMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)\/cost$/);
      if (runCostMatch && method === 'POST') {
        const runId = runCostMatch[1];
        const existingRun = orchestrator.runRepo.get(runId);
        if (!existingRun) {
          sendJson(404, { error: `Run '${runId}' not found` });
          return;
        }
        const body = await readJson();
        const costUsd = Number(body.cost_usd);
        if (isNaN(costUsd) || !isFinite(costUsd) || costUsd < 0) {
          sendJson(400, { error: "'cost_usd' must be a non-negative finite number" });
          return;
        }
        orchestrator.costTracker.recordCost(runId, costUsd);
        await orchestrator.watchdog.checkRun(runId);
        sendJson(200, { success: true, cost_usd: costUsd });
        return;
      }

      const runGetMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)$/);
      if (runGetMatch) {
        const runId = runGetMatch[1];
        if (method === 'GET') {
          const run = orchestrator.runRepo.get(runId);
          if (!run) {
            sendJson(404, { error: 'Run not found' });
            return;
          }
          sendJson(200, orchestrator.annotateRun(run));
          return;
        }
        if (method === 'DELETE') {
          const r = orchestrator.runRepo.get(runId);
          if (!r) {
            sendJson(404, { error: 'Run not found' });
            return;
          }
          const force = parsedUrl.searchParams.get('force') === 'true';
          try {
            await orchestrator.deleteTicket(r.ticket_id, { force });
            sendJson(200, { success: true });
          } catch (err: unknown) {
            if (err instanceof UnmergedBranchError) {
              sendJson(409, {
                error: 'unmerged_branch',
                message: err.message,
                repo: err.repo,
                branch: err.branch,
                base: err.base,
              });
            } else if (err instanceof NotFoundError) {
              sendJson(404, { error: (err as Error).message });
            } else {
              sendJson(500, { error: (err as Error).message });
            }
          }
          return;
        }
      }

      // 6. Settings / Agent Credentials (D13: returns summary only)
      if (pathname === '/api/v1/settings/credentials') {
        if (method === 'GET') {
          const cooldowns = orchestrator.getAgentBudgetCooldowns();
          const summaries = orchestrator.settingsRepo.listSummaries().map((s) => ({
            ...s,
            cooldown: cooldowns[s.agent] ?? null,
          }));
          sendJson(200, summaries);
          return;
        }
      }

      const credMatch = pathname.match(/^\/api\/v1\/settings\/credentials\/([^/]+)$/);
      if (credMatch) {
        const agent = credMatch[1];
        if (method === 'GET') {
          const summary = orchestrator.settingsRepo.getSummary(agent);
          sendJson(200, summary);
          return;
        }
        if (method === 'PUT') {
          if (!isValidAgent(agent)) {
            sendJson(400, { error: `Invalid agent '${agent}' (N8)` });
            return;
          }
          const body = await readJson();
          const configJson = String(body.config_json || '');
          const provider = body.provider ? String(body.provider) : undefined;
          if (!configJson) {
            sendJson(400, { error: "'config_json' is required" });
            return;
          }
          // pi: a provider saved without a key keeps the stored one (Ajustes never shows it).
          const toStore = agent === 'pi' ? keepPiKeys(orchestrator.settingsRepo.getCredential('pi')?.config_json, configJson) : configJson;
          orchestrator.settingsRepo.setCredential(agent, toStore, provider);
          const summary = orchestrator.settingsRepo.getSummary(agent);
          sendJson(200, summary);
          return;
        }
        if (method === 'DELETE') {
          orchestrator.settingsRepo.deleteCredential(agent);
          const summary = orchestrator.settingsRepo.getSummary(agent);
          sendJson(200, summary);
          return;
        }
      }

      // OAuth login per agent: agy (P1), claude (`claude setup-token`, plan
      // bond-app-claude-agente P2), codex (ChatGPT, browser callback replayed in the
      // container) and copilot (device code), plan bond-app-codex-copilot P2. The API never
      // returns a token, only the session state.
      const loginMatch = pathname.match(/^\/api\/v1\/settings\/(agy|claude|codex|copilot|azure)\/login(\/.*)?$/);
      if (loginMatch) {
        const loginManager = {
          agy: orchestrator.agyLoginManager,
          claude: orchestrator.claudeLoginManager,
          codex: orchestrator.codexLoginManager,
          copilot: orchestrator.copilotLoginManager,
          azure: orchestrator.azureLoginManager,
        }[loginMatch[1] as 'agy' | 'claude' | 'codex' | 'copilot' | 'azure'];
        const sub = loginMatch[2] ?? '';
        if (sub === '' || sub === '/status') {
          if (method === 'GET') {
            sendJson(200, loginManager.getStatus());
            return;
          }
          if (method === 'POST') {
            const status = await loginManager.start();
            sendJson(200, status);
            return;
          }
        }
        if (sub === '/start' && method === 'POST') {
          // The Azure login may name its tenant (subscriptions in another tenant than the account's).
          const body = loginMatch[1] === 'azure' ? await readJson(4096) : {};
          const extra: string[] = [];
          if (loginMatch[1] === 'azure' && body.tenant !== undefined && body.tenant !== null && body.tenant !== '') {
            if (typeof body.tenant !== 'string' || !AZURE_TENANT_RE.test(body.tenant.trim())) {
              sendJson(400, { error: "'tenant' must be a tenant id (GUID) or domain (contoso.onmicrosoft.com)" });
              return;
            }
            extra.push('--tenant', body.tenant.trim());
          }
          const status = await loginManager.start(extra);
          sendJson(200, status);
          return;
        }
        if (sub === '/url' && method === 'GET') {
          const status = loginManager.getStatus();
          sendJson(200, { url: status.url ?? null });
          return;
        }
        if (sub === '/code' && method === 'POST') {
          const body = await readJson();
          if (typeof body.code !== 'string' || !body.code.trim()) {
            sendJson(400, { error: "'code' must be a non-empty string" });
            return;
          }
          try {
            const status = await loginManager.submitCode(body.code.trim());
            sendJson(200, status);
          } catch (err: unknown) {
            sendJson(400, { error: (err as Error).message });
          }
          return;
        }
        if (sub === '/finish' && method === 'POST') {
          const res = await loginManager.finish();
          sendJson(200, res);
          return;
        }
        if ((sub === '/cancel' && method === 'POST') || (sub === '' && method === 'DELETE')) {
          const status = await loginManager.cancel();
          sendJson(200, status);
          return;
        }
      }

      // Issue #4 (P1): the Azure session (who, tenant, subscriptions; never a token), the
      // default subscription, and «Cerrar sesión de Azure».
      if (pathname === '/api/v1/settings/azure-login') {
        if (method === 'GET') {
          sendJson(200, orchestrator.settingsRepo.getAzureLoginSummary());
          return;
        }
        if (method === 'PUT') {
          const body = await readJson();
          if (typeof body.subscription_id !== 'string' || !/^[0-9a-fA-F-]{36}$/.test(body.subscription_id)) {
            sendJson(400, { error: "'subscription_id' must be a subscription id (GUID)" });
            return;
          }
          try {
            sendJson(200, orchestrator.settingsRepo.setAzureSubscription(body.subscription_id));
          } catch (err: unknown) {
            sendJson(400, { error: (err as Error).message });
          }
          return;
        }
        if (method === 'DELETE') {
          orchestrator.settingsRepo.deleteAzureLogin();
          sendJson(200, orchestrator.settingsRepo.getAzureLoginSummary());
          return;
        }
      }

      // D20: the GitHub credential for the runs' clones (the user's gh session). The API
      // only ever says whether one is stored and for which login; never the token.
      if (pathname === '/api/v1/settings/github') {
        if (method === 'GET') {
          sendJson(200, orchestrator.settingsRepo.getGitHubSummary());
          return;
        }
        if (method === 'PUT') {
          const body = await readJson();
          if (!validateGitHubToken(body.token)) {
            sendJson(400, { error: "'token' must be a GitHub token (letters, digits and _)" });
            return;
          }
          const login = body.login === undefined || body.login === null || body.login === '' ? null : body.login;
          if (login !== null && !validateGitHubLogin(login)) {
            sendJson(400, { error: "'login' is not a valid GitHub login" });
            return;
          }
          sendJson(200, orchestrator.settingsRepo.setGitHubCredential(body.token, login));
          return;
        }
        if (method === 'DELETE') {
          orchestrator.settingsRepo.deleteGitHubCredential();
          sendJson(200, orchestrator.settingsRepo.getGitHubSummary());
          return;
        }
      }

      // Plan bond-app-azure-jira (P2): Jira Cloud credential (email + API token).
      // The API only ever says whether one is stored, for which site, email and account; never the token.
      if (pathname === '/api/v1/settings/jira') {
        if (method === 'GET') {
          sendJson(200, orchestrator.settingsRepo.getJiraSummary());
          return;
        }
        if (method === 'PUT') {
          const body = await readJson();
          const site = typeof body.site === 'string' ? body.site.trim() : '';
          const email = typeof body.email === 'string' ? body.email.trim() : '';
          const agentsEnabled = body.agents_enabled !== false;

          if (!validateJiraSite(site)) {
            sendJson(400, { error: "'site' must be a Jira Cloud URL (https://<name>.atlassian.net)" });
            return;
          }
          if (!validateJiraEmail(email)) {
            sendJson(400, { error: "'email' is required and must be a valid email" });
            return;
          }
          let token = typeof body.token === 'string' ? body.token.trim() : '';
          if (!validateJiraToken(token)) {
            // Empty token with a credential already stored: keep the stored one, so the
            // site, the email or the «Disponible para los agentes» switch can be
            // changed without retyping the token (the API never shows it).
            const existing = orchestrator.settingsRepo.getJiraCredential();
            if (!existing) {
              sendJson(400, { error: "'token' is required" });
              return;
            }
            token = existing.token;
          }

          let accountName: string | undefined;
          try {
            const user = await orchestrator.jira.myself(site, email, token);
            accountName = user.displayName;
          } catch (err: unknown) {
            const status = err instanceof JiraApiError ? err.status : 0;
            const msg = (err as Error).message;
            if (status === 401 || status === 403) {
              sendJson(409, { error: 'jira_authentication_failed', detail: msg });
            } else {
              sendJson(400, { error: 'jira_connection_failed', detail: msg });
            }
            return;
          }

          const summary = orchestrator.settingsRepo.setJiraCredential(
            site,
            email,
            token,
            agentsEnabled,
            accountName
          );
          sendJson(200, summary);
          return;
        }
        if (method === 'DELETE') {
          orchestrator.settingsRepo.deleteJiraCredential();
          sendJson(200, orchestrator.settingsRepo.getJiraSummary());
          return;
        }
      }

      // Plan bond-app-azure-jira P1: the Azure DevOps PAT (Azure Repos). PUT checks it against
      // the organization before storing it; the PAT never comes back.
      if (pathname === '/api/v1/settings/azure-devops') {
        const repo = orchestrator.settingsRepo;
        if (method === 'GET') {
          sendJson(200, repo.getAzureDevOpsSummary());
          return;
        }
        if (method === 'PUT') {
          const body = await readJson();
          const agents = body.agents_enabled === undefined ? undefined : body.agents_enabled;
          if (agents !== undefined && typeof agents !== 'boolean') {
            sendJson(400, { error: "'agents_enabled' must be a boolean" });
            return;
          }
          if (body.pat === undefined && body.org_url === undefined) {
            if (agents === undefined || !repo.getAzureDevOpsCredential()) {
              sendJson(400, { error: "'org_url' and 'pat' are required" });
              return;
            }
            sendJson(200, repo.setAzureDevOpsAgentsEnabled(agents));
            return;
          }
          const orgUrl = normalizeAzureOrgUrl(String(body.org_url ?? ''));
          if (!orgUrl) {
            sendJson(400, { error: "'org_url' must be https://dev.azure.com/<organización>" });
            return;
          }
          const pat = String(body.pat ?? '').trim();
          if (!/^[A-Za-z0-9]{20,200}$/.test(pat)) {
            sendJson(400, { error: "'pat' must be an Azure DevOps personal access token" });
            return;
          }
          let who: { name: string; email?: string };
          try {
            who = await orchestrator.azure.whoAmI(pat, orgUrl);
          } catch (err: unknown) {
            sendJson(409, { error: 'azure_devops_rejected', detail: (err as Error).message });
            return;
          }
          sendJson(200, repo.setAzureDevOpsCredential(orgUrl, pat, who.email ? `${who.name} <${who.email}>` : who.name, agents ?? true));
          return;
        }
        if (method === 'DELETE') {
          repo.deleteAzureDevOpsCredential();
          sendJson(200, repo.getAzureDevOpsSummary());
          return;
        }
      }

      // P4 (instalador): installation diagnostics report (no secrets).
      if (pathname === '/api/v1/doctor' && method === 'GET') {
        const report = await (hooks.runDoctor ?? runDoctor)({
          port: orchestrator.config.port,
          host: orchestrator.config.host,
          dataDir: orchestrator.config.dataDir,
          runnerImage: orchestrator.config.runnerImage,
          deps: {
            checkHealth: async () => ({ ok: true, statusCode: 200 }),
            fetchSetupState: async () => await orchestrator.getSetupState(),
            ...hooks.doctorDeps,
          },
        });
        sendJson(200, report);
        return;
      }

      // W-P1 (wizard): aggregated setup state. GET says what is missing; PUT stores the
      // agent selection and setup_done (only via an explicit write). No credentials here:
      // the aggregate only says whether each piece is configured (D13 summaries).
      // LOOP P1 (issue #2): the loop defaults of Ajustes (a new ticket's iterations; stall rounds).
      if (pathname === '/api/v1/settings/loop') {
        if (method === 'GET') {
          sendJson(200, orchestrator.settingsRepo.getLoopDefaults());
          return;
        }
        if (method === 'PUT') {
          const body = await readJson(4 * 1024);
          try {
            sendJson(200, orchestrator.settingsRepo.saveLoopDefaults(body));
          } catch (err: unknown) {
            sendJson(400, { error: (err as Error).message });
          }
          return;
        }
      }

      if (pathname === '/api/v1/setup') {
        if (method === 'GET') {
          const setup = await orchestrator.getSetupState();
          sendJson(200, { ...setup, cooldowns: orchestrator.getAgentBudgetCooldowns() });
          return;
        }
        if (method === 'PUT') {
          const body = await readJson();
          const selection: {
            agents_selected?: string[];
            setup_done?: boolean;
            suggestions_model?: string | null;
            default_model?: string | null;
            models?: string[];
            tools_selected?: string[];
            apt_extra?: string[];
          } = {};
          if (body.agents_selected !== undefined) {
            const sel: unknown = body.agents_selected;
            if (!Array.isArray(sel) || sel.some((a) => typeof a !== 'string' || !isSetupAgent(a))) {
              sendJson(400, {
                error: `'agents_selected' must be a list of the agents the image supports: ${SETUP_AGENTS.join(', ')}`,
              });
              return;
            }
            selection.agents_selected = [...new Set(sel as string[])];
          }
          if (body.setup_done !== undefined) {
            if (typeof body.setup_done !== 'boolean') {
              sendJson(400, { error: "'setup_done' must be a boolean" });
              return;
            }
            selection.setup_done = body.setup_done;
          }
          if (body.suggestions_model !== undefined) {
            // W-P4: loose validation (the plan's contract): a string id or null; whether
            // the model still exists in the provider is not checked — a later PUT or run
            // simply stops using it. '' reads as «sin sugerencias».
            const v = body.suggestions_model;
            if (v === null) selection.suggestions_model = null;
            else if (typeof v === 'string') selection.suggestions_model = v.trim() || null;
            else {
              sendJson(400, { error: "'suggestions_model' must be a string or null" });
              return;
            }
          }
          if (body.default_model !== undefined) {
            const v = body.default_model;
            if (v === null) selection.default_model = null;
            else if (typeof v === 'string') selection.default_model = v.trim() || null;
            else {
              sendJson(400, { error: "'default_model' must be a string or null" });
              return;
            }
          }
          if (body.models !== undefined) {
            const m = body.models;
            if (!Array.isArray(m) || m.some((x) => typeof x !== 'string')) {
              sendJson(400, { error: "'models' must be an array of strings" });
              return;
            }
            const sanitized = (m as string[]).map((x) => x.trim()).filter(Boolean);
            selection.models = [...new Set(sanitized)];
          }
          // Plan bond-app-ajustes-imagen P2: tool groups of the catalog and extra Debian packages.
          try {
            if (body.tools_selected !== undefined) selection.tools_selected = validateToolGroups(body.tools_selected);
            if (body.apt_extra !== undefined) selection.apt_extra = validateAptExtra(body.apt_extra);
          } catch (err: unknown) {
            sendJson(400, { error: (err as Error).message });
            return;
          }
          orchestrator.saveSetup(selection);
          sendJson(200, await orchestrator.getSetupState());
          return;
        }
      }

      // W-P4: model list of an OpenAI-compatible provider, proxied by the orchestrator
      // (the browser never talks to the provider and the API key never goes to the log).
      if (pathname === '/api/v1/setup/models' && method === 'POST') {
        const body = await readJson(16 * 1024);
        const baseUrl = typeof body.base_url === 'string' ? body.base_url.trim() : '';
        if (!baseUrl || !normalizeProviderBase(baseUrl)) {
          sendJson(400, { error: "'base_url' must be an http(s) URL" });
          return;
        }
        const apiKey = typeof body.api_key === 'string' && body.api_key.trim() ? body.api_key.trim() : undefined;
        try {
          const models = await listProviderModels({ baseUrl, apiKey });
          sendJson(200, { models });
        } catch (err) {
          // ProviderModelsError messages carry neither the key nor the URL.
          if (err instanceof ProviderModelsError) {
            sendJson(502, { error: err.message });
          } else {
            sendJson(502, { error: 'could not list the provider models' });
          }
        }
        return;
      }

      // P2 criterion 7 (D7) + image plan P2: rebuild the runner image. Optional JSON body
      // {bond?, hc?, hc_sha256?, herdr?, herdr_sha256?, pi?} pins new versions via --build-arg
      // (review M4; a new hc version needs its checksum, P2 debt N1), and {agents?}
      // (non-empty string array) picks the agent list baked by runner/setup.sh. Optional
      // config_dir / credentials_file name paths inside the data dir (validated by the
      // builder; credentials must be 0600, and an image built with them is a local secret, D-A).
      // «Reiniciar orquestador» (Ajustes): answer first, then the process stops like Ctrl+C
      // and starts again with the same argv and environment (RUNNER_IMAGE, --data-dir...).
      if (pathname === '/api/v1/system/restart' && method === 'POST') {
        const onRestart = hooks.onRestart;
        if (!onRestart) {
          sendJson(501, { error: 'this orchestrator process cannot restart itself' });
          return;
        }
        res.once('finish', () => setImmediate(onRestart));
        sendJson(202, { restarting: true });
        return;
      }

      // «Limpieza» (Ajustes → Avanzado): inspect and remove orphaned bond-app resources.
      if (pathname === '/api/v1/cleanup' && method === 'GET') {
        const allInstances = parsedUrl.searchParams.get('all_instances') === '1' || parsedUrl.searchParams.get('all_instances') === 'true';
        sendJson(200, await orchestrator.inspectCleanup({ allInstances }));
        return;
      }
      if (pathname === '/api/v1/cleanup' && method === 'POST') {
        const body = await readJson(4 * 1024);
        const includeDanglingImages = Boolean(body?.include_dangling_images);
        const allInstances = Boolean(body?.all_instances);
        sendJson(200, await orchestrator.runCleanup({ includeDanglingImages, allInstances }));
        return;
      }

      // «Navegador del host» (Ajustes): estado, y abrir su Chrome para iniciar sesión.
      if (pathname === '/api/v1/host-browser' && method === 'GET') {
        sendJson(200, orchestrator.hostBrowser.status());
        return;
      }
      if (pathname === '/api/v1/host-browser/open' && method === 'POST') {
        try {
          await orchestrator.hostBrowser.ensureBrowser();
          sendJson(200, orchestrator.hostBrowser.status());
        } catch (err: unknown) {
          sendJson(502, { error: (err as Error).message });
        }
        return;
      }

      // «Nuevo hub» (menu Hubs): dónde crear su repo, crearlo y seguir el trabajo.
      if (pathname === '/api/v1/hubs/targets' && method === 'GET') {
        sendJson(200, await orchestrator.hubTargets());
        return;
      }
      if (pathname === '/api/v1/repos/branches' && method === 'GET') {
        const url = String(parsedUrl.searchParams.get('url') || '').trim();
        if (!validateRepoUrl(url)) {
          sendJson(400, { error: "'url' must be a GitHub or Azure Repos URL" });
          return;
        }
        sendJson(200, await orchestrator.repoBranches(url));
        return;
      }
      if (pathname === '/api/v1/repos/hubs' && method === 'GET') {
        const url = String(parsedUrl.searchParams.get('url') || '').trim();
        if (!validateRepoUrl(url)) {
          sendJson(400, { error: "'url' must be a GitHub or Azure Repos URL" });
          return;
        }
        sendJson(200, { hubs: await orchestrator.hubsUsingRepo(url) });
        return;
      }
      if (pathname === '/api/v1/hubs/empty' && method === 'GET') {
        const url = String(parsedUrl.searchParams.get('url') || '').trim();
        if (!validateRepoUrl(url)) {
          sendJson(400, { error: "'url' must be a GitHub or Azure Repos URL" });
          return;
        }
        sendJson(200, await orchestrator.hubRepoEmpty(url));
        return;
      }
      // «Nuevo hub»: una organización de GitHub escrita a mano (no está en la lista de /hubs/targets).
      if (pathname === '/api/v1/hubs/owner' && method === 'GET') {
        const name = String(parsedUrl.searchParams.get('name') || '').trim();
        const token = orchestrator.settingsRepo.getGitHubToken();
        if (!token) {
          sendJson(200, { ok: false, error: 'Sin sesión de GitHub: conéctala en Ajustes' });
          return;
        }
        try {
          const info = await orchestrator.github.orgInfo(token, name);
          if (!info.exists) sendJson(200, { ok: false, error: `No encuentro la organización «${name}» en GitHub (o tu sesión no la ve)` });
          else if (info.member === false) sendJson(200, { ok: false, error: `No eres miembro de «${name}»: no podrás crear el repo ahí` });
          else sendJson(200, { ok: true, note: info.member === null ? 'Existe; si no tienes permiso para crear repos ahí, GitHub lo dirá al crear el hub' : null });
        } catch (err: unknown) {
          sendJson(200, { ok: false, error: (err as Error).message });
        }
        return;
      }
      // «Comprimir contexto (headroom)»: qué proveedores de pi pasarían por el proxy (sin claves).
      if (pathname === '/api/v1/settings/headroom' && method === 'GET') {
        sendJson(200, orchestrator.headroomPiStatus());
        return;
      }
      // «Nuevo catálogo» (menu Catálogos): the same job as a hub, with `bond catalog create`.
      if (pathname === '/api/v1/catalogs' && method === 'POST') {
        try {
          sendJson(202, orchestrator.createHubFromUi(parseCatalogCreateInput(await readJson())));
        } catch (err: unknown) {
          if (err instanceof HubCreateError) sendJson(err.status, { error: err.message });
          else throw err;
        }
        return;
      }
      if (pathname === '/api/v1/hubs' && method === 'POST') {
        try {
          sendJson(202, orchestrator.createHubFromUi(parseHubCreateInput(await readJson())));
        } catch (err: unknown) {
          if (err instanceof HubCreateError) sendJson(err.status, { error: err.message });
          else throw err;
        }
        return;
      }
      const hubJob = /^\/api\/v1\/hubs\/jobs\/([0-9a-f]{12})$/.exec(pathname);
      if (hubJob && method === 'GET') {
        const job = orchestrator.hubCreator.get(hubJob[1]);
        if (job) sendJson(200, job);
        else sendJson(404, { error: 'hub_job_not_found' });
        return;
      }

      // «Hay versión nueva»: the last check of bond-app and bond against npm; POST asks again now.
      if (pathname === '/api/v1/system/updates' && (method === 'GET' || method === 'POST')) {
        sendJson(200, method === 'POST' ? await orchestrator.updates.check() : orchestrator.updates.get());
        return;
      }

      // Progress of the image build in flight, or how the last one ended (Ajustes → Imagen).
      if (pathname === '/api/v1/system/rebuild' && method === 'GET') {
        sendJson(200, orchestrator.getRebuildStatus());
        return;
      }

      if (pathname === '/api/v1/system/rebuild' && method === 'POST') {
        let body: Record<string, unknown> = {};
        // Optional JSON body; readJson resolves {} on an empty body, and this keeps
        // working with chunked transfer-encoding (no content-length header).
        body = await readJson();
        const versions: RunnerVersions = {};
        for (const key of ['bond', 'hc', 'hc_sha256', 'herdr', 'herdr_sha256', 'pi'] as const) {
          const value = body[key];
          if (value !== undefined) versions[key] = String(value);
        }
        const extras: {
          agents?: string[];
          skip_az?: boolean;
          skip_gh?: boolean;
          tools?: string[];
          apt_extra?: string[];
          config_dir?: string;
          credentials_file?: string;
        } = {};
        if (body.agents !== undefined) {
          if (!Array.isArray(body.agents) || body.agents.length === 0) {
            sendJson(400, { error: "'agents' must be a non-empty array of agent names" });
            return;
          }
          extras.agents = body.agents.map((a) => String(a));
        }
        if (body.tools !== undefined) {
          if (!Array.isArray(body.tools)) {
            sendJson(400, { error: "'tools' must be an array of tool group ids" });
            return;
          }
          extras.tools = body.tools.map((t) => String(t));
        }
        if (body.apt_extra !== undefined) {
          if (!Array.isArray(body.apt_extra)) {
            sendJson(400, { error: "'apt_extra' must be an array of Debian package names" });
            return;
          }
          extras.apt_extra = body.apt_extra.map((t) => String(t));
        }
        for (const key of ['skip_az', 'skip_gh'] as const) {
          const value = body[key];
          if (typeof value === 'boolean') extras[key] = value;
        }
        for (const key of ['config_dir', 'credentials_file'] as const) {
          const value = body[key];
          if (typeof value === 'string' && value.trim()) extras[key] = value.trim();
        }
        const result = await orchestrator.rebuildRunnerImage(versions, extras);
        sendJson(200, result);
        return;
      }

      // Not found
      sendJson(404, { error: 'Not found' });
    } catch (err: unknown) {
      if (err instanceof RebuildInProgressError || err instanceof ConflictError) {
        sendJson(409, { error: (err as Error).message });
        return;
      }
      if (err instanceof InvalidVersionError || err instanceof InvalidBuildOptionsError || err instanceof JsonParseError || err instanceof ValidationError) {
        sendJson(400, { error: (err as Error).message });
        return;
      }
      if (err instanceof InvalidStateTransitionError) {
        sendJson(400, {
          error: err.message,
          from: err.fromState,
          to: err.toState,
        });
        return;
      }
      if (err instanceof PayloadTooLargeError) {
        sendJson(413, { error: (err as Error).message });
        req.destroy();
        return;
      }
      if (err instanceof NotFoundError) {
        sendJson(404, { error: (err as Error).message });
        return;
      }
      const e = err as Error;
      sendJson(500, { error: e.message || 'Internal server error' });
    }
  });
}
