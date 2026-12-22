/*
 * libjhp — JHP as a shared library.
 *
 * The host (FrankenJHP, Apache, anything) dlopen()s this file, creates one
 * engine per worker and calls jhp_engine_exec() per request. Inside, each
 * engine is:
 *
 *     uv_loop_t + v8::Isolate + node::Environment
 *
 * running `jhp-embed.cjs`, and the request path is a plain function call:
 *
 *     jhp_engine_exec → __jhpCall(json) → runRequest() → {status,headers,body}
 *
 * There is no child process and no socket. JavaScript is asynchronous, so a
 * call pumps the isolate's microtask queue and event loop until the request
 * promise settles — the same synchronous contract PHP gives FrankenPHP.
 *
 * Threading: V8 allows several isolates on several threads as long as each
 * isolate is entered with a v8::Locker. jhp_engine_exec takes the engine lock,
 * enters the isolate and returns before releasing, so an engine can be called
 * from any host thread and is simply serialised.
 */

// Windows headers define min()/max() as macros, which breaks the
// std::numeric_limits<...>::max() calls inside v8's headers (C2589). Nothing
// here needs those macros.
#ifdef _WIN32
#  ifndef NOMINMAX
#    define NOMINMAX
#  endif
#  ifndef WIN32_LEAN_AND_MEAN
#    define WIN32_LEAN_AND_MEAN
#  endif
#endif

#define JHP_EMBED_BUILD 1
#include "jhp_embed.h"

#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

#include <uv.h>
#include <v8.h>

#ifndef BUILDING_NODE_EXTENSION
#  define BUILDING_NODE_EXTENSION 1
#endif
#include <node.h>

namespace {

using Clock = std::chrono::steady_clock;

/** Node has to be initialised once per process, not once per engine. */
std::once_flag g_node_once;
node::MultiIsolatePlatform* g_platform = nullptr;
std::string g_node_bootstrap_error;
bool g_node_bootstrap_ok = false;

const char* const kBundleName = "jhp-embed.cjs";

/**
 * Set JHP_EMBED_TRACE=1 to see which step the host reached. A run that dies
 * without printing the next line died *inside* that step, which is the only way
 * to tell "Node refused to start" from "V8 faulted on Windows" in a CI log.
 */
void Trace(const char* step) {
  static const bool enabled = std::getenv("JHP_EMBED_TRACE") != nullptr;
  if (!enabled) return;
  std::fprintf(stderr, "[jhp-embed] %s\n", step);
  std::fflush(stderr);
}

void DoInitNode() {
  // argv[0] only: extra switches here would change how the host behaves.
  std::vector<std::string> args;
  args.push_back("jhp");

  // The host owns V8's platform, so Node must not initialise V8 itself — that
  // is what `kNoInitializeV8` / `kNoInitializeNodeV8Platform` are for, and it
  // keeps the order V8 insists on (platform, then V8).
#if NODE_MAJOR_VERSION >= 20
  using InitFlags = node::ProcessInitializationFlags::Flags;
#else
  using InitFlags = node::ProcessFlags::Flags;
#endif
  const InitFlags flags = static_cast<InitFlags>(
      InitFlags::kNoDefaultSignalHandling | InitFlags::kNoInitializeV8 |
      InitFlags::kNoInitializeNodeV8Platform);
  Trace("init: InitializeOncePerProcess");
  // Node 18 hands back a unique_ptr, Node 20+ a shared_ptr — `auto` plus `->`
  // works for both, so this does not need a version branch.
  auto init = node::InitializeOncePerProcess(args, flags);
  Trace("init: InitializeOncePerProcess returned");
  const bool early = init->early_return();
  if (early) {
    g_node_bootstrap_error = "node refused to start";
    return;
  }

  Trace("init: MultiIsolatePlatform::Create");
  std::unique_ptr<node::MultiIsolatePlatform> platform = node::MultiIsolatePlatform::Create(4);
  g_platform = platform.release();
  Trace("init: V8::InitializePlatform");
  v8::V8::InitializePlatform(g_platform);
  Trace("init: V8::Initialize");
  v8::V8::Initialize();
  Trace("init: done");
  g_node_bootstrap_ok = true;
}

/**
 * Initialises Node and V8 exactly once for the whole process.
 *
 * Workers call this concurrently from their own threads when a host starts a
 * whole pool at once, so this has to be the guarded entry point: Node aborts
 * with `Assertion !init_called.exchange(true) failed` on the second call, and
 * that crash happens inside the second worker, far from the cause.
 */
void InitNodeOnce() { std::call_once(g_node_once, DoInitNode); }

std::string JsonEscape(const std::string& value) {
  std::string out;
  out.reserve(value.size() + 8);
  for (char ch : value) {
    unsigned char c = static_cast<unsigned char>(ch);
    switch (c) {
      case '"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default:
        if (c < 0x20) {
          char buf[7];
          std::snprintf(buf, sizeof(buf), "\\u%04x", c);
          out += buf;
        } else {
          out += static_cast<char>(c);
        }
    }
  }
  return out;
}

std::string Str(v8::Isolate* isolate, v8::Local<v8::Value> value) {
  if (value.IsEmpty() || !value->IsString()) return std::string();
  v8::String::Utf8Value utf8(isolate, value);
  if (*utf8 == nullptr) return std::string();
  return std::string(*utf8, utf8.length());
}

/** State shared with the promise callbacks of a single request. */
struct CallState {
  std::atomic<bool> done{false};
  bool failed = false;
  std::string payload;   // JSON from the JS side
  std::string message;   // error text
};

void ResolveCallback(const v8::FunctionCallbackInfo<v8::Value>& info) {
  auto* state = static_cast<CallState*>(info.Data().As<v8::External>()->Value());
  v8::Isolate* isolate = info.GetIsolate();
  state->payload = Str(isolate, info[0]);
  state->done.store(true);
}

void RejectCallback(const v8::FunctionCallbackInfo<v8::Value>& info) {
  auto* state = static_cast<CallState*>(info.Data().As<v8::External>()->Value());
  v8::Isolate* isolate = info.GetIsolate();
  v8::String::Utf8Value text(isolate, info[0]);
  state->message = *text ? std::string(*text, text.length()) : "request failed";
  state->failed = true;
  state->done.store(true);
}

}  // namespace

struct jhp_engine {
  std::mutex mu;
  std::string root;
  std::string ini;
  std::string app_root;
  std::string bundle;
  std::vector<std::pair<std::string, std::string>> values;

  uv_loop_t loop;
  bool loop_ready = false;
  v8::Isolate* isolate = nullptr;
  node::IsolateData* isolate_data = nullptr;
  node::Environment* env = nullptr;
  v8::Global<v8::Context> context;
  v8::Global<v8::Function> call;
  bool initialised = false;
  bool ready = false;
  std::string last_error;
};

namespace {

/**
 * Builds the bootstrap script: it requires the bundle and exposes two globals,
 * `__jhpInit(json)` and `__jhpCall(json)`. Keeping the glue in JS means the
 * C++ side only moves strings.
 */
std::string AbsolutePath(const std::string& path) {
  std::error_code ec;
  auto abs = std::filesystem::absolute(path, ec);
  if (ec) return path;
  return abs.lexically_normal().string();
}

std::string BootstrapScript(const std::string& bundle_path) {
  // The embedder main script has no CJS loader of its own, so build one that
  // resolves like a normal `require` from the bundle's own directory. Failures
  // are caught here on purpose: an uncaught error in the embedder main would
  // abort the whole host process instead of failing this one engine.
  return std::string(
             "(() => {\n"
             "  try {\n"
             "    const { createRequire } = require('module');\n"
             "    const bundle = ") +
         "\"" + JsonEscape(bundle_path) + "\";\n" +
         "    const mod = createRequire(bundle)(bundle);\n"
         "    globalThis.__jhpModule = mod;\n"
         "    globalThis.__jhpInit = (json) => mod.init(json);\n"
         "    globalThis.__jhpCall = (json) => mod.handle(json);\n"
         "  } catch (error) {\n"
         "    globalThis.__jhpBootError = String((error && error.stack) || error);\n"
         "  }\n"
         "})();\n";
}

/** Reads a global string property; empty when absent or not a string. */
std::string GetGlobalString(v8::Isolate* isolate, v8::Local<v8::Context> context,
                            const char* name) {
  v8::Local<v8::String> key =
      v8::String::NewFromUtf8(isolate, name, v8::NewStringType::kInternalized).ToLocalChecked();
  v8::Local<v8::Value> value;
  if (!context->Global()->Get(context, key).ToLocal(&value) || !value->IsString()) {
    return std::string();
  }
  v8::String::Utf8Value text(isolate, value);
  return text.length() > 0 ? std::string(*text, static_cast<size_t>(text.length()))
                           : std::string();
}

bool SetGlobalFunction(v8::Isolate* isolate, v8::Local<v8::Context> context,
                       const char* name, v8::Global<v8::Function>* out) {
  v8::Local<v8::String> key =
      v8::String::NewFromUtf8(isolate, name, v8::NewStringType::kInternalized).ToLocalChecked();
  v8::Local<v8::Value> value = context->Global()->Get(context, key).ToLocalChecked();
  if (!value->IsFunction()) return false;
  out->Reset(isolate, value.As<v8::Function>());
  return true;
}

/** Initialises V8/Node for this engine. Caller holds the engine lock. */
void StartEngine(jhp_engine* engine) {
  if (engine->ready) return;
  InitNodeOnce();
  if (!g_node_bootstrap_ok) {
    engine->last_error = g_node_bootstrap_error.empty() ? "node initialisation failed"
                                                        : g_node_bootstrap_error;
    return;
  }

  Trace("engine: uv_loop_init");
  if (uv_loop_init(&engine->loop) != 0) {
    engine->last_error = "uv_loop_init failed";
    return;
  }
  engine->loop_ready = true;

  Trace("engine: ArrayBufferAllocator::Create");
  std::unique_ptr<node::ArrayBufferAllocator> allocator = node::ArrayBufferAllocator::Create();
  Trace("engine: NewIsolate");
  engine->isolate = node::NewIsolate(std::move(allocator), &engine->loop, g_platform);
  if (engine->isolate == nullptr) {
    engine->last_error = "node::NewIsolate failed";
    return;
  }
  engine->isolate->SetCaptureStackTraceForUncaughtExceptions(true);

  v8::Locker locker(engine->isolate);
  v8::Isolate::Scope isolate_scope(engine->isolate);
  v8::HandleScope handle_scope(engine->isolate);
  v8::Local<v8::Context> context = v8::Context::New(engine->isolate);
  v8::Context::Scope context_scope(context);

  std::vector<std::string> args;
  args.push_back("jhp");
  args.push_back("--embed");
  std::vector<std::string> exec_args;

  // Node 18, 20 and 22 all take an IsolateData here; only the 19/20 dev window
  // had an isolate+loop overload, and it is gone again in 22.
  Trace("engine: CreateIsolateData");
  engine->isolate_data =
      node::CreateIsolateData(engine->isolate, &engine->loop, g_platform);
  if (engine->isolate_data == nullptr) {
    engine->last_error = "node::CreateIsolateData failed";
    return;
  }
  Trace("engine: CreateEnvironment");
  // kNoCreateInspector: one InspectorAgent per process is all Node allows
  // (its io thread flag is a process-wide once-flag), so every environment
  // after the first aborts inside Agent::Start if the inspector is requested.
  // A template engine has nothing to debug over the inspector anyway.
  engine->env = node::CreateEnvironment(
      engine->isolate_data, context, args, exec_args,
      static_cast<node::EnvironmentFlags::Flags>(
          node::EnvironmentFlags::kNoCreateInspector));
  if (engine->env == nullptr) {
    engine->last_error = "node::CreateEnvironment failed";
    return;
  }

  engine->context.Reset(engine->isolate, context);

  const std::string bundle_abs = AbsolutePath(engine->bundle);
  const std::string script = BootstrapScript(bundle_abs);
  Trace("engine: LoadEnvironment(bundle)");
  v8::MaybeLocal<v8::Value> loaded = node::LoadEnvironment(engine->env, script.c_str());
  Trace("engine: bundle evaluated");
  if (loaded.IsEmpty()) {
    engine->last_error = "loading " + engine->bundle + " failed";
    return;
  }

  if (!SetGlobalFunction(engine->isolate, context, "__jhpCall", &engine->call)) {
    const std::string boot_error = GetGlobalString(engine->isolate, context, "__jhpBootError");
    engine->last_error = boot_error.empty()
                             ? "jhp-embed.cjs does not expose __jhpCall"
                             : "loading " + engine->bundle + " failed: " + boot_error;
    return;
  }

  engine->ready = true;
  Trace("engine: ready");
}

/** Drives the isolate until `state` settles. */
void PumpUntilDone(jhp_engine* engine, CallState* state, std::chrono::milliseconds budget) {
  const auto deadline = Clock::now() + budget;
  v8::Isolate* isolate = engine->isolate;
  while (!state->done.load()) {
    {
      // libuv callbacks may touch V8 (timers, fs), so pump them inside the
      // isolate scope as well.
      v8::Locker locker(isolate);
      v8::Isolate::Scope isolate_scope(isolate);
      isolate->PerformMicrotaskCheckpoint();
      uv_run(&engine->loop, UV_RUN_NOWAIT);
    }
    if (state->done.load()) break;
    if (Clock::now() >= deadline) {
      state->failed = true;
      state->message = "request timed out inside the JHP engine";
      state->done.store(true);
      break;
    }
    // Nothing pending but the promise is not settled yet: let timers/IO settle.
    uv_sleep(1);
  }
}

/** Calls a global function returning a promise and waits for it. */
bool CallJs(jhp_engine* engine, const char* global_name, const std::string& argument,
            CallState* state, std::chrono::milliseconds budget) {
  v8::Isolate* isolate = engine->isolate;
  v8::Locker locker(isolate);
  v8::Isolate::Scope isolate_scope(isolate);
  v8::HandleScope handle_scope(isolate);
  v8::Local<v8::Context> context = engine->context.Get(isolate);
  v8::Context::Scope context_scope(context);

  v8::Local<v8::String> key =
      v8::String::NewFromUtf8(isolate, global_name, v8::NewStringType::kInternalized)
          .ToLocalChecked();
  v8::Local<v8::Value> callee = context->Global()->Get(context, key).ToLocalChecked();
  if (!callee->IsFunction()) {
    state->failed = true;
    state->message = std::string(global_name) + " is missing";
    state->done.store(true);
    return false;
  }

  v8::Local<v8::String> payload =
      v8::String::NewFromUtf8(isolate, argument.c_str(), v8::NewStringType::kNormal,
                              static_cast<int>(argument.size()))
          .ToLocalChecked();
  v8::Local<v8::Value> argv[1] = {payload};
  v8::MaybeLocal<v8::Value> called =
      callee.As<v8::Function>()->Call(context, context->Global(), 1, argv);
  if (called.IsEmpty()) {
    state->failed = true;
    state->message = std::string(global_name) + " threw";
    state->done.store(true);
    return false;
  }

  v8::Local<v8::Value> result = called.ToLocalChecked();
  if (!result->IsPromise()) {
    // `init()` is synchronous; treat its value as the payload.
    state->payload = Str(isolate, result);
    state->done.store(true);
    return true;
  }

  v8::Local<v8::External> data = v8::External::New(isolate, state);
  v8::Local<v8::Function> on_ok = v8::Function::New(context, ResolveCallback, data).ToLocalChecked();
  v8::Local<v8::Function> on_err =
      v8::Function::New(context, RejectCallback, data).ToLocalChecked();
  v8::Local<v8::Promise> promise = result.As<v8::Promise>();
  v8::MaybeLocal<v8::Promise> chained = promise->Then(context, on_ok, on_err);
  if (chained.IsEmpty()) {
    state->failed = true;
    state->message = "attaching promise handlers failed";
    state->done.store(true);
    return false;
  }

  // The promise callbacks run on this thread when the microtasks are drained,
  // so pumping can release the locker between slices.
  PumpUntilDone(engine, state, budget);
  return !state->failed;
}

char* CopyString(const std::string& value, size_t* length) {
  char* buffer = static_cast<char*>(std::malloc(value.size() + 1));
  if (buffer == nullptr) return nullptr;
  std::memcpy(buffer, value.c_str(), value.size() + 1);
  if (length != nullptr) *length = value.size();
  return buffer;
}

}  // namespace

extern "C" {

jhp_engine* jhp_engine_new(const char* options_json, char* err, size_t err_size) {
  auto set_error = [&](const std::string& message) {
    if (err != nullptr && err_size > 0) {
      size_t n = message.size() < err_size - 1 ? message.size() : err_size - 1;
      std::memcpy(err, message.c_str(), n);
      err[n] = '\0';
    }
  };

  if (options_json == nullptr) {
    set_error("options_json is required");
    return nullptr;
  }

  auto* engine = new jhp_engine();
  // The JS side parses the options; grab the few fields C++ needs itself so a
  // malformed blob fails loudly instead of silently serving the wrong root.
  const std::string options(options_json);
  auto field = [&](const char* name) -> std::string {
    const std::string pattern = std::string("\"") + name + "\"";
    size_t at = options.find(pattern);
    if (at == std::string::npos) return std::string();
    at = options.find(':', at + pattern.size());
    if (at == std::string::npos) return std::string();
    at = options.find('"', at);
    if (at == std::string::npos) return std::string();
    std::string value;
    for (size_t i = at + 1; i < options.size(); ++i) {
      char ch = options[i];
      if (ch == '\\' && i + 1 < options.size()) {
        char next = options[++i];
        switch (next) {
          case 'n': value += '\n'; break;
          case 'r': value += '\r'; break;
          case 't': value += '\t'; break;
          case '"': value += '"'; break;
          case '\\': value += '\\'; break;
          case '/': value += '/'; break;
          default: value += next; break;
        }
        continue;
      }
      if (ch == '"') break;
      value += ch;
    }
    return value;
  };

  engine->root = field("root");
  engine->ini = field("ini");
  engine->app_root = field("appRoot");
  engine->bundle = field("bundle");
  if (engine->root.empty()) {
    set_error("options_json needs a \"root\"");
    delete engine;
    return nullptr;
  }
  if (engine->app_root.empty()) engine->app_root = engine->root;
  if (engine->bundle.empty()) {
    // Prefer the build output (dist/), fall back to a bundle shipped flat in
    // the app root — both layouts exist in the wild.
    std::error_code ec;
    const std::string dist = engine->app_root + "/dist/" + kBundleName;
    engine->bundle = std::filesystem::exists(dist, ec) ? dist
                                                      : engine->app_root + "/" + kBundleName;
  }

  std::lock_guard<std::mutex> guard(engine->mu);
  StartEngine(engine);
  if (!engine->ready) {
    set_error(engine->last_error);
    delete engine;
    return nullptr;
  }

  // Hand the JS side the same options it was built with (values included).
  CallState state;
  if (!CallJs(engine, "__jhpInit", options, &state, std::chrono::seconds(30)) || state.failed) {
    set_error(state.message.empty() ? "jhp init failed" : state.message);
    delete engine;
    return nullptr;
  }
  engine->initialised = true;
  return engine;
}

int jhp_engine_exec(jhp_engine* engine, const char* request_json, jhp_result* out) {
  if (out != nullptr) {
    std::memset(out, 0, sizeof(*out));
  }
  if (engine == nullptr || request_json == nullptr || out == nullptr) {
    return -1;
  }

  std::lock_guard<std::mutex> guard(engine->mu);
  if (!engine->ready || !engine->initialised) {
    out->error = CopyString("engine is not ready", nullptr);
    return -1;
  }

  CallState state;
  if (!CallJs(engine, "__jhpCall", request_json, &state, std::chrono::seconds(60)) ||
      state.failed) {
    out->error = CopyString(state.message.empty() ? "request failed" : state.message, nullptr);
    return -1;
  }

  // The payload is {"status":200,"headers":"...","body":"<base64>"}; the host
  // decodes it, so keep the envelope intact and let Go own the JSON parsing.
  // {"status":200,...}
  int status = 200;
  size_t at = state.payload.find("\"status\"");
  if (at != std::string::npos) {
    at = state.payload.find(':', at);
    if (at != std::string::npos) {
      int parsed = std::atoi(state.payload.c_str() + at + 1);
      if (parsed >= 100 && parsed <= 599) status = parsed;
    }
  }
  out->status = status;
  out->body = CopyString(state.payload, &out->body_len);
  out->headers = nullptr;
  out->headers_len = 0;
  return 0;
}

void jhp_result_free(jhp_result* result) {
  if (result == nullptr) return;
  std::free(result->headers);
  std::free(result->body);
  std::free(result->error);
  result->headers = nullptr;
  result->body = nullptr;
  result->error = nullptr;
  result->headers_len = 0;
  result->body_len = 0;
  result->status = 0;
}

void jhp_engine_free(jhp_engine* engine) {
  if (engine == nullptr) return;
  {
    std::lock_guard<std::mutex> guard(engine->mu);
    if (engine->isolate != nullptr) {
      {
        // Globals have to be reset while the isolate is still alive and locked;
        // Isolate::Dispose() has to happen *after* Isolate::Scope has exited.
        v8::Locker locker(engine->isolate);
        v8::Isolate::Scope isolate_scope(engine->isolate);
        if (engine->env != nullptr) {
          Trace("free: node::Stop");
          node::Stop(engine->env);
          Trace("free: node::FreeEnvironment");
          node::FreeEnvironment(engine->env);
          engine->env = nullptr;
        }
        if (engine->isolate_data != nullptr) {
          Trace("free: node::FreeIsolateData");
          node::FreeIsolateData(engine->isolate_data);
          engine->isolate_data = nullptr;
        }
        Trace("free: reset globals");
        engine->call.Reset();
        engine->context.Reset();
      }
      // The platform has to keep knowing this isolate while it is torn down:
      // V8 keeps posting tasks to it, and Node 26's NodePlatform::ForIsolate()
      // CHECKs that a registration exists. node.h also says UnregisterIsolate()
      // belongs right after the disposal — before the address can be handed out
      // again. `MultiIsolatePlatform::DisposeIsolate()` is exactly that sequence
      // (Deinitialize, Unregister, Free), so call it instead of hand-rolling the
      // order: unregistering first makes V8 abort inside Dispose().
      Trace("free: platform->DisposeIsolate");
      g_platform->DisposeIsolate(engine->isolate);
      engine->isolate = nullptr;
    }
    if (engine->loop_ready) {
      Trace("free: uv_loop_close");
      uv_run(&engine->loop, UV_RUN_NOWAIT);
      uv_loop_close(&engine->loop);
      engine->loop_ready = false;
    }
  }
  Trace("free: done");
  delete engine;
}

const char* jhp_engine_version(void) { return "JHP embed 0.2.0"; }

int jhp_engine_ready(jhp_engine* engine) {
  if (engine == nullptr) return 0;
  std::lock_guard<std::mutex> guard(engine->mu);
  return engine->ready ? 1 : 0;
}

}  // extern "C"
