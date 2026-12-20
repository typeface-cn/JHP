# 变更记录

## 0.1.7

Windows 发行形态改为 PHP 式拆分（不再是一个 SAPI 一份运行时）：

- 新增共享运行时 `jhp8ts.dll`（Node 以 `--shared` 构建的 `libnode.dll`，
  用 `dumpbin /exports` 重建导入库），对应 PHP 的 `php7.dll`。
- 五个前端 exe 由同一份 `native/frontend/jhp_frontend.cpp` 编出：
  `jhp.exe`（CLI + 内置服务器）、`jhp-win.exe`（无控制台）、
  `jhp-cgi.exe`（CGI）、`jhpdbg.exe`（inspector）、`jhp-fpm.exe`（FastCGI）。
- 引擎打成单文件 `jhp-runtime.cjs`，按 `JHP_SAPI` 分发到各 SAPI。
- Apache 模块改名 `jhp8apache2_4.dll`，新增 `JHPEmbedded On|Off`：
  On 时在 httpd 进程内起引擎线程（mod_php 式），Off 时仍是 FastCGI 客户端。
- 新增 CGI SAPI（`runCgi` / `runCgiCli`）与调试 SAPI（`runDbg`）。
- 原生扩展改为 `ext/apcu`，Windows 产物为 `ext/apcu/jhp_apcu.dll`；
  加载器支持 `.node` 缺失时回退 `.dll`，并按绝对路径缓存 addon（缓存跨请求存活）。
- 扩展加载失败改为 stderr 一行 `JHP Warning:  Unable to load extension ...`，
  不再污染响应体；无位置信息的告警按 PHP 口径输出 `in Unknown on line 0`。
- 安装目录形态：`JHP_ROOT` > SEA > 包目录 > `jhp-runtime.cjs` 所在目录 > cwd。

## 0.1.6

- 新增 FastCGI（`jhp-fpm`）SAPI 与 `mod_jhp`、`nginx/jhp.conf`。
- 扩展机制（`ext/`）：JS 扩展 + Node-API 原生扩展。

## 0.1.0

- 首个版本：`<?js … js?>` 编译器、运行时、标准库、CLI 与内置服务器。
