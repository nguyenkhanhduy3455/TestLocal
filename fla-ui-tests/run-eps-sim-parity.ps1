<#
.SYNOPSIS
    PROBE legacy (EpsSimParityProbeTests): frm210002 tab 院外 voi EPS gia lap C:\TCG\eps-sim, theo thu tu
    cac ca cua prescription-eps-mock.spec.ts (web). Benh nhan TEST dung moi (990000+), seed TRNTRN hom nay,
    F4/F7/F8 ghi RX_INF + F9 ghi TOKENS -> teardown don RX_* va tra lai TOKENS. Tat MENU.exe dang chay.
.EXAMPLE
    C:\TCG\launch.ps1 -Cmd "run-eps-sim-parity.ps1"
#>
[CmdletBinding()]
param(
    [string]$TrtDt = (Get-Date -Format "yyyy-MM-dd"),
    [ValidateSet("Debug", "Release")][string]$Configuration = "Debug"
)

$ErrorActionPreference = "Stop"
$project = Join-Path $PSScriptRoot "src\OchaCom.FlaUiTests\OchaCom.FlaUiTests.csproj"
$env:OCHA_TRT_DT = $TrtDt
$env:OCHA_TEST_PATIENT_ALLOW_SEED = "1"
$env:OCHA_KILL_ON_FAIL = "0"

if (-not (Get-NetTCPConnection -State Listen -LocalPort 5001 -ErrorAction SilentlyContinue)) {
    schtasks /run /tn EPS-Sim | Out-Null
    Start-Sleep 5
}

$trxName = "eps-sim-parity.trx"
$testArgs = @("test", $project, "-c", $Configuration, "--filter", "FullyQualifiedName~EpsSimParityProbeTests",
    "--logger", "console;verbosity=detailed", "--logger", "trx;LogFileName=$trxName")
Write-Host "dotnet $($testArgs -join ' ')" -ForegroundColor Cyan
& dotnet @testArgs
$exit = $LASTEXITCODE

$trx = Get-ChildItem -Path (Join-Path $PSScriptRoot "src\OchaCom.FlaUiTests") -Filter $trxName -Recurse -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
if ($trx) {
    $kq = Join-Path $PSScriptRoot "eps-sim-parity-KQ.txt"
    Select-String -Path $trx.FullName -Pattern "=== KQ-" |
        ForEach-Object { $_.Line.Trim() } | Set-Content -Path $kq -Encoding UTF8
    Write-Host "Da loc dong KQ vao: $kq" -ForegroundColor Green
}
exit $exit
