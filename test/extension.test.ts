import { strict as assert } from 'node:assert';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { ExtensionContext } from 'vscode';
import { activate } from '../src/extension';
import * as host from './vscode';

test('manifest dispatches the same shortcut by focus and the terminal command skips the shell', async () => {
  const { contributes, extensionKind } = JSON.parse(await fs.readFile('package.json', 'utf8'));
  assert.deepEqual(extensionKind, ['ui']);
  assert.deepEqual(contributes.keybindings, [
    { command: 'clipfile-ssh.pasteTerminal', when: 'terminalFocus', key: 'ctrl+alt+v', mac: 'cmd+alt+v' },
    { command: 'clipfile-ssh.pasteEditor', when: 'editorTextFocus', key: 'ctrl+alt+v', mac: 'cmd+alt+v' }
  ]);
  assert.ok(contributes.configurationDefaults['terminal.integrated.commandsToSkipShell'].includes('clipfile-ssh.pasteTerminal'));
});

test('command entry points upload through the remote URI and insert only into the chosen target',
  { skip: process.platform !== 'linux' && 'uses a local wl-paste fixture' }, async t => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'clipfile-command-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const local = path.join(root, '资料 A.txt');
  await fs.writeFile(local, 'document');
  const shim = path.join(root, 'wl-paste');
  await fs.writeFile(shim, '#!/bin/sh\ncase "$1" in\n--list-types) echo text/uri-list;;\n*) printf "%s" "$CLIPFILE_TEST_URI";;\nesac\n', { mode: 0o755 });
  const prior = { PATH: process.env.PATH, WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY, CLIPFILE_TEST_URI: process.env.CLIPFILE_TEST_URI };
  Object.assign(process.env, { PATH: root + path.delimiter + prior.PATH, WAYLAND_DISPLAY: 'test', CLIPFILE_TEST_URI: pathToFileURL(local).href });
  t.after(() => {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    host.config.clear();
    host.env.remoteName = undefined;
    host.workspace.workspaceFolders = [];
    host.window.activeTerminal = host.window.activeTextEditor = undefined;
    host.window.terminals = [];
  });
  const remote = new host.Uri('vscode-remote', 'ssh-remote+test', root);
  host.env.remoteName = 'ssh-remote';
  host.workspace.workspaceFolders = [{ uri: remote }];
  const editorText: string[] = [];
  const sent: [string, boolean][] = [];
  const editor = {
    document: { uri: host.Uri.joinPath(remote, 'active.txt') }, selections: [{}],
    edit: async (fn: (e: { replace: (selection: unknown, text: string) => void }) => void) => {
      fn({ replace: (_, text) => editorText.push(text) });
      return true;
    }
  };
  const terminal = { state: { shell: 'bash' }, sendText: (s: string, enter: boolean) => sent.push([s, enter]) };
  host.window.activeTextEditor = editor;
  host.window.activeTerminal = terminal;
  host.window.terminals = [terminal];
  host.config.set('insertTemplate', '@{name}');
  const writes = t.mock.method(host.workspace.fs, 'writeFile');
  const clear = t.mock.method(host.env.clipboard, 'writeText');
  activate({ subscriptions: [] } as unknown as ExtensionContext);
  await host.registered.get('clipfile-ssh.pasteTerminal')!();
  assert.deepEqual(host.errors, []);
  assert.deepEqual(sent, [["\x1b[200~@'资料 A.txt'\x1b[201~", false]]);
  assert.deepEqual(editorText, []);
  assert.equal(clear.mock.callCount(), 0);

  host.config.set('clearClipboardAfterUpload', true);
  await host.registered.get('clipfile-ssh.pasteEditor')!();
  assert.deepEqual(editorText, ["@'资料 A (1).txt'"]);
  assert.equal(sent.length, 1);
  assert.deepEqual(clear.mock.calls[0].arguments, ['']);
  assert.ok(writes.mock.calls.every(call => call.arguments[0].scheme === 'vscode-remote' && call.arguments[0].authority === remote.authority));
  assert.equal(await fs.readFile(path.join(root, '.clipfile-ssh', '资料 A (1).txt'), 'utf8'), 'document');

  await host.registered.get('clipfile-ssh.paste')!(); // Dismiss the target picker.
  assert.equal(writes.mock.callCount(), 3);
  t.mock.method(host.window, 'showQuickPick', async () => 'Terminal');
  await host.registered.get('clipfile-ssh.paste')!();
  assert.equal(sent.length, 2);
  assert.equal(editorText.length, 1);
  host.config.set('maxTotalSizeMb', 1 / 1024 / 1024);
  const before = writes.mock.callCount();
  await host.registered.get('clipfile-ssh.pasteTerminal')!();
  assert.match(host.errors.at(-1)!, /maxTotalSizeMb/);
  assert.equal(writes.mock.callCount(), before);
  assert.equal(clear.mock.callCount(), 2);
});
