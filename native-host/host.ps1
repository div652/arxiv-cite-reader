# Native messaging host for arXiv Cite Reader: lets the reader overwrite the
# PDF you opened, so Ctrl+S and autosave keep the same file.
# Protocol: 4-byte little-endian length + UTF-8 JSON, both ways.
# Requests: {op:"ping"} | {op:"write", path:"C:\...\x.pdf", data:"<base64>"}
# Only existing .pdf files are ever written.
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Web.Extensions
$json = New-Object System.Web.Script.Serialization.JavaScriptSerializer
$json.MaxJsonLength = [int]::MaxValue
$stdin = [Console]::OpenStandardInput()
$stdout = [Console]::OpenStandardOutput()

function Read-Exact([int]$n) {
  $buf = New-Object byte[] $n; $off = 0
  while ($off -lt $n) {
    $got = $stdin.Read($buf, $off, $n - $off)
    if ($got -le 0) { return $null }
    $off += $got
  }
  return ,$buf
}

function Send-Reply($obj) {
  $bytes = [Text.Encoding]::UTF8.GetBytes($json.Serialize($obj))
  $stdout.Write([BitConverter]::GetBytes([int]$bytes.Length), 0, 4)
  $stdout.Write($bytes, 0, $bytes.Length)
  $stdout.Flush()
}

# Before overwriting, keep the file as it was before the reader first wrote it,
# plus at most one copy per hour (newest 20), in <extension folder>\backups.
function Backup-Pdf($path) {
  $dir = Join-Path (Split-Path -Parent $PSScriptRoot) "backups"
  [IO.Directory]::CreateDirectory($dir) | Out-Null
  $sha = [Security.Cryptography.SHA1]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($path.ToLower()))
  $tag = -join ($sha[0..3] | ForEach-Object { '{0:x2}' -f $_ })
  $base = "$([IO.Path]::GetFileNameWithoutExtension($path)) [$tag]"
  $first = Join-Path $dir "$base before-reader.pdf"
  if (-not [IO.File]::Exists($first)) { [IO.File]::Copy($path, $first); return }
  $old = @(Get-ChildItem -LiteralPath $dir -Filter "$base 2*.pdf" | Sort-Object Name -Descending)
  $newest = if ($old.Count) { $old[0].LastWriteTime } else { [DateTime]::MinValue }
  $paths = @($old | ForEach-Object { $_.FullName })
  if ($newest -lt (Get-Date).AddHours(-1)) {
    $copy = Join-Path $dir "$base $(Get-Date -Format 'yyyy-MM-dd HHmm').pdf"
    [IO.File]::Copy($path, $copy, $true)
    [IO.File]::SetLastWriteTime($copy, (Get-Date))
    $paths = @($copy) + $paths
  }
  $paths | Select-Object -Skip 20 | ForEach-Object { Remove-Item -LiteralPath $_ -Force }
}

function Write-Pdf($path, $data) {
  if (-not [IO.Path]::IsPathRooted($path) -or $path -notmatch '\.pdf$') { throw "Not a PDF path: $path" }
  if (-not [IO.File]::Exists($path)) { throw "File not found: $path" }
  $bytes = [Convert]::FromBase64String($data)
  if ($bytes.Length -lt 64 -or [Text.Encoding]::ASCII.GetString($bytes, 0, 5) -ne '%PDF-') { throw "Refusing to write: not a PDF" }
  Backup-Pdf $path
  # Write next to the file, then swap it in, so a crash never leaves half a PDF.
  $tmp = "$path.citereader-tmp"
  [IO.File]::WriteAllBytes($tmp, $bytes)
  try { [IO.File]::Replace($tmp, $path, $null) }
  catch { [IO.File]::Copy($tmp, $path, $true); [IO.File]::Delete($tmp) }
  return $bytes.Length
}

$len = Read-Exact 4
if ($null -eq $len) { exit 0 }
$body = Read-Exact ([BitConverter]::ToInt32($len, 0))
try {
  $msg = $json.DeserializeObject([Text.Encoding]::UTF8.GetString($body))
  switch ($msg["op"]) {
    "ping"  { Send-Reply @{ ok = $true; version = 1 } }
    "write" { Send-Reply @{ ok = $true; size = (Write-Pdf $msg["path"] $msg["data"]) } }
    default { Send-Reply @{ ok = $false; error = "Unknown op" } }
  }
} catch {
  Send-Reply @{ ok = $false; error = $_.Exception.Message }
}
