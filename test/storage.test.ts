import { strict as assert } from 'node:assert';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { test, type TestContext } from 'node:test';
import { Uri } from 'vscode';
import { planUpload, readPlannedFile } from '../src/plan';
import { clean, cleanupCandidates, destination, fieldsFor, upload } from '../src/storage';
import * as host from './vscode';

async function sandbox(t: TestContext) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'clipfile-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test('preflight counts every regular file and byte across roots, preserving empty directories', async t => {
  const root = await sandbox(t);
  const folder = path.join(root, 'folder');
  const empty = path.join(folder, 'empty');
  const other = path.join(root, 'other');
  await fs.mkdir(empty, { recursive: true });
  await fs.writeFile(path.join(folder, 'child'), Buffer.alloc(3));
  await fs.writeFile(other, Buffer.alloc(2));
  const files = [folder, other];
  assert.equal((await planUpload({ files }, 5, 2)).length, 2);
  await assert.rejects(planUpload({ files }, 4, 2), /maxTotalSizeMb/);
  await assert.rejects(planUpload({ files }, 5, 1), /maxFilesPerPaste/);
  assert.deepEqual(await planUpload({ files: [empty] }, 1, 1), [{ name: 'empty', children: [] }]);
  await assert.rejects(planUpload({ png: Buffer.alloc(6) }, 5, 1), /maxTotalSizeMb/);
  await assert.rejects(planUpload({ files }, NaN, 1), /positive limits/);
});

test('directory symlinks and loops are skipped even when selected as roots', async t => {
  const root = await sandbox(t);
  const loop = path.join(root, 'loop');
  await fs.symlink(root, loop, 'junction');
  await fs.writeFile(path.join(root, 'ok'), 'y');
  const [entry] = await planUpload({ files: [root, loop] }, 1, 1);
  assert.ok('children' in entry);
  assert.deepEqual(entry.children.map(c => c.name), ['ok']);
  await assert.rejects(planUpload({ files: [loop] }, 1, 1), /Symbolic links/);
});

test('changed files are rejected before unbounded reads or remote publication', async t => {
  const root = await sandbox(t);
  const source = path.join(root, 'one.txt');
  const dir = Uri.file(path.join(root, '.clipfile-ssh'));
  await fs.writeFile(source, 'x');
  const [entry] = await planUpload({ files: [source] }, 1, 1);
  assert.ok('source' in entry);
  assert.equal((await readPlannedFile(entry)).toString(), 'x');
  await fs.appendFile(source, 'y');
  await assert.rejects(upload(dir, [{ name: 'first', png: Buffer.alloc(0) }, entry], () => {}), /changed/);
  assert.deepEqual(await fs.readdir(dir.fsPath), ['.gitignore']);
});

test('replacing a planned parent directory with a link aborts the read', async t => {
  const root = await sandbox(t);
  const dir = path.join(root, 'dir');
  const moved = path.join(root, 'moved');
  await fs.mkdir(dir);
  const file = path.join(dir, 'file.txt');
  await fs.writeFile(file, 'a');
  const [entry] = await planUpload({ files: [file] }, 1, 1);
  assert.ok('source' in entry);
  await fs.rename(dir, moved);
  await fs.symlink(moved, dir, 'junction');
  await assert.rejects(readPlannedFile(entry), /changed/);
});

test('recursive uploads preserve contents, existing files, empty folders and ignore rules', async t => {
  const root = await sandbox(t);
  const folder = path.join(root, 'books.v1');
  await fs.mkdir(path.join(folder, '空 格'), { recursive: true });
  await fs.writeFile(path.join(folder, 'data.bin'), Buffer.from([0, 255]));
  const files = await planUpload({ files: [folder] }, 2, 1);
  const dir = Uri.file(path.join(root, '.clipfile-ssh'));
  await fs.mkdir(dir.fsPath);
  const ignore = path.join(dir.fsPath, '.gitignore');
  await fs.writeFile(ignore, '# custom rule');
  const names: string[] = [];
  for (let i = 0; i < 2; i++) {
    const [saved] = await upload(dir, files, name => names.push(name));
    assert.equal(path.basename(saved.fsPath), i ? 'books.v1 (1)' : 'books.v1');
    assert.deepEqual(await fs.readFile(path.join(saved.fsPath, 'data.bin')), Buffer.from([0, 255]));
    assert.deepEqual(await fs.readdir(path.join(saved.fsPath, '空 格')), []);
  }
  assert.deepEqual(names, ['books.v1', 'books.v1']);
  assert.equal(await fs.readFile(ignore, 'utf8'), '# custom rule\n*\n');
  const [renamed] = await upload(dir, [{ name: '.gitignore', png: Buffer.from('file') }], () => {});
  assert.equal(path.basename(renamed.fsPath), '.gitignore (1)');
});

test('provider collision between listing and rename retries without overwriting', async t => {
  const root = await sandbox(t);
  const dir = Uri.file(path.join(root, '.clipfile-ssh'));
  const rename = host.workspace.fs.rename;
  let first = true;
  t.mock.method(host.workspace.fs, 'rename', async (a: host.Uri, b: host.Uri, options: { overwrite: boolean }) => {
    if (first) {
      await fs.writeFile(b.fsPath, 'existing');
      first = false;
    }
    await rename(a, b, options);
  });
  const [saved] = await upload(dir, [{ name: 'foo.pdf', png: Buffer.from('new') }], () => {});
  assert.equal(path.basename(saved.fsPath), 'foo (1).pdf');
  assert.equal(await fs.readFile(path.join(dir.fsPath, 'foo.pdf'), 'utf8'), 'existing');
});

test('cleanup applies age and count to top-level history and protects the current paste', () => {
  const day = 86_400_000;
  const items = [{ name: 'old', mtime: 0 }, { name: 'fresh', mtime: day * 2 }, { name: 'today', mtime: day * 3 },
    { name: 'new paste', mtime: 0 }, { name: '.gitignore', mtime: 0 }];
  const current = new Set(['new paste']);
  assert.deepEqual(cleanupCandidates(items, current, 2, 0, day * 3), ['old']);
  assert.deepEqual(cleanupCandidates(items, current, 4, 2, day * 3), ['fresh', 'old']);
  assert.deepEqual(cleanupCandidates(items, current, 4, 1, day * 3), ['today', 'fresh', 'old']);
});

test('manual cleanup preserves metadata and outside files, and declines symlinked upload roots', async t => {
  const root = await sandbox(t);
  const dir = Uri.file(path.join(root, '.clipfile-ssh'));
  const other = path.join(root, 'elsewhere');
  await fs.mkdir(other);
  await fs.writeFile(path.join(other, 'keep'), 'safe');
  await fs.symlink(other, dir.fsPath, 'junction');
  await assert.rejects(clean(dir, new Set(), 0, 0, true), /regular directory/);
  await assert.rejects(upload(dir, [{ name: 'b', png: Buffer.alloc(1) }], () => {}), /regular directory/);
  await fs.unlink(dir.fsPath);
  assert.equal(await clean(dir, new Set(), 0, 0, true), 0);
  await upload(dir, [{ name: 'a', children: [] }, { name: 'b', png: Buffer.alloc(1) }], () => {});
  await fs.symlink(other, path.join(dir.fsPath, 'link'), 'junction');
  assert.equal(await clean(dir, new Set(), 0, 1), 0);
  assert.equal(await clean(dir, new Set(), 0, 0, true), 2);
  assert.deepEqual((await fs.readdir(dir.fsPath)).sort(), ['.gitignore', 'link']);
  assert.equal(await fs.readFile(path.join(other, 'keep'), 'utf8'), 'safe');
});

test('empty remote window resolves an authority or reports how to obtain one', t => {
  t.after(() => { host.env.remoteName = undefined; host.workspace.workspaceFile = undefined; host.window.activeTextEditor = undefined; });
  assert.throws(() => destination(), /Open a local workspace folder/);
  host.env.remoteName = 'ssh-remote';
  assert.throws(() => destination(), /Open a remote folder/);
  const uri = new host.Uri('vscode-remote', 'ssh-remote+host', '/project/file');
  host.workspace.workspaceFile = uri;
  assert.equal(destination().dir.authority, 'ssh-remote+host');
  assert.equal(destination().dir.path, '/tmp/clipfile-ssh');
  host.workspace.workspaceFile = undefined;
  host.window.activeTextEditor = { document: { uri } };
  assert.equal(destination().dir.scheme, 'vscode-remote');
});

test('multi-root workspaces use the target folder, including remote Windows paths', t => {
  const base = new host.Uri('vscode-remote', 'ssh-remote+win', '/C:/Code');
  const second = base.with({ path: '/D:/My Work' });
  host.env.remoteName = 'ssh-remote';
  host.workspace.workspaceFolders = [{ uri: base }, { uri: second }];
  t.after(() => { host.env.remoteName = undefined; host.workspace.workspaceFolders = []; });
  const dest = destination(Uri.joinPath(second as unknown as Uri, 'doc.txt'));
  assert.equal(dest.dir.path, '/D:/My Work/.clipfile-ssh');
  const fields = fieldsFor(dest, Uri.joinPath(dest.dir, 'a.pdf'));
  assert.deepEqual(fields, { path: 'D:\\My Work\\.clipfile-ssh\\a.pdf', relativePath: '.clipfile-ssh/a.pdf', name: 'a.pdf' });
});

test('automatic cleanup reaps an expired interrupted upload and leaves recent staging alone', async t => {
  const root = await sandbox(t);
  const dir = Uri.file(path.join(root, '.clipfile-ssh'));
  await fs.mkdir(dir.fsPath);
  const old = path.join(dir.fsPath, '.clipfile-stage-old');
  const active = path.join(dir.fsPath, '.clipfile-stage-active');
  await fs.mkdir(old);
  await fs.mkdir(active);
  await fs.utimes(old, new Date(0), new Date(0));
  assert.equal(await clean(dir, new Set(), 1, 1), 1);
  assert.deepEqual(await fs.readdir(dir.fsPath), ['.clipfile-stage-active']);
});
