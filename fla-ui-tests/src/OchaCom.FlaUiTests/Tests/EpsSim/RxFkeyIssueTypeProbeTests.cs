using System.Data;
using System.Diagnostics;
using FlaUI.Core.AutomationElements;
using FlaUI.Core.Definitions;
using FlaUI.Core.Input;
using FlaUI.Core.WindowsAPI;
using Microsoft.Data.SqlClient;
using NUnit.Framework;
using OchaCom.FlaUiTests.App;
using OchaCom.FlaUiTests.Infrastructure;

namespace OchaCom.FlaUiTests.Tests.EpsSim;

/// <summary>
/// <b>PROBE — không assert.</b> Đo trạng thái phím F của frm210002 (処方) khi vào từ 診療入力, để so với
/// <c>resolveElectronicEnabled</c> của web. Nghi vấn: <c>setStatusFuncKeyByIssueType</c> (chạy khi combo
/// 発行形態 bắn SelectedValueChanged) bật F3/F5 theo 発行形態 mà KHÔNG xét 処方ID, đè lên <c>setStatusFuncKey</c>.
///
/// <code>
///  K1 mở 処方 (tab mặc định)   K2 chọn tab 院外処方   K3 発行形態 → 紙   K4 発行形態 → 電子
///  K5 sang tab 院内処方         K6 quay lại tab 院外   K7 発行形態 → 紙 → 電子 rồi bấm F5 (処方ID trống)
/// </code>
///
/// Không bấm F4/F7/F8/F9 ⇒ không ghi RX_INF / TOKENS. Dữ liệu: bệnh nhân test mới (990000+) + 2 dòng TRNTRN
/// hôm nay; base xoá mọi bảng có PAT_NO của bệnh nhân test ở teardown.
///
/// Chạy: <c>C:\TCG\launch.ps1 -Cmd "run-rx-fkey-issuetype.ps1"</c>.
/// </summary>
[TestFixture]
[Explicit("PROBE — chỉ chạy đích danh qua run-rx-fkey-issuetype.ps1")]
[Category("eps-sim")]
public sealed class RxFkeyIssueTypeProbeTests : SeededPatientTestBase
{
    private const int DrugCd = 651;
    private static readonly string KqFile = @"C:\TCG\TestLocal\fla-ui-tests\rx-fkey-issuetype-KQ.utf8.txt";

    protected override string[] NuisanceDialogPatterns => [];
    protected override bool NavigatesToTreatmentEntry => false;

    private static void Kq(string tag, string line)
    {
        var s = $"=== KQ-{tag} === {line}";
        try { File.AppendAllText(KqFile, s + Environment.NewLine, new System.Text.UTF8Encoding(false)); } catch { /* ignore */ }
        TestContext.Out.WriteLine(s);
        try { TestContext.Progress.WriteLine(s); } catch { /* không có console */ }
    }

    private static string ArtifactDir()
    {
        var dir = Path.Combine(AppContext.BaseDirectory, "artifacts", "rx-fkey-issuetype");
        Directory.CreateDirectory(dir);
        return dir;
    }

    private static void Shot(string name)
    {
        try { ScreenCapture.CaptureToFile(ArtifactDir(), name); } catch { /* ignore */ }
    }

    private SqlConnection Open()
    {
        var con = new SqlConnection(Settings.Db.ConnectionString);
        con.Open();
        return con;
    }

    /// <summary>TRNTRN của bệnh nhân test: chép mọi cột từ một dòng của bệnh nhân MẪU, đè các cột của dòng mới.</summary>
    private void SeedTreatment(int templatePatNo, int dispNo, int trtCd, int trtPt, int trtCnt, string dspTrt)
    {
        using var con = Open();
        var cols = new List<string>();
        using (var c = new SqlCommand(
                   "SELECT name FROM sys.columns WHERE object_id = OBJECT_ID('TRNTRN') AND is_identity = 0 AND is_computed = 0 ORDER BY column_id", con))
        using (var r = c.ExecuteReader())
            while (r.Read()) cols.Add(r.GetString(0));

        var over = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
        {
            ["PAT_NO"] = "@p", ["TRT_DT"] = "@dt", ["DISP_NO"] = "@disp", ["DEL_FLG"] = "0", ["RAIIN_CNT"] = "1",
            ["TRT_CD"] = "@cd", ["TRT_SB"] = "0", ["TRT_CNT"] = "@cnt", ["TRT_PT"] = "@pt", ["ISL"] = "0", ["PRICE"] = "0",
            ["JIHI_FLG"] = "0", ["MED_ST_DT"] = "@dt", ["DSP_BUI"] = "''", ["DSP_TRT"] = "@dsp", ["DSP_DIS"] = "''",
        };
        for (var i = 1; i <= 32; i++) over[$"BUI{i}"] = "0";
        for (var i = 1; i <= 10; i++) { over[$"DIS_CD{i}"] = "0"; over[$"DIS_SB{i}"] = "0"; }

        var select = string.Join(", ", cols.Select(c => over.TryGetValue(c, out var v) ? v : $"[{c}]"));
        var sql = $"INSERT INTO TRNTRN ({string.Join(", ", cols.Select(c => $"[{c}]"))}) " +
                  $"SELECT TOP 1 {select} FROM TRNTRN WHERE PAT_NO = @tpl AND DEL_FLG = 0 ORDER BY TRT_DT DESC";
        using var cmd = new SqlCommand(sql, con);
        cmd.Parameters.AddWithValue("@p", PatNo);
        cmd.Parameters.AddWithValue("@tpl", templatePatNo);
        cmd.Parameters.Add("@dt", SqlDbType.DateTime).Value = TrtDate.Date;
        cmd.Parameters.AddWithValue("@disp", dispNo);
        cmd.Parameters.AddWithValue("@cd", trtCd);
        cmd.Parameters.AddWithValue("@cnt", trtCnt);
        cmd.Parameters.AddWithValue("@pt", trtPt);
        cmd.Parameters.Add("@dsp", SqlDbType.VarChar).Value = dspTrt;
        if (cmd.ExecuteNonQuery() != 1) throw new InvalidOperationException($"seed TRNTRN {trtCd} không chèn được");
    }

    protected override void PrepareDataBeforeApp()
    {
        try { File.Delete(KqFile); } catch { /* ignore */ }
        KillMenu();
        base.PrepareDataBeforeApp();
        if (SeededPatient is null) Assert.Ignore("không dựng được bệnh nhân test (cần OCHA_TEST_PATIENT_ALLOW_SEED=1)");
        Settings.Patient.OpenMode = "update";
        SeedTreatment(SeededPatient!.TemplatePatNo, 1, 110, 59, 1, "歯科再診料");
        SeedTreatment(SeededPatient.TemplatePatNo, 2, DrugCd, 0, 5, "ﾘﾘｶOD錠75mg 3T");
        Kq("0", $"seed TRNTRN bệnh nhân {PatNo} ngày {TrtDate:yyyy-MM-dd}: 110 + {DrugCd}");
    }

    [OneTimeTearDown]
    public void Cleanup() => KillMenu();

    private static void KillMenu()
    {
        foreach (var p in Process.GetProcessesByName("MENU"))
            try { p.Kill(); p.WaitForExit(10_000); } catch { /* đã chết */ }
    }

    private AutomationElement? FindForm(string id)
    {
        var top = App.Window(id);
        if (top is not null) return top;
        foreach (var w in App.Windows())
        {
            var child = w.FindFirstDescendant(cf => cf.ByAutomationId(id));
            if (child is not null) return child;
        }
        return App.Automation.GetDesktop().FindFirstChild(cf => cf.ByAutomationId(id));
    }

    private static AutomationElement? Visible(AutomationElement scope, string id) =>
        scope.FindAllDescendants(cf => cf.ByAutomationId(id)).FirstOrDefault(Uia.IsOnScreen);

    private static string Val(AutomationElement scope, string id)
    {
        var e = Visible(scope, id);
        if (e is null) return "(không thấy)";
        var v = Uia.ValueOf(e);
        return string.IsNullOrEmpty(v) ? Uia.NameOf(e) : v;
    }

    private static string Keys(AutomationElement form) =>
        string.Join(" ", Enumerable.Range(1, 11).Select(n =>
        {
            var b = Uia.ById(form, $"btnF{n}");
            return b is null ? $"F{n}=?" : $"F{n}={(b.IsEnabled ? "on" : "off")}";
        }));

    private void Snapshot(string tag, AutomationElement form)
    {
        Kq(tag, $"  処方ID=[{Val(form, "txtPrescriptionID")}] 発行形態=[{Val(form, "cboIssueType")}]");
        Kq(tag, $"  phím: {Keys(form)}");
        Shot(tag);
    }

    private List<string> Chain(string tag, int firstWait)
    {
        var texts = new List<string>();
        for (var i = 0; i < 4; i++)
        {
            var box = Waits.TryFor(() => MsgBoxWin32.First(App.ProcessId), TimeSpan.FromSeconds(i == 0 ? firstWait : 3));
            if (box is null) break;
            var text = Txt.N(box.Text);
            texts.Add(text);
            Kq(tag, $"  hộp 「{text}」 tiêu đề 「{box.Title}」 nút={string.Join("/", MsgBoxWin32.ButtonCaptions(box.Hwnd))}");
            Shot($"{tag}_box{i}");
            // Không lưu gì: いいえ nếu có, còn lại OK.
            var clicked = MsgBoxWin32.ClickButton(box.Hwnd, "いいえ(&N)", "いいえ", "&No", "No", "OK");
            Kq(tag, $"  bấm いいえ/OK = {clicked}");
            Thread.Sleep(600);
        }
        if (texts.Count == 0) Kq(tag, "  (không có hộp thoại nào)");
        return texts;
    }

    private static void PickCombo(string tag, AutomationElement scope, string id, Func<string, bool> pick)
    {
        var e = Visible(scope, id);
        if (e is null) { Kq(tag, $"  combo {id}: không thấy"); return; }
        var cb = e.AsComboBox();
        cb.Expand();
        Thread.Sleep(400);
        var items = cb.Items;
        var item = items.FirstOrDefault(i => pick(i.Name ?? ""));
        if (item is null) { cb.Collapse(); Kq(tag, $"  combo {id}: không có mục phù hợp trong {string.Join(" / ", items.Select(i => i.Name))}"); return; }
        // Mouse click: UIA Select() changes SelectedValue WITHOUT raising SelectedValueChanged.
        item.Click();
        Thread.Sleep(300);
        try { if (cb.ExpandCollapseState == ExpandCollapseState.Expanded) cb.Collapse(); } catch { /* đã đóng */ }
        Keyboard.Press(VirtualKeyShort.TAB);
        Thread.Sleep(500);
        Kq(tag, $"  combo {id} → 「{Val(scope, id)}」");
    }

    private static bool SelectTab(string tag, AutomationElement rx, Func<string, bool> pick)
    {
        var tabs = rx.FindAllDescendants(cf => cf.ByControlType(ControlType.TabItem));
        var tab = tabs.FirstOrDefault(t => pick(Uia.NameOf(t)));
        if (tab is null) { Kq(tag, $"  không thấy tab trong {string.Join(" / ", tabs.Select(Uia.NameOf))}"); return false; }
        // Mouse click like a user, so SelectedIndexChanged / OnCurrentPrescriptionUCChanged fire as in real use.
        Uia.MouseClick(tab);
        Thread.Sleep(1500);
        Kq(tag, $"  chọn tab 「{Uia.NameOf(tab)}」");
        return true;
    }

    // Tab captions are spaced out (「院 内 処 方」).
    private static bool IsOutTab(string n) => n.Replace(" ", "").Contains("院外処方");
    private static bool IsInTab(string n) => n.Replace(" ", "").Contains("院内処方");

    [Test, Order(1)]
    public void Tc0_Probe()
    {
        Kq("0", $"bệnh nhân {PatNo} ngày {TrtDate:yyyy-MM-dd}");
        AutomationElement? rx = null;
        void Step(string tag, string title, Action act)
        {
            Kq(tag, "── " + title);
            try { act(); }
            catch (Exception e) { Kq(tag, $"  NGOẠI LỆ: {e.GetType().Name}: {e.Message}"); Shot($"{tag}_exception"); }
        }

        Step("K1", "診療入力 → Shift+F5 → frm210002 (tab mặc định)", () =>
        {
            try { AppNavigator.OpenTreatmentEntry(App, Settings); }
            catch (Exception e) { Kq("K1", $"OpenTreatmentEntry: {e.GetType().Name}: {e.Message} — đo tiếp"); }
            Chain("K1", firstWait: 8);
            var entry = Waits.TryFor(() => App.Window("frm203002"), TimeSpan.FromSeconds(30));
            if (entry is null) { Kq("K1", "không thấy frm203002"); Shot("K1_no-entry"); return; }
            Uia.ForceForeground(entry.Properties.NativeWindowHandle.ValueOrDefault);
            Waits.Step();
            using (Keyboard.Pressing(VirtualKeyShort.SHIFT))
            {
                Thread.Sleep(400);
                Keyboard.Press(VirtualKeyShort.F5);
                Thread.Sleep(200);
            }
            rx = Waits.TryFor(() => FindForm("frm210002"), TimeSpan.FromSeconds(30));
            if (rx is null) { Chain("K1", firstWait: 3); Kq("K1", "frm210002 KHÔNG mở"); Shot("K1_no-rx"); return; }
            Waits.Step(); Waits.Step();
            var tabs = rx.FindAllDescendants(cf => cf.ByControlType(ControlType.TabItem));
            Kq("K1", "tab có: " + string.Join(" / ", tabs.Select(t =>
                $"「{Uia.NameOf(t)}」{(t.Patterns.SelectionItem.PatternOrDefault?.IsSelected.ValueOrDefault == true ? "(đang chọn)" : "")}")));
            Snapshot("K1", rx);
        });
        if (rx is null) { Kq("END", "dừng: không mở được 処方"); return; }

        Step("K2", "chọn tab 院外処方 (đơn mới, 処方ID trống)", () =>
        {
            if (SelectTab("K2", rx!, IsOutTab)) Snapshot("K2", rx!);
        });

        Step("K3", "発行形態 → 紙", () =>
        {
            PickCombo("K3", rx!, "cboIssueType", n => n.Contains("紙"));
            Snapshot("K3", rx!);
        });

        Step("K4", "発行形態 → 電子", () =>
        {
            PickCombo("K4", rx!, "cboIssueType", n => n.Contains("電子"));
            Snapshot("K4", rx!);
        });

        Step("K5", "sang tab 院内処方", () =>
        {
            if (SelectTab("K5", rx!, IsInTab)) Snapshot("K5", rx!);
        });

        Step("K6", "quay lại tab 院外処方 (発行形態 đã có giá trị)", () =>
        {
            if (SelectTab("K6", rx!, IsOutTab)) Snapshot("K6", rx!);
        });

        Step("K7", "発行形態 → 紙 → 電子, rồi bấm F5 khi 処方ID trống", () =>
        {
            PickCombo("K7", rx!, "cboIssueType", n => n.Contains("紙"));
            PickCombo("K7", rx!, "cboIssueType", n => n.Contains("電子"));
            Snapshot("K7", rx!);
            var f5 = Uia.ById(rx!, "btnF5");
            if (f5 is null || !f5.IsEnabled) { Kq("K7", "  F5 tắt — không bấm"); return; }
            Uia.ForceForeground(rx!.Properties.NativeWindowHandle.ValueOrDefault);
            Uia.MouseClick(f5);
            Kq("K7", "  đã bấm F5");
            Chain("K7", firstWait: 10);
        });

        Kq("END", "xong");
    }
}
