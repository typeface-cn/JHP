# Builds `jhp8apache2_4.dll` — the Apache httpd 2.4 module (JHP's
# `php8apache2_4.dll`).
#
#   pwsh build/windows/build-apache-module.ps1 `
#        -ApacheRoot .cache/apache/Apache24 `
#        -LibNode .cache/libnode `
#        -OutFile dist/win64/jhp8apache2_4.dll
#
# Two translation units are linked:
#   sapi/apache/mod_jhp.c            plain C, Apache glue + FastCGI client
#   native/apache/jhp_engine_host.cpp  starts the JHP engine thread in httpd
#
# Requires an MSVC x64 environment (ilammy/msvc-dev-cmd).

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$ApacheRoot,
    [Parameter(Mandatory = $true)]
    [string]$LibNode,
    [Parameter(Mandatory = $true)]
    [string]$OutFile,
    # Folder holding node.h (official node zip: include\node).
    [string]$NodeInclude = ''
)

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$moduleSource = Join-Path $root 'sapi\apache\mod_jhp.c'
$hostSource = Join-Path $root 'native\apache\jhp_engine_host.cpp'

foreach ($file in @($moduleSource, $hostSource)) {
    if (-not (Test-Path $file)) { throw "source not found: $file" }
}
if (-not (Get-Command cl.exe -ErrorAction SilentlyContinue)) {
    throw 'cl.exe not found. Open a Developer PowerShell for VS or run ilammy/msvc-dev-cmd first.'
}

$apacheInclude = Join-Path $ApacheRoot 'include'
$apacheLib = Join-Path $ApacheRoot 'lib'
foreach ($path in @($apacheInclude, $apacheLib)) {
    if (-not (Test-Path $path)) { throw "Apache build is missing $path" }
}

# APR headers ship either in include\ (flat) or include\apr-1.x\ (Apache Lounge).
$aprInclude = $apacheInclude
if (-not (Test-Path (Join-Path $apacheInclude 'apr.h'))) {
    $candidate = Get-ChildItem -Path $apacheInclude -Directory -Filter 'apr-1*' |
        Where-Object { Test-Path (Join-Path $_.FullName 'apr.h') } |
        Select-Object -First 1
    if (-not $candidate) { throw "apr.h not found under $apacheInclude (looked for include\apr-1*)" }
    $aprInclude = $candidate.FullName
}

$nodeInclude = $NodeInclude
if (-not $nodeInclude) { $nodeInclude = Join-Path $LibNode 'include\node' }
if (-not (Test-Path (Join-Path $nodeInclude 'node.h'))) { throw "node.h not found in $nodeInclude" }
$importLib = Join-Path $LibNode 'jhp8ts.lib'
if (-not (Test-Path $importLib)) { throw "jhp8ts.lib not found in $LibNode" }

New-Item -ItemType Directory -Force -Path (Split-Path -Parent $OutFile) | Out-Null
$objDir = Join-Path $env:TEMP ("jhp-apachemod-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $objDir | Out-Null

# /c only: every source is compiled to .obj first and linked once at the end.
# (`cl /LD source.c` would try to link a DLL out of a single translation unit and
# fail with unresolved apr_*/jhp_engine_* symbols.)
#
# C4251/C4275 are switched off: <node.h> drags in the whole of v8.h, and v8's own
# headers trip those two warnings hundreds of times without anything being wrong.
$common = @(
    '/nologo',
    '/c',
    '/O2',
    '/MD',
    '/W3',
    '/wd4251',
    '/wd4275',
    '/D_CRT_SECURE_NO_WARNINGS',
    '/D_CRT_NONSTDC_NO_WARNINGS',
    '/DWIN32',
    '/D_WINDOWS',
    "/I$apacheInclude",
    "/I$aprInclude",
    "/I$nodeInclude",
    "/Fo$objDir\"
)

# Apache glue stays C; the engine host is C++ because <node.h> is.
Write-Host 'apache-module: compiling mod_jhp.c (/TC)'
& cl.exe @common /TC $moduleSource
if ($LASTEXITCODE -ne 0) { throw 'compiling mod_jhp.c failed' }

# node.h (and the v8 headers it pulls in) need C++20 plus a truthful
# __cplusplus: Node 26's <v8config.h> errors out when __cplusplus is still the
# MSVC default 199711L, which is what /std:c++20 alone reports.
Write-Host 'apache-module: compiling jhp_engine_host.cpp (/TP /std:c++20 /Zc:__cplusplus)'
& cl.exe @common /TP /std:c++20 /Zc:__cplusplus /EHsc $hostSource
if ($LASTEXITCODE -ne 0) { throw 'compiling jhp_engine_host.cpp failed' }

$objects = Get-ChildItem -Path $objDir -Filter '*.obj' | ForEach-Object { $_.FullName }
if (-not $objects) { throw 'no object files were produced' }

Write-Host 'apache-module: linking'
# `link /DLL` uses DllMainCRTStartup as the entry point, exactly like `cl /LD`.
# /IMPLIB and /PDB are redirected into the throw-away obj dir: by default the
# linker drops `jhp8apache2_4.lib`/`.exp` next to /OUT, which then leak into
# dist\win64 and end up inside the release zip (php8apache2_4.dll ships alone).
$linkArgs = @(
    '/nologo',
    '/DLL',
    "/OUT:$OutFile",
    ('/IMPLIB:{0}' -f (Join-Path $objDir 'jhp8apache2_4.lib')),
    ('/PDB:{0}' -f (Join-Path $objDir 'jhp8apache2_4.pdb'))
) + $objects + @(
    "/LIBPATH:$apacheLib",
    'libhttpd.lib',
    'libaprutil-1.lib',
    'libapr-1.lib',
    $importLib,
    'ws2_32.lib',
    'kernel32.lib',
    'user32.lib',
    'advapi32.lib',
    'shell32.lib',
    'ole32.lib',
    'oleaut32.lib',
    'uuid.lib',
    'dbghelp.lib',
    'iphlpapi.lib',
    'psapi.lib'
)

& link.exe @linkArgs
if ($LASTEXITCODE -ne 0) { throw 'linking jhp8apache2_4.dll failed' }

Remove-Item -Recurse -Force $objDir -ErrorAction SilentlyContinue
if (-not (Test-Path $OutFile)) { throw "module not produced at $OutFile" }
Write-Host "apache-module: $OutFile"
