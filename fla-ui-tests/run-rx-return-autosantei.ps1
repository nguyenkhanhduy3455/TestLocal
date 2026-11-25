<#
.SYNOPSIS
    PROBE legacy (RxReturnAutoSanteiProbeTests): sau khi quay ve tu man don thuoc, 診療入力 co hoi lai
    「〜を算定しますか？」 khong; Shift+F5 co lot qua カルテ記載選択 khong; 用法登録 (frm503006) click/double-click.
    Dung benh nhan TEST dung moi (990000+), xoa o cuoi. KHONG bam F9 tren 診療入力.
    -Mode paper VA tam Ocha.xml RXScreenUse=false roi tra lai nguyen byte. Moi mode tat MENU.exe dang chay.
.EXAMPLE
    C:\TCG\launch.ps1 -Cmd "run-rx-return-autosantei.ps1 -Mode electronic"
    C:\TCG\launch.ps1 -Cmd "run-rx-return-autosantei.ps1 -Mode paper"
#>
[CmdletBinding()]
param(
    [ValidateSet("electronic", "paper")][string]$Mode = "electronic",
    [string]$TrtDt = (Get-Date -Format "yyyy-MM-dd"),
    [ValidateSet("Debug", "Release")][string]$Configuration = "Debug"
)

$ErrorActionPreference = "Stop"
$project = Join-Path $PSScriptRoot "src\OchaCom.FlaUiTests\OchaCom.FlaUiTests.csproj"
$env:OCHA_RX_PROBE_MODE = $Mode
$env:OCHA_TRT_DT = $TrtDt
$env:OCHA_TEST_PATIENT_ALLOW_SEED = "1"
$env:OCHA_KILL_ON_FAIL = "0"

$trxName = "rx-return-autosantei-$Mode.trx"
$testArgs = @("test", $project, "-c", $Configuration, "--filter", "FullyQualifiedName~RxReturnAutoSanteiProbeTests",
    "--logger", "console;verbosity=detailed", "--logger", "trx;LogFileName=$trxName")
Write-Host "dotnet $($testArgs -join ' ')" -ForegroundColor Cyan
& dotnet @testArgs
$exit = $LASTEXITCODE

$trx = Get-ChildItem -Path (Join-Path $PSScriptRoot "src\OchaCom.FlaUiTests") -Filter $trxName -Recurse -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
if ($trx) {
    $kq = Join-Path $PSScriptRoot "rx-return-autosantei-$Mode-KQ.txt"
    Select-String -Path $trx.FullName -Pattern "=== KQ-" |
        ForEach-Object { $_.Line.Trim() } | Set-Content -Path $kq -Encoding UTF8
    Write-Host "Da loc dong KQ vao: $kq" -ForegroundColor Green
}
exit $exit
