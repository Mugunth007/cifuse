import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {analyze} from '../src/engine.js';

// The fixtures are the output of ShellCheck 0.12 and shfmt 3 for three small scripts.
const fixture = name => readFileSync(new URL(`./fixtures/${name}.txt`, import.meta.url), 'utf8');
const scan = (text, options) => analyze([{name:'build.log', text}], options);
const groups = report => report.errorGroups.map(g => [g.code ?? g.rule, g.count, g.files.map(f => f.path)]);
const shellcheck = [
  ['SC1046', 1, ['scripts/backup.sh']],
  ['SC1073', 1, ['scripts/backup.sh']],
  ['SC1047', 1, ['scripts/backup.sh']],
  ['SC1072', 1, ['scripts/backup.sh']],
  ['SC2086', 3, ['scripts/release.sh']],
  ['SC2164', 1, ['scripts/release.sh']],
  ['SC2045', 1, ['scripts/release.sh']],
  ['SC2035', 1, ['scripts/release.sh']]
];
const byCode = list => [...list].sort((a, b) => a[0].localeCompare(b[0]));

test('ShellCheck findings are grouped by code with their script', () => {
  const report = scan(fixture('shellcheck'));
  assert.deepEqual(byCode(groups(report)), byCode(shellcheck));
  assert.ok(report.findings.every(f => f.rule === 'lint-error'));
  const evidence = report.findings.map(f => f.evidence);
  assert.ok(evidence.includes('scripts/release.sh:3 SC2086: Double quote to prevent globbing and word splitting.'));
  // Two findings below the same quoted line, and one below an empty line.
  assert.ok(evidence.includes('scripts/release.sh:8 SC2045: Iterating over ls output is fragile. Use globs.'));
  assert.ok(evidence.includes('scripts/release.sh:8 SC2035: Use ./*glob* or -- *glob* so names with dashes won\'t become options.'));
  assert.ok(evidence.includes("scripts/backup.sh:4 SC1072: Expected 'fi'. Fix any mentioned problems and try again."));
});

test('the gcc format gives the same groups and adds the column', () => {
  const report = scan(fixture('shellcheck-gcc'));
  assert.deepEqual(byCode(groups(report)), byCode(shellcheck));
  assert.ok(report.findings.some(f => f.evidence === 'scripts/release.sh:3:9 SC2086: Double quote to prevent globbing and word splitting.'));
  // So a job that changes the format does not get every finding as a new one.
  const signatures = r => r.findings.map(f => f.signature).sort();
  assert.deepEqual(signatures(report), signatures(scan(fixture('shellcheck'))));
});

test('the quoted script and the suggested fix are not errors of the job', () => {
  // release.sh prints "error: …" itself, and ShellCheck quotes that line twice.
  assert.match(fixture('shellcheck'), /^ +echo error: \$version/m);
  assert.match(fixture('shellcheck'), /^ +echo error: "\$version"/m);
  assert.ok(!groups(scan(fixture('shellcheck'))).some(([code]) => code === 'generic-error'));
  // What follows the report is read again.
  const after = scan(fixture('shellcheck') + '\nerror: upload failed\n');
  assert.ok(after.findings.some(f => f.rule === 'generic-error' && f.evidence === 'error: upload failed'));
});

test('shfmt reports unformatted scripts and syntax errors', () => {
  const report = scan(fixture('shfmt'));
  assert.deepEqual(groups(report), [['shfmt', 3, ['scripts/backup.sh', 'scripts/release.sh', 'bin/ready']]]);
  assert.deepEqual(report.findings.map(f => f.evidence).sort(), [
    'bin/ready shfmt: the file is not formatted',
    'scripts/backup.sh:2:1 shfmt: `if` statement must end with `fi`',
    'scripts/release.sh shfmt: the file is not formatted'
  ]);
  // release.sh prints "error: …" itself, and the diff quotes that line as removed and as added.
  assert.match(fixture('shfmt'), /^- +echo error: /m);
});

test('only the lines that a hunk counts belong to the diff of shfmt', () => {
  const diff = ['diff a.sh.orig a.sh', '--- a.sh.orig', '+++ a.sh',
    '@@ -1,4 +1,4 @@', ' curl \\', '   --fail \\', '-  error: one', '+\terror: one', ' ',
    '@@ -20 +20 @@', '-  fatal: two', '+\tfatal: two'];
  for (const wrap of [x => x, x => `2026-12-26T10:00:00.0000000Z ${x}`, x => `job\tstep\t2026-12-26T10:00:00.0000000Z ${x}`]) {
    const report = scan([...diff, 'error: upload failed'].map(wrap).join('\n'));
    assert.deepEqual(report.findings.map(f => f.evidence), ['a.sh shfmt: the file is not formatted', 'error: upload failed']);
  }
  // A log that was cut inside the hunk.
  assert.equal(scan(diff.slice(0, 6).join('\n')).findings.length, 1);
});

test('every family of shfmt syntax errors is read', () => {
  const messages = [
    'reached EOF without matching `{` with `}`',
    'reached EOF without closing quote `"`',
    'unclosed here-document `EOF`',
    '`fi` can only be used to end an `if`',
    '`for` statement must end with `done`',
    '`foo(` must be followed by `)`',
    'not a valid test operator: `-foo`',
    'a command can only contain words and redirects; encountered `(`',
    'arrays are a bash/mksh/zsh feature; tried parsing as posix (parsed as posix via -ln=auto)'
  ];
  const report = scan(messages.map((message, i) => `scripts\\build.sh:${i + 1}:3: ${message}`).join('\n'));
  assert.deepEqual(groups(report), [['shfmt', messages.length, ['scripts/build.sh']]]);
});

test('GitHub log columns and error prefixes do not change the groups', () => {
  for (const name of ['shellcheck', 'shellcheck-gcc', 'shfmt']) {
    const wrapped = fixture(name).split('\n')
      .map(line => /: error: /.test(line) ? '##[error]' + line : line)
      .map(line => `lint\tRun lint\t2026-12-26T10:00:00.0000000Z ${line}`).join('\n');
    assert.deepEqual(groups(scan(wrapped)), groups(scan(fixture(name))), name);
  }
});

test('a finding that only moved stays in the baseline', () => {
  for (const name of ['shellcheck', 'shellcheck-gcc', 'shfmt']) {
    const baseline = scan(fixture(name));
    const moved = fixture(name).replace(/ line (\d+):$/gm, (_, n) => ` line ${+n + 40}:`)
      .replace(/^(\S+\.sh):(\d+):/gm, (_, path, n) => `${path}:${+n + 40}:`);
    assert.notEqual(moved, fixture(name));
    assert.ok(scan(moved, {baseline}).findings.every(f => f.status !== 'new'), name);
  }
});

test('look-alike lines are not shell findings', () => {
  const report = scan([
    // No carets below it, so the next line is output of the job.
    'In scripts/release.sh line 3:',
    'error: upload failed',
    'See https://www.shellcheck.net/wiki/SC2086 and disable it with # shellcheck disable=SC2086',
    '^-- SC2086 (info): Double quote to prevent globbing and word splitting.',
    // Search results, and other tools with the same position.
    'scripts/release.sh:4:3:cd dist',
    'scripts/release.sh:4:3: cd dist',
    'Dockerfile:3:1: instruction cannot be empty',
    'src/cart.go:3:1: missing return',
    // A Go file from gofmt -d, and a diff that no tool printed.
    'diff cart.go.orig cart.go', '--- cart.go.orig', '+++ cart.go',
    'diff a.sh.orig b.sh', '--- a.sh.orig', '+++ b.sh',
    'diff scripts/release.sh.orig scripts/release.sh'
  ].join('\n'));
  assert.deepEqual(report.findings.map(f => [f.rule, f.evidence]), [['generic-error', 'error: upload failed']]);
});

test('ShellCheck cannot hide an error from another Actions step', () => {
  const row = (step, line) => 'job\t' + step + '\t2027-01-01T00:00:00.0000000Z ' + line;
  const log = [row('A', 'In demo.sh line 1:'), row('B', 'src/a.ts(1,2): error TS2304: Cannot find name x.'),
    row('A', '^-- SC2086 (info): Double quote.')].join('\n');
  assert.deepEqual(scan(log).findings.map(f => [f.rule, f.locations[0].line]), [['type-error', 2]]);
});
