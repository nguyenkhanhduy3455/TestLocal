/**
 * 診療入力 → Shift+F5 処方 → back: the on-open AutoSantei must NOT run again.
 *
 * WinForm F5 shows frm210002 modally (frm203002.cs:4418-4421): frm203002 is only hidden, and its
 * on-open AutoSantei runs the first time it is shown (ModCommon.menumode == 0). The web screen
 * remounts on the way back, so it used to ask 「〜を算定しますか？」 a second time.
 *
 *   R0 Shift+F5 pressed as soon as the 初診 rows show, before カルテ記載選択 has opened: the screen
 *      drops it (WinForm runs AutoSantei + its showDialog on the UI thread, so no key reaches 診療入力
 *      until the picker holds the keyboard). Web used to ask 保存しますか and leave mid-run.
 *   R4 the same gap on the 日計 日 cell: typing a new day runs AutoSantei for it
 *      (frm203002.cs:5340-5348); Shift+F5 pressed as its 再診 rows show is dropped as well.
 *   R1 開いて Yes → 初診 rows; Shift+F5, 保存しますか → いいえ (discard); F10 back → no prompt
 *   R2 開いて Yes → 初診 rows; Shift+F5, 保存しますか → はい (save); F10 back → no prompt, rows kept
 *   R3 処方箋 (paper, RXScreenUse off): F5 CLOSES frm203002 (frm203002.cs:4536-4544) and frm503002 F10
 *      opens a new one (frm503002.cs:253-264), so its load asks again while the day is still empty.
 *      FlaUI RxReturnAutoSanteiProbeTests (2026-11-25) measured both: 処方 → no prompt; 処方箋 with
 *      the day left empty → 「歯科初診料を算定しますか?」 again.
 *
 * Data: one self-built patient (990000+) with no history, so opening today in 初/再診入力 mode asks
 * 初診. R2 saves, so it needs TEST_ALLOW_SAVE=1; afterAll drops the patient and its rx rows.
 *
 *   TEST_DB=1 TEST_ALLOW_SAVE=1 npx playwright test tests/prescriptions/prescription-return-no-autosantei.spec.ts
 */
import { type Page } from "@playwright/test";

import {
  SEED_PAT_NO_BASE,
  dbEnabled,
  seedTestPatient,
  seedTreatmentRows,
  withDb,
} from "../_shared/db";
import { TODAY_ISO, allowSave, trtDt } from "../_shared/env";
import { expect, releaseSharedPage, test } from "../_shared/session";
import { dropTestPatient } from "../_shared/test-patient";

test.skip(!dbEnabled, "Cần TEST_DB=1 để seed bệnh nhân test");

test.describe.configure({ mode: "serial", timeout: 300_000 });

const PAT_NO = SEED_PAT_NO_BASE + 223;
const TRT_DT = trtDt(TODAY_ISO);
const SANTEI_CONFIRM = /を算定しますか？/;
const SYOSIN_ROW = /初診料/;

const fkey = (page: Page, key: string) => page.locator(`[data-fkey="${key}"]`);
const santeiDialog = (page: Page) =>
  page
    .locator('[role="dialog"],[role="alertdialog"]')
    .filter({ hasText: SANTEI_CONFIRM });
const saveDialog = (page: Page) =>
  page
    .locator('[role="dialog"],[role="alertdialog"]')
    .filter({ hasText: "保存しますか" });

let rxScreenUse = true;

/** GET /tenant/settings answers `inp.rxScreenUse` with whatever `rxScreenUse` holds at that moment. */
async function routeRxScreenUse(page: Page) {
  await page.route(/\/api\/tenant\/settings(\?|$)/, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const res = await route.fetch();
    const json = (await res.json()) as {
      data?: { values?: Record<string, unknown> };
    };
    if (json.data?.values) json.data.values["inp.rxScreenUse"] = rxScreenUse;
    await route.fulfill({ response: res, json });
  });
}

test.describe("処方 から戻っても自動算定を再実行しない", () => {
  let page: Page;

  /** Opens 診療入力 today (初/再診入力) and answers Yes to the 初診 prompt of the on-open AutoSantei. */
  async function openAndBillSyosin() {
    // The Vite dev server now and then drops a lazy module (here cmt-auto-picker-dialog.tsx) and the
    // screen falls to its error page — reopen, as openTreatmentEntry does for the grid.
    for (let attempt = 1; ; attempt++) {
      try {
        await billSyosinOnce();
        return;
      } catch (e) {
        const viteDrop = await page
          .getByText("Failed to fetch dynamically imported module")
          .isVisible();
        // Same dev-server hiccup, other face: the page never renders and stays white.
        const blank = (await page.locator("[data-fkey]").count()) === 0;
        if (!(viteDrop || blank) || attempt === 3) throw e;
        console.log(
          `openAndBillSyosin: lần ${attempt} Vite ${viteDrop ? "nhả hụt module" : "để trang trắng"} — mở lại`,
        );
      }
    }
  }

  async function billSyosinOnce() {
    await page.goto(`/treatments/${PAT_NO}?trtDt=${TRT_DT}`, {
      waitUntil: "domcontentloaded",
    });
    await expect(santeiDialog(page)).toBeVisible({ timeout: 60_000 });
    await santeiDialog(page)
      .getByRole("button", { name: /^(はい|Yes)$/ })
      .click();
    await expect(
      page
        .locator('[data-grid-cell$="|2"]')
        .filter({ hasText: SYOSIN_ROW })
        .first(),
    ).toBeVisible({
      timeout: 30_000,
    });
    // 歯科初診料 has several CMTAUTO karte comments, so the pick opens カルテ記載選択 (frm203012);
    // leave it with F10 戻る (no comment) before anything else is pressed.
    const cmtPicker = page
      .getByRole("dialog")
      .filter({ hasText: "カルテ記載選択" });
    await cmtPicker
      .waitFor({ state: "visible", timeout: 10_000 })
      .catch(() => {});
    if (await cmtPicker.isVisible()) {
      await cmtPicker.locator('[data-fkey="F10"]').click();
      await expect(cmtPicker).toBeHidden();
    }
    await expect(page.getByText(/【日計/).first()).toBeVisible({
      timeout: 10_000,
    });
  }

  /**
   * Shift+F5 from the 日計 row, then F10 back to the same 診療入力 entry. `save`: the answer to
   * 保存しますか (処方箋 paper), or `none` when the screen must leave without asking (処方 electronic,
   * frm203002 only hides).
   */
  async function roundTripRx(
    save: "yes" | "no" | "none",
    onRx?: () => Promise<void>,
  ) {
    await page
      .getByText(/【日計/)
      .first()
      .click();
    const onRxUrl = new RegExp(`/prescriptions/${PAT_NO}`);
    // The screen drops F-keys until the on-open AutoSantei has settled (R0), so press again
    // until it answers, as an operator would.
    await expect(async () => {
      if ((await saveDialog(page).count()) === 0 && !onRxUrl.test(page.url()))
        await page.keyboard.press("Shift+F5");
      if (save === "none")
        await expect(page).toHaveURL(onRxUrl, { timeout: 3_000 });
      else await expect(saveDialog(page)).toBeVisible({ timeout: 3_000 });
    }).toPass({ timeout: 30_000 });
    if (save === "none") {
      expect(
        await saveDialog(page).count(),
        "処方 (điện tử): Shift+F5 không được hỏi 保存しますか",
      ).toBe(0);
    } else {
      await saveDialog(page)
        .getByRole("button", {
          name: save === "yes" ? /^(はい|Yes)$/ : /^(いいえ|No)$/,
        })
        .click();
    }
    await expect(page).toHaveURL(new RegExp(`/prescriptions/${PAT_NO}`), {
      timeout: 30_000,
    });
    await expect(fkey(page, "F10")).toBeVisible({ timeout: 30_000 });
    // F10 is on the strip before the screen has built its 処方 tabs; a click then is lost.
    if (rxScreenUse)
      await expect(page.getByRole("tab", { name: "院外処方" })).toBeVisible({
        timeout: 30_000,
      });
    else
      await expect(page.getByText("選択済み薬剤名")).toBeVisible({
        timeout: 30_000,
      });
    await page.waitForLoadState("networkidle");
    await onRx?.();
    await fkey(page, "F10").click();
    await expect(page).toHaveURL(new RegExp(`/treatments/${PAT_NO}`), {
      timeout: 30_000,
    });
    // The 日計 row, not a 療法 cell: a discarded day comes back as an empty grid (no |2 cell).
    await expect(page.getByText(/【日計/).first()).toBeVisible({
      timeout: 60_000,
    });
    await page.waitForLoadState("networkidle");
  }

  /** The prompt is async (AutoSantei fetch → dialog): give it time to show before saying it did not. */
  async function expectNoSanteiPrompt(step: string) {
    await page.waitForTimeout(3_000);
    expect(
      await santeiDialog(page).count(),
      `${step}: 「〜を算定しますか？」 lại bật khi quay về từ 処方`,
    ).toBe(0);
  }

  test.beforeAll(async ({ authedPage }) => {
    page = authedPage;
    await routeRxScreenUse(page);
    await seedTestPatient({ patNo: PAT_NO });
  });

  test.afterAll(async () => {
    await withDb(async (c) => {
      for (const t of ["rx_detail", "rx_usage"]) {
        await c.query(
          `DELETE FROM ${t} WHERE rx_inf_id IN (SELECT id FROM rx_inf WHERE pat_no = $1)`,
          [PAT_NO],
        );
        await c.query(
          `DELETE FROM ${t}_deleted WHERE rx_inf_id IN (SELECT id FROM rx_inf_deleted WHERE pat_no = $1)`,
          [PAT_NO],
        );
      }
      await c.query("DELETE FROM rx_inf WHERE pat_no = $1", [PAT_NO]);
      await c.query("DELETE FROM rx_inf_deleted WHERE pat_no = $1", [PAT_NO]);
    }).catch(() => {});
    await dropTestPatient(PAT_NO).catch(() => {});
    await releaseSharedPage(page);
  });

  test("R0: Shift+F5 trong lúc auto santei lúc mở màn chưa xong → bị bỏ, không rời màn", async () => {
    await page.goto(`/treatments/${PAT_NO}?trtDt=${TRT_DT}`, {
      waitUntil: "domcontentloaded",
    });
    await expect(santeiDialog(page)).toBeVisible({ timeout: 60_000 });
    await santeiDialog(page)
      .getByRole("button", { name: /^(はい|Yes)$/ })
      .click();
    await expect(
      page
        .locator('[data-grid-cell$="|2"]')
        .filter({ hasText: SYOSIN_ROW })
        .first(),
    ).toBeVisible({
      timeout: 30_000,
    });
    const cmtPicker = page
      .getByRole("dialog")
      .filter({ hasText: "カルテ記載選択" });
    expect(
      await cmtPicker.count(),
      "R0 cần bấm TRƯỚC khi カルテ記載選択 mở",
    ).toBe(0);
    await page.keyboard.press("Shift+F5");

    await expect(cmtPicker).toBeVisible({ timeout: 30_000 });
    expect(
      await saveDialog(page).count(),
      "R0: Shift+F5 lọt vào màn khi auto santei chưa xong",
    ).toBe(0);
    await expect(page).toHaveURL(new RegExp(`/treatments/${PAT_NO}`));
    await cmtPicker.locator('[data-fkey="F10"]').click();
    await expect(cmtPicker).toBeHidden();
  });

  const syosinRows = () =>
    page.locator('[data-grid-cell$="|2"]').filter({ hasText: SYOSIN_ROW });
  const savedRowsOfDay = async () =>
    (
      await withDb((c) =>
        c.query(
          "SELECT 1 FROM trn_trn WHERE pat_no = $1 AND trt_dt = $2::date",
          [PAT_NO, TRT_DT],
        ),
      )
    ).rowCount ?? 0;

  test("R1: 処方 điện tử — Shift+F5 không hỏi lưu; F10 quay về: dòng 初診 chưa lưu còn nguyên, không hỏi 初診 lại", async () => {
    await withDb((c) =>
      c.query("DELETE FROM trn_trn WHERE pat_no = $1", [PAT_NO]),
    );
    await openAndBillSyosin();
    await roundTripRx("none", async () => {
      expect(
        await savedRowsOfDay(),
        "R1: không có 部位 thì WinForm không lưu gì khi sang 処方",
      ).toBe(0);
    });
    await expectNoSanteiPrompt("R1");
    await expect(
      syosinRows().first(),
      "R1: lưới chưa lưu phải còn khi quay về (frm203002 chỉ Hide)",
    ).toBeVisible();
    expect(await savedRowsOfDay()).toBe(0);
    // Still unsaved: leaving 診療入力 asks as usual.
    await fkey(page, "F10").click();
    await expect(saveDialog(page)).toBeVisible({ timeout: 10_000 });
    await saveDialog(page)
      .getByRole("button", { name: /^(キャンセル|Cancel)$/ })
      .click();
    await expect(saveDialog(page)).toBeHidden();
  });

  test("R2: 処方 điện tử, lượt khám có 部位 — Shift+F5 lưu không hỏi (SaveChangesWithoutQuestion)", async () => {
    test.skip(
      !allowSave,
      "Cần TEST_ALLOW_SAVE=1: Shift+F5 lưu 診療入力 của bệnh nhân seed",
    );
    await withDb((c) =>
      c.query("DELETE FROM trn_trn WHERE pat_no = $1", [PAT_NO]),
    );
    // A 部位病名行 and a 処置 under it; deleting the 処置 leaves the visit unsaved with its 部位.
    await seedTreatmentRows(PAT_NO, TRT_DT, [
      {
        trtCd: 0,
        trtSb: 0,
        trtPt: 0,
        trtCnt: 0,
        dspTrt: "",
        bui: [1],
        dspBui: "全顎",
        disCd: [103],
        disSb: [0],
        dspDis: "R2部位",
      },
      { trtCd: 110, trtSb: 0, trtPt: 59, trtCnt: 1, dspTrt: "歯科再診料" },
    ]);
    expect(await savedRowsOfDay()).toBe(2);
    await page.goto(`/treatments/${PAT_NO}?trtDt=${TRT_DT}`, {
      waitUntil: "domcontentloaded",
    });
    const saiRow = page
      .locator('[data-grid-cell$="|2"]')
      .filter({ hasText: "歯科再診料" });
    await expect(saiRow).toBeVisible({ timeout: 60_000 });
    await page.waitForLoadState("networkidle");
    await saiRow.click();
    await saiRow.click({ button: "right" });
    await page
      .getByRole("menu")
      .getByRole("button", { name: "行削除" })
      .click();
    await expect(saiRow).toHaveCount(0, { timeout: 10_000 });

    await roundTripRx("none", async () => {
      expect(
        await savedRowsOfDay(),
        "R2: lượt khám có 部位 → phải lưu lặng lẽ (SaveChangesWithoutQuestion) trước khi sang 処方",
      ).toBe(1);
    });
    await expectNoSanteiPrompt("R2");
    await expect(saiRow).toHaveCount(0);
    await expect(page.getByText("R2部位")).toBeVisible();
  });

  test("R3: 処方箋 (giấy), 保存しますか → いいえ, F10 quay về → HỎI LẠI 初診 như WinForm", async () => {
    rxScreenUse = false;
    // R2 saved the day: empty it again so opening asks 初診.
    await withDb((c) =>
      c.query("DELETE FROM trn_trn WHERE pat_no = $1", [PAT_NO]),
    );
    // A fresh document load so the settings query (and the F5 label) is read with the flag off.
    await openAndBillSyosin();
    await roundTripRx("no");
    await expect(
      santeiDialog(page),
      "R3: 処方箋 giấy mở lại 診療入力 mới — phải hỏi 初診 lại",
    ).toBeVisible({
      timeout: 30_000,
    });
    await santeiDialog(page)
      .getByRole("button", { name: /^(キャンセル|Cancel)$/ })
      .click();
    rxScreenUse = true;
  });

  test("R4: ô 日 của 日計 — Shift+F5 trong lúc auto santei ngày mới chưa xong → bị bỏ", async () => {
    rxScreenUse = true;
    const day1 = `${TRT_DT.slice(0, 8)}01`;
    await withDb((c) =>
      c.query("DELETE FROM trn_trn WHERE pat_no = $1", [PAT_NO]),
    );
    await seedTreatmentRows(PAT_NO, day1, [
      { trtCd: 110, trtSb: 0, trtPt: 59, trtCnt: 1, dspTrt: "歯科再診料" },
    ]);

    // The day has a saved row, so opening runs no AutoSantei.
    await page.goto(`/treatments/${PAT_NO}?trtDt=${day1}`, {
      waitUntil: "domcontentloaded",
    });
    await expect(page.getByText(/【日計/).first()).toBeVisible({
      timeout: 60_000,
    });
    await page.waitForLoadState("networkidle");
    const saiRows = page
      .locator('[data-grid-cell$="|2"]')
      .filter({ hasText: /再診料/ });
    const before = await saiRows.count();

    await page.locator('[data-footer-cell$=":footer-day"]').last().fill("2");
    await page.keyboard.press("Enter");
    await expect
      .poll(() => saiRows.count(), { timeout: 30_000 })
      .toBeGreaterThan(before);
    await page.keyboard.press("Shift+F5");

    // The run opens its own dialogs (摘要選択 of 歯科疾患管理料, カルテ記載選択): leave each with its F10
    // and watch for what only the Shift+F5 can bring — the leave gate or a route change.
    const runDialog = page
      .locator('[role="dialog"]')
      .filter({ hasText: /摘要選択|カルテ記載選択/ })
      .filter({ hasNotText: "保存しますか" });
    let sawLeave = false;
    const until = Date.now() + 10_000;
    while (Date.now() < until) {
      if (
        (await saveDialog(page).count()) > 0 ||
        !page.url().includes(`/treatments/${PAT_NO}`)
      ) {
        sawLeave = true;
        break;
      }
      const top = runDialog.last();
      if (await top.isVisible())
        await top
          .locator('[data-fkey="F10"]')
          .click()
          .catch(() => {});
      await page.waitForTimeout(300);
    }
    expect(
      sawLeave,
      "R4: Shift+F5 lọt vào màn khi auto santei của ngày mới chưa xong",
    ).toBe(false);
  });
});
