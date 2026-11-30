import { posix } from 'node:path';

function truncateBytes(text: string, budget: number): string {
  if (Buffer.byteLength(text) <= budget) return text;
  let result = '';
  for (const char of text) {
    budget -= Buffer.byteLength(char);
    if (budget < 0) break;
    result += char;
  }
  return result;
}

export function sanitizeName(name: string): string {
  let safe = name.replace(/[<>:"/\\|?*\u0000-\u001f\u007f-\u009f]/g, '_').replace(/[ .]+$/, '') || '_';
  if (/^(con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\s*\.|$)/i.test(safe)) safe = '_' + safe;
  return truncateBytes(safe, 255).replace(/[ .]+$/, '') || '_';
}

export function nameKey(name: string): string {
  return name.normalize('NFC').toLowerCase();
}

// Reserve names before writing so two source names that sanitize identically both survive.
export function reserveName(raw: string, directory: boolean, taken: Set<string>): string {
  const name = sanitizeName(raw);
  const ext = directory ? '' : posix.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  let candidate = name;
  for (let n = 1; taken.has(nameKey(candidate)); n++) {
    const suffix = ` (${n})`;
    const end = truncateBytes(ext, 255 - Buffer.byteLength(suffix) - 4);
    candidate = truncateBytes(stem, 255 - Buffer.byteLength(suffix + end)) + suffix + end;
  }
  taken.add(nameKey(candidate));
  return candidate;
}

export function screenshotName(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const day = [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join('');
  const time = [date.getHours(), date.getMinutes(), date.getSeconds()].map(pad).join('');
  return `screenshot-${day}-${time}.png`;
}

export type QuoteStyle = 'auto' | 'none' | 'single' | 'double';
export type Shell = 'posix' | 'powershell' | 'cmd';
export type PathFields = { path: string; relativePath: string; name: string };

export function formatItem(template: string, fields: PathFields, style: QuoteStyle, shell: Shell): string {
  function quote(value: string): string {
    if (style === 'none') return value;
    const safe = shell === 'posix' ? /^[\p{L}\p{N}\p{M}_./:+-]+$/u : /^[\p{L}\p{N}\p{M}_.:/\\-]+$/u;
    if (style === 'auto' && safe.test(value)) return value;
    if (shell === 'cmd' && style !== 'single') return '"' + value + '"';
    if (style !== 'double') {
      const escaped = shell === 'powershell' ? value.replace(/['‘’‚‛]/g, "'$&") : value.replace(/'/g, "'\\''");
      return "'" + escaped + "'";
    }
    const escaped = shell === 'powershell'
      ? value.replace(/[`"$“”„‟]/g, '`$&')
      : value.replace(/["$`\\]/g, '\\$&');
    return '"' + escaped + '"';
  }
  return template.replace(/\{(path|relativePath|name)\}/g, (_, key: keyof PathFields) => quote(fields[key]));
}

export function terminalPaste(items: string[], bracketed: boolean): string {
  const text = items.join(' ');
  if (/[\x00-\x1f\x7f-\x9f]/.test(text)) throw new Error('Terminal paths and templates must fit on one line without control characters.');
  return bracketed ? '\x1b[200~' + text + '\x1b[201~' : text;
}
