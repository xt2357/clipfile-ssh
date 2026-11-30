import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { formatItem, reserveName, sanitizeName, screenshotName, terminalPaste } from '../src/paths';

test('clean names are legal single path segments on all platforms', () => {
  assert.equal(sanitizeName('作业 A.pdf'), '作业 A.pdf');
  assert.equal(sanitizeName('a/b\\c:<>*?"|\x00\x1b. '), 'a_b_c_________');
  for (const name of ['', '.', '..', '... ']) assert.equal(sanitizeName(name), '_');
  assert.equal(sanitizeName('Lpt2.txt'), '_Lpt2.txt');
  assert.equal(sanitizeName('con'), '_con');
  assert.equal(sanitizeName('CONOUT$'), '_CONOUT$');
  assert.equal(sanitizeName('console.txt'), 'console.txt');
});

test('reserve names across case, normalization, sanitization and existing suffixes', () => {
  const taken = new Set(['foo.pdf', 'foo (1).pdf']);
  assert.equal(reserveName('Foo.pdf', false, taken), 'Foo (2).pdf');
  assert.equal(reserveName('a:b', false, taken), 'a_b');
  assert.equal(reserveName('a?b', false, taken), 'a_b (1)');
  assert.equal(reserveName('résumé.v1', true, taken), 'résumé.v1');
  assert.equal(reserveName('résumé.v1'.normalize('NFD'), true, taken).normalize(), 'résumé.v1 (1)');
  assert.equal(reserveName('.gitignore', false, new Set(['.gitignore'])), '.gitignore (1)');
  const long = '文'.repeat(83) + '.png';
  const names = new Set<string>();
  for (let i = 0; i < 12; i++) assert.ok(Buffer.byteLength(reserveName(long, false, names)) <= 255);
  assert.equal(names.size, 12);
});

test('screenshot names use local calendar time with zero padding', () => {
  assert.equal(screenshotName(new Date(2026, 0, 2, 3, 4, 5)), 'screenshot-20260102-030405.png');
});

const fields = { path: "/tmp/a b/it's $1.pdf", relativePath: '.clipfile-ssh/one', name: 'one' };
test('template placeholders are substituted once and quoted independently', () => {
  assert.equal(formatItem('@{path} {name} {relativePath}', fields, 'auto', 'posix'), "@'/tmp/a b/it'\\''s $1.pdf' one .clipfile-ssh/one");
  assert.equal(formatItem('{path}', fields, 'double', 'posix'), '"/tmp/a b/it\'s \\$1.pdf"');
  assert.equal(formatItem('{name}', { ...fields, name: '{path}' }, 'none', 'posix'), '{path}');
  assert.equal(formatItem('{unknown}', fields, 'none', 'posix'), '{unknown}');
  assert.equal(formatItem('@{path}', fields, 'none', 'posix'), '@' + fields.path);
  assert.equal(formatItem('{name}', fields, 'single', 'posix'), "'one'");
  assert.equal(formatItem('{name}', { ...fields, name: 'x;y' }, 'auto', 'posix'), "'x;y'");
});

test('Windows paths use PowerShell and cmd quoting for auto mode', () => {
  const win = { ...fields, path: "C:\\my docs\\it's $file" };
  assert.equal(formatItem('{path}', win, 'auto', 'powershell'), "'C:\\my docs\\it''s $file'");
  assert.equal(formatItem('{path}', win, 'double', 'powershell'), '"C:\\my docs\\it\'s `$file"');
  assert.equal(formatItem('{path}', win, 'auto', 'cmd'), '"' + win.path + '"');
});

test('terminal pastes join items with spaces and reject embedded control sequences', () => {
  assert.equal(terminalPaste(['a', "'b c'"], true), "\x1b[200~a 'b c'\x1b[201~");
  assert.equal(terminalPaste(['a', 'b'], false), 'a b');
  for (const text of ['a\nb', 'a\rb', '\x1b[201~', '\x9b']) assert.throws(() => terminalPaste([text], true), /control/);
});
