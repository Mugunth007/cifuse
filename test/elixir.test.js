import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {analyze} from '../src/engine.js';

const scan = (text, options) => analyze([{name: 'mix.log', text}], options);
const fixture = readFileSync(new URL('./fixtures/elixir-failures.txt', import.meta.url), 'utf8');
const compile = report => report.findings.filter(f => f.rule === 'elixir-compile-error');
const exunit = report => report.findings.filter(f => f.rule === 'test-failure');

test('groups Mix compile errors and ExUnit failures with file and line', () => {
  const report = scan(fixture);
  assert.deepEqual(compile(report).map(f => f.count), [1, 1]);
  assert.match(compile(report)[0].evidence, /^lib\/shop\/cart\.ex:12 CompileError: undefined function discount\/1/);
  assert.match(compile(report)[1].evidence, /^lib\/shop\/order\.ex:7:12 SyntaxError: unexpected token/);
  assert.equal(exunit(report).length, 3);
  assert.match(exunit(report)[0].evidence, /^test\/shop\/cart_test\.exs:12 test adds items \(Shop\.CartTest\): Assertion with == failed/);
  assert.match(exunit(report)[2].evidence, /test\/shop\/order_test\.exs:30 .*ArgumentError\) invalid quantity/);
  const group = report.errorGroups.find(g => g.rule === 'test-failure');
  assert.deepEqual(group.files.map(f => f.path), ['test/shop/cart_test.exs', 'test/shop/order_test.exs']);
});

test('reports missing terminators and localizes the title', () => {
  const report = scan('** (TokenMissingError) lib/shop/cart.ex:30:1: missing terminator: end (for "do" starting at line 1)', {lang: 'pt-BR'});
  assert.equal(compile(report).length, 1);
  assert.equal(compile(report)[0].title, 'Erro de compilação Elixir');
});

test('does not report non-Elixir logs or lookalike text', () => {
  const elixir = report => report.findings.filter(f => f.rule === 'elixir-compile-error' || /\.exs?:/.test(f.evidence));
  assert.equal(elixir(scan('** (CompileError) lib/app.rb:3: wrong language')).length, 0);
  assert.equal(elixir(scan('We saw a ** (CompileError) lib/a.ex:3: quoted in prose')).length, 0);
  assert.equal(elixir(scan('  1) test adds items (CartTest)\n     Some unrelated text\n\nAll good')).length, 0);
  assert.equal(elixir(scan('1) Shop\\Tests\\CartTest::testTotal\n3 tests, 0 failures')).length, 0);
  assert.equal(scan('Compiling 3 files (.ex)\nGenerated shop app\n3 tests, 0 failures').summary.groups, 0);
});

test('ExUnit signatures ignore moved lines', () => {
  const log = n => `  1) test adds (CartTest)\n     test/cart_test.exs:${n}\n     Assertion with == failed\n`;
  assert.equal(scan(log(5)).findings[0].signature, scan(log(50)).findings[0].signature);
});
