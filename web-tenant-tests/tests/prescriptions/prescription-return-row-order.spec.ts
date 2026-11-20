/**
 * 処方 (電子処方箋対応版) F9 確定 → vị trí các dòng 薬剤 mới trên 診療入力.
 *
 * WinForm frm210002_Let_Data thêm mỗi 薬剤 mới bằng AddRow() = chèn TẠI con trỏ (frm203002.cs:3705), tức là
 * ngay trên dòng con trỏ đang đứng, và chèn liên tiếp nên giữ thứ tự.
 *   R1 Mở 診療入力 rồi Shift+F5 luôn: GetTrnRs để CurrentCell ở dòng 日計 (modSave.cs:2788-2858) → 薬剤 vào
 *      CUỐI lần khám, sau dòng cuối cùng. Bug cũ: ô 点 của 日計 có key `<id dòng cuối>:footer-ten`, web hiểu
 *      thành con trỏ ĐANG Ở dòng cuối nên chèn 薬剤 lên trên dòng đó.
 *   R2 Con trỏ đặt trên dòng cuối (処方箋料) → 薬剤 vào NGAY TRÊN dòng đó (AddRow tại con trỏ).
 *
 * Data: bệnh nhân seed (990000+) có 再診 + 処方箋料 ngày 13 tháng TRƯỚC. Không lưu gì: Shift+F5 khi lưới
 * chưa sửa không hỏi 保存, F9 chỉ đổi lưới trên màn hình; mỗi ca mở lại 診療入力 bằng goto nên lưới về như seed.
 */
import { type Page } from '@playwright/test'

import { SEED_PAT_NO_BASE, dbEnabled, seedTestPatient, seedTreatmentRows, withDb } from '../_shared/db'
import { openTreatmentEntry, ryoCells } from '../_shared/entry'
import { TODAY_ISO, trtDt } from '../_shared/env'
import { expect, releaseSharedPage, test } from '../_shared/session'
import { dropTestPatient } from '../_shared/test-patient'

test.skip(!dbEnabled, 'Cần TEST_DB=1 để seed bệnh nhân test')

test.describe.configure({ mode: 'serial', timeout: 180_000 })

const PAT_NO = SEED_PAT_NO_BASE + 219
const [Y, M] = trtDt(TODAY_ISO).split('-').map(Number) as [number, number]
const TRT_DT = M === 1 ? `${Y - 1}-12-13` : `${Y}-${String(M - 1).padStart(2, '0')}-13`

const SAISHIN = /歯科再診料/
const SYOHOSEN = /処方箋料/
const FAMVIR = { list: /^ファムビル錠250mg/, row: /ﾌｧﾑﾋﾞﾙ錠250mg|ファムビル錠250mg/ }

const fkey = (page: Page, key: string) => page.locator(`[data-fkey="${key}"]`)
const tab = (page: Page, name: string) => page.getByRole('tab', { name })

async function routeElectronicScreen(page: Page) {
    await page.route(/\/api\/tenant\/settings(\?|$)/, async (route) => {
        if (route.request().method() !== 'GET') return route.fallback()
        const res = await route.fetch()
        const json = (await res.json()) as { data?: { values?: Record<string, unknown> } }
        if (json.data?.values) json.data.values['inp.rxScreenUse'] = true
        await route.fulfill({ response: res, json })
    })
}

/** 療法・処置 of the day's rows, in grid order (the patient has no other day this month). */
async function dayRows(page: Page): Promise<string[]> {
    return page.evaluate(() =>
        Array.from(document.querySelectorAll<HTMLElement>('[data-grid-cell$="|2"]')).map((c) =>
            c.innerText.replace(/\s+/g, ' ').trim(),
        ),
    )
}

test.describe('処方 F9 確定 → 薬剤 mới chèn tại con trỏ như AddRow của WinForm', () => {
    let page: Page

    /** Shift+F5 → 院外処方 / 内服 → tick ファムビル → F9 確定 → the day's rows once the drug is back. */
    async function addFamvirThroughRx(): Promise<string[]> {
        await page.keyboard.press('Shift+F5')
        await expect(page).toHaveURL(new RegExp(`/prescriptions/${PAT_NO}\\?trtDt=${TRT_DT}`), { timeout: 30_000 })
        await tab(page, '院外処方').click()
        await tab(page, '内服').click()
        await page.getByRole('checkbox', { name: FAMVIR.list }).click()
        await fkey(page, 'F9').click()
        await expect(page).toHaveURL(new RegExp(`/treatments/${PAT_NO}`), { timeout: 30_000 })
        await expect
            .poll(async () => (await dayRows(page)).some((r) => FAMVIR.row.test(r)), { timeout: 30_000 })
            .toBe(true)
        const rows = await dayRows(page)
        console.log(rows)
        return rows
    }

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
        await seedTreatmentRows(PAT_NO, TRT_DT, [
            { trtCd: 110, trtSb: 0, trtPt: 59, trtCnt: 1, dspTrt: '歯科再診料' },
            { trtCd: 117, trtSb: 6, trtPt: 60, trtCnt: 1, dspTrt: '処方箋料(その他)' },
        ])
    })

    test.afterAll(async () => {
        await dropTestPatient(PAT_NO).catch(() => {})
        await releaseSharedPage(page)
    })

    test('R1: con trỏ mặc định ở 日計 → ファムビル vào cuối lần khám, sau 処方箋料', async () => {
        await openTreatmentEntry(page, String(PAT_NO), TRT_DT)
        // The load parks the caret on the 日計 footer 点 input (GetTrnRs CurrentCell on the 日計 row).
        await expect(page.locator('[data-footer-cell$=":footer-ten"]').first()).toBeFocused({ timeout: 30_000 })

        const rows = await addFamvirThroughRx()

        expect(rows).toHaveLength(3)
        expect(rows[0]).toMatch(SAISHIN)
        expect(rows[1]).toMatch(SYOHOSEN)
        expect(rows[2]).toMatch(FAMVIR.row)
    })

    test('R2: con trỏ trên dòng 処方箋料 → ファムビル vào ngay trên dòng đó', async () => {
        await openTreatmentEntry(page, String(PAT_NO), TRT_DT)
        await expect(page.locator('[data-footer-cell$=":footer-ten"]').first()).toBeFocused({ timeout: 30_000 })
        await ryoCells(page).filter({ hasText: SYOHOSEN }).first().click()

        const rows = await addFamvirThroughRx()

        expect(rows).toHaveLength(3)
        expect(rows[0]).toMatch(SAISHIN)
        expect(rows[1]).toMatch(FAMVIR.row)
        expect(rows[2]).toMatch(SYOHOSEN)
    })

    test('R3: trong lúc áp dụng kết quả F9 lưới giữ nguyên, Shift+F5 bị chặn; xong thì dòng hiện ra một lần', async () => {
        // drug-rx is held 3s so the apply window is wide enough to press keys in.
        await page.route(/\/api\/tenant\/treatment\/drug-rx\?/, async (route) => {
            await new Promise((r) => setTimeout(r, 3_000))
            await route.fallback()
        })
        try {
            await openTreatmentEntry(page, String(PAT_NO), TRT_DT)
            await expect(page.locator('[data-footer-cell$=":footer-ten"]').first()).toBeFocused({ timeout: 30_000 })
            await page.keyboard.press('Shift+F5')
            await expect(page).toHaveURL(new RegExp(`/prescriptions/${PAT_NO}`), { timeout: 30_000 })
            await tab(page, '院外処方').click()
            await tab(page, '内服').click()
            await page.getByRole('checkbox', { name: FAMVIR.list }).click()
            await fkey(page, 'F9').click()
            await expect(page).toHaveURL(new RegExp(`/treatments/${PAT_NO}`), { timeout: 30_000 })

            await expect(page.locator('[aria-busy="true"]')).toHaveCount(1, { timeout: 15_000 })
            expect(await dayRows(page)).toHaveLength(2)
            await page.keyboard.press('Shift+F5')
            await page.waitForTimeout(500)
            await expect(page).toHaveURL(new RegExp(`/treatments/${PAT_NO}`))

            await expect(page.locator('[aria-busy="true"]')).toHaveCount(0, { timeout: 30_000 })
            const rows = await dayRows(page)
            expect(rows).toHaveLength(3)
            expect(rows[2]).toMatch(FAMVIR.row)
            await expect(page).toHaveURL(new RegExp(`/treatments/${PAT_NO}`))
        } finally {
            await page.unroute(/\/api\/tenant\/treatment\/drug-rx\?/)
        }
    })
})
