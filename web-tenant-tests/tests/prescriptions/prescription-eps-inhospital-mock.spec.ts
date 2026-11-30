/**
 * 処方 (電子処方箋対応版, frm210002) — the EPS keys of the 院内処方 tab against the API's mock
 * 電子処方箋管理サービス (Development / Test only):
 *   F4 院内処方箋登録 (PIR14, oqs_rx if_id 2 with the 処理件数) → F7 院内処方箋変更 (PIR16, if_id 10)
 *   → F8 院内処方箋取消 (PIR15, if_id 6).
 *
 * WINFORM-BUG kept on purpose: EPSsiPIR14req / PIR16req only UPDATE rx_inf (flgExist = true), so a 処方
 * that 診療入力 never saved gets the 院内処方等ID on the screen only. The spec checks both sides: no
 * rx_inf after F4, then an rx_inf row present (as 診療入力 would have saved it) that F7 updates.
 *
 * `inp.rxScreenUse` and the OQS licences (oqs.licensure / oqs.licPrescription /
 * oqs.licPrescriptionInClinic) are switched on by rewriting the GET /tenant/settings response.
 *
 * Data: one self-built patient (990241) with a 再診 row and one 院内-only drug on a day of the
 * PREVIOUS month. afterAll deletes the patient, every rx row (and archive) and this spec's oqs_rx rows.
 */
import { type Page } from '@playwright/test'

import { captureBearer } from '../_shared/agent-linkage'
import { captureFixedUi } from '../_shared/capture'
import { SEED_PAT_NO_BASE, dbEnabled, seedTestPatient, seedTreatmentRows, withDb } from '../_shared/db'
import { openTreatmentEntry, ryoCells } from '../_shared/entry'
import { TODAY_ISO, allowSave } from '../_shared/env'
import { clickDialog, closeDialog, expectSeverity, nextDialogText } from '../_shared/msgtbl'
import { expect, releaseSharedPage, test } from '../_shared/session'
import { dropTestPatient } from '../_shared/test-patient'

test.skip(!dbEnabled, 'Cần TEST_DB=1 để seed bệnh nhân test')
test.skip(!allowSave, 'Cần TEST_ALLOW_SAVE=1: F7 / F8 ghi rx_inf của bệnh nhân seed')

test.describe.configure({ mode: 'serial', timeout: 300_000 })

const PAT_NO = SEED_PAT_NO_BASE + 241
const [Y, M] = TODAY_ISO.split('-').map(Number) as [number, number]
const TRT_DT = M === 1 ? `${Y - 1}-12-15` : `${Y}-${String(M - 1).padStart(2, '0')}-15`
const RX_TYPE_DISPENSING = 1
const PIR14 = 2
const PIR15 = 6
const PIR16 = 10
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

interface RxYaku {
    trtCd: number
    trtSb: number
    lines: { dgNm: string }[]
}
interface Drug {
    trtCd: number
    trtSb: number
    name: string
}
interface OqsRxRow {
    if_id: number
    result_cd: string | null
    result_number: number | null
    normal_number: number | null
    error_number: number | null
}

const tab = (page: Page, name: string) => page.getByRole('tab', { name })
const fkey = (page: Page, key: string) => page.locator(`[data-fkey="${key}"]`)
const rxIdBox = (page: Page) => page.getByLabel('処方ID', { exact: true })

async function routeEpsSettings(page: Page) {
    await page.route(/\/api\/tenant\/settings(\?|$)/, async (route) => {
        if (route.request().method() !== 'GET') return route.fallback()
        const res = await route.fetch()
        const json = (await res.json()) as { data?: { values?: Record<string, unknown> } }
        if (json.data?.values) {
            json.data.values['inp.rxScreenUse'] = true
            json.data.values['oqs.licensure'] = true
            json.data.values['oqs.licPrescription'] = true
            json.data.values['oqs.licPrescriptionInClinic'] = true
        }
        await route.fulfill({ response: res, json })
    })
}

async function listYaku(page: Page, bearer: string, inHospital: boolean): Promise<Drug[]> {
    const q = `Grp=1&TrtDt=${TODAY_ISO}&AppDt=${TRT_DT}&InHospital=${inHospital}`
    const res = await page.request.get(`/api/tenant/syoho/rx-yaku?${q}`, { headers: { Authorization: bearer } })
    expect(res.ok(), `rx-yaku lỗi ${res.status()}`).toBe(true)
    const body = (await res.json()) as { data: RxYaku[] }
    return body.data
        .filter((y) => y.lines.length > 0 && y.lines[0]!.dgNm.trim() !== '')
        .map((y) => ({ trtCd: y.trtCd, trtSb: y.trtSb, name: y.lines[0]!.dgNm }))
}

const oqsRows = (from: Date) =>
    withDb(
        async (c) =>
            (
                await c.query<OqsRxRow>(
                    `SELECT if_id, result_cd, result_number, normal_number, error_number FROM oqs_rx
                      WHERE req_dt >= $1 AND if_id IN (${PIR14}, ${PIR15}, ${PIR16}) ORDER BY req_dt, seq_no`,
                    [from],
                )
            ).rows,
    )

const rxInf = () =>
    withDb(
        async (c) =>
            (
                await c.query<{ id: string; prescription_id: string | null; issue_type: string | null; cancelled_at: Date | null; usages: number }>(
                    `SELECT r.id, r.prescription_id, r.issue_type, r.cancelled_at,
                            (SELECT count(*)::int FROM rx_usage u WHERE u.rx_inf_id = r.id) AS usages
                       FROM rx_inf r WHERE pat_no = $1 AND trt_dt = $2 AND rx_type = $3 ORDER BY id`,
                    [PAT_NO, TRT_DT, RX_TYPE_DISPENSING],
                )
            ).rows,
    )

test.describe('処方 — EPS mock (院内処方 PIR14 / PIR16 / PIR15)', () => {
    let page: Page
    let drug: Drug
    let startedAt: Date
    let seqNo: number
    let rxId: string

    test.beforeAll(async ({ authedPage }) => {
        page = authedPage
        await routeEpsSettings(page)
        startedAt = await withDb(async (c) => (await c.query<{ now: Date }>('SELECT now()')).rows[0]!.now)

        const bearer = await captureBearer(page)
        const [inList, outList] = [await listYaku(page, bearer, true), await listYaku(page, bearer, false)]
        const inOnly = inList.find((a) => !outList.some((b) => a.trtCd === b.trtCd && a.trtSb === b.trtSb))
        test.skip(!inOnly, 'master 処方 không có thuốc chỉ-院内')
        drug = inOnly!

        await seedTestPatient({ patNo: PAT_NO })
        await withDb(async (c) => {
            await c.query(
                `INSERT INTO med_ins_inf (pat_no, medinsinf_no, ins_no, ins_mk, ins_seq, fm_type)
                 VALUES ($1, 1, '06123456', '記号', '123', 1)`,
                [PAT_NO],
            )
            await c.query('UPDATE insurance SET medinsinf_no = 1, bur_rate = 30 WHERE pat_no = $1', [PAT_NO])
            await c.query(
                `UPDATE person
                    SET att_dr = (SELECT att_dr FROM person WHERE att_dr > 0
                                  GROUP BY att_dr ORDER BY count(*) DESC LIMIT 1)
                  WHERE pat_no = $1`,
                [PAT_NO],
            )
        })
        await seedTreatmentRows(PAT_NO, TRT_DT, [
            { trtCd: 110, trtSb: 0, trtPt: 59, trtCnt: 1, dspTrt: '歯科再診料' },
            { trtCd: drug.trtCd, trtSb: drug.trtSb, trtPt: 0, trtCnt: 5, dspTrt: drug.name },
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
            if (startedAt) {
                await c.query('DELETE FROM oqs_rx WHERE req_dt >= $1', [startedAt])
                await c.query('DELETE FROM oqs_rx_deleted WHERE req_dt >= $1', [startedAt])
            }
        }).catch(() => {})
        await dropTestPatient(PAT_NO).catch(() => {})
        await releaseSharedPage(page)
    })

    test('F4 院内処方箋登録: PIR14 cấp 院内処方等ID, oqs_rx ghi if_id 2 + 処理件数, rx_inf chưa có nên không ghi (WINFORM-BUG)', async () => {
        await openTreatmentEntry(page, String(PAT_NO), TRT_DT)
        await ryoCells(page).first().click()
        await page.keyboard.press('Shift+F5')
        await expect(page).toHaveURL(new RegExp(`/prescriptions/${PAT_NO}\\?trtDt=${TRT_DT}`))
        await tab(page, '院内処方').click()
        await expect(page.getByText(drug.name).first()).toBeVisible({ timeout: 60_000 })
        await expect(rxIdBox(page)).toHaveValue('')
        await expect(fkey(page, 'F4')).toBeEnabled()

        const request = page.waitForRequest((r) => r.url().includes(`/api/tenant/eps/rx/${PAT_NO}/register`))
        await fkey(page, 'F4').click()
        const body = (await request).postDataJSON() as { rxType: number; seqNo: number }
        expect(body.rxType).toBe(RX_TYPE_DISPENSING)
        seqNo = body.seqNo

        expect(await nextDialogText(page, 'F4 院内')).toContain('処方箋登録正常終了しました。')
        await expectSeverity(page, 'info', 'insertOrUpdatePrescriptionInf ShowFreeMsg')
        await closeDialog(page, 'F4 院内')

        await expect(rxIdBox(page)).toHaveValue(GUID)
        rxId = await rxIdBox(page).inputValue()
        await expect(fkey(page, 'F7')).toBeEnabled()
        await expect(fkey(page, 'F8')).toBeEnabled()
        await captureFixedUi(page, 'rx-inhospital-f4-registered')

        expect(await rxInf()).toHaveLength(0)
        expect(await oqsRows(startedAt)).toEqual([
            { if_id: PIR14, result_cd: '1', result_number: 1, normal_number: 1, error_number: 0 },
        ])
    })

    test('F7 院内処方箋変更 khi rx_inf đã có (như 診療入力 đã lưu): PIR16 cấp ID mới, rx_inf ghi ID mới + rx_usage, 発行形態 rỗng', async () => {
        await withDb((c) =>
            c.query(
                `INSERT INTO rx_inf (pat_no, rx_type, trt_dt, seq_no, prescription_id) VALUES ($1, $2, $3, $4, $5)`,
                [PAT_NO, RX_TYPE_DISPENSING, TRT_DT, seqNo, rxId],
            ),
        )

        await fkey(page, 'F7').click()
        expect(await nextDialogText(page, 'F7 confirm')).toContain('処方箋を変更します。')
        await clickDialog(page, 'accept')
        expect(await nextDialogText(page, 'F7 院内')).toContain('処方箋更新正常終了しました。')
        await closeDialog(page, 'F7 院内')

        await expect(rxIdBox(page)).toHaveValue(GUID)
        const newId = await rxIdBox(page).inputValue()
        expect(newId).not.toBe(rxId)
        rxId = newId

        const rows = await rxInf()
        expect(rows).toHaveLength(1)
        expect(rows[0]).toMatchObject({ prescription_id: newId, issue_type: null, cancelled_at: null, usages: 1 })
        expect((await oqsRows(startedAt)).map((r) => r.if_id)).toEqual([PIR14, PIR16])
    })

    test('F8 院内処方箋取消: PIR15, 処方 tại phòng khám bị huỷ, 処方ID xoá trên màn hình', async () => {
        await fkey(page, 'F8').click()
        expect(await nextDialogText(page, 'F8 confirm')).toContain('処方箋を削除します。')
        await clickDialog(page, 'accept')
        expect(await nextDialogText(page, 'F8 院内')).toContain('処方箋取消正常終了しました。')
        await closeDialog(page, 'F8 院内')

        await expect(rxIdBox(page)).toHaveValue('')
        const rows = await rxInf()
        expect(rows).toHaveLength(1)
        expect(rows[0]!.cancelled_at).not.toBeNull()
        expect((await oqsRows(startedAt)).map((r) => [r.if_id, r.result_cd])).toEqual([
            [PIR14, '1'],
            [PIR16, '1'],
            [PIR15, '1'],
        ])
        await captureFixedUi(page, 'rx-inhospital-f8-cancelled')
    })
})
