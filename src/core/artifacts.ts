import path from 'node:path';
import type { DockerClient } from '../runner/docker-client.ts';

export const ARTIFACTS_DIR = '/workspace/artifacts';
export const MAX_ARTIFACT_BYTES = 100 * 1024 * 1024; // 100 MiB per file via docker exec

export interface ArtifactEntry {
  path: string;
  size: number;
  modified_at: string;
  mime: string;
}

export class ArtifactNotFoundError extends Error {
  constructor(message = 'Artifact not found') {
    super(message);
    this.name = 'ArtifactNotFoundError';
  }
}

export class ArtifactValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArtifactValidationError';
  }
}

export class ArtifactTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArtifactTooLargeError';
  }
}

/** Validate and normalize a relative artifact path, blocking traversal or control characters. */
export function sanitizeArtifactPath(raw: string): string | null {
  if (!raw || typeof raw !== 'string') return null;
  if (raw.includes('\0') || raw.includes('\\')) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  const trimmed = decoded.replace(/^\/+/, '');
  if (!trimmed || trimmed.endsWith('/')) return null;
  const parts = trimmed.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) return null;
  const normalized = path.posix.normalize(trimmed);
  if (!normalized || normalized.startsWith('..') || path.posix.isAbsolute(normalized)) return null;
  return normalized;
}

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.zip': 'application/zip',
};

export function mimeForArtifact(relPath: string): string {
  const ext = path.posix.extname(relPath).toLowerCase();
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

const LIST_ARTIFACTS_SCRIPT = `
const fs = require('fs'), p = require('path');
const root = process.argv[1];
if (!root || !fs.existsSync(root)) { process.stdout.write('[]'); process.exit(0); }
const realRoot = fs.realpathSync(root);
const out = [];
function walk(dir, rel) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const full = p.join(dir, e.name);
    let st;
    try { st = fs.lstatSync(full); } catch { continue; }
    if (st.isSymbolicLink()) continue;
    const nextRel = rel ? rel + '/' + e.name : e.name;
    if (st.isDirectory()) walk(full, nextRel);
    else if (st.isFile()) out.push({ path: nextRel, size: st.size, modified_at: st.mtime.toISOString() });
  }
}
walk(realRoot, '');
out.sort((a, b) => a.path.localeCompare(b.path));
process.stdout.write(JSON.stringify(out));
`;

const READ_ARTIFACT_SCRIPT = `
const fs = require('fs'), p = require('path');
const root = process.argv[1];
const rel = process.argv[2];
const max = Number(process.argv[3] || 0);
if (!root || !rel || !fs.existsSync(root)) process.exit(2);
const realRoot = fs.realpathSync(root);
const target = p.resolve(realRoot, rel);
if (target !== realRoot && !target.startsWith(realRoot + p.sep)) process.exit(3);
let realTarget;
try { realTarget = fs.realpathSync(target); } catch { process.exit(2); }
if (realTarget !== realRoot && !realTarget.startsWith(realRoot + p.sep)) process.exit(3);
const st = fs.statSync(realTarget);
if (!st.isFile()) process.exit(2);
if (max > 0 && st.size > max) { process.stderr.write('TOO_LARGE:' + st.size); process.exit(4); }
process.stdout.write(fs.readFileSync(realTarget).toString('base64'));
`;

export async function listArtifacts(docker: DockerClient, containerName: string): Promise<ArtifactEntry[]> {
  const res = await docker.exec(containerName, ['node', '-e', LIST_ARTIFACTS_SCRIPT, ARTIFACTS_DIR], 'runner', 15_000);
  if (res.exitCode !== 0) {
    throw new Error(`No se pudieron listar los artefactos (${res.exitCode}): ${res.stderr.trim()}`);
  }
  const rows = JSON.parse(res.stdout || '[]') as Array<{ path: string; size: number; modified_at: string }>;
  return rows.map((r) => ({
    path: r.path,
    size: Number(r.size) || 0,
    modified_at: String(r.modified_at || ''),
    mime: mimeForArtifact(r.path),
  }));
}

export async function readArtifact(
  docker: DockerClient,
  containerName: string,
  rawRelPath: string
): Promise<{ content: Buffer; mime: string; size: number; path: string }> {
  const rel = sanitizeArtifactPath(rawRelPath);
  if (!rel) throw new ArtifactValidationError('Ruta de artefacto inválida');
  const res = await docker.exec(
    containerName,
    ['node', '-e', READ_ARTIFACT_SCRIPT, ARTIFACTS_DIR, rel, String(MAX_ARTIFACT_BYTES)],
    'runner',
    30_000
  );
  if (res.exitCode === 2) throw new ArtifactNotFoundError(`Artefacto no encontrado: ${rel}`);
  if (res.exitCode === 3) throw new ArtifactValidationError('Ruta de artefacto fuera de /workspace/artifacts');
  if (res.exitCode === 4) throw new ArtifactTooLargeError(`El artefacto supera el límite de ${Math.round(MAX_ARTIFACT_BYTES / (1024 * 1024))} MB`);
  if (res.exitCode !== 0) {
    throw new Error(`Error leyendo artefacto (${res.exitCode}): ${res.stderr.trim()}`);
  }
  const content = Buffer.from(res.stdout, 'base64');
  return { content, mime: mimeForArtifact(rel), size: content.length, path: rel };
}

export async function archiveArtifacts(docker: DockerClient, containerName: string): Promise<Buffer> {
  const cmd = [
    'sh',
    '-c',
    'test -d "$1" || exit 2; tar -czf - -C "$1" . | base64 -w 0 2>/dev/null || tar -czf - -C "$1" . | base64',
    '--',
    ARTIFACTS_DIR,
  ];
  const res = await docker.exec(containerName, cmd, 'runner', 60_000);
  if (res.exitCode === 2) throw new ArtifactNotFoundError('No hay artefactos en /workspace/artifacts');
  if (res.exitCode !== 0) throw new Error(`Error empaquetando artefactos (${res.exitCode}): ${res.stderr.trim()}`);
  return Buffer.from(res.stdout.replace(/\s+/g, ''), 'base64');
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function renderArtifactsPage(opts: { runId: string; title: string; artifacts: ArtifactEntry[] }): string {
  const base = `/runs/${encodeURIComponent(opts.runId)}/artifacts`;
  const rowsHtml = opts.artifacts.length
    ? opts.artifacts.map((a) => {
        const encoded = a.path.split('/').map(encodeURIComponent).join('/');
        const rawUrl = `${base}/raw/${encoded}`;
        const dlUrl = `${rawUrl}?download=1`;
        const modified = a.modified_at ? new Date(a.modified_at).toLocaleString('es-ES') : '';
        return `<tr>
  <td class="path"><a href="${rawUrl}" target="_blank" rel="noopener">${escapeHtml(a.path)}</a></td>
  <td class="mime">${escapeHtml(a.mime.split(';')[0])}</td>
  <td class="size">${escapeHtml(formatBytes(a.size))}</td>
  <td class="date">${escapeHtml(modified)}</td>
  <td class="actions">
    <a class="btn" href="${rawUrl}" target="_blank" rel="noopener">Ver / Imprimir</a>
    <a class="btn primary" href="${dlUrl}">Descargar</a>
  </td>
</tr>`;
      }).join('\n')
    : `<tr><td colspan="5" class="empty">Todavía no hay ficheros en <code>${ARTIFACTS_DIR}</code>. Pídele al agente que guarde ahí sus reportes o capturas.</td></tr>`;

  return `<!doctype html>
<html lang="es">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Artefactos · ${escapeHtml(opts.title || opts.runId)}</title>
  <style>
    :root { color-scheme: light dark; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; }
    body { max-width: 1040px; margin: 28px auto; padding: 0 20px; line-height: 1.45; }
    header { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between; margin-bottom: 18px; }
    h1 { font-size: 1.25rem; margin: 0; }
    .meta { opacity: .72; font-size: .88rem; margin-top: 4px; }
    .toolbar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .btn { display: inline-block; padding: 6px 12px; border-radius: 6px; border: 1px solid color-mix(in srgb, currentColor 22%, transparent); text-decoration: none; color: inherit; font-size: .85rem; }
    .btn:hover { background: color-mix(in srgb, currentColor 8%, transparent); }
    .btn.primary { border-color: #3b82f6; color: #3b82f6; font-weight: 600; }
    table { width: 100%; border-collapse: collapse; font-size: .9rem; }
    th, td { text-align: left; padding: 9px 10px; border-bottom: 1px solid color-mix(in srgb, currentColor 12%, transparent); }
    th { font-size: .78rem; text-transform: uppercase; letter-spacing: .04em; opacity: .7; }
    td.path a { color: inherit; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .85rem; text-decoration: none; }
    td.path a:hover { text-decoration: underline; }
    td.size, td.date, td.mime { white-space: nowrap; opacity: .78; font-size: .83rem; }
    td.actions { white-space: nowrap; display: flex; gap: 6px; }
    td.empty { text-align: center; padding: 28px; opacity: .75; }
    @media print { .toolbar, td.actions, th:last-child { display: none; } }
  </style>
</head>
<body>
  <header>
    <div>
      <h1>Artefactos · ${escapeHtml(opts.title || opts.runId)}</h1>
      <div class="meta">Run <code>${escapeHtml(opts.runId)}</code> · Directorio <code>${ARTIFACTS_DIR}</code> · ${opts.artifacts.length} ${opts.artifacts.length === 1 ? 'fichero' : 'ficheros'}</div>
    </div>
    <div class="toolbar">
      <a class="btn" href="${base}/">Actualizar</a>
      ${opts.artifacts.length ? `<a class="btn primary" href="${base}/archive.tar.gz">Descargar todo (.tar.gz)</a>` : ''}
    </div>
  </header>
  <table>
    <thead>
      <tr><th>Fichero</th><th>Tipo</th><th>Tamaño</th><th>Modificado</th><th>Acciones</th></tr>
    </thead>
    <tbody>
      ${rowsHtml}
    </tbody>
  </table>
</body>
</html>`;
}
