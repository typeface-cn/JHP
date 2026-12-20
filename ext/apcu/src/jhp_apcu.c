/*
 * jhp_apcu — userland cache for JHP, modelled on PHP's APCu extension.
 *
 *   apcu_store(key, value[, ttl])   → bool     store/overwrite
 *   apcu_add(key, value[, ttl])     → bool     store only if absent
 *   apcu_fetch(key)                 → any|undefined
 *   apcu_exists(key)                → bool
 *   apcu_delete(key)                → bool
 *   apcu_clear()                    → bool
 *   apcu_count()                    → int      number of live entries
 *   apcu_enabled()                  → bool
 *   apcu_cache_info()               → array    { num_entries, hits, misses, memory_size? }
 *   apcu_sma_info()                 → array    { num_seg, seg_size }  (compat shim)
 *
 * Entries live in the JHP process that loaded the extension: they are shared by
 * every request served by that process (CLI run, FPM worker, Apache engine
 * thread) and are **not** shared between processes — exactly like APCu, which
 * is per-PHP-worker shared memory.
 *
 * Values are kept alive with a strong Node-API reference, so any JS value can
 * be cached: strings, numbers, objects, arrays, functions.
 */

#if !defined(_WIN32) && !defined(_POSIX_C_SOURCE)
#  define _POSIX_C_SOURCE 200809L
#endif

/* Addons import the napi_* API from the host; on Windows that only happens when
 * BUILDING_NODE_EXTENSION is set, otherwise node_api.h declares them dllexport
 * and the link fails. node-gyp passes this define; we do the same here so the
 * source also builds correctly when compiled by hand. */
#if defined(_WIN32) && !defined(BUILDING_NODE_EXTENSION)
#  define BUILDING_NODE_EXTENSION 1
#endif

#include <node_api.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#define JHP_APCU_VERSION "jhp-apcu/0.1.0"
#define JHP_APCU_BUCKETS 1024

/* Cached value: primitives are copied, objects are kept alive by a reference. */
typedef enum {
  APCU_UNDEFINED = 0,
  APCU_NULL = 1,
  APCU_BOOLEAN = 2,
  APCU_NUMBER = 3,
  APCU_STRING = 4,
  APCU_REFERENCE = 5
} apcu_type;

typedef struct {
  apcu_type type;
  int boolean;
  double number;
  char *string;
  napi_ref reference;
} apcu_value;

typedef struct apcu_entry {
  char *key;
  apcu_value value;
  double expires_at; /* ms since epoch, 0 = never */
  struct apcu_entry *next;
} apcu_entry;

typedef struct {
  apcu_entry *buckets[JHP_APCU_BUCKETS];
  uint64_t entries;
  uint64_t hits;
  uint64_t misses;
} apcu_store_t;

static apcu_store_t g_store;

/* ------------------------------------------------------------------ helpers */

static double now_ms(void) {
  struct timespec ts;
#ifdef _WIN32
  timespec_get(&ts, TIME_UTC);
#else
  clock_gettime(CLOCK_REALTIME, &ts);
#endif
  return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1000000.0;
}

static uint32_t hash_key(const char *key) {
  /* FNV-1a */
  uint32_t hash = 2166136261u;
  for (const unsigned char *p = (const unsigned char *)key; *p; p++) {
    hash ^= (uint32_t)*p;
    hash *= 16777619u;
  }
  return hash;
}

static int entry_expired(const apcu_entry *entry, double now) {
  return entry->expires_at > 0.0 && entry->expires_at <= now;
}

static apcu_entry **bucket_for(const char *key) {
  return &g_store.buckets[hash_key(key) % JHP_APCU_BUCKETS];
}

static apcu_entry *find_entry(apcu_entry **bucket, const char *key) {
  apcu_entry *entry = *bucket;
  while (entry) {
    if (strcmp(entry->key, key) == 0) return entry;
    entry = entry->next;
  }
  return NULL;
}

static void release_value(napi_env env, apcu_value *value) {
  if (value->type == APCU_REFERENCE && value->reference) {
    napi_delete_reference(env, value->reference);
  }
  free(value->string);
  memset(value, 0, sizeof(*value));
}

/** Copies a JS value into `out`; returns 0 on failure (exception thrown). */
static int capture_value(napi_env env, napi_value input, apcu_value *out) {
  napi_valuetype type;
  memset(out, 0, sizeof(*out));
  if (napi_typeof(env, input, &type) != napi_ok) return 0;

  switch (type) {
    case napi_undefined:
      out->type = APCU_UNDEFINED;
      return 1;
    case napi_null:
      out->type = APCU_NULL;
      return 1;
    case napi_boolean: {
      bool flag = false;
      if (napi_get_value_bool(env, input, &flag) != napi_ok) return 0;
      out->type = APCU_BOOLEAN;
      out->boolean = flag ? 1 : 0;
      return 1;
    }
    case napi_number:
      out->type = APCU_NUMBER;
      return napi_get_value_double(env, input, &out->number) == napi_ok;
    case napi_string: {
      size_t length = 0;
      if (napi_get_value_string_utf8(env, input, NULL, 0, &length) != napi_ok) return 0;
      out->string = (char *)malloc(length + 1);
      if (!out->string) {
        napi_throw_error(env, NULL, "out of memory");
        return 0;
      }
      if (napi_get_value_string_utf8(env, input, out->string, length + 1, &length) != napi_ok) {
        free(out->string);
        out->string = NULL;
        return 0;
      }
      out->type = APCU_STRING;
      return 1;
    }
    default:
      if (napi_create_reference(env, input, 1, &out->reference) != napi_ok) {
        napi_throw_error(env, NULL, "cannot reference cached value");
        return 0;
      }
      out->type = APCU_REFERENCE;
      return 1;
  }
}

/** Rebuilds a JS value from a cached entry. */
static int restore_value(napi_env env, const apcu_value *value, napi_value *out) {
  switch (value->type) {
    case APCU_UNDEFINED:
      return napi_get_undefined(env, out) == napi_ok;
    case APCU_NULL:
      return napi_get_null(env, out) == napi_ok;
    case APCU_BOOLEAN:
      return napi_get_boolean(env, value->boolean != 0, out) == napi_ok;
    case APCU_NUMBER:
      return napi_create_double(env, value->number, out) == napi_ok;
    case APCU_STRING:
      return napi_create_string_utf8(env, value->string ? value->string : "", NAPI_AUTO_LENGTH, out) == napi_ok;
    case APCU_REFERENCE:
      return napi_get_reference_value(env, value->reference, out) == napi_ok;
    default:
      return napi_get_undefined(env, out) == napi_ok;
  }
}

static void free_entry(napi_env env, apcu_entry *entry) {
  release_value(env, &entry->value);
  free(entry->key);
  free(entry);
}

/** Unlinks `target` from `bucket` and frees it. */
static void unlink_entry(napi_env env, apcu_entry **bucket, apcu_entry *target) {
  apcu_entry **cursor = bucket;
  while (*cursor) {
    if (*cursor == target) {
      *cursor = target->next;
      free_entry(env, target);
      return;
    }
    cursor = &(*cursor)->next;
  }
}

/** Drops every expired entry; returns how many were removed. */
static uint64_t purge_expired(napi_env env) {
  double now = now_ms();
  uint64_t removed = 0;
  for (size_t i = 0; i < JHP_APCU_BUCKETS; i++) {
    apcu_entry **cursor = &g_store.buckets[i];
    while (*cursor) {
      apcu_entry *entry = *cursor;
      if (entry_expired(entry, now)) {
        *cursor = entry->next;
        free_entry(env, entry);
        removed++;
      } else {
        cursor = &entry->next;
      }
    }
  }
  g_store.entries -= removed;
  return removed;
}

static int get_key(napi_env env, napi_value value, char **out) {
  napi_valuetype type;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_string) {
    napi_throw_type_error(env, NULL, "cache key must be a string");
    return 0;
  }
  size_t length = 0;
  if (napi_get_value_string_utf8(env, value, NULL, 0, &length) != napi_ok) return 0;

  char *buffer = (char *)malloc(length + 1);
  if (!buffer) {
    napi_throw_error(env, NULL, "out of memory");
    return 0;
  }
  if (napi_get_value_string_utf8(env, value, buffer, length + 1, &length) != napi_ok) {
    free(buffer);
    return 0;
  }
  *out = buffer;
  return 1;
}

/* ---------------------------------------------------------------- functions */

static napi_value ApcuEnabled(napi_env env, napi_callback_info info) {
  napi_value result;
  (void)info;
  napi_get_boolean(env, true, &result);
  return result;
}

/** Shared implementation of apcu_store (overwrite=1) and apcu_add (0). */
static napi_value store_impl(napi_env env, napi_callback_info info, int overwrite) {
  size_t argc = 3;
  napi_value argv[3];
  napi_value result;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 2) {
    napi_throw_type_error(env, NULL, "apcu_store(key, value[, ttl]) expects 2 or 3 arguments");
    return NULL;
  }

  char *key = NULL;
  if (!get_key(env, argv[0], &key)) return NULL;

  double ttl = 0;
  if (argc >= 3) {
    napi_valuetype ttl_type;
    napi_typeof(env, argv[2], &ttl_type);
    if (ttl_type == napi_number) napi_get_value_double(env, argv[2], &ttl);
  }

  double now = now_ms();
  apcu_entry **bucket = bucket_for(key);
  apcu_entry *existing = find_entry(bucket, key);

  if (existing && entry_expired(existing, now)) {
    unlink_entry(env, bucket, existing);
    existing = NULL;
  }
  if (existing && !overwrite) {
    free(key);
    napi_get_boolean(env, false, &result);
    return result;
  }

  apcu_value stored;
  if (!capture_value(env, argv[1], &stored)) {
    free(key);
    return NULL;
  }

  if (existing) {
    release_value(env, &existing->value);
    existing->value = stored;
    existing->expires_at = ttl > 0 ? now + ttl * 1000.0 : 0.0;
    free(key);
  } else {
    apcu_entry *entry = (apcu_entry *)calloc(1, sizeof(apcu_entry));
    if (!entry) {
      release_value(env, &stored);
      free(key);
      napi_throw_error(env, NULL, "out of memory");
      return NULL;
    }
    entry->key = key;
    entry->value = stored;
    entry->expires_at = ttl > 0 ? now + ttl * 1000.0 : 0.0;
    entry->next = *bucket;
    *bucket = entry;
    g_store.entries++;
  }

  napi_get_boolean(env, true, &result);
  return result;
}

static napi_value ApcuStore(napi_env env, napi_callback_info info) {
  return store_impl(env, info, 1);
}

static napi_value ApcuAdd(napi_env env, napi_callback_info info) {
  return store_impl(env, info, 0);
}

static napi_value ApcuFetch(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_value result;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
    napi_throw_type_error(env, NULL, "apcu_fetch(key) expects 1 argument");
    return NULL;
  }

  char *key = NULL;
  if (!get_key(env, argv[0], &key)) return NULL;

  apcu_entry **bucket = bucket_for(key);
  apcu_entry *entry = find_entry(bucket, key);
  if (entry && entry_expired(entry, now_ms())) {
    unlink_entry(env, bucket, entry);
    entry = NULL;
  }

  if (!entry) {
    g_store.misses++;
    free(key);
    napi_get_undefined(env, &result);
    return result;
  }

  g_store.hits++;
  free(key);
  if (!restore_value(env, &entry->value, &result)) {
    napi_get_undefined(env, &result);
  }
  return result;
}

static napi_value ApcuExists(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_value result;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
    napi_throw_type_error(env, NULL, "apcu_exists(key) expects 1 argument");
    return NULL;
  }

  char *key = NULL;
  if (!get_key(env, argv[0], &key)) return NULL;

  apcu_entry **bucket = bucket_for(key);
  apcu_entry *entry = find_entry(bucket, key);
  if (entry && entry_expired(entry, now_ms())) {
    unlink_entry(env, bucket, entry);
    entry = NULL;
  }
  free(key);
  napi_get_boolean(env, entry != NULL, &result);
  return result;
}

static napi_value ApcuDelete(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_value result;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
    napi_throw_type_error(env, NULL, "apcu_delete(key) expects 1 argument");
    return NULL;
  }

  char *key = NULL;
  if (!get_key(env, argv[0], &key)) return NULL;

  apcu_entry **bucket = bucket_for(key);
  apcu_entry *entry = find_entry(bucket, key);
  if (entry) {
    unlink_entry(env, bucket, entry);
    g_store.entries--;
  }
  free(key);
  napi_get_boolean(env, entry != NULL, &result);
  return result;
}

static napi_value ApcuClear(napi_env env, napi_callback_info info) {
  napi_value result;
  (void)info;
  for (size_t i = 0; i < JHP_APCU_BUCKETS; i++) {
    apcu_entry *entry = g_store.buckets[i];
    while (entry) {
      apcu_entry *next = entry->next;
      free_entry(env, entry);
      entry = next;
    }
    g_store.buckets[i] = NULL;
  }
  g_store.entries = 0;
  g_store.hits = 0;
  g_store.misses = 0;
  napi_get_boolean(env, true, &result);
  return result;
}

static napi_value ApcuCount(napi_env env, napi_callback_info info) {
  napi_value result;
  (void)info;
  purge_expired(env);
  napi_create_double(env, (double)g_store.entries, &result);
  return result;
}

static napi_value ApcuCacheInfo(napi_env env, napi_callback_info info) {
  napi_value result;
  napi_value value;
  (void)info;
  purge_expired(env);

  napi_create_object(env, &result);

  napi_create_double(env, (double)g_store.entries, &value);
  napi_set_named_property(env, result, "num_entries", value);

  napi_create_double(env, (double)g_store.hits, &value);
  napi_set_named_property(env, result, "num_hits", value);

  napi_create_double(env, (double)g_store.misses, &value);
  napi_set_named_property(env, result, "num_misses", value);

  napi_create_string_utf8(env, JHP_APCU_VERSION, NAPI_AUTO_LENGTH, &value);
  napi_set_named_property(env, result, "version", value);

  return result;
}

static napi_value ApcuSmaInfo(napi_env env, napi_callback_info info) {
  napi_value result;
  napi_value value;
  (void)info;
  napi_create_object(env, &result);
  napi_create_double(env, 1, &value);
  napi_set_named_property(env, result, "num_seg", value);
  napi_create_double(env, (double)g_store.entries, &value);
  napi_set_named_property(env, result, "num_entries", value);
  return result;
}

static napi_value ApcuVersion(napi_env env, napi_callback_info info) {
  napi_value result;
  (void)info;
  napi_create_string_utf8(env, JHP_APCU_VERSION, NAPI_AUTO_LENGTH, &result);
  return result;
}

/* ------------------------------------------------------------- registration */

static napi_value Init(napi_env env, napi_value exports) {
  memset(&g_store, 0, sizeof(g_store));

  const struct {
    const char *name;
    napi_callback callback;
  } functions[] = {
      {"apcu_store", ApcuStore},
      {"apcu_add", ApcuAdd},
      {"apcu_fetch", ApcuFetch},
      {"apcu_exists", ApcuExists},
      {"apcu_delete", ApcuDelete},
      {"apcu_clear", ApcuClear},
      {"apcu_count", ApcuCount},
      {"apcu_enabled", ApcuEnabled},
      {"apcu_cache_info", ApcuCacheInfo},
      {"apcu_sma_info", ApcuSmaInfo},
      {"apcu_version", ApcuVersion},
  };

  for (size_t i = 0; i < sizeof(functions) / sizeof(functions[0]); i++) {
    napi_value fn;
    if (napi_create_function(env, functions[i].name, NAPI_AUTO_LENGTH, functions[i].callback, NULL, &fn) != napi_ok) {
      return NULL;
    }
    napi_set_named_property(env, exports, functions[i].name, fn);
  }

  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
