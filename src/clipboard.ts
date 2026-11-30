import { execFile } from 'node:child_process';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

export type Clipboard = { files: string[] } | { png: Buffer };
const pngHeader = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const powershell = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$files = [System.Windows.Forms.Clipboard]::GetFileDropList()
if ($files.Count -gt 0) {
  [Console]::Write((ConvertTo-Json -InputObject @($files) -Compress))
} else {
  $image = [System.Windows.Forms.Clipboard]::GetImage()
  if ($null -ne $image) {
    $stream = [System.IO.MemoryStream]::new()
    try {
      $image.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png)
      $stream.Position = 0
      $stream.CopyTo([Console]::OpenStandardOutput())
    } finally { $stream.Dispose(); $image.Dispose() }
  }
}`;

const jxa = `
ObjC.import('AppKit')
function run() {
  const board = $.NSPasteboard.generalPasteboard
  const items = board.pasteboardItems
  const paths = []
  for (let i = 0; i < items.count; i++) {
    const value = items.objectAtIndex(i).stringForType('public.file-url')
    if (!value.isNil()) {
      const url = $.NSURL.URLWithString(value)
      if (url.isNil() || !url.isFileURL) continue
      const host = ObjC.unwrap(url.host)
      if (host && host.toLowerCase() !== 'localhost') continue
      const file = url.filePathURL
      if (!file.isNil()) paths.push(ObjC.unwrap(file.path))
    }
  }
  if (paths.length) return JSON.stringify(paths)
  const type = board.availableTypeFromArray([$.NSPasteboardTypePNG, $.NSPasteboardTypeTIFF])
  if (type.isNil()) return
  const bitmap = $.NSBitmapImageRep.imageRepWithData(board.dataForType(type))
  if (bitmap.isNil()) throw Error('Cannot decode the clipboard image.')
  const png = bitmap.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}))
  if (png.isNil()) throw Error('Cannot encode the clipboard image as PNG.')
  $.NSFileHandle.fileHandleWithStandardOutput.writeData(png)
}`;

function imagePayload(data: Buffer, maxBytes: number): Clipboard {
  if (data.length > maxBytes) throw new Error('Clipboard image exceeds maxTotalSizeMb.');
  if (!data.subarray(0, pngHeader.length).equals(pngHeader)) throw new Error('Invalid clipboard PNG.');
  return { png: data };
}

export function parseNative(data: Buffer, platform: 'win32' | 'darwin', maxBytes: number): Clipboard {
  if (data.subarray(0, pngHeader.length).equals(pngHeader)) return imagePayload(data, maxBytes);
  const output = data.toString('utf8').trim();
  if (!output) return { files: [] };
  const files: unknown = JSON.parse(output);
  const absolute = platform === 'win32'
    ? (p: string) => /^(?:[A-Za-z]:[\\/]|\\\\[^\\])/.test(p)
    : path.posix.isAbsolute;
  if (!Array.isArray(files) || !files.every(p => typeof p === 'string' && absolute(p) && !p.includes('\0'))) {
    throw new Error('Clipboard helper returned an invalid file list.');
  }
  return { files: [...new Set<string>(files)] };
}

export function parseUriList(text: string): string[] {
  const files = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    if (!/^file:\/\//i.test(line)) continue;
    try {
      const uri = new URL(line);
      if (uri.hostname || uri.search || uri.hash) continue;
      const file = fileURLToPath(uri, { windows: false });
      if (!file.includes('\0')) files.add(file);
    } catch {
      // Clipboard managers can advertise malformed or non-local entries alongside valid files.
    }
  }
  return [...files];
}

type Run = (command: string, args: string[], maxBuffer: number) => Promise<Buffer>;
const execute = promisify(execFile);
const run: Run = async (command, args, maxBuffer) => {
  try {
    const { stdout } = await execute(command, args, {
      encoding: 'buffer', maxBuffer, timeout: 30_000, windowsHide: true
    });
    return stdout;
  } catch (err) {
    const error = err as NodeJS.ErrnoException & { stderr?: Buffer; killed?: boolean };
    if (error.code === 'ENOENT') throw error;
    if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      throw new Error('Clipboard output is too large. Check maxTotalSizeMb and the copied selection.');
    }
    const detail = error.killed ? 'Timed out reading the clipboard.' : error.stderr?.toString().trim();
    throw new Error(`${command} could not read the clipboard. ${detail ?? ''}`.trim());
  }
};

const listLimit = 4 * 1024 * 1024;

export async function readLinux(maxBytes: number, env = process.env, exec: Run = run): Promise<Clipboard> {
  const wayland = !!env.WAYLAND_DISPLAY || env.XDG_SESSION_TYPE === 'wayland';
  const commands = wayland ? ['wl-paste', ...(env.DISPLAY ? ['xclip'] : [])] : ['xclip'];
  for (const command of commands) {
    const wl = command === 'wl-paste';
    const read = (type: string, limit: number) => exec(command, wl
      ? ['--no-newline', '--type', type]
      : ['-selection', 'clipboard', '-o', '-t', type], limit);
    let offered: Buffer;
    try {
      offered = await exec(command, wl ? ['--list-types'] : ['-selection', 'clipboard', '-o', '-t', 'TARGETS'], listLimit);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
    const types = offered.toString().split(/\s+/);
    for (const mime of ['text/uri-list', 'x-special/gnome-copied-files']) {
      if (types.includes(mime)) {
        const files = parseUriList((await read(mime, listLimit)).toString('utf8'));
        if (files.length) return { files };
      }
    }
    if (types.includes('image/png')) return imagePayload(await read('image/png', maxBytes), maxBytes);
    return { files: [] };
  }
  const hint = wayland ? 'wl-clipboard (wl-paste) for Wayland' : 'xclip for X11';
  throw new Error(`Install ${hint} on the local Linux desktop, then copy the item again.`);
}

export async function readClipboard(maxBytes: number): Promise<Clipboard> {
  const limit = Math.max(listLimit, maxBytes);
  switch (process.platform) {
    case 'win32': {
      const data = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', powershell], limit);
      return parseNative(data, 'win32', maxBytes);
    }
    case 'darwin': {
      const data = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', jxa], limit);
      return parseNative(data, 'darwin', maxBytes);
    }
    case 'linux': return readLinux(maxBytes);
    default: throw new Error(`Unsupported clipboard platform: ${process.platform}.`);
  }
}
