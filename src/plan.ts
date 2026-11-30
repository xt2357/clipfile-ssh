import { constants, type Stats } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import * as path from 'node:path';
import { type Clipboard } from './clipboard';
import { reserveName, screenshotName } from './paths';

export type Entry =
  | { name: string; children: Entry[] }
  | { name: string; source: string; stat: Stats }
  | { name: string; png: Buffer };

export async function planUpload(clipboard: Clipboard, maxBytes: number, maxFiles: number): Promise<Entry[]> {
  if (!(Number.isSafeInteger(maxBytes) && maxBytes > 0 && Number.isSafeInteger(maxFiles) && maxFiles > 0)) {
    throw new Error('Set positive limits for maxTotalSizeMb and maxFilesPerPaste.');
  }
  if ('png' in clipboard) {
    if (clipboard.png.length > maxBytes) throw new Error('Screenshot exceeds maxTotalSizeMb.');
    return [{ name: screenshotName(new Date()), png: clipboard.png }];
  }
  let count = 0;
  let bytes = 0;
  async function scan(source: string, taken: Set<string>): Promise<Entry | undefined> {
    const stat = await lstat(source);
    if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) return;
    if (await realpath(source) !== source) throw new Error(`Source path changed: ${source}`);
    const name = reserveName(path.basename(source), stat.isDirectory(), taken);
    if (stat.isFile()) {
      if (++count > maxFiles) throw new Error(`Selection exceeds maxFilesPerPaste (${maxFiles} files).`);
      bytes += stat.size;
      if (bytes > maxBytes) throw new Error(`Selection exceeds maxTotalSizeMb (${maxBytes} bytes).`);
      return { name, source, stat };
    }
    const children: Entry[] = [];
    const siblings = new Set<string>();
    for await (const item of await opendir(source)) {
      const child = await scan(path.join(source, item.name), siblings);
      if (child) children.push(child);
    }
    return { name, children };
  }

  const entries: Entry[] = [];
  const taken = new Set<string>();
  for (const selected of clipboard.files) {
    const source = path.join(await realpath(path.dirname(selected)), path.basename(selected));
    const entry = await scan(source, taken);
    if (entry) entries.push(entry);
  }
  if (!entries.length) throw new Error('Copy files, folders or a screenshot first. Symbolic links and special files are skipped.');
  return entries;
}

export async function readPlannedFile(entry: Extract<Entry, { source: string }>): Promise<Buffer> {
  const { source, stat } = entry;
  const changed = () => new Error(`Source changed during upload. Copy it again: ${source}`);
  if (await realpath(source) !== source) throw changed();
  const handle = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const current = await handle.stat();
    if (!current.isFile() || current.dev !== stat.dev || current.ino !== stat.ino ||
        current.size !== stat.size || current.mtimeMs !== stat.mtimeMs || await realpath(source) !== source) throw changed();
    const data = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) throw changed();
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw changed();
    return data;
  } finally {
    await handle.close();
  }
}
