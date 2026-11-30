import * as vscode from 'vscode';
import { readClipboard } from './clipboard';
import { formatItem, terminalPaste, type QuoteStyle, type Shell } from './paths';
import { planUpload } from './plan';
import { clean, destination, fieldsFor, upload } from './storage';

type Target = { editor: vscode.TextEditor } | { terminal: vscode.Terminal };
type Mode = 'editor' | 'terminal' | 'choose';

async function targetFor(mode: Mode): Promise<Target | undefined> {
  const terminal = vscode.window.activeTerminal;
  const editor = vscode.window.activeTextEditor;
  if (mode === 'choose' && editor && terminal) {
    const choice = await vscode.window.showQuickPick(['Editor', 'Terminal'], { title: 'ClipFile SSH', placeHolder: 'Where should the uploaded paths go?' });
    if (!choice) return;
    mode = choice === 'Editor' ? 'editor' : 'terminal';
  }
  if (mode !== 'editor' && terminal) return { terminal };
  if (mode !== 'terminal' && editor) return { editor };
  throw new Error('Focus an editor or an integrated terminal, then paste again.');
}

function shellFor(target: Target, windowsPath: boolean): Shell {
  const shell = 'terminal' in target ? target.terminal.state.shell : undefined;
  if (shell === 'cmd') return 'cmd';
  if (shell === 'pwsh' || (!shell && windowsPath)) return 'powershell';
  return 'posix';
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function paste(mode: Mode): Promise<void> {
  const target = await targetFor(mode);
  if (!target) return;
  const resource = 'editor' in target ? target.editor.document.uri : target.terminal.shellIntegration?.cwd;
  const dest = destination(resource);
  const config = vscode.workspace.getConfiguration('clipfile-ssh');
  const maxBytes = Math.floor(config.get<number>('maxTotalSizeMb', 50) * 1024 * 1024);
  const maxFiles = config.get<number>('maxFilesPerPaste', 200);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || !Number.isSafeInteger(maxFiles) || maxFiles < 1) {
    throw new Error('Set positive limits for maxTotalSizeMb and maxFilesPerPaste.');
  }
  const notify = config.get<boolean>('showNotification', false);
  await vscode.window.withProgress({
    location: notify ? vscode.ProgressLocation.Notification : vscode.ProgressLocation.Window,
    title: 'ClipFile SSH'
  }, async progress => {
    progress.report({ message: 'Reading clipboard…' });
    const selection = await readClipboard(maxBytes);
    progress.report({ message: 'Checking selection…' });
    const entries = await planUpload(selection, maxBytes, maxFiles);
    const saved = await upload(dest.dir, entries, name => progress.report({ message: `Uploading ${name}…` }));
    const fields = saved.map(uri => fieldsFor(dest, uri));
    const shell = shellFor(target, /^(?:[a-z]:[\\/]|\\\\)/i.test(fields[0].path));
    try {
      const items = fields.map(item => formatItem(config.get('insertTemplate', '{path}'), item, config.get<QuoteStyle>('quoteStyle', 'auto'), shell));
      if ('terminal' in target) {
        if (!vscode.window.terminals.includes(target.terminal)) throw new Error('The destination terminal closed.');
        target.terminal.sendText(terminalPaste(items, config.get('bracketedPaste', true)), false);
      } else {
        const editor = target.editor;
        const inserted = await editor.edit(edit => {
          for (const selection of editor.selections) edit.replace(selection, items.join('\n'));
        });
        if (!inserted) throw new Error('The editor declined the edit.');
      }
    } catch (err) {
      throw new Error(`Files saved in ${dest.dir.path}. Path insertion failed. ${message(err)}`);
    }
    if (config.get('clearClipboardAfterUpload', false)) {
      try {
        await vscode.env.clipboard.writeText('');
      } catch (err) {
        void vscode.window.showWarningMessage(`Paths inserted. Could not clear the clipboard. ${message(err)}`);
      }
    }
    try {
      await clean(dest.dir, new Set(fields.map(item => item.name)), config.get('retentionDays', 30), config.get('maxItems', 200));
    } catch (err) {
      void vscode.window.showWarningMessage(`Paths inserted. Cleanup failed. ${message(err)}`);
    }
    const result = `ClipFile SSH uploaded ${saved.length} item(s).`;
    if (notify) void vscode.window.showInformationMessage(result);
    else vscode.window.setStatusBarMessage(result, 3000);
  });
}

async function cleanManually(): Promise<void> {
  const { dir } = destination(vscode.window.activeTextEditor?.document.uri);
  const choice = await vscode.window.showWarningMessage(`Delete all uploaded files and folders in ${dir.path}?`, { modal: true }, 'Delete uploads');
  if (choice !== 'Delete uploads') return;
  const count = await clean(dir, new Set(), 0, 0, true);
  vscode.window.setStatusBarMessage(`ClipFile SSH removed ${count} item(s).`, 3000);
}

export function activate(context: vscode.ExtensionContext): void {
  let busy = false;
  function register(id: string, action: () => Promise<void>) {
    context.subscriptions.push(vscode.commands.registerCommand('clipfile-ssh.' + id, async () => {
      if (busy) {
        vscode.window.setStatusBarMessage('ClipFile SSH is already working.', 3000);
        return;
      }
      busy = true;
      try {
        await action();
      } catch (err) {
        void vscode.window.showErrorMessage(`ClipFile SSH: ${message(err)}`);
      } finally {
        busy = false;
      }
    }));
  }
  register('pasteTerminal', () => paste('terminal'));
  register('pasteEditor', () => paste('editor'));
  register('paste', () => paste('choose'));
  register('clean', cleanManually);
}
