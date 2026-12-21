/*
 * Minimal dlopen() probe for libjhp — the same calls FrankenJHP makes, in C so
 * a failure points at the library rather than at the host. Windows CI runs this
 * after building libjhp.dll, so "it linked" is backed by "it rendered".
 *
 *   cc  -o probe native/embed/jhp_embed_probe.c -ldl
 *   cl  native\embed\jhp_embed_probe.c /I native\embed
 *   LD_LIBRARY_PATH=/path/to/libnode:/path/to/libjhp ./probe <root> [bundle]
 *   probe.exe <root> <bundle> <libjhp.dll> <appRoot>
 *
 * Every step prints "stage N:" and flushes, and Windows installs an unhandled
 * exception filter that reports the stage it died on — a silent exit tells you
 * nothing, and this is the only way to tell "the DLL would not load" from "the
 * engine crashed while starting V8" in a CI log.
 *
 * Set JHP_PROBE_LOAD_ONLY=1 to stop after the library is loaded and the entry
 * points are resolved. Set JHP_PROBE_UNLOAD=1 to also FreeLibrary() at the end —
 * off by default, see the note by probe_close() below.
 */

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#  include <windows.h>
#  include <stdint.h>

static volatile LONG g_stage = 0;

static LONG WINAPI probe_on_crash(EXCEPTION_POINTERS* info) {
  const unsigned long code = (info != NULL && info->ExceptionRecord != NULL)
                                 ? (unsigned long)info->ExceptionRecord->ExceptionCode
                                 : 0UL;
  fprintf(stderr, "\ncrash: exception 0x%08lX at stage %ld\n", code, (long)g_stage);
  fflush(stderr);
  /* Terminate here; do not wait for the Windows Error Reporting dialog. */
  return EXCEPTION_EXECUTE_HANDLER;
}

typedef HMODULE probe_lib;
static probe_lib probe_open(const char* path, char* err, size_t n) {
  HMODULE handle = LoadLibraryA(path);
  if (handle == NULL) {
    const unsigned long plain = (unsigned long)GetLastError();
    /* Error 126 means a *dependency* is missing, not the file itself. Retry with
     * the library's own directory as the search base, so jhp8ts.dll is found
     * beside libjhp.dll even when that directory is not on PATH. */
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
/*
 * Hosts must NOT unload this library. libjhp.dll (and the jhp8ts.dll it imports)
 * registers C++ static destructors and atexit handlers; FreeLibrary() unmaps the
 * code while those registrations survive, so the crash lands later, in the
 * process-exit path, as an access violation that looks unrelated to the unload.
 * Windows CI hit exactly that (0xC0000005 after "probe: ok"). Unless the process
 * is going to keep running and load the library again, let the OS reclaim it.
 */
static void probe_close(probe_lib handle) {
  const char* unload = getenv("JHP_PROBE_UNLOAD");
  if (unload != NULL && strcmp(unload, "1") == 0) {
    FreeLibrary(handle);
  } else {
    printf("library left loaded (set JHP_PROBE_UNLOAD=1 to FreeLibrary it)\n");
  }
}
static void* probe_sym(probe_lib handle, const char* name) {
  /* Two hops: MSVC warns when a function pointer is cast straight to void*. */
  return (void*)(uintptr_t)GetProcAddress(handle, name);
}
#else
#  include <dlfcn.h>

static volatile int g_stage = 0;

typedef void* probe_lib;
static probe_lib probe_open(const char* path, char* err, size_t n) {
  void* handle = dlopen(path, RTLD_NOW | RTLD_GLOBAL);
  if (handle == NULL) snprintf(err, n, "dlopen %s: %s", path, dlerror());
  return handle;
}
static void probe_close(probe_lib handle) {
  const char* unload = getenv("JHP_PROBE_UNLOAD");
  if (unload != NULL && strcmp(unload, "1") == 0) {
    dlclose(handle);
  } else {
    printf("library left loaded (set JHP_PROBE_UNLOAD=1 to dlclose it)\n");
  }
}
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

static void stage(int number, const char* what) {
  g_stage = number;
  printf("stage %d: %s\n", number, what);
  fflush(stdout);
}

int main(int argc, char** argv) {
  /* Unbuffered, so anything printed before a crash still reaches the log. */
  setvbuf(stdout, NULL, _IONBF, 0);
  setvbuf(stderr, NULL, _IONBF, 0);
#ifdef _WIN32
  SetUnhandledExceptionFilter(probe_on_crash);
#endif

  if (argc < 2) {
    fprintf(stderr, "usage: %s <document root> [bundle] [library] [appRoot]\n", argv[0]);
    return 2;
  }

  const char* root = argv[1];
  const char* bundle = argc > 2 ? argv[2] : "dist/jhp-embed.cjs";
  const char* app_root = argc > 4 ? argv[4] : argv[1];
#ifdef _WIN32
  const char* library_path = argc > 3 ? argv[3] : "libjhp.dll";
#else
  const char* library_path = argc > 3 ? argv[3] : "libjhp.so";
#endif

  stage(1, "loading the library");
  char load_error[1024] = {0};
  probe_lib handle = probe_open(library_path, load_error, sizeof(load_error));
  if (handle == NULL) {
    fprintf(stderr, "%s\n", load_error);
    return 1;
  }
  printf("library path: %s\n", library_path);

  stage(2, "resolving the six entry points");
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

  if (getenv("JHP_PROBE_LOAD_ONLY") != NULL) {
    printf("probe: load-only ok\n");
    probe_close(handle);
    return 0;
  }

  char root_json[2048];
  char app_root_json[2048];
  char bundle_json[2048];
  char options[8192];
  json_escape(root, root_json, sizeof(root_json));
  json_escape(app_root, app_root_json, sizeof(app_root_json));
  json_escape(bundle, bundle_json, sizeof(bundle_json));
  snprintf(options, sizeof(options),
           "{\"root\":\"%s\",\"appRoot\":\"%s\",\"bundle\":\"%s\","
           "\"values\":{\"display_errors\":\"1\"}}",
           root_json, app_root_json, bundle_json);

  /*
   * Two engines by default: the second one is what catches the process-wide
   * once-only initialisation inside Node (node::InitializeNodeWithArgs and the
   * inspector agent both abort on a second call), which single-engine probes
   * and single-engine hosts never see. JHP_PROBE_ENGINES overrides the count.
   */
  int engines = 2;
  const char* engines_env = getenv("JHP_PROBE_ENGINES");
  if (engines_env != NULL && atoi(engines_env) > 0) engines = atoi(engines_env);
  if (engines > 8) engines = 8;

  char script_json[2048];
  char request[6144];
  json_escape(root, script_json, sizeof(script_json));
  snprintf(request, sizeof(request),
           "{\"method\":\"GET\",\"uri\":\"/?name=Probe\",\"query\":\"name=Probe\","
           "\"scriptFilename\":\"%s/index.jhp\",\"scriptName\":\"/index.jhp\","
           "\"headers\":{\"host\":\"localhost\"},\"protocol\":\"HTTP/1.1\","
           "\"serverSoftware\":\"frankenjhp/0.1.2\",\"body\":\"\"}",
           script_json);

  jhp_engine* pool[8] = {0};
  int built = 0;
  for (int i = 0; i < engines; i++) {
    char error[1024] = {0};
    stage(3, "jhp_engine_new (starts Node, V8 and the isolate)");
    jhp_engine* engine = engine_new(options, error, sizeof(error));
    if (engine == NULL) {
      fprintf(stderr, "jhp_engine_new #%d: %s\n", i + 1, error);
      for (int j = 0; j < built; j++) engine_free(pool[j]);
      return 1;
    }
    pool[built++] = engine;
    printf("engine %d: ready\n", i + 1);

    stage(4, "jhp_engine_exec (renders index.jhp)");
    jhp_result result;
    if (engine_exec(engine, request, &result) != 0) {
      fprintf(stderr, "jhp_engine_exec #%d: %s\n", i + 1,
              result.error ? result.error : "unknown");
      result_free(&result);
      for (int j = 0; j < built; j++) engine_free(pool[j]);
      return 1;
    }
    /* Keep the literal "status: 200" in the line: the CI assertion greps for
     * it, and it is the shortest thing a reader can eyeball in a log. */
    printf("engine %d: status: %d\n", i + 1, result.status);
    if (i == 0) printf("payload head: %.160s\n", result.body ? result.body : "(null)");
    result_free(&result);
  }

  stage(5, "shutting the engine down");
  for (int i = 0; i < built; i++) engine_free(pool[i]);
  probe_close(handle);
  printf("probe: ok\n");
  return 0;
}
