# Registers the save helper with Edge and Chrome for the current user.
#   install-helper.cmd              install
#   install-helper.cmd -Uninstall   remove
param([switch]$Uninstall)
$ErrorActionPreference = "Stop"
$name = "com.div652.cite_reader"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent $here
$keys = @("HKCU:\Software\Google\Chrome\NativeMessagingHosts\$name",
          "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$name")

if ($Uninstall) {
  foreach ($k in $keys) { if (Test-Path $k) { Remove-Item $k -Force } }
  Remove-Item (Join-Path $here "$name.json") -ErrorAction SilentlyContinue
  Write-Host "Save helper removed."
  exit 0
}

# An unpacked extension's ID comes from its folder path: SHA-256 of the
# UTF-16 path, first 16 bytes, each hex digit mapped 0-f -> a-p.
function Get-UnpackedId([string]$path) {
  $path = $path.TrimEnd('\')
  if ($path -match '^[a-z]:') { $path = $path.Substring(0, 1).ToUpper() + $path.Substring(1) }
  $sha = [Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::Unicode.GetBytes($path))
  $hex = -join ($sha[0..15] | ForEach-Object { '{0:x2}' -f $_ })
  -join ($hex.ToCharArray() | ForEach-Object { [char]([Convert]::ToInt32([string]$_, 16) + 97) })
}

$id = Get-UnpackedId (Resolve-Path $root).Path
$manifest = [ordered]@{
  name = $name
  description = "arXiv Cite Reader save helper"
  path = (Join-Path $here "host.cmd")
  type = "stdio"
  allowed_origins = @("chrome-extension://$id/")
}
$manifestPath = Join-Path $here "$name.json"
$manifest | ConvertTo-Json | Set-Content -Path $manifestPath -Encoding ASCII
foreach ($k in $keys) {
  New-Item -Path $k -Force | Out-Null
  Set-ItemProperty -Path $k -Name "(default)" -Value $manifestPath
}
Write-Host "Save helper installed for Edge and Chrome."
Write-Host "Extension ID: $id   (from $root)"
Write-Host "If you move this folder, run install-helper.cmd again."
