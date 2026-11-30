// Minimal test host. File operations use a real temporary filesystem.
import * as fs from 'node:fs/promises';
import { lstatSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export class Uri {
  constructor(readonly scheme: string, readonly authority: string, readonly path: string) {}
  static file(p: string) {
    const url = pathToFileURL(p);
    return new Uri('file', url.host, decodeURIComponent(url.pathname));
  }
  static joinPath(base: Uri, ...parts: string[]) { return base.with({ path: path.posix.join(base.path, ...parts) }); }
  with(change: { path: string }) { return new Uri(this.scheme, this.authority, change.path); }
  get fsPath() {
    const url = new URL('file:///');
    url.host = this.scheme === 'file' ? this.authority : '';
    url.pathname = this.path.replace(/%/g, '%25');
    return fileURLToPath(url);
  }
}

export const FileType = { File: 1, Directory: 2, SymbolicLink: 64 };
const config = new Map<string, unknown>();
export const workspace = {
  workspaceFolders: [] as { uri: Uri }[],
  workspaceFile: undefined as Uri | undefined,
  getWorkspaceFolder(uri: Uri) {
    return this.workspaceFolders.find(f => f.uri.scheme === uri.scheme && f.uri.authority === uri.authority &&
      (uri.path === f.uri.path || uri.path.startsWith(f.uri.path + '/')));
  },
  getConfiguration: () => ({ get: (key: string, fallback: unknown) => config.get(key) ?? fallback }),
  fs: {
    async stat(uri: Uri) {
      try {
        const stat = await fs.lstat(uri.fsPath);
        return { mtime: stat.mtimeMs, type: stat.isSymbolicLink() ? 64 : stat.isDirectory() ? 2 : 1 };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw Object.assign(new Error('missing'), { code: 'FileNotFound' });
        throw err;
      }
    },
    readFile: (uri: Uri) => fs.readFile(uri.fsPath),
    writeFile: (uri: Uri, data: Uint8Array) => fs.writeFile(uri.fsPath, data),
    createDirectory: (uri: Uri) => fs.mkdir(uri.fsPath, { recursive: true }),
    async readDirectory(dir: Uri) {
      const entries = await fs.readdir(dir.fsPath, { withFileTypes: true });
      return entries.map(e => [e.name, e.isSymbolicLink() ? 64 : e.isDirectory() ? 2 : 1] as const);
    },
    async rename(a: Uri, b: Uri, options: { overwrite: boolean }) {
      if (!options.overwrite && lstatSync(b.fsPath, { throwIfNoEntry: false })) {
        throw Object.assign(new Error('exists'), { code: 'FileExists' });
      }
      await fs.rename(a.fsPath, b.fsPath);
    },
    delete: (uri: Uri, options: { recursive: boolean }) => fs.rm(uri.fsPath, { recursive: options.recursive })
  }
};

export const registered = new Map<string, () => Promise<void>>();
export const commands = {
  registerCommand(id: string, task: () => Promise<void>) { registered.set(id, task); }
};
export const env = { remoteName: undefined as string | undefined, clipboard: { writeText: async (_text: string) => {} } };
export const ProgressLocation = { Window: 10, Notification: 15 };
export const errors: string[] = [];
export const window = {
  activeTextEditor: undefined as { document: { uri: Uri } } | undefined,
  activeTerminal: undefined as object | undefined,
  terminals: [] as object[],
  showQuickPick: async () => undefined as string | undefined,
  showErrorMessage: (message: string) => errors.push(message),
  showWarningMessage: () => undefined as string | undefined,
  showInformationMessage: () => {},
  setStatusBarMessage: () => {},
  withProgress: (_: unknown, task: (p: { report(value: unknown): void }) => Promise<void>) => task({ report() {} })
};
export { config };
