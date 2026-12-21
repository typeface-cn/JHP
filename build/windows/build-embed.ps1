# Builds jhp8ts.dll's companion: libjhp.dll — JHP as a dlopen-able library.
#
#   pwsh build/windows/build-embed.ps1
#   pwsh build/windows/build-embed.ps1 -LibNode .cache\libnode\jhp8ts.lib `
#        -Include C:\jhp-src\include\node -Out dist\win64
#
# Links against the same `jhp8ts.lib` import library the other front-ends use,
# so there is exactly one libnode in the install. The host dlopen()s libjhp.dll
# and calls jhp_engine_new()/jhp_engine_exec(); jhp-embed.cjs must sit beside it.

[CmdletBinding()]
param(
    [string]$LibNode = ".cache\libnode\jhp8ts.lib",
    [string]$Include = "",
    [string]$Out = "dist\win64",
    [string]$Arch = "x64"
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

New-Item -ItemType Directory -Force -Path $Out | Out-Null
if (-not (Test-Path "dist\jhp-embed.cjs")) {
    Write-Host "==> bundling the engine"
    node build/bundle.mjs
}

$obj = Join-Path $env:TEMP "jhp_embed.obj"
Write-Host "==> compiling libjhp.dll"
cl /nologo /LD /std:c++20 /EHsc /O2 /MD /DNDEBUG /DJHP_EMBED_BUILD `
    /I $Include `
    /Fo:$obj `
    native\embed\jhp_embed.cpp `
    /link /LIBPATH:(Split-Path $LibNode -Parent) (Split-Path $LibNode -Leaf) `
    /OUT:(Join-Path $Out "libjhp.dll") `
    /IMPLIB:(Join-Path $env:TEMP "libjhp.lib") /PDB:(Join-Path $env:TEMP "libjhp.pdb") `
    ws2_32.lib userenv.lib
if ($LASTEXITCODE -ne 0) { throw "cl failed" }

Copy-Item "dist\jhp-embed.cjs" (Join-Path $Out "jhp-embed.cjs") -Force
Write-Host "==> done"
Get-ChildItem (Join-Path $Out "libjhp.dll"), (Join-Path $Out "jhp-embed.cjs") | Format-Table Name, Length
