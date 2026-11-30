/**
 * 処方 (電子処方箋対応版, frm210002) — the parts ported after the first cut: ≪投薬料≫ seeded from the
 * day and handed back on F9, F1 剤形切替 with the kind tabs of each 処方 tab, the ≪処方箋≫ combos
 * from master (リフィル回数, read-only 処方ID), the 用法 使用期限切れ notice, opening from 精算
 * (W00100 / read-only), the opening tab, the 薬剤 name rebuilt from the 処方 on F9, the 電子処方箋
 * licence defaults, and E00005 on the patient picker.
 *
 * `inp.rxScreenUse` is switched on by rewriting GET /tenant/settings (no DB write).
 *
 * Data: one self-built patient (990000+) with, on a day of the PREVIOUS month, a 再診 row, one
 * 院内-only and one 院外-only drug, 処方料 (301/2) and 調剤料（内服・頓服）(302/0). The save tests
 * need TEST_ALLOW_SAVE=1; afterAll deletes the patient and every rx row (and its archive).
 */
import { type Page } from '@playwright/test'

import { captureBearer } from '../_shared/agent-linkage'
import { captureFixedUi } from '../_shared/capture'
import { SEED_PAT_NO_BASE, dbEnabled, seedTestPatient, seedTreatmentRows, withDb } from '../_shared/db'
import { openTreatmentEntry, ryoCells } from '../_shared/entry'
import { TODAY_ISO, allowSave, trtDt } from '../_shared/env'
import { clickDialog, topDialog } from '../_shared/msgtbl'
import { expect, releaseSharedPage, test } from '../_shared/session'
import { dropTestPatient } from '../_shared/test-patient'

test.skip(!dbEnabled, 'Cần TEST_DB=1 để seed bệnh nhân test')

test.describe.configure({ mode: 'serial', timeout: 300_000 })

const PAT_NO = SEED_PAT_NO_BASE + 213
const [Y, M] = trtDt(TODAY_ISO).split('-').map(Number) as [number, number]
const PREV_MONTH = M === 1 ? `${Y - 1}-12` : `${Y}-${String(M - 1).padStart(2, '0')}`
const TRT_DT = `${PREV_MONTH}-15`
/** Only the 院外 drug: the screen opens on 院外処方. */
const TRT_DT_OUT = `${PREV_MONTH}-16`
/** A 数量変更可 (f2 = 1) 院内 drug whose 分量 the F9 name test edits. */
const TRT_DT_QTY = `${PREV_MONTH}-17`

interface RxYaku {
    trtCd: number
    trtSb: number
    trtNm: string
    grp: number
    f2: number
    lines: { dgCd: string; dgNm: string; usageNm: string; usageExpired: boolean }[]
}
interface Drug {
    trtCd: number
    trtSb: number
    trtNm: string
    grp: number
    f2: number
    name: string
    usageNm: string
    usageExpired: boolean
}

const fkey = (page: Page, key: string) => page.locator(`[data-fkey="${key}"]`)
const tab = (page: Page, name: string) => page.getByRole('tab', { name, exact: true })
const box = (page: Page, name: string) => page.getByRole('checkbox', { name, exact: true })
/** The mst_trt version in force today (the screen reads the master as of the 診療日). */
const CURRENT_TRT_VER = `(SELECT version_id FROM mst_trt_ver
                           WHERE table_name LIKE 'MST_TRT%' AND start_date <= now() AND end_date >= now()
                           ORDER BY start_date DESC LIMIT 1)`

const KIND_TAB = { 1: '内服', 2: '頓服', 3: '外用' } as Record<number, string>

async function routeElectronicScreen(page: Page) {
    await page.route(/\/api\/tenant\/settings(\?|$)/, async (route) => {
        if (route.request().method() !== 'GET') return route.fallback()
        const res = await route.fetch()
        const json = (await res.json()) as { data?: { values?: Record<string, unknown> } }
        if (json.data?.values) {
            json.data.values['inp.rxScreenUse'] = true
            // The spec covers the unlicensed screen (the tenant default); tenant1 may have the
            // 電子処方箋 licences switched on, which changes 発行形態 and the EPS keys.
            json.data.values['oqs.licPrescription'] = false
            json.data.values['oqs.licPrescriptionInClinic'] = false
        }
        await route.fulfill({ response: res, json })
    })
}

async function listYaku(page: Page, bearer: string, grp: number, inHospital: boolean): Promise<Drug[]> {
    const q = `Grp=${grp}&TrtDt=${TODAY_ISO}&AppDt=${TRT_DT}&InHospital=${inHospital}`
    const res = await page.request.get(`/api/tenant/syoho/rx-yaku?${q}`, { headers: { Authorization: bearer } })
    expect(res.ok(), `rx-yaku lỗi ${res.status()}`).toBe(true)
    const body = (await res.json()) as { data: RxYaku[] }
    return body.data
        .filter((y) => y.lines.length > 0 && y.lines[0]!.dgNm.trim() !== '')
        .map((y) => ({
            trtCd: y.trtCd,
            trtSb: y.trtSb,
            trtNm: y.trtNm,
            grp: y.grp,
            f2: y.f2,
            name: y.lines[0]!.dgNm,
            usageNm: y.lines[0]!.usageNm,
            usageExpired: y.lines[0]!.usageExpired,
        }))
}

const dayRows = () =>
    withDb(async (c) => {
        const r = await c.query<{ trt_cd: number; trt_sb: number }>(
            'SELECT trt_cd, trt_sb FROM trn_trn WHERE pat_no = $1 AND trt_dt = $2 ORDER BY trt_cd, trt_sb',
            [PAT_NO, TRT_DT],
        )
        return r.rows.map((x) => `${x.trt_cd}-${x.trt_sb}`)
    })

/**
 * Shift+F5 on 診療入力 with the cursor on a row of `day` — the grid lists the whole month, so the
 * row is found through its 日 cell (shown on the day's first row).
 */
async function openRxScreen(page: Page, day = TRT_DT) {
    await openTreatmentEntry(page, String(PAT_NO), day)
    await expect(ryoCells(page).first()).toBeVisible({ timeout: 60_000 })
    const dayNo = String(Number(day.slice(8, 10)))
    const keys = await page.locator('[data-grid-cell$="|0"]').evaluateAll((els) =>
        els.map((e) => ({
            key: (e.getAttribute('data-grid-cell') ?? '').replace(/\|\d+$/, ''),
            text: (e.textContent ?? '').trim(),
        })),
    )
    const row = keys.find((k) => k.text === dayNo)
    expect(row, `không thấy dòng ngày ${dayNo}`).toBeDefined()
    await page.locator(`[data-grid-cell="${row!.key}|2"]`).click()
    await page.keyboard.press('Shift+F5')
    await expect(page).toHaveURL(new RegExp(`/prescriptions/${PAT_NO}\\?trtDt=${day}`))
    await expect(tab(page, '院内処方')).toBeVisible({ timeout: 60_000 })
}

/** `timeout` covers a full page load (page.goto re-boots the app before the alert can show). */
async function expectAlert(page: Page, text: string, timeout = 5_000) {
    await expect(topDialog(page)).toContainText(text, { timeout })
    await clickDialog(page, 'accept')
    await expect(topDialog(page)).toBeHidden()
}

test.describe('処方 (電子) — phần port bổ sung', () => {
    let page: Page
    let inDrug: Drug
    let outDrug: Drug
    /** A 院内 drug whose first line's 用法 is not valid on the day, when the master has one. */
    let expiredDrug: Drug | undefined
    /**
     * A 院内-only drug the spec makes 数量変更可 (mst_trt.f2 = 1) for the F9 name test — the dev
     * master has none — and puts back afterwards.
     */
    let qtyDrug: Drug | undefined
    let qtyDrugF2: number | undefined

    test.beforeAll(async ({ authedPage }) => {
        page = authedPage
        await routeElectronicScreen(page)

        const bearer = await captureBearer(page)
        const [inList, outList] = [await listYaku(page, bearer, 1, true), await listYaku(page, bearer, 1, false)]
        const inOnly = inList.find((a) => !outList.some((b) => b.trtCd === a.trtCd && b.trtSb === a.trtSb))
        const outOnly = outList.find((b) => !inList.some((a) => a.trtCd === b.trtCd && a.trtSb === b.trtSb))
        test.skip(!inOnly || !outOnly, 'master 処方 không có thuốc chỉ-院内 và thuốc chỉ-院外')
        inDrug = inOnly!
        outDrug = outOnly!
        for (const grp of [1, 2, 3]) {
            expiredDrug ??= (await listYaku(page, bearer, grp, true)).find(
                (d) => d.usageExpired && d.trtCd !== inDrug.trtCd,
            )
        }
        qtyDrug = inList.find(
            (a) =>
                a.trtCd !== inDrug.trtCd &&
                !a.usageExpired &&
                !outList.some((b) => b.trtCd === a.trtCd && b.trtSb === a.trtSb),
        )
        if (qtyDrug) {
            qtyDrugF2 = qtyDrug.f2
            await withDb((c) =>
                c.query(`UPDATE mst_trt SET f2 = 1 WHERE trt_cd = $1 AND trt_sb = $2 AND version_id = ${CURRENT_TRT_VER}`, [
                    qtyDrug!.trtCd,
                    qtyDrug!.trtSb,
                ]),
            )
        }

        await seedTestPatient({ patNo: PAT_NO })
        await withDb((c) =>
            c.query(
                `UPDATE person
                    SET att_dr = (SELECT att_dr FROM person WHERE att_dr > 0
                                  GROUP BY att_dr ORDER BY count(*) DESC LIMIT 1)
                  WHERE pat_no = $1`,
                [PAT_NO],
            ),
        )
        await seedTreatmentRows(PAT_NO, TRT_DT, [
            { trtCd: 110, trtSb: 0, trtPt: 59, trtCnt: 1, dspTrt: '歯科再診料' },
            { trtCd: inDrug.trtCd, trtSb: inDrug.trtSb, trtPt: 0, trtCnt: 3, dspTrt: inDrug.name },
            { trtCd: outDrug.trtCd, trtSb: outDrug.trtSb, trtPt: 0, trtCnt: 5, dspTrt: outDrug.name },
            { trtCd: 301, trtSb: 2, trtPt: 42, trtCnt: 1, dspTrt: '処方料' },
            { trtCd: 302, trtSb: 0, trtPt: 11, trtCnt: 1, dspTrt: '調剤料(内･屯)' },
        ])
        await seedTreatmentRows(PAT_NO, TRT_DT_OUT, [
            { trtCd: 110, trtSb: 0, trtPt: 59, trtCnt: 1, dspTrt: '歯科再診料' },
            { trtCd: outDrug.trtCd, trtSb: outDrug.trtSb, trtPt: 0, trtCnt: 5, dspTrt: outDrug.name },
        ])
        if (qtyDrug) {
            await seedTreatmentRows(PAT_NO, TRT_DT_QTY, [
                { trtCd: 110, trtSb: 0, trtPt: 59, trtCnt: 1, dspTrt: '歯科再診料' },
                { trtCd: qtyDrug.trtCd, trtSb: qtyDrug.trtSb, trtPt: 0, trtCnt: 3, dspTrt: qtyDrug.name },
            ])
        }
    })

    test.afterAll(async () => {
        if (qtyDrug && qtyDrugF2 !== undefined) {
            await withDb((c) =>
                c.query(`UPDATE mst_trt SET f2 = $3 WHERE trt_cd = $1 AND trt_sb = $2 AND version_id = ${CURRENT_TRT_VER}`, [
                    qtyDrug!.trtCd,
                    qtyDrug!.trtSb,
                    qtyDrugF2,
                ]),
            ).catch(() => {})
        }
        await withDb(async (c) => {
            for (const t of ['rx_detail', 'rx_usage']) {
                await c.query(`DELETE FROM ${t} WHERE rx_inf_id IN (SELECT id FROM rx_inf WHERE pat_no = $1)`, [PAT_NO])
                await c.query(
                    `DELETE FROM ${t}_deleted WHERE rx_inf_id IN (SELECT id FROM rx_inf_deleted WHERE pat_no = $1)`,
                    [PAT_NO],
                )
            }
            await c.query('DELETE FROM rx_inf WHERE pat_no = $1', [PAT_NO])
            await c.query('DELETE FROM rx_inf_deleted WHERE pat_no = $1', [PAT_NO])
        }).catch(() => {})
        await dropTestPatient(PAT_NO).catch(() => {})
        await releaseSharedPage(page)
    })

    test('≪投薬料≫ tick theo dòng 投薬料 của ngày; 院外 có 処方せん料; tab 処置 không có panel', async () => {
        await openRxScreen(page)

        await expect(page.getByText('≪投薬料≫')).toBeVisible()
        await expect(box(page, '処方料')).toBeChecked()
        await expect(box(page, '調剤料（内服・頓服）')).toBeChecked()
        await expect(box(page, '調剤料（外用）')).not.toBeChecked()
        await expect(box(page, '手帳記載加算')).not.toBeChecked()
        await captureFixedUi(page, 'rx-electronic-med-fee-dispensing')

        await tab(page, '院外処方').click()
        await expect(box(page, '処方せん料')).toBeVisible()

        await tab(page, '処置・手術・麻酔用').click()
        await expect(page.getByText('≪投薬料≫')).toHaveCount(0)
    })

    test('F1 剤形切替 xoay vòng tab 剤形; mỗi tab 処方 có bộ tab 剤形 riêng', async () => {
        await openRxScreen(page)

        // 院内処方: 内服 / 頓服 / 外用 / パック — no その他.
        for (const name of ['内服', '頓服', '外用', 'パック']) await expect(tab(page, name)).toBeVisible()
        await expect(tab(page, 'その他')).toHaveCount(0)
        await expect(tab(page, '内服')).toHaveAttribute('aria-selected', 'true')
        await fkey(page, 'F1').click()
        await expect(tab(page, '頓服')).toHaveAttribute('aria-selected', 'true')
        for (let i = 0; i < 3; i++) await fkey(page, 'F1').click()
        await expect(tab(page, '内服')).toHaveAttribute('aria-selected', 'true')

        // 処置・手術・麻酔用: その他 / パック only.
        await tab(page, '処置・手術・麻酔用').click()
        await expect(tab(page, 'その他')).toBeVisible()
        await expect(tab(page, 'パック')).toBeVisible()
        await expect(tab(page, '内服')).toHaveCount(0)
    })

    test('≪処方箋≫ 院外: 発行形態 từ master, リフィル回数 2/3, 処方ID chỉ đọc', async () => {
        await openRxScreen(page)
        await tab(page, '院外処方').click()

        // No 電子処方箋 licence on the tenant (oqs.licPrescription defaults to false): 発行形態 starts on
        // 紙 and the EPS keys stay off.
        const issue = page.locator('label:text-is("発行形態") + button[role="combobox"]')
        await expect(issue).toHaveText('紙の処方箋')
        await expect(fkey(page, 'F2')).toBeDisabled()
        await expect(fkey(page, 'F6')).toBeEnabled()
        await issue.click()
        await expect(page.getByRole('option', { name: '電子処方箋' })).toBeVisible()
        await expect(page.getByRole('option', { name: '紙の処方箋' })).toBeVisible()
        await page.keyboard.press('Escape')

        await page.getByText('リフィル', { exact: true }).click()
        const times = page.getByRole('combobox', { name: 'リフィル回数' })
        await expect(times).toHaveText('2')
        await times.click()
        await expect(page.getByRole('option', { name: '3', exact: true })).toBeVisible()
        await page.keyboard.press('Escape')

        await expect(page.locator('label:text-is("処方ID") + input')).toHaveAttribute('readonly', '')
        await expect(page.locator('label:text-is("引換番号") + input')).toHaveAttribute('readonly', '')
        await captureFixedUi(page, 'rx-electronic-out-form')
    })

    test('tick thuốc có 用法 hết hạn → E00100 使用期限切れ, thuốc vẫn được thêm', async () => {
        test.skip(!expiredDrug, 'master 院内 không có thuốc nào có 用法 hết hạn vào ngày đó')
        const drug = expiredDrug!
        await openRxScreen(page)
        await tab(page, KIND_TAB[drug.grp] ?? 'その他').click()
        await page.getByRole('checkbox', { name: drug.trtNm, exact: true }).click()
        await expectAlert(page, `用法（${drug.usageNm}）は、使用期限切れのため使用できません。`)
        await expect(page.getByText(drug.name).first()).toBeVisible()
    })

    test('ngày chỉ có thuốc 院外 → màn mở sẵn tab 院外処方', async () => {
        await openRxScreen(page, TRT_DT_OUT)
        await expect(tab(page, '院外処方')).toHaveAttribute('aria-selected', 'true')
        await expect(page.getByText(outDrug.name).first()).toBeVisible()
    })

    test('header: 生年月日 dạng 元号＋khoảng trắng toàn角; 薬剤情報閲覧 khi chưa 同意あり → cảnh báo; combo 同意 luôn khoá', async () => {
        await openRxScreen(page)
        // seedTestPatient: 1980-01-01 = 昭和55年. Year/month are zero-padded, the day is not.
        await expect(page.getByText('昭和　55年01月1日', { exact: true })).toBeVisible()

        // The patient has no rx_inf yet → the flag is blank, not 同意あり (frmBaseRx.lblInfCons_Click).
        const consent = page.getByRole('combobox', { name: '薬剤情報閲覧同意' })
        await expect(consent).toBeDisabled()
        await page.getByRole('button', { name: '薬剤情報閲覧', exact: true }).click()
        await expectAlert(page, '「薬剤情報閲覧」が「同意あり」でないため、この機能は実行できません')
        await expect(consent).toBeDisabled()
    })

    test('院外: 保険医名 mặc định là bác sĩ có user_no nhỏ nhất', async () => {
        const bearer = await captureBearer(page)
        const res = await page.request.get('/api/tenant/mst-iin-2?userKbn=0', { headers: { Authorization: bearer } })
        expect(res.ok(), `mst-iin-2 lỗi ${res.status()}`).toBe(true)
        const body = (await res.json()) as unknown
        const list = (Array.isArray(body) ? body : (body as { data: unknown }).data) as { userNo: number; userNm: string }[]
        test.skip(list.length === 0, 'tenant không có bác sĩ (mst_iin_2 user_kbn 0)')
        const first = list.reduce((a, b) => (b.userNo < a.userNo ? b : a))

        await openRxScreen(page)
        await tab(page, '院外処方').click()
        await expect(page.locator('label:text-is("保険医名") + button[role="combobox"]')).toHaveText(first.userNm)
    })

    test('用法 gõ tay trong lưới: Enter ghi chữ tự do (không mở master); Enter lần nữa trên giá trị không đổi mở 用法マスタ検索', async () => {
        // The day's 院内 drug is already on the grid of the 院内処方 tab.
        await openRxScreen(page)
        await expect(page.getByText(inDrug.name).first()).toBeVisible()
        const usage = page.getByRole('textbox', { name: '用法', exact: true }).first()
        await expect(usage).toBeVisible({ timeout: 30_000 })
        await expect(usage).toBeEnabled()

        // WINFORM-BUG port: free text replaces usage_nm only (usage_cd stays) — only the text is visible here.
        const typed = 'E2E用法手入力'
        await usage.fill(typed)
        await usage.press('Enter')
        await expect(usage).toHaveValue(typed)
        await expect(page.getByRole('dialog').filter({ hasText: '用法マスタ検索' })).toHaveCount(0)

        await usage.press('Enter')
        const search = page.getByRole('dialog').filter({ hasText: '用法マスタ検索' })
        await expect(search).toBeVisible()
        // ESC is End = 選択 here (frm501018); F10 戻る closes without picking.
        await search.locator('[data-fkey="F10"]').click()
        await expect(search).toBeHidden()
        await expect(usage).toHaveValue(typed)
    })

    test('mở từ 精算 khi ngày đó chưa có 処方 → W00100 データが見つかりません。 rồi quay lại', async () => {
        await page.goto(`/prescriptions/${PAT_NO}?trtDt=${TRT_DT}&from=counter-payment`, {
            waitUntil: 'domcontentloaded',
        })
        await expectAlert(page, 'データが見つかりません。', 60_000)
        await expect(page).not.toHaveURL(/from=counter-payment/, { timeout: 15_000 })
    })

    test('患者選択: 患者番号 không tồn tại → E00005 患者情報', async () => {
        await page.goto('/prescriptions', { waitUntil: 'domcontentloaded' })
        const patNo = page
            .locator('label:text-is("患者番号")')
            .first()
            .locator('xpath=following-sibling::*[1]')
            .locator('input')
            .first()
        await expect(patNo).toBeVisible({ timeout: 60_000 })
        await patNo.fill('989898')
        await patNo.press('Enter')
        await expectAlert(page, '患者情報が登録されていません。')
        await expect(page).toHaveURL(/\/prescriptions$/)
    })

    test.describe('F9 → 診療入力 lưu', () => {
        test.skip(!allowSave, 'Cần TEST_ALLOW_SAVE=1: spec bấm F9 登録 trên 診療入力 (ghi DB của bệnh nhân seed)')

        test('bỏ tick 処方料 rồi F9: 診療入力 bỏ dòng 301/2, giữ 302/0; lưu ghi đúng', async () => {
            await openRxScreen(page)
            // The day's 処方料 row ticks it once the screen has seeded; a click before that is overwritten.
            await expect(box(page, '処方料')).toBeChecked({ timeout: 15_000 })
            await box(page, '処方料').click()
            await expect(box(page, '処方料')).not.toBeChecked()
            await fkey(page, 'F9').click()
            await expect(page).toHaveURL(new RegExp(`/treatments/${PAT_NO}`), { timeout: 30_000 })
            await expect(ryoCells(page).first()).toBeVisible({ timeout: 60_000 })

            await page.keyboard.press('F9')
            const save = page.locator('[role="dialog"],[role="alertdialog"]').filter({ hasText: '保存しますか' })
            await expect(save).toBeVisible({ timeout: 15_000 })
            await save.getByRole('button', { name: /^(はい|Yes)$/ }).click()
            await expect(page).not.toHaveURL(/\/treatments\/\d+/, { timeout: 30_000 })

            await expect.poll(dayRows, { timeout: 15_000 }).not.toContain('301-2')
            expect(await dayRows()).toContain('302-0')
        })

        test('sửa 分量 rồi F9: dòng thuốc trên 診療入力 lấy tên + FREEWD từ 分量 của đơn', async () => {
            test.skip(!qtyDrug, 'master không có thuốc chỉ-院内 thứ hai')
            const drug = qtyDrug!
            await openRxScreen(page, TRT_DT_QTY)
            await expect(page.getByText(drug.name).first()).toBeVisible()
            const dose = page.getByRole('textbox', { name: '分量', exact: true }).first()
            await dose.fill('9')
            await dose.press('Enter')
            await fkey(page, 'F9').click()
            await expect(page).toHaveURL(new RegExp(`/treatments/${PAT_NO}`), { timeout: 30_000 })
            await expect(ryoCells(page).first()).toBeVisible({ timeout: 60_000 })
            // The name is rebuilt from the 処方's 分量 once the drug resolves.
            await expect(page.getByText(/ 9T$/m).first()).toBeVisible({ timeout: 15_000 })

            await page.keyboard.press('F9')
            const save = page.locator('[role="dialog"],[role="alertdialog"]').filter({ hasText: '保存しますか' })
            await expect(save).toBeVisible({ timeout: 15_000 })
            await save.getByRole('button', { name: /^(はい|Yes)$/ }).click()
            await expect(page).not.toHaveURL(/\/treatments\/\d+/, { timeout: 30_000 })

            const row = () =>
                withDb(async (c) => {
                    const r = await c.query<{ freewd: string | null; dsp_trt: string | null }>(
                        `SELECT freewd, dsp_trt FROM trn_trn
                          WHERE pat_no = $1 AND trt_dt = $2 AND trt_cd = $3 AND trt_sb = $4`,
                        [PAT_NO, TRT_DT_QTY, drug.trtCd, drug.trtSb],
                    )
                    return r.rows[0]
                })
            await expect.poll(async () => (await row())?.freewd ?? '', { timeout: 15_000 }).toMatch(/^9,/)
            expect((await row())?.dsp_trt ?? '').toMatch(/ 9T\n/)
        })

        test('mở từ 精算 khi đã có 処方: chỉ đọc, không có tab 処置', async () => {
            await page.goto(`/prescriptions/${PAT_NO}?trtDt=${TRT_DT}&from=counter-payment`, {
                waitUntil: 'domcontentloaded',
            })
            await expect(tab(page, '院内処方')).toBeVisible({ timeout: 60_000 })
            await expect(tab(page, '院外処方')).toBeVisible()
            await expect(tab(page, '処置・手術・麻酔用')).toHaveCount(0)
            await expect(page.getByText(inDrug.name).first()).toBeVisible()
            await expect(page.getByText('≪投薬料≫')).toHaveCount(0)
            await expect(page.locator('label:text-is("保険医名") + button[role="combobox"]')).toBeDisabled()
            await expect(page.getByRole('checkbox', { name: inDrug.trtNm, exact: true })).toBeDisabled()
            await expect(fkey(page, 'F9')).toBeDisabled()
            await captureFixedUi(page, 'rx-electronic-from-counter-payment')
        })
    })
})
