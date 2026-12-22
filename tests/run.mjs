/**
 * Dependency-free test runner.
 *
 *   node tests/run.mjs            # everything
 *   node tests/run.mjs compiler   # only groups matching "compiler"
 *
 * The suite covers the compiler, the runtime, the standard library, the
 * extension loader, the CLI, the built-in HTTP server and the FastCGI (FPM)
 * SAPI, so `npm test` is a real smoke test of the whole project.
 */

import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

import { compileSource, compileInline } from '../src/compiler/compiler.js';
import { rewriteStatements } from '../src/compiler/rewrite.js';
import { Config, findIniFile } from '../src/config/ini.js';
import { runRequest } from '../src/sapi/engine.js';
import { fastcgiRequest } from './helpers/fcgi-client.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'bin', 'jhp');
const FPM = path.join(ROOT, 'bin', 'jhp-fpm');
const INI = path.join(ROOT, 'jhp.ini');

/* Native extensions are compiled per platform; without the binary the cases
 * that exercise them are reported as skipped instead of failing. */
const APCU_BINARY = ['jhp_apcu.node', 'jhp_apcu.dll']
  .map((file) => path.join(ROOT, 'ext', 'apcu', file))
  .find((file) => fs.existsSync(file));
const APCU_SKIP = APCU_BINARY ? false : 'ext/apcu jhp_apcu not built (npm run build:ext)';

/* `build/entries/embed.mjs` is a source file, but the record it exercises is
 * what `node build/bundle.mjs` emits into the same directory; without a bundle
 * the two embed cases report a skip instead of an ERR_MODULE_NOT_FOUND. */
const EMBED_ENTRY = path.join(ROOT, 'build', 'entries', 'embed.mjs');
const EMBED_SKIP = fs.existsSync(EMBED_ENTRY) ? false : 'build/entries/embed.mjs missing (run node build/bundle.mjs)';

const filter = process.argv[2] || '';
const tests = [];
let passed = 0;
let failed = 0;
let skipped = 0;

function test(name, fn, options = {}) {
  tests.push({ name, fn: async () => fn(), skip: options.skip || false });
}

function group(name) {
  /* groups are just naming sugar for the filter */
  return (suffix) => (filter ? `${name} ${suffix}`.includes(filter) : true);
}

function config(overrides = {}) {
  const cfg = new Config(findIniFile(INI));
  cfg.set('display_errors', 'On');
  for (const [key, value] of Object.entries(overrides)) cfg.set(key, value);
  return cfg;
}

function tmpFile(name, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jhp-test-'));
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return file;
}

async function render(source, env = {}, cfg = config()) {
  const file = tmpFile('inline.jhp', source);
  return runRequest(cfg, { sapi: 'cli', scriptFilename: file, ...env });
}

function cli(args, options = {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { cwd: ROOT, ...options }, (error, stdout, stderr) => {
      resolve({ code: error ? error.code || 1 : 0, stdout, stderr });
    });
  });
}

async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  await once(server, 'close');
  return port;
}

/* ---------------------------------------------------------------------- embed */

test('embed: init() and handle() render a request without a host process', async () => {
  const embed = await import('../build/entries/embed.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jhp-embed-'));
  fs.writeFileSync(path.join(root, 'index.jhp'), '<h1>Hello, <?js= $_GET.name js?></h1>');

  const info = JSON.parse(embed.init(JSON.stringify({ root })));
  assert.equal(info.root, root);

  const out = JSON.parse(
    await embed.handle(
      JSON.stringify({
        method: 'GET',
        uri: '/index.jhp?name=Embed',
        query: 'name=Embed',
        scriptFilename: path.join(root, 'index.jhp'),
        scriptName: '/index.jhp',
        serverSoftware: 'frankenjhp/0.1.0',
      }),
    ),
  );
  assert.equal(out.status, 200);
  assert.match(Buffer.from(out.body, 'base64').toString('utf8'), /Hello, Embed/);
  assert.match(out.headers, /X-Powered-By: JHP\//);
}, { skip: EMBED_SKIP });

test('embed: init() is idempotent and reports the engine version', async () => {
  const embed = await import('../build/entries/embed.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jhp-embed-'));
  fs.writeFileSync(path.join(root, 'index.jhp'), 'ok');
  const first = JSON.parse(embed.init(JSON.stringify({ root })));
  const second = JSON.parse(embed.init(JSON.stringify({ root })));
  assert.deepEqual(second, first);
  assert.match(first.version, /^\d+\.\d+\.\d+$/);
  assert.equal(typeof first.versionId, 'number');
}, { skip: EMBED_SKIP });

/* ------------------------------------------------------------------ compiler */

test('compiler: renders text, code and echo tags', async () => {
  const { response } = await render('A<?js $x = 1 + 1; js?>B<?js= $x js?>C');
  // The old assertion compared `response.body` with itself, so it could never
  // fail; this one pins the exact rendering.
  assert.equal(response.body, 'AB2C');
});

test('compiler: eats a single newline after the closing tag', async () => {
  const { response } = await render('one\n<?js $a = 1; js?>\ntwo');
  assert.equal(response.body, 'one\ntwo');
});

test('compiler: echo statement is rewritten to output', async () => {
  const { response } = await render('<?js\n  echo "x", 1 + 1;\njs?>');
  assert.equal(response.body, 'x2');
});

test('compiler: rewrite keeps strings and comments intact', () => {
  assert.equal(rewriteStatements('$s = "echo a"; // echo b'), '$s = "echo a"; // echo b');
  assert.equal(rewriteStatements('echo $a;'), '__jhp.echo( $a);');
});

test('compiler: reports syntax errors with template line numbers', async () => {
  const file = tmpFile('bad.jhp', 'line1\nline2\n<?js\n $a = ;\njs?>');
  const { error, response } = await runRequest(config(), { sapi: 'cli', scriptFilename: file });
  assert.ok(error, 'expected a parse error');
  assert.equal(error.name, 'JhpParseError');
  assert.equal(error.line, 4);
  assert.ok([255, 500].includes(response.statusCode), `unexpected status ${response.statusCode}`);
});

test('compiler: awaits are supported through the async wrapper', async () => {
  const { response } = await render('<?js\n  $v = await Promise.resolve(41);\n  echo $v + 1;\njs?>');
  assert.equal(response.body, '42');
});

/* ------------------------------------------------------------------- runtime */

test('runtime: superglobals are populated from the request', async () => {
  const { response } = await render(
    '<?js echo $_GET.a + "/" + $_SERVER.REQUEST_METHOD; js?>',
    { queryString: 'a=7', method: 'POST', headers: { 'content-type': 'text/plain' }, body: Buffer.from('') },
  );
  assert.equal(response.body, '7/POST');
});

test('runtime: query arrays follow PHP semantics', async () => {
  const { response } = await render('<?js= json_encode($_GET) js?>', { queryString: 'a=1&a=2&b[]=x&c[d]=y' });
  assert.deepEqual(JSON.parse(response.body), { a: ['1', '2'], b: ['x'], c: { d: 'y' } });
});

test('runtime: includes share variables', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jhp-inc-'));
  fs.writeFileSync(path.join(dir, 'main.jhp'), '<?js $who = "Ada"; include("part.jhp"); js?>');
  fs.writeFileSync(path.join(dir, 'part.jhp'), '<?js= "hi " + $who js?>');
  const { response } = await runRequest(config(), {
    sapi: 'cli',
    scriptFilename: path.join(dir, 'main.jhp'),
    documentRoot: dir,
  });
  assert.equal(response.body, 'hi Ada');
});

test('runtime: every request gets its own realm (globals do not leak)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jhp-realm-'));
  const file = path.join(dir, 'leak.jhp');
  fs.writeFileSync(
    file,
    '<?js globalThis.counter = (globalThis.counter || 0) + 1; globalThis.seen = globalThis.seen || []; globalThis.seen.push(1); ?><?js= globalThis.counter + ":" + globalThis.seen.length ?>',
  );
  const env = { sapi: 'cli', scriptFilename: file, documentRoot: dir };
  const bodies = [];
  for (let i = 0; i < 3; i++) {
    const { response } = await runRequest(config(), env);
    bodies.push(response.body);
  }
  // A shared realm would render 1:1, 2:2, 3:3 — the PHP contract is 1:1 every time.
  assert.deepEqual(bodies, ['1:1', '1:1', '1:1']);
});

test('runtime: a global set by one request is gone in the next', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jhp-realm2-'));
  fs.writeFileSync(path.join(dir, 'setter.jhp'), '<?js globalThis.marker = "set"; js?>');
  fs.writeFileSync(path.join(dir, 'reader.jhp'), '<?js= typeof globalThis.marker ?>');
  const base = { sapi: 'cli', documentRoot: dir };
  await runRequest(config(), { ...base, scriptFilename: path.join(dir, 'setter.jhp') });
  const { response } = await runRequest(config(), { ...base, scriptFilename: path.join(dir, 'reader.jhp') });
  assert.equal(response.body, 'undefined');
});

test('runtime: output buffering helpers work', async () => {
  const { response } = await render('<?js\n ob_start();\n echo "inner";\n $b = ob_get_clean();\n echo "[" + $b + "]";\njs?>');
  assert.equal(response.body, '[inner]');
});

test('runtime: headers and status codes reach the response', async () => {
  const { response } = await render('<?js\n http_response_code(404);\n header("X-Test: 1");\n echo "gone";\njs?>');
  assert.equal(response.statusCode, 404);
  assert.ok(response.headers.some((h) => h.name.toLowerCase() === 'x-test' && h.value === '1'));
});

test('runtime: uncaught errors surface as fatal errors', async () => {
  const { response } = await runRequest(config({ display_errors: 'Off' }), {
    sapi: 'cli',
    scriptFilename: tmpFile('boom.jhp', '<?js throw new Error("boom"); js?>'),
  });
  assert.equal(response.statusCode, 500);
});

/* --------------------------------------------------------- standard library */

test('stdlib: arrays, strings, json, sprintf, date', async () => {
  const { response } = await render(`<?js
    $a = [3, 1, 2];
    sort($a);
    echo implode(",", $a), "|";
    echo array_sum($a), "|";
    echo json_encode({ name: "Ada", tags: ["php", "js"] }), "|";
    echo sprintf("%s/%05.1f", "x", 2.5), "|";
    echo str_pad("7", 3, "0", STR_PAD_LEFT), "|";
    echo date("Y-m-d", 0);
  js?>`, {}, config({ 'date.timezone': 'Asia/Shanghai' }));
  assert.equal(response.body, '1,2,3|6|{"name":"Ada","tags":["php","js"]}|x/002.5|007|1970-01-01');
});

test('stdlib: print_r matches PHP layout', async () => {
  const { response } = await render('<?js print_r({ a: 1, b: { c: 2 } }); js?>');
  assert.equal(response.body, 'Array\n(\n    [a] => 1\n    [b] => Array\n        (\n            [c] => 2\n        )\n\n)');
});

test('stdlib: http_build_query uses PHP encoding', async () => {
  const { response } = await render('<?js= http_build_query({ a: 1, b: [2, 3] }) js?>');
  assert.equal(response.body, 'a=1&b%5B0%5D=2&b%5B1%5D=3');
});

test('stdlib: md5/sha1 match known digests', async () => {
  const { response } = await render('<?js= md5("abc") + " " + sha1("abc") js?>');
  assert.equal(response.body, '900150983cd24fb0d6963f7d28e17f72 a9993e364706816aba3e25717850c26c9cd0d89d');
});

/* ---------------------------------------------------------------- extensions */

test('ext: mb_* from the str extension', async () => {
  const { response } = await render('<?js= mb_strlen("JHP 扩展") + "/" + mb_substr("JHP 扩展", 0, 3) js?>');
  assert.equal(response.body, '6/JHP');
});

test('ext: hash() from the crypto extension', async () => {
  const { response } = await render('<?js= hash("sha256", "abc") js?>');
  assert.equal(response.body, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('ext: native apcu module is loaded and callable', async () => {
  const { response } = await render('<?js= apcu_version() js?>');
  assert.match(response.body, /^jhp-apcu\//);
}, { skip: APCU_SKIP });

test('ext: apcu stores and fetches across requests in one process', async () => {
  const first = await render('<?js apcu_store("hits", (apcu_fetch("hits") || 0) + 1); echo apcu_fetch("hits"); js?>');
  assert.equal(first.response.body, '1');
  const second = await render('<?js apcu_store("hits", (apcu_fetch("hits") || 0) + 1); echo apcu_fetch("hits"); js?>');
  assert.equal(second.response.body, '2');

  const cached = await render('<?js apcu_store("obj", { a: [1, 2] }, 60); echo json_encode(apcu_fetch("obj")); js?>');
  assert.equal(cached.response.body, '{"a":[1,2]}');

  const cleared = await render('<?js apcu_clear(); echo apcu_count(); js?>');
  assert.equal(cleared.response.body, '0');
}, { skip: APCU_SKIP });

test('ext: extension list is reported', async () => {
  const { response } = await render('<?js= get_loaded_extensions().join(",") js?>');
  const expected = APCU_BINARY ? ['standard', 'crypto', 'str', 'apcu'] : ['standard', 'crypto', 'str'];
  for (const name of expected) {
    assert.ok(response.body.split(',').includes(name), `missing ${name}`);
  }
});

/* ---------------------------------------------------------------------- CLI */

test('cli: -v prints the version', async () => {
  const { stdout } = await cli(['-v']);
  assert.match(stdout, /^JHP \d+\.\d+\.\d+/);
});

test('cli: -V is accepted as version too', async () => {
  const { code, stdout } = await cli(['-V']);
  assert.equal(code, 0);
  assert.match(stdout, /^JHP \d+\.\d+\.\d+/);
});

test('cli: -i prints phpinfo-style core values', async () => {
  const { code, stdout } = await cli(['-i']);
  assert.equal(code, 0);
  assert.match(stdout, /JHP Version => \d+\.\d+\.\d+/);
  assert.match(stdout, /Server API \(SAPI\) => cli/);
  assert.match(stdout, /^Configuration$/m);
  assert.match(stdout, /^Extensions$/m);
});

test('runtime: jhpinfo() is text in the CLI, tables under a web SAPI', async () => {
  const text = await render('<?js jhpinfo(INFO_GENERAL); js?>');
  assert.match(text.response.body, /JHP Version => /);

  const html = await render('<?js jhpinfo("modules"); js?>', { sapi: 'fpm' });
  assert.match(html.response.body, /<table>/);
  assert.match(html.response.body, /standard/);
});

test('runtime: phpinfo() is an alias, INFO_* are constants', async () => {
  const { response } = await render('<?js echo INFO_MODULES, ":", INFO_ALL; js?>');
  assert.equal(response.body, '8:31');
  const alias = await render('<?js phpinfo(INFO_LICENSE); js?>');
  assert.match(alias.response.body, /MIT License/);
});

test('files: fopen/fgets/fputcsv round trip', async () => {
  const file = path.join(os.tmpdir(), `jhp-stream-${process.pid}-${Date.now()}.csv`).replace(/\\/g, '/');
  const { response } = await render(`<?js
$h = fopen("${file}", "w");
fputcsv($h, ["a", "b,c"]);
fputcsv($h, [1, 2]);
fclose($h);
$r = fopen("${file}", "r");
echo is_resource($r) ? "res:" : "nores:";
echo implode("|", fgetcsv($r)), ";", implode("|", fgetcsv($r)), ";", feof($r) ? "eof" : "more";
fclose($r);
echo file_exists("${file}") ? ":exists" : ":missing";
unlink("${file}");
js?>`);
  assert.equal(response.body, 'res:a|b,c;1|2;eof:exists');
});

test('files: stream_get_contents reads a w+ stream from the start', async () => {
  const file = path.join(os.tmpdir(), `jhp-rw-${process.pid}-${Date.now()}.txt`).replace(/\\/g, '/');
  const { response } = await render(`<?js
$h = fopen("${file}", "w+");
fwrite($h, "hello");
fseek($h, 0);
echo stream_get_contents($h), ":", ftell($h);
fclose($h);
unlink("${file}");
js?>`);
  assert.equal(response.body, 'hello:5');
});

test('arrays: sort family reorders in place', async () => {
  const { response } = await render(`<?js
$a = [3, 1, 2];
sort($a);
echo implode(",", $a);
rsort($a);
echo ":", implode(",", $a);
$b = { z: 1, a: 2 };
ksort($b);
echo ":", implode(",", array_keys($b));
asort($b);
echo ":", implode(",", array_values($b));
$c = ["10", "9", "2"];
sort($c, SORT_STRING);
echo ":", implode(",", $c);
js?>`);
  assert.equal(response.body, '1,2,3:3,2,1:a,z:1,2:10,2,9');
});

test('strings: chr/ord/str_word_count/vsprintf', async () => {
  const { response } = await render(
    '<?js echo chr(65), ord("A"), ":", str_word_count("hello big world"), ":", implode(",", str_word_count("hi there", 1)), ":", vsprintf("%s=%d", ["a", 7]); js?>',
  );
  assert.equal(response.body, 'A65:3:hi,there:a=7');
});

test('mbstring: mb_convert_encoding decodes GBK, mb_strwidth counts wide chars', async () => {
  const { response } = await render(
    '<?js $gbk = chr(0xd6) + chr(0xd0) + chr(0xce) + chr(0xc4); echo mb_convert_encoding($gbk, "UTF-8", "GBK"), ":", mb_strwidth("中文ab"); js?>',
  );
  assert.equal(response.body, '中文:6');
});

test('serialize: round trips PHP wire format', async () => {
  const { response } = await render(
    '<?js $b = serialize({ a: 1, t: ["x"] }); echo $b, "|", json_encode(unserialize($b)), "|", serialize("中文"), "|", unserialize("i:7;"); js?>',
  );
  assert.equal(response.body, 'a:2:{s:1:"a";i:1;s:1:"t";a:1:{i:0;s:1:"x";}}|{"a":1,"t":["x"]}|s:6:"中文";|7');
});

test('strings: soundex matches the PHP manual examples', async () => {
  const { response } = await render(
    '<?js echo soundex("Robert"), " ", soundex("Tymczak"), " ", soundex("Ashcraft"); js?>',
  );
  assert.equal(response.body, 'R163 T522 A261');
});

test('strings: sscanf parses typed fields', async () => {
  const { response } = await render(
    '<?js echo json_encode(sscanf("age: 42 name: Ada", "age: %d name: %s")); js?>',
  );
  assert.equal(response.body, '[42,"Ada"]');
});

test('math: pi()', async () => {
  const { response } = await render('<?js echo pi(); js?>');
  assert.match(response.body, /^3\.14159/);
});

test('cli: -l accepts valid templates', async () => {
  const { code, stdout } = await cli(['-l', 'examples/www/index.jhp']);
  assert.equal(code, 0);
  assert.match(stdout, /No syntax errors detected/);
});

test('syntax: bare ?> closes a block', async () => {
  const { response } = await render("<?js= 'Hello ' + 'JHP'?><p><?js echo 'A'; ?></p>");
  assert.equal(response.body, 'Hello JHP<p>A</p>');
});

test('syntax: ?> inside a string does not close the block', async () => {
  const { response } = await render("<?js echo 'a?>b'; js?>");
  assert.equal(response.body, 'a?>b');
});

test('cli: -r accepts a whole template with tags', async () => {
  const { code, stdout } = await cli(['-r', "<?js= 'Hello ' + 'JHP'?>"]);
  assert.equal(code, 0);
  assert.equal(stdout, 'Hello JHP');
});

test('cli: -r runs inline code', async () => {
  const { stdout } = await cli(['-r', 'echo 6 * 7;']);
  assert.equal(stdout.trim(), '42');
});

test('cli: runs a script and exits with its status', async () => {
  const file = tmpFile('exit.jhp', '<?js echo "done"; exit(3); js?>');
  const { code, stdout } = await cli([file]);
  assert.equal(stdout, 'done');
  assert.equal(code, 3);
});

test('cli: syntax errors exit with 255', async () => {
  const file = tmpFile('broken.jhp', '<?js $a = ; js?>');
  const { code, stderr } = await cli([file]);
  assert.equal(code, 255);
  assert.match(stderr, /Parse error/);
});

/* --------------------------------------------------------- built-in server */

test('server: serves templates, static files and 404s', async () => {
  const port = await freePort();
  const child = spawn(process.execPath, [CLI, '-S', `127.0.0.1:${port}`, '-t', 'examples/www'], {
    cwd: ROOT,
    stdio: 'ignore',
  });
  try {
    await waitForPort(port);
    const home = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(home.status, 200);
    assert.match(await home.text(), /JHP 示例站点/);

    const css = await fetch(`http://127.0.0.1:${port}/style.css`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type'), /text\/css/);

    const missing = await fetch(`http://127.0.0.1:${port}/nope.jhp`);
    assert.equal(missing.status, 404);
  } finally {
    child.kill();
  }
});

/* ----------------------------------------------------------------- FastCGI */

test('fpm: answers a FastCGI request', async () => {
  const port = await freePort();
  const child = spawn(process.execPath, [FPM, '-l', `127.0.0.1:${port}`, '-c', INI, '-q'], {
    cwd: ROOT,
    stdio: 'ignore',
  });
  try {
    await waitForPort(port);
    const script = path.join(ROOT, 'examples', 'www', 'index.jhp');
    const res = await fastcgiRequest({
      host: '127.0.0.1',
      port,
      params: {
        REQUEST_METHOD: 'GET',
        SCRIPT_FILENAME: script,
        SCRIPT_NAME: '/index.jhp',
        DOCUMENT_ROOT: path.dirname(script),
        QUERY_STRING: 'x=1',
        REQUEST_URI: '/index.jhp?x=1',
        SERVER_PROTOCOL: 'HTTP/1.1',
      },
    });
    assert.equal(res.status, 200);
    assert.match(res.body, /JHP 示例站点/);
    assert.match(res.headerMap['x-powered-by'] || '', /JHP\//);
  } finally {
    child.kill();
  }
});

test('fpm: POST bodies reach $_POST', async () => {
  const port = await freePort();
  const child = spawn(process.execPath, [FPM, '-l', `127.0.0.1:${port}`, '-c', INI, '-q'], {
    cwd: ROOT,
    stdio: 'ignore',
  });
  try {
    await waitForPort(port);
    const script = tmpFile('post.jhp', '<?js= json_encode($_POST) js?>');
    const body = Buffer.from('name=Ada&tags[]=x&tags[]=y');
    const res = await fastcgiRequest({
      host: '127.0.0.1',
      port,
      params: {
        REQUEST_METHOD: 'POST',
        SCRIPT_FILENAME: script,
        SCRIPT_NAME: '/post.jhp',
        CONTENT_TYPE: 'application/x-www-form-urlencoded',
        CONTENT_LENGTH: String(body.length),
        REQUEST_URI: '/post.jhp',
      },
      body,
    });
    assert.deepEqual(JSON.parse(res.body), { name: 'Ada', tags: ['x', 'y'] });
  } finally {
    child.kill();
  }
});

/* ---------------------------------------------------------------- utilities */

async function waitForPort(port, timeout = 5000) {
  const started = Date.now();
  for (;;) {
    const ok = await new Promise((resolve) => {
      const socket = net.connect(port, '127.0.0.1');
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', () => resolve(false));
    });
    if (ok) return;
    if (Date.now() - started > timeout) throw new Error(`port ${port} did not open`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/* ------------------------------------------------------- regression guards */

test('runtime: header() refuses CRLF injection', async () => {
  const { response } = await render(
    '<?js header("Location: /next?u=a" + String.fromCharCode(13, 10) + "X-Injected: 1"); echo "ok"; js?>',
    { sapi: 'http' },
  );
  // display_errors is on, so the warning is part of the body: assert it is the
  // only thing besides the echoed payload.
  assert.match(response.body, /Header may not contain more than a single header/);
  assert.match(response.body, /ok$/);
  const names = response.headers.map((h) => h.name.toLowerCase());
  assert.ok(!names.includes('x-injected'), 'injected header leaked into the response');
  assert.ok(!names.includes('location'), 'a multi-line Location value must be dropped');
});

test('runtime: putenv() does not leak into later requests', async () => {
  const first = await render('<?js putenv("JHP_TEST_LEAK=1"); echo getenv("JHP_TEST_LEAK"); js?>');
  assert.equal(first.response.body, '1');
  assert.equal(process.env.JHP_TEST_LEAK, undefined, 'process.env must stay untouched');
  const second = await render('<?js var_export(getenv("JHP_TEST_LEAK")); js?>');
  assert.match(second.response.body, /false/);
});

test('runtime: is_numeric follows the PHP 8 literal rules', async () => {
  const { response } = await render(
    '<?js= json_encode([is_numeric("0x1A"), is_numeric(" 42 "), is_numeric("1.5e3"), is_numeric("1_000"), is_numeric(".5")]) js?>',
  );
  assert.deepEqual(JSON.parse(response.body), [false, true, true, false, true]);
});

test('pcre: preg_replace honors the limit', async () => {
  const { response } = await render('<?js= preg_replace("/a/", "x", "aaa", 2) js?>');
  assert.equal(response.body, 'xxa');
});

test('pcre: preg_match supports PREG_OFFSET_CAPTURE with byte offsets', async () => {
  const { response } = await render(
    '<?js $m = []; preg_match("/(\\\\d+)/", "\u4e2d\u658712", $m, PREG_OFFSET_CAPTURE); echo json_encode($m[0]); js?>',
  );
  assert.deepEqual(JSON.parse(response.body), ['12', 6]);
});

test('pcre: an invalid pattern warns instead of throwing', async () => {
  const { response, error } = await render('<?js var_export(preg_match("/[/", "x", $m)); js?>');
  assert.equal(error, null);
  assert.match(response.body, /false/);
});

test('pcre: preg_split keeps the tail in the last element', async () => {
  const { response } = await render('<?js= json_encode(preg_split("/,/", "a,b,c", 2)) js?>');
  assert.deepEqual(JSON.parse(response.body), ['a', 'b,c']);
});

test('serialize: unserialize() reads PHP object payloads', async () => {
  const { response } = await render('<?js= json_encode(unserialize("O:3:\\"Foo\\":1:{s:1:\\"a\\";i:7;}")) js?>');
  assert.deepEqual(JSON.parse(response.body), { a: 7 });
});

test('strings: base64_decode strict mode and hex2bin reject malformed input', async () => {
  // display_errors is off so the warnings hex2bin() raises stay out of the body.
  const { response } = await render(
    '<?js= json_encode([base64_decode("!!", true), hex2bin("abc"), hex2bin("zz"), base64_decode("aGVsbG8=", true)]) js?>',
    {},
    config({ display_errors: 'Off' }),
  );
  assert.deepEqual(JSON.parse(response.body), [false, false, false, 'hello']);
});

test('session: the session lock is released after writing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jhp-sess-'));
  const cfg = config({ 'session.save_path': dir });
  const first = await runRequest(cfg, { sapi: 'cli', scriptFilename: tmpFile('s.jhp', '<?js session_start(); $_SESSION.a = 1; js?>') });
  assert.equal(first.response.statusCode, 200);
  const lock = path.join(dir, `sess_${first.runtime.session_id()}.lock`);
  assert.equal(fs.existsSync(lock), false, 'the lock file must be removed when the request ends');

  const id = first.runtime.session_id();
  const second = await runRequest(cfg, {
    sapi: 'cli',
    scriptFilename: tmpFile('s2.jhp', '<?js session_start(); echo $_SESSION.a; js?>'),
    cookies: { JHPSESSID: id },
  });
  assert.equal(second.response.body, '1');
});

test('fpm: an oversized body is rejected with 413', async () => {
  const port = await freePort();
  const child = spawn(process.execPath, [FPM, '-l', `127.0.0.1:${port}`, '-c', INI, '-q', '-d', 'post_max_size=1024'], {
    cwd: ROOT,
    stdio: 'ignore',
  });
  try {
    await waitForPort(port);
    const script = tmpFile('post.jhp', '<?js= strlen($_POST.body ?? "") js?>');
    const body = Buffer.alloc(8192, 0x61);
    const res = await fastcgiRequest({
      host: '127.0.0.1',
      port,
      params: {
        REQUEST_METHOD: 'POST',
        SCRIPT_FILENAME: script,
        SCRIPT_NAME: '/post.jhp',
        CONTENT_TYPE: 'application/x-www-form-urlencoded',
        CONTENT_LENGTH: String(body.length),
        REQUEST_URI: '/post.jhp',
      },
      body,
    });
    assert.equal(res.status, 413);
  } finally {
    child.kill();
  }
});

/* ------------------------------------------------------------------- runner */

const selected = filter ? tests.filter((t) => t.name.includes(filter)) : tests;

for (const { name, fn, skip } of selected) {
  const started = Date.now();
  if (skip) {
    skipped++;
    console.log(`  skip ${name} (${skip})`);
    continue;
  }
  try {
    await fn();
    passed++;
    console.log(`  ok   ${name} (${Date.now() - started}ms)`);
  } catch (error) {
    failed++;
    console.log(`  FAIL ${name}`);
    console.log(String(error && error.stack ? error.stack : error).split('\n').slice(0, 6).map((l) => `       ${l}`).join('\n'));
  }
}

console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped, ${selected.length} total`);
process.exit(failed ? 1 : 0);
