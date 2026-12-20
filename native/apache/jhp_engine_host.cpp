/*
 * In-process engine host for `jhp8apache2_4.dll`.
 *
 * Apache on Windows is multi-threaded and V8 is not, so the module keeps one
 * engine thread per httpd process: that thread calls node::Start() with the
 * JHP runtime in "apache worker" mode, which listens for FastCGI requests on
 * 127.0.0.1:<port>. Every Apache worker thread then talks to that engine over
 * loopback — templates run inside httpd, like mod_php, without sharing V8.
 *
 * This file is C++ because <node.h> is; `mod_jhp.c` stays plain C and calls
 * the two `extern "C"` functions below.
 */

// winsock2.h must precede windows.h; NOMINMAX keeps windows.h from defining the
// min/max macros, which collide with std::min/std::max inside the v8 headers
// that <node.h> pulls in (MSVC warns C4003 all over v8-function-callback.h).
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>

#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

#ifndef BUILDING_NODE_EXTENSION
#  define BUILDING_NODE_EXTENSION 1
#endif
#include <node.h>

namespace {

std::string g_module_dir;
unsigned short g_port = 0;
HANDLE g_thread = nullptr;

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
  return dir + "\\" + name;
}

/** Asks the OS for a free loopback port. */
unsigned short pickPort() {
  SOCKET sock = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
  if (sock == INVALID_SOCKET) return 0;

  sockaddr_in addr;
  memset(&addr, 0, sizeof(addr));
  addr.sin_family = AF_INET;
  addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  addr.sin_port = 0;

  unsigned short port = 0;
  if (bind(sock, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) == 0) {
    sockaddr_in bound;
    int length = sizeof(bound);
    if (getsockname(sock, reinterpret_cast<sockaddr*>(&bound), &length) == 0) {
      port = ntohs(bound.sin_port);
    }
  }
  closesocket(sock);
  return port;
}

/** True when something accepts connections on 127.0.0.1:port. */
bool engineListening(unsigned short port) {
  SOCKET sock = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
  if (sock == INVALID_SOCKET) return false;

  sockaddr_in addr;
  memset(&addr, 0, sizeof(addr));
  addr.sin_family = AF_INET;
  addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  addr.sin_port = htons(port);

  bool ok = connect(sock, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) == 0;
  closesocket(sock);
  return ok;
}

DWORD WINAPI engineThread(LPVOID) {
  std::string runtime = joinPath(g_module_dir, "jhp-runtime.cjs");
  std::string exe = joinPath(g_module_dir, "jhp8apache2_4.dll");
  std::string port_text = std::to_string(static_cast<unsigned>(g_port));

  std::vector<std::string> storage;
  storage.push_back(exe);        // argv[0]: only used as a label by Node
  storage.push_back(runtime);    // argv[1]: the bundled engine
  storage.push_back(port_text);  // argv[2]: port for the apache worker

  std::vector<char*> argv;
  for (auto& item : storage) argv.push_back(const_cast<char*>(item.c_str()));
  argv.push_back(nullptr);

  node::Start(static_cast<int>(storage.size()), argv.data());
  return 0;
}

}  // namespace

extern "C" {

/**
 * Starts the engine thread and waits until it accepts connections.
 *
 * @param moduleDir directory holding jhp-runtime.cjs (usually next to the DLL)
 * @param outPort   receives the loopback port the engine listens on
 * @param err       receives a human readable error, if any
 * @return 0 on success
 */
__declspec(dllexport) int jhp_engine_start(const char* moduleDir, unsigned short* outPort, char* err, size_t errLen) {
  WSADATA wsa;
  if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) {
    snprintf(err, errLen, "WSAStartup failed");
    return 1;
  }

  if (g_thread) {
    *outPort = g_port;
    return 0;
  }

  g_module_dir = moduleDir ? moduleDir : "";
  g_port = pickPort();
  if (!g_port) {
    snprintf(err, errLen, "cannot find a free loopback port");
    return 1;
  }

  char port_text[16];
  snprintf(port_text, sizeof(port_text), "%u", static_cast<unsigned>(g_port));

  SetEnvironmentVariableA("JHP_SAPI", "apache");
  SetEnvironmentVariableA("JHP_ROOT", g_module_dir.c_str());
  SetEnvironmentVariableA("JHP_APACHE_PORT", port_text);

  std::string runtime = joinPath(g_module_dir, "jhp-runtime.cjs");
  FILE* probe = fopen(runtime.c_str(), "rb");
  if (!probe) {
    snprintf(err, errLen, "jhp-runtime.cjs not found in %s", g_module_dir.c_str());
    return 1;
  }
  fclose(probe);

  // V8 wants a roomy stack for its main thread; 8 MB matches node.exe's.
  g_thread = CreateThread(nullptr, 8 * 1024 * 1024, engineThread, nullptr, STACK_SIZE_PARAM_IS_A_RESERVATION, nullptr);
  if (!g_thread) {
    snprintf(err, errLen, "CreateThread failed (%lu)", GetLastError());
    return 1;
  }

  for (int i = 0; i < 300; i++) {
    if (engineListening(g_port)) {
      *outPort = g_port;
      return 0;
    }
    Sleep(100);
  }

  snprintf(err, errLen, "engine did not start within 30s (port %u)", static_cast<unsigned>(g_port));
  return 1;
}

__declspec(dllexport) void jhp_engine_stop(void) {
  // Node owns its thread; terminating it would corrupt V8 state. httpd exits the
  // process instead, which is what happens on stop/restart on Windows.
  if (g_thread) {
    CloseHandle(g_thread);
    g_thread = nullptr;
  }
}

}  // extern "C"
