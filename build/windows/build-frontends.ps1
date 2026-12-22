# Compiles the five JHP front-ends — the `php.exe` equivalents.
#
#   pwsh build/windows/build-frontends.ps1 -LibNode .cache/libnode -OutDir dist/win64
#
# Every executable is the same jhp_frontend.cpp with a different JHP_SAPI_NAME;
# they all link jhp8ts.lib, so the runtime exists exactly once on disk.

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$LibNode,
    [Parameter(Mandatory = $true)]
    [string]$OutDir,
    # Folder holding node.h (official node zip: include\node).
    [string]$NodeInclude = '',
    [string]$Source
)

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
if (-not $Source) { $Source = Join-Path $root 'native\frontend\jhp_frontend.cpp' }
if (-not (Test-Path $Source)) { throw "front-end source not found: $Source" }

if (-not (Get-Command cl.exe -ErrorAction SilentlyContinue)) {
    throw 'cl.exe not found. Open a Developer PowerShell for VS or run ilammy/msvc-dev-cmd first.'
}

$includeDir = $NodeInclude
if (-not $includeDir) { $includeDir = Join-Path $LibNode 'node\include\node' }
if (-not (Test-Path (Join-Path $includeDir 'node.h'))) {
    # Node headers unpacked from the official win-x64 zip
    $candidate = Join-Path $LibNode 'include\node'
    if (Test-Path (Join-Path $candidate 'node.h')) { $includeDir = $candidate }
}
if (-not (Test-Path (Join-Path $includeDir 'node.h'))) {
    throw "node.h not found (looked in $includeDir) — pass the folder that holds include\node"
}

$importLib = Join-Path $LibNode 'jhp8ts.lib'
if (-not (Test-Path $importLib)) { throw "jhp8ts.lib not found in $LibNode (run get-libnode.ps1 first)" }

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

# name -> SAPI, plus linker flags. The source defines wmain(), so the entry
# point is pinned for both subsystems (/SUBSYSTEM:WINDOWS would otherwise look
# for WinMain and fail to link).
$console = @('/SUBSYSTEM:CONSOLE', '/ENTRY:wmainCRTStartup')
$frontends = @(
    @{ Name = 'jhp.exe';     Sapi = 'cli'; Link = $console },
    @{ Name = 'jhp-win.exe'; Sapi = 'win'; Link = @('/SUBSYSTEM:WINDOWS', '/ENTRY:wmainCRTStartup') },
    @{ Name = 'jhp-cgi.exe'; Sapi = 'cgi'; Link = $console },
    @{ Name = 'jhpdbg.exe';  Sapi = 'dbg'; Link = $console },
    @{ Name = 'jhp-fpm.exe'; Sapi = 'fpm'; Link = $console }
)

$objDir = Join-Path $env:TEMP ("jhp-frontend-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $objDir | Out-Null

foreach ($frontend in $frontends) {
    $outFile = Join-Path $OutDir $frontend.Name
    $clArgs = @(
        '/nologo',
        '/O2',
        '/MD',
        '/EHsc',
        # Node 26's <v8config.h> wants __cplusplus > 201703L, and MSVC keeps
        # reporting 199711L under /std:c++20 unless /Zc:__cplusplus is set.
        '/std:c++20',
        '/Zc:__cplusplus',
        '/W3',
        '/D_CRT_SECURE_NO_WARNINGS',
        "/DJHP_SAPI_NAME=`"$($frontend.Sapi)`"",
        "/I$includeDir",
        "/Fo$objDir\",
        $Source,
        '/link',
        "/OUT:$outFile",
        $importLib,
        'ws2_32.lib',
        'userenv.lib',
        'dbghelp.lib',
        'iphlpapi.lib',
        'psapi.lib',
        'shell32.lib',
        'ole32.lib',
        'uuid.lib'
    ) + $frontend.Link

    Write-Host "frontend: $($frontend.Name) (JHP_SAPI=$($frontend.Sapi))"
    & cl.exe @clArgs
    if ($LASTEXITCODE -ne 0) { throw "cl.exe failed for $($frontend.Name)" }
    if (-not (Test-Path $outFile)) { throw "$($frontend.Name) was not produced" }
}

Remove-Item -Recurse -Force $objDir -ErrorAction SilentlyContinue

Get-ChildItem -Path $OutDir -Filter '*.exe' |
    Select-Object Name, @{ n = 'KiB'; e = { [math]::Round($_.Length / 1KB, 1) } } |
    Format-Table -AutoSize
