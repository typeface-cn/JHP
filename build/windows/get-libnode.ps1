# Builds `jhp8ts.dll` — the shared JHP runtime, JHP's `php7.dll`.
#
#   pwsh build/windows/get-libnode.ps1 -Destination .cache/libnode
#
# It compiles Node.js as a shared library (`vcbuild.bat dll`), renames the
# result to jhp8ts.dll and regenerates an import library that points at the new
# name, so every front-end links `jhp8ts.lib`:
#
#   .cache/libnode/jhp8ts.dll     70 MB runtime (V8 + Node + N-API)
#   .cache/libnode/jhp8ts.lib     import library for the front-ends
#
# Requires an MSVC x64 environment, Python 3 and NASM (both on GitHub runners).

[CmdletBinding()]
param(
    [string]$Destination,
    [string]$NodeVersion = '',
    [switch]$Force,
    # Last resort for a Node whose V8 snapshot tool refuses to link: `nosnapshot`
    # builds without mksnapshot. The runtime still works, it just pays the
    # builtins compilation per isolate at startup.
    [switch]$NoSnapshot
)

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
if (-not $Destination) { $Destination = Join-Path $root '.cache\libnode' }
$Destination = [System.IO.Path]::GetFullPath($Destination)

$runtimeDll = Join-Path $Destination 'jhp8ts.dll'
$importLib = Join-Path $Destination 'jhp8ts.lib'

if ((Test-Path $runtimeDll) -and (Test-Path $importLib) -and -not $Force) {
    Write-Host "libnode: reusing $runtimeDll"
    return
}

if (-not (Get-Command cl.exe -ErrorAction SilentlyContinue)) {
    throw 'cl.exe not found. Open a Developer PowerShell for VS or run ilammy/msvc-dev-cmd first.'
}

if (-not $NodeVersion) {
    $NodeVersion = (& node -p 'process.versions.node').Trim()
}

$sourceDir = Join-Path $Destination "node-v$NodeVersion"
$builtDll = Join-Path $sourceDir 'out\Release\libnode.dll'

if (-not (Test-Path $builtDll) -or $Force) {
    New-Item -ItemType Directory -Force -Path $Destination | Out-Null

    if (-not (Test-Path $sourceDir)) {
        $url = "https://nodejs.org/dist/v$NodeVersion/node-v$NodeVersion.tar.gz"
        $tarball = Join-Path $Destination "node-v$NodeVersion.tar.gz"
        Write-Host "libnode: downloading $url (Node sources, ~90 MB)"
        if (Get-Command curl.exe -ErrorAction SilentlyContinue) {
            & curl.exe -fL --retry 3 --retry-delay 2 --max-time 1800 -o $tarball $url
        } else {
            Invoke-WebRequest -Uri $url -OutFile $tarball -UseBasicParsing -TimeoutSec 1800
        }
        if (-not (Test-Path $tarball)) { throw "download failed: $url" }
        Write-Host 'libnode: extracting'
        tar -xzf $tarball -C $Destination
        if ($LASTEXITCODE -ne 0) { throw 'tar extraction failed' }
        Remove-Item $tarball -Force
    }

    # Node 26 builds V8's Temporal support from Rust crates (`deps/crates`), and
    # Rust's std takes its Windows futex path through WaitOnAddress /
    # WakeByAddress*, which live in synchronization.lib. `crates.gyp` only links
    # ntdll and userenv, so the first target that links node_crates.lib — V8's
    # mksnapshot — dies with:
    #
    #   lld-link : error : undefined symbol: __declspec(dllimport) WaitOnAddress
    #
    # A staticlib carries no link directives of its own, so the final linker has
    # to supply the import library. Add it next to userenv; the targets that do
    # not need it are unaffected because nothing in synchronization.lib gets
    # pulled in unless a symbol is referenced.
    $cratesGyp = Join-Path $sourceDir 'deps\crates\crates.gyp'
    if (Test-Path $cratesGyp) {
        $text = Get-Content -LiteralPath $cratesGyp -Raw
        if ($text -notmatch 'lsynchronization') {
            $patched = $text -replace "(?m)^([ \t]*)'-luserenv'[ \t]*\r?\n", "`$1'-luserenv',`n`$1'-lsynchronization'`n"
            if ($patched -eq $text) {
                throw "deps/crates/crates.gyp: cannot find the '-luserenv' entry to add synchronization.lib next to"
            }
            # ASCII on purpose: gyp is read by Python, and a BOM would break the
            # module before the build even starts.
            Set-Content -LiteralPath $cratesGyp -Value $patched -NoNewline -Encoding ascii
            Write-Host 'libnode: patched deps/crates/crates.gyp (+synchronization.lib for Rust std)'
        } else {
            Write-Host 'libnode: deps/crates/crates.gyp already links synchronization.lib'
        }
    }

    Push-Location $sourceDir
    try {
        $vcbuildArgs = @('release', 'dll', 'x64')
        if ($NoSnapshot) { $vcbuildArgs += 'nosnapshot' }
        Write-Host "libnode: vcbuild.bat $($vcbuildArgs -join ' ') (this takes 30-60 minutes)"
        & .\vcbuild.bat @vcbuildArgs
        if ($LASTEXITCODE -ne 0) { throw "vcbuild.bat failed with exit code $LASTEXITCODE" }
    } finally {
        Pop-Location
    }
}

if (-not (Test-Path $builtDll)) {
    throw "libnode.dll was not produced at $builtDll"
}

# ---------------------------------------------------------------- rename + lib
Copy-Item -Path $builtDll -Destination $runtimeDll -Force

# The stock import library records the name `libnode.dll`; regenerate it so the
# front-ends and the extensions import from `jhp8ts.dll`. The export list comes
# from `out\Release\node.def` (written by Node itself from the real export table)
# with `dumpbin /exports` only as a fallback — see build\windows\node-exports.ps1.
. (Join-Path $PSScriptRoot 'node-exports.ps1')

$defSource = @(
    'out\Release\node.def',
    'out\Release\obj\node.def',
    'out\Release\obj\global_intermediate\node.def'
) | ForEach-Object { Join-Path $sourceDir $_ } | Where-Object { Test-Path $_ } | Select-Object -First 1

if (-not $defSource) {
    $found = Get-ChildItem -Path (Join-Path $sourceDir 'out\Release') -Filter 'node.def' -Recurse -File -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if ($found) { $defSource = $found.FullName }
}

$names = @(Get-NodeExportList -DllPath $runtimeDll -DefPath $defSource)

if ($names.Count -lt 100) {
    throw "cannot read the export table of $runtimeDll ($($names.Count) symbols) — refusing to build an empty jhp8ts.lib"
}

# The front-ends only need one symbol: node::Start(argc, argv). If the DLL does
# not export it the link fails much later with an unhelpful LNK2019, so check now.
$start = $names | Where-Object { $_ -match '^\?Start@node@@' -or $_ -eq 'Start' } | Select-Object -First 1
if (-not $start) {
    $sample = ($names | Select-Object -First 8) -join ', '
    throw "libnode.dll does not export node::Start — cannot build the front-ends. First exports: $sample"
}
Write-Host "libnode: node::Start exported as $start"

# The apcu extension imports napi_* from this DLL; say so now instead of letting
# the addon link fail with a wall of LNK2019s.
$napiCount = @($names | Where-Object { $_ -match '^napi_' }).Count
Write-Host "libnode: $($names.Count) exported symbols, $napiCount of them napi_*"
if ($napiCount -lt 50) {
    Write-Warning 'very few napi_* exports — ext\apcu may fail to link against jhp8ts.lib'
}

$defFile = Join-Path $Destination 'jhp8ts.def'
$builder = New-Object System.Text.StringBuilder
[void]$builder.AppendLine('LIBRARY jhp8ts.dll')
[void]$builder.AppendLine('EXPORTS')
foreach ($name in $names) { [void]$builder.AppendLine("    $name") }
Set-Content -Path $defFile -Value $builder.ToString() -Encoding ASCII

& lib.exe /nologo "/def:$defFile" /machine:x64 "/out:$importLib"
if ($LASTEXITCODE -ne 0) { throw "lib.exe failed to build $importLib" }
if (-not (Test-Path $importLib)) { throw "import library was not produced: $importLib" }

# Sanity-check the archive: it has to name jhp8ts.dll (not libnode.dll) and it has
# to carry the node::Start import, otherwise every front-end would fail to link.
$blob = [System.IO.File]::ReadAllText($importLib, [System.Text.Encoding]::GetEncoding(28591))
if ($blob.IndexOf('jhp8ts.dll', [System.StringComparison]::Ordinal) -lt 0) {
    throw "$importLib does not reference jhp8ts.dll — the LIBRARY line in $defFile was ignored"
}
if ($blob.IndexOf($start, [System.StringComparison]::Ordinal) -lt 0) {
    throw "$importLib does not import $start"
}

$size = [math]::Round((Get-Item $runtimeDll).Length / 1MB, 1)
Write-Host "libnode: $runtimeDll ($size MiB, $($names.Count) exports)"
Write-Host "libnode: $importLib"
