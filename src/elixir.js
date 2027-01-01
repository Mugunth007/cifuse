const annotation = /^##\[error\]\s*/;
const compileLine = /^\*\* \((CompileError|SyntaxError|TokenMissingError|MismatchedDelimiterError)\) ((?:[A-Za-z]:)?[^\s:]+\.exs?)(?::(\d+)(?::(\d+))?)?:? (\S.*)$/;
const header = /^\d+\) ((?:test|doctest|property) .+ \([A-Z][\w.]*\))$/;
const location = /^((?:[A-Za-z]:)?[^\s:]+\.exs?):(\d+)$/;
const exception = /^\*\* \(([A-Z][\w.]*)\) (\S.*)$/;
const ending = /^(?:Finished in |\d+ (?:doctests?|properties|tests?), \d+ failures?\b|Randomized with seed \d+)/;
const normalize = value => value.replaceAll('\\', '/').replace(/^\.\//, '');
const broad = ['generic-error', 'test-failure'];

// Reads Mix compile errors and ExUnit failures. Signatures omit line numbers so moved tests stay in baselines.
export function elixirReader(all, {clean, stream, classify, signatureFor, rules}) {
  const results = new Map();
  const compileRule = rules.find(rule => rule.id === 'elixir-compile-error');
  const testRule = rules.find(rule => rule.id === 'test-failure');
  const lineAt = i => i >= 0 && i < all.length ? clean(all[i]).replace(annotation, '') : '';
  for (let i = 0; i < all.length; i++) {
    const raw = lineAt(i);
    const build = compileLine.exec(raw);
    if (build) {
      const path = normalize(build[2]), place = path + (build[3] ? ':' + build[3] + (build[4] ? ':' + build[4] : '') : '');
      const detail = `${build[1]}: ${build[5]}`;
      results.set(i, {rule: compileRule, code: null, path,
        evidence: `${place} ${detail}`, signature: signatureFor(`${compileRule.id}:${path}`, detail)});
      continue;
    }
    const name = header.exec(raw);
    const place = name && location.exec(lineAt(i + 1));
    if (!place) continue;
    const prefix = stream(all[i]);
    let message, messageIndex;
    const extras = [];
    for (let j = i + 2; j < Math.min(i + 22, all.length) && stream(all[j]) === prefix; j++) {
      const detail = lineAt(j);
      if (header.test(detail) || ending.test(detail) || /^stacktrace:$/.test(detail)) break;
      const thrown = exception.exec(detail);
      const text = thrown ? `(${thrown[1]}) ${thrown[2]}` : detail;
      if (/^code:/.test(text) && broad.includes(classify(text).rule?.id)) extras.push(j);
      if (!message && text && !/^(?:code|left|right|doctest|arguments?):/.test(text)) { message = text; messageIndex = j; }
    }
    const path = normalize(place[1]), detail = name[1] + (message ? ': ' + message : '');
    const finding = {rule: testRule, code: null, path,
      evidence: `${path}:${place[2]} ${detail}`, signature: signatureFor(`${testRule.id}:${path}`, detail)};
    results.set(i, finding);
    if (messageIndex !== undefined && broad.includes(classify(message).rule?.id)) extras.push(messageIndex);
    for (const index of extras) results.set(index, {duplicateOf: finding});
  }
  return results;
}
