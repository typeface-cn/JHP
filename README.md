# JHP

**PHP 的模板运行方式，JavaScript 的语言内核。**

JHP 让你像写 PHP 一样写服务端模板——`<?js … js?>` 之间就是可执行的 JavaScript——同时保留 JavaScript 的全部语言能力（`for…of`、`Promise`、`async/await`、可选链、模板字符串……）。

```jhp
<?js
  $title = "JHP 示例";
  $items = ["编译器", "运行时", "FastCGI"];
js?>
<!DOCTYPE html>
<html>
<head><title><?js= $title js?></title></head>
<body>
  <h1><?js= $title js?></h1>
  <ul>
    <?js for (const item of $items) { ?>
      <li><?js= htmlspecialchars(item) js?></li>
    <?js } ?>
  </ul>
  <p>现在：<?js= date("Y-m-d H:i:s") js?></p>
</body>
</html>
```

一份代码，四种运行方式：

| SAPI | 启动方式 | 用途 |
| --- | --- | --- |
| CLI | `jhp script.jhp` | 脚本、定时任务、构建工具 |
| 内置服务器 | `jhp -S 127.0.0.1:8000 -t www` | 本地开发，零依赖 |
| FastCGI（`jhp-fpm`） | `jhp-fpm -l 127.0.0.1:9000` | 生产环境，配 nginx 或 Apache |
| Apache 模块（`jhp8apache2_4`） | `LoadModule jhp_module modules/jhp8apache2_4.so`（Windows：`jhp8apache2_4.dll`） | 直接挂在 Apache 上 |
| CGI | `jhp-cgi` | 老式 CGI、cPanel 类面板 |

Windows 发行包采用 PHP 的文件布局：一个 `jhp8ts.dll` 运行时（相当于 `php7.dll`）+ 若干几十 KB 的前端 exe（`jhp.exe`、`jhp-cgi.exe`、`jhpdbg.exe`、`jhp-win.exe`、`jhp-fpm.exe`），详见 [11. Windows 构建与发布](#11-windows-构建与发布)。

---

## 1. 快速开始

```bash
cd jhp
node bin/jhp -v                 # JHP 0.1.9 (cli)
node bin/jhp -S 127.0.0.1:8000 -t examples/www
# 打开 http://127.0.0.1:8000/
```

要求：Node.js ≥ 26（当前 LTS 线，CI 只在这条线上验证）。项目零运行时依赖，不需要 `npm install`。

```bash
npm test        # 29 个用例：编译器 / 运行时 / 标准库 / 扩展 / CLI / 服务器 / FastCGI
```

## 2. 模板语法

| 语法 | 含义 |
| --- | --- |
| `<?js … js?>` | 代码块，不输出 |
| `<?js= expr js?>` | 输出表达式的值（等同于 `echo expr`） |
| `?>` | 也可以只写 `?>` 收尾（`<?js echo 1; ?>`），PHP 习惯照旧能用 |
| `js?>` / `?>` 后的一个换行 | 被吞掉，避免模板里出现空行（与 PHP 一致） |

模板里的变量既可以写 `$name`（PHP 风格，会被 `with` 作用域接住），也可以写普通 JS 变量：

```jhp
<?js
  $count = 3;                 // 请求级变量，include 进来的模板也能看到
  for ($i = 0; $i < $count; $i++) {
    echo "第 ", $i + 1, " 项", PHP_EOL;
  }
js?>
```

`echo` / `print` 语句和函数形式都支持：`echo "a", $b;`、`echo("a")`、`print $x;`。

**不要写 PHP 语法**：`foreach ($a as $v)`、`["k" => 1]`、`(int)$x` 都不是合法 JS。请用 `for (const v of $a)`、`{k: 1}`、`parseInt($x, 10)`。

### 超全局变量

`$_GET`、`$_POST`、`$_COOKIE`、`$_FILES`、`$_SERVER`、`$_ENV`、`$_REQUEST`、`$_SESSION`、`$GLOBALS`，以及 CLI 下的 `$argv` / `$argc`。

查询串按 PHP 规则解析：`a=1&a=2` → 数组，`a[]=1`、`a[b][c]=2` 都支持；`http_build_query()` 输出 `b%5B0%5D=2` 这种 PHP 风格编码。

### 输出与响应

默认开启输出缓冲（`output_buffering = 4096`）。`ob_start` / `ob_get_clean` / `ob_end_flush` / `ob_get_level` / `ob_flush` / `ob_clean` / `ob_get_flush` 全部可用；`header()`、`http_response_code()`、`setcookie()`、`session_start()`、`$_SESSION`、`session_regenerate_id()` 与 PHP 行为对齐。

响应结束时自动补 `Content-Type: text/html; charset=UTF-8` 和 `X-Powered-By: JHP/0.1.9`（由 `expose_jhp` 控制）。

### include

```jhp
<?js include("partials/header.jhp"); ?>
```

被 include 的模板共享同一个变量帧（`$name` 互通），支持 `include_once` / `require`。含 `await` 的模板是异步模板，必须用 `await includeAsync("x.jhp")`；编译器会给出明确提示。

## 3. 标准库

**390 个函数**，另加 `ext/` 里 47 个（`mb_*`、`hash`、`curl` 等）。设计口径是
「与 PHP 手册功能对应即可，不必同名、不必同签名」——每个域都按手册里该章的能力
面铺开，差异写在下面和 [第 10 节](#10-与-php-的差异有意为之)：

| 手册章节 | 覆盖 | 说明 |
| --- | --- | --- |
| 字符串 | `strlen` `substr` `str_replace` `str_repeat` `str_pad` `trim`/`ltrim`/`rtrim` `explode` `implode` `wordwrap` `nl2br` `htmlspecialchars` `sprintf`/`vsprintf`/`sscanf` `chr` `ord` `substr_count` `str_word_count`（format 0/1/2）`similar_text` `levenshtein` `soundex` … | 长度按 UTF-8 码点；多字节族在 `ext/str` |
| 数组 | 构键/取值 `array_keys` `array_values` `array_map` `array_filter` `array_reduce` `array_merge` `array_slice` `array_splice` `array_column` `array_flip` `array_unique` `array_replace`；排序 `sort` `rsort` `ksort` `krsort` `asort` `arsort` `usort` `uasort` `uksort`（`SORT_REGULAR`/`SORT_NUMERIC`/`SORT_STRING`/`SORT_FLAG_CASE`） | 排序就地改原数组并重编号（`k*`/`a*` 保留键） |
| 文件系统 | `file_get_contents` `file_put_contents` `file_exists` `is_file` `is_dir` `is_link` `mkdir` `unlink` `rename` `copy` `scandir` `glob` `basename` `dirname` `pathinfo` `filesize` `filemtime` `realpath` `tempnam` `touch` | 路径按 SAPI 的工作目录解析 |
| 流 | `fopen` `fread` `fgets` `fgetc` `fwrite`/`fputs` `feof` `fseek` `rewind` `ftell` `fflush` `fclose` `stream_get_contents` `fgetcsv` `fputcsv` | 句柄对象带 `__jhpFile` 标记，`is_resource()` 认得；进程退出统一关闭 |
| 数学 | `abs` `ceil` `floor` `round` `max` `min` `pow` `sqrt` `fmod` `intdiv` `base_convert` `bindec`/`decbin`/`dechex` 等进制族 `rand` `mt_rand` `number_format` `pi` | — |
| 日期时间 | `time` `date` `gmdate` `mktime` `strtotime` `checkdate` `microtime` `date_default_timezone_set`/`get` | 时区走 `date.timezone`，未设时用系统时区 |
| 类型与变量 | `is_array` `is_string` `is_numeric` `is_resource` `is_callable` `intval` `floatval` `strval` `boolval` `gettype` `settype` `var_dump` `print_r` `serialize`/`unserialize`（PHP 线格式，字节长度）`var_export` | 反序列化后整数键连续的数组还原成数组，其余还原成对象 |
| JSON / 正则 | `json_encode` `json_decode`（含 `JSON_PRETTY_PRINT` 等标志）；`preg_match` `preg_match_all` `preg_replace` `preg_split` `preg_quote` `preg_grep` | 正则用 JS `RegExp`，`/i` `/m` `/s` `/u` 对应 |
| 网络与响应 | `http_build_query` `parse_url` `parse_str` `urlencode`/`rawurlencode` `base64_encode`/`decode` `header` `header_remove` `headers_list` `headers_sent` `http_response_code` `setcookie` `setrawcookie` | — |
| 会话 | `session_start` `session_id` `session_status` `session_regenerate_id` `session_unset` `session_destroy` `session_write_close` + `$_SESSION` | 默认文件存储，`session.save_path` 可改 |
| 信息与环境 | `jhpinfo()` / `phpinfo()`（`INFO_*` 位掩码）、`jhp -i`、`ini_get` `ini_set` `php_sapi_name` `getenv` `putenv` `error_log` `error_reporting` `trigger_error` `exit`/`die` | `jhpinfo` 输出五节：Core / Configuration / Environment / Extensions / License |

扩展再往上叠：`mb_*`（`ext/str`，等价 mbstring）、`hash`/`hash_hmac`/`openssl_encrypt`
（`ext/crypto`）、`curl_*`（`ext/curl`）、`apcu_*`（`ext/apcu`，C 写的原生 N-API 模块）。

## 4. 扩展机制（`ext/`）

和 PHP 的 `ext/` 一样：一个目录一个扩展，`jhp.json` 是清单。

```
ext/
├── str/      { type: "js",     entry: "index.js" }
├── crypto/   { type: "js",     entry: "index.js" }
├── curl/     { type: "js",     entry: "index.js" }
└── apcu/     { type: "native", entry: "jhp_apcu.node" }
              C 源码 src/jhp_apcu.c → Linux: jhp_apcu.node / Windows: jhp_apcu.dll
```

原生扩展在 Windows 上就是 `ext/apcu/jhp_apcu.dll`——和 PHP 的 `ext/php_apcu.dll` 一个位置、一个命名法。

JS 扩展示例（`ext/str/index.js`）：

```js
export const name = 'str';
export const version = '1.0.0';

export function register(rt, { manifest }) {
  rt.define('mb_strlen', (s) => [...String(s)].length);
  rt.define('mb_substr', (s, start, length) => [...String(s)].slice(start, start + length).join(''));
}
```

```json
{ "name": "str", "version": "1.0.0", "type": "js", "entry": "index.js", "auto": true }
```

- `auto: false` 的扩展不会自动加载，需要在 `jhp.ini` 里 `extension = "name"` 打开。
- `get_loaded_extensions()` 查看当前进程加载了哪些扩展。
- 原生扩展用 N-API 写（`ext/apcu/src/jhp_apcu.c` 实现了 `apcu_store/fetch/add/exists/delete/clear/count/cache_info/sma_info/version`），`./build.sh` 用系统 gcc 直接编译出 `.node`，无需 node-gyp；Windows 上由 `build/windows/build-native-ext.ps1` 编成 `.dll`。
- 加载器先找清单里的 `entry`（`.node`），找不到就回退同名 `.dll`；同一个 addon 在进程内只 `dlopen` 一次并缓存 exports，所以 `apcu` 的缓存能跨请求存活。
- 扩展加载失败（缺文件、符号不对）只往 stderr 打一行 `JHP Warning:  Unable to load extension "apcu": …`，不会污染响应体。导出 `register` 就按 JS 扩展处理，否则把 exports 上的函数逐个注册。

```c
static napi_value ApcuVersion(napi_env env, napi_callback_info info) { /* … */ }
NAPI_MODULE_INIT() {
  napi_create_function(env, "apcu_version", NAPI_AUTO_LENGTH, ApcuVersion, NULL, &fn);
  napi_set_named_property(env, exports, "apcu_version", fn);
  return exports;
}
```

## 5. 五种运行方式

### CLI

```bash
jhp -v                          # 版本
jhp -m                          # 已加载扩展
jhp -i                          # 生效配置（= jhpinfo() 的文本版）
jhp -l app.jhp                  # 只做语法检查
jhp -r 'echo 6 * 7;'            # 直接执行代码（裸 JS，会自动包标签）
jhp -r "<?js= 'hi' ?>"          # 也可以贴完整模板
jhp app.jhp Ada --verbose       # 运行脚本（$argv 可用）
jhp -d date.timezone=UTC app.jhp
jhp -S 127.0.0.1:8000 -t www    # 内置服务器
```

错误输出带 `Parse error` / `Fatal error` 前缀、代码摘录和 `^` 定位，退出码 255。

**Windows 上写 `-r` 的两个坑**（Windows `cmd.exe` 的规则，不是 JHP 的行为）：

```bat
:: 对：外层双引号，里面的字符串用单引号
jhp.exe -r "<?js= 'Hello ' + 'JHP'?>"

:: 错：cmd 不认单引号，而且 <?js 里的 < 会被当成“从文件读输入”，直接报
::     The filename, directory name, or volume label syntax is incorrect.
jhp.exe -r '<?js= "Hello " + "JHP"?>'
```

`<` 和 `>` 是 cmd 的重定向符，必须包在双引号里；单引号在 cmd 里不是引号字符
（PowerShell 才认）。PowerShell 下两种都行，但涉及 `$` 时要用单引号串。

`jhp -i` 和模板里的 `jhpinfo()` 是同一份数据（`src/runtime/info.js`），后者在不同 SAPI 下自动选格式：

```jhp
<?js jhpinfo();                       // 全部：核心 / 配置 / 环境 / 扩展 / 许可 js?>
<?js jhpinfo(INFO_GENERAL | INFO_MODULES); js?>
<?js phpinfo('modules');              // phpinfo 是别名，方便从 PHP 迁过来 js?>
```

- CLI 下输出 `Key => value` 文本；web 下输出 phpinfo 那种分节表格（自带内联样式，不依赖外部 CSS）。
- 分节常量：`INFO_GENERAL`(1) / `INFO_CONFIG`(2) / `INFO_ENVIRONMENT`(4) / `INFO_MODULES`(8) / `INFO_LICENSE`(16) / `INFO_ALL`(31)，可以按名字（`'modules'`）或位或组合选取。
- 配置节会把 `extension_dir` 的**解析结果**单独列一行，值里会标 `[default]` 表示没在 ini 里显式设置；环境节对名字含 `KEY/TOKEN/SECRET/PASS/PWD/CREDENTIAL/AUTH` 的变量打 `[hidden]`，避免把密钥写进页面。

### 内置服务器

```bash
jhp -S 0.0.0.0:8000 -t examples/www
```

静态文件、`index.jhp`、404 页面、访问日志（`[时间] IP 方法 URI 状态 字节 耗时`）都内置。

### nginx + jhp-fpm

```bash
jhp-fpm -l 127.0.0.1:9000 -w 4 -c jhp.ini
# 或 unix socket：
jhp-fpm -l unix:/run/jhp-fpm.sock -w 4
```

nginx 侧只需要一个 location，完整片段见 `nginx/jhp.conf`：

```nginx
location ~ \.jhp$ {
    fastcgi_pass   127.0.0.1:9000;
    fastcgi_index  index.jhp;
    include        fastcgi_params;
    fastcgi_param  SCRIPT_FILENAME $document_root$fastcgi_script_name;
    fastcgi_param  DOCUMENT_ROOT   $document_root;
}
```

`-w N` 用 Node 的 cluster 起多个 worker；`SIGTERM` / `SIGINT` 优雅退出，`-t` 校验配置，`--pid` 写 PID 文件，`-q` 静默。

### Apache + jhp8apache2_4

模块本身是一个轻量 FastCGI 客户端，有两种工作模式：

- **`JHPEmbedded On`**（Windows 默认）：像 mod_php 一样把引擎拉进 httpd 进程——`jhp8apache2_4.dll` 加载 `jhp8ts.dll`，在独立线程里跑一个引擎，请求经 loopback FastCGI 交给它。单进程、配置简单，模板崩溃不会带走 worker 线程。
- **`JHPEmbedded Off`**：经典 FastCGI 客户端，请求转给外部 `jhp-fpm`。Apache worker 不跑 JS，可以多机部署、独立重启。

```bash
cd sapi/apache
./build.sh --install          # 需要 apxs（apache2-dev / httpd-devel）
```

```apache
LoadModule jhp_module modules/jhp8apache2_4.so
JHPEmbedded Off                    # Linux 默认；On 则不需要外部 jhp-fpm
JHPFpmListen 127.0.0.1:9000        # 或 unix:/run/jhp-fpm.sock
JHPBodyLimit 16M

<Directory /var/www/jhp-app>
    <FilesMatch "\.jhp$">
        SetHandler jhp
    </FilesMatch>
</Directory>
```

指令：`JHPFpmListen`（`host:port` 或 `unix:/path`）、`JHPDocRoot`（覆盖 `DOCUMENT_ROOT`）、`JHPBodyLimit`（请求体上限，支持 `16M` 写法）、`JHPEmbedded On|Off`（进程内引擎，首次请求时懒启动）。

### 嵌入模式（`libjhp`）

宿主进程自己 `dlopen` 这个库，把 JHP 当**线程**跑在自己里面 —— 不起子进程，也不走 FastCGI。
FrankenJHP（Caddy + cgo）就是这么用的；任何 C/C++/Go/Rust 服务同理：

```c
#include "jhp_embed.h"   /* native/embed/jhp_embed.h */

char err[1024];
jhp_engine *engine = jhp_engine_new(
    "{\"root\": \"/srv/site\", \"appRoot\": \"/opt/jhp\"}", err, sizeof err);
if (!engine) { fprintf(stderr, "%s\n", err); return 1; }

jhp_result out;
if (jhp_engine_exec(engine, request_json, &out) == 0) {
    write(status, headers, body);
    jhp_result_free(&out);
}
jhp_engine_free(engine);
```

构建：

```bash
# Linux / macOS —— 需要一份 --shared 编出来的 libnode 及其头文件
NODE_PREFIX=/opt/node-shared build/embed.sh        # → build/embed/libjhp.so
# 或者显式指定
NODE_INCLUDE=/opt/node-shared/include/node NODE_LIB=/opt/node-shared/lib build/embed.sh

# Windows —— MSVC，链的是 jhp8ts.lib，所以安装包里只有一个 libnode
# libuv 是静态链进 jhp8ts.dll 的，导出表里没有 uv_*，所以还要给一份 libuv.lib
pwsh build/windows/build-embed.ps1 -LibNode .cache\libnode\jhp8ts.lib `
     -Include .cache\node\include\node -UvLib .cache\libnode\libuv.lib `
     -Out dist\win64
```

要点：

- **一个引擎 = 一个 worker = 一条线程 = 一个 V8 isolate**。宿主开几个引擎就是几个 worker。
  V8 isolate 是线程亲和的：引擎的创建、每次 `jhp_engine_exec`、销毁都应该落在同一条线程上
  （FrankenJHP 用 `runtime.LockOSThread()` 做到这点），`jhp_engine_exec` 自己只负责串行化。
- **每个请求一个 realm**。引擎内部的 `jhp-embed.cjs` 给每次请求新建一个 `vm` 上下文，模板里
  `globalThis.foo = 1` 只活到本次请求结束；同一个 worker 连续处理两个请求也不会串。宿主的
  多个 worker 之间天然隔离（各是各的 isolate）。
- **`jhp-embed.cjs` 必须和 `libjhp.dll` / `libjhp.so` 放一起**（默认 `<appRoot>/dist/jhp-embed.cjs`，
  找不到就退到 `<appRoot>/jhp-embed.cjs`）；库里有 `build/embed.sh` 复制它的那一步。
- **宿主不要卸载这个库**：`jhp_engine_free` 可以随便调（worker 退役就该调），但
  `FreeLibrary` / `dlclose` 不要调。Node 运行时注册的 C++ 静态析构与 `atexit` 会活过
  这次 unmap，故障不在卸载时报，而是在进程退出阶段变成一个看似无关的
  `0xC0000005`。Windows CI 上就踩过这个。
- **出问题先看探针**：`native/embed/jhp_embed_probe.c` 是同一套调用的最小 C 版，
  每步打印 `stage N:` 并强制 flush；设 `JHP_PROBE_LOAD_ONLY=1` 只验「库能不能加载 +
  符号齐不齐」，设 `JHP_EMBED_TRACE=1` 让库自己打印 `[jhp-embed] init: ...` /
  `engine: ...` 阶段行。Windows 上还装了未处理异常过滤器，崩溃会打出
  `crash: exception 0xC0000005 at stage N`——不会静默退出。
- **失败不杀宿主**：bundle 缺失、模板编译失败都只让 `jhp_engine_new` 返回 `NULL` 或
  `jhp_engine_exec` 返回非 0 并写 `out.error`，宿主进程照常活着（这条在 0.1.8 起是有测试的）。
- **`SAPI` 是 `embed`**，`SERVER_SOFTWARE` 由宿主通过 `serverSoftware` 字段给（FrankenJHP 报
  `frankenjhp/<ver>`），`X-Powered-By` 报 `JHP/<ver>`。

## 6. 配置文件

`jhp.ini` 兼容 PHP 的 ini 语法，分区（`[Date]`、`[Session]`）只是装饰，`[jhp_fpm]` 才会加前缀：

```ini
[jhp]
extension_dir = "./ext"
display_errors = On
error_reporting = E_ALL
output_buffering = 4096
expose_jhp = On

[Date]
date.timezone = "Asia/Shanghai"

[Session]
session.name = JHPSESSID

[jhp_fpm]
listen = "127.0.0.1:9000"
```

查找顺序：`-c` 指定 → `JHP_INI` 环境变量 → 当前目录 `jhp.ini` → 脚本目录 → 内置默认值。
`-n` 忽略所有 ini。

`extension_dir` 是"安装属性"（和 PHP 一样）：相对路径按 **JHP 自己的根目录**解析，也就是
`jhp.exe` 和 `jhp-runtime.cjs` 所在目录，而不是当前工作目录。所以从任何地方
`cd` 过去执行 `C:\jhp\jhp.exe`，扩展永远来自 `C:\jhp\ext`，不会被当前目录里同名的
`ext/` 顶掉；要指到别处就写绝对路径，或用 `-d extension_dir=D:/my/ext`。

## 7. 错误与调试

- 语法错误：`Parse error: Unexpected token ';' … on line 4`，附代码摘录与 `^`。
- 运行时错误：V8 的行号会映射回模板行号（`rewriteStack`），栈里看到的是 `.jhp:行:列`。
- `display_errors = On` 输出 HTML 错误页，`Off` 输出 `Internal Server Error`；`Accept: application/json` 时返回 JSON。
- 主脚本不存在时返回 404（与 php-fpm 的 `File not found.` 一致）。

## 8. 项目结构

```
jhp/
├── bin/jhp                 开发期入口（node bin/jhp …）
├── bin/jhp-fpm             FastCGI 进程管理器（npm 安装时的 bin）
├── src/
│   ├── compiler/           词法（lexer）→ 代码重写（rewrite）→ 编译（compiler）
│   ├── runtime/            运行时、超全局、输出缓冲、会话、上传、标准库
│   ├── sapi/               cli / server / cgi / dbg / fastcgi / apache-worker
│   ├── ext/loader.js       扩展发现与加载（JS 与 N-API 原生）
│   └── config/ini.js       ini 解析
├── build/
│   ├── bundle.mjs          esbuild → dist/jhp-runtime.cjs + dist/jhp-embed.cjs
│   ├── entries/host.mjs    按 JHP_SAPI 分发的统一入口
│   ├── entries/embed.mjs   嵌入入口：init()/handle()（libjhp 调的两个函数）
│   ├── embed.sh            Linux/macOS 出 libjhp.so（NODE_PREFIX/NODE_INCLUDE/NODE_LIB）
│   └── windows/            get-libnode / build-frontends / build-apache-module /
│                           build-native-ext / build-embed.ps1 / build.ps1
├── native/
│   ├── frontend/           jhp_frontend.cpp —— 5 个前端 exe 的唯一源码
│   ├── embed/              jhp_embed.cpp/.h —— libjhp 的 C ABI（dlopen）+ 探针
│   └── apache/             jhp_engine_host.cpp —— 进程内引擎（JHPEmbedded）
├── sapi/apache/            mod_jhp.c + build.sh + jhp.conf
├── ext/                    JS 与原生扩展（apcu = N-API）
├── nginx/jhp.conf          nginx 配置片段
├── examples/               示例站点与 CLI 脚本
├── .github/workflows/      windows.yaml（Windows 自动构建）
└── tests/                  node tests/run.mjs
```

## 9. 实现要点

- **编译**：模板 → 函数体 → `vm.compileFunction(body, ['__jhp'], { parsingContext })`，函数体首行是 `with (__jhp.scope) { … }`；`scope` 是 Proxy（`has` 恒为 true），因此 `$name` 这样的标识符可以直接用，赋值写回请求帧，include 之间共享。
- **同步/异步双编译**：先尝试同步编译；遇到 `await` 报 `SyntaxError` 时自动回退到 async 包装，模板仍可 `await fetch(...)`。
- **一行都不许错位**：每个片段记录 `[生成行, 模板行]`，`mapLine()` 二分查找把 V8 的行号换回模板行号。
- **跨 realm 安全**：模板对象原型不是宿主的 `Object.prototype`，`isPlainObject()` 用 realm 无关判定（`Object.prototype.toString` + 构造器名），`print_r` / `json_encode` / `array_*` 才不会把数组当普通对象。
- **进程级共享上下文**：一个进程一个 `vm` context，模板缓存可复用；Node 全局（`console`、`Buffer`、`fetch`、`setTimeout`、`crypto`…）注入其中。

## 10. 与 PHP 的差异（有意为之）

| PHP | JHP |
| --- | --- |
| `?>` 也可闭合 | `js?>` 和 `?>` 都行；只认顶层闭合标签，字符串/注释/正则里出现的 `?>` 不算 |
| `foreach ($a as $k => $v)` | `for (const [k, v] of Object.entries($a))` |
| `(int)$x`、`@$x` | `parseInt($x, 10)`、`try/catch` |
| 扩展用 C 写 | 先支持 JS 扩展，再支持 N-API 原生扩展 |
| `$obj->prop` | `$obj.prop`（`->` 不在 JS 里） |

## 11. Windows 构建与发布

Windows 发行包走的是 **PHP 的文件布局**，不是"每个 exe 各带一份 V8"：

```
jhp-0.1.9-win64.zip
├── jhp.exe                  CLI（含内置服务器），约 100 KB
├── jhp-win.exe              同上，但 /SUBSYSTEM:WINDOWS，不弹控制台
├── jhp-cgi.exe              CGI SAPI（IIS / 老式 CGI 面板）
├── jhpdbg.exe               CLI + inspector，用 Chrome DevTools 调试
├── jhp-fpm.exe              FastCGI 进程管理器（nginx 后面）
├── jhp8ts.dll               运行时：V8 + Node + N-API ≈ 70 MB（就是 php7.dll 的位置）
├── jhp-runtime.cjs          引擎本体，esbuild 打成的单文件 ≈ 220 KB
├── libjhp.dll               可 dlopen 的嵌入库（宿主进程内跑 JHP，如 FrankenJHP）
├── jhp-embed.cjs            嵌入库用的引擎包（`init`/`handle` 两个入口）
├── jhp8apache2_4.dll        Apache httpd 2.4 模块（就是 php8apache2_4.dll 的位置）
├── mod_jhp.conf             Apache 片段（LoadModule + JHPEmbedded On）
├── jhp.ini
├── ext/
│   ├── str|crypto|curl/     JS 扩展
│   └── apcu/
│       ├── jhp_apcu.dll     N-API 原生扩展（就是 php_apcu.dll 的位置）
│       └── src/jhp_apcu.c   源码
├── examples/                示例站点与 CLI 脚本
├── nginx/jhp.conf
└── sapi/apache/             mod_jhp.c 源码 + build.sh
```

### 文件对照表

| PHP | JHP | 说明 |
| --- | --- | --- |
| `php.exe` | `jhp.exe` | 前端，只负责找 `jhp8ts.dll` 和 `jhp-runtime.cjs`，然后 `node::Start()` |
| `php7.dll` / `php8ts.dll` | `jhp8ts.dll` | 整个运行时；`ts` = thread-safe 命名沿用 PHP 习惯 |
| `php-cgi.exe` | `jhp-cgi.exe` | CGI/1.1 |
| `phpdbg.exe` | `jhpdbg.exe` | inspector + `--wait` |
| `php-win.exe` | `jhp-win.exe` | 无控制台窗口 |
| `php-fpm` | `jhp-fpm.exe` | FastCGI |
| `php8apache2_4.dll` | `jhp8apache2_4.dll` | Apache 模块，两种模式 |
| `php_apcu.dll` | `ext/apcu/jhp_apcu.dll` | 原生扩展，链的是 `jhp8ts.lib` 而非 `node.lib` |
| `libphp.so`（嵌入式 SAPI） | `libjhp.dll` / `libjhp.so` | 被宿主 `dlopen` 的库，导出 `jhp_engine_*`；和 `jhp8ts.dll` 链同一个 libnode，不重复带运行时 |

五个前端 exe 是**同一份源码** `native/frontend/jhp_frontend.cpp` 用 `-DJHP_SAPI_NAME="cli|cgi|dbg|fpm|win"` 编五次得到的，所以每个都只有几十到一百多 KB；所有实际逻辑都在 `jhp-runtime.cjs` 里。启动时它们把 argv 重写成 `[exe, <exe目录>/jhp-runtime.cjs, …用户参数]`，设好 `JHP_SAPI` 与 `JHP_ROOT`，再把控制权交给 `node::Start`。

正因为前端是"薄"的，`jhp.exe`、`jhp8ts.dll`、`jhp-runtime.cjs` 三件必须放在一起。少任何一件都会在启动时报出来，比如只拷了 exe 和 dll：

```
jhp: could not find the engine bundle:
  D:\jhp\jhp-runtime.cjs

jhp.exe, jhp-cgi.exe, jhp-fpm.exe, jhpdbg.exe and jhp-win.exe are thin
front-ends. Next to them you need:
  jhp8ts.dll        the runtime (V8 + Node + the JHP engine)
  jhp-runtime.cjs   the JavaScript half of that engine
  jhp.ini, ext/     (optional) configuration and extensions
```

整包解压（`jhp-<version>-win64.zip`）就不会有这个问题；也可以把 `JHP_RUNTIME` 指向别处的 `jhp-runtime.cjs`。

### 运行时 DLL 是怎么来的

Node 官方 Windows 包不带 `libnode.dll`，但源码树支持：

```
vcbuild.bat release dll nosign x64     # → out\Release\libnode.dll + libnode.lib
```

`get-libnode.ps1` 做三件事：

1. 下载 `node-v<ver>.tar.gz`，跑上面这条（首次 30–60 分钟，之后靠 `.cache/libnode` 复用）；
2. 把 `libnode.dll` 复制成 `jhp8ts.dll`；
3. 重建导入库 `jhp8ts.lib`——必须重建，因为原 `libnode.lib` 里写的模块名是 `libnode.dll`，光改文件名链接会找不到。

导出表不靠爬 `dumpbin` 的文本，而是直接读 Node 自己生成的 `out\Release\node.def`：`tools/gen_node_def.cc` 会解析 `libnode.dll` 的 PE 导出目录，为每个符号写一条 `符号 = libnode.符号` 的转发项（正是这条机制让 node.exe 能替 Windows 扩展导出整套 API）。把转发目标去掉、换成 `LIBRARY jhp8ts.dll`，再 `lib /def /machine:x64` 就得到 `jhp8ts.lib`。解析逻辑在 `build/windows/node-exports.ps1`，`dumpbin /exports` 只在没有 `node.def` 时兜底，且解析失败会把原始输出的前 25 行打进日志。

### 本地构建

前置：Windows x64、Node.js 26、Visual Studio 2022（含 C++ 桌面开发）、Python 3、PowerShell 7。Node 26 的 `vcbuild.bat` 先找 VS2026（`vswhere -version "[18.0,19.0)"`），找不到才回退 VS2022（`"[17.6,18.0)"`），所以 `windows-2022` 镜像仍然够用，CI 也就固定在它上面，不必跟着 `windows-latest` 的 VS2026 一起漂。全程在 “Developer PowerShell for VS 2022” 里执行，或者先跑 `ilammy/msvc-dev-cmd`。

```powershell
# 1. Apache 头文件与导入库（Apache Lounge win64 包，含 include\ 与 lib\）
pwsh build/windows/get-apache.ps1 -Destination .cache/apache

# 2. Node 头文件：官方 win-x64 zip 里没有 include\，要下 headers 包
#    （node-gyp 在 Windows 上用的也是这个，约 10 MB）
curl.exe -fL -o .cache/node/headers.tar.gz https://nodejs.org/dist/v26.15.1/node-v26.15.1-headers.tar.gz
tar -xzf .cache/node/headers.tar.gz -C .cache/node
#    → .cache/node/include/node/{node.h, node_api.h, v8.h, …}
#    不想手动做也行：build.ps1 发现缺 node.h 会自动下这个包。

# 3. 一条命令出全套产物（第一次会先编译 Node，30–60 分钟）
pwsh build/windows/build.ps1 `
  -ApacheRoot .cache/apache/Apache24 `
  -NodeDist  .cache/node `
  -Zip
```

Node 26 的 Temporal 支持由 Rust crate 实现，而 `deps/crates/crates.gyp` 的 Windows 分支只链
`ntdll`/`userenv`，Rust std 的 futex 路径却要 `WaitOnAddress`/`WakeByAddress*`（在
`synchronization.lib` 里），于是 V8 的 `mksnapshot` 链接失败、整个 `vcbuild.bat` 退出码 1。
`get-libnode.ps1` 会在构建前给那个 gyp 补一行 `'-lsynchronization'`（幂等，找不到目标行就报错
而不是静默放过）。万一某个 Node 版本的快照工具仍不肯链接，可以 `-NoSnapshot`（`build.ps1` 与
`get-libnode.ps1` 都接受）：`vcbuild.bat` 会带 `nosnapshot` 跳过 `mksnapshot`，运行时照常，
代价是每个 isolate 启动时重编内建。

Node 26 的 `<v8config.h>` 还有一道门槛：`__cplusplus <= 201703L` 就 `#error "C++20 or later
required."`。MSVC 在 `/std:c++20` 下仍然把 `__cplusplus` 报成 `199711L`，所以凡是编到
`node.h`/`v8.h` 的地方都必须同时给 `/Zc:__cplusplus`——`build-embed.ps1`、`build-frontends.ps1`、
`build-apache-module.ps1` 三处都已按 `/std:c++20 /Zc:__cplusplus` 编译。Linux 侧是 gcc 的
`-std=c++20`，`__cplusplus` 本来正确，不需要额外开关。

第三道是运行时的：Node 26 的 `NodePlatform::ForIsolate()` 对没注册的 isolate 直接
`CHECK_NOT_NULL`，而 V8 在 `Isolate::Dispose()` 期间仍会往 platform 投任务。所以销毁引擎时
**不能先注销再 Dispose**——那会在 Windows 上以 `Assertion failed: (data.first) != nullptr`
（`src/node_platform.cc:737`）abort 掉进程。`jhp_engine_free()` 现在调
`MultiIsolatePlatform::DisposeIsolate()`，即官方的 `Deinitialize()` → `UnregisterIsolate()` →
`Isolate::Free()`，和 `node::NewIsolate()` 成对；自定义 embedder 照这个顺序写即可。

产物：`dist/win64/{jhp.exe, jhp-cgi.exe, jhpdbg.exe, jhp-win.exe, jhp-fpm.exe, jhp8ts.dll, jhp8apache2_4.dll, ext/apcu/jhp_apcu.dll, …}` 与 `dist/jhp-0.1.9-win64.zip`。

可单独调用的脚本：

| 脚本 | 作用 |
| --- | --- |
| `build/windows/get-apache.ps1` | 抓 Apache Lounge win64 包并解出 `include/` `lib/` |
| `build/windows/get-libnode.ps1` | `vcbuild.bat dll` → `jhp8ts.dll` + 重建 `jhp8ts.lib` |
| `build/windows/build-frontends.ps1` | 一次编译 5 个前端 exe，链 `jhp8ts.lib` |
| `build/windows/build-apache-module.ps1` | 编 `jhp8apache2_4.dll`：两个编译单元各自 `/c`，最后 `link /DLL`（`libhttpd.lib` + `libapr-1.lib` + `libaprutil-1.lib` + `jhp8ts.lib`） |
| `build/windows/node-exports.ps1` | 读 `node.def`（或兜底 `dumpbin /exports`）拿导出表，供重建 `jhp8ts.lib` 用 |
| `build/windows/build-native-ext.ps1` | 编 `ext/apcu/jhp_apcu.dll`（链 `jhp8ts.lib`，`/std:c11`） |
| `build/windows/build.ps1` | 串起全部步骤 + 暂存 + 冒烟测试 + 压缩 |

`build.ps1` 的开关：`-SkipLibNode -SkipFrontends -SkipApache -SkipExtensions -SkipTests -Zip`。冒烟测试会断言 `jhp.exe` 小于 2 MB（防止又变回自包含）、`-v`、`-r "echo 6*7;"` 得 42、`-m` 里有 `apcu`、`jhp-cgi.exe` 在 CGI 环境变量下回 `Status: 200`。

### 在 Windows 上挂 Apache

`JHPEmbedded On`（推荐）：模块自己把引擎拉进 httpd，不需要额外进程。

```apache
LoadModule jhp_module modules/jhp8apache2_4.dll
<FilesMatch "\.jhp$">
    SetHandler jhp
</FilesMatch>
JHPEmbedded On
JHPBodyLimit 16M
# JHPDocRoot C:/web/jhp-app
```

`JHPEmbedded Off`：走外部进程，改配置后不用重启 Apache。

```powershell
.\jhp-fpm.exe -l 127.0.0.1:9000 -t C:\web\jhp-app
httpd.exe -k restart
```

```apache
JHPEmbedded Off
JHPFpmListen 127.0.0.1:9000
```

Apache 侧只用 APR 的 socket API，Windows 上没有 `unix:` socket，`JHPFpmListen` 请写 `host:port`。嵌入式模式下端口由 C 侧 `bind(0)` 选一个空闲端口，经 argv 传给引擎，只在第一个请求时懒启动，所以 `httpd -t` 不会顺手拉起 V8。

### 在 Windows 上挂 nginx

用 `nginx/jhp.conf` 里的 TCP 变体：

```nginx
location ~ \.jhp$ {
    fastcgi_pass 127.0.0.1:9000;
    include fastcgi_params;
    fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;
}
```

### 体积

实测（Windows x64，Node 22.24.0，0.1.9；这轮是发布当时的记录，基线随后升到 Node 26，见 CHANGELOG）：

| 文件 | 大小 |
| --- | --- |
| `jhp8ts.dll` | 107.6 MiB（整个 V8 + Node，等于 `libnode.dll`） |
| 每个前端 exe（×5） | 36.5 KiB |
| `jhp-runtime.cjs` | 247 KiB |
| `jhp8apache2_4.dll` | 37.5 KiB |
| `ext/apcu/jhp_apcu.dll` | 17 KiB |
| `jhp-0.1.9-win64.zip` | 34.5 MiB |

也就是说：运行时只有一份，加多少个 SAPI 都不增加体积——这正是 PHP 那种拆分的好处。

发行目录只放 DLL 和脚本：`.lib`/`.exp`/`.pdb`/`.obj` 是链接中间件，`/IMPLIB` 与
`/PDB` 都指向 `%TEMP%`，打包前还会顺手清一遍，和官方 PHP 包一样干净。

### GitHub Actions

`.github/workflows/windows.yaml` 两个 job：

1. **Tests (Linux)** — 便宜的前置门禁：`bash ext/apcu/build.sh` 编出 `jhp_apcu.node`（借 runner 自带的 node 头文件）→ `node tests/run.mjs`（60 项）→ `node build/bundle.mjs` → 从 bundle 直接跑 CLI / `-r` / `JHP_SAPI=fpm` / `-m` / CGI 五个入口的冒烟。模板、编译器、引擎的问题在这里就被拦住，不浪费 Windows 机时。
2. **Build (Windows x64)** — `windows-2022` + Node 26 + MSVC x64：装 esbuild → 下 Apache Lounge → 下 Node 头文件 → `actions/cache` 命中 `.cache/libnode/{jhp8ts.dll,jhp8ts.lib}` 就跳过编译 Node（key = `jhp8ts-<node版本>-win64-v2`），没命中才跑 30–60 分钟的 `vcbuild.bat dll` → 编 5 个前端 + Apache 模块 + apcu → 打包 → 冒烟 → 上传 `jhp-win64` 与 `jhp-win64-binaries` 两个 artifact；`v*` tag 自动附到 Release。

手工触发（`workflow_dispatch`）时会问一个输入框 **Override the Apache Lounge httpd win64 zip URL**：

- **留空就行**（推荐）。`get-apache.ps1` 会去 `/download/VS17/` 与 `/download/` 索引页找当前最新的 `httpd-2.4.*Win64*.zip`，按 VS17 优先、版本号倒序试，每个候选都校验 zip 魔数 + 大小；都不行再退回内置的两条实测可用直链。
- 只有要**锁定某个特定版本**时才填，且必须是 zip 直链（不是下载页），必须是 Win64、优先 VS17（v143，和 VS2022 工具集一致）。填了之后脚本**只试这一条**，失败即报错，不再回退——所以别填过期链接。

两条当前实测可用的直链：

```
https://www.apachelounge.com/download/VS17/binaries/httpd-2.4.66-251206-Win64-VS17.zip
https://www.apachelounge.com/download/VS18/binaries/httpd-2.4.72-261209-Win64-VS18.zip
```

> 顺带一句：Apache Lounge 的下载会从 https 跳到 http，`Invoke-WebRequest` 默认拒绝跟随这种跳转（会报 `Cannot follow an insecure redirection`），所以脚本优先用 `curl.exe -fL` 下载。

## 12. 许可

MIT
