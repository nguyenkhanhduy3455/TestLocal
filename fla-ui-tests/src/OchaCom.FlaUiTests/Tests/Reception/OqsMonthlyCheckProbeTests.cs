using FlaUI.Core.AutomationElements;
using FlaUI.Core.Input;
using FlaUI.Core.WindowsAPI;
using Microsoft.Data.SqlClient;
using NUnit.Framework;
using OchaCom.FlaUiTests.Infrastructure;

namespace OchaCom.FlaUiTests.Tests.Reception;

/// <summary>
/// PROBE — 診療チェック：オンライン資格確認 (<c>frm301003</c>) với OQS-Sim, tháng 2027-03 (trống trên SIM2000).
///
/// 4 bệnh nhân clone 11515 (社保 本人 30%):
///   P1 27909 (有効 030) ngày 3, 5 · P2 có dòng 枝番 9 không có INSURANCE (ngày 3) · P3 Birthdate NULL + 125555 (sim trả 負担割合 rỗng) ngày 4
///   P4 127777 (負担割合 020) ngày 6; S7 thêm 枝番 2 ngày 6.
///
///   KQ-1 dòng không dựng được → lưới dừng ở đâu
///   KQ-2/3 lưới đủ + F2 + timer với Birthdate trống
///   KQ-4 gõ 月 04 KHÔNG rời ô rồi phím F2 (SelDate cũ?)
///   KQ-5 rời ô (SelDate 2027-04) rồi F2 khi tháng 03 đã có liên kết
///   KQ-6 月 13 (sai) rồi F2
///   KQ-7 2 枝番 cùng ngày → F2
/// </summary>
[TestFixture]
[NonParallelizable]
[Explicit("PROBE — chỉ chạy đích danh")]
[Category("reception")]
[CancelAfter(1_500_000)]
public sealed class OqsMonthlyCheckProbeTests : UiTestBase
{
    private const string FormId = "frm301003";
    private const int TemplatePatNo = 11515;
    private const int Reiwa9 = 9;

    private readonly List<int> _patNos = [];
    private TestPatientDb? _seed;
    private int P1 => _patNos[0];
    private int P2 => _patNos[1];
    private int P3 => _patNos[2];
    private int P4 => _patNos[3];
    private string Ids => string.Join(",", _patNos);

    protected override bool NavigatesToTreatmentEntry => false;
    protected override string[] NuisanceDialogPatterns => [];

    private static void Log(string line)
    {
        TestContext.Out.WriteLine(line);
        try { TestContext.Progress.WriteLine(line); } catch { /* không có console */ }
    }

    private static void Kq(string no, string line) => Log($"=== KQ-{no} === {line}");

    private void Exec(string sql, params (string, object)[] ps)
    {
        using var con = new SqlConnection(Settings.Db.ConnectionString);
        con.Open();
        using var cmd = con.CreateCommand();
        cmd.CommandText = sql;
        foreach (var (n, v) in ps) cmd.Parameters.AddWithValue(n, v);
        cmd.ExecuteNonQuery();
    }

    private string Scalar(string sql)
    {
        using var con = new SqlConnection(Settings.Db.ConnectionString);
        con.Open();
        using var cmd = con.CreateCommand();
        cmd.CommandText = sql;
        using var rd = cmd.ExecuteReader();
        var rows = new List<string>();
        while (rd.Read())
            rows.Add(string.Join("/", Enumerable.Range(0, rd.FieldCount).Select(i => rd.IsDBNull(i) ? "∅" : Convert.ToString(rd.GetValue(i)))));
        return string.Join(", ", rows);
    }

    private string Columns(string table) =>
        string.Join(",", Scalar($"SELECT QUOTENAME(name) FROM sys.columns WHERE object_id = OBJECT_ID(N'{table}') " +
                                "AND is_identity = 0 AND is_computed = 0 ORDER BY column_id").Split(", "));

    /// <summary>Clone 1 dòng TRNTRN của template (không cột IDENTITY) sang bệnh nhân / ngày / 枝番 test.</summary>
    private void AddTrn(int patNo, int day, int patBr)
    {
        var cols = Columns("TRNTRN");
        var src = string.Join(",", cols.Split(',').Select(c => c switch
        {
            "[PAT_NO]" => "@p",
            "[TRT_DT]" => "@d",
            "[PAT_BR]" => "@b",
            _ => c,
        }));
        Exec($"INSERT INTO TRNTRN ({cols}) SELECT TOP 1 {src} FROM TRNTRN WHERE PAT_NO = @t ORDER BY TRT_DT DESC",
             ("@p", patNo), ("@d", new DateTime(2027, 3, day)), ("@b", patBr), ("@t", TemplatePatNo));
    }

    private void SetStatus(int patNo) =>
        Exec("INSERT INTO TRN_STATUS (PAT_NO, PAT_SB, SINRYO_YM, SEIKYU_YM, MIRAIIN_KBN, SEIKYU_KBN, HENREI_TYPE, KENSAKU_NO, JIHI_FLG, RECEIPT_YM) " +
             "VALUES (@p, 1, 202703, 202703, 0, 0, 0, '', 0, 202703)", ("@p", patNo));

    protected override void PrepareDataBeforeApp()
    {
        _seed = TestPatientDb.CreateOrNull(Settings, allowWrite: true)
                ?? throw new InvalidOperationException("DB không bật — không dựng được bệnh nhân test");
        string[] seqs = ["27909", "127909", "125555", "127777"];
        for (var i = 0; i < seqs.Length; i++)
        {
            var patNo = _seed.NextPatNo();
            _seed.Create(patNo, TemplatePatNo, new DateTime(2027, 3, 1));
            _patNos.Add(patNo);
            Exec("UPDATE MEDINSINF SET INS_SEQ = @s WHERE PAT_NO = @p", ("@s", seqs[i]), ("@p", patNo));
            Exec("DELETE FROM TRN_STATUS WHERE PAT_NO = @p", ("@p", patNo));
            SetStatus(patNo);
        }
        Exec("UPDATE INSURANCE SET Birthdate = NULL WHERE PAT_NO = @p", ("@p", P3));
        AddTrn(P1, 3, 1);
        AddTrn(P1, 5, 1);
        AddTrn(P2, 3, 9);
        AddTrn(P2, 4, 1);
        AddTrn(P3, 4, 1);
        AddTrn(P4, 6, 1);
        Log($"seed P1 {P1} P2 {P2} P3 {P3} P4 {P4} · OQS_QUCRES_MONTHLY 2027-03..04 trước: " +
            Scalar("SELECT COUNT(*) FROM OQS_QUCRES_MONTHLY WHERE TRT_DT >= '2027-03-01' AND TRT_DT < '2027-05-01'"));
    }

    [OneTimeTearDown]
    public void DropSeeded()
    {
        if (_patNos.Count > 0)
        {
            try
            {
                Exec($"DELETE FROM OQS_QUCRES_MONTHLY WHERE PAT_NO IN ({Ids})");
                Exec($"DELETE FROM OQS_QUCRES WHERE PAT_NO IN ({Ids})");
                Exec($"DELETE FROM OQS_QUCRES_RESULT WHERE PAT_NO IN ({Ids})");
                Exec("DELETE FROM OQS_CTRL WHERE IF_ID IN (5,6,7,8) AND RECEPTION_NUMBER LIKE 'SIMBQ%'");
            }
            catch (Exception e) { Log("drop oqs: " + e.Message); }
        }
        foreach (var p in _patNos)
        {
            try { _seed?.Drop(p); } catch (Exception e) { Log("drop " + p + ": " + e.Message); }
        }
    }

    private string Where()
    {
        try { return string.Join(", ", App.Windows().Select(w => $"{Uia.AutomationIdOf(w)}「{w.Title}」")); }
        catch { return "?"; }
    }

    private static readonly string[] KnownForms = ["MainMenu", "frm301001", FormId, "frm902005"];

    /// <summary>Ghi mọi hộp thoại (MessageBox Win32 + form lạ như ThreadExceptionDialog) và đóng chúng.</summary>
    private List<string> Boxes(string no, TimeSpan wait, params string[] answer)
    {
        var seen = new List<string>();
        var until = DateTime.Now + wait;
        while (DateTime.Now < until)
        {
            if (MsgBoxWin32.First(App.ProcessId) is { } box)
            {
                var caps = MsgBoxWin32.ButtonCaptions(box.Hwnd);
                var pick = answer.FirstOrDefault(caps.Contains) ?? caps.FirstOrDefault() ?? "OK";
                Kq(no, $"hộp thoại 「{Txt.Vis(box.Raw)}」 [{string.Join("/", caps)}] → {pick}");
                seen.Add(Txt.Vis(box.Raw));
                MsgBoxWin32.ClickButton(box.Hwnd, pick);
                Waits.TryUntil(() => MsgBoxWin32.All(App.ProcessId).All(x => x.Hwnd != box.Hwnd), TimeSpan.FromSeconds(10));
                until = DateTime.Now + TimeSpan.FromSeconds(2);
                continue;
            }
            if (ExceptionDialog() is { } ex)
            {
                var text = string.Join(" ¦ ", Uia.Descendants(ex, 4).Select(e => Uia.NameOf(e)).Where(n => n.Length > 0).Distinct().Take(12));
                Kq(no, $"ThreadExceptionDialog: {Txt.Vis(text)}");
                seen.Add("EXC: " + text);
                Uia.MouseClick(Uia.Descendants(ex, 4).First(e => Uia.NameOf(e) is "Continue" or "続行(C)" or "続行"));
                Waits.Step();
                until = DateTime.Now + TimeSpan.FromSeconds(2);
                continue;
            }
            if (App.Windows().FirstOrDefault(w => !KnownForms.Contains(Uia.AutomationIdOf(w))) is { } odd)
            {
                var text = string.Join(" ¦ ", Uia.Descendants(odd, 6).Select(e => Uia.NameOf(e)).Where(n => n.Length > 0).Distinct().Take(25));
                Kq(no, $"cửa sổ lạ {Uia.AutomationIdOf(odd)}「{odd.Title}」: {Txt.Vis(text)}");
                seen.Add(odd.Title + ": " + text);
                var btn = Uia.Descendants(odd, 6).FirstOrDefault(e => Uia.NameOf(e) is var n && (n.Contains("続行") || n.Contains("Continue")));
                if (btn is null) { Kq(no, "  không thấy nút 続行 — bỏ qua"); break; }
                Uia.MouseClick(btn);
                Waits.Step();
                until = DateTime.Now + TimeSpan.FromSeconds(2);
                continue;
            }
            Thread.Sleep(200);
        }
        return seen;
    }

    /// <summary>.NET ThreadExceptionDialog: owned by the form, so it is not a top-level UIA window.</summary>
    private AutomationElement? ExceptionDialog()
    {
        foreach (var w in App.Windows())
        {
            var quit = Uia.Descendants(w, 5).FirstOrDefault(e => Uia.NameOf(e) is "Quit" or "終了(Q)");
            if (quit is not null) return quit.Parent ?? w;
        }
        return null;
    }

    private static List<AutomationElement> Rows(AutomationElement grid) =>
        Uia.Children(grid).Where(e => Uia.NameOf(e).StartsWith("Row ", StringComparison.Ordinal) ||
                                      Uia.NameOf(e).StartsWith("行 ", StringComparison.Ordinal))
                          .Where(r => Uia.Children(r).Any(c => Uia.ValueOf(c).Length > 0))
                          .ToList();

    private static string Cell(AutomationElement row, string header)
    {
        var c = Uia.Children(row).FirstOrDefault(x => Uia.NameOf(x).Replace("\r\n", "").Replace("\n", "").StartsWith(header, StringComparison.Ordinal));
        return c is null ? "?" : Uia.ValueOf(c);
    }

    private static string RowText(AutomationElement row) =>
        string.Join(" | ", Uia.Children(row).Select(c => $"{Uia.NameOf(c).Replace("\r\n", "").Replace("\n", "").Replace(" Row ", "#")}={Uia.ValueOf(c)}"));

    private void DumpGrid(string no, AutomationElement grid)
    {
        var rows = Rows(grid);
        Kq(no, $"lưới {rows.Count} dòng");
        foreach (var r in rows) Kq(no, "  " + RowText(r));
    }

    private string Links() =>
        Scalar($"SELECT PAT_NO, CONVERT(varchar,TRT_DT,23), CONVERT(varchar,REQ_DT,23), SEQ_NO FROM OQS_QUCRES_MONTHLY " +
               $"WHERE PAT_NO IN ({Ids}) ORDER BY TRT_DT, PAT_NO");

    private string Ctrl() =>
        Scalar("SELECT IF_ID, SEQ_NO, RESULT_CD, RECEPTION_NUMBER, CONVERT(varchar,UPD_DT,108) FROM OQS_CTRL " +
               "WHERE IF_ID IN (5,6,7,8) AND RECEPTION_NUMBER LIKE 'SIMBQ%' ORDER BY IF_ID, SEQ_NO");

    private string CtrlSafe()
    {
        try { return Ctrl(); }
        catch (Exception e)
        {
            // UPD_DT may not exist on OQS_CTRL.
            Log("ctrl: " + e.Message);
            return Scalar("SELECT IF_ID, SEQ_NO, RESULT_CD, RECEPTION_NUMBER FROM OQS_CTRL WHERE IF_ID IN (5,6,7,8) AND RECEPTION_NUMBER LIKE 'SIMBQ%' ORDER BY IF_ID, SEQ_NO");
        }
    }

    private void SetMonth(AutomationElement form, string year, string month)
    {
        var date = Waits.For(() => Uia.ById(form, "dtSinryo"), "dtSinryo");
        Uia.SetText(Waits.For(() => Uia.ById(date, "txtYear"), "txtYear"), year);
        Uia.SetText(Waits.For(() => Uia.ById(date, "txtMonth"), "txtMonth"), month);
        Waits.Step();
    }

    private string MonthText(AutomationElement form)
    {
        var date = Uia.ById(form, "dtSinryo");
        if (date is null) return "?";
        var era = Uia.Descendants(date, 3).FirstOrDefault(e => Uia.AutomationIdOf(e) == "cboEra");
        return $"{(era is null ? "?" : Uia.NameOf(era) + ":" + Uia.ValueOf(era))} {Uia.ValueOf(Uia.ById(date, "txtYear")!)}/{Uia.ValueOf(Uia.ById(date, "txtMonth")!)}";
    }

    private void LeaveDate(AutomationElement form, AutomationElement grid)
    {
        try { grid.Focus(); } catch { Uia.MouseClick(grid); }
        Waits.Step();
    }

    private void Click(TestTrace t, AutomationElement form, string id, string caption)
    {
        var b = Uia.ByIdOrName(form, id, caption) ?? throw new InvalidOperationException($"không thấy 「{caption}」 ({id}) — {Where()}");
        var (x, y) = Uia.Center(b);
        t.Step("bam " + caption);
        Uia.LeftClickPhysical(x, y);
        Waits.Step();
    }

    private void Search(TestTrace t, string no, AutomationElement form, AutomationElement? gridBefore)
    {
        Click(t, form, "btnTotal", "検索");
        Waits.TryUntil(() => App.Window("frm902005") is null, TimeSpan.FromSeconds(60));
        Boxes(no, TimeSpan.FromSeconds(3), "OK");
    }

    private void F2(TestTrace t, string no, AutomationElement form, bool key)
    {
        if (key) { t.Step("phim F2"); Keyboard.Press(VirtualKeyShort.F2); Waits.Step(); }
        else Click(t, form, "btnF2", "資格確認");
        var seen = Boxes(no, TimeSpan.FromSeconds(8), "OK");
        Waits.Step();
        Boxes(no, TimeSpan.FromSeconds(4), "OK");
        Kq(no, $"sau F2: hộp thoại {seen.Count} · liên kết: {Links()} · OQS_CTRL: {CtrlSafe()} · cửa sổ: {Where()}");
    }

    private void WatchTimer(string no, AutomationElement grid, TimeSpan span)
    {
        var start = DateTime.Now;
        var before = CtrlSafe();
        while (DateTime.Now - start < span)
        {
            Boxes(no, TimeSpan.FromSeconds(1), "OK");
            Thread.Sleep(1000);
        }
        Kq(no, $"sau {span.TotalSeconds:0}s: OQS_CTRL trước 「{before}」 → sau 「{CtrlSafe()}」");
        DumpGrid(no, grid);
    }

    [Test]
    public void Monthly_check_edge_cases()
    {
        using var t = TestTrace.Begin("oqs-monthly");

        var menu = Waits.TryFor(() => App.Window("MainMenu") ?? App.WindowByTitle("メインメニュー"), TimeSpan.FromSeconds(20))
                   ?? throw new InvalidOperationException("không thấy メインメニュー — " + Where());
        Uia.MouseClick(Waits.For(() => Uia.ById(menu, "pnlBtn2"), "pnlBtn2"));
        Waits.Step();
        Uia.MouseClick(Waits.For(() => Uia.ById(menu, "pnlMenu1"), "pnlMenu1"));
        var chk = Waits.TryFor(() => App.Window("frm301001"), TimeSpan.FromSeconds(20))
                  ?? throw new InvalidOperationException("frm301001 không mở — " + Where());
        Boxes("0", TimeSpan.FromSeconds(2), "OK");
        Click(t, chk, "btnF2", "資格確認");
        var form = Waits.TryFor(() => App.Window(FormId), TimeSpan.FromSeconds(20))
                   ?? throw new InvalidOperationException("frm301003 không mở — " + Where());
        var grid = Waits.For(() => Uia.ById(form, "dgvView"), "dgvView");
        var f2 = Uia.ById(form, "btnF2");
        Kq("0", $"frm301003 「{form.Title}」 tháng mặc định {MonthText(form)} · F2 enabled={f2?.IsEnabled}");
        t.Shot("00_open");

        // KQ-1: dòng P2 枝番 9 không có INSURANCE.
        SetMonth(form, Reiwa9.ToString("00"), "03");
        Search(t, "1", form, grid);
        t.Shot("01_stop");
        DumpGrid("1", grid);

        // KQ-2: bỏ P2 khỏi tháng → lưới đủ.
        Exec("DELETE FROM TRN_STATUS WHERE PAT_NO = @p", ("@p", P2));
        Search(t, "2", form, grid);
        t.Shot("02_full");
        DumpGrid("2", grid);

        // KQ-3: F2 → OK → timer, P3 Birthdate trống + 負担割合 rỗng.
        F2(t, "3", form, key: false);
        WatchTimer("3", grid, TimeSpan.FromSeconds(130));
        t.Shot("03_results");
        // Đếm thêm: Continue rồi có lặp lại ở tick sau không.
        WatchTimer("3b", grid, TimeSpan.FromSeconds(65));
        // Trả Birthdate để các bước sau không bị hộp thoại chặn; tick kế tiếp phải điền đủ.
        Exec("UPDATE INSURANCE SET Birthdate = '1981-11-14' WHERE PAT_NO = @p", ("@p", P3));
        WatchTimer("3c", grid, TimeSpan.FromSeconds(65));

        // KQ-4: gõ 04 không rời ô, phím F2. Marker tháng 04 để biết DELETE chạy cho tháng nào.
        Exec("INSERT INTO OQS_QUCRES_MONTHLY (PAT_NO, TRT_DT, REQ_DT, SEQ_NO) VALUES (@p, '2027-04-10', '2026-01-01', 9999)", ("@p", P1));
        var monthBox = Uia.ById(Uia.ById(form, "dtSinryo")!, "txtMonth")!;
        monthBox.Focus();
        Uia.SetText(monthBox, "04");
        Waits.Step();
        Kq("4", $"ô tháng {MonthText(form)} · focus vẫn ở txtMonth");
        F2(t, "4", form, key: true);
        WatchTimer("4", grid, TimeSpan.FromSeconds(40));
        t.Shot("04_stale");

        // KQ-5: rời ô (SelDate = 2027-04) rồi F2.
        LeaveDate(form, grid);
        Kq("5", $"ô tháng {MonthText(form)} · liên kết trước: {Links()}");
        F2(t, "5", form, key: false);
        t.Shot("05_changed");
        WatchTimer("5", grid, TimeSpan.FromSeconds(70));

        // KQ-6: tháng 13 → rời ô → F2; rồi 検索 (E00002).
        SetMonth(form, Reiwa9.ToString("00"), "13");
        LeaveDate(form, grid);
        Boxes("6", TimeSpan.FromSeconds(2), "OK");
        Kq("6", $"ô tháng {MonthText(form)} · liên kết trước: {Links()}");
        F2(t, "6", form, key: false);
        t.Shot("06_invalid");
        WatchTimer("6", grid, TimeSpan.FromSeconds(40));
        Search(t, "6", form, grid);
        DumpGrid("6", grid);

        // KQ-7: 2 枝番 cùng ngày 6 cho P4, liên kết tháng 03 trống trước.
        SetMonth(form, Reiwa9.ToString("00"), "03");
        LeaveDate(form, grid);
        Exec($"DELETE FROM OQS_QUCRES_MONTHLY WHERE PAT_NO IN ({Ids})");
        var insCols = Columns("INSURANCE");
        var insSrc = string.Join(",", insCols.Split(',').Select(c => c == "[PAT_BR]" ? "2" : c));
        Exec($"INSERT INTO INSURANCE ({insCols}) SELECT {insSrc} FROM INSURANCE WHERE PAT_NO = @p AND PAT_BR = 1", ("@p", P4));
        AddTrn(P4, 6, 2);
        Search(t, "7", form, grid);
        DumpGrid("7", grid);
        F2(t, "7", form, key: false);
        t.Shot("07_dup");
        WatchTimer("7", grid, TimeSpan.FromSeconds(70));

        Kq("8", "OQS_QUCRES: " + Scalar($"SELECT PAT_NO, SEQ_NO, ProcessingResultStatus, QualificationValidity, ArbitraryIdentifier, CONVERT(varchar,QualificationConfirmationDate,23) FROM OQS_QUCRES WHERE IF_ID = 5 AND PAT_NO IN ({Ids}) ORDER BY SEQ_NO, PAT_NO"));
        Click(t, form, "btnF12", "メニュー");
    }
}
