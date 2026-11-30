using FlaUI.Core.AutomationElements;
using FlaUI.Core.Definitions;
using NUnit.Framework;
using OchaCom.FlaUiTests.Infrastructure;

namespace OchaCom.FlaUiTests.Tests.RxDuplicate;

/// <summary>
/// <b>PROBE — 処方 F9 確定 trả về 診療入力 (frm210002_Let_Data, frm203002.cs:8691). Không assert, không 登録.</b>
///
/// Mỗi bước: Shift+F5 → sửa trên frm210002 → F9 確定 → chụp lưới 診療入力 (ảnh <c>sN_after_f9</c>).
///   S1 回数 28 → 14 và 分量 3 → 2: dòng thuốc đổi tên / 点 / 回 thế nào?
///   S2 薬品補足区分 3 → 1 → F9, rồi 1 → 3 → F9: Chk_CmtAuto có thêm dòng Z001 không, có hộp thoại không?
///   S3 tick thêm thuốc thứ 2 của danh sách 内服: dòng mới chèn ở đâu?
///   S4 bỏ tick thuốc đầu (リリカ): dòng của nó (và Z001) có bị xoá không?
///
/// Kết quả lượt sạch 2026-11-16 19:09 (con trỏ 診療入力 nằm ở dòng 日計 suốt, probe không di chuyển):
///   S1 dòng 「ﾘﾘｶOD錠75mg 2T / … 14日分」 点 0 回 14. 分量 gán được CHỈ vì ValuePattern bỏ qua ReadOnly
///      (Prescription.cs:949: F2 != "1" → khoá; 651/0 có f2 0) — người dùng không sửa được.
///   S2a không hộp thoại, không thêm dòng. S2b frm203018 「摘要選択(長期収載品…)」 mở SAU khi frm210002 đóng;
///      F9 → 1 dòng Z001 chèn tại con trỏ (日計) ⇒ ngay dưới thuốc.
///   S3 dòng 「ﾌｧﾑﾋﾞﾙ錠250mg 3T / … 3日分」 点 0 回 3 ở cuối lần khám (sau Z001), không 摘要選択.
///   S4 dòng リリカ bị xoá, dòng Z001 ở lại.
///   ⚠ F5 tự 保存 không hỏi khi một dòng trong khoảng có 部位 (frm203002.cs:4246/4414) — lượt này DB nhận
///      trạng thái sau S3; seed lại trước mỗi lượt.
///
/// Dữ liệu: 4031 ngày trong tháng hiện tại, copy từ 2025-10-08, BỎ dòng Z001 có sẵn.
/// Chạy: <c>run-rx-from-treatment.ps1 -PatNo 4031 -TrtDt &lt;ngày&gt; -Fixture RxReturnProbeTests</c>
/// </summary>
[TestFixture]
[Explicit("PROBE — chỉ chạy đích danh")]
[Category("rx-duplicate")]
public sealed class RxReturnProbeTests : UiTestBase
{
    protected override string[] NuisanceDialogPatterns => [];

    private static void Log(string line)
    {
        TestContext.Out.WriteLine(line);
        try { TestContext.Progress.WriteLine(line); } catch { /* không có console */ }
    }

    private static string ArtifactDir()
    {
        var dir = Path.Combine(AppContext.BaseDirectory, "artifacts", "rx-return");
        Directory.CreateDirectory(dir);
        return dir;
    }

    private static void Shot(string name)
    {
        try { ScreenCapture.CaptureToFile(ArtifactDir(), name); } catch { /* ignore */ }
    }

    private AutomationElement? FindRx()
    {
        var top = App.Window("frm210002");
        if (top is not null) return top;
        foreach (var w in App.Windows())
        {
            var child = w.FindFirstChild(cf => cf.ByAutomationId("frm210002"));
            if (child is not null) return child;
        }
        return App.Automation.GetDesktop().FindFirstChild(cf => cf.ByAutomationId("frm210002"));
    }

    private AutomationElement? FindChild(string automationId)
    {
        var top = App.Window(automationId);
        if (top is not null) return top;
        foreach (var w in App.Windows())
        {
            var child = w.FindFirstChild(cf => cf.ByAutomationId(automationId));
            if (child is not null) return child;
        }
        return App.Automation.GetDesktop().FindFirstChild(cf => cf.ByAutomationId(automationId));
    }

    private AutomationElement? FindTekiyo()
    {
        bool Match(AutomationElement e) => Uia.AutomationIdOf(e) == "frm203012" || Txt.Has(Uia.NameOf(e), "摘要選択");
        foreach (var w in App.Windows())
        {
            if (Match(w)) return w;
            var child = w.FindAllChildren().FirstOrDefault(Match);
            if (child is not null) return child;
        }
        return App.Automation.GetDesktop().FindAllChildren().FirstOrDefault(Match);
    }

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);

    private void MovePopupAway(string title)
    {
        foreach (var w in App.Windows())
        {
            var hit = Txt.Has(Uia.NameOf(w), title) ? w : w.FindAllChildren().FirstOrDefault(c => Txt.Has(Uia.NameOf(c), title));
            if (hit is null) continue;
            var hwnd = hit.Properties.NativeWindowHandle.ValueOrDefault;
            var moved = SetWindowPos(hwnd, IntPtr.Zero, 0, 980, 0, 0, 0x0001 | 0x0004);
            Log($"=== KQ ===   dời cửa sổ 「{title}」 ra góc dưới: {moved}");
            Waits.Step();
            return;
        }
        Log($"=== KQ ===   không thấy cửa sổ 「{title}」");
    }

    private static string Squash(string s) => string.Concat(s.Where(c => !char.IsWhiteSpace(c)));

    private static AutomationElement? CellIn(AutomationElement grid, string header, int row)
    {
        var want = Squash($"{header} Row {row}");
        return grid.FindAllDescendants(cf => cf.ByControlType(ControlType.DataItem))
            .FirstOrDefault(e => Squash(Uia.NameOf(e)) == want);
    }

    private static AutomationElement DrugGrid(AutomationElement dlg) => Uia.ById(dlg, "dgvView")!;

    private AutomationElement? OpenRx(string step)
    {
        Uia.ForceForeground(Screen.Window.Properties.NativeWindowHandle);
        FlaUI.Core.Input.Keyboard.TypeSimultaneously(FlaUI.Core.WindowsAPI.VirtualKeyShort.SHIFT, FlaUI.Core.WindowsAPI.VirtualKeyShort.F5);
        var dlg = Waits.TryFor(FindRx, TimeSpan.FromSeconds(45));
        var loaded = dlg is not null
            && Waits.TryFor(() => Uia.ById(dlg, "dgvView")?.FindFirstDescendant(cf => cf.ByName("コメント Row 0")),
                TimeSpan.FromSeconds(30)) is not null;
        Waits.Step(); Waits.Step();
        Log($"=== KQ === {step}: Shift+F5 → frm210002 " + (dlg is null ? "KHÔNG tìm thấy" : loaded ? "mở" : "mở, lưới 薬剤 rỗng"));
        if (dlg is not null) DumpDrugs(dlg, step);
        return dlg;
    }

    private void DumpDrugs(AutomationElement dlg, string step)
    {
        var rows = new WinFormsGrid(DrugGrid(dlg)).Rows(20).Where(r => !r.IsEmpty && r.At(0) != "剤形").ToList();
        Log($"=== KQ === {step} ≪薬剤≫ {rows.Count} dòng");
        foreach (var r in rows) Log($"=== KQ ===     {r}");
    }

    private void SetCell(AutomationElement dlg, string header, string value)
    {
        var cell = CellIn(DrugGrid(dlg), header, 0);
        if (cell is null) { Log($"=== KQ ===   không thấy ô 「{header}」"); return; }
        try
        {
            if (cell.Patterns.Value.IsSupported) cell.Patterns.Value.Pattern.SetValue(value);
            else cell.Patterns.LegacyIAccessible.Pattern.SetValue(value);
            Log($"=== KQ ===   gán 「{header}」 = [{value}] → đọc lại [{Uia.ValueOf(cell)}]");
        }
        catch (Exception e) { Log($"=== KQ ===   gán 「{header}」 lỗi: {e.Message}"); }
    }

    /// <summary>Click vật lý vào ô checkbox (cột đầu) của danh sách 内服 bên phải.</summary>
    private void ToggleListRow(AutomationElement dlg, int row)
    {
        var list = Uia.ById(dlg, "dgvViewN");
        if (list is null) { Log("=== KQ ===   không thấy danh sách dgvViewN"); return; }
        var names = new WinFormsGrid(list).Rows(10).Select(r => r.ToString()).ToList();
        Log($"=== KQ ===   danh sách 内服 (10 dòng đầu): {string.Join(" / ", names)}");
        // Tên ô checkbox không phải 「Row n」 (lượt 18:50): lấy ô đầu của dòng dữ liệu thứ n (bỏ dòng tiêu đề).
        var grid = new WinFormsGrid(list);
        var dataRows = grid.RowElements(12).Where(r => !grid.Row(r).ToString().Contains("薬 剤 名")).ToList();
        var box = row < dataRows.Count ? Uia.Children(dataRows[row]).FirstOrDefault() : null;
        if (box is null) { Log($"=== KQ ===   không thấy ô checkbox dòng {row}"); return; }
        Log($"=== KQ ===   click checkbox dòng {row}: 「{grid.Row(dataRows[row])}」");
        // Cửa sổ nổi 「歯周情報」 che dòng 1 của danh sách (lượt 18:57 click rơi ra ngoài); DoDefaultAction chỉ đổi
        // giá trị mà không thêm/bỏ thuốc (lượt 19:00) ⇒ dời cửa sổ đó ra góc dưới rồi click thật.
        MovePopupAway("歯周情報");
        var before = Uia.ValueOf(box);
        var (x, y) = Uia.Center(box);
        Uia.LeftClickPhysical(x, y);
        Waits.Step(); Waits.Step();
        Log($"=== KQ ===   click thật ô checkbox: [{before}] → [{Uia.ValueOf(box)}]");
        Shot($"toggle_row{row}");
        Log($"=== KQ ===   đã click checkbox Row {row} (giá trị giờ: [{Uia.ValueOf(box)}])");
    }

    private void HandleDialogs(string step)
    {
        for (var round = 1; round <= 5; round++)
        {
            var box = Waits.TryFor(() => MsgBoxWin32.First(App.ProcessId), TimeSpan.FromSeconds(round == 1 ? 6 : 3));
            if (box is null)
            {
                var uiaDialogs = Dialogs.Open(App.Automation, App.ProcessId).Select(d => $"「{Txt.N(Dialogs.TextOf(d))}」").ToList();
                if (uiaDialogs.Count > 0) Log($"=== KQ === {step}: hộp thoại UIA còn mở: {string.Join(" / ", uiaDialogs)}");
                return;
            }
            Log($"=== KQ === {step}: hộp thoại 「{Txt.N(box.Text)}」 nút={string.Join("/", MsgBoxWin32.ButtonCaptions(box.Hwnd))}");
            Shot($"{step}_dialog{round}");
            var ok = MsgBoxWin32.ClickButton(box.Hwnd, "はい(&Y)", "はい", "&Yes", "Yes", "OK");
            Log($"=== KQ === {step}:   bấm はい/OK = {ok}");
            Waits.Step();
        }
    }

    private bool Kakutei(AutomationElement dlg, string step)
    {
        Uia.ForceForeground(dlg.Properties.NativeWindowHandle.ValueOrDefault);
        var name = CellIn(DrugGrid(dlg), "薬剤名/一般名", 0);
        if (name is not null) { Uia.MouseClick(name); Waits.Step(); }
        Uia.SendKey(Vk.F9); Waits.Step(); Waits.Step();
        HandleDialogs(step);
        var closed = Waits.TryFor(() => FindRx() is null ? (object)true : null, TimeSpan.FromSeconds(20)) is not null;
        Log($"=== KQ === {step}: F9 確定 → frm210002 {(closed ? "đã đóng" : "VẪN MỞ")}");
        // Chk_CmtAuto chạy trong frm210002_Let_Data, SAU khi frm210002 đóng, và mở frm203012
        // 「摘要選択（長期収載品…）」 (lượt 18:42): chọn dòng 1 (đang chọn sẵn) → F9 確定.
        var tekiyo = Waits.TryFor(FindTekiyo, TimeSpan.FromSeconds(10));
        if (tekiyo is not null)
        {
            Log($"=== KQ === {step}: 摘要選択 mở — id=「{Uia.AutomationIdOf(tekiyo)}」 「{Txt.N(Uia.NameOf(tekiyo))}」");
            Shot($"{step}_tekiyo");
            Uia.ForceForeground(tekiyo.Properties.NativeWindowHandle.ValueOrDefault);
            Uia.SendKey(Vk.F9); Waits.Step(); Waits.Step();
            HandleDialogs(step + "-tekiyo");
            Log($"=== KQ === {step}: sau F9 trên 摘要選択: " + (FindTekiyo() is null ? "đã đóng" : "VẪN MỞ"));
        }
        Shot($"{step}_after_f9");
        return closed;
    }

    [Test, Order(1)]
    public void Tc0_TraVeTuXuLyF9()
    {
        using var watchdog = new System.Threading.Timer(_ =>
        {
            Log("=== KQ === QUÁ 60s — chụp màn hình");
            Shot($"x_qua-60s_{DateTime.Now:HHmmss}");
        }, null, TimeSpan.FromSeconds(60), TimeSpan.FromSeconds(60));

        Log($"=== KQ === 診療入力 {Settings.Patient.PatNo} ngày {TrtDate:yyyy-MM-dd}");
        try
        {
            // Lưới 診療入力 hiện cả lịch sử từ 2008: đọc UIA ~6s/dòng (lượt 18:22 mất 13 phút cho 120 dòng),
            // nên kết quả trên 診療入力 đọc từ ảnh chụp sau mỗi F9 (lưới cuộn tới ngày con trỏ).
            Shot("s0_entry");

            var dlg = OpenRx("s1");
            if (dlg is null) return;
            SetCell(dlg, "回数", "14");
            SetCell(dlg, "分量", "2");
            if (!Kakutei(dlg, "s1")) return;

            dlg = OpenRx("s2a");
            if (dlg is null) return;
            SetCell(dlg, "薬品補足区分", "1");
            if (!Kakutei(dlg, "s2a")) return;

            dlg = OpenRx("s2b");
            if (dlg is null) return;
            SetCell(dlg, "薬品補足区分", "3");
            if (!Kakutei(dlg, "s2b")) return;

            dlg = OpenRx("s3");
            if (dlg is null) return;
            ToggleListRow(dlg, 1);
            DumpDrugs(dlg, "s3 sau khi tick");
            if (!Kakutei(dlg, "s3")) return;

            dlg = OpenRx("s4");
            if (dlg is null) return;
            ToggleListRow(dlg, 0);
            DumpDrugs(dlg, "s4 sau khi bỏ tick");
            Kakutei(dlg, "s4");
        }
        catch (Exception e)
        {
            Log("=== KQ === NGOẠI LỆ: " + e.Message);
            Shot("x_exception");
        }
    }
}
