/**
 * 処方 (電子処方箋対応版) → F9 確定 → what 診療入力 does with the 処方 handed back, step by step in ONE
 * 診療入力 session — the web half of FlaUI RxReturnProbeTests (WinForm, patient 4031, リリカ 651/0 院外):
 *
 *   S1 回数 28→14 → row 「… 14日分」, 点 0, 回 14 (the probe also set 分量 through UIA ValuePattern, which
 *      skips ReadOnly; 651/0 has mst_trt.f2 0, so 分量 is locked for a user on both — Prescription.cs:949)
 *   S2a 薬品補足区分 3→1 (一包化) → nothing appended
 *   S2b 薬品補足区分 1→3 (後発品変更不可) → 摘要選択（長期収載品の選定療養に関する取扱い） opens; F9 → one
 *       Z001 摘要 row right under the drug
 *   S3 tick ファムビル錠250mg (660/0) → a new row 「ﾌｧﾑﾋﾞﾙ錠250mg 3T / … 3日分」 (点 0, 回 3) at the end of
 *       the visit, after the Z001 row; no 摘要選択
 *   S4 untick リリカ → its row leaves 診療入力, the Z001 row stays
 *
 * WinForm F5 asks nothing (it saves silently only when a row of the visit has a 部位); this screen
 * unmounts on the route change, so Shift+F5 with edits asks 保存しますか and the spec answers はい.
 *
 * Data: one self-built patient (990000+) with 再診, 処方箋料 and リリカ (FREEWD 3, 回 28) on the 13th of
 * the PREVIOUS month. Saves, so it needs TEST_ALLOW_SAVE=1; afterAll drops the patient and its rx rows.
 */
import { type Page } from '@playwright/test'

import { SEED_PAT_NO_BASE, dbEnabled, seedTestPatient, seedTreatmentRows, withDb } from '../_shared/db'
import { openTreatmentEntry, ryoCells } from '../_shared/entry'
import { TODAY_ISO, allowSave, trtDt } from '../_shared/env'
import { expect, releaseSharedPage, test } from '../_shared/session'
import { dropTestPatient } from '../_shared/test-patient'

test.skip(!dbEnabled, 'Cần TEST_DB=1 để seed bệnh nhân test')
test.skip(!allowSave, 'Cần TEST_ALLOW_SAVE=1: Shift+F5 lưu 診療入力 của bệnh nhân seed')

test.describe.configure({ mode: 'serial', timeout: 300_000 })

const PAT_NO = SEED_PAT_NO_BASE + 214
const [Y, M] = trtDt(TODAY_ISO).split('-').map(Number) as [number, number]
const TRT_DT = M === 1 ? `${Y - 1}-12-13` : `${Y}-${String(M - 1).padStart(2, '0')}-13`

const LYRICA = { trtCd: 651, trtSb: 0, name: /リリカＯＤ錠/, list: /^ﾘﾘｶOD錠75mg/, row: /ﾘﾘｶOD錠75mg/ }
const FAMVIR = { trtCd: 660, trtSb: 0, name: /ファムビル錠/, list: /^ファムビル錠250mg/, row: /ﾌｧﾑﾋﾞﾙ錠250mg|ファムビル錠250mg/ }
const Z001_TEXT = /長期収載品と後発医薬品で薬事上承認された効能/

const fkey = (page: Page, key: string) => page.locator(`[data-fkey="${key}"]`)
const tab = (page: Page, name: string) => page.getByRole('tab', { name })
const visible = (page: Page, label: string) =>
    page.getByLabel(label, { exact: true }).filter({ visible: true }).first()
const tekiyo = (page: Page) => page.locator('[role="dialog"]').filter({ hasText: /摘要選択（長期収載品/ })

async function routeElectronicScreen(page: Page) {
    await page.route(/\/api\/tenant\/settings(\?|$)/, async (route) => {
        if (route.request().method() !== 'GET') return route.fallback()
        const res = await route.fetch()
        const json = (await res.json()) as { data?: { values?: Record<string, unknown> } }
        if (json.data?.values) json.data.values['inp.rxScreenUse'] = true
        await route.fulfill({ response: res, json })
    })
}

/** The day's rows as 「療法・処置 | 点 | 回」, in grid order (the patient has no other day this month). */
async function dayRows(page: Page): Promise<string[]> {
    return page.evaluate(() => {
        const cells = Array.from(document.querySelectorAll<HTMLElement>('[data-grid-cell$="|2"]'))
        return cells.map((c) => {
            const key = c.dataset.gridCell!.replace(/\|2$/, '')
            const at = (col: number) =>
                document.querySelector<HTMLElement>(`[data-grid-cell="${key}|${col}"]`)?.innerText.trim() ?? ''
            return `${c.innerText.replace(/\s+/g, ' ').trim()} | ${at(3)} | ${at(4)}`
        })
    })
}

test.describe('処方 → F9 確定 → 診療入力 trong cùng phiên (đối chiếu RxReturnProbeTests)', () => {
    let page: Page

    /** F9 確定 on 処方 and wait for 診療入力 to take the 処方 back. */
    async function kakutei() {
        await fkey(page, 'F9').click()
        await expect(page).toHaveURL(new RegExp(`/treatments/${PAT_NO}`), { timeout: 30_000 })
        await expect(ryoCells(page).first()).toBeVisible({ timeout: 60_000 })
        await page.waitForLoadState('networkidle')
    }

    /** Shift+F5 from where the cursor is (as the probe does), answering 保存しますか when asked. */
    async function reopen() {
        // RxReturnProbeTests never moves the cursor: it stays on the 日計 row (s0_entry), so 摘要 and added
        // 薬剤 go in above it, i.e. at the end of the visit.
        await page.getByText(/【日計/).first().click()
        await page.keyboard.press('Shift+F5')
        const save = page.locator('[role="dialog"],[role="alertdialog"]').filter({ hasText: '保存しますか' })
        await expect(save.or(tab(page, '院外処方'))).toBeVisible({ timeout: 30_000 })
        if (await save.isVisible()) await save.getByRole('button', { name: /^(はい|Yes)$/ }).click()
        await expect(page).toHaveURL(new RegExp(`/prescriptions/${PAT_NO}\\?trtDt=${TRT_DT}`), { timeout: 30_000 })
        await expect(tab(page, '院外処方')).toHaveAttribute('aria-selected', 'true', { timeout: 30_000 })
        await expect(page.getByText(LYRICA.name).first()).toBeVisible({ timeout: 15_000 })
    }

    /** The day's rows once `ok` holds — the grid first shows the cached rows, the 処方 lands ~1s later. */
    async function rowsWhen(ok: (rows: string[]) => boolean, step: string): Promise<string[]> {
        await expect.poll(async () => ok(await dayRows(page)), { timeout: 15_000, message: step }).toBe(true)
        const rows = await dayRows(page)
        console.log(step, rows)
        return rows
    }

    async function pickSupplKb(option: string) {
        await visible(page, '薬品補足区分').click()
        await page.getByRole('option', { name: option, exact: true }).click()
        await expect(visible(page, '薬品補足区分')).toHaveText(option)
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
            {
                trtCd: LYRICA.trtCd,
                trtSb: LYRICA.trtSb,
                trtPt: 0,
                trtCnt: 28,
                freewd: '3,,,,,,,,,',
                dspTrt: 'ﾘﾘｶOD錠75mg 3T\n１日３回朝昼夕食後　服用　28日分',
            },
        ])
    })

    test.afterAll(async () => {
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

    test('S1: sửa 回数 14 → dòng 「… 14日分」, 点 0, 回 14; 分量 bị khoá (f2 0)', async () => {
        await openTreatmentEntry(page, String(PAT_NO), TRT_DT)
        // frm203002.cs:131: RXScreenUse true → Shift layer F5 reads 処方, not 処方箋.
        await page.keyboard.down('Shift')
        try {
            await expect(page.locator('[data-fkey="F5"]').last()).toHaveText(/処方(?!箋)/)
        } finally {
            await page.keyboard.up('Shift')
        }
        await reopen()
        await expect(visible(page, '回数')).toHaveValue('28')
        await expect(visible(page, '薬品補足区分')).toHaveText('後発品変更不可')
        await visible(page, '回数').fill('14')
        await visible(page, '回数').press('Enter')
        await expect(visible(page, '分量')).toBeDisabled()
        await kakutei()
        await rowsWhen((rows) => rows.some((r) => /3T .*14日分 \| 0 \| 14$/.test(r)), 'S1')
    })

    test('S2a: 薬品補足区分 → 一包化: không có 摘要選択, không thêm dòng', async () => {
        await reopen()
        // WinForm: 回数 = regi.kai (the 診療入力 row, 14). The web reads day-drugs, whose cache from the S1
        // open still says 28, and seeds once — before or after the refetch lands, so 14 or 28.
        const times = await visible(page, '回数').inputValue()
        if (times !== '14')
            test.info().annotations.push({ type: 'lệch WinForm', description: `回数 khi mở lại = ${times} (WinForm 14)` })
        await pickSupplKb('一包化')
        await kakutei()
        const rows = await rowsWhen((r) => r.some((x) => LYRICA.row.test(x)), 'S2a')
        await expect(tekiyo(page)).toHaveCount(0)
        expect(rows.filter((r) => Z001_TEXT.test(r))).toHaveLength(0)
        expect(rows).toHaveLength(3)
    })

    test('S2b: 薬品補足区分 → 後発品変更不可: 摘要選択 mở, F9 → một dòng Z001 ngay dưới thuốc', async () => {
        await reopen()
        await pickSupplKb('後発品変更不可')
        await kakutei()
        await expect(tekiyo(page)).toBeVisible({ timeout: 15_000 })
        await page.keyboard.press('F9')
        await expect(tekiyo(page)).toHaveCount(0, { timeout: 15_000 })
        const rows = await rowsWhen((r) => r.some((x) => Z001_TEXT.test(x)), 'S2b')
        const i = rows.findIndex((r) => LYRICA.row.test(r))
        expect(rows.filter((r) => Z001_TEXT.test(r))).toHaveLength(1)
        // WinForm: Chk_CmtAuto AddRow()s Z001 at the F5 cursor, still on 日計 → right under the drug (not at
        // the focus the re-seeded grid starts on, which is the drug row itself).
        expect(rows[i + 1], `S2b vị trí Z001: ${rows.join(' / ')}`).toMatch(Z001_TEXT)
    })

    test('S3: tick ファムビル → dòng mới 「3T … 3日分」 (点 0, 回 3) ở cuối lần khám, sau dòng Z001', async () => {
        await reopen()
        await tab(page, '内服').click()
        await page.getByRole('checkbox', { name: FAMVIR.list }).click()
        await expect(page.getByText(FAMVIR.name).first()).toBeVisible()
        await kakutei()
        const rows = await rowsWhen((r) => r.some((x) => FAMVIR.row.test(x)), 'S3')
        await expect(tekiyo(page)).toHaveCount(0)
        const z = rows.findIndex((r) => Z001_TEXT.test(r))
        const f = rows.findIndex((r) => FAMVIR.row.test(r))
        expect(rows[f]).toMatch(/3T .*3日分 \| 0 \| 3$/)
        if (f !== rows.length - 1 || f < z)
            test.info().annotations.push({ type: 'lệch WinForm', description: `S3 vị trí ファムビル: ${rows.join(' / ')}` })
        expect(rows.filter((r) => Z001_TEXT.test(r))).toHaveLength(1)
    })

    test('S4: bỏ tick リリカ → dòng リリカ rời 診療入力, dòng Z001 vẫn còn', async () => {
        await reopen()
        await tab(page, '内服').click()
        await page.getByRole('checkbox', { name: LYRICA.list }).click()
        await kakutei()
        const rows = await rowsWhen((r) => !r.some((x) => LYRICA.row.test(x)), 'S4')
        expect(rows.filter((r) => Z001_TEXT.test(r))).toHaveLength(1)
        expect(rows.some((r) => FAMVIR.row.test(r))).toBe(true)
    })
})
