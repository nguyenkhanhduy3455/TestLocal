using System.Diagnostics;
using System.Text;
using System.Text.RegularExpressions;
using FlaUI.Core.AutomationElements;
using FlaUI.Core.Definitions;
using FlaUI.Core.Input;
using FlaUI.Core.WindowsAPI;
using NUnit.Framework;
using OchaCom.FlaUiTests.App;
using OchaCom.FlaUiTests.Infrastructure;

namespace OchaCom.FlaUiTests.Tests.RxDuplicate;

/// <summary>
/// <b>PROBE — không assert, không F9 登録 trên 診療入力.</b> Đối chiếu ba chỗ web vừa sửa / vừa thấy lệch
/// (web: fix/rx-usage-dialog-parity):
///
/// <code>
///  OCHA_RX_PROBE_MODE=electronic  (Ocha.xml giữ nguyên RXScreenUse = true)
///   KQ-1  mở 診療入力 (Insert) bệnh nhân test MỚI → hộp 「〜を算定しますか？」 có hiện không → bấm はい
///   KQ-2  sau はい: カルテ記載選択 (frm203012, CMTAUTO của 初診) có mở không
///   KQ-3  đang mở カルテ記載選択 mà bấm Shift+F5: frm210002 có mở không (web: có — lọt qua modal)
///   KQ-4  đóng カルテ記載選択 (F10) → Shift+F5 → hộp thoại gì, frm210002 có mở không
///   KQ-5  F10 戻る trên frm210002 → về 診療入力: hộp 「〜を算定しますか？」 có hiện LẠI không (web cũ: có)
///
///  OCHA_RX_PROBE_MODE=paper  (vá tạm RXScreenUse = false, trả lại nguyên byte ở teardown)
///   KQ-1  hộp 初診 → bấm キャンセル (không tính gì)
///   KQ-6  Shift+F5 → frm503002 → F9 → frm503006 用法登録: vị trí lưới / ô コード / グループ / 用法,
///         ô nào có focus, dòng nào được chọn lúc mở
///   KQ-7  click dòng 1: ô コード có được nạp không, dòng chọn đổi không
///   KQ-8  double-click dòng 1 → ô コード; click dòng 0 + Enter → ô コード
///   KQ-5  đóng 用法登録 + 処方箋 bằng F10 → về 診療入力: hộp 初診 có hiện lại không
/// </code>
///
/// <para>Dữ liệu: bệnh nhân test dựng mới (SeededPatientTestBase, 990000+), lịch sử trống ⇒ đủ điều kiện
/// 初診. Lưới 診療入力 chỉ trong bộ nhớ (không F9); teardown tắt MENU.exe rồi base xoá bệnh nhân.
/// F5 của WinForm tự lưu khi một dòng trong khoảng có 部位 — dòng 初診 không có 部位, và dù có lưu thì
/// cũng nằm trên bệnh nhân test bị xoá ở cuối.</para>
///
/// Chạy: <c>run-rx-return-autosantei.ps1 -Mode electronic</c> rồi <c>-Mode paper</c>.
/// </summary>
[TestFixture]
[Explicit("PROBE — chỉ chạy đích danh qua run-rx-return-autosantei.ps1")]
[Category("rx-duplicate")]
public sealed class RxReturnAutoSanteiProbeTests : SeededPatientTestBase
{
    private const string OchaXmlPath = @"C:\NEW_SIM2000\Ocha.xml";
    private const string ModeEnv = "OCHA_RX_PROBE_MODE";

    private byte[]? _xmlOriginal;
    private string? _xmlBackupPath;

    private static string Mode => Environment.GetEnvironmentVariable(ModeEnv) ?? "";
    private static bool Paper => Mode == "paper";

    /// <summary>Phải để trống: watcher mặc định bấm 「いいえ」 hộ đúng hộp 初診 đang đo.</summary>
    protected override string[] NuisanceDialogPatterns => [];

    /// <summary>Màn 診療入力 mở ra kèm hộp modal 初診 nên nền chung không chờ nổi — fixture tự đi.</summary>
    protected override bool NavigatesToTreatmentEntry => false;

    protected override string? SeededFixtureSkipReason() =>
        Mode is "electronic" or "paper" ? null : $"Cần {ModeEnv}=electronic|paper — chạy qua run-rx-return-autosantei.ps1";

    private static void Log(string line)
    {
        TestContext.Out.WriteLine(line);
        try { TestContext.Progress.WriteLine(line); } catch { /* không có console */ }
    }

    private static void Kq(string tag, string line) => Log($"=== KQ-{tag} === {line}");

    private static string ArtifactDir()
    {
        var dir = Path.Combine(AppContext.BaseDirectory, "artifacts", "rx-return-autosantei");
        Directory.CreateDirectory(dir);
        return dir;
    }

    private static void Shot(string name)
    {
        try { ScreenCapture.CaptureToFile(ArtifactDir(), $"{Mode}_{name}"); } catch { /* ignore */ }
    }

    // ═════════════════════════════════════════════════════════════════════════
    // Chuẩn bị
    // ═════════════════════════════════════════════════════════════════════════

    protected override void PrepareDataBeforeApp()
    {
        base.PrepareDataBeforeApp();
        Settings.Patient.OpenMode = "insert";

        // OchaXml chỉ nạp lúc MENU.exe khởi động (XmlControl.cs) ⇒ luôn bắt đầu bằng tiến trình MỚI.
        KillMenu();
        var text = File.ReadAllText(OchaXmlPath);
        var want = Paper ? "false" : "true";
        if (Regex.IsMatch(text, $@"<RXScreenUse>\s*{want}\s*</RXScreenUse>"))
        {
            Log($"Ocha.xml đã có RXScreenUse={want} — không vá");
            return;
        }
        _xmlOriginal = File.ReadAllBytes(OchaXmlPath);
        _xmlBackupPath = Path.Combine(ArtifactDir(), $"Ocha.xml.bak-{DateTime.Now:yyyyMMdd-HHmmss}");
        File.WriteAllBytes(_xmlBackupPath, _xmlOriginal);
        var patched = Regex.Replace(text, @"<RXScreenUse>\s*\w+\s*</RXScreenUse>", $"<RXScreenUse>{want}</RXScreenUse>");
        var hasBom = _xmlOriginal.Length >= 3 && _xmlOriginal[0] == 0xEF && _xmlOriginal[1] == 0xBB && _xmlOriginal[2] == 0xBF;
        File.WriteAllBytes(OchaXmlPath, new UTF8Encoding(hasBom).GetPreamble().Concat(Encoding.UTF8.GetBytes(patched)).ToArray());
        Log($"VÁ Ocha.xml: RXScreenUse={want} (sao lưu {_xmlBackupPath})");
    }

    [OneTimeTearDown]
    public void RestoreAndClose()
    {
        // Tắt app trước: lưới 診療入力 chưa F9 mất theo, rồi base mới xoá bệnh nhân test.
        KillMenu();
        if (_xmlOriginal is null) return;
        try
        {
            File.WriteAllBytes(OchaXmlPath, _xmlOriginal);
            Log($"ĐÃ TRẢ LẠI Ocha.xml (khớp byte: {File.ReadAllBytes(OchaXmlPath).SequenceEqual(_xmlOriginal)})");
        }
        catch (Exception e)
        {
            TestContext.Error.WriteLine($"!! KHÔNG TRẢ LẠI ĐƯỢC Ocha.xml: {e.Message}. Chép tay từ {_xmlBackupPath}");
        }
    }

    private static void KillMenu()
    {
        foreach (var p in Process.GetProcessesByName("MENU"))
        {
            try { p.Kill(); p.WaitForExit(10_000); Log($"đã tắt MENU.exe pid {p.Id}"); } catch { /* đã chết */ }
        }
    }

    // ═════════════════════════════════════════════════════════════════════════
    // Tiện ích
    // ═════════════════════════════════════════════════════════════════════════

    private AutomationElement? FindForm(string automationId)
    {
        var top = App.Window(automationId);
        if (top is not null) return top;
        foreach (var w in App.Windows())
        {
            var child = w.FindFirstDescendant(cf => cf.ByAutomationId(automationId));
            if (child is not null) return child;
        }
        return App.Automation.GetDesktop().FindFirstChild(cf => cf.ByAutomationId(automationId));
    }

    private AutomationElement? FindCmtPicker()
    {
        bool Match(AutomationElement e) => Uia.AutomationIdOf(e) == "frm203012" || Txt.Has(Uia.NameOf(e), "記載選択");
        foreach (var w in App.Windows())
        {
            if (Match(w)) return w;
            var child = w.FindAllChildren().FirstOrDefault(Match);
            if (child is not null) return child;
        }
        return App.Automation.GetDesktop().FindAllChildren().FirstOrDefault(Match);
    }

    private MsgBoxWin32.Found? WaitSanteiBox(TimeSpan timeout) =>
        Waits.TryFor(() => MsgBoxWin32.All(App.ProcessId).FirstOrDefault(m => Txt.Has(m.Text, "算定しますか")), timeout);

    /// <summary>Ghi lại mọi MessageBox đang mở, bấm nút an toàn đầu tiên có trong <paramref name="prefer"/>.</summary>
    private void DrainBoxes(string tag, params string[] prefer)
    {
        for (var i = 0; i < 5; i++)
        {
            var box = Waits.TryFor(() => MsgBoxWin32.First(App.ProcessId), TimeSpan.FromSeconds(i == 0 ? 4 : 2));
            if (box is null) return;
            Kq(tag, $"  hộp thoại 「{Txt.N(box.Text)}」 nút={string.Join("/", MsgBoxWin32.ButtonCaptions(box.Hwnd))}");
            Shot($"{tag}_box{i}");
            Kq(tag, $"  bấm {string.Join("|", prefer)} = {MsgBoxWin32.ClickButton(box.Hwnd, prefer)}");
            Waits.Step();
        }
    }

    private static string Focused(AutomationElement? scopeHint = null)
    {
        try
        {
            var f = scopeHint?.Automation.FocusedElement();
            return f is null ? "?" : $"{Uia.AutomationIdOf(f)} 「{Uia.NameOf(f)}」";
        }
        catch (Exception e) { return "? " + e.Message; }
    }

    private static string Squash(string s) => string.Concat(s.Where(c => !char.IsWhiteSpace(c)));

    private static AutomationElement? CellIn(AutomationElement grid, string header, int row)
    {
        var want = Squash($"{header} Row {row}");
        return grid.FindAllDescendants(cf => cf.ByControlType(ControlType.DataItem))
            .FirstOrDefault(e => Squash(Uia.NameOf(e)) == want);
    }

    /// <summary>Chỉ số các dòng dữ liệu đang ở trạng thái Selected (LegacyIAccessible STATE_SYSTEM_SELECTED).</summary>
    private static string SelectedRows(AutomationElement grid)
    {
        var rows = new WinFormsGrid(grid).RowElements(8);
        var sel = new List<string>();
        for (var i = 0; i < rows.Count; i++)
        {
            try
            {
                var state = (uint)rows[i].Patterns.LegacyIAccessible.Pattern.State.Value;
                if ((state & 0x2) != 0) sel.Add($"#{i}「{Uia.NameOf(rows[i])}」");
            }
            catch { /* không có pattern */ }
        }
        return sel.Count == 0 ? "(không dòng nào)" : string.Join(", ", sel);
    }

    private static string Rect(AutomationElement? e) => e is null ? "(không thấy)" : Uia.RectOf(e)?.ToString() ?? "?";

    /// <summary>
    /// F10 戻る by clicking the form's own button: a sent F10 key also enters the Windows menu mode of
    /// 診療入力 (focus lands on MenuBar 「Application」), and every key / click after it is lost (run 3).
    /// </summary>
    private static void PressF10Button(AutomationElement form)
    {
        var btn = Uia.ById(form, "btnF10");
        if (btn is not null) Uia.MouseClick(btn);
        else Uia.SendKey(Vk.F10);
    }

    private bool CloseForm(string tag, string id)
    {
        var form = FindForm(id);
        if (form is null) return true;
        Uia.ForceForeground(form.Properties.NativeWindowHandle.ValueOrDefault);
        PressF10Button(form);
        Waits.Step();
        DrainBoxes(tag, "いいえ(&N)", "いいえ", "&No", "No", "OK");
        var closed = Waits.TryFor(() => FindForm(id) is null ? (object)true : null, TimeSpan.FromSeconds(15)) is not null;
        Kq(tag, $"F10 trên {id} → {(closed ? "đã đóng" : "VẪN MỞ")}");
        return closed;
    }

    /// <summary>
    /// Shift+F5 the way a user does: Shift held long enough for BaseForm's ShiftKey KeyDown to swap the
    /// F-bar (editButtonPanel), then F5. TypeSimultaneously alone did not open 処方 on the 2026-11-25 run.
    /// </summary>
    private static void HoldShiftF5()
    {
        using (Keyboard.Pressing(VirtualKeyShort.SHIFT))
        {
            Thread.Sleep(400);
            Keyboard.Press(VirtualKeyShort.F5);
            Thread.Sleep(200);
        }
    }

    /// <summary>Tries the ways in order and says which one opened the 処方 screen.</summary>
    private AutomationElement? ShiftF5(string tag, AutomationElement entry)
    {
        var want = Paper ? "frm503002" : "frm210002";
        var ways = new (string Name, Action Act)[]
        {
            ("giữ Shift + F5", HoldShiftF5),
            ("click dòng 0 cột 療法 rồi giữ Shift + F5", () =>
            {
                var grid = Uia.ById(entry, "hFG1");
                var cell = grid is null ? null : grid.FindAllDescendants(cf => cf.ByControlType(ControlType.DataItem))
                    .FirstOrDefault(e => Squash(Uia.NameOf(e)).EndsWith("Row0") && Squash(Uia.NameOf(e)).Contains("療法"));
                Kq(tag, $"  hFG1={(grid is null ? "không thấy" : "có")} ô={(cell is null ? "không thấy" : $"「{Uia.NameOf(cell)}」")}");
                if (cell is not null)
                {
                    var (x, y) = Uia.Center(cell);
                    Uia.LeftClickPhysical(x, y);
                    Waits.Step();
                    Kq(tag, $"  focus sau click = {Focused(entry)}");
                }
                HoldShiftF5();
            }),
            ("click btnShift rồi btnF5", () =>
            {
                var shift = Uia.ById(entry, "btnShift");
                var f5 = Uia.ById(entry, "btnF5");
                Kq(tag, $"  btnShift={(shift is null ? "không thấy" : "có")} btnF5={(f5 is null ? "không thấy" : $"「{Uia.NameOf(f5)}」")}");
                if (shift is not null) { Uia.MouseClick(shift); Waits.Step(); }
                f5 = Uia.ById(entry, "btnF5");
                if (f5 is not null) Uia.MouseClick(f5);
            }),
        };
        Kq(tag, $"trước khi bấm: focus = {Focused(entry)}");
        foreach (var (name, act) in ways)
        {
            Uia.ForceForeground(entry.Properties.NativeWindowHandle.ValueOrDefault);
            Waits.Step();
            act();
            var form = Waits.TryFor(() => FindForm(want), TimeSpan.FromSeconds(Paper ? 20 : 30));
            Kq(tag, $"{name} → {want} {(form is null ? "KHÔNG mở" : "MỞ")}; cửa sổ: " +
                    string.Join(" / ", App.Windows().Select(w => $"{Uia.AutomationIdOf(w)}「{Txt.N(Uia.NameOf(w))}」")) +
                    " | desktop: " + string.Join(" / ", App.Automation.GetDesktop().FindAllChildren()
                        .Where(c => c.Properties.ProcessId.ValueOrDefault == App.ProcessId)
                        .Select(c => $"{Uia.AutomationIdOf(c)}「{Txt.N(Uia.NameOf(c))}」{c.ControlType}")));
            if (form is not null) return form;
            DrainBoxes(tag, "いいえ(&N)", "いいえ", "&No", "No", "OK");
            Shot($"{tag}_not-opened_{name.Split(' ')[0]}");
        }
        return null;
    }

    // ═════════════════════════════════════════════════════════════════════════
    // Probe
    // ═════════════════════════════════════════════════════════════════════════

    [Test, Order(1)]
    public void Tc0_Probe()
    {
        Kq("0", $"mode={Mode} bệnh nhân {Settings.Patient.PatNo} ngày {TrtDate:yyyy-MM-dd} (insert)");
        try { AppNavigator.OpenTreatmentEntry(App, Settings); }
        catch (Exception e) { Log($"    OpenTreatmentEntry: {e.GetType().Name}: {e.Message} — vẫn đo tiếp"); }

        try
        {
            var box = WaitSanteiBox(TimeSpan.FromSeconds(30));
            Shot("01_open");
            if (box is null)
            {
                Kq("1", "KHÔNG thấy hộp 「〜を算定しますか？」 lúc mở");
            }
            else
            {
                Kq("1", $"hộp 「{Txt.N(box.Text)}」 nút={string.Join("/", MsgBoxWin32.ButtonCaptions(box.Hwnd))}");
                var clicked = Paper
                    ? MsgBoxWin32.ClickButton(box.Hwnd, "キャンセル", "Cancel")
                    : MsgBoxWin32.ClickButton(box.Hwnd, "はい(&Y)", "はい", "&Yes", "Yes");
                Kq("1", $"bấm {(Paper ? "キャンセル" : "はい")} = {clicked}");
            }
            Waits.Step(); Waits.Step();

            var entry = Waits.TryFor(() => App.Window("frm203002"), TimeSpan.FromSeconds(30));
            if (entry is null) { Kq("1", "không thấy frm203002"); Shot("x_no-entry"); return; }

            if (!Paper) ElectronicFlow(entry);
            else PaperFlow(entry);
        }
        catch (Exception e)
        {
            Kq("X", "NGOẠI LỆ: " + e.Message);
            Shot("x_exception");
        }
        Log("=== KQ-END ===");
    }

    private void ElectronicFlow(AutomationElement entry)
    {
        var picker = Waits.TryFor(FindCmtPicker, TimeSpan.FromSeconds(12));
        Shot("02_after-yes");
        Kq("2", picker is null
            ? "カルテ記載選択 KHÔNG mở sau はい"
            : $"カルテ記載選択 mở: id=「{Uia.AutomationIdOf(picker)}」 「{Txt.N(Uia.NameOf(picker))}」, focus={Focused(entry)}");

        if (picker is not null)
        {
            // Người dùng bấm phím khi focus đang ở hộp chọn (modal) — không ép foreground về 診療入力.
            HoldShiftF5();
            Waits.Step();
            var rx = Waits.TryFor(() => FindForm("frm210002"), TimeSpan.FromSeconds(12));
            Shot("03_shiftf5-over-picker");
            Kq("3", $"giữ Shift + F5 khi カルテ記載選択 đang mở → frm210002 {(rx is null ? "KHÔNG mở" : "MỞ")}; " +
                    $"カルテ記載選択 {(FindCmtPicker() is null ? "đã đóng" : "vẫn mở")}; focus={Focused(entry)}");
            if (rx is not null) CloseForm("3", "frm210002");

            picker = FindCmtPicker();
            if (picker is not null)
            {
                Uia.ForceForeground(picker.Properties.NativeWindowHandle.ValueOrDefault);
                PressF10Button(picker);
                Waits.Step();
                DrainBoxes("3", "いいえ(&N)", "いいえ", "&No", "No", "OK");
                Kq("3", $"F10 trên カルテ記載選択 → {(Waits.TryFor(() => FindCmtPicker() is null ? (object)true : null, TimeSpan.FromSeconds(10)) is not null ? "đã đóng" : "VẪN MỞ")}");
            }
        }

        var form = ShiftF5("4", entry);
        DrainBoxes("4", "いいえ(&N)", "いいえ", "&No", "No", "OK");
        Shot("04_rx-open");
        if (form is null) return;
        Waits.Step(); Waits.Step();

        if (!CloseForm("5", "frm210002")) { Shot("x_rx-still-open"); return; }
        ExpectNoSecondPrompt();
    }

    private void PaperFlow(AutomationElement entry)
    {
        var paper = ShiftF5("6", entry);
        DrainBoxes("6", "いいえ(&N)", "いいえ", "&No", "No", "OK");
        if (paper is null) { Shot("x_no-paper"); return; }
        Waits.Step(); Waits.Step();

        Uia.ForceForeground(paper.Properties.NativeWindowHandle.ValueOrDefault);
        Uia.SendKey(Vk.F9);
        var dlg = Waits.TryFor(() => FindForm("frm503006"), TimeSpan.FromSeconds(20));
        if (dlg is null) { Kq("6", "F9 → frm503006 KHÔNG mở"); Shot("x_no-usage"); return; }
        var grid = Uia.ById(dlg, "dgvView");
        if (grid is null) { Kq("6", "frm503006 không có dgvView"); return; }
        Waits.TryFor(() => CellIn(grid, "コード", 1), TimeSpan.FromSeconds(15));
        Waits.Step();
        Shot("06_usage-open");
        File.WriteAllText(Path.Combine(ArtifactDir(), "frm503006.uia.txt"), Uia.DumpTree(dlg, 10, 60));

        var cd = Uia.ById(dlg, "txtDisCd1");
        Kq("6", $"rect dgvView={Rect(grid)} txtDisCd1={Rect(cd)} txtDisSb1={Rect(Uia.ById(dlg, "txtDisSb1"))} " +
                $"txtName1={Rect(Uia.ById(dlg, "txtName1"))} txtGrpNm={Rect(Uia.ById(dlg, "txtGrpNm"))} " +
                $"txtGrp={Rect(Uia.ById(dlg, "txtGrp"))} txtYouhou={Rect(Uia.ById(dlg, "txtYouhou"))}");
        Kq("6", $"focus lúc mở = {Focused(dlg)}; dòng chọn = {SelectedRows(grid)}");
        foreach (var r in new WinFormsGrid(grid).Rows(4)) Kq("6", $"    {r}");

        string Cd() => cd is null ? "?" : Uia.ValueOf(cd);

        var c1 = CellIn(grid, "用法", 1);
        if (c1 is null) { Kq("7", "không thấy ô 用法 Row 1"); return; }
        var (x1, y1) = Uia.Center(c1);
        Uia.LeftClickPhysical(x1, y1);
        Waits.Step();
        Shot("07_click-row1");
        Kq("7", $"click dòng 1 → コード=[{Cd()}], dòng chọn = {SelectedRows(grid)}, focus={Focused(dlg)}");

        Uia.DoubleClickPhysical(x1, y1);
        Waits.Step();
        Shot("08_dblclick-row1");
        Kq("8", $"double-click dòng 1 → コード=[{Cd()}] 枝番=[{Uia.ValueOf(Uia.ById(dlg, "txtDisSb1")!)}] " +
                $"用法=[{Uia.ValueOf(Uia.ById(dlg, "txtYouhou")!)}] グループ=[{Uia.ValueOf(Uia.ById(dlg, "txtGrpNm")!)}], focus={Focused(dlg)}");

        var c0 = CellIn(grid, "用法", 0);
        if (c0 is not null)
        {
            var (x0, y0) = Uia.Center(c0);
            Uia.LeftClickPhysical(x0, y0);
            Waits.Step();
            Kq("8", $"click dòng 0 → コード=[{Cd()}] (vẫn là giá trị của dòng 1 nếu click không nạp)");
            Uia.SendKey(Vk.Return);
            Waits.Step();
            Shot("08_enter-row0");
            Kq("8", $"Enter trên dòng 0 → コード=[{Cd()}], focus={Focused(dlg)}");
        }

        if (!CloseForm("8", "frm503006")) return;
        if (!CloseForm("5", "frm503002")) return;
        ExpectNoSecondPrompt();
    }

    private void ExpectNoSecondPrompt()
    {
        var again = WaitSanteiBox(TimeSpan.FromSeconds(15));
        Shot("05_back-on-entry");
        if (again is null)
        {
            Kq("5", "về 診療入力: KHÔNG có hộp 「〜を算定しますか？」 trong 15s");
            return;
        }
        Kq("5", $"về 診療入力: hộp 「{Txt.N(again.Text)}」 HIỆN LẠI → bấm キャンセル " +
                $"= {MsgBoxWin32.ClickButton(again.Hwnd, "キャンセル", "Cancel")}");
    }
}
