const annotation = /^##\[(?:error|warning)\]\s*/;
const analyzeLoc = /^((?:[A-Za-z]:)?[^:\r\n]+\.dart):(\d+):(\d+)$/;
const analyzeCode = /^[a-z][a-z0-9_]*$/;
const compileLine = /^((?:[A-Za-z]:)?[^:\r\n]+\.dart):(\d+):(\d+): Error: (\S[^\r\n]*)$/;
const testStatus = /^\d{2}:\d{2}(?::\d{2})?\s+\+\d+(?:\s+~\d+)?(?: -\d+)?:\s+/;
const testFailureHeader = /^\d{2}:\d{2}(?::\d{2})?\s+\+\d+(?:\s+~\d+)?\s+-\d+:\s+(\S[^\r\n]*?)\s+\[E\]$/;
const testSummaryFailed = /^\d{2}:\d{2}(?::\d{2})?\s+\+\d+(?:\s+~\d+)?\s+-\d+:\s+Some tests failed\.$/;
const failedBlockHeader = /^FAILED:\s+(\S[^\r\n]*)$/;
const loadingHeader = /^loading ((?:[A-Za-z]:)?[^:\r\n]+\.dart)$/;
const filePrefixedTest = /^((?:[A-Za-z]:)?[^:\r\n]+\.dart)(?::\s+(\S[^\r\n]*)|\s+\(([^)\r\n]+)\))?$/;
const dartFrameSpace = /^((?:[A-Za-z]:)?[^\s:]+\.dart)\s+(\d+):(\d+)\b/;
const dartFrameColon = /(?:^|[\s(])(?:file:\/\/)?((?:\/?[A-Za-z]:)?[^\s:()]+\.dart):(\d+)(?::(\d+))?(?=[)\s]|$)/;
const packageFrame = /^(?:package:|dart:)/;
const stackFrameLine = /^(?:#\d+\s+|package:|dart:)/;
const testFile = /(?:^|\/)test\/|_test\.dart$/;
const broad = ['generic-error', 'test-failure'];

const normalize = path => path.replaceAll('\\', '/').replace(/^\/(?=[A-Za-z]:\/)/, '').replace(/^\.\//, '');
const validDartPath = path => Boolean(path) && !/^\s|\s$/.test(path) &&
  (!path.includes(' ') || /^(?:\/|[A-Za-z]:\/)/.test(path));
const testSignature = (ruleId, path, label) =>
  `${ruleId}:${JSON.stringify([path ?? '', label.replace(/\s+/g, ' ').toLowerCase()])}`;

function parseAnalyze(line, dartRule, signatureFor) {
  if (!line.includes('.dart:')) return;
  const sep = line.includes(' • ') ? ' • ' : line.includes(' - ') ? ' - ' : null;
  if (!sep) return;
  const first = line.indexOf(sep);
  const level = line.slice(0, first).trim();
  if (level !== 'error' && level !== 'warning' && level !== 'info') return;
  const last = line.lastIndexOf(sep);
  if (last <= first) return;
  const code = line.slice(last + sep.length);
  if (!analyzeCode.test(code)) return;
  const locSep = line.lastIndexOf(sep, last - 1);
  if (locSep <= first) return;
  const loc = analyzeLoc.exec(line.slice(locSep + sep.length, last));
  if (!loc) return;
  const message = line.slice(first + sep.length, locSep).trim();
  if (!message) return;
  if (level !== 'error') return {skip: true};
  const path = normalize(loc[1]);
  if (!validDartPath(path)) return;
  const detail = `${code}: ${message}`;
  return {
    rule: dartRule,
    code,
    path,
    evidence: `${path}:${loc[2]}:${loc[3]} ${detail}`,
    signature: signatureFor(`${dartRule.id}:${path}`, detail)
  };
}

function parseCompile(line, dartRule, signatureFor) {
  if (!line.includes('.dart:') || !line.includes(': Error: ')) return;
  const match = compileLine.exec(line);
  if (!match) return;
  const path = normalize(match[1]);
  if (!validDartPath(path)) return;
  const detail = match[4];
  return {
    rule: dartRule,
    code: null,
    path,
    evidence: `${path}:${match[2]}:${match[3]} ${detail}`,
    signature: signatureFor(`${dartRule.id}:${path}`, detail)
  };
}

function extractFrame(line) {
  if (!line.includes('.dart')) return;
  const spaced = dartFrameSpace.exec(line);
  if (spaced) {
    const path = normalize(spaced[1]);
    if (validDartPath(path)) return {path, line: spaced[2], col: spaced[3]};
  }
  const colon = dartFrameColon.exec(line);
  if (colon) {
    const path = normalize(colon[1]);
    if (validDartPath(path)) return {path, line: colon[2], col: colon[3]};
  }
}

function parseTestBlock(all, start, prefix, lineAt, stream, classify, dartRule, signatureFor) {
  let expected, actual, message, firstSite, testSite, compileFinding;
  const broadLines = [];
  for (let j = start + 1; j < Math.min(start + 35, all.length) && stream(all[j]) === prefix; j++) {
    const detail = lineAt(j);
    if (!detail) continue;
    if (testStatus.test(detail) || failedBlockHeader.test(detail) || /^Process completed with exit code\b/.test(detail)) break;
    const compiled = parseCompile(detail, dartRule, signatureFor);
    if (compiled) {
      compileFinding ??= compiled;
      continue;
    }
    const frame = extractFrame(detail);
    if (frame) {
      firstSite ??= frame;
      if (testFile.test(frame.path)) testSite ??= frame;
      continue;
    }
    if (packageFrame.test(detail) || stackFrameLine.test(detail)) continue;
    if (/^Failed to load "/i.test(detail)) {
      if (broad.includes(classify(detail).rule?.id)) broadLines.push(j);
      continue;
    }
    if (/^The following \S+ was thrown\b|^When the exception was thrown|^Which:/i.test(detail)) continue;

    if (!expected && detail.startsWith('Expected:')) {
      expected = detail;
      if (broad.includes(classify(detail).rule?.id)) broadLines.push(j);
      continue;
    }
    if (expected && !actual && detail.startsWith('Actual:')) {
      actual = detail;
      message = `${expected}, ${actual}`;
      if (broad.includes(classify(detail).rule?.id)) broadLines.push(j);
      continue;
    }
    if (!message) {
      message = detail;
      if (broad.includes(classify(detail).rule?.id)) broadLines.push(j);
    }
  }
  message ??= expected;
  return {site: testSite ?? firstSite, message, broadLines, compileFinding};
}

// Reads `dart analyze` / `flutter analyze` errors, Dart compiler errors (`flutter build` / `dart compile`),
// and `flutter test` / `dart test` failure blocks. Signatures omit line and column numbers so moved
// diagnostics and tests stay unchanged in baselines.
export function dartReader(all, {clean, stream, classify, signatureFor, rules}) {
  const results = new Map();
  const dartRule = rules.find(rule => rule.id === 'dart-compilation');
  const testRule = rules.find(rule => rule.id === 'test-failure');
  const lineAt = i => i >= 0 && i < all.length ? clean(all[i]).replace(annotation, '') : '';
  let currentStream, lastTestFinding;

  for (let i = 0; i < all.length; i++) {
    const prefix = stream(all[i]);
    if (prefix !== currentStream) {
      currentStream = prefix;
      lastTestFinding = undefined;
    }
    const line = lineAt(i);
    if (!line) continue;

    const analyzed = parseAnalyze(line, dartRule, signatureFor);
    if (analyzed) {
      if (!analyzed.skip) results.set(i, analyzed);
      continue;
    }

    const compiled = parseCompile(line, dartRule, signatureFor);
    if (compiled) {
      results.set(i, compiled);
      continue;
    }

    if (testSummaryFailed.test(line)) {
      if (lastTestFinding) results.set(i, {duplicateOf: lastTestFinding});
      continue;
    }

    const compact = line.endsWith('[E]') ? testFailureHeader.exec(line) : null;
    const failed = !compact && line.startsWith('FAILED:') ? failedBlockHeader.exec(line) : null;
    if (!compact && !failed) continue;

    const rawLabel = (compact ?? failed)[1].trim();
    const loading = compact ? loadingHeader.exec(rawLabel) : null;
    const prefixed = loading ? null : filePrefixedTest.exec(rawLabel);
    const headerPath = loading ? normalize(loading[1]) : prefixed ? normalize(prefixed[1]) : undefined;
    const validHeaderPath = headerPath && validDartPath(headerPath) ? headerPath : undefined;
    const block = parseTestBlock(all, i, prefix, lineAt, stream, classify, dartRule, signatureFor);

    // Require explicit Dart file evidence so unrelated `FAILED:` lines (e.g. Bazel/Ninja) are never matched.
    const path = validHeaderPath ?? block.site?.path;
    if (!path) continue;
    if (loading && block.compileFinding) {
      for (const index of block.broadLines) results.set(index, {duplicateOf: block.compileFinding});
      continue;
    }

    const name = loading
      ? `Failed to load ${path}`
      : (prefixed?.[2] ?? prefixed?.[3] ?? (validHeaderPath ? path : rawLabel));
    const detail = block.message ? `${name}: ${block.message}` : name;
    const place = block.site && block.site.path === path
      ? `${path}:${block.site.line}${block.site.col ? ':' + block.site.col : ''}`
      : path;
    const finding = {
      rule: testRule,
      code: null,
      path,
      evidence: `${place} ${detail}`,
      signature: testSignature(testRule.id, path, name)
    };
    results.set(i, finding);
    lastTestFinding = finding;
    for (const index of block.broadLines) results.set(index, {duplicateOf: finding});
  }
  return results;
}
