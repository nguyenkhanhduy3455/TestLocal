<#
.SYNOPSIS
    診療チェック：オンライン資格確認 (frm301003) qua OQS-Sim.
    Doc DB SIM2000 tu Mac sau khi chay. Xem OqsMonthlyCheckProbeTests.
.EXAMPLE
    C:\TCG\launch.ps1 -Cmd "run-oqs-monthly.ps1"
#>
[CmdletBinding()]
param(
    [string]$Fixture = "OqsMonthlyCheckProbeTests",
    [ValidateSet("Debug", "Release")]
    [string]$Configuration = "Debug"
)

$ErrorActionPreference = "Stop"
$project = Join-Path $PSScriptRoot "src\OchaCom.FlaUiTests\OchaCom.FlaUiTests.csproj"
$env:OCHA_KILL_ON_FAIL = "0"

$testArgs = @("test", $project, "-c", $Configuration, "--filter", "FullyQualifiedName~$Fixture",
    "--logger", "console;verbosity=detailed", "--logger", "trx;LogFileName=oqs-monthly.trx")
Write-Host "dotnet $($testArgs -join ' ')" -ForegroundColor Cyan
& dotnet @testArgs
$exit = $LASTEXITCODE

$trx = Get-ChildItem -Path (Join-Path $PSScriptRoot "src\OchaCom.FlaUiTests") -Filter "oqs-monthly.trx" -Recurse -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
if ($trx) {
    $kq = Join-Path $PSScriptRoot "oqs-monthly-KQ.txt"
    Select-String -Path $trx.FullName -Pattern "=== KQ-" |
        ForEach-Object { $_.Line.Trim() } | Set-Content -Path $kq -Encoding UTF8
    Write-Host "Da loc dong KQ vao: $kq" -ForegroundColor Green
}
exit $exit
