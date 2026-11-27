import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export class ReceiptError extends Error {}

const TARGET_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#([0-9]+)$/;
const SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const GATEWAY_RE = /^https:\/\/api\.sprites\.dev\/v1\/gateway\/github\/[A-Za-z0-9_-]+$/;
const PUBLIC_BASE = 'https://api.github.com';
const RECEIPT_FILE = 'merge-receipt.json';
const TIMEOUT_MS = 8000;

export function parseTarget(target) {
  const m = TARGET_RE.exec(target ?? '');
  if (!m) throw new ReceiptError('target must look like owner/repo#123');
  const [, owner, repo, prRaw] = m;
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..') {
    throw new ReceiptError('owner/repo segments must not be dot segments');
  }
  const pr = Number(prRaw);
  if (!Number.isSafeInteger(pr) || pr <= 0) throw new ReceiptError('pull request number must be a positive integer');
  return { owner, repo, pr };
}

export function parseAction(action) {
  if (typeof action !== 'string' || action.trim() === '') {
    throw new ReceiptError('next action must be a non-empty string');
  }
  return action;
}

export function parsePaths(paths) {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new ReceiptError('at least one expected path is required');
  }
  const seen = new Set();
  for (const p of paths) {
    if (typeof p !== 'string' || p === '' || p.startsWith('/') || p.includes('\\') || p.includes('\0')) {
      throw new ReceiptError(`invalid path: ${JSON.stringify(p)}`);
    }
    const segments = p.split('/');
    if (segments.some((s) => !SEGMENT_RE.test(s) || s === '.' || s === '..')) {
      throw new ReceiptError(`invalid path: ${JSON.stringify(p)}`);
    }
    if (seen.has(p)) throw new ReceiptError(`duplicate path: ${JSON.stringify(p)}`);
    seen.add(p);
  }
  return [...seen];
}

export function gatewayBase(env) {
  const g = env.SPRITES_GITHUB_GATEWAY;
  if (typeof g !== 'string' || !GATEWAY_RE.test(g)) {
    throw new ReceiptError('SPRITES_GITHUB_GATEWAY must be exactly https://api.sprites.dev/v1/gateway/github/<connection-id> (no query, hash, or credentials)');
  }
  return g;
}

export async function defaultTransport(url) {
  const res = await fetch(url, {
    redirect: 'error',
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: {
      'user-agent': 'merge-receipt',
      accept: 'application/vnd.github+json',
    },
  });
  let body;
  try {
    body = await res.json();
  } catch {
    throw new ReceiptError('transport returned a non-JSON body');
  }
  return { status: res.status, body };
}

function assertPullRequestSchema(body) {
  if (!body || typeof body !== 'object') throw new ReceiptError('pull request payload is not an object');
  if (body.state !== 'open' && body.state !== 'closed') {
    throw new ReceiptError('pull request payload has an invalid state');
  }
  if (typeof body.html_url !== 'string' || body.html_url === '') {
    throw new ReceiptError('pull request payload is missing html_url');
  }
  if (body.state === 'closed') {
    if (body.merged_at !== null && typeof body.merged_at !== 'string') {
      throw new ReceiptError('pull request payload has an invalid merged_at');
    }
    if (typeof body.merged_at === 'string' && body.merged_at !== '' && Number.isNaN(Date.parse(body.merged_at))) {
      throw new ReceiptError('pull request payload has an unparseable merged_at');
    }
  }
}

function assertFilesSchema(filesBody, changedFiles) {
  if (!Number.isInteger(changedFiles) || changedFiles < 0 || changedFiles > 100) {
    throw new ReceiptError('pull request changed_files is missing or out of range');
  }
  if (!Array.isArray(filesBody)) throw new ReceiptError('files payload is not a list');
  if (filesBody.length !== changedFiles) {
    throw new ReceiptError(`file list truncated: expected ${changedFiles}, received ${filesBody.length}`);
  }
  const byName = new Map();
  for (const f of filesBody) {
    if (!f || typeof f.filename !== 'string' || f.filename === '' || typeof f.status !== 'string' || f.status === '') {
      throw new ReceiptError('files payload has an invalid entry');
    }
    if (byName.has(f.filename)) throw new ReceiptError(`duplicate filename in diff: ${f.filename}`);
    byName.set(f.filename, f.status);
  }
  return byName;
}

export function loadReceipt(cwd) {
  let raw;
  try {
    raw = readFileSync(join(cwd, RECEIPT_FILE), 'utf8');
  } catch {
    throw new ReceiptError(`${RECEIPT_FILE} not found; run 'receipt.mjs save' first`);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new ReceiptError(`${RECEIPT_FILE} is not valid JSON`);
  }
  if (!data || typeof data !== 'object') throw new ReceiptError(`${RECEIPT_FILE} is not an object`);
  return {
    target: parseTarget(data.target) && data.target,
    nextAction: parseAction(data.nextAction),
    expectedPaths: parsePaths(data.expectedPaths),
  };
}

export function saveReceipt(cwd, targetArg, actionArg, pathArgs) {
  const target = parseTarget(targetArg);
  const nextAction = parseAction(actionArg);
  const expectedPaths = parsePaths(pathArgs);
  void target;
  const file = join(cwd, RECEIPT_FILE);
  try {
    writeFileSync(file, JSON.stringify({ target: targetArg, nextAction, expectedPaths }, null, 2) + '\n', { flag: 'wx' });
  } catch (err) {
    if (err.code === 'EEXIST') throw new ReceiptError(`${RECEIPT_FILE} already exists; refusing to overwrite`);
    throw err;
  }
  return file;
}

export async function runCheck({ cwd = process.cwd(), publicMode = false, env = process.env, transport = defaultTransport } = {}) {
  const receipt = loadReceipt(cwd);
  const { owner, repo, pr } = parseTarget(receipt.target);
  const expected = receipt.expectedPaths;
  const base = publicMode ? PUBLIC_BASE : gatewayBase(env);
  const metaUrl = `${base}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pr}`;
  const meta = await transport(metaUrl);
  if (meta.status !== 200) {
    throw new ReceiptError(`pull request lookup failed with HTTP ${meta.status}; no fallback attempted`);
  }
  const body = meta.body;
  assertPullRequestSchema(body);
  const result = {
    pr: body.html_url,
    source: publicMode ? 'public' : 'sprites',
    expectedPaths: expected,
  };
  if (body.state === 'open') {
    return { ...result, verdict: 'waiting', missing: [], evidence: [], nextAction: 'stay waiting' };
  }
  const merged = typeof body.merged_at === 'string' && body.merged_at !== '';
  if (!merged) {
    return { ...result, verdict: 'closed_unmerged', missing: [], evidence: [], nextAction: 'reopen/replace' };
  }
  const files = await transport(`${metaUrl}/files?per_page=100`);
  if (files.status !== 200) {
    throw new ReceiptError(`files lookup failed with HTTP ${files.status}; no fallback attempted`);
  }
  const byName = assertFilesSchema(files.body, body.changed_files);
  const evidence = expected.map((p) => ({ path: p, present: byName.has(p) && byName.get(p) !== 'removed' }));
  const missing = evidence.filter((e) => !e.present).map((e) => e.path);
  if (missing.length > 0) {
    return { ...result, verdict: 'merged_missing_paths', missing, evidence, nextAction: 'inspect missing paths' };
  }
  return { ...result, verdict: 'merged_paths_present', missing: [], evidence, nextAction: receipt.nextAction };
}

export async function main(argv = process.argv) {
  const args = argv.slice(2);
  if (args[0] === 'save') {
    const [, targetArg, actionArg, ...pathArgs] = args;
    if (!targetArg || !actionArg || pathArgs.length === 0) {
      throw new ReceiptError('usage: node receipt.mjs save <owner/repo#pr> <next-action> <path> [path...]');
    }
    const file = saveReceipt(process.cwd(), targetArg, actionArg, pathArgs);
    process.stdout.write(JSON.stringify({ saved: RECEIPT_FILE, path: file }) + '\n');
    return;
  }
  if (args[0] === 'check') {
    const extra = args.slice(1);
    const publicMode = extra.includes('--public');
    if (extra.some((a) => a !== '--public')) {
      throw new ReceiptError('usage: node receipt.mjs check [--public]');
    }
    const result = await runCheck({ cwd: process.cwd(), publicMode });
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return;
  }
  throw new ReceiptError('usage: node receipt.mjs save <owner/repo#pr> <next-action> <path> [path...] | check [--public]');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    const msg = err instanceof ReceiptError ? err.message : 'unexpected failure';
    process.stderr.write(`receipt: ${msg}\n`);
    process.exit(1);
  });
}
