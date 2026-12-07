import { execFile, spawn } from 'node:child_process';
import path from 'node:path/posix';
import { promisify } from 'node:util';
import type { RunnerImageInfo } from '../types.ts';
import { parseRunnerManifest, parseRunnerManifestTools } from '../core/setup.ts';
import { LABEL_RECIPE } from './image-builder.ts';

const execFileAsync = promisify(execFile);

export function workspaceVolumeName(runId: string): string {
  return `bond-ws-${runId}`;
}

export interface ContainerStartOptions {
  runId: string;
  ticketId: string;
  instanceId?: string;
  containerName?: string;
  image: string;
  network?: string;
  cpus?: number;
  memory?: string;
  pidsLimit?: number;
  securityProfile?: boolean;
  extraMounts?: string[];
  /** Plan 2026-11-30 P2: exclusive named volume mounted at /workspace for this run only. */
  workspaceVolume?: string;
  /**
   * Plan bond-app-ajustes-imagen P4: «Docker en el run». The container runs --privileged
   * with its own anonymous volume for /var/lib/docker (gone with `docker rm -v`, never
   * shared) and BOND_DIND=1, a flag the entrypoint reads to start dockerd. Accepted risk:
   * on Linux such a run can take over the host (decision 2026-11-24).
   */
  docker?: boolean;
}

export interface ContainerInfo {
  containerId: string;
  containerName: string;
  networkName: string;
}

export interface DockerContainerSummary {
  id: string;
  name: string;
  status: string;
  runId?: string;
  ticketId?: string;
  instanceId?: string;
}

export interface DockerNetworkSummary {
  id: string;
  name: string;
  runId?: string;
  instanceId?: string;
}

export interface ExecStreamHandle {
  stdout: NodeJS.ReadableStream;
  stderr: NodeJS.ReadableStream;
  kill: () => void;
  done: Promise<number | null>;
}

export class DockerClient {
  async createNetwork(runId: string, instanceId?: string, networkNameOverride?: string): Promise<string> {
    const networkName = networkNameOverride || `bond-net-${runId}`;
    const args = [
      'network',
      'create',
      '--driver',
      'bridge',
      '--label',
      'bond-app=true',
      '--label',
      `bond-app-run-id=${runId}`,
    ];
    if (instanceId) {
      args.push('--label', `bond-app-instance=${instanceId}`);
    }
    args.push(networkName);

    try {
      await execFileAsync('docker', args);
    } catch (err: unknown) {
      const e = err as { stderr?: string; message?: string };
      const msg = (e.stderr || e.message || '').toLowerCase();
      if (msg.includes('already exists')) {
        const { stdout } = await execFileAsync('docker', ['network', 'inspect', networkName]);
        if (!stdout.includes('"bond-app": "true"') && !stdout.includes('"bond-app":"true"')) {
          throw new Error(`Pre-existing network '${networkName}' exists but is not managed by bond-app (L4)`);
        }
      } else {
        throw err;
      }
    }
    return networkName;
  }

  async removeNetwork(networkName: string): Promise<void> {
    try {
      await execFileAsync('docker', ['network', 'rm', networkName]);
    } catch (err: unknown) {
      const e = err as { stderr?: string; message?: string };
      const msg = (e.stderr || e.message || '').toLowerCase();
      if (!msg.includes('no such network') && !msg.includes('not found')) {
        throw err;
      }
    }
  }

  async inspectNetwork(networkName: string): Promise<Record<string, unknown> | null> {
    try {
      const { stdout } = await execFileAsync('docker', ['network', 'inspect', networkName]);
      const parsed = JSON.parse(stdout);
      if (Array.isArray(parsed) && parsed.length > 0 && typeof parsed[0] === 'object' && parsed[0] !== null) {
        return parsed[0] as Record<string, unknown>;
      }
      return null;
    } catch {
      return null;
    }
  }

  async listManagedNetworks(instanceId?: string): Promise<DockerNetworkSummary[]> {
    const args = [
      'network',
      'ls',
      '--filter',
      'label=bond-app=true',
    ];
    if (instanceId) {
      args.push('--filter', `label=bond-app-instance=${instanceId}`);
    }
    args.push('--format', '{{.ID}}\t{{.Name}}\t{{.Labels}}');

    const { stdout } = await execFileAsync('docker', args);
    const lines = stdout.trim().split('\n').filter(Boolean);

    return lines.map((line) => {
      const [id, name, labelsStr] = line.split('\t');
      const labels = labelsStr ? labelsStr.split(',') : [];
      let runId: string | undefined;
      let instId: string | undefined;

      for (const l of labels) {
        if (l.startsWith('bond-app-run-id=')) {
          runId = l.slice('bond-app-run-id='.length);
        } else if (l.startsWith('bond-app-instance=')) {
          instId = l.slice('bond-app-instance='.length);
        }
      }

      return { id, name, runId, instanceId: instId };
    });
  }

  buildRunArgs(options: ContainerStartOptions, network: string): string[] {
    const containerName = options.containerName || `bond-app-${options.runId}`;

    const args: string[] = [
      'run',
      '-d',
      '--name',
      containerName,
      '--label',
      'bond-app=true',
      '--label',
      `bond-app-run-id=${options.runId}`,
      '--label',
      `bond-app-ticket-id=${options.ticketId}`,
    ];

    if (options.instanceId) {
      args.push('--label', `bond-app-instance=${options.instanceId}`);
    }

    // P3 (D19): no published ports. The host reaches the container only with docker exec
    // (hc machine --via). --init reaps the processes docker exec sessions leave behind.
    // P7 (Ampliación): BOND_TEAM_NO_TABLE=1 disables bond team's live table.
    // P3 (D-BB): BOND_APP=1 selects hc transport in bond; passed defensively for older runner images.
    args.push('--network', network, '--init', '-e', 'BOND_TEAM_NO_TABLE=1', '-e', 'BOND_APP=1');

    if (options.docker) {
      // dockerd needs the privileges the hardened profile drops; nothing else changes.
      args.push('--privileged', '-v', '/var/lib/docker', '-e', 'BOND_DIND=1');
    }

    // Security options: criterion 12
    if (options.securityProfile !== false && !options.docker) {
      args.push(
        '--cap-drop=ALL',
        '--cap-add=CHOWN',
        '--cap-add=DAC_OVERRIDE',
        '--cap-add=FOWNER',
        '--cap-add=SETUID',
        '--cap-add=SETGID',
        '--cap-add=SYS_CHROOT',
        '--cap-add=NET_BIND_SERVICE',
        '--cap-add=AUDIT_WRITE',
        '--security-opt',
        'no-new-privileges'
      );
    }

    // Resource limits (M2)
    const cpus = options.cpus ?? 2;
    const memory = options.memory ?? '2g';
    // dockerd and the containers it starts share the run's pid budget.
    const pidsLimit = options.docker ? Math.max(options.pidsLimit ?? 200, 4096) : (options.pidsLimit ?? 200);

    args.push(`--cpus=${cpus}`, `--memory=${memory}`, `--pids-limit=${pidsLimit}`);

    if (options.workspaceVolume) {
      args.push('-v', `${options.workspaceVolume}:/workspace`);
    }

    if (options.extraMounts) {
      for (const m of options.extraMounts) {
        args.push('-v', m);
      }
    }

    // Image
    args.push(options.image);

    return args;
  }

  async createAndStartContainer(options: ContainerStartOptions): Promise<ContainerInfo> {
    const containerName = options.containerName || `bond-app-${options.runId}`;
    const network = options.network || (await this.createNetwork(options.runId, options.instanceId));

    const args = this.buildRunArgs(options, network);

    const { stdout } = await execFileAsync('docker', args);
    const containerId = stdout.trim();

    return {
      containerId,
      containerName,
      networkName: network,
    };
  }

  async waitForHealthy(containerName: string, timeoutMs = 15000): Promise<boolean> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      try {
        const { stdout } = await execFileAsync('docker', ['exec', containerName, 'runner-health']);
        if (stdout.includes('"running":true')) {
          return true;
        }
      } catch {
        // Wait and retry
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  }

  async injectStdin(
    containerName: string,
    command: string[],
    inputData: string,
    user?: string,
    timeoutMs: number = 30000
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    return new Promise((resolve, reject) => {
      const args = ['exec', '-i'];
      if (user) {
        args.push('-u', user);
      }
      args.push(containerName, ...command);

      const child = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
          reject(new Error(`injectStdin timed out after ${timeoutMs} ms`));
        }
      }, timeoutMs);

      // Handle stdin error to prevent EPIPE from crashing Node (H5)
      child.stdin.on('error', (err) => {
        stderr += `\nstdin error: ${err.message}`;
      });

      child.stdout.on('data', (d) => {
        stdout += d.toString();
      });
      child.stderr.on('data', (d) => {
        stderr += d.toString();
      });

      child.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });

      child.on('close', (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({
            stdout,
            stderr,
            exitCode: code ?? 0,
          });
        }
      });

      try {
        child.stdin.write(inputData, () => {
          try {
            child.stdin.end();
          } catch {
            // ignore
          }
        });
      } catch (err: unknown) {
        stderr += `\nwrite error: ${(err as Error).message}`;
      }
    });
  }

  async exec(
    containerName: string,
    command: string[],
    user?: string,
    timeoutMs: number = 30000
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    const args = ['exec'];
    if (user) {
      args.push('-u', user);
    }
    args.push(containerName, ...command);

    try {
      const { stdout, stderr } = await execFileAsync('docker', args, { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 });
      return { stdout, stderr, exitCode: 0 };
    } catch (err: unknown) {
      const e = err as { stdout?: string; stderr?: string; code?: number; killed?: boolean; message?: string };
      if (e.killed) {
        throw new Error(`docker exec timed out after ${timeoutMs}ms`);
      }
      return {
        stdout: e.stdout || '',
        stderr: e.stderr || e.message || '',
        exitCode: e.code || 1,
      };
    }
  }

  execStream(containerName: string, command: string[], user?: string): ExecStreamHandle {
    const args = ['exec'];
    if (user) {
      args.push('-u', user);
    }
    args.push(containerName, ...command);

    const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const done = new Promise<number | null>((resolve) => {
      child.on('close', (code) => resolve(code));
      child.on('error', () => resolve(null));
    });
    const kill = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    };
    return {
      stdout: child.stdout,
      stderr: child.stderr,
      kill,
      done,
    };
  }

  async ensureWorkspaceVolume(runId: string, instanceId?: string): Promise<string> {
    const name = workspaceVolumeName(runId);
    const args = [
      'volume', 'create',
      '--label', 'bond-app=true',
      '--label', `bond-app-run-id=${runId}`,
    ];
    if (instanceId) args.push('--label', `bond-app-instance=${instanceId}`);
    args.push(name);
    await execFileAsync('docker', args);
    return name;
  }

  async removeVolume(volumeName: string): Promise<void> {
    try {
      await execFileAsync('docker', ['volume', 'rm', '-f', volumeName]);
    } catch (err: unknown) {
      const e = err as { stderr?: string; message?: string };
      const msg = (e.stderr || e.message || '').toLowerCase();
      if (!msg.includes('no such volume') && !msg.includes('not found')) {
        throw err;
      }
    }
  }

  async listManagedVolumes(instanceId?: string, danglingOnly = false): Promise<Array<{ name: string; runId?: string; instanceId?: string }>> {
    const args = ['volume', 'ls', '--filter', 'label=bond-app=true'];
    if (instanceId) args.push('--filter', `label=bond-app-instance=${instanceId}`);
    if (danglingOnly) args.push('--filter', 'dangling=true');
    args.push('--format', '{{.Name}}\t{{.Labels}}');
    const { stdout } = await execFileAsync('docker', args);
    return stdout.trim().split('\n').filter(Boolean).map((line) => {
      const [name, labelsStr] = line.split('\t');
      const labels = labelsStr ? labelsStr.split(',') : [];
      let runId: string | undefined;
      let instId: string | undefined;
      for (const l of labels) {
        if (l.startsWith('bond-app-run-id=')) runId = l.slice('bond-app-run-id='.length);
        else if (l.startsWith('bond-app-instance=')) instId = l.slice('bond-app-instance='.length);
      }
      return { name, runId, instanceId: instId };
    });
  }

  async listDanglingImages(): Promise<string[]> {
    const { stdout } = await execFileAsync('docker', ['image', 'ls', '--filter', 'dangling=true', '-q']);
    return stdout.trim().split('\n').filter(Boolean);
  }

  async pruneDanglingImages(): Promise<number> {
    const before = await this.listDanglingImages();
    if (before.length === 0) return 0;
    await execFileAsync('docker', ['image', 'prune', '-f']);
    const after = await this.listDanglingImages();
    return Math.max(0, before.length - after.length);
  }

  async stopContainer(containerName: string): Promise<void> {
    try {
      await execFileAsync('docker', ['stop', '-t', '5', containerName]);
    } catch (err: unknown) {
      const e = err as { stderr?: string; message?: string };
      const msg = (e.stderr || e.message || '').toLowerCase();
      if (!msg.includes('no such container') && !msg.includes('not found')) throw err;
    }
  }

  async startContainer(containerName: string): Promise<void> {
    await execFileAsync('docker', ['start', containerName]);
  }

  /**
   * Ticket 4ba169ec: change a running container's memory limit without restarting it
   * (`docker update` takes any value, up or down; the kernel enforces the new ceiling).
   */
  async updateContainerMemory(containerName: string, memory: string): Promise<void> {
    await execFileAsync('docker', ['update', `--memory=${memory}`, containerName]);
  }

  async readArchive(containerName: string, targetPath: string, user = 'runner'): Promise<Buffer | null> {
    const check = await this.exec(containerName, ['test', '-e', targetPath], user, 10_000);
    if (check.exitCode !== 0) return null;
    const clean = path.normalize(targetPath).replace(/\/+$/, '') || '/';
    const parent = path.dirname(clean);
    const base = path.basename(clean);
    return new Promise<Buffer>((resolve, reject) => {
      const proc = spawn('docker', ['exec', '-u', user, containerName, 'tar', '-C', parent, '-cf', '-', base], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const chunks: Buffer[] = [];
      let errText = '';
      proc.stdout?.on('data', (d: Buffer) => chunks.push(d));
      proc.stderr?.on('data', (d: Buffer) => { if (errText.length < 2000) errText += d.toString(); });
      proc.on('error', reject);
      proc.on('close', (code) => {
        if (code !== 0) reject(new Error(`tar read failed (${code}) for ${targetPath}: ${errText.trim()}`));
        else resolve(Buffer.concat(chunks));
      });
    });
  }

  async writeArchive(containerName: string, targetPath: string, tarBuffer: Buffer, user = 'runner'): Promise<void> {
    const clean = path.normalize(targetPath).replace(/\/+$/, '') || '/';
    const parent = path.dirname(clean);
    const prep = await this.exec(containerName, ['mkdir', '-p', parent], user, 10_000);
    if (prep.exitCode !== 0) {
      throw new Error(`Failed to prepare destination '${parent}' in ${containerName}: ${prep.stderr.trim()}`);
    }
    await new Promise<void>((resolve, reject) => {
      const proc = spawn('docker', ['exec', '-i', '-u', user, containerName, 'tar', '-C', parent, '-xf', '-'], {
        stdio: ['pipe', 'ignore', 'pipe'],
      });
      let errText = '';
      proc.stderr?.on('data', (d: Buffer) => { if (errText.length < 2000) errText += d.toString(); });
      proc.on('error', reject);
      proc.on('close', (code) => {
        if (code !== 0) reject(new Error(`tar write failed (${code}) for ${targetPath}: ${errText.trim()}`));
        else resolve();
      });
      proc.stdin?.end(tarBuffer);
    });
  }

  async stopAndRemoveContainer(containerName: string, networkName?: string): Promise<number> {
    const t0 = Date.now();
    try {
      await execFileAsync('docker', ['rm', '-f', '-v', containerName]);
    } catch (err: unknown) {
      const e = err as { stderr?: string; message?: string };
      const msg = (e.stderr || e.message || '').toLowerCase();
      if (!msg.includes('no such container') && !msg.includes('not found')) {
        throw err;
      }
    }
    if (networkName) {
      await this.removeNetwork(networkName);
    }
    return Date.now() - t0;
  }

  async listManagedContainers(instanceId?: string): Promise<DockerContainerSummary[]> {
    const args = [
      'ps',
      '-a',
      '--filter',
      'label=bond-app=true',
    ];
    if (instanceId) {
      args.push('--filter', `label=bond-app-instance=${instanceId}`);
    }
    args.push('--format', '{{.ID}}\t{{.Names}}\t{{.Status}}\t{{.Labels}}');

    const { stdout } = await execFileAsync('docker', args);
    const lines = stdout.trim().split('\n').filter(Boolean);

    return lines.map((line) => {
      const [id, name, status, labelsStr] = line.split('\t');
      const labels = labelsStr ? labelsStr.split(',') : [];
      let runId: string | undefined;
      let ticketId: string | undefined;
      let instId: string | undefined;

      for (const l of labels) {
        if (l.startsWith('bond-app-run-id=')) {
          runId = l.slice('bond-app-run-id='.length);
        } else if (l.startsWith('bond-app-ticket-id=')) {
          ticketId = l.slice('bond-app-ticket-id='.length);
        } else if (l.startsWith('bond-app-instance=')) {
          instId = l.slice('bond-app-instance='.length);
        }
      }

      return { id, name, status, runId, ticketId, instanceId: instId };
    });
  }


  async inspectContainer(containerName: string): Promise<Record<string, unknown> | null> {
    try {
      const { stdout } = await execFileAsync('docker', ['inspect', containerName]);
      const data = JSON.parse(stdout);
      return Array.isArray(data) && data.length > 0 ? (data[0] as Record<string, unknown>) : null;
    } catch (err: unknown) {
      const e = err as { stderr?: string; message?: string };
      const msg = (e.stderr || e.message || '').toLowerCase();
      if (msg.includes('no such object') || msg.includes('no such container') || msg.includes('not found')) {
        return null;
      }
      throw err;
    }
  }

  /**
   * W-P1 (wizard): is the runner image there, and which agents does it bake? Presence is
   * a plain `docker image inspect`; the agent list comes from the /opt/runner-agents
   * manifest (image plan P1) read without booting the image's entrypoint: a throwaway
   * `docker run --rm --network none --entrypoint cat` that no process of a run lives in.
   * An older image without the manifest reports present with no agents. Never logs the
   * manifest content; the manifest carries no secrets by design.
   */
  /** The last manifest read, by image id: reading it costs a `docker run`, and Ajustes
   *  asks for the setup state every few seconds (plan bond-app-ajustes-imagen P2). */
  private manifestCache: { id: string; info: RunnerImageInfo } | null = null;

  async inspectImageId(image: string): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync('docker', ['image', 'inspect', '--format', '{{.Id}}', image], { timeout: 5000 });
      return String(stdout).trim() || null;
    } catch {
      return null;
    }
  }

  async inspectRunnerImage(image: string): Promise<RunnerImageInfo> {
    let id: string;
    let recipe: string | undefined;
    try {
      const { stdout } = await execFileAsync(
        'docker',
        // The whole Config as JSON: an image without labels has no Labels key at all, and a
        // template that names it (`index`, `.Config.Labels`) fails instead of printing nothing.
        ['image', 'inspect', image, '--format', '{{.Id}} {{json .Config}}'],
        { timeout: 20_000 }
      );
      const out = String(stdout).trim();
      const space = out.indexOf(' ');
      id = space === -1 ? out : out.slice(0, space);
      try {
        const config = JSON.parse(space === -1 ? 'null' : out.slice(space + 1)) as { Labels?: Record<string, string> | null } | null;
        recipe = config?.Labels?.[LABEL_RECIPE] || undefined;
      } catch {
        recipe = undefined;
      }
    } catch {
      return { present: false };
    }
    const withRecipe = (info: RunnerImageInfo): RunnerImageInfo =>
      recipe ? { ...info, recipe } : { ...info };
    if (this.manifestCache && this.manifestCache.id === id) return withRecipe(this.manifestCache.info);
    try {
      const { stdout } = await execFileAsync(
        'docker',
        ['run', '--rm', '--network', 'none', '--entrypoint', 'cat', image, '/opt/runner-agents'],
        { timeout: 30_000, maxBuffer: 256 * 1024 }
      );
      const agents = parseRunnerManifest(stdout);
      const { tools, apt_extra } = parseRunnerManifestTools(stdout);
      const info: RunnerImageInfo = { present: true, ...(agents.length > 0 ? { agents } : {}), tools, apt_extra };
      this.manifestCache = { id, info };
      return withRecipe(info);
    } catch {
      return withRecipe({ present: true });
    }
  }

  /**
   * Streams a file or directory directly from `fromContainer:fromPath` to `toContainer:toPath`
   * using `docker exec ... tar` without staging archives on the host disk.
   */
  async copyPathBetweenContainers(
    fromContainer: string,
    fromPath: string,
    toContainer: string,
    toPath: string,
    opts: { optional?: boolean; user?: string; timeoutMs?: number } = {}
  ): Promise<boolean> {
    const user = opts.user ?? 'runner';
    const timeoutMs = opts.timeoutMs ?? 180_000;
    if (opts.optional) {
      const check = await this.exec(fromContainer, ['test', '-e', fromPath], user, 10_000);
      if (check.exitCode !== 0) return false;
    }

    const fromClean = path.normalize(fromPath).replace(/\/+$/, '') || '/';
    const toClean = path.normalize(toPath).replace(/\/+$/, '') || '/';
    const fromParent = path.dirname(fromClean);
    const fromBase = path.basename(fromClean);
    const toParent = path.dirname(toClean);

    const prep = await this.exec(toContainer, ['mkdir', '-p', toParent], user, 10_000);
    if (prep.exitCode !== 0) {
      throw new Error(`Failed to prepare destination '${toParent}' in ${toContainer}: ${prep.stderr.trim()}`);
    }

    const srcArgs = ['exec', '-u', user, fromContainer, 'tar', '-C', fromParent, '-cf', '-', fromBase];
    const dstArgs = ['exec', '-i', '-u', user, toContainer, 'tar', '-C', toParent, '-xf', '-'];

    await new Promise<void>((resolve, reject) => {
      const src = spawn('docker', srcArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
      const dst = spawn('docker', dstArgs, { stdio: ['pipe', 'ignore', 'pipe'] });
      let srcErr = '';
      let dstErr = '';
      let settled = false;
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { src.kill('SIGKILL'); } catch { /* ignore */ }
        try { dst.kill('SIGKILL'); } catch { /* ignore */ }
        reject(err);
      };
      const timer = setTimeout(() => fail(new Error(`tar copy timed out after ${timeoutMs}ms (${fromPath})`)), timeoutMs);

      src.stderr?.on('data', (d) => { if (srcErr.length < 2000) srcErr += d.toString(); });
      dst.stderr?.on('data', (d) => { if (dstErr.length < 2000) dstErr += d.toString(); });
      src.on('error', (err) => fail(err));
      dst.on('error', (err) => fail(err));

      src.stdout?.pipe(dst.stdin!);

      let srcCode: number | null = null;
      let dstCode: number | null = null;
      const maybeDone = () => {
        if (srcCode === null || dstCode === null || settled) return;
        settled = true;
        clearTimeout(timer);
        if (srcCode !== 0) {
          reject(new Error(`tar read failed (${srcCode}) for ${fromPath}: ${srcErr.trim()}`));
        } else if (dstCode !== 0) {
          reject(new Error(`tar write failed (${dstCode}) for ${toPath}: ${dstErr.trim()}`));
        } else {
          resolve();
        }
      };

      src.on('close', (code) => {
        srcCode = code ?? 1;
        if (srcCode !== 0) { try { dst.stdin?.end(); } catch { /* ignore */ } }
        maybeDone();
      });
      dst.on('close', (code) => {
        dstCode = code ?? 1;
        maybeDone();
      });
    });

    return true;
  }
}
