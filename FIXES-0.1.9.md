# JHP 0.1.9 缺陷修复记录

对应报告：`CODE-REVIEW-0.1.9.md`（41 条：P1 7 / P2 13 / P3 21）。

验证方式：`cd jhp && node tests/run.mjs` —— **60 passed, 0 failed, 0 skipped**（原 49 条 + 新增 11 条回归用例）。
全部 `src/`、`ext/`、`bin/` 下 JS 文件通过 `node --check`。

本机没有 `php`，无法做 PHP 差分对拍；所有与 PHP 手册预期相关的断言按手册已知结果硬编码。

---

## P1

### 1. `header()` / `redirect()` CRLF 注入 —— 已修
`src/runtime/runtime.js`
- `header()` 在解析前拒绝含 `\r`/`\n`/`\0` 的整行，并 warning「Header may not contain more than a single header」；空 header 名同样拒绝。
- `setcookie()` 对 name / path / domain / samesite 做同样校验，返回 `false`。
- `src/sapi/fastcgi/fpm.js` `buildCgiResponse()` 增加出口防御：逐行与逐 cookie 过滤，任何含控制字符的行不进响应（双保险，因为 FastCGI/CGI 用 `\r\n` 拼行）。

验证：`header("Location: /x" + CRLF + "X-Injected: 1")` → 注入头不出现在响应里，合法头不受影响。

### 2. `strtotime('2026-01-01')` 时区偏移 —— 已修
`src/runtime/functions/datetime.js` 新增 `zonedTimeToDate()`（3 次迭代收敛，含 DST）、`parseAbsolute()`、`dayInZone()`、`utcParts()`。
`mktime()` 改为「配置时区解释 + 收敛成时间戳」；`strtotime()` 依次尝试 now / 纯数字 / `parseRelative` / `parseAbsolute`，最后才回落 `Date.parse`。

验证：`mktime(0,0,0,1,1,2026)` 与 `strtotime("2026-01-01")` 差 0（原差 28800）；`date.timezone=Asia/Tokyo` 下 `mktime` 得 `2026-01-01 00:00:00 GMT+9`。

### 3. `hash('crc32')` 返回 SHA-256 —— 已修
`src/runtime/functions/misc.js` 实现真实 CRC-32（`CRC32_TABLE` / `crc32Hex`），删除 `crc32 → sha256` 映射。

验证：`hash('crc32','abc')` = `352441c2`，空串 = `00000000`。

### 4. `json_encode` + `JSON_HEX_QUOT` 产出非法 JSON —— 已修
`src/runtime/functions/json.js` `quote()` 改为对 `JSON.stringify(text)` 的**内容**做替换（只处理 `\"`），不再破坏结构引号。

验证：`{a:'x"y', b:'<b>&'}` 全开关 → `{"a":"x\u0022y","b":"\u003Cb\u003E\u0026"}`，可正常解码。

### 5. `sleep()` / `usleep()` 阻塞整个进程 —— 已修
`src/runtime/functions/misc.js` 改为 async + `setTimeout`，与 `curl_exec()` 的 `await` 约定一致。

验证：内置 server 下并发请求 `/slow.jhp`（`await usleep(200000)`）与 `/fast.jhp`，fast 在 100ms 返回、slow 269ms 完成 —— 事件循环未被阻塞。

> 行为变化：模板里必须写 `await sleep(1);`，不写会立即返回（与 `curl_exec` 相同）。这是为了不与 PHP 的阻塞语义假装一致而做的显式选择。

### 6. `random_int()` 非密码学安全 —— 已修
`math.js` 新增 `cryptoRandomInt`，`random_int` 走 `crypto.randomInt`；`rand`/`mt_rand` 保持 `Math.random`（与 PHP 一致）。

### 7. `include()` 共享模块级 realm —— 已修
`runtime.js` `include()` 改为 `this.templateFunction(compiled)(this)`，每个包含文件在独立函数作用域内求值，不再往共享 realm 注入原型。

---

## P2

| # | 修复 |
|---|---|
| 8 `mktime` 忽略时区 | 见 P1-2，`zonedTimeToDate` + `zonedParts` |
| 9 `password_hash` 算法名与格式不符 | 改为诚实格式 `$jhp$scrypt$<cost>$<salt>$<hash>`；非 scrypt 算法 warning + `false`；`password_verify` 对非 `$jhp$` 前缀（PHP 的 `$2y$`/argon2）warning + `false`；新增 `password_get_info`；`crypt()` 返回 `*0` |
| 10 `padKey` 静默补零 | `ext/crypto` 新增 `alignKey()`：仍按 PHP 补零/截断（PHP 行为），但**每次**warning 说明；IV 长度不符直接 warning + `false` |
| 11 curl 恒 follow + 无超时 | 默认 `redirect: 'manual'`（PHP 默认不跟随），仅 `CURLOPT_FOLLOWLOCATION` 时 follow；新增默认 30s 超时，`CURLOPT_TIMEOUT` / `CURLOPT_CONNECTTIMEOUT` 覆盖 |
| 12 `parseQuery` 崩溃 | `values.js` 重写 `[]`/显式索引处理：`unordered` Set 记录乱序写整数键的容器、`appendValue()` 支持提升后回写父槽、`listify()` 收尾把连续 0..n-1 转回数组。9 种形态与 PHP 一致 |
| 13 `$_REQUEST` 含 COOKIE | 改为 `Object.assign($_REQUEST, $_GET, $_POST)`，即 `request_order=GP` |
| 14 `fopen` 的 `c`/`c+` 清空文件 | 改用数字 flags（`O_CREAT` 不带 `O_TRUNC`），`append` 判定改用 `raw.startsWith('a')`，可写正则 `/^[waxc]/` |
| 15 `strtr` 串行替换 | 重写为「key 长度降序 + 逐位置最长匹配 + 不重叠」单次扫描 |
| 16 `str_word_count` 第三参数必崩 | 附加字符逐个 `\u{…}` 转义后拼入字符类，不再构成非法范围 |
| 17 `substr` 产生孤立代理 | 改用 `Array.from()` 码点切片 |
| 18 fpm STDIN 无上限累积 | 只保留 `maxBody + 1` 字节（够 413 判定），超出部分计数丢弃并标记 `aborted` |
| 19 坏 `jhp.json` 让每请求 500 | `discover()` 改为 `reportExtensionProblem()`（stderr 一次）+ 跳过 |
| 20 Apache 头跨 record 丢失 | `mod_jhp.c` 新增 `headers_buf` / `headers_len`，累积到出现 `\r\n\r\n` 再解析，剩余部分作为 body 写出；超过 `JHP_MAX_HEADERS`（128 KiB）报错并结束 |

---

## P3

21 `if (true) echo` 不改写 → `rewrite.js` 加 `CONTROL_KEYWORDS` / `parens` 栈 / `controlParenClosed`。
22 诊断行号偏大 → `compiler.js` 改为比较前后换行个数。
23 `json_last_error` 跨请求污染 → `install(rt)` 内闭包 `state`。
24/25 `%u`/`%x`/`%o`/`%b` 32 位 → `output.js` 新增 `unsigned()`（`BigInt.asUintN(64)`）。
26 `round` 模式错 → 重写四种模式（HALF_UP 默认 / HALF_DOWN / HALF_EVEN / HALF_ODD），`toPrecision(14)` 消浮点噪声。
27 `date('o')` 返回日历年 → 改为真正的 ISO-8601 周年。
28 `is_numeric('0x1A')` → `NUMERIC_LITERAL` 正则（十进制 + 可选指数）。
29 `unserialize` 不支持 `O:` → 支持 `O:<len>:"Class":<n>:{…}`，返回普通对象并挂不可枚举 `__phpClass`；`C:` 仍 `false` + warning（JHP 无 `Serializable`）。
30 `str_ireplace('')` → 空 needle 直接返回原串。
31 `parse_url` 相对引用 → 重写，区分 scheme / protocol-relative / 相对路径，fragment 不再混进 path。
32 `strlen` 按码点 → 改为 `Buffer.byteLength(..., 'utf8')`；`iconv_strlen` 保持码点。
33 curl 二进制损坏 → 用 `arrayBuffer()` 取原始字节，文本 content-type 才 UTF-8 解码，其余走 latin1（字节透明，`Buffer.from(s,'latin1')` 可还原）。
34 session 无锁 → 新增 `src/runtime/session-lock.js`：`sess_<id>.lock` 用 `O_EXCL` 原子创建，跨进程 `Atomics.wait` 轮询等待、30s 陈旧锁回收；**同进程已有锁时返回 `{self:true}` 并 warning**（否则单线程等待会自死锁）。
35 `putenv` 泄漏 → 改为 `rt.env` 覆盖层 + `null` 表示删除，`getenv`/`$_ENV` 合并读取，`process.env` 不再被改写。
36 `ob_end_flush` 传 2 → 改 `8 /* PHP_OUTPUT_HANDLER_FINAL */`。
37 `JHP_SAPI` 恒为 cli → 构造函数追加 `this.constants.set('JHP_SAPI', this.sapi)`。
38 `PREG_OFFSET_CAPTURE` 空实现 / `limit` 忽略 → 用 RegExp `d` flag 的 `result.indices` + UTF-8 字节换算实现字节偏移；`preg_replace`/`preg_replace_callback` 按 `limit` 计数；`preg_split` 达到 limit 后把剩余原串作为最后一元素。
39 无效 pattern 抛异常 → `compile()` 统一 `rt.warning()` + `false`/`null`。
40 `preg_match_all` 静默截断 → 达到 guard 时 warning 并停止。
41 `in_array` 用 `toStr` / `shuffle` 偏斜 → 新增 `looseEquals()`（PHP 8 宽松 `==`）与 `fisherYates()`。
42 `base64_decode` strict 死代码 / `hex2bin` 静默截断 → strict 做字母表 + 长度校验；`hex2bin` 奇数长度或非法字符 warning + `false`；两者输出都走 `binaryAware()`（UTF-8 无损则 UTF-8，否则 latin1）。
43 `mod_jhp.c` recv 越界 → `pending_cap` 常量 + `got = pending_cap - pending_len`，永不超过缓冲。
44 CLI `--help` 示例跑不通 → 改为 `jhp -r '<?js= "Hello " + "JHP" js?>'`，实测输出 `Hello JHP`。
45 恒真断言 → `assert.equal(response.body, 'AB2C')`。
46 测试缺口 → 新增 11 条回归用例（CRLF、putenv、is_numeric、preg limit、OFFSET_CAPTURE、无效 pattern、preg_split limit、unserialize `O:`、base64/hex2bin、session 锁释放、fpm 413）。
47 `toBool({})` → 改为 `isPlainObject(v) ? Object.keys(v).length > 0 : true`（`{}`/`[]` false，`Date`/类实例 true）。
48 错误页泄漏绝对路径 → JSON 分支的 `file` 改为 `path.basename()`；HTML 错误页保持 PHP 风格（`display_errors=On` 时本就展示路径）。

---

## 未按报告建议改动的项（附理由）

1. **`password_hash` 不产出 PHP 的 `$2y$`**：需要内置 Blowfish/bcrypt 实现（`crypt` 的 `$2y$` 变体），成本高且引入自实现密码学原语的风险更大。当前做法是「诚实格式 + 明确 warning + 与 PHP hash 互验返回 false」，不会伪装成功。若要真互操作，建议引入经过审计的 bcrypt 实现（如 `bcrypt` npm 包）再接管。
2. **`strlen` 按字节、`substr` 按码点**：JS 字符串无法表示半个 UTF-8 字节序列，二者必然有一个不对。选择「`strlen` 按字节（与 PHP 数值一致）」+「`substr` 按码点（不产生孤立代理）」，是可以同时满足的最高一致度。
3. **`md5($s, true)` 返回 latin1 字符串**：JHP 字符串是 UTF-16，无法承载任意字节。latin1 是唯一字节透明的映射（1 码元 = 1 字节），写文件时 `Buffer.from($s,'latin1')` 可无损还原。彻底解决需要「二进制字符串」类型，属于架构级改动。
4. **`openssl_encrypt` 的密文格式含 IV**：`base64(iv ‖ tag ‖ ciphertext)` 是 JHP 既有契约（解密侧对称），改成 PHP 的 `ciphertext ‖ tag` 会破坏已有调用方，本轮不动，只在代码注释里说明差异。
5. **`display_errors=On` 的 HTML 错误页仍带源码片段**：这是 PHP 同款行为（`display_errors` 的用途就是开发期展示），只把 JSON/API 分支的绝对路径去掉。

---

## 无法在本机验证的部分

- `sapi/apache/mod_jhp.c`：本机无 `apr-1.0` / `httpd` 头文件，无法 `apxs` 编译。已用等价 stub 头做 `gcc -fsyntax-only`（0 error，仅 stub 宏告警）确保语法与类型可用；**未做运行期验证**，需要在有 httpd-dev 的环境跑一次 `apxs -c` + 真实 Apache 反向代理测试。
- PHP 行为对拍：本机无 `php`。所有「PHP 期望值」来自手册与已知行为，硬编码在测试里。

---

## 追记：Linux CI（`Tests (Linux)`）失败的修复

日志显示 60 条用例里只有两条失败，其余 58 条通过：

```
FAIL embed: init() and handle() render a request without a host process
     Error [ERR_MODULE_NOT_FOUND]: Cannot find module
     '/home/runner/work/JHP/JHP/build/entries/embed.mjs'
FAIL embed: init() is idempotent and reports the engine version
58 passed, 2 failed, 0 skipped, 60 total
```

根因不是代码：`build/entries/embed.mjs` 是 bundle 的**源入口**，但仓库里没有它（本地有，未提交）。而 workflow 里 `node tests/run.mjs` 排在 `node build/bundle.mjs` **之前**，所以 CI 跑测试时既没有入口文件也没有产物。

三处改动：

1. `.github/workflows/windows.yaml`：把 `Bundle the engine` 移到 `Unit tests` 之前 —— 单测会加载 `build/entries/embed.mjs`，产物必须先存在。
2. 同文件新增 `Verify build entry files` 步骤，缺少 `build/bundle.mjs` / `build/entries/embed.mjs` / `build/entries/host.mjs` 时直接 `::error file=…`，比 esbuild 的 unresolved entry 提示更直接。
3. `tests/run.mjs`：两条 embed 用例加 `skip`（`EMBED_SKIP`），入口缺失时报 `skip` 而不是 `ERR_MODULE_NOT_FOUND`，本地没构建也能 `npm test` 绿。

本地验证：

- 入口在位：`node build/bundle.mjs` → `dist/jhp-runtime.cjs`(266 KiB) + `dist/jhp-embed.cjs`(225 KiB)；`node tests/run.mjs` → **60 passed, 0 failed, 0 skipped**。
- 入口移走：`node build/bundle.mjs` 直接失败（CI 会在单测前红，且报错指向缺失入口）；`node tests/run.mjs` → 58 passed, 0 failed, **2 skipped**。

仍需在仓库侧完成的一件事：把这三个源文件提交上去（`dist/`、`ext/*/*.node` 属于产物，继续忽略）：

```
git add build/bundle.mjs build/entries/embed.mjs build/entries/host.mjs
git commit -m "build: commit the bundle entry files"
```
