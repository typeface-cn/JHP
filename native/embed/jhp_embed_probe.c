/*
 * Minimal dlopen() probe for libjhp — the same calls FrankenJHP makes, in C so
 * a failure points at the library rather than at the host. Windows CI runs this
 * after building libjhp.dll, so "it linked" is backed by "it rendered".
 *
 *   cc  -o probe native/embed/jhp_embed_probe.c -ldl
 *   cl  native\embed\jhp_embed_probe.c /I native\embed
 *   LD_LIBRARY_PATH=/path/to/libnode:/path/to/libjhp ./probe <root> [bundle]
 *   probe.exe <root> <bundle> <libjhp.dll> <appRoot>
 */

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#  include <windows.h>
#  include <stdint.h>
typedef HMODULE probe_lib;
static probe_lib probe_open(const char* path, char* err, size_t n) {
  HMODULE handle = LoadLibraryA(path);
  if (handle == NULL) {
    const unsigned long plain = (unsigned long)GetLastError();
    // Error 126 means a *dependency* is missing, not the file itself. Retry with
    // the library's own directory as the search base, so jhp8ts.dll is found
    // beside libjhp.dll even when that directory is not on PATH.
    handle = LoadLibraryExA(path, NULL, LOAD_WITH_ALTERED_SEARCH_PATH);
    if (handle == NULL) {
      snprintf(err, n,
               "LoadLibraryA(%s) failed: Win32 error %lu, then %lu with "
               "LOAD_WITH_ALTERED_SEARCH_PATH (126 = a dependency DLL is missing, "
               "usually jhp8ts.dll beside libjhp.dll)",
               path, plain, (unsigned long)GetLastError());
    }
  }
  return handle;
}
static void probe_close(probe_lib handle) { FreeLibrary(handle); }
static void* probe_sym(probe_lib handle, const char* name) {
  // Two hops: MSVC warns when a function pointer is cast straight to void*.
  return (void*)(uintptr_t)GetProcAddress(handle, name);
}
#else
#  include <dlfcn.h>
typedef void* probe_lib;
static probe_lib probe_open(const char* path, char* err, size_t n) {
  void* handle = dlopen(path, RTLD_NOW | RTLD_GLOBAL);
  if (handle == NULL) snprintf(err, n, "dlopen %s: %s", path, dlerror());
  return handle;
}
static void probe_close(probe_lib handle) { dlclose(handle); }
static void* probe_sym(probe_lib handle, const char* name) { return dlsym(handle, name); }
#endif

#include "jhp_embed.h"

typedef jhp_engine* (*new_fn)(const char*, char*, size_t);
typedef int (*exec_fn)(jhp_engine*, const char*, jhp_result*);
typedef void (*free_engine_fn)(jhp_engine*);
typedef void (*free_result_fn)(jhp_result*);
typedef const char* (*version_fn)(void);

/* Windows paths arrive with backslashes, and JSON needs those doubled — without
 * this the options payload is invalid JSON the moment root is C:\jhp\www. */
static void json_escape(const char* in, char* out, size_t n) {
  size_t i;
  size_t j = 0;
  for (i = 0; in[i] != '\0' && j + 2 < n; i++) {
    if (in[i] == '\\' || in[i] == '"') out[j++] = '\\';
    out[j++] = in[i];
  }
  out[j] = '\0';
}

int main(int argc, char** argv) {
  if (argc < 2) {
    fprintf(stderr, "usage: %s <document root> [bundle] [library]\n", argv[0]);
    return 2;
  }
  const char* root = argv[1];
  const char* bundle = argc > 2 ? argv[2] : "dist/jhp-embed.cjs";
#ifdef _WIN32
  const char* library_path = argc > 3 ? argv[3] : "libjhp.dll";
#else
  const char* library_path = argc > 3 ? argv[3] : "libjhp.so";
#endif

  char load_error[1024] = {0};
  probe_lib handle = probe_open(library_path, load_error, sizeof(load_error));
  if (handle == NULL) {
    fprintf(stderr, "%s\n", load_error);
    return 1;
  }

  new_fn engine_new = (new_fn)probe_sym(handle, "jhp_engine_new");
  exec_fn engine_exec = (exec_fn)probe_sym(handle, "jhp_engine_exec");
  free_engine_fn engine_free = (free_engine_fn)probe_sym(handle, "jhp_engine_free");
  free_result_fn result_free = (free_result_fn)probe_sym(handle, "jhp_result_free");
  version_fn version = (version_fn)probe_sym(handle, "jhp_engine_version");
  if (!engine_new || !engine_exec || !engine_free || !result_free || !version) {
    fprintf(stderr, "missing symbols in %s\n", library_path);
    return 1;
  }
  printf("library: %s\n", version());

  char root_json[2048];
  char app_root_json[2048];
  char bundle_json[2048];
  char options[8192];
  json_escape(root, root_json, sizeof(root_json));
  json_escape(argc > 4 ? argv[4] : root, app_root_json, sizeof(app_root_json));
  json_escape(bundle, bundle_json, sizeof(bundle_json));
  snprintf(options, sizeof(options),
           "{\"root\":\"%s\",\"appRoot\":\"%s\",\"bundle\":\"%s\","
           "\"values\":{\"display_errors\":\"1\"}}",
           root_json, app_root_json, bundle_json);

  char error[1024] = {0};
  jhp_engine* engine = engine_new(options, error, sizeof(error));
  if (engine == NULL) {
    fprintf(stderr, "jhp_engine_new: %s\n", error);
    return 1;
  }
  printf("engine: ready\n");

  char script_json[2048];
  char request[6144];
  json_escape(root, script_json, sizeof(script_json));
  snprintf(request, sizeof(request),
           "{\"method\":\"GET\",\"uri\":\"/?name=Probe\",\"query\":\"name=Probe\","
           "\"scriptFilename\":\"%s/index.jhp\",\"scriptName\":\"/index.jhp\","
           "\"headers\":{\"host\":\"localhost\"},\"protocol\":\"HTTP/1.1\","
           "\"serverSoftware\":\"frankenjhp/0.1.0\",\"body\":\"\"}",
           script_json);

  jhp_result result;
  int code = engine_exec(engine, request, &result);
  if (code != 0) {
    fprintf(stderr, "jhp_engine_exec: %s\n", result.error ? result.error : "unknown");
    result_free(&result);
    engine_free(engine);
    return 1;
  }

  printf("status: %d\n", result.status);
  printf("payload head: %.160s\n", result.body ? result.body : "(null)");
  result_free(&result);
  engine_free(engine);
  probe_close(handle);
  printf("probe: ok\n");
  return 0;
}
