# OQS simulator for WinForm frm201044 (同意済資格情報一括取得).
# Watches the OQS request folder and answers:
#   OQSmuhvq01req_<code>.xml -> OQSmuhvq01res_<code>.xml  (受付番号)
#   OQSmuhvq02req_<code>.xml -> OQSmuhvq02res_<code>.zip  (2 units, both without 照会番号)
#   OQSsihvd01req_<code>.xml -> OQSsihvd01res_<code>.xml  (取消 OK)
#   OQSmuquc01req_<code>.xml -> OQSmuquc01res_<code>.xml  (資格確認一括照会: 受付番号; request kept per 受付番号)
#   OQSmuquc02req_<code>.xml -> OQSmuquc02res_<code>.xml  (1st download per 受付番号: SegmentOfResult 2 (処理中),
#                               then 1 with one BulkConfirmUnit per sent QualificationConfirmSearchInfo)
#   被保険者証番号 suffix drives the unit: 9999 → 資格有効性 4 (no result), 8888 → ProcessingResultStatus 2,
#   7777 → 負担割合 020, 6666 → 本人家族 2 (家族), 5555 → 負担割合 empty, otherwise 有効 / 030 / 本人.
# Handled requests are moved to .\log with the response written next to them.
param(
    [string]$ReqDir = 'C:\hpkicardless-clientadapter-server\req',
    [string]$ResDir = 'C:\hpkicardless-clientadapter-server\res'
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$LogDir = Join-Path $PSScriptRoot 'log'
New-Item -ItemType Directory -Force -Path $ReqDir, $ResDir, $LogDir | Out-Null
$Utf8 = New-Object System.Text.UTF8Encoding($false)

function Log([string]$m) {
    $line = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' ' + $m
    Add-Content -Path (Join-Path $LogDir 'oqs-sim.log') -Value $line -Encoding UTF8
}

function Now14 { Get-Date -Format 'yyyyMMddHHmmss' }

function Res01 {
    $rn = 'SIMHV' + (Now14)
    @"
<?xml version="1.0" encoding="utf-8"?>
<XmlMsg>
  <MessageHeader>
    <ProcessExecutionTime>$(Now14)</ProcessExecutionTime>
    <MedicalInstitutionCode></MedicalInstitutionCode>
    <ArbitraryFileIdentifier></ArbitraryFileIdentifier>
    <CharacterCodeIdentifier>0</CharacterCodeIdentifier>
  </MessageHeader>
  <MessageBody>
    <ReceptionNumber>$rn</ReceptionNumber>
    <ReceptionDateTime>$(Now14)</ReceptionDateTime>
  </MessageBody>
</XmlMsg>
"@
}

function Unit([string]$number, [string]$name, [string]$kana, [string]$sex, [string]$birth, [string]$time) {
    $today = Get-Date -Format 'yyyyMMdd'
    $until = (Get-Date).AddYears(1).ToString('yyyyMMdd')
    @"
  <BulkConfirmUnit>
    <PrescriptionIssueSelect>1</PrescriptionIssueSelect>
    <QualificationValidity>1</QualificationValidity>
    <QualificationConsFlg>1</QualificationConsFlg>
    <QualificationConsTime>$today$time</QualificationConsTime>
    <QualificationAvailableTime>${until}235959</QualificationAvailableTime>
    <QualificationConsExpiredReason></QualificationConsExpiredReason>
    <ResultList>
      <ResultOfQualificationConfirmation>
        <InsuredCardClassification>01</InsuredCardClassification>
        <InsurerNumber>06139980</InsurerNumber>
        <InsuredCardSymbol>訪問</InsuredCardSymbol>
        <InsuredIdentificationNumber>$number</InsuredIdentificationNumber>
        <InsuredBranchNumber>01</InsuredBranchNumber>
        <PersonalFamilyClassification>1</PersonalFamilyClassification>
        <InsuredName></InsuredName>
        <Name>$name</Name>
        <NameOfOther></NameOfOther>
        <NameKana>$kana</NameKana>
        <NameOfOtherKana></NameOfOtherKana>
        <Sex1>$sex</Sex1>
        <Sex2></Sex2>
        <Birthdate>$birth</Birthdate>
        <Address>東京都千代田区永田町1-99-99</Address>
        <PostNumber>100-0014</PostNumber>
        <QualificationDate>20200401</QualificationDate>
        <DisqualificationDate></DisqualificationDate>
        <InsuredCertificateIssuanceDate>20200401</InsuredCertificateIssuanceDate>
        <InsuredCardValidDate>20200401</InsuredCardValidDate>
        <InsuredCardExpirationDate>20270331</InsuredCardExpirationDate>
        <InsuredPartialContributionRatio>030</InsuredPartialContributionRatio>
        <PreschoolClassification></PreschoolClassification>
        <ReasonOfLoss></ReasonOfLoss>
        <InsurerName>サンプル保険者</InsurerName>
        <OnsRegistrationTime>$(Now14)</OnsRegistrationTime>
      </ResultOfQualificationConfirmation>
    </ResultList>
    <ReferenceNumber></ReferenceNumber>
  </BulkConfirmUnit>
"@
}

function Res02([string]$receptionNumber) {
    @"
<?xml version="1.0" encoding="utf-8"?>
<XmlMsg>
  <MessageHeader>
    <ProcessExecutionTime>$(Now14)</ProcessExecutionTime>
    <MedicalInstitutionCode></MedicalInstitutionCode>
    <ArbitraryFileIdentifier></ArbitraryFileIdentifier>
    <ReceptionNumber>$receptionNumber</ReceptionNumber>
    <SegmentOfResult>1</SegmentOfResult>
    <ErrorCode></ErrorCode>
    <ErrorMessage></ErrorMessage>
    <NumberOfNormalProcessing>2</NumberOfNormalProcessing>
    <CharacterCodeIdentifier>0</CharacterCodeIdentifier>
  </MessageHeader>
  <MessageBody>
    <ProcessingResultStatus>1</ProcessingResultStatus>
    <ProcessingResultCode></ProcessingResultCode>
    <ProcessingResultMessage></ProcessingResultMessage>
$(Unit '5001' '訪問　一子' 'ﾎｳﾓﾝ ｲﾁｺ' '2' '19400301' '100000')
$(Unit '5002' '訪問　二郎' 'ﾎｳﾓﾝ ｼﾞﾛｳ' '1' '19420615' '103000')
  </MessageBody>
</XmlMsg>
"@
}

function ResSihvd01 {
    @"
<?xml version="1.0" encoding="utf-8"?>
<XmlMsg>
  <MessageHeader>
    <ProcessExecutionTime>$(Now14)</ProcessExecutionTime>
    <MedicalInstitutionCode></MedicalInstitutionCode>
    <ArbitraryFileIdentifier></ArbitraryFileIdentifier>
    <SegmentOfResult>1</SegmentOfResult>
    <ErrorCode></ErrorCode>
    <ErrorMessage></ErrorMessage>
    <CharacterCodeIdentifier>0</CharacterCodeIdentifier>
  </MessageHeader>
  <MessageBody>
    <ProcessingResultStatus>1</ProcessingResultStatus>
    <ProcessingResultCode></ProcessingResultCode>
    <ProcessingResultMessage></ProcessingResultMessage>
  </MessageBody>
</XmlMsg>
"@
}


$MuqDir = Join-Path $LogDir 'muquc'
New-Item -ItemType Directory -Force -Path $MuqDir | Out-Null

function X([string]$v) { [Security.SecurityElement]::Escape($v) }

function ResMuquc01([string]$body) {
    $rn = 'SIMBQ' + (Now14) + (Get-Random -Minimum 100 -Maximum 999)
    [IO.File]::WriteAllText((Join-Path $MuqDir "$rn.xml"), $body, $Utf8)
    @"
<?xml version="1.0" encoding="utf-8"?>
<XmlMsg>
  <MessageHeader>
    <ProcessExecutionTime>$(Now14)</ProcessExecutionTime>
    <MedicalInstitutionCode></MedicalInstitutionCode>
    <ArbitraryFileIdentifier></ArbitraryFileIdentifier>
    <CharacterCodeIdentifier>0</CharacterCodeIdentifier>
  </MessageHeader>
  <MessageBody>
    <ReceptionNumber>$rn</ReceptionNumber>
    <ReceptionDateTime>$(Now14)</ReceptionDateTime>
  </MessageBody>
</XmlMsg>
"@
}

function MuqUnit($info) {
    $number = [string]$info.InsuredIdentificationNumber
    $echo = $info.OuterXml
    $status = '1'; $code = ''; $msg = ''; $validity = '1'; $ratio = '030'; $family = '1'; $result = $true
    if ($number.EndsWith('9999')) { $validity = '4'; $result = $false }
    elseif ($number.EndsWith('8888')) { $status = '2'; $code = 'SIM0801E'; $msg = '照会対象の資格情報が見つかりません。（シム）'; $validity = ''; $result = $false }
    elseif ($number.EndsWith('7777')) { $ratio = '020' }
    elseif ($number.EndsWith('6666')) { $family = '2' }
    elseif ($number.EndsWith('5555')) { $ratio = '' }
    $res = ''
    if ($result) {
        $res = @"
    <ResultOfQualificationConfirmation>
      <InsuredCardClassification>01</InsuredCardClassification>
      <InsurerNumber>$(X $info.InsurerNumber)</InsurerNumber>
      <InsuredCardSymbol>$(X $info.InsuredCardSymbol)</InsuredCardSymbol>
      <InsuredIdentificationNumber>$(X $number)</InsuredIdentificationNumber>
      <InsuredBranchNumber>$(X $info.InsuredBranchNumber)</InsuredBranchNumber>
      <PersonalFamilyClassification>$family</PersonalFamilyClassification>
      <InsuredName></InsuredName>
      <Name>照会　太郎</Name>
      <NameOfOther></NameOfOther>
      <NameKana>ｼｮｳｶｲ ﾀﾛｳ</NameKana>
      <NameOfOtherKana></NameOfOtherKana>
      <Sex1>1</Sex1>
      <Sex2></Sex2>
      <Birthdate>$(X $info.Birthdate)</Birthdate>
      <Address>東京都千代田区永田町1-99-99</Address>
      <PostNumber>100-0014</PostNumber>
      <InsuredCertificateIssuanceDate>20200401</InsuredCertificateIssuanceDate>
      <InsuredCardValidDate>20200401</InsuredCardValidDate>
      <InsuredCardExpirationDate>20270331</InsuredCardExpirationDate>
      <InsuredPartialContributionRatio>$ratio</InsuredPartialContributionRatio>
      <PreschoolClassification></PreschoolClassification>
      <ReasonOfLoss></ReasonOfLoss>
      <InsurerName>サンプル保険者</InsurerName>
      <LimitApplicationCertificateChanged></LimitApplicationCertificateChanged>
    </ResultOfQualificationConfirmation>
"@
    }
    @"
  <BulkConfirmUnit>
    $echo
    <ProcessingResultStatus>$status</ProcessingResultStatus>
    <ProcessingResultCode>$code</ProcessingResultCode>
    <ProcessingResultMessage>$msg</ProcessingResultMessage>
    <QualificationValidity>$validity</QualificationValidity>
$res    <ReferenceNumber></ReferenceNumber>
  </BulkConfirmUnit>
"@
}

function ResMuquc02([string]$rn) {
    $countFile = Join-Path $MuqDir "$rn.count"
    $n = 0; if (Test-Path $countFile) { $n = [int](Get-Content $countFile) }
    $n++; Set-Content -Path $countFile -Value $n
    $reqFile = Join-Path $MuqDir "$rn.xml"
    $segment = '1'; $units = ''; $total = 0
    if ($n -eq 1 -or -not (Test-Path $reqFile)) { $segment = '2' }
    else {
        [xml]$req = [IO.File]::ReadAllText($reqFile)
        $infos = @($req.XmlMsg.MessageBody.QualificationConfirmSearchInfo)
        $total = $infos.Count
        $units = ($infos | ForEach-Object { MuqUnit $_ }) -join "`n"
        $date = $req.XmlMsg.MessageHeader.QualificationConfirmationDate
    }
    @"
<?xml version="1.0" encoding="utf-8"?>
<XmlMsg>
  <MessageHeader>
    <ProcessExecutionTime>$(Now14)</ProcessExecutionTime>
    <QualificationConfirmationDate>$date</QualificationConfirmationDate>
    <MedicalInstitutionCode></MedicalInstitutionCode>
    <ArbitraryFileIdentifier></ArbitraryFileIdentifier>
    <ReceptionNumber>$rn</ReceptionNumber>
    <SegmentOfResult>$segment</SegmentOfResult>
    <ErrorCode></ErrorCode>
    <ErrorMessage></ErrorMessage>
    <NumberOfProcessingResult>$total</NumberOfProcessingResult>
    <NumberOfNormalProcessing>$total</NumberOfNormalProcessing>
    <NumberOfError>0</NumberOfError>
    <CharacterCodeIdentifier>0</CharacterCodeIdentifier>
  </MessageHeader>
  <MessageBody>
$units
  </MessageBody>
</XmlMsg>
"@
}

function WriteXml([string]$path, [string]$text) {
    # Write to a temp name first so WinForm never reads a half-written file.
    $tmp = $path + '.part'
    [IO.File]::WriteAllText($tmp, $text, $Utf8)
    Move-Item -Force $tmp $path
}

Log "start req=$ReqDir res=$ResDir"
while ($true) {
    foreach ($f in Get-ChildItem -Path $ReqDir -Filter '*req_*.xml' -ErrorAction SilentlyContinue) {
        try {
            Start-Sleep -Milliseconds 200
            $kind = $f.Name.Substring(0, $f.Name.IndexOf('req_'))
            $code = [IO.Path]::GetFileNameWithoutExtension($f.Name.Substring($f.Name.IndexOf('req_') + 4))
            $body = [IO.File]::ReadAllText($f.FullName)
            $out = $null
            switch ($kind) {
                'OQSmuhvq01' {
                    $out = Join-Path $ResDir "OQSmuhvq01res_$code.xml"
                    WriteXml $out (Res01)
                }
                'OQSmuhvq02' {
                    $rn = ([regex]::Match($body, '<ReceptionNumber>([^<]*)</ReceptionNumber>')).Groups[1].Value
                    $work = Join-Path $LogDir "zip_$code"
                    New-Item -ItemType Directory -Force -Path $work | Out-Null
                    # The inner name must differ from OQSmuhvq02res_<code>.xml: WinForm deletes that name and then
                    # renames the extracted entry to it (OQSmuhvq02.getOQSmuhvq02resXml).
                    Get-ChildItem $work | Remove-Item -Force
                    [IO.File]::WriteAllText((Join-Path $work "qualification_$code.xml"), (Res02 $rn), $Utf8)
                    $tmpZip = Join-Path $LogDir "OQSmuhvq02res_$code.zip"
                    if (Test-Path $tmpZip) { Remove-Item -Force $tmpZip }
                    [IO.Compression.ZipFile]::CreateFromDirectory($work, $tmpZip)
                    $out = Join-Path $ResDir "OQSmuhvq02res_$code.zip"
                    Copy-Item -Force $tmpZip ($out + '.part')
                    Move-Item -Force ($out + '.part') $out
                }
                'OQSsihvd01' {
                    $out = Join-Path $ResDir "OQSsihvd01res_$code.xml"
                    WriteXml $out (ResSihvd01)
                }
                'OQSmuquc01' {
                    $out = Join-Path $ResDir "OQSmuquc01res_$code.xml"
                    WriteXml $out (ResMuquc01 $body)
                }
                'OQSmuquc02' {
                    $rn = ([regex]::Match($body, '<ReceptionNumber>([^<]*)</ReceptionNumber>')).Groups[1].Value
                    $out = Join-Path $ResDir "OQSmuquc02res_$code.xml"
                    WriteXml $out (ResMuquc02 $rn)
                }
                default { Log "skip $($f.Name)" }
            }
            Move-Item -Force $f.FullName (Join-Path $LogDir $f.Name)
            if ($out) { Log "$($f.Name) -> $([IO.Path]::GetFileName($out))" }
        }
        catch { Log "error $($f.Name): $($_.Exception.Message)" }
    }
    Start-Sleep -Milliseconds 300
}
