import crypto from 'node:crypto';
import fs from 'fs-extra';
import path from 'node:path';

export const LOCKFILE_NAME = 'slice-components.lock.json';

const TEXT_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.css', '.html', '.htm', '.json', '.svg', '.txt', '.md'
]);

export function hashBufferNormalized(buffer, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const content = TEXT_EXTENSIONS.has(ext)
    ? Buffer.from(buffer.toString('utf8').replace(/\r\n/g, '\n'), 'utf8')
    : buffer;
  return crypto.createHash('sha256').update(content).digest('hex');
}

export function computeContentHash(fileHashes) {
  const canonical = Object.keys(fileHashes)
    .sort()
    .map((key) => `${key}\0${fileHashes[key]}\n`)
    .join('');
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function hasSliceLocalMarker(text) {
  return /slice-local:/i.test(String(text || ''));
}

export function getLockfilePath(projectRoot) {
  return path.join(projectRoot, LOCKFILE_NAME);
}

export async function readLockfile(projectRoot) {
  const lockPath = getLockfilePath(projectRoot);
  if (!await fs.pathExists(lockPath)) return null;
  try {
    const data = await fs.readJson(lockPath);
    if (!data || typeof data !== 'object' || typeof data.components !== 'object') {
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

export async function writeLockfile(projectRoot, lockData) {
  const lockPath = getLockfilePath(projectRoot);
  const sortedComponents = {};
  for (const key of Object.keys(lockData.components || {}).sort((a, b) => a.localeCompare(b))) {
    sortedComponents[key] = lockData.components[key];
  }
  const normalized = {
    schemaVersion: 1,
    registryVersion: lockData.registryVersion || null,
    components: sortedComponents
  };
  await fs.writeFile(lockPath, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8');
  return lockPath;
}

export async function recordInstalledComponent(projectRoot, entry) {
  const existing = (await readLockfile(projectRoot)) || {
    schemaVersion: 1,
    registryVersion: entry.registryVersion || null,
    components: {}
  };
  const key = `${entry.category}/${entry.name}`;
  if (entry.registryVersion) {
    existing.registryVersion = entry.registryVersion;
  }
  existing.components[key] = {
    name: entry.name,
    category: entry.category,
    registryVersion: entry.registryVersion || existing.registryVersion || null,
    upstreamCommit: entry.upstreamCommit || null,
    contentHash: entry.contentHash,
    fileHashes: entry.fileHashes || {},
    installedAt: entry.installedAt || new Date().toISOString()
  };
  await writeLockfile(projectRoot, existing);
  return existing.components[key];
}

/**
 * Hash a locally installed component against the file set tracked by upstream
 * (or against its own directory files if no upstream manifest entry is given).
 */
export async function hashLocalComponent({ componentsRoot, category, name, manifestEntry = null }) {
  const componentDir = path.join(componentsRoot, category, name);
  const fileHashes = {};
  const missingFiles = [];
  let hasLocalMarker = false;

  const trackedPaths = manifestEntry?.fileHashes
    ? Object.keys(manifestEntry.fileHashes).sort((a, b) => a.localeCompare(b))
    : [];

  if (trackedPaths.length > 0) {
    for (const relPath of trackedPaths) {
      const fullPath = path.join(componentsRoot, relPath);
      if (!await fs.pathExists(fullPath)) {
        missingFiles.push(relPath);
        continue;
      }
      const buf = await fs.readFile(fullPath);
      fileHashes[relPath] = hashBufferNormalized(buf, fullPath);
      if (relPath.startsWith(`${category}/${name}/`) && TEXT_EXTENSIONS.has(path.extname(relPath).toLowerCase())) {
        if (hasSliceLocalMarker(buf.toString('utf8'))) hasLocalMarker = true;
      }
    }
  } else if (await fs.pathExists(componentDir)) {
    const entries = await fs.readdir(componentDir);
    for (const fileName of entries.sort((a, b) => a.localeCompare(b))) {
      if (/\.(spec|test)\.[cm]?js$/i.test(fileName) || /\.md$/i.test(fileName)) continue;
      const fullPath = path.join(componentDir, fileName);
      const stat = await fs.stat(fullPath);
      if (!stat.isFile()) continue;
      const relPath = `${category}/${name}/${fileName}`;
      const buf = await fs.readFile(fullPath);
      fileHashes[relPath] = hashBufferNormalized(buf, fullPath);
      if (TEXT_EXTENSIONS.has(path.extname(fileName).toLowerCase())) {
        if (hasSliceLocalMarker(buf.toString('utf8'))) hasLocalMarker = true;
      }
    }
  }

  return {
    contentHash: computeContentHash(fileHashes),
    fileHashes,
    missingFiles,
    hasLocalMarker
  };
}

/**
 * Classifies one installed component into:
 * - 'up-to-date'       : local matches upstream byte-for-byte (LF-normalized)
 * - 'update-available' : local matches installed lockfile (clean) and upstream changed
 * - 'local-modified'   : upstream matches installed lockfile, local was customized
 * - 'conflict'         : both local and upstream changed since lockfile install
 * - 'diverged'         : no lockfile baseline yet and local differs from upstream
 */
export function classifyComponentSyncState({ local, lockEntry = null, upstream }) {
  const upstreamHashes = upstream?.fileHashes || {};
  const localHashes = local?.fileHashes || {};
  const lockHashes = lockEntry?.fileHashes || {};
  const allFiles = [...new Set([
    ...Object.keys(upstreamHashes),
    ...Object.keys(localHashes)
  ])].sort((a, b) => a.localeCompare(b));

  const changedFiles = [];
  const localModifiedFiles = [];
  const upstreamChangedFiles = [];

  for (const relPath of allFiles) {
    const lHash = localHashes[relPath] || null;
    const uHash = upstreamHashes[relPath] || null;
    const bHash = lockHashes[relPath] || null;

    if (lHash !== uHash) {
      changedFiles.push({
        file: relPath,
        state: !lHash ? 'missing-locally' : !uHash ? 'removed-upstream' : 'modified'
      });
    }
    if (lockEntry) {
      if (lHash !== bHash) localModifiedFiles.push(relPath);
      if (uHash !== bHash) upstreamChangedFiles.push(relPath);
    }
  }

  const matchesUpstream = local.contentHash === upstream.contentHash && (local.missingFiles?.length || 0) === 0;
  if (matchesUpstream) {
    return {
      status: 'up-to-date',
      changedFiles: [],
      localModifiedFiles: [],
      upstreamChangedFiles: [],
      hasLocalMarker: Boolean(local.hasLocalMarker)
    };
  }

  if (!lockEntry) {
    return {
      status: 'diverged',
      changedFiles,
      localModifiedFiles: local.hasLocalMarker ? changedFiles.map((c) => c.file) : [],
      upstreamChangedFiles: [],
      hasLocalMarker: Boolean(local.hasLocalMarker)
    };
  }

  const localChanged = local.contentHash !== lockEntry.contentHash || Boolean(local.hasLocalMarker);
  const upstreamChanged = upstream.contentHash !== lockEntry.contentHash;

  let status;
  if (!localChanged && upstreamChanged) {
    status = 'update-available';
  } else if (localChanged && !upstreamChanged) {
    status = 'local-modified';
  } else if (localChanged && upstreamChanged) {
    status = 'conflict';
  } else {
    status = 'diverged';
  }

  return {
    status,
    changedFiles,
    localModifiedFiles,
    upstreamChangedFiles,
    hasLocalMarker: Boolean(local.hasLocalMarker)
  };
}

/**
 * Compact zero-dependency line diff preview between local and upstream text.
 */
export function buildCompactDiffPreview(localText, upstreamText, maxLines = 24) {
  const localLines = String(localText || '').replace(/\r\n/g, '\n').split('\n');
  const upstreamLines = String(upstreamText || '').replace(/\r\n/g, '\n').split('\n');
  const maxLen = Math.max(localLines.length, upstreamLines.length);
  const diffLines = [];
  let omitted = 0;

  for (let i = 0; i < maxLen; i += 1) {
    const a = i < localLines.length ? localLines[i] : undefined;
    const b = i < upstreamLines.length ? upstreamLines[i] : undefined;
    if (a === b) continue;
    if (diffLines.length >= maxLines) {
      omitted += 1;
      continue;
    }
    if (a !== undefined) diffLines.push(`- L${i + 1}: ${a}`);
    if (b !== undefined) diffLines.push(`+ L${i + 1}: ${b}`);
  }

  return { lines: diffLines, omitted };
}
