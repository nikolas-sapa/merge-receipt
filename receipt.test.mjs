import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTarget, parsePaths, gatewayBase, runCheck, ReceiptError } from './receipt.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, 'receipt.mjs');

function dir() {
  return mkdtempSync(join(tmpdir(), 'merge-receipt-'));
}

function seed(d, expectedPaths, action = 'write release notes') {
  writeFileSync(join(d, 'merge-receipt.json'),
    JSON.stringify({ target: 'acme/widgets#42', nextAction: action, expectedPaths }));
}

function fakeTransport(handlers) {
  const calls = [];
  return async (url) => {
    calls.push(url);
    const h = handlers.find(([re]) => re.test(url));
    if (!h) return { status: 500, body: { message: 'unhandled url' } };
    return h[1](url);
  };
}

const mergedMeta = { state: 'closed', merged_at: '2026-11-19T10:00:00Z', html_url: 'https://github.com/acme/widgets/pull/42', changed_files: 2 };
const env = { SPRITES_GITHUB_GATEWAY: 'https://api.sprites.dev/v1/gateway/github/conn_abc123' };

test('merged with mixed expected paths reports only missing', async () => {
  const d = dir();
  seed(d, ['src/policy.ts', 'README.md']);
  const t = fakeTransport([
    [/pulls\/42$/, () => ({ status: 200, body: mergedMeta })],
    [/files\?per_page=100$/, () => ({ status: 200, body: [
      { filename: 'src/policy.ts', status: 'modified' },
      { filename: 'docs/guide.md', status: 'added' },
    ] })],
  ]);
  const r = await runCheck({ cwd: d, env, transport: t });
  assert.equal(r.verdict, 'merged_missing_paths');
  assert.deepEqual(r.missing, ['README.md']);
  assert.equal(r.nextAction, 'inspect missing paths');
  assert.equal(r.source, 'sprites');
  assert.equal(r.pr, 'https://github.com/acme/widgets/pull/42');
  assert.deepEqual(r.evidence, [
    { path: 'src/policy.ts', present: true },
    { path: 'README.md', present: false },
  ]);
});

test('merged with all paths present returns saved action', async () => {
  const d = dir();
  seed(d, ['src/policy.ts'], 'publish the follow-up');
  const t = fakeTransport([
    [/pulls\/42$/, () => ({ status: 200, body: { ...mergedMeta, changed_files: 1 } })],
    [/files/, () => ({ status: 200, body: [{ filename: 'src/policy.ts', status: 'modified' }] })],
  ]);
  const r = await runCheck({ cwd: d, env, transport: t });
  assert.equal(r.verdict, 'merged_paths_present');
  assert.equal(r.nextAction, 'publish the follow-up');
});

test('removed status does not count as present', async () => {
  const d = dir();
  seed(d, ['src/old.ts']);
  const t = fakeTransport([
    [/pulls\/42$/, () => ({ status: 200, body: { ...mergedMeta, changed_files: 1 } })],
    [/files/, () => ({ status: 200, body: [{ filename: 'src/old.ts', status: 'removed' }] })],
  ]);
  const r = await runCheck({ cwd: d, env, transport: t });
  assert.equal(r.verdict, 'merged_missing_paths');
  assert.deepEqual(r.missing, ['src/old.ts']);
});

test('open PR waits and never calls the files endpoint', async () => {
  const d = dir();
  seed(d, ['src/policy.ts']);
  const calls = [];
  const t = fakeTransport([
    [/pulls\/42$/, () => { calls.push('meta'); return { status: 200, body: { state: 'open', merged_at: null, html_url: 'https://github.com/acme/widgets/pull/42', changed_files: 0 } }; }],
  ]);
  const r = await runCheck({ cwd: d, env, transport: t });
  assert.equal(r.verdict, 'waiting');
  assert.equal(r.nextAction, 'stay waiting');
  assert.equal(calls.length, 1);
});

test('closed unmerged PR asks for a replacement and never calls files', async () => {
  const d = dir();
  seed(d, ['src/policy.ts']);
  const calls = [];
  const t = fakeTransport([
    [/pulls/, () => { calls.push('meta'); return { status: 200, body: { state: 'closed', merged_at: null, html_url: 'https://github.com/acme/widgets/pull/42', changed_files: 7 } }; }],
  ]);
  const r = await runCheck({ cwd: d, env, transport: t });
  assert.equal(r.verdict, 'closed_unmerged');
  assert.equal(r.nextAction, 'reopen/replace');
  assert.equal(calls.length, 1);
});

test('truncated diff (file count mismatch) fails closed', async () => {
  const d = dir();
  seed(d, ['src/policy.ts']);
  const t = fakeTransport([
    [/pulls\/42$/, () => ({ status: 200, body: { ...mergedMeta, changed_files: 3 } })],
    [/files/, () => ({ status: 200, body: [{ filename: 'src/policy.ts', status: 'modified' }] })],
  ]);
  await assert.rejects(runCheck({ cwd: d, env, transport: t }), ReceiptError);
});

test('upstream HTTP error fails closed with no fallback', async () => {
  const d = dir();
  seed(d, ['src/policy.ts']);
  let calls = 0;
  const t = async () => { calls++; return { status: 502, body: {} }; };
  await assert.rejects(runCheck({ cwd: d, env, transport: t }), ReceiptError);
  assert.equal(calls, 1);
});

test('duplicate filenames in diff fail closed', async () => {
  const d = dir();
  seed(d, ['src/a.ts']);
  const t = fakeTransport([
    [/pulls\/42$/, () => ({ status: 200, body: { ...mergedMeta, changed_files: 2 } })],
    [/files/, () => ({ status: 200, body: [
      { filename: 'src/a.ts', status: 'modified' },
      { filename: 'src/a.ts', status: 'modified' },
    ] })],
  ]);
  await assert.rejects(runCheck({ cwd: d, env, transport: t }), ReceiptError);
});

test('invalid or missing gateway is rejected before any request', async () => {
  const d = dir();
  seed(d, ['src/policy.ts']);
  let calls = 0;
  const t = async () => { calls++; return { status: 200, body: {} }; };
  for (const bad of [undefined, '', 'http://api.sprites.dev/v1/gateway/github/conn_x',
                     'https://api.sprites.dev/v1/gateway/github/conn_x?key=1',
                     'https://user@api.sprites.dev/v1/gateway/github/conn_x',
                     'https://api.sprites.dev/v1/gateway/github/conn_x/extra',
                     'https://api.sprites.dev/v1/gateway/github/',
                     'https://api.sprites.dev/v1/gateway/github/conn_x\n',
                     'https://api.sprites.dev/v1/gateway/github/conn_x#frag',
                     'https://api-sprites.dev/v1/gateway/github/conn_x',
                     'https://api.github.com']) {
    await assert.rejects(runCheck({ cwd: d, env: { SPRITES_GITHUB_GATEWAY: bad }, transport: t }), ReceiptError);
  }
  await assert.rejects(runCheck({ cwd: d, env: {}, transport: t }), ReceiptError);
  assert.equal(calls, 0);
  assert.equal(gatewayBase(env), 'https://api.sprites.dev/v1/gateway/github/conn_abc123');
});

test('bare connection id gateway format is accepted', () => {
  const g = 'https://api.sprites.dev/v1/gateway/github/Example-a9_b';
  assert.equal(gatewayBase({ SPRITES_GITHUB_GATEWAY: g }), g);
});

test('invalid inputs rejected', () => {
  assert.throws(() => parseTarget('acme/widgets'), ReceiptError);
  assert.throws(() => parseTarget('acme/widgets#0'), ReceiptError);
  assert.throws(() => parseTarget('acme//widgets#4'), ReceiptError);
  assert.throws(() => parseTarget('../repo#4'), ReceiptError);
  assert.throws(() => parsePaths([]), ReceiptError);
  assert.throws(() => parsePaths(['a.ts', 'a.ts']), ReceiptError);
  assert.throws(() => parsePaths(['../x.ts']), ReceiptError);
  assert.throws(() => parsePaths(['/abs/x.ts']), ReceiptError);
  assert.throws(() => parsePaths(['dir/../x.ts']), ReceiptError);
  assert.throws(() => parsePaths(['C:\\x.ts']), ReceiptError);
  assert.deepEqual(parsePaths(['src/a.ts', 'docs/b.md']), ['src/a.ts', 'docs/b.md']);
});

test('save refuses to overwrite an existing receipt across processes', () => {
  const d = dir();
  const save = () => execFileSync(process.execPath, [cli, 'save', 'acme/widgets#7', 'do the thing', 'src/a.ts'], { cwd: d, encoding: 'utf8' });
  const first = JSON.parse(save());
  assert.equal(first.saved, 'merge-receipt.json');
  let failed;
  try {
    execFileSync(process.execPath, [cli, 'save', 'acme/widgets#7', 'different', 'src/b.ts'], { cwd: d, encoding: 'utf8', stdio: 'pipe' });
  } catch (err) {
    failed = err;
  }
  assert.ok(failed);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /already exists/);
});
