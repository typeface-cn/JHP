/**
 * Installs the JHP standard library into a runtime.
 *
 * Every function defined here is reachable from templates as a bare identifier,
 * e.g. `<?js= htmlspecialchars($name) js?>`.
 */

import { toStr, toArray } from '../values.js';
import { varDump } from './output.js';

import { install as installStrings } from './strings.js';
import { install as installArrays } from './arrays.js';
import { install as installTypes } from './types.js';
import { install as installFiles } from './files.js';
import { install as installDateTime } from './datetime.js';
import { install as installJson } from './json.js';
import { install as installPcre } from './pcre.js';
import { install as installMath } from './math.js';
import { install as installHttp } from './http.js';
import { install as installSession } from './session.js';
import { install as installMisc } from './misc.js';

export function installStandardLibrary(rt) {
  installStrings(rt);
  installArrays(rt);
  installTypes(rt);
  installFiles(rt);
  installDateTime(rt);
  installJson(rt);
  installPcre(rt);
  installMath(rt);
  installHttp(rt);
  installSession(rt);
  installMisc(rt);

  const def = (name, fn) => rt.define(name, fn);

  def('echo', (...values) => rt.echo(...values));
  def('print', (value) => {
    rt.write(toStr(value));
    return 1;
  });
  def('var_dump', (...values) => {
    for (const value of values) rt.write(varDump(value));
    return null;
  });

  // Template inclusion, PHP semantics: they share the request variable frame.
  def('include', (file) => rt.include(file, { required: false }));
  def('include_once', (file) => rt.include(file, { required: false, once: true }));
  def('require', (file) => rt.include(file, { required: true }));
  def('require_once', (file) => rt.include(file, { required: true, once: true }));
  def('includeAsync', (file) => rt.includeAsync(file, { required: false }));
  def('requireAsync', (file) => rt.includeAsync(file, { required: true }));
  def('render', (file, data = {}) => rt.render(file, data));

  def('template_exists', (file) => Boolean(rt.resolvePath(file)));

  // `printf` lives in strings.js but needs to be able to write to the runtime;
  // the definition there already closes over `rt`.

  def('json_pretty', (value) => rt.functions.get('json_encode')(value, 128));
  def('dump', (...values) => {
    for (const value of values) rt.write(varDump(value));
    return null;
  });
  def('dd', (...values) => {
    for (const value of values) rt.write(varDump(value));
    rt.functions.get('die')(0);
  });
  def('array_dump', (value) => rt.functions.get('print_r')(value));
  def('count_all', (value) => toArray(value).length);

  // ---- output buffering -------------------------------------------------
  def('ob_start', (callback = null) => rt.ob_start(callback));
  def('ob_get_level', () => rt.ob_get_level());
  def('ob_get_contents', () => rt.ob_get_contents());
  def('ob_get_clean', () => rt.ob_get_clean());
  def('ob_end_clean', () => rt.ob_end_clean());
  def('ob_end_flush', () => rt.ob_end_flush());
  def('ob_flush', () => rt.ob_flush());
  def('ob_clean', () => rt.ob_clean());
  def('ob_get_flush', () => rt.ob_get_flush());
  def('ob_get_length', () => {
    const contents = rt.ob_get_contents();
    return contents === null ? false : contents.length;
  });
  def('flush', () => rt.flush());

  // ---- response headers -------------------------------------------------
  def('header', (line, replace = true, code = 0) => rt.header(line, replace, code));
  def('header_remove', (name = null) => rt.header_remove(name));
  def('headers_list', () => rt.headers_list());
  def('headers_sent', () => rt.headers_sent());
  def('http_response_code', (code = null) => rt.http_response_code(code));
  def('setcookie', (...args) => rt.setcookie(...args));
  def('setrawcookie', (...args) => rt.setcookie(...args));

  // ---- misc runtime introspection ---------------------------------------
  def('error_reporting', (level = null) => rt.error_reporting(level));
  def('ini_get', (name) => rt.ini_get(name));
  def('ini_set', (name, value) => rt.ini_set(name, value));
  def('php_sapi_name', () => rt.sapi);
  def('connection_aborted', () => 0);
  def('connection_status', () => 0);
  def('ignore_user_abort', () => 0);
  def('usleep', (microseconds) => {
    const until = Date.now() + Number(microseconds) / 1000;
    while (Date.now() < until) {
      /* busy wait: templates are synchronous by design */
    }
    return null;
  });
}
