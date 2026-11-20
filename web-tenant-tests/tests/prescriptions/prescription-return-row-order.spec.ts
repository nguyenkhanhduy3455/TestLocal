/**
 * 処方 (電子処方箋対応版) F9 確定 → vị trí các dòng mới và con trỏ trên 診療入力.
 *
 * WinForm frm210002_Let_Data thêm mỗi 薬剤 mới bằng AddRow() = chèn TẠI con trỏ (frm203002.cs:3705), tức là
 * ngay trên dòng con trỏ đang đứng, rồi đưa con trỏ về lại dòng đó (:8814) và Chk_CmtAuto chèn 摘要 cũng tại
 * con trỏ → 摘要 nằm ngay dưới thuốc. Con trỏ không rời chỗ F5 tìm thấy nó (dòng bị đẩy xuống vẫn giữ).
 *   R1 Mở 診療入力 rồi Shift+F5 luôn: GetTrnRs để CurrentCell ở dòng 日計 (modSave.cs:2788-2858) → 薬剤 vào
 *      CUỐI lần khám; con trỏ về lại 日計.
 *   R2 Con trỏ trên dòng 処方箋料 → 薬剤 vào NGAY TRÊN dòng đó; con trỏ về lại 処方箋料.
 *   R3 Trong lúc áp dụng kết quả F9 lưới giữ nguyên, Shift+F5 bị chặn; xong thì dòng hiện ra một lần.
 *   R4 Từ 日計 hai lần liên tiếp; lần 2 thêm リリカ (後発品変更不可 → 摘要選択) → Z001 ngay dưới リリカ, con trỏ 日計.
 *   R5 Từ 処方箋料 hai lần liên tiếp → mọi dòng mới (cả Z001) nằm trên 処方箋料, con trỏ vẫn ở 処方箋料.
 *
 * Data: bệnh nhân seed (990000+) có 再診 + 処方箋料 ngày 13 tháng TRƯỚC. R1–R3 không lưu (Shift+F5 khi lưới chưa
 * sửa không hỏi 保存; mỗi ca mở lại 診療入力 bằng goto). R4/R5 bấm Shift+F5 lần hai trên lưới đã sửa → 保存しますか
 * → はい, nên cần TEST_ALLOW_SAVE=1; mỗi ca dựng lại lưới, afterAll dọn bệnh nhân và rx_*.
 */
import { type Page } from '@playwright/test'

import { SEED_PAT_NO_BASE, dbEnabled, seedTestPatient, seedTreatmentRows, withDb } from '../_shared/db'
import { openTreatmentEntry, ryoCells } from '../_shared/entry'
import { TODAY_ISO, allowSave, trtDt } from '../_shared/env'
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
const LYRICA = { list: /^ﾘﾘｶOD錠75mg/, row: /ﾘﾘｶOD錠75mg/ }
const Z001 = /長期収載品と後発医薬品で薬事上承認された効能/
const BASE_ROWS = [
    { trtCd: 110, trtSb: 0, trtPt: 59, trtCnt: 1, dspTrt: '歯科再診料' },
    { trtCd: 117, trtSb: 6, trtPt: 60, trtCnt: 1, dspTrt: '処方箋料(その他)' },
]

const fkey = (page: Page, key: string) => page.locator(`[data-fkey="${key}"]`)
const tab = (page: Page, name: string) => page.getByRole('tab', { name })
const footerTen = (page: Page) => page.locator('[data-footer-cell$=":footer-ten"]').first()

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

/** Back to 再診 + 処方箋料 only: a saved run leaves its rows and 処方 behind. */
async function regrid() {
    await clearRx()
    await withDb((c) => c.query('DELETE FROM trn_trn WHERE pat_no = $1 AND trt_dt = $2', [PAT_NO, TRT_DT]))
    await seedTreatmentRows(PAT_NO, TRT_DT, BASE_ROWS)
}

test.describe('処方 F9 確定 → dòng mới và con trỏ như AddRow của WinForm', () => {
    let page: Page

    /** 診療入力 opened afresh, the caret on the load's 日計 点 cell. */
    async function openEntry() {
        await openTreatmentEntry(page, String(PAT_NO), TRT_DT)
        await expect(footerTen(page)).toBeFocused({ timeout: 30_000 })
    }

    /**
     * Shift+F5 from where the cursor is (保存しますか → はい when the grid has edits) → 院外処方 / 内服 → tick
     * `drug` → F9 確定 → 摘要選択 F9 if it opens → the day's rows once `drug` is back and the result applied.
     */
    async function addThroughRx(drug: { list: RegExp; row: RegExp }): Promise<string[]> {
        await page.keyboard.press('Shift+F5')
        const save = page.locator('[role="dialog"],[role="alertdialog"]').filter({ hasText: '保存しますか' })
        await expect(save.or(tab(page, '院外処方'))).toBeVisible({ timeout: 30_000 })
        if (await save.isVisible()) await save.getByRole('button', { name: /^(はい|Yes)$/ }).click()
        await expect(page).toHaveURL(new RegExp(`/prescriptions/${PAT_NO}\\?trtDt=${TRT_DT}`), { timeout: 30_000 })
        await tab(page, '院外処方').click()
        await tab(page, '内服').click()
        await page.getByRole('checkbox', { name: drug.list }).first().click()
        await fkey(page, 'F9').click()
        await expect(page).toHaveURL(new RegExp(`/treatments/${PAT_NO}`), { timeout: 30_000 })
        const tekiyo = page.locator('[role="dialog"]').filter({ hasText: /摘要選択/ })
        if (await tekiyo.waitFor({ state: 'visible', timeout: 4_000 }).then(() => true, () => false)) {
            await page.keyboard.press('F9')
            await expect(tekiyo).toHaveCount(0, { timeout: 15_000 })
        }
        await expect(page.locator('[aria-busy="true"]')).toHaveCount(0, { timeout: 30_000 })
        await expect.poll(async () => (await dayRows(page)).some((r) => drug.row.test(r)), { timeout: 30_000 }).toBe(true)
        const rows = await dayRows(page)
        console.log(rows, '→ con trỏ:', await cursorAt(page))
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
        await seedTreatmentRows(PAT_NO, TRT_DT, BASE_ROWS)
    })

    test.afterAll(async () => {
        await clearRx().catch(() => {})
        await dropTestPatient(PAT_NO).catch(() => {})
        await releaseSharedPage(page)
    })

    test('R1: con trỏ mặc định ở 日計 → ファムビル vào cuối lần khám, con trỏ về lại 日計', async () => {
        await openEntry()

        const rows = await addThroughRx(FAMVIR)

        expect(rows).toHaveLength(3)
        expect(rows[0]).toMatch(SAISHIN)
        expect(rows[1]).toMatch(SYOHOSEN)
        expect(rows[2]).toMatch(FAMVIR.row)
        expect(await cursorAt(page)).toBe('日計')
    })

    test('R2: con trỏ trên dòng 処方箋料 → ファムビル vào ngay trên dòng đó, con trỏ vẫn ở 処方箋料', async () => {
        await openEntry()
        await ryoCells(page).filter({ hasText: SYOHOSEN }).first().click()

        const rows = await addThroughRx(FAMVIR)

        expect(rows).toHaveLength(3)
        expect(rows[0]).toMatch(SAISHIN)
        expect(rows[1]).toMatch(FAMVIR.row)
        expect(rows[2]).toMatch(SYOHOSEN)
        expect(await cursorAt(page)).toMatch(SYOHOSEN)
    })

    test('R3: trong lúc áp dụng kết quả F9 lưới giữ nguyên, Shift+F5 bị chặn; xong thì dòng hiện ra một lần', async () => {
        // drug-rx is held 3s so the apply window is wide enough to press keys in.
        await page.route(/\/api\/tenant\/treatment\/drug-rx\?/, async (route) => {
            await new Promise((r) => setTimeout(r, 3_000))
            await route.fallback()
        })
        try {
            await openEntry()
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

    test.describe('hai lần Shift+F5 liên tiếp (lưu giữa chừng)', () => {
        test.skip(!allowSave, 'Cần TEST_ALLOW_SAVE=1: Shift+F5 lần hai lưu 診療入力 của bệnh nhân seed')

        test('R4: từ 日計; lần 2 thêm リリカ → Z001 ngay dưới リリカ, con trỏ vẫn ở 日計', async () => {
            await regrid()
            await openEntry()
            await addThroughRx(FAMVIR)
            expect(await cursorAt(page)).toBe('日計')

            const rows = await addThroughRx(LYRICA)

            expect(rows).toHaveLength(5)
            expect(rows[0]).toMatch(SAISHIN)
            expect(rows[1]).toMatch(SYOHOSEN)
            expect(rows[2]).toMatch(FAMVIR.row)
            expect(rows[3]).toMatch(LYRICA.row)
            expect(rows[4]).toMatch(Z001)
            expect(await cursorAt(page)).toBe('日計')
        })

        test('R5: từ 処方箋料; mọi dòng mới (cả Z001) nằm trên 処方箋料, con trỏ vẫn ở 処方箋料', async () => {
            await regrid()
            await openEntry()
            await ryoCells(page).filter({ hasText: SYOHOSEN }).first().click()
            await addThroughRx(FAMVIR)
            expect(await cursorAt(page)).toMatch(SYOHOSEN)

            const rows = await addThroughRx(LYRICA)

            expect(rows).toHaveLength(5)
            expect(rows[0]).toMatch(SAISHIN)
            expect(rows[1]).toMatch(FAMVIR.row)
            expect(rows[2]).toMatch(LYRICA.row)
            expect(rows[3]).toMatch(Z001)
            expect(rows[4]).toMatch(SYOHOSEN)
            expect(await cursorAt(page)).toMatch(SYOHOSEN)
        })
    })
})
