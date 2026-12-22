# Builds the complete Windows distribution of JHP in the PHP layout:
#
#   jhp.exe  jhp-win.exe  jhp-cgi.exe  jhpdbg.exe  jhp-fpm.exe   (thin, ~100 KB)
#   jhp8ts.dll          the runtime: V8 + Node + N-API (JHP's "php7.dll")
#   jhp-runtime.cjs     the JHP engine (compiled from src/, ~220 KB)
#   jhp8apache2_4.dll   Apache httpd 2.4 module ("php8apache2_4.dll")
#   ext\apcu\jhp_apcu.dll + the JS extensions  ("php_apcu.dll" style)
#
# Usage (Developer PowerShell for VS, or after ilammy/msvc-dev-cmd):
#
#   pwsh build/windows/build.ps1 -ApacheRoot .cache/apache/Apache24 -NodeDist .cache/node -Zip
#
# The first run compiles Node.js as a shared library (30-60 min); later runs
# reuse .cache\libnode through get-libnode.ps1.

[CmdletBinding()]
param(
    # Unpacked Apache Lounge httpd 2.4 tree (contains include\ and lib\).
    [string]$ApacheRoot = $env:APACHE_ROOT,
    # Unpacked official node win-x64 zip (include\node headers).
    [string]$NodeDist = '',
    # Where jhp8ts.dll / jhp8ts.lib are built or reused.
    [string]$LibNode = '',
    [string]$OutDir = '',
    [switch]$SkipLibNode,
    # Passed through to get-libnode.ps1: build libnode without V8's mksnapshot.
    [switch]$NoSnapshot,
    [switch]$SkipFrontends,
    [switch]$SkipApache,
    [switch]$SkipExtensions,
    [switch]$SkipTests,
    [switch]$Zip
)

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Set-Location $root

if (-not $OutDir) { $OutDir = Join-Path $root 'dist\win64' }
$OutDir = [System.IO.Path]::GetFullPath($OutDir)
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

if (-not $LibNode) { $LibNode = Join-Path $root '.cache\libnode' }
$LibNode = [System.IO.Path]::GetFullPath($LibNode)
if (-not $NodeDist) { $NodeDist = Join-Path $root '.cache\node' }

function Write-Step($message) { Write-Host "`n== $message" -ForegroundColor Cyan }

$nodeExe = (Get-Command node -ErrorAction Stop).Source
Write-Host "build: node = $nodeExe ($(& $nodeExe -p 'process.versions.node'))"

if (-not (Get-Command cl.exe -ErrorAction SilentlyContinue)) {
    throw 'cl.exe not found. Open a Developer PowerShell for VS 2022 or run ilammy/msvc-dev-cmd first.'
}

# ------------------------------------------------------------- 1. runtime DLL
Write-Step 'runtime DLL (jhp8ts.dll = libnode)'
if ($SkipLibNode) {
    Write-Host "build: skipping, using $LibNode"
} else {
    $libnodeArgs = @{ Destination = $LibNode }
    if ($NoSnapshot) { $libnodeArgs.NoSnapshot = $true }
    & (Join-Path $PSScriptRoot 'get-libnode.ps1') @libnodeArgs
    if ($LASTEXITCODE -ne 0) { throw 'libnode build failed' }
}
$runtimeDll = Join-Path $LibNode 'jhp8ts.dll'
if (-not (Test-Path $runtimeDll)) { throw "jhp8ts.dll missing in $LibNode" }

# Node headers: the official win-x64 zip contains node.exe but no headers, so we
# need include\node from the headers tarball (what node-gyp uses on Windows).
$nodeDistInclude = Join-Path $NodeDist 'include\node'
$libNodeInclude = Join-Path $LibNode 'include\node'
$nodeInclude = $nodeDistInclude
if (-not (Test-Path (Join-Path $nodeInclude 'node.h'))) { $nodeInclude = $libNodeInclude }

if (-not (Test-Path (Join-Path $nodeInclude 'node.h')) -and -not $SkipFrontends) {
    $nodeVersion = & $nodeExe -p 'process.versions.node'
    $tarball = Join-Path $NodeDist 'headers.tar.gz'
    $headersUrl = "https://nodejs.org/dist/v$nodeVersion/node-v$nodeVersion-headers.tar.gz"
    if (Get-Command curl.exe -ErrorAction SilentlyContinue) {
        Write-Host "build: node.h missing, fetching $headersUrl"
        New-Item -ItemType Directory -Force -Path $NodeDist | Out-Null
        & curl.exe -fL --retry 3 --retry-delay 2 --max-time 900 -o $tarball $headersUrl
        if (Test-Path $tarball) {
            tar -xzf $tarball -C $NodeDist
            $unpacked = Join-Path $NodeDist "node-v$nodeVersion\include"
            if (Test-Path $unpacked) { Copy-Item $unpacked $NodeDist -Recurse -Force }
            Remove-Item $tarball -Force -ErrorAction SilentlyContinue
        }
    }
    $nodeInclude = $nodeDistInclude
    if (-not (Test-Path (Join-Path $nodeInclude 'node.h'))) { $nodeInclude = $libNodeInclude }
}

if (-not (Test-Path (Join-Path $nodeInclude 'node.h')) -and -not $SkipFrontends) {
    $listing = @()
    if (Test-Path $NodeDist) { $listing = Get-ChildItem $NodeDist | Select-Object -ExpandProperty Name }
    throw "node.h not found under $nodeInclude. Contents of ${NodeDist}: $($listing -join ', '). Pass -NodeDist pointing at a folder that holds include\node."
}

# ------------------------------------------------------------------ 2. engine
Write-Step 'engine bundle (dist\jhp-runtime.cjs)'
foreach ($pkg in @('esbuild')) {
    if (-not (Test-Path (Join-Path $root "node_modules\$pkg"))) {
        Write-Host "build: installing $pkg"
        & npm install --no-save --no-audit --no-fund $pkg
        if ($LASTEXITCODE -ne 0) { throw "npm install $pkg failed" }
    }
}
& $nodeExe build\bundle.mjs
if ($LASTEXITCODE -ne 0) { throw 'bundling failed' }

# --------------------------------------------------------------- 3. front-ends
if (-not $SkipFrontends) {
    Write-Step 'front-ends (jhp.exe, jhp-win.exe, jhp-cgi.exe, jhpdbg.exe, jhp-fpm.exe)'
    & (Join-Path $PSScriptRoot 'build-frontends.ps1') -LibNode $LibNode -OutDir $OutDir -NodeInclude $nodeInclude
    if ($LASTEXITCODE -ne 0) { throw 'front-end build failed' }
}

# ------------------------------------------------------------ 4. apache module
if (-not $SkipApache) {
    if ($ApacheRoot -and (Test-Path $ApacheRoot)) {
        Write-Step 'Apache module (jhp8apache2_4.dll)'
        & (Join-Path $PSScriptRoot 'build-apache-module.ps1') `
            -ApacheRoot $ApacheRoot `
            -LibNode $LibNode `
            -NodeInclude $nodeInclude `
            -OutFile (Join-Path $OutDir 'jhp8apache2_4.dll')
        if ($LASTEXITCODE -ne 0) { throw 'Apache module build failed' }
    } else {
        Write-Warning 'no usable -ApacheRoot: skipping jhp8apache2_4.dll'
    }
}

# -------------------------------------------------------- 5. native extensions
if (-not $SkipExtensions) {
    Write-Step 'native extensions (ext\apcu\jhp_apcu.dll)'
    & (Join-Path $PSScriptRoot 'build-native-ext.ps1') `
        -LibNode $LibNode `
        -NodeInclude $nodeInclude `
        -OutFile (Join-Path $OutDir 'ext\apcu\jhp_apcu.dll')
    if ($LASTEXITCODE -ne 0) { throw 'native extension build failed' }
}

# ------------------------------------------------------------------ 6. payload
Write-Step 'staging payload'
function Copy-Tree($source, $target, [string[]]$exclude) {
    if (-not (Test-Path $source)) { return }
    New-Item -ItemType Directory -Force -Path $target | Out-Null
    $base = (Resolve-Path $source).Path
    foreach ($item in Get-ChildItem -Path $source -Force -Recurse) {
        $relative = $item.FullName.Substring($base.Length).TrimStart('\', '/')
        $skip = $false
        foreach ($pattern in $exclude) {
            if ($relative -like $pattern) { $skip = $true; break }
        }
        if ($skip) { continue }
        $destination = Join-Path $target $relative
        if ($item.PSIsContainer) {
            New-Item -ItemType Directory -Force -Path $destination | Out-Null
        } else {
            New-Item -ItemType Directory -Force -Path (Split-Path -Parent $destination) | Out-Null
            Copy-Item -Path $item.FullName -Destination $destination -Force
        }
    }
}

# The runtime and the front-ends both use the dynamic CRT (/MD), like PHP's own
# Windows builds; ship the redistributable next to them so no VC++ install is
# required on the target machine.
if ($env:VCToolsRedistDir) {
    # Prefer the desktop x64 CRT (VC\Redist\MSVC\<ver>\x64\Microsoft.VC143.CRT).
    # `VCToolsRedistDir` also contains onecore\x64 and arm64 variants; the onecore
    # set is built for UWP-ish targets and must not be shipped with a console app.
    $crtCandidates = Get-ChildItem -Path $env:VCToolsRedistDir -Recurse -Filter 'vcruntime140.dll' -ErrorAction SilentlyContinue |
        Where-Object { $_.FullName -notmatch 'onecore|[\\/]arm64|arm64[\\/]|[\\/]arm[\\/]' }
    # Prefer the plain desktop CRT; the spectre-mitigated copy is only meant for
    # /Qspectre binaries and is a drop-in but non-standard choice.
    $crt = $crtCandidates |
        Where-Object { $_.FullName -match '[\\/]x64[\\/]Microsoft\.VC\d+\.CRT$' -and $_.FullName -notmatch 'spectre' } |
        Select-Object -First 1
    if (-not $crt) { $crt = $crtCandidates | Where-Object { $_.FullName -match '[\\/]x64[\\/]' -and $_.FullName -notmatch 'spectre' } | Select-Object -First 1 }
    if (-not $crt) { $crt = $crtCandidates | Select-Object -First 1 }
    if ($crt) {
        Get-ChildItem -Path $crt.Directory.FullName -Filter '*.dll' |
            ForEach-Object { Copy-Item $_.FullName $OutDir -Force }
        Write-Host "staging: MSVC runtime from $($crt.Directory.FullName)"
    } else {
        Write-Host 'staging: no MSVC runtime found under VCToolsRedistDir'
    }
}

Copy-Item -Path $runtimeDll -Destination $OutDir -Force
Copy-Item -Path (Join-Path $root 'dist\jhp-runtime.cjs') -Destination $OutDir -Force
foreach ($file in @('jhp.ini', 'README.md', 'LICENSE', 'CHANGELOG.md')) {
    $source = Join-Path $root $file
    if (Test-Path $source) { Copy-Item $source $OutDir -Force }
}

# Extension sources and manifests; every binary is rebuilt for x64 above.
Copy-Tree (Join-Path $root 'ext') (Join-Path $OutDir 'ext') `
    @('*\*.node', '*.node', '*\*.dll', '*.dll', '*\*.o', '*.o', '*\*.obj', '*.obj', '*\build\*')

Copy-Tree (Join-Path $root 'examples') (Join-Path $OutDir 'examples') @()
Copy-Tree (Join-Path $root 'nginx') (Join-Path $OutDir 'nginx') @()
New-Item -ItemType Directory -Force -Path (Join-Path $OutDir 'sapi\apache') | Out-Null
foreach ($file in @('jhp.conf', 'mod_jhp.c')) {
    $source = Join-Path $root "sapi\apache\$file"
    if (Test-Path $source) { Copy-Item $source (Join-Path $OutDir 'sapi\apache') -Force }
}

# Ready-to-use Apache snippet for the PHP-style module name.
@'
# httpd.conf:
#   LoadModule jhp_module modules/jhp8apache2_4.dll
#   Include conf/extra/mod_jhp.conf
#
# JHPEmbedded On  -> the engine runs inside httpd (jhp8ts.dll, mod_php style)
# JHPEmbedded Off -> proxy to a separate jhp-fpm.exe
LoadModule jhp_module modules/jhp8apache2_4.dll

<FilesMatch "\.jhp$">
    SetHandler jhp
</FilesMatch>

JHPEmbedded On
JHPFpmListen 127.0.0.1:9000
# JHPDocRoot C:/web/jhp-app
JHPBodyLimit 16M
'@ | Set-Content -Path (Join-Path $OutDir 'mod_jhp.conf') -Encoding ASCII

# ------------------------------------------------------------------ 7. smoke
# The smoke test runs with the payload as the working directory, the way an
# operator would after unzipping it. That also proves the install is
# self-contained: jhp.ini, ext\ and examples\ must all resolve from the binary's
# own directory, not from wherever the build happened to run.
if (-not $SkipTests -and -not $SkipFrontends) {
    Write-Step 'smoke test'
    Push-Location $OutDir
    try {
        $exe = Join-Path $OutDir 'jhp.exe'
        $size = (Get-Item $exe).Length
        if ($size -gt 2MB) { throw "jhp.exe is $size bytes - it should be a thin front-end" }

        & $exe -v
        if ($LASTEXITCODE -ne 0) { throw 'jhp.exe -v failed' }

        # Out-String matters: `& exe` hands back one string per output line, and
        # `array -notmatch 'x'` evaluates to the array of non-matching elements,
        # which is truthy whenever the output has more than one line.
        $answer = (& $exe -r 'echo 6*7;' 2>&1 | Out-String)
        if ($answer -notmatch '42') { throw "unexpected -r output:`n$answer" }

        $modules = (& $exe -m 2>&1 | Out-String)
        if ($modules -notmatch 'apcu\s+\(native\)') {
            throw "apcu extension was not loaded by jhp.exe (extension_dir=$OutDir\ext):`n$modules"
        }

        if (Test-Path (Join-Path $OutDir 'jhp-fpm.exe')) {
            & (Join-Path $OutDir 'jhp-fpm.exe') -v
            if ($LASTEXITCODE -ne 0) { throw 'jhp-fpm.exe -v failed' }
        }

        if (Test-Path (Join-Path $OutDir 'jhp-cgi.exe')) {
            $saved = @{
                REQUEST_METHOD  = $env:REQUEST_METHOD
                SCRIPT_FILENAME = $env:SCRIPT_FILENAME
                SCRIPT_NAME     = $env:SCRIPT_NAME
                REMOTE_ADDR     = $env:REMOTE_ADDR
            }
            $env:REQUEST_METHOD = 'GET'
            $env:SCRIPT_FILENAME = Join-Path $OutDir 'examples\www\demo\json.jhp'
            $env:SCRIPT_NAME = '/demo/json.jhp'
            $env:REMOTE_ADDR = '127.0.0.1'
            # Empty stdin keeps the CGI SAPI from waiting on an interactive console.
            $cgi = ('' | & (Join-Path $OutDir 'jhp-cgi.exe') | Out-String)
            foreach ($key in $saved.Keys) {
                if ($null -eq $saved[$key]) { Remove-Item "Env:\$key" -ErrorAction SilentlyContinue }
                else { Set-Item "Env:\$key" $saved[$key] }
            }
            if ($cgi -notmatch 'Status: 200') { throw "jhp-cgi.exe did not answer 200: $cgi" }
        }
    } finally {
        Pop-Location
    }

    Write-Host 'smoke test: ok'
}

# -------------------------------------------------------------------- 8. zip
if ($Zip) {
    Write-Step 'packaging zip'

    # Release payloads carry DLLs, not build leftovers. The scripts above already
    # redirect /IMPLIB and /PDB into %TEMP%, but a stale dist\win64 from an older
    # build would still smuggle *.lib/*.exp/*.pdb into the zip.
    $strays = Get-ChildItem -Path $OutDir -Recurse -File -Include '*.lib', '*.exp', '*.pdb', '*.obj'
    if ($strays) {
        $strays | ForEach-Object { Write-Host "zip: dropping build leftover $($_.FullName)" }
        $strays | Remove-Item -Force
    }

    $version = (& $nodeExe -p "require('./package.json').version").Trim()
    $zipPath = Join-Path (Split-Path -Parent $OutDir) "jhp-$version-win64.zip"
    if (Test-Path $zipPath) { Remove-Item $zipPath -Force }
    Compress-Archive -Path (Join-Path $OutDir '*') -DestinationPath $zipPath -CompressionLevel Optimal
    $sizeMB = [math]::Round((Get-Item $zipPath).Length / 1MB, 1)
    Write-Host "zip: $zipPath ($sizeMB MiB)"
}

Write-Step 'done'
Get-ChildItem $OutDir | Select-Object Name, @{ n = 'KiB'; e = { [math]::Round($_.Length / 1KB, 1) } } | Format-Table -AutoSize
