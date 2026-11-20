/**
 * 処方 (電子処方箋対応版) ↔ 診療入力 — các luồng nghiệp vụ mà các spec khác chưa phủ:
 *   E1 F10 戻る trên 処方 (không F9): lưới 診療入力 không đổi, không ghi rx_*, con trỏ về lại dòng đã F5.
 *   E2 tick ≪投薬料≫ 処方せん料 trên tab 院外 → F9 → dòng 処方箋料 chèn tại con trỏ (trên dòng con trỏ).
 *   E3 F8 = 会計 (cài đặt máy, ép qua route): sau F9 lưu bằng F8 thay vì End → 処方 vẫn được ghi
 *      (ExitWithoutSaving(Yes, UpdateRx)). F8 = 会計データ作成 (mặc định tenant1) không lưu lưới nên không ghi 処方.
 *   E4 ngày có 2 lượt khám (2 dòng 再診): F5 từ 日計 → raiinCnt=2, đơn của lượt 2 không chứa thuốc lượt 1;
 *      thuốc mới vào cuối lượt 2; lưu → rx_inf seq_no 2 có thuốc mới, lượt 1 không bị ghi thuốc đó.
 *
 * `inp.rxScreenUse` bật bằng cách sửa GET /tenant/settings (không ghi DB).
 * Data: bệnh nhân seed (990000+), ngày 13 và 14 của tháng TRƯỚC; thuốc 院外 リリカ (651/0) và ファムビル (660/0).
 * E3/E4 lưu nên cần TEST_ALLOW_SAVE=1; afterAll dọn bệnh nhân (kèm acc_dat / unpaid) và rx_*.
 */
import { type Page } from '@playwright/test'

import { SEED_PAT_NO_BASE, dbEnabled, seedTestPatient, seedTreatmentRows, withDb } from '../_shared/db'
import { openTreatmentEntry, ryoCells } from '../_shared/entry'
import { TODAY_ISO, allowSave, trtDt } from '../_shared/env'
import { routeInpDeviceSettings } from '../_shared/inp-device-settings'
import { expect, releaseSharedPage, test } from '../_shared/session'
import { dropTestPatient } from '../_shared/test-patient'

test.skip(!dbEnabled, 'Cần TEST_DB=1 để seed bệnh nhân test')

test.describe.configure({ mode: 'serial', timeout: 240_000 })

const PAT_NO = SEED_PAT_NO_BASE + 220
const [Y, M] = trtDt(TODAY_ISO).split('-').map(Number) as [number, number]
const PREV_MONTH = M === 1 ? `${Y - 1}-12` : `${Y}-${String(M - 1).padStart(2, '0')}`
/** 再診 + リリカ: one visit. */
const D1 = `${PREV_MONTH}-13`
/** 再診 + リリカ, then a second 再診: two visits. */
const D2 = `${PREV_MONTH}-14`

const LYRICA = { trtCd: 651, trtSb: 0, list: /^ﾘﾘｶOD錠75mg/, row: /ﾘﾘｶOD錠75mg/ }
const FAMVIR = { trtCd: 660, trtSb: 0, list: /^ファムビル錠250mg/, row: /ﾌｧﾑﾋﾞﾙ錠250mg|ファムビル錠250mg/ }
const SAISHIN = /歯科再診料/
/** ［F8］キー会計機能設定 = 会計 (mst_code cd_type 200 cd_val 1; 0 = 会計データ作成). */
const ACC_BUTTON_ACC = 1
const SYOHOSEN = /処方箋料/

const fkey = (page: Page, key: string) => page.locator(`[data-fkey="${key}"]`)
const tab = (page: Page, name: string) => page.getByRole('tab', { name, exact: true })
const saveBox = (page: Page) =>
    page.locator('[role="dialog"],[role="alertdialog"]').filter({ hasText: '保存しますか' })

async function routeElectronicScreen(page: Page) {
    await page.route(/\/api\/tenant\/settings(\?|$)/, async (route) => {
        if (route.request().method() !== 'GET') return route.fallback()
        const res = await route.fetch()
        const json = (await res.json()) as { data?: { values?: Record<string, unknown> } }
        if (json.data?.values) {
            json.data.values['inp.rxScreenUse'] = true
            json.data.values['oqs.licPrescription'] = false
            json.data.values['oqs.licPrescriptionInClinic'] = false
        }
        await route.fulfill({ response: res, json })
    })
}

interface GridRowInfo {
    key: string
    day: number
    text: string
}

/** Every row of the month in grid order, with the day it belongs to (the 日 cell shows on a day's first row). */
async function monthRows(page: Page): Promise<GridRowInfo[]> {
    return page.evaluate(() => {
        let day = 0
        return Array.from(document.querySelectorAll<HTMLElement>('[data-grid-cell$="|2"]')).map((c) => {
            const key = c.dataset.gridCell!.replace(/\|2$/, '')
            const d = Number(document.querySelector<HTMLElement>(`[data-grid-cell="${key}|0"]`)?.innerText.trim())
            if (d > 0) day = d
            return { key, day, text: c.innerText.replace(/\s+/g, ' ').trim() }
        })
    })
}

const dayNo = (iso: string) => Number(iso.slice(8, 10))
const rowsOf = async (page: Page, iso: string) =>
    (await monthRows(page)).filter((r) => r.day === dayNo(iso)).map((r) => r.text)

/** The yellow current cell: '日計', or the 療法 text of the row it sits on. */
async function cursorAt(page: Page): Promise<string> {
    return page.evaluate(() => {
        const key = document.querySelector<HTMLElement>('[data-grid-cell][class*="ffffc0"]')?.dataset.gridCell
        if (!key) return '(none)'
        if (key.includes(':footer-')) return '日計'
        const row = key.split('|')[0]
        return document.querySelector<HTMLElement>(`[data-grid-cell="${row}|2"]`)?.innerText.replace(/\s+/g, ' ').trim() ?? '?'
    })
}

const rxOf = (day: string) =>
    withDb(async (c) => {
        const r = await c.query<{ seq_no: number; trt_cd: number }>(
            `SELECT i.seq_no, u.trt_cd FROM rx_inf i JOIN rx_usage u ON u.rx_inf_id = i.id
              WHERE i.pat_no = $1 AND i.trt_dt = $2 AND i.cancelled_at IS NULL
              ORDER BY i.seq_no, u.rp_no`,
            [PAT_NO, day],
        )
        return r.rows
    })

test.describe('処方 điện tử ↔ 診療入力: F10, ≪投薬料≫, F8 会計, ngày 2 lượt khám', () => {
    let page: Page

    async function openEntry(day: string) {
        await openTreatmentEntry(page, String(PAT_NO), day)
        await expect(ryoCells(page).first()).toBeVisible({ timeout: 60_000 })
        await expect.poll(async () => (await rowsOf(page, day)).length, { timeout: 30_000 }).toBeGreaterThan(0)
    }

    /** Clicks the 療法 cell of the `nth` row of `day` matching `text`. */
    async function clickRow(day: string, text: RegExp, nth = 0) {
        const row = (await monthRows(page)).filter((r) => r.day === dayNo(day) && text.test(r.text))[nth]
        expect(row, `không thấy dòng ${text} ngày ${day}`).toBeDefined()
        await page.locator(`[data-grid-cell="${row!.key}|2"]`).click()
    }

    /** Shift+F5 → the 処方 screen of `day` (no edits yet, so no 保存しますか). */
    async function shiftF5(day: string) {
        await page.keyboard.press('Shift+F5')
        await expect(page).toHaveURL(new RegExp(`/prescriptions/${PAT_NO}\\?trtDt=${day}`), { timeout: 30_000 })
        await expect(tab(page, '院外処方')).toBeVisible({ timeout: 60_000 })
    }

    /** F9 確定 → back on 診療入力 with the result applied (摘要選択 confirmed if it opens). */
    async function kakutei() {
        await fkey(page, 'F9').click()
        await expect(page).toHaveURL(new RegExp(`/treatments/${PAT_NO}`), { timeout: 30_000 })
        const tekiyo = page.locator('[role="dialog"]').filter({ hasText: /摘要選択/ })
        if (await tekiyo.waitFor({ state: 'visible', timeout: 4_000 }).then(() => true, () => false)) {
            await page.keyboard.press('F9')
            await expect(tekiyo).toHaveCount(0, { timeout: 15_000 })
        }
        await expect(page.locator('[aria-busy="true"]')).toHaveCount(0, { timeout: 30_000 })
    }

    async function clearRx() {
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
        })
    }

    const lyricaRow = {
        trtCd: LYRICA.trtCd,
        trtSb: LYRICA.trtSb,
        trtPt: 0,
        trtCnt: 28,
        freewd: '3,,,,,,,,,',
        dspTrt: 'ﾘﾘｶOD錠75mg 3T\n１日３回朝昼夕食後　服用　28日分',
    }
    const saishinRow = { trtCd: 110, trtSb: 0, trtPt: 59, trtCnt: 1, dspTrt: '歯科再診料' }

    test.beforeAll(async ({ authedPage }) => {
        page = authedPage
        await routeElectronicScreen(page)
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
        await seedTreatmentRows(PAT_NO, D1, [saishinRow, lyricaRow])
        await seedTreatmentRows(PAT_NO, D2, [saishinRow, lyricaRow, saishinRow])
    })

    test.afterAll(async () => {
        await clearRx().catch(() => {})
        await dropTestPatient(PAT_NO).catch(() => {})
        await releaseSharedPage(page)
    })

    test('E1: F10 戻る trên 処方 → lưới không đổi, không ghi rx_*, con trỏ về lại dòng đã F5', async () => {
        await openEntry(D1)
        await clickRow(D1, LYRICA.row)
        await shiftF5(D1)
        await tab(page, '院外処方').click()
        await tab(page, '内服').click()
        await page.getByRole('checkbox', { name: FAMVIR.list }).first().click()

        await fkey(page, 'F10').click()
        await expect(page).toHaveURL(new RegExp(`/treatments/${PAT_NO}`), { timeout: 30_000 })
        await expect(ryoCells(page).first()).toBeVisible({ timeout: 60_000 })
        await page.waitForLoadState('networkidle')

        const rows = await rowsOf(page, D1)
        expect(rows).toHaveLength(2)
        expect(rows[0]).toMatch(SAISHIN)
        expect(rows[1]).toMatch(LYRICA.row)
        expect(rows.some((r) => FAMVIR.row.test(r)), 'F10 không được áp dụng thuốc đã tick').toBe(false)
        expect(await cursorAt(page)).toMatch(LYRICA.row)
        expect(await rxOf(D1), 'F10 không ghi 処方').toHaveLength(0)
    })

    test('E2: tick 処方せん料 trên tab 院外 → F9 → dòng 処方箋料 chèn trên dòng con trỏ (リリカ)', async () => {
        await openEntry(D1)
        await clickRow(D1, LYRICA.row)
        await shiftF5(D1)
        // The day has only a 院外 drug, so the screen opens on 院外処方 with no 処方せん料 row to tick it.
        await expect(tab(page, '院外処方')).toHaveAttribute('aria-selected', 'true', { timeout: 15_000 })
        const fee = page.getByRole('checkbox', { name: '処方せん料', exact: true })
        await expect(fee).not.toBeChecked()
        await fee.click()
        await expect(fee).toBeChecked()

        await kakutei()
        await expect.poll(async () => (await rowsOf(page, D1)).some((r) => SYOHOSEN.test(r)), { timeout: 30_000 }).toBe(true)
        const rows = await rowsOf(page, D1)
        console.log('E2', rows)
        expect(rows).toHaveLength(3)
        expect(rows[0]).toMatch(SAISHIN)
        expect(rows[1]).toMatch(SYOHOSEN)
        expect(rows[2]).toMatch(LYRICA.row)
        expect(await cursorAt(page)).toMatch(LYRICA.row)
    })

    test.describe('lưu', () => {
        test.skip(!allowSave, 'Cần TEST_ALLOW_SAVE=1: spec lưu 診療入力 của bệnh nhân seed')

        test('E3: F8 = 会計: sau F9 lưu qua chuỗi 会計 → 処方 vẫn được ghi (có thuốc vừa thêm)', async () => {
            // ［F8］キー会計機能設定 is a device setting; tenant1's default is 会計データ作成, whose chain does
            // not save the grid. 会計 saves through ExitWithoutSaving(Yes, UpdateRx), so the 処方 follows.
            const device = await routeInpDeviceSettings(page, { accButton: ACC_BUTTON_ACC })
            try {
                await openEntry(D1)
                await clickRow(D1, LYRICA.row)
                await shiftF5(D1)
                await tab(page, '院外処方').click()
                await tab(page, '内服').click()
                await page.getByRole('checkbox', { name: FAMVIR.list }).first().click()
                await kakutei()
                await expect.poll(async () => (await rowsOf(page, D1)).some((r) => FAMVIR.row.test(r)), { timeout: 30_000 }).toBe(true)

                await expect(fkey(page, 'F8')).toHaveText(/会計/)
                await page.keyboard.press('F8')
                // Confirms the chain may raise first (処置データチェック このまま続けますか, ...).
                const anyDialog = page.locator('[role="dialog"],[role="alertdialog"]').last()
                for (let i = 0; i < 5; i++) {
                    await expect(anyDialog).toBeVisible({ timeout: 15_000 })
                    if (await saveBox(page).isVisible()) break
                    console.log('E3 confirm:', (await anyDialog.innerText()).replace(/\s+/g, ' '))
                    await anyDialog.getByRole('button', { name: /^(OK|はい)$/ }).click()
                    await page.waitForTimeout(300)
                }
                await saveBox(page).getByRole('button', { name: /^(はい|Yes)$/ }).click()

                await expect
                    .poll(async () => (await rxOf(D1)).map((r) => r.trt_cd).sort(), { timeout: 30_000, message: 'rx_* chưa được ghi qua F8 会計' })
                    .toEqual([LYRICA.trtCd, FAMVIR.trtCd].sort())
            } finally {
                await device.dispose()
            }
        })

        test('E4: ngày 2 lượt khám, F5 từ 日計 → đơn lượt 2; thuốc mới vào cuối lượt 2; lưu ghi rx seq_no 2', async () => {
            await openEntry(D2)
            const day = (await monthRows(page)).filter((r) => r.day === dayNo(D2))
            expect(day.map((r) => r.text)).toHaveLength(3)
            await page.locator(`[data-footer-cell="${day[day.length - 1]!.key}:footer-ten"]`).click()

            await page.keyboard.press('Shift+F5')
            await expect(page).toHaveURL(new RegExp(`/prescriptions/${PAT_NO}\\?trtDt=${D2}&raiinCnt=2`), { timeout: 30_000 })
            await expect(tab(page, '院外処方')).toBeVisible({ timeout: 60_000 })
            await tab(page, '院外処方').click()
            await tab(page, '内服').click()
            // リリカ belongs to visit 1: the 処方 of visit 2 does not carry it.
            await expect(page.getByRole('checkbox', { name: LYRICA.list }).first()).not.toBeChecked()
            await page.getByRole('checkbox', { name: FAMVIR.list }).first().click()
            await kakutei()

            await expect.poll(async () => (await rowsOf(page, D2)).some((r) => FAMVIR.row.test(r)), { timeout: 30_000 }).toBe(true)
            const rows = await rowsOf(page, D2)
            console.log('E4', rows)
            // Ticking a 院外 drug ticks 処方せん料 (setStatusMedFeePnl) and visit 2 has none yet, so both rows
            // come back; their order between them is not pinned here. Visit 1 stays as it was.
            expect(rows).toHaveLength(5)
            expect(rows[0]).toMatch(SAISHIN)
            expect(rows[1]).toMatch(LYRICA.row)
            expect(rows[2]).toMatch(SAISHIN)
            expect(rows.slice(3).some((r) => FAMVIR.row.test(r))).toBe(true)
            expect(rows.slice(3).some((r) => SYOHOSEN.test(r))).toBe(true)
            expect(await cursorAt(page)).toBe('日計')

            await page.keyboard.press('F9')
            await expect(saveBox(page)).toBeVisible({ timeout: 15_000 })
            await saveBox(page).getByRole('button', { name: /^(はい|Yes)$/ }).click()
            await expect(page).not.toHaveURL(/\/treatments\/\d+/, { timeout: 30_000 })

            await expect.poll(async () => (await rxOf(D2)).filter((r) => r.seq_no === 2).map((r) => r.trt_cd), { timeout: 30_000 }).toEqual([
                FAMVIR.trtCd,
            ])
            const rx = await rxOf(D2)
            console.log('E4 rx', rx)
            expect(rx.some((r) => r.seq_no === 1 && r.trt_cd === FAMVIR.trtCd), 'lượt 1 không nhận thuốc của lượt 2').toBe(false)
        })
    })
})
