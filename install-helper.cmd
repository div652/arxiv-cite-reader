@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0native-host\install.ps1" %*
if "%~1"=="" pause
