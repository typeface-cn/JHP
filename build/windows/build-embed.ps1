# Builds jhp8ts.dll's companion: libjhp.dll — JHP as a dlopen-able library.
#
#   pwsh build/windows/build-embed.ps1
#   pwsh build/windows/build-embed.ps1 -LibNode .cache\libnode\jhp8ts.lib `
#        -Include C:\jhp-src\include\node -UvLib .cache\libnode\libuv.lib `
#        -Out dist\win64
#
# Links against the same `jhp8ts.lib` import library the other front-ends use,
# so there is exactly one libnode in the install. The host dlopen()s libjhp.dll
# and calls jhp_engine_new()/jhp_engine_exec(); jhp-embed.cjs must sit beside it.

[CmdletBinding()]
param(
    [string]$LibNode = ".cache\libnode\jhp8ts.lib",
    [string]$Include = "",
    [string]$Out = "dist\win64",
    [string]$Arch = "x64",
    [string]$UvLib = ""
)

$ErrorActionPreference = "Stop"
Set-Location (Join-Path $PSScriptRoot "..\..")

function Find-VcVars {
    $vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
    if (-not (Test-Path $vswhere)) { return $null }
    $installation = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if (-not $installation) { return $null }
    return Join-Path $installation "VC\Auxiliary\Build\vcvars64.bat"
}

if (-not (Get-Command cl.exe -ErrorAction SilentlyContinue)) {
    $vcvars = Find-VcVars
    if (-not $vcvars) { throw "cl.exe not found and vcvars64.bat is missing; run inside a Developer Command Prompt" }
    Write-Host "==> importing $vcvars"
    cmd /c "`"$vcvars`" >nul && set" | ForEach-Object {
        if ($_ -match '^([^=]+)=(.*)$') { Set-Item -Path "env:$($Matches[1])" -Value $Matches[2] }
    }
}

if (-not $Include) {
    # Wherever node.h happens to live: the headers tarball CI unpacks (node/),
    # or a node source tree we built libnode from (node-src/).
    foreach ($candidate in @(".cache\node\include\node", ".cache\node-headers\include\node", ".cache\node-src\include\node")) {
        if (Test-Path (Join-Path $candidate "node.h")) { $Include = $candidate; break }
    }
}
if (-not (Test-Path (Join-Path $Include "node.h"))) {
    throw "node.h not found (pass -Include <dir with node.h>)"
}
if (-not (Test-Path $LibNode)) {
    throw "import library not found: $LibNode (build jhp8ts.dll first)"
}

# libuv is linked statically into jhp8ts.dll, so its symbols are normally not in
# the export table — but this file calls uv_loop_init/uv_run/uv_sleep itself, so
# it needs a libuv to link against. Node's build tree has one.
if (-not $UvLib) {
    $libDir = Split-Path $LibNode -Parent
    foreach ($candidate in @((Join-Path $libDir "libuv.lib"), (Join-Path $libDir "uv.lib"))) {
        if (Test-Path $candidate) { $UvLib = $candidate; break }
    }
}
if (-not $UvLib) {
    $found = Get-ChildItem -Path ".cache\libnode" -Recurse -File -Include "libuv.lib", "uv.lib" -ErrorAction SilentlyContinue |
        Where-Object { $_.FullName -match 'out\\Release' } | Select-Object -First 1
    if ($found) { $UvLib = $found.FullName }
}
if ($UvLib -and -not (Test-Path $UvLib)) { throw "libuv import library not found: $UvLib" }

New-Item -ItemType Directory -Force -Path $Out | Out-Null
if (-not (Test-Path "dist\jhp-embed.cjs")) {
    Write-Host "==> bundling the engine"
    node build/bundle.mjs
}

$obj = Join-Path $env:TEMP "jhp_embed.obj"
$libDir = Split-Path $LibNode -Parent
$libFile = Split-Path $LibNode -Leaf
$outDll = Join-Path $Out "libjhp.dll"
$outImp = Join-Path $env:TEMP "libjhp.lib"
$outPdb = Join-Path $env:TEMP "libjhp.pdb"

# Every path is pre-computed and quoted. `(Split-Path ...)` written *inside* a
# `/LIBPATH:` token is not expanded by PowerShell — it reaches the linker
# verbatim and produces `LNK1146: no argument specified with option '/LIBPATH:'`.
if ($UvLib) {
    Write-Host "==> libuv: $UvLib"
} else {
    Write-Warning "no libuv.lib found — uv_* will only resolve if jhp8ts.lib exports them; copy libuv.lib next to jhp8ts.lib"
}

# The embed entry points must be in the import library. Node writes its own def
# from the real export table, so they are there — but if a hand-rolled dumpbin
# fallback ever produced the lib, say so now instead of after 30 s of LNK2019s.
$blob = [System.IO.File]::ReadAllText((Resolve-Path $LibNode).Path, [System.Text.Encoding]::GetEncoding(28591))
foreach ($sym in @("InitializeOncePerProcess", "CreateEnvironment", "NewIsolate", "CreateIsolateData", "LoadEnvironment", "FreeIsolateData")) {
    if ($blob.IndexOf($sym, [System.StringComparison]::Ordinal) -lt 0) {
        Write-Warning "$LibNode does not mention $sym — expect LNK2019 for it"
    }
}

Write-Host "==> compiling libjhp.dll"
# /Zc:__cplusplus is not optional here: MSVC reports __cplusplus as 199711L even
# under /std:c++20 unless told otherwise, and Node 26's <v8config.h> rejects
# anything whose __cplusplus is <= 201703L with "C++20 or later required."
cl /nologo /LD /std:c++20 /Zc:__cplusplus /EHsc /O2 /MD /DNDEBUG /DJHP_EMBED_BUILD `
    "/I$Include" `
    "/Fo$obj" `
    native\embed\jhp_embed.cpp `
    /link "/LIBPATH:$libDir" "$libFile" `
    "/OUT:$outDll" `
    "/IMPLIB:$outImp" "/PDB:$outPdb" `
    @(if ($UvLib) { $UvLib }) `
    ws2_32.lib userenv.lib
if ($LASTEXITCODE -ne 0) { throw "cl failed" }

Copy-Item "dist\jhp-embed.cjs" (Join-Path $Out "jhp-embed.cjs") -Force
Write-Host "==> done"
Get-ChildItem (Join-Path $Out "libjhp.dll"), (Join-Path $Out "jhp-embed.cjs") | Format-Table Name, Length
