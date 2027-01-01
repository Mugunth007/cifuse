const annotation = /^##\[(?:error|warning)\]\s*/;
const header = /^In (\S.*) line (\d+):$/;
// "^------^ SC2086 (info): message" below the quoted line, or "^-- SC2086 …" for a short span.
const caret = /^\^-+\^? (SC\d{4}) \((?:error|warning|info|style)\): (\S.*)$/;
const wiki = /^https:\/\/www\.shellcheck\.net\/wiki\/SC\d{4} -- /;
const position = /^((?:[A-Za-z]:)?[^:\r\n]+):(\d+):(\d+): (\S.*)$/;
// The gcc format, which is also what the usual GitHub Action prints.
const gcc = /^(?:error|warning|note): (\S.*) \[(SC\d{4})\]$/;
// shfmt prints a syntax error without "error:", so its phrases have to identify it.
const syntaxError = /^(?:reached .+ without |unclosed here-document |unexpected `|expected `|not a valid |invalid )|(?:^| )(?:must (?:be|end|follow|consist)|can only|cannot|is not a valid) |not allowed in heredoc words$|; tried parsing as /;

const normalize = path => path.replaceAll('\\', '/').replace(/^\.\//, '');
const hasExtension = path => /\.(?:sh|bash|bats|ksh|mksh|zsh)$/i.test(path);
// shfmt also finds scripts without an extension, by their shebang.
const isScript = path => hasExtension(path) || !/[^\\/]\.[^\\/]*$/.test(path);

// The detail identifies the finding in a baseline together with the path, so it has no position.
function problem(code, path, place, message) {
  const detail = `${code}: ${message}`;
  return {code, path, detail, evidence: `${place} ${detail}`};
}

// The index of the last line of the diff whose hunks start at `index`. The hunk header says how many
// lines of the old and the new file follow; only the untrimmed text tells them apart.
function diffEnd(all, index, text, same) {
  while (same(index)) {
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(text(all[index] ?? ''));
    if (!hunk) return index - 1;
    let before = +(hunk[1] ?? 1), after = +(hunk[2] ?? 1);
    for (index++; index < all.length && (before > 0 || after > 0); index++) {
      if (!same(index)) return index - 1;
      const mark = text(all[index])[0] ?? ' ';
      if (!' +-\\'.includes(mark)) return index - 1;
      if (mark === ' ' || mark === '-') before--;
      if (mark === ' ' || mark === '+') after--;
    }
  }
  return index - 1;
}

// Reads ShellCheck's default and gcc output and what shfmt prints with -d or for a syntax error.
// Call the returned function for every line of one log, in order. ShellCheck exits with 1 for
// every severity it prints: "info" and "style" stop a job too, so none is left out.
export function shellReader(all, {clean, text, stream}) {
  const at = index => clean(all[index] ?? '').replace(annotation, '');
  let prefix, block, part, quoted = -1;
  return (cleanLine, index) => {
    const current = stream(all[index]);
    if (current !== prefix) {
      prefix = current;
      part = undefined;
      quoted = -1;
    }
    const same = i => i < all.length && stream(all[i]) === prefix;
    if (index <= quoted) return {skip: true};
    const line = cleanLine.replace(annotation, '');
    const head = header.exec(line);
    // Only the carets two lines below make this a ShellCheck report.
    if (head && same(index + 1) && same(index + 2) && caret.test(at(index + 2))) {
      block = {path: normalize(head[1]), line: head[2]};
      part = 'source';
      return {skip: true};
    }
    // The quoted line of the script and the suggested fix are not output of the job.
    if (part === 'source') {
      part = 'carets';
      return {skip: true};
    }
    if (part === 'carets') {
      const row = caret.exec(line);
      if (row) return problem(row[1], block.path, `${block.path}:${block.line}`, row[2]);
      if (line === 'Did you mean:') part = 'fix';
      else if (line) part = undefined;
    } else if (part === 'fix') {
      if (line) return {skip: true};
      part = undefined;
    }
    if (wiki.test(line)) return {skip: true};

    const place = position.exec(line);
    if (place) {
      const path = normalize(place[1]), row = gcc.exec(place[4]), where = `${path}:${place[2]}:${place[3]}`;
      if (row) return problem(row[2], path, where, row[1]);
      if (isScript(path) && syntaxError.test(place[4]) && (hasExtension(path) || place[4].includes('`'))) {
        return problem('shfmt', path, where, place[4]);
      }
      return;
    }
    if (line.startsWith('diff ') && same(index + 1) && same(index + 2)) {
      const name = /^\+\+\+ (\S.*)$/.exec(at(index + 2))?.[1];
      if (name && isScript(name) && line === `diff ${name}.orig ${name}` && at(index + 1) === `--- ${name}.orig`) {
        quoted = diffEnd(all, index + 3, text, same);
        return problem('shfmt', normalize(name), normalize(name), 'the file is not formatted');
      }
    }
  };
}
