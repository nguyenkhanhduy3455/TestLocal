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
/// <b>PROBE — không assert.</b> Chạy frm210002 (処方, tab 院外) trên WinForm thật với EPS giả lập
/// <c>C:\TCG\eps-sim</c> (task EPS-Sim) theo ĐÚNG thứ tự các ca của spec web
/// <c>web-tenant-tests/tests/prescriptions/prescription-eps-mock.spec.ts</c>, ghi lại mọi hộp thoại,
/// trạng thái phím F và RX_INF để so parity.
///
/// <code>
///  紙   P1 mở tab 院外 · P2 F4 thiếu 残薬 · P3 F4 → 処方ID · P4 click ≪処方ID≫ (PIR12)
///       P5 F11 chưa nhận · P6 nhà thuốc nhận + cấp phát → F11 · P7 F7 · P8 F8
///  電子 E1 F4 chưa token · E2 F3: F9 chưa login / F1 / F1 lại (いいえ) / F9 · E3 F4 · E4 F5
///       E5 ログアウト → F7 · E6 F8
/// </code>
///
/// <para>Dữ liệu: bệnh nhân test mới (990000+) + 2 dòng TRNTRN hôm nay (110 再診, 651 ﾘﾘｶOD錠 — thuốc
/// chỉ-院外 spec web cũng chọn). F9 trên frm210008 ghi bảng TOKENS theo bác sĩ thật ⇒ chụp TOKENS trước,
/// trả lại ở teardown. RX_INF/RX_USAGE/RX_DETAIL của bệnh nhân test xoá ở teardown, rồi base xoá bệnh nhân.</para>
///
/// Chạy: <c>C:\TCG\launch.ps1 -Cmd "run-eps-sim-parity.ps1"</c>.
/// </summary>
[TestFixture]
[Explicit("PROBE — chỉ chạy đích danh qua run-eps-sim-parity.ps1")]
[Category("eps-sim")]
public sealed class EpsSimParityProbeTests : SeededPatientTestBase
{
    private const int DrugCd = 651;
    private const string DrugHint = "ﾘﾘｶ";
    private const string PharmacyScript = @"C:\TCG\eps-sim\eps-sim-pharmacy.ps1";

    private sealed record TokenRow(int Id, bool Expired, DateTime? UpdDt);
    private List<TokenRow> _tokensBefore = [];
    private int _tokenMaxId;
    private string? _rxId;

    protected override string[] NuisanceDialogPatterns => [];
    protected override bool NavigatesToTreatmentEntry => false;

    private static void Kq(string tag, string line)
    {
        var s = $"=== KQ-{tag} === {line}";
        // UTF-8 file next to the runner: survives a runner timeout (no .trx) and the console code page.
        try { File.AppendAllText(KqFile, s + Environment.NewLine, new System.Text.UTF8Encoding(false)); } catch { /* ignore */ }
        TestContext.Out.WriteLine(s);
        try { TestContext.Progress.WriteLine(s); } catch { /* không có console */ }
    }

    private static readonly string KqFile = @"C:\TCG\TestLocal\fla-ui-tests\eps-sim-parity-KQ.utf8.txt";

    private static string ArtifactDir()
    {
        var dir = Path.Combine(AppContext.BaseDirectory, "artifacts", "eps-sim-parity");
        Directory.CreateDirectory(dir);
        return dir;
    }

    private static void Shot(string name)
    {
        try { ScreenCapture.CaptureToFile(ArtifactDir(), name); } catch { /* ignore */ }
    }

    // ═════════════════════════════════════════════════════════════════════════
    // DB
    // ═════════════════════════════════════════════════════════════════════════

    private SqlConnection Open()
    {
        var con = new SqlConnection(Settings.Db.ConnectionString);
        con.Open();
        return con;
    }

    private int Exec(string sql, params (string Name, object Value)[] ps)
    {
        using var con = Open();
        using var cmd = new SqlCommand(sql, con) { CommandTimeout = 60 };
        foreach (var (n, v) in ps) cmd.Parameters.AddWithValue(n, v);
        return cmd.ExecuteNonQuery();
    }

    private List<string> Rows(string sql, params (string Name, object Value)[] ps)
    {
        using var con = Open();
        using var cmd = new SqlCommand(sql, con) { CommandTimeout = 60 };
        foreach (var (n, v) in ps) cmd.Parameters.AddWithValue(n, v);
        using var r = cmd.ExecuteReader();
        var list = new List<string>();
        while (r.Read())
            list.Add(string.Join(" | ", Enumerable.Range(0, r.FieldCount)
                .Select(i => $"{r.GetName(i)}={(r.IsDBNull(i) ? "NULL" : Convert.ToString(r.GetValue(i))?.Trim())}")));
        return list;
    }

    private void LogRxInf(string tag) =>
        Rows("SELECT rx_type, seq_no, IssueType, PrescriptionId, AccessCode, LeftoverMedicineFlg, DeleteDate, " +
             "ReceptionPharmacyName, DispensingResultListType FROM RX_INF WHERE pat_no = @p AND trt_dt = @d ORDER BY seq_no",
            ("@p", PatNo), ("@d", TrtDate.Date))
        .DefaultIfEmpty("(RX_INF trống)")
        .ToList().ForEach(r => Kq(tag, "  RX_INF " + r));

    /// <summary>
    /// TRNTRN của bệnh nhân test: chép mọi cột từ một dòng của bệnh nhân MẪU (đúng kiểu, đúng INSU_CD vì
    /// INSURANCE được clone nguyên), đè các cột của dòng mới.
    /// </summary>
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
        if (cmd.ExecuteNonQuery() != 1) throw new InvalidOperationException($"seed TRNTRN {trtCd} không chèn được (bệnh nhân mẫu {templatePatNo} không có dòng TRNTRN?)");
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
        Kq("0", $"seed TRNTRN bệnh nhân {PatNo} ngày {TrtDate:yyyy-MM-dd}: 110 歯科再診料 + {DrugCd} ﾘﾘｶOD錠75mg 3T");

        using var con = Open();
        using var cmd = new SqlCommand("SELECT id, expired, upd_dt FROM TOKENS", con);
        using var r = cmd.ExecuteReader();
        while (r.Read())
            _tokensBefore.Add(new TokenRow(r.GetInt32(0), !r.IsDBNull(1) && r.GetBoolean(1), r.IsDBNull(2) ? null : r.GetDateTime(2)));
        _tokenMaxId = _tokensBefore.Count == 0 ? 0 : _tokensBefore.Max(t => t.Id);
        Kq("0", $"chụp TOKENS: {_tokensBefore.Count} dòng, id lớn nhất {_tokenMaxId}");
    }

    [OneTimeTearDown]
    public void Cleanup()
    {
        KillMenu();
        CloseSimWindows();
        if (SeededPatient is null || PatNo < TestPatientDb.TestPatNoBase) return;
        try
        {
            foreach (var t in new[] { "RX_DETAIL", "RX_USAGE", "RX_INF" })
                Kq("Z", $"dọn {t}: {Exec($"DELETE FROM {t} WHERE pat_no = @p", ("@p", PatNo))} dòng");
            Kq("Z", $"dọn TOKENS mới: {Exec("DELETE FROM TOKENS WHERE id > @m", ("@m", _tokenMaxId))} dòng");
            var restored = 0;
            foreach (var t in _tokensBefore)
                restored += Exec("UPDATE TOKENS SET expired = @e, upd_dt = @u WHERE id = @id AND (expired <> @e OR ISNULL(upd_dt, '19000101') <> ISNULL(@u, '19000101'))",
                    ("@e", t.Expired), ("@u", (object?)t.UpdDt ?? DBNull.Value), ("@id", t.Id));
            Kq("Z", $"trả lại TOKENS cũ đã bị F9 đổi: {restored} dòng");
        }
        catch (Exception e) { Kq("Z", $"⛔ DỌN HỎNG: {e.Message} — dọn tay RX_* pat_no={PatNo}, TOKENS id>{_tokenMaxId}"); }
    }

    private static void KillMenu()
    {
        foreach (var p in Process.GetProcessesByName("MENU"))
            try { p.Kill(); p.WaitForExit(10_000); } catch { /* đã chết */ }
    }

    // ═════════════════════════════════════════════════════════════════════════
    // UI helpers
    // ═════════════════════════════════════════════════════════════════════════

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

    /// <summary>Control đang HIỆN (mỗi tab của frm210002 có một bản Prescription riêng cùng id).</summary>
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
        string.Join(" ", new[] { 2, 3, 4, 5, 6, 7, 8, 11 }.Select(n =>
        {
            var b = Uia.ById(form, $"btnF{n}");
            return b is null ? $"F{n}=?" : $"F{n}={(b.IsEnabled ? "on" : "off")}";
        }));

    private static bool PressKey(AutomationElement form, int n)
    {
        var b = Uia.ById(form, $"btnF{n}");
        if (b is null || !b.IsEnabled) return false;
        Uia.ForceForeground(form.Properties.NativeWindowHandle.ValueOrDefault);
        Uia.MouseClick(b);
        return true;
    }

    /// <summary>
    /// Đọc chuỗi hộp thoại sau một thao tác: hộp đầu chờ tới <paramref name="firstWait"/> (EPS chờ file
    /// tối đa 60s), hộp sau 4s. Trả lời: <paramref name="no"/> khớp ⇒ いいえ, có はい ⇒ はい, còn lại OK.
    /// </summary>
    private List<string> Chain(string tag, int firstWait = 75, string? no = null)
    {
        var texts = new List<string>();
        for (var i = 0; i < 6; i++)
        {
            var box = Waits.TryFor(() => MsgBoxWin32.First(App.ProcessId), TimeSpan.FromSeconds(i == 0 ? firstWait : 4));
            if (box is null) break;
            var buttons = MsgBoxWin32.ButtonCaptions(box.Hwnd);
            var text = Txt.N(box.Text);
            texts.Add(text);
            Kq(tag, $"  hộp 「{text}」 tiêu đề 「{box.Title}」 nút={string.Join("/", buttons)}");
            Shot($"{tag}_box{i}");
            var sayNo = no is not null && text.Contains(no);
            var clicked = sayNo
                ? MsgBoxWin32.ClickButton(box.Hwnd, "いいえ(&N)", "いいえ", "&No", "No")
                : MsgBoxWin32.ClickButton(box.Hwnd, "はい(&Y)", "はい", "&Yes", "Yes", "OK");
            Kq(tag, $"  bấm {(sayNo ? "いいえ" : "はい/OK")} = {clicked}");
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
        Kq(tag, $"  combo {id} có: {string.Join(" / ", items.Select(i => $"「{i.Name}」"))}");
        var item = items.FirstOrDefault(i => pick(i.Name ?? ""));
        if (item is null) { cb.Collapse(); Kq(tag, $"  combo {id}: không có mục phù hợp"); return; }
        // Mouse click like a user: UIA Select() sends CB_SETCURSEL, which changes SelectedValue WITHOUT
        // raising SelectedValueChanged, so frm210002 never re-enables F3/F5/F6 (run 2, 2026-11-25).
        item.Click();
        Thread.Sleep(300);
        try { if (cb.ExpandCollapseState == ExpandCollapseState.Expanded) cb.Collapse(); } catch { /* đã đóng */ }
        Keyboard.Press(VirtualKeyShort.TAB);
        Thread.Sleep(400);
        Kq(tag, $"  combo {id} → 「{Val(scope, id)}」");
    }

    private void Snapshot(string tag, AutomationElement form)
    {
        Kq(tag, $"  処方ID=[{Val(form, "txtPrescriptionID")}] 引換番号=[{Val(form, "txtAccessCode")}] " +
                $"発行形態=[{Val(form, "cboIssueType")}] 残薬=[{Val(form, "cboRemainDrugConfirm")}] 保険医=[{Val(form, "cboDr")}]");
        Kq(tag, $"  phím: {Keys(form)}");
    }

    /// <summary>Cửa sổ Edge của trang adapter giả và trình xem PDF F5 mở ra.</summary>
    private void CloseSimWindows()
    {
        try
        {
            foreach (var w in App.Automation.GetDesktop().FindAllChildren())
            {
                var name = Uia.NameOf(w);
                if (!name.Contains("EPS SIM") && !name.Contains("EPSsiPIR06res")) continue;
                try { w.AsWindow().Close(); Kq("~", $"  đóng cửa sổ 「{name}」"); } catch { /* ignore */ }
            }
        }
        catch { /* ignore */ }
    }

    private void Pharmacy(string tag, string action)
    {
        var psi = new ProcessStartInfo("powershell.exe",
            $"-NoProfile -ExecutionPolicy Bypass -File \"{PharmacyScript}\" -Id {_rxId} -Action {action}")
        { RedirectStandardOutput = true, RedirectStandardError = true, UseShellExecute = false, CreateNoWindow = true };
        using var p = Process.Start(psi)!;
        var output = (p.StandardOutput.ReadToEnd() + p.StandardError.ReadToEnd()).Trim();
        p.WaitForExit(30_000);
        Kq(tag, $"  nhà thuốc giả {action}: {output}");
    }

    private AutomationElement? OpenRx()
    {
        try { AppNavigator.OpenTreatmentEntry(App, Settings); }
        catch (Exception e) { Kq("1", $"OpenTreatmentEntry: {e.GetType().Name}: {e.Message} — đo tiếp"); }
        Chain("1", firstWait: 8, no: "算定しますか");
        return ReopenRx("1");
    }

    /// <summary>Shift+F5 on 診療入力 → frm210002 → tab 院外 (web: openOutHospital).</summary>
    private AutomationElement? ReopenRx(string tag)
    {
        var entry = Waits.TryFor(() => App.Window("frm203002"), TimeSpan.FromSeconds(30));
        if (entry is null) { Kq(tag, "không thấy frm203002"); Shot($"{tag}_no-entry"); return null; }

        Uia.ForceForeground(entry.Properties.NativeWindowHandle.ValueOrDefault);
        Waits.Step();
        using (Keyboard.Pressing(VirtualKeyShort.SHIFT))
        {
            Thread.Sleep(400);
            Keyboard.Press(VirtualKeyShort.F5);
            Thread.Sleep(200);
        }
        var rx = Waits.TryFor(() => FindForm("frm210002"), TimeSpan.FromSeconds(30));
        if (rx is null) { Chain(tag, firstWait: 3); Kq(tag, "Shift+F5 → frm210002 KHÔNG mở"); Shot($"{tag}_no-rx"); return null; }
        Waits.Step(); Waits.Step();

        var tab = rx.FindAllDescendants(cf => cf.ByControlType(ControlType.TabItem))
            .FirstOrDefault(t => Uia.NameOf(t) is var n && n.Contains('外') && n.Contains('処'));
        Kq(tag, "tab có: " + string.Join(" / ", rx.FindAllDescendants(cf => cf.ByControlType(ControlType.TabItem)).Select(t => $"「{Uia.NameOf(t)}」")));
        if (tab is null) { Kq(tag, "không thấy tab 院外処方"); return rx; }
        try { tab.Patterns.SelectionItem.Pattern.Select(); } catch { Uia.MouseClick(tab); }
        Thread.Sleep(1500);
        Shot($"{tag}_out-tab");
        File.WriteAllText(Path.Combine(ArtifactDir(), "frm210002.uia.txt"), Uia.DumpTree(rx, 14, 120));
        return rx;
    }

    private void DrugRows(string tag, AutomationElement rx)
    {
        var grid = Visible(rx, "dgvView");
        if (grid is null) { Kq(tag, "  lưới 薬剤: không thấy"); return; }
        var rows = new WinFormsGrid(grid).Rows(20).Where(r => !r.IsEmpty && r.At(0) != "剤形").ToList();
        Kq(tag, $"  lưới 薬剤: {rows.Count} dòng");
        foreach (var r in rows) Kq(tag, $"    {r}");
    }

    // ═════════════════════════════════════════════════════════════════════════
    // Probe
    // ═════════════════════════════════════════════════════════════════════════

    /// <summary>F10 戻る (button click — a sent F10 key enters the menu mode of 診療入力).</summary>
    private void CloseRx(string tag)
    {
        var rx = FindForm("frm210002");
        if (rx is null) return;
        var f10 = Uia.ById(rx, "btnF10");
        if (f10 is not null) Uia.MouseClick(f10);
        Chain(tag, firstWait: 4, no: "保存");
        Kq(tag, $"  đóng frm210002 → {(Waits.TryFor(() => FindForm("frm210002") is null ? (object)true : null, TimeSpan.FromSeconds(15)) is not null ? "đã đóng" : "VẪN MỞ")}");
    }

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

        Step("P1", "mở 診療入力 → Shift+F5 → tab 院外処方", () =>
        {
            rx = OpenRx();
            if (rx is null) return;
            DrugRows("P1", rx);
            Snapshot("P1", rx);
        });
        if (rx is null) { Kq("END", "dừng: không mở được 処方"); return; }

        Step("P2", "発行形態=紙, 残薬 trống → F4", () =>
        {
            PickCombo("P2", rx!, "cboIssueType", n => n.Contains("紙"));
            Kq("P2", $"  bấm F4 = {PressKey(rx!, 4)}");
            Chain("P2");
            Snapshot("P2", rx!);
            LogRxInf("P2");
        });

        Step("P3", "chọn 残薬 → F4", () =>
        {
            PickCombo("P3", rx!, "cboRemainDrugConfirm", n => n.Trim().Length > 0);
            Kq("P3", $"  bấm F4 = {PressKey(rx!, 4)}");
            Chain("P3");
            Snapshot("P3", rx!);
            LogRxInf("P3");
            _rxId = Val(rx!, "txtPrescriptionID");
        });

        Step("P4", "click ≪処方ID≫ (PIR12)", () =>
        {
            var lbl = Visible(rx!, "lblRxId");
            Kq("P4", $"  lblRxId 「{(lbl is null ? "không thấy" : Uia.NameOf(lbl))}」 enabled={lbl?.IsEnabled}");
            if (lbl is not null) Uia.MouseClick(lbl);
            Chain("P4", firstWait: 20);
            Snapshot("P4", rx!);
        });

        void Dispensing(string tag)
        {
            Kq(tag, $"  bấm F11 = {PressKey(rx!, 11)}");
            var dlg = Waits.TryFor(() => FindForm("frm210004"), TimeSpan.FromSeconds(75));
            if (dlg is null) { Chain(tag, firstWait: 3); Kq(tag, "  frm210004 KHÔNG mở"); return; }
            Thread.Sleep(1000);
            Shot($"{tag}_frm210004");
            Kq(tag, $"  電子処方箋管理サービス状況=[{Val(dlg, "txtPrescriptionStatus")}] 受付薬局=[{Val(dlg, "txtReceptionPharmacyName")}] " +
                    $"薬局名称=[{Val(dlg, "txtPharmacyName")}] 薬剤師=[{Val(dlg, "txtPharmacistName")}] 伝達=[{Val(dlg, "txtMessage")}]");
            foreach (var g in dlg.FindAllDescendants(cf => cf.ByControlType(ControlType.DataGrid).Or(cf.ByControlType(ControlType.Table))))
            {
                var rows = new WinFormsGrid(g).Rows(10).Where(r => !r.IsEmpty).ToList();
                Kq(tag, $"  lưới {Uia.AutomationIdOf(g)}: {rows.Count} dòng");
                foreach (var r in rows.Take(5)) Kq(tag, $"    {r}");
            }
            var f10 = Uia.ById(dlg, "btnF10");
            if (f10 is not null) Uia.MouseClick(f10);
            Chain(tag, firstWait: 3);
            Kq(tag, $"  đóng frm210004 → {(Waits.TryFor(() => FindForm("frm210004") is null ? (object)true : null, TimeSpan.FromSeconds(10)) is not null ? "đã đóng" : "VẪN MỞ")}");
        }

        Step("P5", "F11 trước khi nhà thuốc nhận đơn", () => Dispensing("P5"));

        Step("P6", "nhà thuốc nhận + cấp phát → F11", () =>
        {
            Pharmacy("P6", "accept");
            Pharmacy("P6", "dispense");
            Dispensing("P6");
            LogRxInf("P6");
        });

        Step("P7", "F7 sau khi đã cấp phát", () =>
        {
            Kq("P7", $"  bấm F7 = {PressKey(rx!, 7)}");
            Chain("P7");
            Snapshot("P7", rx!);
        });

        Step("P8", "F8 sau khi đã cấp phát", () =>
        {
            Kq("P8", $"  bấm F8 = {PressKey(rx!, 8)}");
            Chain("P8");
            Snapshot("P8", rx!);
            LogRxInf("P8");
        });

        Step("E0", "đóng 処方 rồi Shift+F5 lại (web: openOutHospital trước ca điện tử)", () =>
        {
            CloseRx("E0");
            var again = ReopenRx("E0");
            if (again is not null) rx = again;
            DrugRows("E0", rx!);
            Snapshot("E0", rx!);
        });

        Step("E1", "発行形態=電子 + 残薬, chưa có token → F4", () =>
        {
            PickCombo("E1", rx!, "cboIssueType", n => n.Contains("電子"));
            Snapshot("E1", rx!);
            Kq("E1", $"  bấm F4 = {PressKey(rx!, 4)}");
            Chain("E1");
            Snapshot("E1", rx!);
        });

        AutomationElement? Sign(string tag)
        {
            Kq(tag, $"  bấm F3 = {PressKey(rx!, 3)}");
            var dlg = Waits.TryFor(() => FindForm("frm210008"), TimeSpan.FromSeconds(20));
            if (dlg is null) { Chain(tag, firstWait: 3); Kq(tag, "  frm210008 KHÔNG mở"); return null; }
            Thread.Sleep(1500);
            Shot($"{tag}_frm210008");
            return dlg;
        }
        string SignState(AutomationElement d) =>
            $"状態=[{Val(d, "cboLoginStatus")}] 有効期限=[{Val(d, "txtExpiredTime")}] トークン=[{(Val(d, "txtToken") is var t && t.Length > 24 ? t[..24] + "…" : t)}] 保険医=[{Val(d, "cboDr")}]";

        Step("E2", "F3 電子署名: F9 chưa login → F1 → F1 lại (いいえ) → F9", () =>
        {
            var d = Sign("E2");
            if (d is null) return;
            Kq("E2", "  lúc mở: " + SignState(d));
            Kq("E2", $"  F9 = {PressKey(d, 9)}"); Chain("E2", firstWait: 8);
            Kq("E2", $"  F1 = {PressKey(d, 1)}"); Chain("E2", firstWait: 15);
            Thread.Sleep(2000); CloseSimWindows();
            Kq("E2", "  sau F1: " + SignState(d));
            var token = Val(d, "txtToken");
            Kq("E2", $"  F1 lại = {PressKey(d, 1)}"); Chain("E2", firstWait: 8, no: "再取得");
            Thread.Sleep(1500); CloseSimWindows();
            Kq("E2", $"  sau いいえ: token {(Val(d, "txtToken") == token ? "GIỮ NGUYÊN" : "ĐỔI")} · " + SignState(d));
            Kq("E2", $"  F9 = {PressKey(d, 9)}"); Chain("E2", firstWait: 8);
            Kq("E2", $"  frm210008 {(Waits.TryFor(() => FindForm("frm210008") is null ? (object)true : null, TimeSpan.FromSeconds(10)) is not null ? "đã đóng" : "VẪN MỞ")}");
            Rows("SELECT id, iinmst2_user_no, expires_at, expired FROM TOKENS WHERE id > @m", ("@m", _tokenMaxId))
                .ForEach(r => Kq("E2", "  TOKENS mới " + r));
        });

        Step("E3", "F4 電子", () =>
        {
            PickCombo("E3", rx!, "cboRemainDrugConfirm", n => n.Trim().Length > 0);
            Kq("E3", $"  bấm F4 = {PressKey(rx!, 4)}");
            Chain("E3");
            Snapshot("E3", rx!);
            LogRxInf("E3");
            _rxId = Val(rx!, "txtPrescriptionID");
        });

        Step("E4", "F5 引換券取得", () =>
        {
            Kq("E4", $"  bấm F5 = {PressKey(rx!, 5)}");
            Chain("E4");
            Thread.Sleep(3000);
            Kq("E4", "  cửa sổ ngoài app: " + string.Join(" / ", App.Automation.GetDesktop().FindAllChildren()
                .Select(Uia.NameOf).Where(n => n.Contains("EPSsiPIR06res") || n.EndsWith(".pdf"))));
            CloseSimWindows();
        });

        Step("E5", "F3 ログアウト → F7", () =>
        {
            var d = Sign("E5");
            if (d is not null)
            {
                Kq("E5", "  lúc mở: " + SignState(d));
                var logout = Uia.ById(d, "btnLogOut");
                if (logout is not null) Uia.MouseClick(logout);
                Chain("E5", firstWait: 15);
                Thread.Sleep(1500); CloseSimWindows();
                Kq("E5", "  sau ログアウト: " + SignState(d));
                var f10 = Uia.ById(d, "btnF10");
                Kq("E5", $"  btnF10 frm210008: {(f10 is null ? "không thấy" : $"「{Uia.NameOf(f10)}」 enabled={f10.IsEnabled}")}");
                if (f10 is not null) Uia.MouseClick(f10);
                Chain("E5", firstWait: 3);
                var closed = Waits.TryFor(() => FindForm("frm210008") is null ? (object)true : null, TimeSpan.FromSeconds(10)) is not null;
                Kq("E5", $"  frm210008 sau F10 → {(closed ? "đã đóng" : "VẪN MỞ")}");
                Shot("E5_after-f10");
                if (!closed) { Kq("E5", $"  thử F9 = {PressKey(d, 9)}"); Chain("E5", firstWait: 5); }
            }
            Kq("E5", $"  bấm F7 = {PressKey(rx!, 7)}");
            Chain("E5");
            Snapshot("E5", rx!);
        });

        Step("E6", "F8 đơn điện tử", () =>
        {
            Kq("E6", $"  bấm F8 = {PressKey(rx!, 8)}");
            Chain("E6");
            Snapshot("E6", rx!);
            LogRxInf("E6");
        });

        Kq("END", "xong");
    }
}
