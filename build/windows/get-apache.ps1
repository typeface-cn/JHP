# Downloads an Apache httpd 2.4 Windows build (Apache Lounge) and unpacks it so
# jhp8apache2_4.dll can be compiled against its headers and import libraries.
#
#   pwsh build/windows/get-apache.ps1 -Destination .cache/apache
#   pwsh build/windows/get-apache.ps1 -Destination .cache/apache -Url https://…/httpd.zip
#
# VS17 (Visual Studio 2022) packages are preferred because `windows-latest`
# still ships the v17 toolset; VS18 packages are used when no VS17 one is
# listed. Downloads go through curl.exe, which follows Apache Lounge's
# https -> http redirect (Invoke-WebRequest refuses that by default).
#
# Produces <Destination>\Apache24\{include,lib,bin}.

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$Destination,
    # Optional override: a mirror, a tag-specific build, or a local zip on disk.
    [string]$Url
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$indexPages = @(
    'https://www.apachelounge.com/download/VS17/',
    'https://www.apachelounge.com/download/'
)

# Last-resort pins, verified by hand against the live site.
$pinned = @(
    'https://www.apachelounge.com/download/VS17/binaries/httpd-2.4.66-251206-Win64-VS17.zip',
    'https://www.apachelounge.com/download/VS18/binaries/httpd-2.4.72-261209-Win64-VS18.zip'
)

function Get-PageText([string]$url) {
    if (Get-Command curl.exe -ErrorAction SilentlyContinue) {
        $text = & curl.exe -fsSL --retry 2 --max-time 90 $url 2>$null
        if ($LASTEXITCODE -eq 0 -and $text) { return ($text -join "`n") }
    }
    try {
        $params = @{ Uri = $url; UseBasicParsing = $true; TimeoutSec = 90 }
        if ((Get-Command Invoke-WebRequest).Parameters.ContainsKey('AllowInsecureRedirect')) {
            $params.AllowInsecureRedirect = $true
        }
        return (Invoke-WebRequest @params).Content
    } catch {
        Write-Verbose "cannot read $url : $($_.Exception.Message)"
        return $null
    }
}

function Get-DownloadCandidates {
    if ($Url) { return @($Url) }

    $found = New-Object System.Collections.Generic.List[string]
    foreach ($page in $indexPages) {
        $html = Get-PageText $page
        if (-not $html) { continue }
        foreach ($match in [regex]::Matches($html, 'href="(?<href>/download/[^"]*?httpd-2\.4[^"]*?[Ww]in64[^"]*?\.zip)"')) {
            $href = 'https://www.apachelounge.com' + $match.Groups['href'].Value
            if (-not $found.Contains($href)) { $found.Add($href) }
        }
        if ($found.Count -gt 0) { break }
    }

    if ($found.Count -eq 0) {
        Write-Warning 'no Win64 httpd zip listed on apachelounge.com, using pinned URLs'
        return $pinned
    }

    # VS17 first, then newest 2.4.x.
    $ordered = $found | Sort-Object -Property @(
        @{ Expression = { if ($_ -match '/VS17/') { 0 } else { 1 } } },
        @{ Expression = { if ($_ -match 'httpd-2\.4\.(\d+)') { [int]$Matches[1] } else { 0 } }; Descending = $true }
    )
    return @($ordered) + $pinned
}

function Test-ZipFile([string]$path) {
    if (-not (Test-Path $path)) { return $false }
    if ((Get-Item $path).Length -lt 1MB) { return $false }
    $stream = [System.IO.File]::OpenRead($path)
    try {
        $b0 = $stream.ReadByte()
        $b1 = $stream.ReadByte()
    } finally {
        $stream.Dispose()
    }
    return ($b0 -eq 0x50 -and $b1 -eq 0x4B)  # "PK"
}

function Save-Zip([string]$url, [string]$path) {
    Write-Host "apache: downloading $url"
    if (Get-Command curl.exe -ErrorAction SilentlyContinue) {
        & curl.exe -fL --retry 3 --retry-delay 2 --max-time 900 -o $path $url
        if ($LASTEXITCODE -eq 0 -and (Test-ZipFile $path)) { return $true }
    }
    try {
        $params = @{ Uri = $url; OutFile = $path; UseBasicParsing = $true; TimeoutSec = 900 }
        if ((Get-Command Invoke-WebRequest).Parameters.ContainsKey('AllowInsecureRedirect')) {
            $params.AllowInsecureRedirect = $true
        }
        Invoke-WebRequest @params
    } catch {
        Write-Warning "download failed: $($_.Exception.Message)"
        return $false
    }
    return (Test-ZipFile $path)
}

New-Item -ItemType Directory -Force -Path $Destination | Out-Null
$Destination = [System.IO.Path]::GetFullPath($Destination)
$zip = Join-Path $Destination 'httpd.zip'

if (-not (Test-ZipFile $zip)) {
    Remove-Item $zip -Force -ErrorAction SilentlyContinue
    $ok = $false
    foreach ($candidate in Get-DownloadCandidates) {
        if (Save-Zip $candidate $zip) { $ok = $true; break }
        Write-Warning "candidate rejected: $candidate"
    }
    if (-not $ok) {
        throw 'could not download an Apache httpd Win64 package; pass -Url with a working mirror'
    }
}

$extract = Join-Path $Destination 'extract'
if (Test-Path $extract) { Remove-Item -Recurse -Force $extract }
Expand-Archive -Path $zip -DestinationPath $extract -Force

$apacheRoot = Get-ChildItem -Path $extract -Directory -Recurse |
    Where-Object { Test-Path (Join-Path $_.FullName 'include\httpd.h') } |
    Select-Object -First 1

if (-not $apacheRoot) {
    throw 'downloaded archive does not look like an Apache httpd build (no include\httpd.h)'
}

$final = Join-Path $Destination 'Apache24'
if (Test-Path $final) { Remove-Item -Recurse -Force $final }
Move-Item -Path $apacheRoot.FullName -Destination $final

foreach ($required in @('include\httpd.h', 'lib\libhttpd.lib', 'lib\libapr-1.lib', 'lib\libaprutil-1.lib')) {
    if (-not (Test-Path (Join-Path $final $required))) {
        throw "Apache build is missing $required"
    }
}

Write-Host "apache: ready at $final"
