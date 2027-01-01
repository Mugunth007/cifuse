import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {analyze, signature} from '../src/engine.js';

// zig-*.txt is the output of Zig 0.13, 0.15 and 0.17 for one small project, with other paths.
const fixture = name => readFileSync(new URL(`./fixtures/${name}.txt`, import.meta.url), 'utf8');
const scan = (text, options) => analyze([{name:'build.log', text}], options);
const groups = report => report.errorGroups.map(g => [g.rule, g.count, g.files.map(f => f.path)]);
const evidence = report => report.findings.map(f => f.evidence);
const versions = ['zig-0.13', 'zig-0.15', 'zig-0.17'];

test('compiler errors and failed tests are read from every Zig version', () => {
  for (const name of versions) {
    const report = scan(fixture(name));
    assert.deepEqual(evidence(report), [
      "src/price.zig:2:20 use of undeclared identifier 'unit'",
      "src/main.zig:5:23 expected type 'u8', found '*const [5:0]u8'",
      '/work/shop/src/cart.zig:8:5 cart.test.adds two prices: expected 3, found 4 (TestExpectedEqual)',
      '/work/shop/src/cart.zig:13:5 cart.test.reads the cart: error: retrying (CartMissing)',
      '/work/shop/src/cart.zig:4:5 cart.test.adds two prices: TestUnexpectedResult',
      '/work/shop/src/cart.zig:11:52 cart.test.picks a price: panic: index out of bounds: index 2, len 2'
    ], name);
    // zig build test and zig test print each failure in their own way and give the same finding.
    assert.deepEqual(groups(report), [
      ['zig-compilation', 2, ['src/price.zig', 'src/main.zig']],
      ['test-failure', 8, ['/work/shop/src/cart.zig']]
    ], name);
  }
});

test('the summary of a run is not another failure, but it is kept when nothing else was read', () => {
  const lines = ['error: 2 compilation errors', 'error: the following command failed with 2 compilation errors:',
    'error: the following build command failed with exit code 1:', 'error: the following build command exited with code 1:'];
  const error = "src/main.zig:5:23: error: expected type 'u8', found 'bool'";
  assert.equal(scan([error, ...lines].join('\n')).findings.length, 1);
  for (const line of lines) assert.equal(scan(line).findings.length, 1, line);
});

test('a crash is never taken for the summary of another failure', () => {
  const report = scan([
    "error: 'cart.test.adds two prices' failed: expected 3, found 4",
    "error: while executing test 'cart.test.picks a price', the following command terminated with signal 11 (expected exited with code 0):"
  ].join('\n'));
  assert.deepEqual(evidence(report), ['cart.test.adds two prices: expected 3, found 4',
    'cart.test.picks a price: terminated with signal 11']);
});

test('the output of a passing Zig test is not its failure', () => {
  const report = scan(['1/2 cart.test.retries...error: retrying', 'OK', '2/2 cart.test.starts empty...OK', 'All 2 tests passed.'].join('\n'));
  assert.deepEqual(groups(report), []);
});

test('Nim compiler errors are grouped with their file', () => {
  const report = scan(fixture('nim-failures'));
  assert.deepEqual(groups(report), [['nim-compilation', 4, ['/work/shop/src/cart.nim', '/work/shop/src/price.nim']]]);
  // The expression tells two mismatches in one file apart.
  assert.deepEqual(evidence(report), [
    "/work/shop/src/cart.nim:12:10 undeclared identifier: 'discount'",
    '/work/shop/src/cart.nim:18:3 type mismatch: add(items, "two")',
    '/work/shop/src/cart.nim:21:3 type mismatch: remove(items, 1)',
    `/work/shop/src/price.nim:2:12 type mismatch: got 'string' for '"4"' but expected 'int'`
  ]);
});

test('GitHub log columns and error prefixes do not change the findings', () => {
  for (const name of [...versions, 'nim-failures']) {
    const wrapped = fixture(name).split('\n').map(line => (/^error: |: error: | Error: /.test(line) ? '##[error]' : '') + line)
      .map(line => `test\tBuild\t2026-12-26T10:00:00.0000000Z ${line}`).join('\n');
    assert.deepEqual(evidence(scan(wrapped)), evidence(scan(fixture(name))), name);
  }
});

test('Windows paths are read, and an error that only moved stays in the baseline', () => {
  const at = (line, file = 'src\\main.zig') => `D:\\a\\shop\\${file}:${line}:9: error: unused local constant`;
  const baseline = scan(at(5));
  assert.equal(baseline.errorGroups[0].files[0].path, 'D:/a/shop/src/main.zig');
  assert.equal(scan(at(50), {baseline}).summary.new, 0);
  assert.equal(scan(at(5, 'src\\cart.zig'), {baseline}).summary.new, 1);
  const nim = line => `D:\\a\\shop\\cart.nim(${line}, 3) Error: undeclared identifier: 'x'`;
  assert.equal(scan(nim(40), {baseline: scan(nim(4))}).summary.new, 0);
});

test('a baseline from before these rules still matches', () => {
  // Those lines were generic errors. Only the signature is compared.
  const line = "src/main.zig:5:23: error: expected type 'u8', found 'bool'";
  const baseline = {schemaVersion: 1, findings: [{signature: signature('generic-error', line)}]};
  assert.equal(scan(line, {baseline}).summary.new, 0);
});

test('look-alike lines keep their own rule or none', () => {
  assert.deepEqual(groups(scan([
    "src/main.zig:5:23: note: parameter type declared here",
    'src/cart.nim(3, 5) Warning: imported and not used: \'os\' [UnusedImport]',
    'src/cart.nim(3, 5) Hint: \'x\' is declared but not used [XDeclaredButNotUsed]',
    '1/3 Downloading packages...',
    'Read errors in src/main.zig:5:23 for details'
  ].join('\n'))), []);
  assert.deepEqual(groups(scan([
    'src/app.c:3:5: error: expected expression',
    "error: 'discount' undeclared (first use in this function)",
    "error: 'shop' failed: see above"
  ].join('\n'))).map(g => g[0]), ['cpp-compilation', 'generic-error']);
});
