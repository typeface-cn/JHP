# JHP 0.1.9 全量代码审查

审查范围：`jhp/` 全部源码（排除 `node_modules`、`dist`、`build/embed/jhp-embed.cjs` 打包产物），
共 12783 行 / 91 个文件，逐个通读 + 对可疑点实跑复现。

判定标准：缺陷必须"当前代码里可触发、关键语义已确认、首个消费者拿到错误结果"。
凡未能实跑复现的，标注"代码证据"或"需前置条件"。

结论：**49 个测试全绿，但没有任何一条覆盖下列缺陷**；其中 1 条断言恒真，属无效测试。
按严重度：P1 7 条、P2 13 条、P3 21 条。

| 级别 | 含义 | 数量 |
|---|---|---|
| P1 | 可远程触发，造成安全或正确性实质损害 | 7 |
| P2 | 特定配置/输入触发，或与 PHP 语义严重不符 | 13 |
| P3 | 边缘情况、兼容性、文档与可维护性 | 21 |

---

## P1

### 1. `header()` / `redirect()` 不做 CRLF 校验 → HTTP 响应头注入

- 位置：`src/runtime/functions/http.js:10`、`src/sapi/fastcgi/fpm.js:94`（`buildCgiResponse` 直接拼串）
- 现象：头值里的 `\r\n` 原样进入 CGI 响应，被 nginx / Apache `mod_jhp` 按行切分后变成**独立响应头**。
- 实测：

```js
rt.header('Location: /next?u=' + 'a\r\nX-Injected: pwned\r\n')
// 序列化结果：
// "Status: 302 Found\r\nLocation: /next?u=a\r\nX-Injected: pwned\r\nContent-Type: ..."
```

- PHP 行为：自 5.1.2 起拒绝含换行的头（"Header may not contain more than a single header"）。
- 危害：模板里 `redirect($_GET['next'])` 这类写法可被注入任意头（伪造 `Set-Cookie`、覆盖 `Content-Security-Policy`、构造响应拆分）。
- 另：`setcookie()` 的 `domain` / `path` 同样未校验，`Set-Cookie` 走 `response.cookies` 也是裸拼。
- 修复：在 `rt.header()` 与 `rt.setcookie()` 的入口拒绝 `[\r\n\0]`，或在 `buildCgiResponse` 拼行前断言。

### 2. `strtotime('2026-01-01')` 比本地午夜晚 8 小时

- 位置：`src/runtime/functions/datetime.js:249`（回落到 `Date.parse`）
- 现象：`Date.parse('2026-01-01')` 按 ES 规范视为 **UTC 午夜**；PHP 的 `strtotime` 视为**本地午夜**。
- 实测（进程 TZ=Asia/Singapore，config 时区同）：

```
mktime(0,0,0,1,1,2026) = 1767196800 -> date: 2026-01-01 00:00:00
strtotime("2026-01-01")  = 1767225600 -> date: 2026-01-01 08:00:00
两者应相等，实际差 = 28800 秒
```

- 危害：所有"日期字符串 → 时间戳"的模板在非 UTC 时区系统性错 8 小时（东八区）。这是最容易踩、最难发现的一类错误。
- 修复：纯日期形式（`YYYY-MM-DD`）先按配置时区构造 `Date`（用 `zonedParts` 反算偏移），不要交给 `Date.parse`。

### 3. `hash('crc32', ...)` 返回的是 SHA-256

- 位置：`src/runtime/functions/misc.js:304`（`crc32: 'sha256'` 映射）
- 实测：`hash('crc32', 'abc')` → `ba7816bf8f01cfea…`（SHA-256），PHP 应为 `352441c2`。
- 危害：任何用 crc32 做校验/文件名/缓存的模板都会得到错误结果，且**静默**——不报错、长度也不对但调用方通常不校验长度。
- 修复：删掉该映射（让 Node 抛未知算法 → 返回 false），或实现真实 crc32。

### 4. `json_encode($v, JSON_HEX_QUOT)` 产出无效 JSON

- 位置：`src/runtime/functions/json.js:29-42`（`quote()` 先 `JSON.stringify` 再全局替换 `"`）
- 实测：

```
json_encode({a:'x"y'}, 8) = {\u0022a\u0022:\u0022x\\u0022y\u0022}
json_decode(前述结果)     = null
```

- 原因：`JSON.stringify` 已经把字符串内部的双引号转义成 `\"`，再对**整个**结果（含结构引号）做 `"`→`\u0022`，把对象键/值的定界引号一起吃掉。
- `JSON_HEX_TAG` / `HEX_AMP` / `HEX_APOS` 因为不参与结构字符，不受影响；只有 `HEX_QUOT` 会毁掉整个文档。
- 危害：开启该选项的接口直接返回不可解析的响应体。
- 修复：只在字符串 token 内部转义，或先把 `"` 转成占位符再拼结构。

### 5. `sleep()` / `usleep()` 用 `Atomics.wait` 同步阻塞整个进程

- 位置：`src/runtime/functions/misc.js:44`、`:51`
- 实测（内置 server，两个并发请求，慢请求 `sleep(2)`）：

```
slow 完成 2092 ms
fast 完成 1659 ms        ← 它 400ms 时才发出，等了 1.6s
服务端日志：GET /fast.jhp 200 9b 8.8ms   ← 自身只执行 8.8ms，时间全花在排队
```

- 危害：JHP 的 `-S`、`jhp-fpm`、Apache worker 都是**单进程单事件循环**。任何一个请求调 `sleep`/`usleep`（或任何长同步 IO），全站停止服务。PHP-FPM 是多进程，`sleep` 只占一个 worker，语义完全不同。
- 修复：把 `sleep`/`usleep` 改成返回 Promise（`await new Promise(r => setTimeout(r, ms))`），调用点已经支持 await 的函数返回值。

### 6. `random_int()` 不是密码学安全随机数

- 位置：`src/runtime/functions/math.js:68` → `randomInt()`（第 105 行）用 `Math.random()`
- PHP 的 `random_int` 是 CSPRNG，官方文档明确"cryptographically secure"，大量代码拿它生成令牌/验证码/盐。
- 实测（代码证据）：`Math.floor(Math.random() * (hi - lo + 1)) + lo`，`Math.random` 可预测。
- 危害：用 `random_int` 生成的 token 可被预测；`password_hash` 之外的"安全随机"假象。
- 修复：`crypto.randomInt(min, max)`（已 available），`rand`/`mt_rand` 保持 Math.random 即可。

### 7. `include()` 让被包含模板跑在共享的模块级 realm 里

- 位置：`src/runtime/runtime.js:584`（`const result = compiled.fn(this)`）
- 应为 `this.templateFunction(compiled)`，与 `executeFile`/`runCompiled` 一致。
- 实测（`a.jhp` 里 `$obj = {}`，`b.jhp` 里 `include("a.jhp")`）：

```
主模板里  {} instanceof Object  → true
include 后 $obj instanceof Object → false
```

- 只有字面量 / 正则 / 函数表达式的原型受影响；`new Date()` 走 scope proxy 解析标识符所以正常。
- 这与"每请求独立 realm"（`tests/run.mjs:193` 的用例）直接矛盾，是上一轮改造的漏口。`render()` 内部走 `include`，同样受影响。

---

## P2

| # | 位置 | 现象 | 期望 |
|---|---|---|---|
| 8 | `datetime.js:187` `mktime` | 用 `new Date(y,m,d,...)` 按**进程时区**构造，忽略 `date.timezone`。实测设 `date.timezone=Asia/Tokyo` 后 `mktime(0,0,0,1,1,2026)` 格式化出 `01:00:00 GMT+9` | 按配置时区构造，00:00 |
| 9 | `misc.js:193` `password_hash` | 默认算法写 `'bcrypt'`，实际用 **scrypt**，产出 `$jhp$…` 私有格式 | PHP 的 `$2y$…` 签名；且与 PHP 生成的 hash **无法互验** |
| 10 | `ext/crypto/index.js:69` `padKey` | key 短于 keyLength 时**静默补零** | PHP 返回 false + warning；补零等于把 `'secret'` 变成 32 字节弱密钥 |
| 11 | `ext/curl/index.js:139` | 恒定 `redirect: 'follow'`（PHP 默认**不跟随**），且未设超时时**无任何超时** | 307/308 会把 POST body（含凭据）转发到第三方域；无超时在单进程 SAPI 下挂死全站 |
| 12 | `values.js:205` `parseQuery` | `?a[0]=1&a[]=2` 抛 `TypeError: cursor.push is not a function`（第 208/210 行把对象当数组）；`$_GET` 在 `Runtime` 构造里解析 → **远程可触发 500** | PHP 得 `["1","2"]` |
| 13 | `runtime.js:139` | `$_REQUEST = GET + POST + COOKIE`，cookie 最后覆盖 | PHP 默认 `request_order=GP`，不含 cookie；现在 cookie 可污染 POST 参数 |
| 14 | `files.js:95` | `'c'`/`'c+'` 映射成 `'w'`/`'w+'` | PHP 的 `c` = 不截断、指针在开头。现在 `fopen($f,'c')` 会**清空文件** |
| 15 | `strings.js:253` `strtr` | 数组模式逐条 `split/join` 串行替换：`strtr("ab",{a:"b",b:"c"})` → `"cc"` | PHP 一次扫描不重叠 → `"bc"` |
| 16 | `strings.js:433` `str_word_count` | 传第三参数必崩：pattern 拼成 `[\p{L}y][\p{L}\p{N}'’-y]*`，`’-y` 是非法范围 → `Range out of order in character class` | 按附加字符集统计 |
| 17 | `strings.js` `substr` | `substr("😀abc",0,1)` 返回 `"\ud83d"`（半个代理对）。`strlen` 按码点、`substr` 按 UTF-16 单元 | PHP 按字节，至少不能产出孤立代理 |
| 18 | `sapi/fastcgi/fpm.js:304` | `state.aborted = true` 之后仍继续 `stdinChunks.push` + `Buffer.concat` | 应在超限时停止累积，否则远程可打爆内存（`post_max_size` 形同虚设） |
| 19 | `ext/loader.js:61` | `discover()` 对任何坏 `jhp.json` 直接 `throw`，冒泡到 `createRuntime`（在 `runRequest` 的 try 之外）→ **每个请求都 500** | 与同文件第 149 行注释"never inside the response body"相反 |
| 20 | `sapi/apache/mod_jhp.c:762` | 头部跨 record 时只打 DEBUG 日志，随后 `memmove` 把该 record **丢掉**（注释写 "keep them for later"） | 应缓存到 `headers_sent` 后再解析；否则头超过一条 record（如多个 `Set-Cookie`）就 502 |

---

## P3

| # | 位置 | 问题 |
|---|---|---|
| 21 | `compiler/rewrite.js:13` | `BOUNDARY` 不含 `)`，`afterBlockKeyword` 只处理 `else`/`do` → `<?js if (true) echo "yes"; js?>` 报 `Unexpected string`（PHP 合法） |
| 22 | `compiler/compiler.js:132` | `droppedNewlines = rewritten.length - trimmed.length` 是**字符数**，被当行数用 → 诊断行号偏大 |
| 23 | `json.js:14` | `lastError` / `lastErrorMessage` 是模块级单例，多请求互相覆盖 |
| 24 | `output.js` `%u` | `n >>> 0` 截 32 位：`sprintf('%u',-1)` = `4294967295`，PHP 64 位为 `18446744073709551615` |
| 25 | `output.js` `%x/%o/%b` | 负数返回 `-5`，PHP 返回 64 位补码 |
| 26 | `math.js:15` `round` | `mode=1`(HALF_DOWN) 实现成 `floor`、`mode=4`(HALF_EVEN) 实现成 HALF_UP，只有 `mode=3` 正确 |
| 27 | `datetime.js:119` `case 'o'` | 返回**日历年** `p.year`，PHP 是 ISO-8601 周数年（跨年周差 1） |
| 28 | `types.js:30` `is_numeric` | `is_numeric('0x1A')` → true（PHP 8 为 false） |
| 29 | `serialize.js:155` | `unserialize` 不支持 `O:`/`C:`，PHP 序列化的对象无法读回（文件头声称"与 PHP 互通"） |
| 30 | `strings.js` `str_ireplace` | `str_ireplace('', 'x', 'abc')` → `"xaxbxcx"`，PHP 返回原串 |
| 31 | `strings.js` `parse_url` | `//host/a?x=1` 得 `host=jhp.local`、`path="//host/a"`；`/a#f` 的 path 含 `#f` |
| 32 | `strings.js` `strlen` | 按码点计数：`strlen("😀")` = 1，PHP = 4（字节）。影响所有定长/截断逻辑 |
| 33 | `ext/curl/index.js` | 响应统一 `response.text()` → 抓图片/zip 损坏；`CURLOPT_RETURNTRANSFER`/`FOLLOWLOCATION`/`TIMEOUT` 之外的选择全部静默忽略 |
| 34 | `session.js` | 无文件锁，并发请求 last-write-wins（PHP 用 `flock`） |
| 35 | `http.js:74` `putenv` | 直接改 `process.env`，在单进程多请求模型下**跨请求泄漏** |
| 36 | `runtime.js` `ob_end_flush` | 回调传 `2` 但注释写 `PHP_OUTPUT_HANDLER_FINAL`（PHP 里是 8） |
| 37 | `values.js` `DEFAULT_CONSTANTS` | `JHP_SAPI` 硬编码 `'cli'`，web SAPI 下 `constant('JHP_SAPI')` 也是 cli |
| 38 | `pcre.js:91` | `PREG_OFFSET_CAPTURE` 分支算完 `base` 就丢弃，功能完全没实现；`preg_replace`/`preg_replace_callback` 的 `limit` 参数被忽略 |
| 39 | `pcre.js:58` | 无效 pattern 直接 `throw` → 模板 500；PHP 返回 false + warning |
| 40 | `pcre.js:108` | `preg_match_all` 的 `guard < 100000` 静默截断结果 |
| 41 | `arrays.js` | `in_array` 用 `toStr` 比较（`in_array(0,[false])` 与 PHP 8 不一致）；`shuffle`/`array_rand` 用 `sort(()=>Math.random()-0.5)`，分布偏斜 |
| 42 | `strings.js` | `base64_decode` 的 strict 分支是死代码；`hex2bin` 非法输入静默截断；`md5(raw)` 用 latin1 输出会损坏 |
| 43 | `sapi/apache/mod_jhp.c:711,726` | `pending` 分配 `READ_CHUNK+MAX_RECORD+8`=73735，但 `apr_socket_recv` 到 `pending+pending_len` 最多写 `73726+8192`=81918。当上游发 65535 字节的 record 且 TCP 分段使 `pending_len` 落在 (65543,65798) 时越界。当前 fpm 按 32768 分块，**不可达**，但没有任何断言保护，改 chunk 大小即触发 |
| 44 | `sapi/cli.js:35` | `--help` 第一个示例 `jhp -r '<?js= "Hello " . "JHP"?>'` 用 PHP 的 `.` 连接符，实测 `Parse error: Unexpected string`。用户第一眼看到的命令跑不通 |
| 45 | `tests/run.mjs:133` | `assert.equal(response.body, 'A2C'.replace(...) === 'AC' ? response.body : response.body)` —— 两个分支都返回 `response.body`，**恒真**，永远通过 |
| 46 | `tests/run.mjs` 整体 | 49 条用例覆盖 happy path，`query arrays follow PHP semantics` 只测 `a[]=1&a[]=2`，恰好绕开 P2-12 的崩溃形态。缺 PHP 对照断言（同一输入喂 PHP 与 JHP 比结果） |
| 47 | `values.js` `toBool` | `toBool({})` = false，PHP 里对象恒 true |
| 48 | `sapi/engine.js:110` | `display_errors` 开启时错误页与 JSON 分支都带 `error.message`（含绝对路径/源码片段），生产配置下是信息泄漏面 |

---

## 修复优先级建议

1. **先修 P1-1（CRLF）与 P1-5（sleep）**：一个安全、一个可用性，改动都在一个函数内。
2. **P1-2 / P1-3 / P1-4 是"静默错结果"**：比崩溃更危险，因为它们不报错。三个都只需改一处。
3. **P1-6 / P1-7**：`crypto.randomInt` 一行替换；`include` 一行替换为 `this.templateFunction(compiled)`，然后补一条 `include` 后 `instanceof` 的测试。
4. **P2-12 / P2-14 / P2-16** 属"合法输入必错"，补上即可让 `tests/run.mjs` 真正有意义。
5. 建议加一个 `tests/php-parity.mjs`：对同一组输入，分别用 `php -r` 与 `jhp -r` 跑，逐条 diff。当前测试体系无法发现任何一类语义偏差。

## 复现脚本

```bash
# P1-1 头注入
node -e '...' # 见正文，Runtime + buildCgiResponse

# P1-2 时区
node -e 'import("./src/runtime/runtime.js").then(...)'  # mktime vs strtotime

# P1-3
echo '<?js echo hash("crc32","abc"); js?>' > /tmp/x.jhp && node bin/jhp /tmp/x.jhp

# P1-4
echo '<?js echo json_encode(["a"=>"x\"y"], 8); js?>' > /tmp/y.jhp && node bin/jhp /tmp/y.jhp

# P2-12
node -e 'import("./src/runtime/values.js").then(m=>console.log(m.parseQuery("a[0]=1&a[]=2")))'

# P3-21
echo '<?js if (true) echo "yes"; js?>' > /tmp/z.jhp && node bin/jhp /tmp/z.jhp
```
