using FlaUI.Core.AutomationElements;
using FlaUI.Core.Definitions;
using Microsoft.Data.SqlClient;
using NUnit.Framework;
using OchaCom.FlaUiTests.Infrastructure;

namespace OchaCom.FlaUiTests.Tests.Reception;

/// <summary>
/// PROBE — 受付患者一覧 (<c>frm208001</c>) F2 一括資格確認 (OQSmuquc01/02) với giả lập OQS-Sim.
///
/// Dữ liệu: 5 bệnh nhân test (clone 11515, 社保 本人 30%) có 被保険者証番号 điều khiển câu trả lời sim:
///   A 27909 (有効 030 本人), B …7777 (負担割合 020), C …6666 (家族), D …9999 (該当資格なし), E …8888 (処理結果 2).
/// WAIT hôm nay cho cả 5; YOYAKU hôm nay (res_sts 10) cho A, B. Dọn ở OneTimeTearDown (Drop xoá WAIT/YOYAKU).
///
///   KQ-A  受付一覧: bỏ tick hết → F2 (đo bug E00021 / Q00100 khi không tick dòng nào)
///   KQ-B  受付一覧: tick lại → F2 → OK → chờ timer → đọc 資格有効性 / 限度額認定証 từng dòng
///   KQ-C  予約一覧 (F3): F2 → OK → chờ → đọc lại
/// </summary>
[TestFixture]
[NonParallelizable]
[Explicit("PROBE — chỉ chạy đích danh")]
[Category("reception")]
[CancelAfter(840_000)]
public sealed class ReceptionBulkQualificationProbeTests : UiTestBase
{
    private const string ListId = "frm208001";
    private const int TemplatePatNo = 11515;
    private static readonly (string Key, string InsSeq)[] Cases =
        [("A", "27909"), ("B", "127777"), ("C", "126666"), ("D", "129999"), ("E", "128888")];

    private readonly List<int> _patNos = [];
    private TestPatientDb? _seed;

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

    /// <summary>Mỗi dòng kết quả ghép các cột bằng '/', các dòng bằng ', '.</summary>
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

    protected override void PrepareDataBeforeApp()
    {
        _seed = TestPatientDb.CreateOrNull(Settings, allowWrite: true)
                ?? throw new InvalidOperationException("DB không bật — không dựng được bệnh nhân test");
        var today = DateTime.Today;
        for (var i = 0; i < Cases.Length; i++)
        {
            var patNo = _seed.NextPatNo();
            _seed.Create(patNo, TemplatePatNo, today);
            _patNos.Add(patNo);
            Exec("UPDATE MEDINSINF SET INS_SEQ = @seq WHERE PAT_NO = @p", ("@seq", Cases[i].InsSeq), ("@p", patNo));
            Exec("INSERT INTO WAIT (PAT_NO, USER_NO, TPLAN, CHAIR, RDATE) VALUES (@p, 1, '', 1, @r)",
                 ("@p", patNo), ("@r", today.AddHours(9).AddMinutes(i * 5)));
            if (i < 2)
                Exec("INSERT INTO YOYAKU (ST_DT, ED_DT, CHAIR, PAT_NO, PAT_NM, USER_NO, USER_CL, TPLAN, COLOR, RES_KBN, RES_STS, UPD_DT) " +
                     "VALUES (@s, @e, 1, @p, 'E2E', 1, 0, '', 0, 0, 10, GETDATE())",
                     ("@s", today.AddHours(10 + i)), ("@e", today.AddHours(10 + i).AddMinutes(30)), ("@p", patNo));
            if (i == 0)
                Exec("INSERT INTO YOYAKU (ST_DT, ED_DT, CHAIR, PAT_NO, PAT_NM, USER_NO, USER_CL, TPLAN, COLOR, RES_KBN, RES_STS, UPD_DT) " +
                     "VALUES (@s, @e, 1, @p, 'E2E', 1, 0, '', 0, 0, 10, GETDATE())",
                     ("@s", today.AddHours(14)), ("@e", today.AddHours(14).AddMinutes(30)), ("@p", patNo));
            Log($"seed {Cases[i].Key}: pat {patNo} ins_seq {Cases[i].InsSeq}");
        }
    }

    [OneTimeTearDown]
    public void DropSeeded()
    {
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

    private static void Press(TestTrace t, AutomationElement form, string id, string caption)
    {
        var b = Uia.ByIdOrName(form, id, caption)
                ?? throw new InvalidOperationException($"không thấy nút 「{caption}」 ({id})");
        var (x, y) = Uia.Center(b);
        t.Step($"bam {caption}");
        Uia.LeftClickPhysical(x, y);
        Waits.Step();
    }

    /// <summary>Ghi mọi hộp thoại, trả lời theo <paramref name="answer"/>; trả về danh sách nguyên văn.</summary>
    private List<string> Boxes(string no, TimeSpan wait, params string[] answer)
    {
        var seen = new List<string>();
        while (Waits.TryFor(() => MsgBoxWin32.First(App.ProcessId), wait) is { } box)
        {
            var caps = MsgBoxWin32.ButtonCaptions(box.Hwnd);
            var pick = answer.FirstOrDefault(caps.Contains) ?? caps.FirstOrDefault() ?? "OK";
            Kq(no, $"hộp thoại 「{Txt.Vis(box.Raw)}」 [{string.Join("/", caps)}] → {pick}");
            seen.Add(Txt.Vis(box.Raw));
            MsgBoxWin32.ClickButton(box.Hwnd, pick);
            Waits.TryUntil(() => MsgBoxWin32.All(App.ProcessId).All(x => x.Hwnd != box.Hwnd), TimeSpan.FromSeconds(10));
            wait = TimeSpan.FromSeconds(2);
        }
        return seen;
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
        string.Join(" | ", Uia.Children(row).Select(c => $"{Uia.NameOf(c).Replace("\r\n", "").Replace("\n", "")}={Uia.ValueOf(c)}"));

    private List<AutomationElement> OurRows(AutomationElement grid) =>
        Rows(grid).Where(r => _patNos.Any(p => RowText(r).Contains(p.ToString()))).ToList();

    private string CtrlSummary() =>
        Scalar("SELECT IF_ID, SEQ_NO, RESULT_CD, ERROR_CD, RECEPTION_NUMBER, RESULT_NUMBER FROM OQS_CTRL " +
               "WHERE IF_ID IN (5,7) AND REQ_DT >= CONVERT(date, GETDATE()) ORDER BY REQ_DT, IF_ID, SEQ_NO");

    /// <summary>Chờ tới khi mọi dòng của bệnh nhân test có 資格有効性 (timer 30 s: tải 02 → 処理中 → tải lại).</summary>
    private void WaitResults(TestTrace t, string no, AutomationElement grid, TimeSpan timeout)
    {
        var start = DateTime.Now;
        var done = Waits.TryUntil(() =>
        {
            if (MsgBoxWin32.First(App.ProcessId) is not null) Boxes(no, TimeSpan.FromSeconds(1), "OK");
            var rows = OurRows(grid);
            return rows.Count > 0 && rows.All(r => Cell(r, "資格").Trim() is { Length: > 0 } v && v != "(null)");
        }, timeout);
        Kq(no, $"chờ kết quả {(DateTime.Now - start).TotalSeconds:0}s → {(done ? "đủ" : "HẾT GIỜ")} · OQS_CTRL hôm nay: {CtrlSummary()}");
        t.Shot(no + "_results");
        foreach (var r in OurRows(grid)) Kq(no, "  " + RowText(r));
    }

    [Test]
    public void Bulk_qualification_from_both_tabs()
    {
        using var t = TestTrace.Begin("reception-bulk");

        var menu = Waits.TryFor(() => App.Window("MainMenu") ?? App.WindowByTitle("メインメニュー"), TimeSpan.FromSeconds(20))
                   ?? throw new InvalidOperationException("không thấy メインメニュー — " + Where());
        Uia.MouseClick(Waits.For(() => Uia.ById(menu, "pnlBtn1"), "pnlBtn1"));
        Waits.Step();
        Uia.MouseClick(Waits.For(() => Uia.ById(menu, "pnlMenu8"), "pnlMenu8"));
        var list = Waits.TryFor(() => App.Window(ListId), TimeSpan.FromSeconds(20))
                   ?? throw new InvalidOperationException("frm208001 không mở — " + Where());
        Boxes("0", TimeSpan.FromSeconds(3), "OK");
        var f2 = Uia.ById(list, "btnF2");
        Kq("0", $"frm208001 「{list.Title}」 F2 「{(f2 is null ? "?" : Uia.NameOf(f2))}」 enabled={f2?.IsEnabled} · OQS_CTRL trước: {CtrlSummary()}");

        var visit = Waits.For(() => Uia.ById(list, "dgvViewVisit"), "dgvViewVisit");
        var rows = Waits.Poll(() => OurRows(visit), r => r.Count == Cases.Length, "5 dòng test ở 受付一覧", TimeSpan.FromSeconds(30));
        t.Shot("01_visit");
        foreach (var r in rows) Kq("A", "lúc mở: " + RowText(r));

        // KQ-A: bỏ tick mọi dòng (kể cả dòng thật nếu có) rồi F2.
        foreach (var r in Rows(visit))
        {
            var check = Uia.Children(r).First();
            if (Uia.ValueOf(check) == "True") { Uia.MouseClick(check); Waits.Step(); }
        }
        Kq("A", "sau khi bỏ tick: " + string.Join(" / ", Rows(visit).Select(r => Uia.ValueOf(Uia.Children(r).First()))));
        Press(t, list, "btnF2", "一括資格確認");
        var a = Boxes("A", TimeSpan.FromSeconds(5), "OK");
        Waits.Step();
        Kq("A", $"số hộp thoại: {a.Count} · OQS_CTRL sau: {CtrlSummary()}");

        // KQ-B: tick lại 5 dòng test → F2 → OK.
        foreach (var r in OurRows(visit))
        {
            var check = Uia.Children(r).First();
            if (Uia.ValueOf(check) != "True") { Uia.MouseClick(check); Waits.Step(); }
        }
        Press(t, list, "btnF2", "一括資格確認");
        Boxes("B", TimeSpan.FromSeconds(5), "OK");
        Kq("B", "sau gửi: tick = " + string.Join(" / ", OurRows(visit).Select(r => Uia.ValueOf(Uia.Children(r).First()))) +
                 " · WAIT.OQS_REQ_DT: " + Scalar($"SELECT PAT_NO, CONVERT(varchar,OQS_REQ_DT,23), OQS_SEQ_NO FROM WAIT WHERE PAT_NO IN ({string.Join(",", _patNos)}) ORDER BY PAT_NO"));
        WaitResults(t, "B", visit, TimeSpan.FromSeconds(200));

        // KQ-C: 予約一覧.
        Press(t, list, "btnF3", "予約一覧");
        var reserve = Waits.For(() => Uia.ById(list, "dgvViewReserve"), "dgvViewReserve");
        Waits.Poll(() => OurRows(reserve), r => r.Count == 3, "3 dòng test ở 予約一覧", TimeSpan.FromSeconds(30));
        foreach (var r in OurRows(reserve)) Kq("C", "lúc mở: " + RowText(r));
        Press(t, list, "btnF2", "一括資格確認");
        Boxes("C", TimeSpan.FromSeconds(5), "OK");
        WaitResults(t, "C", reserve, TimeSpan.FromSeconds(160));

        Kq("D", "OQS_QUCRES: " + Scalar($"SELECT q.PAT_NO, q.SEQ_NO, q.BulkConfirmUnit_No, q.RESULT_NO, q.ProcessingResultStatus, q.QualificationValidity, q.ArbitraryIdentifier, CONVERT(varchar,q.QualificationConfirmationDate,23), q.ProcessingResultMessage FROM OQS_QUCRES q WHERE q.IF_ID = 5 AND q.PAT_NO IN ({string.Join(",", _patNos)}) ORDER BY q.SEQ_NO, q.PAT_NO"));
        Kq("D", "OQS_QUCRES_RESULT: " + Scalar($"SELECT PAT_NO, BulkConfirmUnit_No, RESULT_NO, InsuredIdentificationNumber, InsuredPartialContributionRatio, PersonalFamilyClassification, CONVERT(varchar,InsuredCardValidDate,23), CONVERT(varchar,InsuredCardExpirationDate,23) FROM OQS_QUCRES_RESULT WHERE PAT_NO IN ({string.Join(",", _patNos)}) ORDER BY PAT_NO, RESULT_NO"));
        Kq("D", "YOYAKU: " + Scalar($"SELECT PAT_NO, CONVERT(varchar,OQS_REQ_DT,23), OQS_SEQ_NO FROM YOYAKU WHERE PAT_NO IN ({string.Join(",", _patNos)}) ORDER BY PAT_NO"));

        // KQ-E: F2 lần 2 ở 受付一覧 (dòng đã có kết quả) → yêu cầu mới có ghi đè liên kết không.
        Press(t, list, "btnF4", "受付一覧");
        Waits.Step();
        Kq("E", "tick lúc quay lại: " + string.Join(" / ", OurRows(visit).Select(r => Uia.ValueOf(Uia.Children(r).First()))));
        t.Shot("E_back_visit");
        foreach (var r in OurRows(visit)) Kq("E", "  " + RowText(r));

        Press(t, list, "btnF10", "戻る");
    }

    [OneTimeTearDown]
    public void DropOqsRows()
    {
        if (_patNos.Count == 0) return;
        var ids = string.Join(",", _patNos);
        try
        {
            Exec($"DELETE FROM OQS_QUCRES WHERE PAT_NO IN ({ids})");
            Exec($"DELETE FROM OQS_QUCRES_RESULT WHERE PAT_NO IN ({ids})");
            Exec("DELETE FROM OQS_CTRL WHERE IF_ID IN (5,6,7,8) AND RECEPTION_NUMBER LIKE 'SIMBQ%'");
        }
        catch (Exception e) { Log("drop oqs: " + e.Message); }
    }
}
