using FlaUI.Core.AutomationElements;
using FlaUI.Core.Definitions;
using NUnit.Framework;
using OchaCom.FlaUiTests.Infrastructure;

namespace OchaCom.FlaUiTests.Tests.RxDuplicate;

/// <summary>
/// <b>PROBE — Tag của dòng thuốc sau 処方 F9 確定 TRONG CÙNG phiên 診療入力. Không assert, không 登録 (không ghi TRNTRN/RX_*).</b>
///
/// frm210002_Let_Data (frm203002.cs:8740): sau F9 確定, Tag (MstDrugRXGroupData) lấy 用法 + dg_cnt của đơn;
/// suppl_kb và comment chỉ được chép ở thành phần có suppl_kb ĐỔI (dừng sau khi đổi thành "3").
/// F5 lần sau đè Tag lên đơn (frm203002.cs:4338).
///
/// Câu hỏi:
///   B1 chỉ sửa コメント + 用法補足情報 (suppl_kb giữ nguyên) → F9 → Shift+F5: コメント mới có còn không? 補足情報 thì sao?
///   B2 đổi 薬品補足区分 (3 → 1 一包化) + sửa コメント → F9 → Shift+F5: コメント mới có hiện không?
///
/// Chạy: <c>run-rx-from-treatment.ps1 -PatNo 4031 -TrtDt &lt;ngày trong tháng hiện tại&gt; -Fixture RxTagSessionProbeTests</c>
/// (đơn đã seed trùng master: suppl_kb 3, không comment).
/// </summary>
[TestFixture]
[Explicit("PROBE — chỉ chạy đích danh")]
[Category("rx-duplicate")]
public sealed class RxTagSessionProbeTests : UiTestBase
{
    protected override string[] NuisanceDialogPatterns => [];

    private static void Log(string line)
    {
        TestContext.Out.WriteLine(line);
        try { TestContext.Progress.WriteLine(line); } catch { /* không có console */ }
    }

    private static string ArtifactDir()
    {
        var dir = Path.Combine(AppContext.BaseDirectory, "artifacts", "rx-tag-session");
        Directory.CreateDirectory(dir);
        return dir;
    }

    private void Shot(string name)
    {
        try { ScreenCapture.CaptureToFile(ArtifactDir(), name); } catch { /* ignore */ }
    }

    /// <summary>frm210002 mở bằng showDialog: có thể là con trong cây UIA chứ không phải top-level.</summary>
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

    private AutomationElement? OpenRx(string step)
    {
        Uia.ForceForeground(Screen.Window.Properties.NativeWindowHandle);
        FlaUI.Core.Input.Keyboard.TypeSimultaneously(FlaUI.Core.WindowsAPI.VirtualKeyShort.SHIFT, FlaUI.Core.WindowsAPI.VirtualKeyShort.F5);
        var dlg = Waits.TryFor(FindRx, TimeSpan.FromSeconds(45));
        // Lượt 18:05: đọc ngay sau khi tìm thấy form thì lưới 薬剤 còn rỗng — chờ ô của dòng 0.
        var loaded = dlg is not null
            && Waits.TryFor(() => Uia.ById(dlg, "dgvView")?.FindFirstDescendant(cf => cf.ByName("コメント Row 0")),
                TimeSpan.FromSeconds(30)) is not null;
        Waits.Step(); Waits.Step();
        Log($"=== KQ === {step}: Shift+F5 → frm210002 " + (dlg is null ? "KHÔNG tìm thấy" : loaded ? "mở, lưới đã nạp" : "mở, lưới VẪN rỗng"));
        Shot($"{step}_open");
        return dlg;
    }

    private static AutomationElement Grid(AutomationElement dlg) => Uia.ById(dlg, "dgvView")!;

    private void DumpGrid(AutomationElement dlg, string step)
    {
        var rows = new WinFormsGrid(Grid(dlg)).Rows(20).Where(r => !r.IsEmpty && r.At(0) != "剤形").ToList();
        Log($"=== KQ === {step}: {rows.Count} dòng thuốc");
        foreach (var r in rows)
        {
            var cells = r.CellDescriptions.Zip(r.Cells, (h, v) => $"{h.Replace(" Row 0", "")}=[{v}]");
            Log($"=== KQ ===     {string.Join(" ", cells)}");
        }
    }

    // Tên ô của cột 2 dòng (「薬品\r\n補足区分」) chứa xuống dòng: so sau khi bỏ khoảng trắng.
    private static string Squash(string s) => string.Concat(s.Where(c => !char.IsWhiteSpace(c)));

    private static AutomationElement? Cell(AutomationElement dlg, string header, int row)
    {
        var want = Squash($"{header} Row {row}");
        return Grid(dlg).FindAllDescendants(cf => cf.ByControlType(ControlType.DataItem))
            .FirstOrDefault(e => Squash(Uia.NameOf(e)) == want);
    }

    /// <summary>Gán ô DataGridView qua ValuePattern (DataGridViewCellAccessibleObject.Value = cell.Value).</summary>
    private void SetCell(AutomationElement dlg, string header, string value)
    {
        var cell = Cell(dlg, header, 0);
        if (cell is null) { Log($"=== KQ ===   không thấy ô 「{header}」"); return; }
        try
        {
            if (cell.Patterns.Value.IsSupported) cell.Patterns.Value.Pattern.SetValue(value);
            else cell.Patterns.LegacyIAccessible.Pattern.SetValue(value);
            Log($"=== KQ ===   gán 「{header}」 = [{value}] → đọc lại [{Uia.ValueOf(cell)}]");
        }
        catch (Exception e) { Log($"=== KQ ===   gán 「{header}」 lỗi: {e.Message}"); }
    }

    /// <summary>ComboBox 薬品補足区分: chọn mục đầu (trống) bằng bàn phím F4 → Home → Return.</summary>
    private void PickFirstSupplKb(AutomationElement dlg)
    {
        var header = "薬品  補足区分";
        var cell = Cell(dlg, header, 0);
        if (cell is null) { Log("=== KQ ===   không thấy ô 薬品補足区分"); return; }
        Uia.MouseClick(cell);
        Waits.Step();
        Uia.SendKey(Vk.F4); Waits.Step();
        Uia.SendKey(Vk.Home); Waits.Step();
        Uia.SendKey(Vk.Return); Waits.Step();
        Shot("b2_suppl_kb_picked");
        Log($"=== KQ ===   薬品補足区分 sau F4/Home/Return = [{Uia.ValueOf(Cell(dlg, header, 0)!)}]");
    }

    private bool Kakutei(AutomationElement dlg, string step)
    {
        Uia.ForceForeground(dlg.Properties.NativeWindowHandle.ValueOrDefault);
        // Bấm vào ô khác để kết thúc chỉnh sửa trước F9.
        var name = Cell(dlg, "薬剤名/一般名", 0);
        if (name is not null) { Uia.MouseClick(name); Waits.Step(); }
        Uia.SendKey(Vk.F9); Waits.Step(); Waits.Step();
        var closed = Waits.TryFor(() => FindRx() is null ? (object)true : null, TimeSpan.FromSeconds(20)) is not null;
        var dialogs = string.Join(" / ", Dialogs.Open(App.Automation, App.ProcessId).Select(d => $"「{Txt.N(Dialogs.TextOf(d))}」"));
        Log($"=== KQ === {step}: F9 確定 → frm210002 {(closed ? "đã đóng" : "VẪN MỞ")}; hộp thoại: {dialogs}");
        Shot($"{step}_after_f9");
        return closed;
    }

    [Test, Order(1)]
    public void Tc0_TagSauF9TrongPhien()
    {
        using var watchdog = new System.Threading.Timer(_ =>
        {
            Log("=== KQ === QUÁ 60s — chụp màn hình");
            Shot($"x_qua-60s_{DateTime.Now:HHmmss}");
        }, null, TimeSpan.FromSeconds(60), TimeSpan.FromSeconds(60));

        Log($"=== KQ === 診療入力 {Settings.Patient.PatNo} ngày {TrtDate:yyyy-MM-dd}");
        try
        {
            // B0: mở lần đầu
            var dlg = OpenRx("b0");
            if (dlg is null) return;
            DumpGrid(dlg, "b0 lần đầu");

            // B1: chỉ sửa コメント + 用法補足情報
            SetCell(dlg, "コメント", "CMTA");
            SetCell(dlg, "用法補足情報", "INFA");
            Shot("b1_edited");
            DumpGrid(dlg, "b1 sau khi sửa (trước F9)");
            if (!Kakutei(dlg, "b1")) return;
            dlg = OpenRx("b1r");
            if (dlg is null) return;
            DumpGrid(dlg, "b1 mở lại");

            // B2: đổi 薬品補足区分 + コメント
            // 3 (後発品変更不可) → 1 (一包化), qua ValuePattern: lượt 18:12 bàn phím F4/Home/Return không đổi
            // được ô mà còn làm F9 vướng 「電子署名が取得できません」.
            SetCell(dlg, "薬品補足区分", "1"); // giá trị ô là CD_VAL; gán chữ 「一包化」 ra lỗi DataGridViewComboBoxCell value is not valid
            SetCell(dlg, "コメント", "CMTB");
            Shot("b2_edited");
            DumpGrid(dlg, "b2 sau khi sửa (trước F9)");
            if (!Kakutei(dlg, "b2")) return;
            dlg = OpenRx("b2r");
            if (dlg is null) return;
            DumpGrid(dlg, "b2 mở lại");

            // Đóng 処方 không xác nhận (F10 戻る); 診療入力 không 登録 — runner đóng app.
            Uia.ForceForeground(dlg.Properties.NativeWindowHandle.ValueOrDefault);
            Uia.SendKey(Vk.F10); Waits.Step();
        }
        catch (Exception e)
        {
            Log("=== KQ === NGOẠI LỆ: " + e.Message);
            Shot("x_exception");
        }
    }
}
