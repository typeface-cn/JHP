/*
 * JHP embedding API — the ABI that makes `jhp8ts.dll` / `libjhp.so` usable from
 * any host process (FrankenJHP, Apache, a test harness) without starting a
 * child process and without FastCGI.
 *
 * A host dlopen()s the library, calls `jhp_engine_new()` once per worker, then
 * `jhp_engine_exec()` per request. Each engine owns one V8 isolate and one
 * event loop, runs the JHP bundle inside it, and serialises calls, so N engines
 * give you N JHP workers inside the host — the shape FrankenPHP gives PHP with
 * its ZTS threads.
 *
 * Every string crossing this boundary is UTF-8. Request and response bodies are
 * base64 inside the JSON envelope so binary output survives.
 *
 * Lifecycle contract:
 *   - jhp_engine_new() once per worker, jhp_engine_exec() per request,
 *     jhp_engine_free() when the worker retires; engines are independent.
 *   - Never unload this library (FreeLibrary/dlclose). The runtime registers
 *     C++ static destructors and atexit handlers that outlive the unmap, so the
 *     fault surfaces later, during process exit, as an unrelated-looking
 *     access violation. Let the OS reclaim it at exit instead.
 */

#ifndef JHP_EMBED_H
#define JHP_EMBED_H

#include <stddef.h>

/*
 * Symbols have to stay visible in a `-fvisibility=hidden` build (the default
 * for shared libraries built by build/embed.sh) and be explicitly exported on
 * Windows, where a plain `__declspec`-less DLL exports nothing at all.
 */
#if defined(_WIN32) || defined(__CYGWIN__)
#  ifdef JHP_EMBED_BUILD
#    define JHP_EMBED_API __declspec(dllexport)
#  else
#    define JHP_EMBED_API __declspec(dllimport)
#  endif
#elif defined(__GNUC__) || defined(__clang__)
#  define JHP_EMBED_API __attribute__((visibility("default")))
#else
#  define JHP_EMBED_API
#endif

#ifdef __cplusplus
extern "C" {
#endif

/** Opaque per-worker engine. */
typedef struct jhp_engine jhp_engine;

/** One HTTP response. Free with jhp_result_free(). */
typedef struct jhp_result {
  int status;         /**< HTTP status code, 0 when the call failed. */
  char* headers;      /**< "Name: value\r\n" lines, NUL terminated. */
  size_t headers_len; /**< Length of `headers` in bytes. */
  char* body;         /**< Response body, NUL terminated. */
  size_t body_len;    /**< Length of `body` in bytes. */
  char* error;        /**< Error message, NULL on success. */
} jhp_result;

/**
 * Creates one engine.
 *
 * @param options_json `{"root": "/srv/site", "ini": "/etc/jhp.ini",
 *                       "appRoot": "/opt/jhp", "bundle": "/opt/jhp/jhp-embed.cjs",
 *                       "values": {"display_errors": "1"}}` (only `root` is
 *                       required; `bundle` defaults to `<appRoot>/dist/jhp-embed.cjs`
 *                       and falls back to `<appRoot>/jhp-embed.cjs`).
 * @param err Buffer receiving a message when NULL is returned.
 * @param err_size Capacity of `err`.
 * @return The engine, or NULL on failure.
 */
JHP_EMBED_API jhp_engine* jhp_engine_new(const char* options_json, char* err, size_t err_size);

/**
 * Executes one request on the calling thread.
 *
 * @param engine Engine created by jhp_engine_new().
 * @param request_json `{"method","uri","query","scriptFilename","scriptName",
 *                       "pathInfo","headers":{...},"body":<base64>,
 *                       "protocol","serverName","serverPort","remoteAddr",
 *                       "https","serverSoftware"}`.
 * @param out Receives the response; see jhp_result_free().
 * @return 0 on success, non-zero when `out->error` is set.
 */
JHP_EMBED_API int jhp_engine_exec(jhp_engine* engine, const char* request_json, jhp_result* out);

/** Releases the strings owned by a result. */
JHP_EMBED_API void jhp_result_free(jhp_result* result);

/** Stops the engine and releases its isolate. */
JHP_EMBED_API void jhp_engine_free(jhp_engine* engine);

/** Version of the embedded engine, e.g. "JHP 0.1.9". */
JHP_EMBED_API const char* jhp_engine_version(void);

/** 1 when the engine finished start-up, 0 otherwise. */
JHP_EMBED_API int jhp_engine_ready(jhp_engine* engine);

#ifdef __cplusplus
} /* extern "C" */
#endif

#endif /* JHP_EMBED_H */
