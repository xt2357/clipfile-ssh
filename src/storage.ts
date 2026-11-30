import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { FileType, Uri, env, window, workspace } from 'vscode';
import { nameKey, reserveName, type PathFields } from './paths';
import { type Entry, readPlannedFile } from './plan';

type Destination = { dir: Uri; folder?: Uri };
export function destination(resource?: Uri): Destination {
  const folders = workspace.workspaceFolders ?? [];
  const folder = (resource && workspace.getWorkspaceFolder(resource)) ?? folders[0];
  if (folder) {
    if (folder.uri.scheme !== (env.remoteName ? 'vscode-remote' : 'file')) {
      throw new Error('Open a filesystem folder on the current host to store uploaded files.');
    }
    return { folder: folder.uri, dir: Uri.joinPath(folder.uri, '.clipfile-ssh') };
  }
  const remote = [window.activeTextEditor?.document.uri, workspace.workspaceFile]
    .find(uri => uri?.scheme === 'vscode-remote' && uri.authority);
  if (remote) return { dir: remote.with({ path: '/tmp/clipfile-ssh', query: '', fragment: '' }) };
  if (env.remoteName) throw new Error('Cannot determine the remote host. Open a remote folder or a file on that host, then try again.');
  throw new Error('Open a local workspace folder to store uploaded files.');
}

export function fieldsFor(dest: Destination, uri: Uri): PathFields {
  let absolute = uri.scheme === 'file' ? uri.fsPath : uri.path;
  if (uri.scheme === 'vscode-remote' && /^\/[a-z]:\//i.test(absolute)) absolute = absolute.slice(1).replace(/\//g, '\\');
  return {
    path: absolute,
    relativePath: dest.folder ? path.posix.relative(dest.folder.path, uri.path) : absolute,
    name: path.posix.basename(uri.path)
  };
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

async function statIfPresent(uri: Uri) {
  try {
    return await workspace.fs.stat(uri);
  } catch (err) {
    if (!hasCode(err, 'FileNotFound')) throw err;
  }
}

async function checkDirectory(dir: Uri): Promise<boolean> {
  const stat = await statIfPresent(dir);
  if (!stat) return false;
  if (stat.type !== FileType.Directory) throw new Error(`Upload location must be a regular directory: ${dir.path}`);
  return true;
}

async function prepare(dir: Uri): Promise<void> {
  if (!await checkDirectory(dir)) {
    await workspace.fs.createDirectory(dir);
    if (!await checkDirectory(dir)) throw new Error(`Cannot create upload directory: ${dir.path}`);
  }
  const ignore = Uri.joinPath(dir, '.gitignore');
  const stat = await statIfPresent(ignore);
  if (stat && stat.type !== FileType.File) throw new Error('The upload directory’s .gitignore must be a regular file.');
  const content = stat ? Buffer.from(await workspace.fs.readFile(ignore)) : Buffer.alloc(0);
  if (content.toString().trimEnd().split(/\r?\n/).pop() !== '*') {
    const line = content.length && content.at(-1) !== 10 ? '\n*\n' : '*\n';
    await workspace.fs.writeFile(ignore, Buffer.concat([content, Buffer.from(line)]));
  }
}

async function writeEntry(entry: Entry, uri: Uri): Promise<void> {
  if ('children' in entry) {
    await workspace.fs.createDirectory(uri);
    for (const child of entry.children) await writeEntry(child, Uri.joinPath(uri, child.name));
  } else {
    await workspace.fs.writeFile(uri, 'png' in entry ? entry.png : await readPlannedFile(entry));
  }
}

const stagePrefix = '.clipfile-stage-';

export async function upload(dir: Uri, entries: Entry[], progress: (name: string) => void): Promise<Uri[]> {
  await prepare(dir);
  const stage = Uri.joinPath(dir, stagePrefix + randomUUID());
  await workspace.fs.createDirectory(stage);
  const saved: Uri[] = [];
  try {
    for (const [index, entry] of entries.entries()) {
      progress(entry.name);
      await writeEntry(entry, Uri.joinPath(stage, String(index)));
    }
    const names = new Set((await workspace.fs.readDirectory(dir)).map(([name]) => nameKey(name)));
    for (const [index, entry] of entries.entries()) {
      const raw = nameKey(entry.name).startsWith(stagePrefix) ? '_' + entry.name : entry.name;
      const staged = Uri.joinPath(stage, String(index));
      for (;;) {
        const uri = Uri.joinPath(dir, reserveName(raw, 'children' in entry, names));
        try {
          await workspace.fs.rename(staged, uri, { overwrite: false });
          saved.push(uri);
          break;
        } catch (err) {
          if (!hasCode(err, 'FileExists')) throw err;
        }
      }
    }
    return saved;
  } catch (err) {
    // shortcut: workspace.fs publishes one root per rename, use a batch transaction if the API gains one.
    if (saved.length) throw new Error(`Upload interrupted. Saved ${saved.map(uri => uri.path).join(', ')}. ${String(err)}`);
    throw err;
  } finally {
    await workspace.fs.delete(stage, { recursive: true });
  }
}

type HistoryItem = { name: string; mtime: number };
export function cleanupCandidates(items: HistoryItem[], current: Set<string>, days: number, maxItems: number, now: number): string[] {
  const history = items.filter(item => !current.has(item.name) && nameKey(item.name) !== '.gitignore')
    .sort((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name));
  const room = maxItems > 0 ? Math.max(0, maxItems - current.size) : Infinity;
  return history.filter((item, index) => index >= room || (days > 0 && item.mtime < now - days * 86_400_000))
    .map(item => item.name);
}

export async function clean(dir: Uri, current: Set<string>, days: number, maxItems: number, all = false): Promise<number> {
  if ((!all && days === 0) || !await checkDirectory(dir)) return 0;
  const history: HistoryItem[] = [];
  const expiredStages: string[] = [];
  const now = Date.now();
  for (const [name, type] of await workspace.fs.readDirectory(dir)) {
    if (nameKey(name) === '.gitignore' || current.has(name) ||
        name === '.' || name === '..' || /[/\\]/.test(name) || (type & FileType.SymbolicLink)) continue;
    const stat = await statIfPresent(Uri.joinPath(dir, name));
    if (!stat || (stat.type !== FileType.File && stat.type !== FileType.Directory)) continue;
    if (nameKey(name).startsWith(stagePrefix)) {
      // A second window can still be uploading. Only reap staging directories after the retention window.
      if (!all && stat.type === FileType.Directory && stat.mtime < now - days * 86_400_000) expiredStages.push(name);
    } else {
      history.push({ name, mtime: stat.mtime });
    }
  }
  const names = all ? history.map(item => item.name) : cleanupCandidates(history, current, days, maxItems, now).concat(expiredStages);
  let count = 0;
  for (const name of names) {
    if (!await checkDirectory(dir)) break;
    try {
      await workspace.fs.delete(Uri.joinPath(dir, name), { recursive: true });
      count++;
    } catch (err) {
      if (!hasCode(err, 'FileNotFound')) throw err;
    }
  }
  return count;
}
