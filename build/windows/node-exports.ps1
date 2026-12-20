# Reads the export table of the runtime DLL, so `jhp8ts.lib` can be regenerated
# under the new name.
#
#   . ./build/windows/node-exports.ps1
#   $names = Get-NodeExportList -DllPath .cache/libnode/jhp8ts.dll -DefPath .cache/.../node.def
#
# Two sources, in order of reliability:
#
#   1. `node.def` — written by Node's own tools/gen_node_def.cc, which walks the
#      PE export directory of libnode.dll and emits one forwarder per symbol so
#      that node.exe can re-export the whole API (that is what lets Windows
#      addons link against node.exe). It is an exact, machine-written copy of the
#      export list and always exists in a `vcbuild.bat dll` tree.
#   2. `dumpbin /exports` — text scraping, kept only as a fallback.
#
# Returns the bare export names, with `DATA` preserved for data symbols, ready
# to be written into a .def file.

function ConvertFrom-NodeDef {
    param([Parameter(Mandatory = $true)][string]$Path)

    $names = New-Object System.Collections.Generic.List[string]
    $seen = New-Object 'System.Collections.Generic.HashSet[string]'

    foreach ($raw in Get-Content -LiteralPath $Path) {
        $line = $raw.Trim()
        if (-not $line) { continue }
        if ($line.StartsWith(';')) { continue }
        if ($line -match '^(?i)(LIBRARY|NAME|DESCRIPTION|VERSION|STACKSIZE|HEAPSIZE|CODE|DATA|SECTIONS|SEGMENTS|EXPORTS)\b') { continue }

        #   ?Start@node@@YAHHQEAPEAD@Z = libnode.?Start@node@@YAHHQEAPEAD@Z
        # becomes
        #   ?Start@node@@YAHHQEAPEAD@Z
        # (drop the forwarder target, keep the exported name and any DATA tag)
        $line = [regex]::Replace($line, '\s*=\s*[^\s]+\.[^\s]+', '')
        $tokens = $line -split '\s+'
        $name = $tokens[0]
        if (-not $name -or $name -eq '@' -or $name -match '^\d+$') { continue }
        if ($tokens.Count -gt 1 -and $tokens[1] -match '^(?i)DATA$') { $name = "$name DATA" }
        if ($seen.Add($name)) { $names.Add($name) }
    }
    return $names.ToArray()
}

function ConvertFrom-DumpbinExports {
    param([Parameter(Mandatory = $true)][string]$DllPath)

    $names = New-Object System.Collections.Generic.List[string]
    $seen = New-Object 'System.Collections.Generic.HashSet[string]'

    $dumpbin = Get-Command dumpbin.exe -ErrorAction SilentlyContinue
    if (-not $dumpbin -and $env:VCToolsInstallDir) {
        $candidate = Join-Path $env:VCToolsInstallDir 'bin\HostX64\x64\dumpbin.exe'
        if (Test-Path $candidate) { $dumpbin = Get-Item $candidate }
    }
    if (-not $dumpbin) {
        Write-Host 'exports: dumpbin.exe not found'
        return $names.ToArray()
    }

    Write-Host "exports: reading $DllPath with $($dumpbin.Source) /exports"
    $text = (& $dumpbin.Source /nologo /exports $DllPath 2>&1 | Out-String)
    if ($text) {
        # ordinal  hint  RVA  name
        foreach ($m in [regex]::Matches($text, '(?m)^\s*\d+\s+\d+\s+[0-9A-Fa-f]{4,16}\s+(\S+)\s*$')) {
            if ($seen.Add($m.Groups[1].Value)) { $names.Add($m.Groups[1].Value) }
        }
    }
    if ($names.Count -lt 100) {
        Write-Host 'exports: unparsed dumpbin output, first 25 lines:'
        ($text -split "`r?`n" | Select-Object -First 25) | ForEach-Object { Write-Host "  $_" }
    }
    return $names.ToArray()
}

function Get-NodeExportList {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][string]$DllPath,
        [string]$DefPath = ''
    )

    $names = @()
    if ($DefPath -and (Test-Path -LiteralPath $DefPath)) {
        Write-Host "exports: reading $DefPath"
        $names = @(ConvertFrom-NodeDef -Path $DefPath)
    }
    if ($names.Count -lt 100) {
        $names = @(ConvertFrom-DumpbinExports -DllPath $DllPath)
    }
    Write-Host "exports: $($names.Count) symbols"
    return $names
}
