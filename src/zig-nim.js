const annotation = /^##\[error\]\s*/;
const zigError = /^((?:[A-Za-z]:)?[^\s:]+\.(?:zig|zon)):(\d+):(\d+): error: (\S.*)$/;
const nimError = /^((?:[A-Za-z]:)?[^\s:()]+\.nims?)\((\d+), (\d+)\) Error: (\S.*)$/;
const nimExpression = /^Expression: (\S.*)$/;

// Zig names a test after its file: "cart.test.adds two prices", or "cart.test_0" without a name.
const testName = /^[\w.]+\.(?:decl)?test(?:_\d+$|\.)/;
// "1/3 cart.test.adds two prices...FAIL (TestExpectedEqual)" from zig test. What the test prints
// comes before FAIL, which is then on a line of its own.
const numbered = /^\d+\/\d+ (.+?)\.\.\.(.*)$/;
const verdict = /^(?:OK|SKIP|FAIL \((\w+)\))$/;
// "error: 'cart.test.adds two prices' failed: expected 3, found 4" from zig build test. Since Zig
// 0.16 the message is on the next line, and a crash has "exited with code 3 with stderr".
const named = /^error: '(.+)' ((?:failed|exited|terminated|crashed|timed out)\b[^:']*):(?: (\S.*))?$/;
// Before, the panic came first, and this line only names the test.
const crashed = /^error: while executing test '(.+)', the following command ([^:(]*[^:(\s])(?: \(expected [^()]*\))?:$/;
const panic = /^thread \d+ panic: (\S.*)$/;
const frame = /^(?:((?:[A-Za-z]:)?[^\s:]+\.zig):(\d+)(?::(\d+))?|\?\?\?:\?:\?): 0x[\da-f]+ in /;
const returned = /\breturn error\.(\w+)\b/;
// These lines only repeat that something else failed. Zig prints the tree of its steps first.
const wrapper = /^(?:error: (?:\d+ compilation errors?|the following (?:build |test )?command (?:failed|exited)\b.*:|while executing test '.+', the following test command failed:)$|Build Summary: |failed command: )/;
const tree = /^[+└├]\S* .+ \d+ pass, \d+ fail\b.* \(\d+ total\)$/;
const total = /^(?:\d+ passed; \d+ skipped; \d+ failed\.|All \d+ tests passed\.)/;
const library = /(?:^|\/)lib\/(?:zig\/)?(?:std|compiler)\//;
const broad = ['generic-error', 'test-failure'];

const normalize = value => value.replaceAll('\\', '/').replace(/^\.\//, '');
const match = (pattern, line) => {
  const found = pattern.exec(line);
  return found && testName.test(found[1]) ? found : null;
};
const position = (path, line, column) => path + ':' + line + (column ? ':' + column : '');

// Reads Zig compiler errors and failed tests, and Nim compiler errors. Signatures have no position,
// so an error that only moved stays in a baseline.
export function zigNimReader(all, {clean, stream, classify, signatureFor, rules}) {
  const results = new Map(), latest = new Map(), panics = new Map(), trees = new Map();
  const ruleFor = id => rules.find(rule => rule.id === id);
  const zigRule = ruleFor('zig-compilation'), nimRule = ruleFor('nim-compilation'), testRule = ruleFor('test-failure');
  const lineAt = i => clean(all[i]).replace(annotation, '');
  const finding = (rule, path, place, detail) => ({rule, code: null, path,
    evidence: (place ? place + ' ' : '') + detail, signature: signatureFor(`${rule.id}:${path ?? ''}`, detail)});

  // The message, the returned error and the first place outside the standard library of the test at
  // `start`. `text` is what follows the name of the test on its line.
  function readTest(start, prefix, text) {
    const found = {lines: []};
    let frames = 0;
    for (let j = start; j < Math.min(start + 80, all.length) && stream(all[j]) === prefix; j++) {
      const line = j === start ? text : lineAt(j);
      const stopped = panic.exec(line);
      if (j > start && (match(named, line) || match(crashed, line) || match(numbered, line) || wrapper.test(line) ||
        total.test(line) || zigError.test(line) || (stopped && found.panic))) break;
      const result = verdict.exec(line);
      if (result && !result[1]) {
        found.passed = true;
        break;
      }
      if (result) {
        if (j > start) found.lines.push(j);
        found.error = result[1];
        continue;
      }
      const at = frame.exec(line);
      if (at) {
        frames++;
        if (at[1] && !found.path && !library.test(normalize(at[1]))) {
          found.path = normalize(at[1]);
          found.place = position(found.path, at[2], at[3]);
        }
        if (frames === 1 && !found.error) found.error = returned.exec(lineAt(Math.min(j + 1, all.length - 1)))?.[1];
        continue;
      }
      if (stopped) {
        found.panic = true;
        found.message = 'panic: ' + stopped[1];
      } else if (!frames && !found.message && /[^\s^~]/.test(line)) found.message = line;
      if (j > start && broad.includes(classify(line).rule?.id)) found.lines.push(j);
    }
    return found;
  }

  for (let i = 0; i < all.length; i++) {
    const line = lineAt(i), prefix = stream(all[i]);
    const report = (item, lines = []) => {
      results.set(i, item);
      latest.set(prefix, item);
      for (const index of [...lines, ...trees.get(prefix) ?? []]) results.set(index, {duplicateOf: item});
      trees.delete(prefix);
    };
    const zig = zigError.exec(line), nim = zig ? null : nimError.exec(line);
    if (zig || nim) {
      const [, file, row, column, text] = zig ?? nim, path = normalize(file);
      // Nim 2 prints the expression of a type mismatch below it.
      const expression = nim && text === 'type mismatch' && i + 1 < all.length && stream(all[i + 1]) === prefix && nimExpression.exec(lineAt(i + 1));
      const item = finding(zig ? zigRule : nimRule, path, position(path, row, column), expression ? `${text}: ${expression[1]}` : text);
      if (zig) report(item); else results.set(i, item);
      continue;
    }
    if (results.has(i)) continue;
    const test = match(named, line) ?? match(numbered, line);
    if (test) {
      const inline = test.length > 3;
      const found = readTest(i, prefix, (inline ? test[3] : test[2]) ?? '');
      const crash = inline && test[2] !== 'failed' ? test[2].replace(/ with stderr$/, '') : undefined;
      // A passing test prints its output in the same place.
      if (!inline && (found.passed || !found.error && !found.panic)) continue;
      const reason = found.message && found.error ? `${found.message} (${found.error})` : found.message ?? found.error ?? crash;
      report(finding(testRule, found.path, found.place, test[1] + (reason ? ': ' + reason : '')), found.lines);
      continue;
    }
    if (panic.test(line)) panics.set(prefix, readTest(i, prefix, line));
    if (tree.test(line)) trees.set(prefix, [...trees.get(prefix) ?? [], i].slice(-50));
    const crash = match(crashed, line);
    if (crash) {
      const found = panics.get(prefix);
      panics.delete(prefix);
      report(finding(testRule, found?.path, found?.place, `${crash[1]}: ${found?.message ?? crash[2]}`));
    } else if (wrapper.test(line) && latest.has(prefix)) results.set(i, {duplicateOf: latest.get(prefix)});
  }
  return results;
}
