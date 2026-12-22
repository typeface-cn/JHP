/**
 * Rewrites the handful of PHP statements that are not valid JavaScript.
 *
 *   echo "Hello ", $name;   ->  __jhp.echo("Hello ", $name);
 *   print $name;            ->  __jhp.echo($name);
 *
 * The scanner understands strings, template literals, comments and regular
 * expressions, so the word `echo` inside them is never rewritten. The rewrite
 * happens character for character (no newline is added or removed), which keeps
 * the template line map exact.
 */

const BOUNDARY = new Set(['', ';', '{', '}', ':', '\n']);

/** Keywords whose `(…)` may be followed by a single statement: `if (x) echo 1;` */
const CONTROL_KEYWORDS = new Set(['if', 'elseif', 'for', 'while', 'switch', 'catch', 'with']);

function isIdentStart(ch) {
  return /[A-Za-z_$]/.test(ch);
}

function isIdentPart(ch) {
  return /[A-Za-z0-9_$]/.test(ch);
}

function regexAllowedAfter(prev) {
  if (prev === '') return true;
  return /[=(,:;[!&|?{}+\-*%~^<>]/.test(prev);
}

export function rewriteStatements(code) {
  let out = '';
  let i = 0;
  const n = code.length;
  let prevSig = '';
  let echoDepth = -1; // >= 0 while inside a rewritten echo/print statement
  let lastWord = '';
  /** One entry per open `(`: true when it belongs to a control keyword. */
  const parens = [];
  let controlParenClosed = false;

  while (i < n) {
    const ch = code[i];
    const next = code[i + 1];

    // Line comment
    if (ch === '/' && next === '/') {
      let j = code.indexOf('\n', i);
      if (j === -1) j = n;
      out += code.slice(i, j);
      i = j;
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      let j = code.indexOf('*/', i + 2);
      j = j === -1 ? n : j + 2;
      out += code.slice(i, j);
      i = j;
      continue;
    }

    // Strings
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < n) {
        if (code[j] === '\\') j += 2;
        else if (code[j] === ch) {
          j++;
          break;
        } else j++;
      }
      out += code.slice(i, j);
      if (echoDepth < 0) prevSig = ch;
      i = j;
      continue;
    }

    // Template literal
    if (ch === '`') {
      let j = i + 1;
      while (j < n) {
        if (code[j] === '\\') j += 2;
        else if (code[j] === '`') {
          j++;
          break;
        } else j++;
      }
      out += code.slice(i, j);
      if (echoDepth < 0) prevSig = '`';
      i = j;
      continue;
    }

    // Regex literal
    if (ch === '/' && regexAllowedAfter(prevSig) && echoDepth < 0) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < n) {
        const c = code[j];
        if (c === '\\') j += 2;
        else if (c === '[') {
          inClass = true;
          j++;
        } else if (c === ']') {
          inClass = false;
          j++;
        } else if (c === '/' && !inClass) {
          j++;
          closed = true;
          break;
        } else if (c === '\n') break;
        else j++;
      }
      if (closed) {
        while (j < n && /[a-z]/i.test(code[j])) j++;
        out += code.slice(i, j);
        prevSig = '/';
        i = j;
        continue;
      }
    }

    // Identifiers / keywords
    if (isIdentStart(ch)) {
      let j = i + 1;
      while (j < n && isIdentPart(code[j])) j++;
      const word = code.slice(i, j);

      const afterBlockKeyword = lastWord === 'else' || lastWord === 'do' || controlParenClosed;
      if (echoDepth < 0 && (word === 'echo' || word === 'print') && (BOUNDARY.has(prevSig) || afterBlockKeyword)) {
        out += '__jhp.echo(';
        echoDepth = 0;
        controlParenClosed = false;
        i = j;
        continue;
      }

      out += word;
      lastWord = word;
      prevSig = word[word.length - 1];
      controlParenClosed = false;
      i = j;
      continue;
    }

    if (echoDepth < 0) {
      if (ch === '(') {
        parens.push(CONTROL_KEYWORDS.has(lastWord));
        controlParenClosed = false;
      } else if (ch === ')') {
        controlParenClosed = parens.pop() === true;
      }
    }

    if (echoDepth >= 0) {
      if (ch === '(' || ch === '[' || ch === '{') {
        echoDepth++;
      } else if (ch === ')' || ch === ']' || ch === '}') {
        if (echoDepth > 0) echoDepth--;
      } else if (ch === ';' && echoDepth === 0) {
        out += ');';
        echoDepth = -1;
        prevSig = ';';
        i++;
        continue;
      }
    }

    out += ch;
    if (!/\s/.test(ch)) prevSig = ch;
    else if (ch === '\n' && echoDepth < 0) prevSig = '\n';
    i++;
  }

  // A template may end right after the expression (`echo $x js?>`).
  if (echoDepth >= 0) out += ')';
  return out;
}

export default rewriteStatements;
