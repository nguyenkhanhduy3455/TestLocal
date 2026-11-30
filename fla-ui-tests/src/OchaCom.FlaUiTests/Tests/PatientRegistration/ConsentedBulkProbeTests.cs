using FlaUI.Core.AutomationElements;
using FlaUI.Core.Definitions;
using NUnit.Framework;
using OchaCom.FlaUiTests.Infrastructure;

namespace OchaCom.FlaUiTests.Tests.PatientRegistration;

/// <summary>
/// PROBE — 同意済資格情報一括取得 (<c>frm201044</c>) với giả lập OQS <c>C:\TCG\oqs-sim</c>
/// (task OQS-Sim): trả 2 unit KHÔNG 照会番号 (訪問　一子 5001, 訪問　二郎 5002), mỗi unit 1 kết quả,
/// InsuredCardValidDate 20200401 / InsuredCardExpirationDate 20270331.
///
/// Đo 2 bug WinForm (đọc DB SIM2000 từ Mac sau khi chạy):
///  · insertData ghi InsuredCardValidDate = ExpirationDate (OQS_QUCRES_RESULT).
///  · F8 同意取消 trên dòng 訪問　二郎 đóng dấu CancellationConsTime vào BulkConfirmUnit_No - 1
///    (dòng của 訪問　一子, cùng PAT_NO -1).
///
/// Cần INI.T_KIND có bit 0x04000000 (訪問診療) — không có thì F5 ở frm201008 mờ.
/// </summary>
[TestFixture]
[NonParallelizable]
[Explicit("PROBE — chỉ chạy đích danh")]
[Category("patient-registration")]
[CancelAfter(600_000)]
public sealed class ConsentedBulkProbeTests : UiTestBase
{
    private const string PatListId = "frm201008";
    private const string BulkId = "frm201044";

    protected override bool NavigatesToTreatmentEntry => false;

    protected override string[] NuisanceDialogPatterns => [];

    private static void Log(string line)
    {
        TestContext.Out.WriteLine(line);
        try { TestContext.Progress.WriteLine(line); } catch { /* không có console */ }
    }

    private static void Kq(string no, string line) => Log($"=== KQ-{no} === {line}");

    private Window? Form(string id)
    {
        if (App.Window(id) is { } top) return top;
        if (App.Window(PatListId) is { } list &&
            Uia.Descendants(list, 3).FirstOrDefault(e => Uia.AutomationIdOf(e) == id) is { } nested)
            return nested.AsWindow();
        return null;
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

    /// <summary>Đóng mọi hộp thoại Win32 của app, ghi nguyên văn vào KQ.</summary>
    private void DrainBoxes(string no, TimeSpan wait)
    {
        while (Waits.TryFor(() => MsgBoxWin32.First(App.ProcessId), wait) is { } box)
        {
            var caps = MsgBoxWin32.ButtonCaptions(box.Hwnd);
            Kq(no, $"hộp thoại 「{Txt.Vis(box.Raw)}」 [{string.Join("/", caps)}] → OK");
            MsgBoxWin32.ClickButton(box.Hwnd, "OK", "はい", "Yes");
            Waits.TryUntil(() => MsgBoxWin32.All(App.ProcessId).All(x => x.Hwnd != box.Hwnd), TimeSpan.FromSeconds(10));
            wait = TimeSpan.FromSeconds(2);
        }
    }

    private static List<AutomationElement> Rows(AutomationElement grid) =>
        Uia.Children(grid).Where(e => Uia.ControlTypeOf(e) == ControlType.DataItem ||
                                      Uia.NameOf(e).StartsWith("Row ", StringComparison.Ordinal) ||
                                      Uia.NameOf(e).StartsWith("行 ", StringComparison.Ordinal))
                          .Where(r => Uia.Children(r).Any(c => Uia.ValueOf(c).Length > 0))
                          .ToList();

    private static string RowText(AutomationElement row) =>
        string.Join(" | ", Uia.Children(row).Select(c => $"{Uia.NameOf(c).Replace("\r\n", "")}={Uia.ValueOf(c)}"));

    [Test]
    public void Search_then_cancel_second_unit()
    {
        using var t = TestTrace.Begin("consented-bulk");

        var list = App.Window(PatListId);
        if (list is null)
        {
            var menu = Waits.TryFor(() => App.Window("MainMenu") ?? App.WindowByTitle("メインメニュー"), TimeSpan.FromSeconds(20))
                       ?? throw new InvalidOperationException("không thấy メインメニュー — " + Where());
            t.Step("menu 日常業務 → 患者登録");
            Uia.MouseClick(Waits.For(() => Uia.ById(menu, "pnlBtn1"), "pnlBtn1"));
            Waits.Step();
            Uia.MouseClick(Waits.For(() => Uia.ById(menu, "pnlMenu1"), "pnlMenu1"));
            list = Waits.TryFor(() => App.Window(PatListId), TimeSpan.FromSeconds(20))
                   ?? throw new InvalidOperationException("frm201008 không mở — " + Where());
        }
        DrainBoxes("0", TimeSpan.FromSeconds(3));
        var f5 = Uia.ById(list, "btnF5");
        Kq("1", $"frm201008 F5 「{(f5 is null ? "?" : Uia.NameOf(f5))}」 enabled={f5?.IsEnabled}");
        t.Shot("01_patient_list");
        Press(t, list, "btnF5", "訪問診療");

        var bulk = Waits.TryFor(() => Form(BulkId), TimeSpan.FromSeconds(20))
                   ?? throw new InvalidOperationException("frm201044 không mở — " + Where());
        Kq("2", $"frm201044 mở: 「{bulk.Title}」");
        t.Shot("02_bulk_open");

        Kq("3", $"bắt đầu 検索 lúc {DateTime.Now:yyyy-MM-dd HH:mm:ss}");
        Press(t, bulk, "btnSearch", "検索");
        DrainBoxes("3", TimeSpan.FromSeconds(3));

        var grid = Waits.For(() => Uia.ById(bulk, "dgvView"), "dgvView");
        var rows = Waits.Poll(() =>
            {
                if (MsgBoxWin32.First(App.ProcessId) is { } box)
                    throw new InvalidOperationException($"hộp thoại khi chờ lưới: 「{Txt.Vis(box.Raw)}」");
                return Rows(grid);
            }, r => r.Count >= 2, "2 dòng trong dgvView", TimeSpan.FromSeconds(90));
        t.Shot("03_grid_loaded");
        for (var i = 0; i < rows.Count; i++) Kq("4", $"dòng {i}: {RowText(rows[i])}");

        var jiro = rows.First(r => RowText(r).Contains("二郎"));
        var cells = Uia.Children(jiro).ToList();
        var nameCell = cells.First(c => Uia.ValueOf(c).Contains("二郎"));
        Uia.MouseClick(nameCell);
        Waits.Step();
        var check = cells.First();
        Uia.MouseClick(check);
        Waits.Step();
        Kq("5", $"tick dòng 訪問　二郎: ô đầu 「{Uia.NameOf(check)}」 value=「{Uia.ValueOf(check)}」");
        t.Shot("05_ticked");

        Kq("6", $"bấm F8 lúc {DateTime.Now:yyyy-MM-dd HH:mm:ss}");
        Press(t, bulk, "btnF8", "同意取消");
        DrainBoxes("6", TimeSpan.FromSeconds(15));
        Waits.Step();
        t.Shot("06_after_cancel");
        var after = Rows(grid);
        Kq("7", $"sau F8 còn {after.Count} dòng: {string.Join(" // ", after.Select(RowText))}");

        Press(t, bulk, "btnF10", "戻る");
    }
}
