/**
 * 診療入力 End 登録 WITHOUT going through 処方 (F5) — frm203002.UpdateRx rebuilds the 処方 of the cursor's
 * visit from the grid (setParam210002 → getAndPassRxInfUsageDetailData → ProcessRxInfData). The web half
 * of FlaUI RxSaveProbeTests.Tc0b_Touroku_NoF5 (WinForm, patient 4031):
 *
 *   C1 a 薬剤 row with no 処方 yet → End/はい writes rx_inf 院外 (seq 1) + its usage (回 = trt_cnt) and
 *      the detail's 分量 from the row's FREEWD
 *   C2 the saved 処方 is rewritten in place: 回 / FREEWD follow the grid; user_nm and
 *      generate_sign_status are cleared (getRxInf does not read them back — WINFORM-BUG, as the probe saw)
 *   C3 the 薬剤 row leaves the visit → End/はい drops its usage
 *
 * Data: one self-built patient (990000+) with 再診, 処方箋料 and リリカ on the 13th of the PREVIOUS month.
 * Saves, so it needs TEST_ALLOW_SAVE=1; afterAll drops the patient and its rx rows.
 */
import { type Page } from '@playwright/test'

import { login } from '../_shared/auth'
import { SEED_PAT_NO_BASE, dbEnabled, seedTestPatient, seedTreatmentRows, withDb } from '../_shared/db'
import { openTreatmentEntry, ryoCells } from '../_shared/entry'
import { TODAY_ISO, allowSave, trtDt } from '../_shared/env'
import { expect, releaseSharedPage, test } from '../_shared/session'
import { dropTestPatient } from '../_shared/test-patient'

test.skip(!dbEnabled, 'Cần TEST_DB=1 để seed bệnh nhân test')
test.skip(!allowSave, 'Cần TEST_ALLOW_SAVE=1: End 登録 lưu 診療入力 của bệnh nhân seed')

test.describe.configure({ mode: 'serial', timeout: 180_000 })

const PAT_NO = SEED_PAT_NO_BASE + 218
const [Y, M] = trtDt(TODAY_ISO).split('-').map(Number) as [number, number]
const TRT_DT = M === 1 ? `${Y - 1}-12-13` : `${Y}-${String(M - 1).padStart(2, '0')}-13`
const SYNC_URL = new RegExp(`/api/tenant/syoho/rx-records/${PAT_NO}/sync$`)

const BASE_ROWS = [
    { trtCd: 110, trtSb: 0, trtPt: 59, trtCnt: 1, dspTrt: '歯科再診料' },
    { trtCd: 117, trtSb: 6, trtPt: 60, trtCnt: 1, dspTrt: '処方箋料(その他)' },
]
const lyrica = (cnt: number, dose: string) => ({
    trtCd: 651,
    trtSb: 0,
    trtPt: 0,
    trtCnt: cnt,
    freewd: `${dose},,,,,,,,,`,
    dspTrt: `ﾘﾘｶOD錠75mg ${dose}T\n１日３回朝昼夕食後　服用　${cnt}日分`,
})

/** The day's grid as given: an End save renumbers disp_no from 1, which seedTreatmentRows leaves alone. */
async function regrid(rows: Parameters<typeof seedTreatmentRows>[2]) {
    await withDb((c) => c.query('DELETE FROM trn_trn WHERE pat_no = $1 AND trt_dt = $2', [PAT_NO, TRT_DT]))
    await seedTreatmentRows(PAT_NO, TRT_DT, rows)
}

interface RxState {
    id: string
    rxType: number
    seqNo: number
    userNm: string | null
    gss: string | null
    usages: { trtCd: number; trtCnt: number; rpNo: number; cnt1: string | null }[]
}

async function rxOf(): Promise<RxState[]> {
    return withDb(async (c) => {
        const { rows } = await c.query(
            `SELECT i.id, i.rx_type, i.seq_no, i.user_nm, i.generate_sign_status,
                    u.trt_cd, u.trt_cnt, u.rp_no,
                    (SELECT d.cnt_1 FROM rx_detail d
                      WHERE d.rx_inf_id = i.id AND d.rp_no = u.rp_no ORDER BY d.rp_no_sub LIMIT 1) AS cnt1
               FROM rx_inf i
               LEFT JOIN rx_usage u ON u.rx_inf_id = i.id
              WHERE i.pat_no = $1 AND i.trt_dt = $2
              ORDER BY i.rx_type, u.rp_no`,
            [PAT_NO, TRT_DT],
        )
        const byId = new Map<string, RxState>()
        for (const r of rows) {
            const rx = byId.get(r.id) ?? {
                id: r.id,
                rxType: r.rx_type,
                seqNo: r.seq_no,
                userNm: r.user_nm,
                gss: r.generate_sign_status,
                usages: [],
            }
            byId.set(r.id, rx)
            if (r.trt_cd !== null)
                rx.usages.push({ trtCd: r.trt_cd, trtCnt: r.trt_cnt, rpNo: r.rp_no, cnt1: r.cnt1 })
        }
        return [...byId.values()]
    })
}

test.describe('診療入力 End 登録 không qua 処方 F5 → UpdateRx dựng lại 処方 (đối chiếu RxSaveProbeTests)', () => {
    let page: Page

    /**
     * Cursor on the visit's 再診 row, End → 保存しますか → はい, and wait for the 処方 sync. After a regrid
     * the app is loaded afresh (a new login: the session lives in memory): End saves the grid as shown,
     * and the query cache still holds the rows seeded before.
     */
    async function endSave(lyricaRow: RegExp | null, { fresh = true } = {}) {
        if (fresh) await login(page)
        await openTreatmentEntry(page, String(PAT_NO), TRT_DT)
        await expect(ryoCells(page).filter({ hasText: '歯科再診料' }).first()).toBeVisible({ timeout: 60_000 })
        const lyricaCells = ryoCells(page).filter({ hasText: /ﾘﾘｶOD錠75mg/ })
        if (lyricaRow) await expect(lyricaCells.first()).toContainText(lyricaRow, { timeout: 15_000 })
        else await expect(lyricaCells).toHaveCount(0)
        await ryoCells(page).filter({ hasText: '歯科再診料' }).first().click()
        await page.keyboard.press('End')
        const confirm = page.locator('[role="dialog"],[role="alertdialog"]').filter({ hasText: '保存しますか' })
        await expect(confirm).toBeVisible({ timeout: 15_000 })
        const sync = page.waitForResponse((r) => SYNC_URL.test(r.url()) && r.request().method() === 'PUT', {
            timeout: 30_000,
        })
        await confirm.getByRole('button', { name: /^(はい|Yes)$/ }).click()
        expect((await sync).ok(), 'PUT …/sync phải thành công').toBe(true)
    }

    test.beforeAll(async ({ authedPage }) => {
        page = authedPage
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
        await seedTreatmentRows(PAT_NO, TRT_DT, [...BASE_ROWS, lyrica(28, '3')])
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

    test('C1: dòng リリカ chưa có 処方 → End/はい ghi rx_inf 院外 + usage 回 28, 分量 3', async () => {
        expect(await rxOf()).toEqual([])

        await endSave(/28日分/, { fresh: false })

        const rx = await rxOf()
        expect(rx).toHaveLength(1)
        expect(rx[0]).toMatchObject({ rxType: 2, seqNo: 1, usages: [{ trtCd: 651, trtCnt: 28, rpNo: 1, cnt1: '3' }] })
    })

    test('C2: 処方 đã lưu được ghi đè tại chỗ theo lưới; user_nm / generate_sign_status bị xoá', async () => {
        const [before] = await rxOf()
        await withDb((c) =>
            c.query(`UPDATE rx_inf SET user_nm = 'Doc', generate_sign_status = '0' WHERE id = $1`, [before.id]),
        )
        await regrid([...BASE_ROWS, lyrica(14, '2')])

        await endSave(/14日分/)

        const rx = await rxOf()
        expect(rx).toHaveLength(1)
        expect(rx[0]).toMatchObject({
            id: before.id,
            userNm: null,
            gss: null,
            usages: [{ trtCd: 651, trtCnt: 14, rpNo: 1, cnt1: '2' }],
        })
    })

    test('C3: dòng リリカ rời lần khám → End/はい xoá usage của nó', async () => {
        await regrid(BASE_ROWS)

        await endSave(null)

        expect((await rxOf()).flatMap((r) => r.usages)).toEqual([])
    })
})
