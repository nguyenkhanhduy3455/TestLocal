<#
.SYNOPSIS
    PROBE legacy (RxFkeyIssueTypeProbeTests): trang thai phim F cua frm210002 khi vao tu 診療入力 va doi 発行形態 / tab.
.EXAMPLE
    C:\TCG\launch.ps1 -Cmd "run-rx-fkey-issuetype.ps1"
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

$trxName = "rx-fkey-issuetype.trx"
$testArgs = @("test", $project, "-c", $Configuration, "--filter", "FullyQualifiedName~RxFkeyIssueTypeProbeTests",
    "--logger", "console;verbosity=detailed", "--logger", "trx;LogFileName=$trxName")
Write-Host "dotnet $($testArgs -join ' ')" -ForegroundColor Cyan
& dotnet @testArgs
$exit = $LASTEXITCODE

$trx = Get-ChildItem -Path (Join-Path $PSScriptRoot "src\OchaCom.FlaUiTests") -Filter $trxName -Recurse -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
if ($trx) {
    $kq = Join-Path $PSScriptRoot "rx-fkey-issuetype-KQ.txt"
    Select-String -Path $trx.FullName -Pattern "=== KQ-" |
        ForEach-Object { $_.Line.Trim() } | Set-Content -Path $kq -Encoding UTF8
    Write-Host "Da loc dong KQ vao: $kq" -ForegroundColor Green
}
exit $exit
