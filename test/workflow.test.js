import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {analyze, signature} from '../src/engine.js';

// The fixtures follow the errors quoted in public bug reports, with invented repositories.
const fixture = name => readFileSync(new URL(`./fixtures/${name}.txt`, import.meta.url), 'utf8');
const scan = (text, options) => analyze([{name: 'build.log', text}], options);
const rules = text => scan(text).errorGroups.map(g => g.rule);
const evidence = text => scan(text).findings.map(f => f.evidence);

test('annotations from the page of a run get their workflow file and every position', () => {
  const report = scan(fixture('github-workflow-errors'));
  assert.deepEqual(report.errorGroups.map(g => [g.rule, g.count]), [['workflow-error', 5]]);
  assert.deepEqual(report.findings.map(f => f.evidence), [
    ".github/workflows/deploy.yml:59:13 Unrecognized named-value: 'secrets'. Located at position 1 within expression: secrets.DEPLOY_KEY != ''; " +
      "75:13 Unrecognized named-value: 'secrets'. Located at position 1 within expression: secrets.DEPLOY_KEY != ''",
    ".github/workflows/login.yml:34:13 Unrecognized named-value: 'secrets'. Located at position 1 within expression: secrets.LOGIN != ''; 41:19 Unexpected value 'true'",
    ".github/workflows/release.yml:63:3 Error calling workflow 'acme/tools/.github/workflows/publish.yaml@v2'. The nested job 'build' is requesting 'packages: write', but is only allowed 'packages: read'.",
    '.github/workflows/module.yml:20:11 Error from called workflow acme/tools/.github/workflows/call-module.yml@v0 (Line: 87, Col: 14): Exceeded max expression length 21000',
    '.github/workflows/milestone.yml:100 You have an error in your yaml syntax'
  ]);
  assert.deepEqual(report.errorGroups[0].files.map(f => f.path),
    ['deploy', 'login', 'release', 'module', 'milestone'].map(name => `.github/workflows/${name}.yml`));
});

test('an error the runner repeats is counted once', () => {
  const report = scan(fixture('github-runner-template-errors'));
  assert.deepEqual(report.errorGroups.map(g => [g.rule, g.count]), [['workflow-error', 5]]);
  assert.deepEqual(report.errorGroups[0].files.map(f => f.path), ['.github/workflows/test.yml',
    '.github/workflows/integration.yml', 'acme/setup-tool/v1/action.yml', 'acme/lint-tool/main/action.yml']);
  assert.match(report.findings.at(-1).evidence, /action\.yml:34:16 While parsing a block mapping, did not find expected key\.$/);
});

test('the same error in two jobs is counted for both', () => {
  const line = "##[error]The template is not valid. .github/workflows/ci.yml (Line: 9, Col: 7): Unexpected value ''";
  const log = ['linux', 'windows'].map(job => `${job}\tSet up job\t2027-01-01T10:00:00.0000000Z ${line}`).join('\n');
  assert.equal(scan(log).errorGroups[0].count, 2);
});

test('the answer to gh workflow run is read without the address after it', () => {
  assert.deepEqual(evidence("could not create workflow dispatch event: HTTP 422: failed to parse workflow: (Line: 3, Col: 3): Unexpected value 'star' (https://api.github.com/repos/acme/shop/actions/workflows/1/dispatches)"),
    ["3:3 Unexpected value 'star'"]);
  assert.deepEqual(rules("HTTP 422: Invalid Argument - failed to parse workflow: (Line: 3, Col: 3): Unexpected value 'star'"), ['workflow-error']);
});

test('a file named invalid is reported when its error does not follow', () => {
  const annotation = 'Invalid workflow file: .github/workflows/ci.yml#L12';
  assert.deepEqual(evidence(annotation), ['.github/workflows/ci.yml:12 Invalid workflow file']);
  assert.deepEqual(evidence(annotation + '\nbuild\n'.repeat(6) + '(Line: 3, Col: 3): Unexpected value'),
    ['.github/workflows/ci.yml:12 Invalid workflow file']);
  // The error of another step or job is not the one that is missing.
  assert.deepEqual(evidence(`a\tx\t2027-01-01T10:00:00.0000000Z ${annotation}\nb\tx\t2027-01-01T10:00:00.0000000Z (Line: 3, Col: 3): Unexpected value 'x'`),
    ['.github/workflows/ci.yml:12 Invalid workflow file']);
});

test('an error that moved stays in the baseline, and another one in the file does not', () => {
  const at = (line, value) => `The workflow is not valid. .github/workflows/ci.yml (Line: ${line}, Col: 5): Unexpected value '${value}'`;
  const baseline = scan(at(5, 'colour'));
  assert.equal(scan(at(50, 'colour'), {baseline}).summary.new, 0);
  assert.equal(scan(at(5, 'size'), {baseline}).summary.new, 1);
  assert.equal(scan(at(5, 'colour').replace('ci.yml', 'cd.yml'), {baseline}).summary.new, 1);
});

test('a baseline from before this rule still matches', () => {
  const line = "##[error]The template is not valid. .github/workflows/ci.yml (Line: 9, Col: 7): Unexpected value ''";
  assert.equal(scan(line, {baseline: {schemaVersion: 1, findings: [{signature: signature('generic-error', line)}]}}).summary.new, 0);
});

test('other files and prose with the same words keep their own rule or none', () => {
  for (const line of [
    "(Line: 3, Col: 3): Unexpected value 'x'",
    'Updated .github/workflows/ci.yml (Line: 3, Col: 3): see the notes',
    'Linting .github/workflows/ci.yml',
    'The template is rendered once.',
    'Read .github/workflows/transaction.yml'
  ]) assert.deepEqual(rules(line), [], line);
  for (const line of [
    "##[error]/azure-pipelines.yml (Line: 8, Col: 10): Unexpected value 'True'",
    "##[error]config/transaction.yml (Line: 8, Col: 10): Unexpected value 'True'",
    'Error: The template is not valid.',
    'Error: Failed to load acme/tool/v1/action.yml'
  ]) assert.ok(!rules(line).includes('workflow-error'), line);
});
