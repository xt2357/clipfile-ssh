import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { parseNative, parseUriList, readLinux } from '../src/clipboard';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6bYQAAAAASUVORK5CYII=', 'base64');

test('URI lists and GNOME copy/cut headers accept only local file URLs', () => {
  const text = ['cut', '# comment', 'file:///a%20b', 'file://localhost/%E7%8C%AB%23.png', 'file:///a%20b',
    'https://example.org', 'file://elsewhere/private', '/plain', 'file:///bad%2fpath', 'file:///bad%00', 'file:///bad%GG'].join('\r\n');
  assert.deepEqual(parseUriList(text), ['/a b', '/猫#.png']);
});

for (const platform of ['win32', 'darwin'] as const) {
  test(`${platform} parses UTF-8 file lists, preserves PNG bytes and enforces limits`, () => {
    const files = platform === 'win32' ? ['C:\\图 像.png', '\\\\host\\share\\folder'] : ['/Users/me/图 像.png', '/tmp/a\nb'];
    assert.deepEqual(parseNative(Buffer.from('\ufeff' + JSON.stringify([...files, files[0]]) + '\r\n'), platform, 1), { files });
    assert.deepEqual(parseNative(Buffer.from(JSON.stringify([files[0]])), platform, 1), { files: [files[0]] });
    assert.deepEqual(parseNative(png, platform, png.length), { png });
    assert.deepEqual(parseNative(Buffer.alloc(0), platform, 100), { files: [] });
    assert.throws(() => parseNative(Buffer.from('["relative"]'), platform, 100), /invalid file list/);
    assert.throws(() => parseNative(png, platform, 4), /maxTotalSizeMb/);
  });
}

test('Wayland reads offered file formats before image/png', async () => {
  const calls: string[][] = [];
  const result = await readLinux(80, { WAYLAND_DISPLAY: 'wayland-1' }, async (cmd, args) => {
    assert.equal(cmd, 'wl-paste');
    calls.push(args);
    if (args.includes('--list-types')) return Buffer.from('image/png\nx-special/gnome-copied-files\ntext/uri-list\n');
    if (args.includes('text/uri-list')) return Buffer.from('https://example.org');
    return Buffer.from('copy\nfile:///tmp/notes%20one');
  });
  assert.deepEqual(result, { files: ['/tmp/notes one'] });
  assert.deepEqual(calls.map(a => a.at(-1)), ['--list-types', 'text/uri-list', 'x-special/gnome-copied-files']);
});

test('an X11 session reads raw PNG data from the clipboard selection', async () => {
  const result = await readLinux(100, { DISPLAY: ':0' }, async (cmd, args, limit) => {
    assert.equal(cmd, 'xclip');
    assert.deepEqual(args.slice(0, 4), ['-selection', 'clipboard', '-o', '-t']);
    if (args.at(-1) === 'TARGETS') return Buffer.from('TARGETS\nimage/png\n');
    assert.equal(limit, 100);
    return png;
  });
  assert.deepEqual(result, { png });
  await assert.rejects(readLinux(100, {}, async (_c, a) => Buffer.from(a.includes('TARGETS') ? 'image/png' : 'bad')), /Invalid clipboard PNG/);
});

test('Wayland falls back to installed X11 tool and missing tools have installation hints', async () => {
  const missing = () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); };
  const result = await readLinux(100, { DISPLAY: ':1', XDG_SESSION_TYPE: 'wayland' }, async cmd => {
    if (cmd === 'wl-paste') missing();
    return Buffer.from('text/plain');
  });
  assert.deepEqual(result, { files: [] });
  await assert.rejects(readLinux(100, { WAYLAND_DISPLAY: 'w' }, missing), /Install wl-clipboard/);
  await assert.rejects(readLinux(100, { DISPLAY: ':0' }, missing), /Install xclip/);
  await assert.rejects(readLinux(100, {}, async () => { throw new Error('display unavailable'); }), /display unavailable/);
});
