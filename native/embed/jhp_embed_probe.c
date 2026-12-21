/*
 * Minimal dlopen() probe for libjhp — the same calls FrankenJHP makes, in C so
 * a failure points at the library rather than at the host.
 *
 *   cc -o probe native/embed/jhp_embed_probe.c -ldl
 *   LD_LIBRARY_PATH=/path/to/libnode:/path/to/libjhp ./probe <root> [bundle]
 */

#include <dlfcn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "jhp_embed.h"

typedef jhp_engine* (*new_fn)(const char*, char*, size_t);
typedef int (*exec_fn)(jhp_engine*, const char*, jhp_result*);
typedef void (*free_engine_fn)(jhp_engine*);
typedef void (*free_result_fn)(jhp_result*);
typedef const char* (*version_fn)(void);

int main(int argc, char** argv) {
  if (argc < 2) {
    fprintf(stderr, "usage: %s <document root> [bundle] [library]\n", argv[0]);
    return 2;
  }
  const char* root = argv[1];
  const char* bundle = argc > 2 ? argv[2] : "dist/jhp-embed.cjs";
  const char* library_path = argc > 3 ? argv[3] : "libjhp.so";

  void* handle = dlopen(library_path, RTLD_NOW | RTLD_GLOBAL);
  if (handle == NULL) {
    fprintf(stderr, "dlopen %s: %s\n", library_path, dlerror());
    return 1;
  }

  new_fn engine_new = (new_fn)dlsym(handle, "jhp_engine_new");
  exec_fn engine_exec = (exec_fn)dlsym(handle, "jhp_engine_exec");
  free_engine_fn engine_free = (free_engine_fn)dlsym(handle, "jhp_engine_free");
  free_result_fn result_free = (free_result_fn)dlsym(handle, "jhp_result_free");
  version_fn version = (version_fn)dlsym(handle, "jhp_engine_version");
  if (!engine_new || !engine_exec || !engine_free || !result_free || !version) {
    fprintf(stderr, "missing symbols in %s\n", library_path);
    return 1;
  }
  printf("library: %s\n", version());

  char options[4096];
  snprintf(options, sizeof(options),
           "{\"root\":\"%s\",\"appRoot\":\"%s\",\"bundle\":\"%s\","
           "\"values\":{\"display_errors\":\"1\"}}",
           root, argc > 4 ? argv[4] : root, bundle);

  char error[1024] = {0};
  jhp_engine* engine = engine_new(options, error, sizeof(error));
  if (engine == NULL) {
    fprintf(stderr, "jhp_engine_new: %s\n", error);
    return 1;
  }
  printf("engine: ready\n");

  char request[4096];
  snprintf(request, sizeof(request),
           "{\"method\":\"GET\",\"uri\":\"/?name=Probe\",\"query\":\"name=Probe\","
           "\"scriptFilename\":\"%s/index.jhp\",\"scriptName\":\"/index.jhp\","
           "\"headers\":{\"host\":\"localhost\"},\"protocol\":\"HTTP/1.1\","
           "\"serverSoftware\":\"frankenjhp/0.1.0\",\"body\":\"\"}",
           root);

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
  dlclose(handle);
  printf("probe: ok\n");
  return 0;
}
