# Downloads an Apache httpd 2.4 Windows build (Apache Lounge) and unpacks it so
# jhp8apache2_4.dll can be compiled against its headers and import libraries.
#
#   pwsh build/windows/get-apache.ps1 -Destination .cache/apache
#
# Produces <Destination>\Apache24\{include,lib,bin}. Returns the path of the
# unpacked "Apache24" directory.

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$Destination,
    # Optional override, e.g. a mirror or a local zip already on disk.
    [string]$Url
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Resolve-ApacheUrl {
    if ($Url) { return $Url }

    $index = 'https://www.apachelounge.com/download/'
    try {
        $page = (Invoke-WebRequest -Uri $index -UseBasicParsing -TimeoutSec 60).Content
        $match = [regex]::Match(
            $page,
            'href="(?<href>/download/[^"]*httpd-2\.4[^"]*[Ww]in64[^"]*\.zip)"')
        if ($match.Success) {
            return "https://www.apachelounge.com$($match.Groups['href'].Value)"
        }
        Write-Warning 'no Win64 httpd zip found on the Apache Lounge index page'
    } catch {
        Write-Warning "cannot read the Apache Lounge index: $($_.Exception.Message)"
    }

    # Pinned fallback: known-good 2.4.x build.
    return 'https://www.apachelounge.com/download/VS17/binaries/httpd-2.4.63-250207-win64-VS17.zip'
}

New-Item -ItemType Directory -Force -Path $Destination | Out-Null
$zip = Join-Path $Destination 'httpd.zip'

if (-not (Test-Path $zip)) {
    $download = Resolve-ApacheUrl
    Write-Host "apache: downloading $download"
    Invoke-WebRequest -Uri $download -OutFile $zip -UseBasicParsing -TimeoutSec 600
}

$extract = Join-Path $Destination 'extract'
if (Test-Path $extract) { Remove-Item -Recurse -Force $extract }
Expand-Archive -Path $zip -DestinationPath $extract -Force

$apacheRoot = Get-ChildItem -Path $extract -Directory |
    Where-Object { Test-Path (Join-Path $_.FullName 'include\httpd.h') } |
    Select-Object -First 1

if (-not $apacheRoot) {
    throw "downloaded archive does not look like an Apache httpd build (no include\httpd.h)"
}

$final = Join-Path $Destination 'Apache24'
if (Test-Path $final) { Remove-Item -Recurse -Force $final }
Move-Item -Path $apacheRoot.FullName -Destination $final

foreach ($required in @('include\httpd.h', 'lib\libhttpd.lib', 'lib\libapr-1.lib')) {
    if (-not (Test-Path (Join-Path $final $required))) {
        throw "Apache build is missing $required"
    }
}

Write-Host "apache: ready at $final"
