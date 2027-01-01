import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ndjson} from '../src/engine.js';

const log = [
  'src/a.ts(9,1): error TS2322: Type PrivateType',
  'src/a.ts(9,1): error TS2322: Type PrivateType',
  'Error: Cannot find module left-pad',
  'fatal: TOKEN=neverDisplayThis cannot notify jane@example.com'
].join('\n');
const cli = (input, ...args) => spawnSync(process.execPath, ['bin/cifuse.js', '-', ...args], {input, encoding: 'utf8'});
const parse = text => {
  assert.ok(text.endsWith('\n'), 'the last line ends with a newline');
  return text.slice(0, -1).split('\n').map(line => JSON.parse(line));
};

test('NDJSON has one compact line per error group, equal to the JSON export', () => {
  const result = cli(log, '--format', 'ndjson'), json = cli(log, '--format', 'json');
  assert.equal(result.status, 0, result.stderr);
  const groups = JSON.parse(json.stdout).errorGroups;
  assert.equal(groups.length, 3);
  assert.equal(result.stdout, groups.map(group => JSON.stringify(group) + '\n').join(''));
  for (const group of parse(result.stdout)) assert.deepEqual(Object.keys(group), ['code', 'rule', 'title', 'count', 'files']);
  assert.equal(cli(log, '--format', 'ndjson').stdout, result.stdout);
  assert.doesNotMatch(result.stdout, /neverDisplayThis|PrivateType/);
});

test('NDJSON prints nothing without error groups and keeps exit codes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cifuse-ndjson-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  for (const args of [[], ['--quiet'], ['--fail-on', 'findings'], ['--fail-on-count', '1']]) {
    const result = cli('all done\n', '--format', 'ndjson', ...args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout + result.stderr, '', args.join(' '));
  }
  const saved = join(dir, 'empty.ndjson');
  assert.equal(cli('all done\n', '--format', 'ndjson', '--output', saved).status, 0);
  assert.equal(await readFile(saved, 'utf8'), '');
  assert.equal(cli(log, '--format', 'ndjson', '--fail-on', 'findings').status, 1);
  assert.equal(cli(log, '--format', 'ndjson', '--fail-on-count', '4').status, 0);
  assert.equal(cli(log, '--format', 'ndjson', '--fail-on-count', '3').status, 1);
});

test('NDJSON works with --output, --top, --only, --redact, --lang and --max-lines', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cifuse-ndjson-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const run = (...args) => cli(log, '--format', 'ndjson', ...args);
  const plain = run().stdout;
  const saved = join(dir, 'report.ndjson');
  assert.equal(run('--output', saved).status, 0);
  assert.equal(await readFile(saved, 'utf8'), plain);
  assert.deepEqual(parse(run('--top', '1').stdout).map(group => group.code), ['TS2322']);
  assert.deepEqual(parse(run('--only', 'node').stdout),
    JSON.parse(cli(log, '--only', 'node', '--format', 'json').stdout).errorGroups);
  assert.equal(run('--max-lines', '1').stdout, plain);
  assert.equal(run('--max-lines', '0').status, 2);
  assert.match(run('--lang', 'pt-BR').stdout, /Sinal de falha não classificado/);
  const file = join(dir, 'jane@example.com.log');
  await writeFile(file, 'fatal: cannot continue\n');
  const masked = spawnSync(process.execPath, ['bin/cifuse.js', file, '--format', 'ndjson', '--redact'], {encoding: 'utf8'});
  assert.equal(masked.status, 0, masked.stderr);
  assert.match(masked.stdout, /REDACTED/);
  assert.doesNotMatch(masked.stdout, /jane@/);
});

test('NDJSON keeps one line per group when the log or a value has line breaks', () => {
  const helm = [
    'Error: values don\'t meet the specifications of the schema(s) in the following chart(s):',
    'web:',
    '- replicaCount: Invalid type. Expected: integer, given: string'
  ].join('\r\n');
  assert.equal(parse(cli(helm, '--format', 'ndjson').stdout).length, 1);
  const group = {code: null, rule: 'generic-error', title: 'a\r\nb\u2028c\u2029d', count: 1, files: []};
  const text = ndjson({errorGroups: [group, group]});
  assert.doesNotMatch(text, /[\r\u2028\u2029]/);
  assert.deepEqual(text.split('\n').map(line => JSON.parse(line)), [group, group]);
});
