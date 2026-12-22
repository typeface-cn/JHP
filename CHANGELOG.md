# 变更记录

## 未发布

- Node 基线升到 **v26**（当前 LTS 线，2026-12 时点最新正式版为 26.15.1）。`package.json` 的
  `engines.node` 从 `>=20` 改为 `>=26`，Windows workflow 的 `NODE_VERSION` 从 `'22'` 改为
  `'26'`。libnode 是由 runner 上的 node 版本编出来的（`get-libnode.ps1` 读
  `process.versions.node`），所以 `jhp8ts.dll` 随之变成 Node 26 运行时；缓存 key 里带版本号，
  升版本会自动重建而不是复用旧的 22。
- 与 26 的兼容性已实测：60 项单测在 26.15.1 下全过；`build/bundle.mjs` 正常出两个 bundle；
  `-v` / `-l` / `-r` 与内建服务器、FPM 用例照旧；`native/embed/jhp_embed.cpp` 用 Node 26 的
  `include/node` 做 `-fsyntax-only` 通过（`ProcessInitializationFlags`、
  `MultiIsolatePlatform`、`EnvironmentFlags::kNoCreateInspector` 都还在）；
  `ext/apcu/build.sh` 以 `NAPI_VERSION=8` 编译通过（Node 26 的 N-API 最高到 10，向下兼容 8）。
- 文档按新基线更新：README 的「要求」、Windows 本地构建前置（Node 26 的 `vcbuild.bat` 先找
  VS2026、找不到回退 VS2022，所以 `windows-2022` 镜像仍可用）、headers 下载 URL 写死到
  `v26.15.1`；顺带把「`node tests/run.mjs`（29 项）」纠正为实际的 60 项，缓存 key 的
  `win64-v1` 纠正为代码里的 `win64-v2`。
- **修 Node 26 在 Windows 上编不出 libnode**（CI 实证：`vcbuild.bat` 退出码 1）。失败在链接
  V8 的 `mksnapshot`：
  `lld-link : error : undefined symbol: __declspec(dllimport) WaitOnAddress`
  （还有 `WakeByAddressSingle`、`WakeByAddressAll`）。根因在 Node 自己：
  `deps/crates/crates.gyp` 的 Windows 分支只链 `ntdll` 和 `userenv`，而 Node 26 的 Temporal
  支持来自 Rust crate，Rust std 在 Windows 上走 futex 路径就要 `synchronization.lib`；
  静态库不携带链接指令，最终链接者必须自己给。`get-libnode.ps1` 现在在 `vcbuild.bat` 之前
  给该 gyp 补一行 `'-lsynchronization'`（幂等、只改 ASCII、找不到 `'-luserenv'` 就报错而不是
  静默跳过），并加了 `-NoSnapshot` 兜底：万一某个版本的快照工具仍不肯链接，`vcbuild.bat` 会
  带 `nosnapshot`，牺牲的是每个 isolate 启动时重编内建。
- **修 Node 26 下 Windows 前端/libjhp 编译失败**（CI 实证，libnode 建好之后的下一步）：
  `v8config.h(13): fatal error C1189: #error: "C++20 or later required."`。Node 26 的
  `<v8config.h>` 判的是 `__cplusplus <= 201703L`，而 MSVC 即使给了 `/std:c++20` 也仍把
  `__cplusplus` 报成 `199711L`，必须再加 `/Zc:__cplusplus`。三处编译 C++ 的地方一起改：
  `build-embed.ps1`（`libjhp.dll`，原本已是 `/std:c++20`）、`build-frontends.ps1`（五个前端，
  原本 `/std:c++17`）、`build-apache-module.ps1`（`jhp_engine_host.cpp`，原本 `/std:c++17`）。
  Linux 的 `build/embed.sh` 已经是 `-std=c++20` 且 gcc 的 `__cplusplus` 是对的，不用动。
- **修 Node 26 下嵌入式引擎销毁时 abort**（CI 实证，Windows 探针 exit 134）：
  `jhp_engine_free()` 原先先 `platform->UnregisterIsolate()` 再 `isolate->Dispose()`。Node 26 的
  `NodePlatform::ForIsolate()` 对未注册的 isolate 是 `CHECK_NOT_NULL`，而 V8 在 `Dispose()` 期间
  仍会向 platform 投递任务，于是 `Assertion failed: (data.first) != nullptr`
  （`src/node_platform.cc:737`）把进程打掉。Node 22 上只是侥幸没触发，26 加了断言就暴露。
  现在改调 `MultiIsolatePlatform::DisposeIsolate()`——它正是官方那条
  `Deinitialize()` → `UnregisterIsolate()` → `Isolate::Free()` 序列，与 `node::NewIsolate()`
  配套（顺带补上了此前缺失的 `Isolate::Free()`，每个引擎实例不再漏 isolate 对象）。
  Windows CI 实测（run 51143182462）：`smoke test: ok`、探针 `full run (exit 0)`、两个引擎各回
  `status: 200`，两次 `free: platform->DisposeIsolate` 之后 `uv_loop_close` / `free: done` 正常。

## 0.1.9

- 修 Windows 上「渲染成功、进程退出崩」：`jhp8ts.dll` 里的 Node/V8 注册了 C++ 静态析构与
  `atexit`，宿主 `FreeLibrary` 之后这些注册仍指向已 unmap 的代码，故障落在进程退出阶段，
  表现为与卸载无关的 `0xC0000005`。探针不再默认卸载库（`JHP_PROBE_UNLOAD=1` 保留对照），
  头文件与 README 写明这条契约。
- 每请求一个 realm：`compiler.createTemplateContext()` 给每个 `Runtime` 建独立的
  `vm.createContext()`，编译缓存命中时用 `compiled.bind(context)` 把函数体重绑到本请求的
  realm。模板里 `globalThis.x = …` 不再跨请求存活，宿主的多个 worker isolate 之间也互不可见。
- Node 初始化改为真正的 `std::call_once`：`g_node_once` 之前定义了却没有使用，`InitNodeOnce`
  是裸调用，于是宿主并发起第二个 worker 时 `InitializeNodeWithArgs` 断言
  `!init_called.exchange(true)` 直接 abort。
- `CreateEnvironment` 传 `EnvironmentFlags::kNoCreateInspector`：inspector 的 io 线程标志是
  进程级 once-flag，第二个 Environment 再走 `Agent::Start` 会 abort；模板引擎不需要 inspector。
- 探针默认建两个 engine 并各渲染一次（`JHP_PROBE_ENGINES` 可调），这样 Windows CI 能覆盖
  多 isolate；单 engine 的探针永远看不到上面两个进程级单例问题。每行写成
  `engine N: status: 200`，刻意保留 `status: 200` 这个字面量，CI 的断言就是找它。
- workflow 的探针断言从「输出里出现一次 `status: 200`」改成「每个 engine 都是 200」：
  池子起得来、第二个 isolate 坏掉，正是旧断言看不见的失败。
- `jhp_engine_free` 收尾顺序修正：`call`/`context` 两个 `Global` 的 `Reset()` 移进
  `Isolate::Scope` + `Locker` 内，`Isolate::Dispose()` 留在 scope 之外；整条收尾链补了
  `free: …` 阶段的 `JHP_EMBED_TRACE` 点，退出路径的故障从此能细分到具体一步。

## 0.1.8

按 PHP 手册补能力面，并清掉实现里重复注册的部分：

- 新增流家族：`fopen` `fread` `fgets` `fgetc` `fwrite`/`fputs` `feof` `fseek` `rewind` `ftell`
  `fflush` `fclose` `stream_get_contents` `fgetcsv` `fputcsv`。句柄对象带 `__jhpFile`
  标记，`is_resource()` 认得；进程退出时统一关闭。
- 新增存在性判定 `file_exists` `is_file` `is_dir` `is_link`。
- 排序家族 `sort` `rsort` `ksort` `krsort` `asort` `arsort` 支持
  `SORT_REGULAR`/`SORT_NUMERIC`/`SORT_STRING`/`SORT_FLAG_CASE`；删掉旧的、不支持标志的
  那套实现，`k*`/`a*` 保留键、`sort`/`rsort` 重新编号。
- 删除 `functions/index.js` 里 12 个与 `http.js`/`misc.js` 重复的注册
  （`header` `setcookie` `error_reporting` `usleep` 等）——之前谁生效取决于加载顺序。
- 新增 `serialize`/`unserialize`（PHP 线格式，`s:` 用**字节**长度，可与 PHP 互读）、
  `var_export`、`soundex`、`sscanf`、`chr`、`ord`、`str_word_count`（format 0/1/2）、
  `vsprintf`、`pi`。
- `mb_*` 全部收进 `ext/str`（20 个），标准库不再重复定义。`mb_convert_encoding` 换成
  真正转码：解码走 `TextDecoder`（GBK/Big5/Shift_JIS/CP1252 随 full-ICU 一起来），编码
  支持 UTF-8/UTF-16LE/latin1/ASCII，目标编码做不到时发 `warning` 而不是静默返回原文。
  新增 `mb_internal_encoding`、`mb_encoding_aliases`、`mb_str_split`。
- 测试 33 → 42：流往返、`fputcsv`/`fgetcsv`、排序家族、`chr`/`ord`/`str_word_count`/
  `vsprintf`、`mb_convert_encoding`（GBK→UTF-8）、`serialize` 往返、`soundex`、
  `sscanf`、`pi`。
- README 第 3 节重写成「手册章节 → 覆盖」表，列出的函数名逐条对着源码核过。
- 闭合标签放宽：`<?js … ?>` 也能用（不必写 `js?>`），PHP 习惯的模板直接能跑；
  字符串/注释/正则里的 `?>` 不会被误判为闭合。
- `jhp -r` 两种写法都支持：裸 JS（`-r 'echo 6*7;'`，自动包标签）与完整模板
  （`-r "<?js= 'hi' ?>"`，原样编译）；之前后者会因被二次包裹而报
  `Unexpected token '<'`。
- 发行包不再夹带链接中间件：`build-apache-module.ps1` 与 `build-native-ext.ps1` 把
  `/IMPLIB`、`/PDB` 指到 `%TEMP%`，`build.ps1` 打包前再清一次 `*.lib`/`*.exp`/`*.pdb`/
  `*.obj`。之前 `dist\win64` 里会多出 `jhp8apache2_4.lib`/`.exp` 并被打进 zip。
- README 体积表换成 Windows 实测值（`jhp8ts.dll` 107.6 MiB、前端 36.5 KiB、
  `jhp-runtime.cjs` 247 KiB、zip 34.5 MiB）。

### `jhpinfo()` / `phpinfo()`

- `jhpinfo()` 从"几行 key: value"升级成 phpinfo 形态，信息收集抽到
  `src/runtime/info.js`：CLI 下仍是 `Key => value` 文本，web SAPI 下输出带内联
  样式的分节表格。
- 分五节：JHP Core（版本、SAPI、Node/V8/Node-API/OpenSSL/ICU/libuv/zlib 版本、
  时区、内存上限、生效的 ini 文件）、Configuration（全部 ini 键值，未在 ini 中
  显式设置的标 `[default]`，并把 `extension_dir` 的解析结果单列一行）、
  Environment（环境变量，名字含 KEY/TOKEN/SECRET/PASS/PWD/CREDENTIAL/AUTH 的
  打 `[hidden]`）、Extensions（每个 `jhp.json` 的版本、类型、描述、
  是否真的加载成功）、License。
- 新增常量 `INFO_GENERAL`/`INFO_CONFIG`/`INFO_ENVIRONMENT`/`INFO_MODULES`/
  `INFO_LICENSE`/`INFO_ALL`，`jhpinfo()` 接受位或组合、节名或数组。
- 新增 `phpinfo()` 作为别名，方便从 PHP 迁过来的代码直接跑。
- `jhp -i` 改为复用同一份收集器，输出包含新增的 System / 依赖版本 / Extensions
  明细；之前它是另一套内联拼装，两边会漂。

### Windows 构建管线的修复（第 3–9 轮 CI）

- **前端缺 `jhp-runtime.cjs` 时不再抛 Node 的堆栈**：以前直接 `node::Start()`
  把不存在的脚本路径交进去，用户看到的是
  `Error: Cannot find module 'D:\…\jhp-runtime.cjs'` 加一坨 requireStack。
  现在前端先检查这个文件，缺了就打印一段说明（缺哪几个文件、为什么、
  该怎么修）并以 1 退出。
- 前端改用 `GetModuleFileNameW` / `/proc/self/exe` 拿真实 exe 路径，而不是
  `argv[0]`：无论从哪个目录、用什么相对路径调用，`JHP_ROOT` 和 runtime 查找
  都是绝对路径，报错信息里也是完整路径。
- `jhp-win64-binaries` artifact 补上 `jhp-runtime.cjs`、`jhp.ini`、
  `ext/apcu/jhp.json`。之前那份"散装二进制"事实上跑不起来（薄前端缺引擎本体），
  现在下载下来摆在一起就能用。
- `-V` 也认作版本号（`jhp -V`），跟 `-v`/`--version` 等价；顺手补了一条测试。
- **冒烟测试自己的 PowerShell 坑**：`$modules = & jhp.exe -m` 拿到的是"每行一个
  字符串"的数组，而 `数组 -notmatch 'apcu'` 返回的是**不匹配的那些元素**，数组非空
  即为真。扩展列表是多行输出，于是 `if ($modules -notmatch 'apcu')` 恒为真——
  第 7 轮日志里 `-m` 明明打印了 `apcu (native) 0.1.0`，却被判成"没加载"。
  现在所有命令输出都先 `2>&1 | Out-String` 归一成一个字符串再匹配，
  `-r` 的 `42` 也一并这么处理（单行时本来是巧合能过），apcu 判定改为
  `apcu\s+\(native\)`，确保匹配的是原生扩展那一行而不是描述里的 "APCu"。
- **`extension_dir` 解析错了根**：它是安装属性（PHP 语义），相对值应该相对
  "`jhp.exe` / `jhp-runtime.cjs` 所在目录"解析，原来相对的是
  `Config.baseDir`（ini 所在目录，通常是当前工作目录）。CI 冒烟测试在仓库根跑，
  于是 `./ext` 命中了源码树的 `ext/`——那里只有 `.c` 和 `jhp.json`，没有 dll，
  报 `Unable to load extension "apcu": native module not found`。
  `Config` 现在有独立的 `appRoot`（默认 `APP_ROOT`，即前端设置的 `JHP_ROOT`），
  `extension_dir` 相对它解析；绝对路径原样使用（含 POSIX 主机上的 `D:\…` 写法），
  `-d extension_dir=…` 照旧可覆盖。顺带修掉同类隐患：从任意工作目录运行
  `jhp.exe` 都不会再被同名 `ext/` 顶掉。
- 冒烟测试改成 `Push-Location $OutDir` 后执行，模拟用户解压后在该目录直接运行，
  这样顺带验证安装是自包含的（`jhp.ini`、`ext\`、`examples\` 全部按二进制自身
  位置解析），并且失败信息里会打印 `-m` 的实际输出。
- MSVC 运行时暂存改为优先取桌面版 `VC\Redist\MSVC\<ver>\x64\Microsoft.VC143.CRT`。
  `VCToolsRedistDir` 下还有 `onecore\x64`、`spectre\x64`、`arm64` 等变体，原来的
  `-match 'x64'` 会先命中 onecore 那套，收紧条件后又落到了 spectre 那套
  （只适用于 `/Qspectre` 编译的二进制）。
- 冒烟测试改成 `Push-Location $OutDir` 后执行，模拟用户解压后在该目录直接运行，
  这样顺带验证安装是自包含的（`jhp.ini`、`ext\`、`examples\` 全部按二进制自身
  位置解析），并且失败信息里会打印 `-m` 的实际输出。
- MSVC 运行时暂存改为优先取桌面版 `VC\Redist\MSVC\<ver>\x64\Microsoft.VC143.CRT`。
  `VCToolsRedistDir` 下还有 `onecore\x64`、`spectre\x64`、`arm64` 等变体，原来的
  `-match 'x64'` 会先命中 onecore 那套，收紧条件后又落到了 spectre 那套
  （只适用于 `/Qspectre` 编译的二进制）。
- `build-apache-module.ps1`：`jhp_engine_host.cpp` 缺 `/std:c++17`，而 `node.h`
  和它拖进来的 v8 头文件无条件使用 `std::string_view`、`std::optional` 和嵌套命名
  空间定义，默认 C++14 模式下直接 `C2429`/`C2039` 一片。C++ 编译单元现在带
  `/std:c++17 /EHsc`；同时关掉 `C4251`/`C4275`（v8 头文件本身会刷上百条
  “needs to have dll-interface” 噪声，没有意义）。
- `windows.h` 前定义 `NOMINMAX` + `WIN32_LEAN_AND_MEAN`（`jhp_engine_host.cpp`、
  `jhp_frontend.cpp`）：v8 头文件里的 `std::min/std::max` 撞上 `windows.h` 的
  `min`/`max` 宏，日志里那串 `C4003: not enough arguments for function-like macro
  invocation 'min'` 就是它。
- `build-apache-module.ps1` 编译阶段改用 `/c`，最后用 `link /DLL` 一次链接。
  原来把 `/LD` 放在单文件编译命令上，`cl` 会立刻尝试链接一个只有半个模块的 DLL，
  必然 `LNK2019`（`jhp_engine_*`、`apr_*` 全部未解析）。
  `mod_jhp.c` 已用 httpd 2.4.66 + APR 1.7.4 头文件实测 `-fsyntax-only` 通过（零 error）。
- `get-libnode.ps1` 不再爬 `dumpbin /exports` 的文本。导出表改读 Node 自己生成的
  `out\Release\node.def`（`tools/gen_node_def.cc` 解析 PE 导出目录写出的
  `符号 = libnode.符号` 转发清单），去掉转发目标、换成 `LIBRARY jhp8ts.dll` 后
  用 `lib /def` 重建导入库。解析逻辑抽在 `build/windows/node-exports.ps1`，
  `dumpbin` 只作兜底，解析失败会把原始输出前 25 行打进日志。
  实测：22.24.0 的 `libnode.dll` 有 9955 个导出（145 个 `napi_*`，
  `node::Start` = `?Start@node@@YAHHQEAPEAD@Z`）。
- `jhp8ts.lib` 生成后校验 `node::Start`、`jhp8ts.dll` 模块名与 `napi_*` 数量，
  把“链接阶段才炸”的问题提前报出来。
- **CI 拿不到 node 头文件**：`node-v<ver>-win-x64.zip` 里根本没有 `include\`，
  只有 `node.exe` 等运行时文件。改为下载 `node-v<ver>-headers.tar.gz`
  （node-gyp 在 Windows 上用的也是这个），解到 `.cache/node/include/node/`。
  `build.ps1` 也加了同样的自动补取逻辑，缺头文件时不再直接报错。
- `actions/cache` 换成 `restore` + 紧跟 libnode 构建的 `save`：原来的写法只在
  job 收尾的 post 步骤保存，job 一失败缓存就没了，每轮都要重编 40 分钟 Node。
  实测生效：`jhp8ts-22.24.0-win64-v1` 已存入缓存。
- README 补充 `workflow_dispatch` 里 Apache zip URL 输入框的填法与原因。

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
