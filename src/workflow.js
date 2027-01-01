// A workflow, or the action.yml of an action: GitHub prints both with the same words.
const file = String.raw`[^\s():,]*(?:\.github/workflows/[^/():,]{1,200}|(?<![^/\s])action)\.ya?ml`;
const place = /\(Line: (\d+), Col: (\d+)\): /g;
const ownFile = new RegExp(`(?:^|[\\s,])(?:In )?(${file}) $`);
const called = /\bcalled workflow $/;
const prefixes = /^(?:##\[error\]\s*|Error: )+/;
// The first line of an annotation on the page of a run. The error itself follows.
const header = new RegExp(`^Invalid workflow file(?:: (${file})(?:#L(\\d+))?)?$`);
const notValid = /^The (?:workflow|template) is not valid\.(?: |$)/;
// gh workflow run, and the API it calls.
const dispatch = /^(?:could not create workflow dispatch event: )?HTTP 422: (?:[\w ]{1,80} - )?failed to parse workflow: /;
const yamlLine = /^You have an error in your yaml syntax on line (\d+)$/;
const yamlError = new RegExp(`^(${file}): \\(Line: (\\d+), Col: (\\d+), Idx: \\d+\\) - \\(Line: \\d+, Col: \\d+, Idx: \\d+\\):(?: (\\S.*))?$`);
// The runner adds these to an error that it printed already.
const repeated = new RegExp(`^(?:Failed to load ${file}|System\\.ArgumentException: Unexpected type '' encountered while reading 'action manifest root'\\.|The step failed and an error occurred when attempting to determine whether to continue on error\\.|##\\[debug\\].*TemplateValidationException: The template is not valid\\..*)$`);
const near = 5;

const trimEnd = text => {
  let stop = text.length;
  while (stop && (text[stop - 1] === ',' || text[stop - 1] === ' ')) stop--;
  return text.slice(0, stop);
};

// The errors on one line. GitHub puts several after each other, and the error of a reusable
// workflow has a second position inside its message.
function errorsIn(text, context) {
  const errors = [];
  let end = 0;
  for (const found of text.matchAll(place)) {
    const before = text.slice(Math.max(end, found.index - 400), found.index), own = ownFile.exec(before);
    const isNext = !before.trim() || before.endsWith(', ');
    if (own ? called.test(before.slice(0, before.length - own[0].length + 1)) : !isNext || context === undefined) {
      if (!errors.length) return [];
      continue;
    }
    if (errors.length) errors.at(-1).end = found.index - (own ? own[0].length : 0);
    else if (own ? own.index > 0 && before.slice(0, own.index).trim() : false) return [];
    end = found.index + found[0].length;
    errors.push({path: own ? own[1] : context || undefined, line: found[1], column: found[2], start: end, end: text.length});
  }
  return errors.map(({start, end: stop, ...error}) => ({...error,
    message: trimEnd(text.slice(start, stop).replace(/ \(https:\/\/[^\s()]+\)$/, ''))}));
}

// Reads the errors GitHub Actions gives for a workflow or an action file. Signatures have no
// position, so an error that only moved stays in a baseline.
export function workflowReader(all, {clean, stream, signatureFor, rules}) {
  const results = new Map(), latest = new Map(), open = new Map();
  const rule = rules.find(entry => entry.id === 'workflow-error');
  const finding = errors => {
    const path = errors[0].path;
    const at = (error, i) => [i && error.path === path ? '' : error.path, error.line, error.column].filter(Boolean).join(':');
    return {rule, code: null, path, evidence: errors.map((error, i) => `${at(error, i)} ${error.message}`.trim()).join('; '),
      signature: signatureFor(`${rule.id}:${path ?? ''}`, [...new Set(errors.map(error => error.message))].join('; '))};
  };
  const report = (i, prefix, errors) => {
    const item = finding(errors), last = latest.get(prefix);
    const headers = open.get(prefix);
    open.delete(prefix);
    // The runner prints an error of a template twice, the second time as "not valid".
    const target = last && last.item.evidence === item.evidence && i - last.index <= near ? last.item : item;
    results.set(i, target === item ? item : {duplicateOf: target});
    for (const index of headers?.lines ?? []) results.set(index, {duplicateOf: target});
    latest.set(prefix, {item: target, index: i});
  };
  const close = prefix => {
    const headers = open.get(prefix);
    open.delete(prefix);
    if (!headers?.path) return;
    const item = finding([{path: headers.path, line: headers.line, message: 'Invalid workflow file'}]);
    headers.lines.forEach((index, n) => results.set(index, n ? {duplicateOf: item} : item));
    latest.set(prefix, {item, index: headers.lines.at(-1)});
  };

  for (let i = 0; i < all.length; i++) {
    const cleaned = clean(all[i]);
    if (!/workflow|template|Line: |action\.ya?ml|yaml syntax|continue on error|manifest/.test(cleaned)) continue;
    const prefix = stream(all[i]), line = cleaned.replace(prefixes, '');
    if (open.has(prefix) && i - open.get(prefix).lines.at(-1) > near) close(prefix);
    const headed = header.exec(line);
    if (headed) {
      close(prefix);
      open.set(prefix, {lines: [i], path: headed[1], line: headed[2]});
      continue;
    }
    const headers = open.get(prefix), syntax = yamlLine.exec(line);
    if (syntax) {
      report(i, prefix, [{path: headers?.path, line: syntax[1], message: 'You have an error in your yaml syntax'}]);
      continue;
    }
    const yaml = yamlError.exec(line);
    if (yaml) {
      const next = !yaml[4] && i + 1 < all.length && stream(all[i + 1]) === prefix ? clean(all[i + 1]).replace(prefixes, '') : '';
      report(i, prefix, [{path: yaml[1], line: yaml[2], column: yaml[3], message: yaml[4] ?? (next || 'YAML syntax error')}]);
      if (next) results.set(i + 1, {duplicateOf: latest.get(prefix).item});
      continue;
    }
    const intro = notValid.exec(line) ?? dispatch.exec(line);
    // Without its own path an error belongs to the file named above it, if there is one.
    const errors = errorsIn(intro ? line.slice(intro[0].length) : line, intro || headers ? headers?.path ?? '' : undefined);
    if (errors.length) report(i, prefix, errors);
    else if (intro && !line.slice(intro[0].length).trim()) {
      if (headers) headers.lines.push(i);
      else open.set(prefix, {lines: [i]});
    } else if (repeated.test(line) && latest.has(prefix) && i - latest.get(prefix).index <= near) {
      results.set(i, {duplicateOf: latest.get(prefix).item});
    }
  }
  for (const prefix of [...open.keys()]) close(prefix);
  return results;
}
