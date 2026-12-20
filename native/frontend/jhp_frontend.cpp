/*
 * jhp front-end — the Windows equivalent of `php.exe`.
 *
 * Every front-end (`jhp.exe`, `jhp-cgi.exe`, `jhpdbg.exe`, `jhp-win.exe`,
 * `jhp-fpm.exe`) is this same ~100 line program, compiled with a different
 * JHP_SAPI_NAME. It links `jhp8ts.dll` (libnode + the JHP engine) and hands
 * control to the shared runtime:
 *
 *     jhp.exe  ──link──►  jhp8ts.dll (V8 + Node + JHP)  ──load──►  jhp-runtime.cjs
 *
 * That is the `php.exe` + `php7.dll` split: one 70 MB runtime DLL, five tiny
 * executables, no duplicated runtime per SAPI.
 *
 * The runtime script is looked up next to the executable (or next to the DLL),
 * and can be overridden with JHP_RUNTIME. JHP_ROOT, if unset, points at the
 * executable's directory so `jhp.ini` and `ext/` are found without touching the
 * current working directory.
 */

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

#ifndef _WIN32
#  include <unistd.h>
#endif

#ifdef _WIN32
#  ifndef BUILDING_NODE_EXTENSION
#    define BUILDING_NODE_EXTENSION 1
#  endif
   // Keep windows.h from defining the min/max macros: <node.h> drags in the v8
   // headers, which use std::min/std::max (MSVC warns C4003 otherwise).
#  define NOMINMAX
#  define WIN32_LEAN_AND_MEAN
#  include <windows.h>
#endif

#include <node.h>

#ifndef JHP_SAPI_NAME
#  define JHP_SAPI_NAME "cli"
#endif

namespace {

/** Directory part of a path ("C:\a\b.exe" -> "C:\a", "/a/b" -> "/a"). */
std::string dirName(const std::string& path) {
  size_t slash = path.find_last_of("/\\");
  if (slash == std::string::npos) return ".";
  if (slash == 0) return path.substr(0, 1);
  return path.substr(0, slash);
}

std::string joinPath(const std::string& dir, const char* name) {
  if (dir.empty()) return std::string(name);
  char last = dir[dir.size() - 1];
  if (last == '/' || last == '\\') return dir + name;
  return dir + "/" + name;
}

/** Absolute path of the running executable. */
std::string executablePath() {
#ifdef _WIN32
  wchar_t buffer[MAX_PATH * 4];
  DWORD length = GetModuleFileNameW(nullptr, buffer, static_cast<DWORD>(sizeof(buffer) / sizeof(buffer[0])));
  if (length == 0) return {};
  int needed = WideCharToMultiByte(CP_UTF8, 0, buffer, static_cast<int>(length), nullptr, 0, nullptr, nullptr);
  std::string out(static_cast<size_t>(needed), '\0');
  WideCharToMultiByte(CP_UTF8, 0, buffer, static_cast<int>(length), out.data(), needed, nullptr, nullptr);
  return out;
#else
  char buffer[4096];
  ssize_t length = readlink("/proc/self/exe", buffer, sizeof(buffer) - 1);
  if (length <= 0) return {};
  buffer[length] = '\0';
  return buffer;
#endif
}

std::string envValue(const char* name) {
  const char* value = std::getenv(name);
  return value ? std::string(value) : std::string();
}

bool fileExists(const std::string& path) {
#ifdef _WIN32
  DWORD attributes = GetFileAttributesA(path.c_str());
  return attributes != INVALID_FILE_ATTRIBUTES && !(attributes & FILE_ATTRIBUTE_DIRECTORY);
#else
  FILE* file = std::fopen(path.c_str(), "rb");
  if (!file) return false;
  std::fclose(file);
  return true;
#endif
}

/**
 * Locates `jhp-runtime.cjs`:
 *   1. JHP_RUNTIME (full path, for custom deployments)
 *   2. next to the executable
 *   3. next to jhp8ts.dll (when the DLL lives in a bin/ directory)
 */
std::string runtimePath(const std::string& exeDir) {
  std::string override = envValue("JHP_RUNTIME");
  if (!override.empty() && fileExists(override)) return override;

  std::string candidate = joinPath(exeDir, "jhp-runtime.cjs");
  if (fileExists(candidate)) return candidate;

#ifdef _WIN32
  HMODULE self = GetModuleHandleW(L"jhp8ts.dll");
  if (self) {
    wchar_t buffer[MAX_PATH * 4];
    DWORD length = GetModuleFileNameW(self, buffer, static_cast<DWORD>(sizeof(buffer) / sizeof(buffer[0])));
    if (length > 0) {
      int needed = WideCharToMultiByte(CP_UTF8, 0, buffer, static_cast<int>(length), nullptr, 0, nullptr, nullptr);
      std::string dllPath(static_cast<size_t>(needed), '\0');
      WideCharToMultiByte(CP_UTF8, 0, buffer, static_cast<int>(length), dllPath.data(), needed, nullptr, nullptr);
      candidate = joinPath(dirName(dllPath), "jhp-runtime.cjs");
      if (fileExists(candidate)) return candidate;
    }
  }
#endif

  return joinPath(exeDir, "jhp-runtime.cjs");
}

void setEnvIfEmpty(const char* name, const std::string& value) {
  if (value.empty()) return;
  if (!envValue(name).empty()) return;
#ifdef _WIN32
  _putenv_s(name, value.c_str());
#else
  setenv(name, value.c_str(), 0);
#endif
}

/**
 * Explains a missing engine bundle instead of letting Node print
 * `Cannot find module '…\jhp-runtime.cjs'` with a requireStack dump.
 *
 * The front-ends are deliberately thin, so copying just jhp.exe (or only the
 * loose binaries out of an artifact) leaves nothing to run.
 */
int reportMissingRuntime(const std::string& path) {
  std::string message = "\njhp: could not find the engine bundle:\n  ";
  message += path.empty() ? std::string("jhp-runtime.cjs") : path;
  message +=
      "\n\n"
      "jhp.exe, jhp-cgi.exe, jhp-fpm.exe, jhpdbg.exe and jhp-win.exe are thin\n"
      "front-ends. Next to them you need:\n"
      "  jhp8ts.dll        the runtime (V8 + Node + the JHP engine)\n"
      "  jhp-runtime.cjs   the JavaScript half of that engine\n"
      "  jhp.ini, ext/     (optional) configuration and extensions\n"
      "\n"
      "This usually means the package was only partially copied.\n"
      "Unpack the full jhp-<version>-win64.zip, or point JHP_RUNTIME at the\n"
      "jhp-runtime.cjs you want to use.\n\n";
  std::fwrite(message.data(), 1, message.size(), stderr);
  std::fflush(stderr);
  return 1;
}

}  // namespace

#ifdef _WIN32

int wmain(int argc, wchar_t** wargv) {
  SetConsoleOutputCP(CP_UTF8);
  SetConsoleCP(CP_UTF8);

  std::vector<std::string> args;
  for (int i = 0; i < argc; i++) {
    int needed = WideCharToMultiByte(CP_UTF8, 0, wargv[i], -1, nullptr, 0, nullptr, nullptr);
    std::string value(static_cast<size_t>(needed > 0 ? needed - 1 : 0), '\0');
    if (needed > 1) {
      WideCharToMultiByte(CP_UTF8, 0, wargv[i], -1, value.data(), needed, nullptr, nullptr);
    }
    args.push_back(value);
  }

  // Prefer the real path of the executable over argv[0]: it is always absolute,
  // so JHP_ROOT and the runtime lookup never depend on how it was invoked.
  std::string exe = executablePath();
  if (exe.empty() && !args.empty()) exe = args[0];
  std::string exeDir = dirName(exe);

  setEnvIfEmpty("JHP_SAPI", JHP_SAPI_NAME);
  setEnvIfEmpty("JHP_ROOT", exeDir);

  const std::string runtime = runtimePath(exeDir);
  if (!fileExists(runtime)) return reportMissingRuntime(runtime);

  std::vector<std::string> nodeArgs;
  nodeArgs.push_back(exe);
  nodeArgs.push_back(runtime);
  for (size_t i = 1; i < args.size(); i++) nodeArgs.push_back(args[i]);

  std::vector<char*> argv;
  argv.reserve(nodeArgs.size() + 1);
  for (auto& arg : nodeArgs) argv.push_back(const_cast<char*>(arg.c_str()));
  argv.push_back(nullptr);

  return node::Start(static_cast<int>(nodeArgs.size()), argv.data());
}

#else

int main(int argc, char** argv) {
  std::string exe = executablePath();
  if (exe.empty() && argc > 0 && argv[0]) exe = argv[0];
  std::string exeDir = dirName(exe);

  setEnvIfEmpty("JHP_SAPI", JHP_SAPI_NAME);
  setEnvIfEmpty("JHP_ROOT", exeDir);

  const std::string runtime = runtimePath(exeDir);
  if (!fileExists(runtime)) return reportMissingRuntime(runtime);

  std::vector<std::string> nodeArgs;
  nodeArgs.push_back(exe);
  nodeArgs.push_back(runtime);
  for (int i = 1; i < argc; i++) nodeArgs.push_back(argv[i]);

  std::vector<char*> sparse;
  sparse.reserve(nodeArgs.size() + 1);
  for (auto& arg : nodeArgs) sparse.push_back(const_cast<char*>(arg.c_str()));
  sparse.push_back(nullptr);

  return node::Start(static_cast<int>(nodeArgs.size()), sparse.data());
}

#endif
