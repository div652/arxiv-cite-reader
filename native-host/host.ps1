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

function Write-Pdf($path, $data) {
  if (-not [IO.Path]::IsPathRooted($path) -or $path -notmatch '\.pdf$') { throw "Not a PDF path: $path" }
  if (-not [IO.File]::Exists($path)) { throw "File not found: $path" }
  $bytes = [Convert]::FromBase64String($data)
  if ($bytes.Length -lt 64 -or [Text.Encoding]::ASCII.GetString($bytes, 0, 5) -ne '%PDF-') { throw "Refusing to write: not a PDF" }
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
