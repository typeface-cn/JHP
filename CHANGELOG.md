# 变更记录

## 未发布

Windows 构建管线的修复（第 3–8 轮 CI）：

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
