<#
.SYNOPSIS
    診療入力 登録 -> UpdateRx: probe GHI DB. Xem RxSaveProbeTests.
.EXAMPLE
    C:\TCG\launch.ps1 -Cmd "run-rx-save.ps1 -PatNo 4031 -TrtDt 2026-10-07 -Case Tc0b"
#>
[CmdletBinding()]
param(
    [string]$PatNo = "4031",
    [string]$TrtDt = "2026-10-07",
    [string]$Case = "",
    [ValidateSet("Debug", "Release")]
    [string]$Configuration = "Debug"
)

$ErrorActionPreference = "Stop"
$project = Join-Path $PSScriptRoot "src\OchaCom.FlaUiTests\OchaCom.FlaUiTests.csproj"
$env:OCHA_PAT_NO = $PatNo
$env:OCHA_TRT_DT = $TrtDt
$env:OCHA_KILL_ON_FAIL = "0"

$filter = "FullyQualifiedName~RxSaveProbeTests"
if ($Case -ne "") { $filter += "&FullyQualifiedName~$Case" }

$testArgs = @("test", $project, "-c", $Configuration, "--filter", $filter,
    "--logger", "console;verbosity=detailed", "--logger", "trx;LogFileName=rx-save.trx")
Write-Host "dotnet $($testArgs -join ' ')" -ForegroundColor Cyan
& dotnet @testArgs
$exit = $LASTEXITCODE

$trx = Get-ChildItem -Path (Join-Path $PSScriptRoot "src\OchaCom.FlaUiTests") -Filter "rx-save.trx" -Recurse -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
if ($trx) {
    $kq = Join-Path $PSScriptRoot "rx-save-KQ.txt"
    Select-String -Path $trx.FullName -Pattern "=== KQ-" |
        ForEach-Object { $_.Line.Trim() } | Set-Content -Path $kq -Encoding UTF8
    Write-Host "Da loc dong KQ vao: $kq" -ForegroundColor Green
}
exit $exit
