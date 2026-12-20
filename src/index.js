/**
 * JHP — PHP-style templates for JavaScript.
 *
 * Public entry point used by embedders and by the CLI/SAPI front-ends.
 *
 *   import { runRequest, createRuntime, Config } from 'jhp';
 *
 *   const response = await runRequest(config, {
 *     sapi: 'cli',
 *     scriptFilename: 'index.jhp',
 *   });
 *   process.stdout.write(response.body);
 */

export { JHP_VERSION, JHP_VERSION_ID, JHP_MAJOR_VERSION, JHP_MINOR_VERSION, JHP_RELEASE_VERSION } from './version.js';

export { Runtime } from './runtime/runtime.js';
export { SessionManager } from './runtime/session.js';
export { parseMultipart } from './runtime/upload.js';
export * as values from './runtime/values.js';
export { installStandardLibrary } from './runtime/functions/index.js';

export { compileSource, compileInline, TemplateCache, defaultCache, resolveTemplatePath } from './compiler/compiler.js';
export { tokenize } from './compiler/lexer.js';
export { rewriteStatements } from './compiler/rewrite.js';

export { Config, parseIni, findIniFile, DEFAULT_INI } from './config/ini.js';

export { createRuntime, runRequest, renderError, logError, errorPageHtml } from './sapi/engine.js';
export { runCli } from './sapi/cli.js';
export { startServer } from './sapi/server.js';
export { startFpm } from './sapi/fastcgi/fpm.js';
export { ExtensionManager, loadExtensions } from './ext/loader.js';

export {
  JhpError,
  JhpParseError,
  JhpFatalError,
  JhpExit,
  JhpResponseSent,
  formatErrorText,
  formatErrorHtml,
  buildSnippet,
} from './errors.js';
