# Builds the apcu native extension into `ext\apcu\jhp_apcu.dll`
# (JHP's `ext\php_apcu.dll`).
#
#   pwsh build/windows/build-native-ext.ps1 -LibNode .cache/libnode -OutFile dist/win64/ext/apcu/jhp_apcu.dll
#
# Addons are plain Node-API DLLs; they import napi_* from jhp8ts.dll, so they
# link the same regenerated import library as the front-ends.

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$LibNode,
    [string]$OutFile,
    # Folder holding node_api.h (official node zip: include\node).
    [string]$NodeInclude = '',
    [string]$Source
)

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
if (-not $Source) { $Source = Join-Path $root 'ext\apcu\src\jhp_apcu.c' }
if (-not $OutFile) { $OutFile = Join-Path $root 'ext\apcu\jhp_apcu.dll' }
if (-not (Test-Path $Source)) { throw "native source not found: $Source" }

if (-not (Get-Command cl.exe -ErrorAction SilentlyContinue)) {
    throw 'cl.exe not found. Open a Developer PowerShell for VS or run ilammy/msvc-dev-cmd first.'
}

$nodeInclude = $NodeInclude
if (-not $nodeInclude) { $nodeInclude = Join-Path $LibNode 'include\node' }
if (-not (Test-Path (Join-Path $nodeInclude 'node_api.h'))) { throw "node_api.h not found in $nodeInclude" }
$importLib = Join-Path $LibNode 'jhp8ts.lib'
if (-not (Test-Path $importLib)) { throw "jhp8ts.lib not found in $LibNode" }

New-Item -ItemType Directory -Force -Path (Split-Path -Parent $OutFile) | Out-Null
$objDir = Join-Path $env:TEMP ("jhp-apcu-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $objDir | Out-Null

$clArgs = @(
    '/nologo',
    '/LD',
    '/O2',
    '/MD',
    '/W3',
    '/std:c11',
    '/D_CRT_SECURE_NO_WARNINGS',
    '/DBUILDING_NODE_EXTENSION',
    '/DNAPI_VERSION=8',
    '/DNODE_GYP_MODULE_NAME=jhp_apcu',
    "/I$nodeInclude",
    "/Fo$objDir\",
    $Source,
    '/link',
    $importLib,
    "/OUT:$OutFile",
    # cl /LD otherwise leaves jhp_apcu.lib/.exp beside the DLL (or in the repo
    # root when /OUT points elsewhere); keep them in the temp obj dir.
    ('/IMPLIB:{0}' -f (Join-Path $objDir 'jhp_apcu.lib')),
    ('/PDB:{0}' -f (Join-Path $objDir 'jhp_apcu.pdb'))
)

Write-Host "native-ext: compiling $Source"
& cl.exe @clArgs
if ($LASTEXITCODE -ne 0) { throw "cl.exe failed with exit code $LASTEXITCODE" }

Remove-Item -Recurse -Force $objDir -ErrorAction SilentlyContinue
if (-not (Test-Path $OutFile)) { throw "extension not produced at $OutFile" }
Write-Host "native-ext: $OutFile"
