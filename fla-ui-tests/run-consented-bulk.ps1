<#
.SYNOPSIS
    同意済資格情報一括取得 (frm201044) qua gia lap OQS-Sim: 検索 -> 2 dong, F8 dong 訪問 二郎.
    Doc DB SIM2000 tu Mac sau khi chay. Xem ConsentedBulkProbeTests.
.EXAMPLE
    C:\TCG\launch.ps1 -Cmd "run-consented-bulk.ps1"
#>
[CmdletBinding()]
param(
    [string]$Fixture = "ConsentedBulkProbeTests",
    [ValidateSet("Debug", "Release")]
    [string]$Configuration = "Debug"
)

$ErrorActionPreference = "Stop"
$project = Join-Path $PSScriptRoot "src\OchaCom.FlaUiTests\OchaCom.FlaUiTests.csproj"
$env:OCHA_KILL_ON_FAIL = "0"

$testArgs = @("test", $project, "-c", $Configuration, "--filter", "FullyQualifiedName~$Fixture",
    "--logger", "console;verbosity=detailed", "--logger", "trx;LogFileName=consented-bulk.trx")
Write-Host "dotnet $($testArgs -join ' ')" -ForegroundColor Cyan
& dotnet @testArgs
$exit = $LASTEXITCODE

$trx = Get-ChildItem -Path (Join-Path $PSScriptRoot "src\OchaCom.FlaUiTests") -Filter "consented-bulk.trx" -Recurse -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
if ($trx) {
    $kq = Join-Path $PSScriptRoot "consented-bulk-KQ.txt"
    Select-String -Path $trx.FullName -Pattern "=== KQ-" |
        ForEach-Object { $_.Line.Trim() } | Set-Content -Path $kq -Encoding UTF8
    Write-Host "Da loc dong KQ vao: $kq" -ForegroundColor Green
}
exit $exit
