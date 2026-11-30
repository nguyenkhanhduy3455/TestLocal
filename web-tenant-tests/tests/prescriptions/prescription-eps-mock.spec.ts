/**
 * 処方 (電子処方箋対応版, frm210002) — the EPS keys of the 院外処方 tab against the API's mock
 * 電子処方箋管理サービス (Development / Test only), for a 紙の処方箋:
 *   F4 処方箋登録 (PIR01) → ≪処方ID≫ click (PIR12) → F11 調剤結果取得 (DIM06) before and after the
 *   pharmacy dispensed → F7 処方箋変更 refused once dispensed (PIR03, EPSB1032W) → F8 処方箋削除
 *   (PIR02: EPS refuses with EPSB1032W, the 処方 is still cancelled locally, as the legacy does) →
 *   処方箋（患者選択） F2 調剤結果 (DIM04) saving the 調剤結果リスト onto rx_inf.
 *
 * F2 処方チェック right after F4: DMP01 once a day then DMP02 (both in oqs_rx), no duplicate of the
 * 処方 itself → a 成分重複 against a second 処方箋 of the patient registered through the API →
 * a DMP01 failure recorded today stops every later F2.
 *
 * The pharmacy side is played through POST /api/tenant/eps/mock/pharmacy/{id}/accept|dispense —
 * there is no real EPS behind it. The mock keeps its state in the API process only, so the spec
 * registers its own 処方箋 and never relies on an earlier run.
 *
 * Then an 電子処方箋: F4 refused without the doctor's 電子署名 token (checkCurrentToken) → F3 電子署名
 * (frm210008: F9 before signing in, F1 HPKI認証, the 再取得 prompt, F9 署名) → F4 signed through the
 * mock リモート署名 service → F5 引換券取得 (PIR06, the 控え PDF) → ログアウト, after which F7 asks for
 * the signature again → F8 処方箋削除 of the still-open 処方箋.
 *
 * `inp.rxScreenUse` and the OQS licences (oqs.licensure / oqs.licPrescription) are switched on by
 * rewriting the GET /tenant/settings response (no DB write).
 *
 * 残薬確認対応 is picked before the successful F4: EPS refuses a blank one (EPSB0007E), checked first.
 *
 * Data: one self-built patient (990240) with a 再診 row and one 院外-only drug on a day of the
 * PREVIOUS month. The tests write rx_inf / rx_usage / rx_detail, so they need TEST_ALLOW_SAVE=1;
 * afterAll deletes the patient and every rx row (and its archive).
 */
import { type Page } from '@playwright/test'

import { captureBearer } from '../_shared/agent-linkage'
import { captureFixedUi } from '../_shared/capture'
import { SEED_PAT_NO_BASE, dbEnabled, seedTestPatient, seedTreatmentRows, withDb } from '../_shared/db'
import { openTreatmentEntry, ryoCells } from '../_shared/entry'
import { TODAY_ISO, allowSave, trtDt } from '../_shared/env'
import { clickDialog, closeDialog, expectSeverity, nextDialogText, topDialog } from '../_shared/msgtbl'
import { expect, releaseSharedPage, test } from '../_shared/session'
import { dropTestPatient } from '../_shared/test-patient'

test.skip(!dbEnabled, 'Cần TEST_DB=1 để seed bệnh nhân test')
test.skip(!allowSave, 'Cần TEST_ALLOW_SAVE=1: F4 / F8 ghi rx_inf của bệnh nhân seed')

test.describe.configure({ mode: 'serial', timeout: 300_000 })

const PAT_NO = SEED_PAT_NO_BASE + 240
const [Y, M] = trtDt(TODAY_ISO).split('-').map(Number) as [number, number]
const TRT_DT = M === 1 ? `${Y - 1}-12-15` : `${Y}-${String(M - 1).padStart(2, '0')}-15`
/** SyohoCodes.RxTypeOutHospital. */
const RX_TYPE_OUT_HOSPITAL = 2
/** EPSCD006 1 = 調剤結果（有効）. */
const LIST_TYPE_VALID = '1'

interface RxYaku {
    trtCd: number
    trtSb: number
    lines: { dgCd: string; dgNm: string }[]
}
interface Drug {
    trtCd: number
    trtSb: number
    name: string
}
interface RxInfRow {
    prescription_id: string | null
    access_code: string | null
    issue_type: string | null
    cancelled_at: Date | null
    reception_pharmacy_name: string | null
    dispensing_result_list_type: string | null
}

const fkey = (page: Page, key: string) => page.locator(`[data-fkey="${key}"]`)
const tab = (page: Page, name: string) => page.getByRole('tab', { name })
const rxIdBox = (page: Page) => page.getByLabel('処方ID', { exact: true })
const exchangeBox = (page: Page) => page.locator('label:text-is("引換番号") + input')
const signDialog = (page: Page) => page.getByRole('dialog').filter({ hasText: '<<認証>>' })
const dispensingDialog = (page: Page) =>
    page.getByRole('dialog').filter({ hasText: '電子処方箋管理サービス状況' })
const checkDialog = (page: Page) => page.getByRole('dialog').filter({ hasText: 'チェック対象施設名' })

/** legacy EPS_IF_ID of the 重複投薬等チェック requests. */
const DMP01 = 39
const DMP02 = 41

interface OqsRxRow {
    if_id: number
    result_cd: string | null
    pat_no: number
}

/** oqs_rx rows of the 重複投薬等チェック since `from`, oldest first. */
const dmpRows = (from: Date) =>
    withDb(
        async (c) =>
            (
                await c.query<OqsRxRow>(
                    `SELECT if_id, result_cd, pat_no FROM oqs_rx
                      WHERE req_dt >= $1 AND if_id IN (39, 41, 43) ORDER BY req_dt, seq_no`,
                    [from],
                )
            ).rows,
    )

/** The 院外 rx_inf's check, and whether its date is today in Japan (the mock's CheckDate). */
const rxCheck = () =>
    withDb(
        async (c) =>
            (
                await c.query<{ cnt: number | null; today: boolean | null }>(
                    `SELECT check_result_cnt AS cnt,
                            check_date = (now() AT TIME ZONE 'Asia/Tokyo')::date AS today
                       FROM rx_inf WHERE pat_no = $1 AND trt_dt = $2 AND rx_type = $3 AND cancelled_at IS NULL`,
                    [PAT_NO, TRT_DT, RX_TYPE_OUT_HOSPITAL],
                )
            ).rows[0],
    )

/** Shift+F5 on 診療入力, then the 院外処方 tab with its drug. */
async function openOutHospital(page: Page, drugName: string) {
    await openTreatmentEntry(page, String(PAT_NO), TRT_DT)
    await ryoCells(page).first().click()
    await page.keyboard.press('Shift+F5')
    await expect(page).toHaveURL(new RegExp(`/prescriptions/${PAT_NO}\\?trtDt=${TRT_DT}`))
    await tab(page, '院外処方').click()
    await expect(page.getByText(drugName).first()).toBeVisible({ timeout: 60_000 })
}

/** 発行形態 and a 残薬確認対応 (EPS requires it). */
async function pickIssueForm(page: Page, issueForm: RegExp) {
    await page.locator('label:text-is("発行形態") + button[role="combobox"]').click()
    await page.getByRole('option', { name: issueForm }).click()
    await page.locator('label:text-is("残薬確認対応") + button[role="combobox"]').click()
    await page.getByRole('option').filter({ hasText: /\S/ }).first().click()
}

const doctorBox = (page: Page) => page.locator('label:text-is("保険医名") + button[role="combobox"]')
const issueFormBox = (page: Page) => page.locator('label:text-is("発行形態") + button[role="combobox"]')

/** 保険医名 options in combo order; picks the one at `pick` (default: keep) and closes the list. */
async function doctorOptions(page: Page, pick?: number): Promise<string[]> {
    await doctorBox(page).click()
    const names = (await page.getByRole('option').allTextContents()).map((t) => t.trim())
    if (pick === undefined) await page.keyboard.press('Escape')
    else await page.getByRole('option').nth(pick).click()
    return names
}

/**
 * frm210002.deletePrescriptionInf → ClearForm: every combo of the tab back on its first item —
 * 保険医名 on the first doctor whatever was chosen, 発行形態 on 電子処方箋 (OQSCD017's first row).
 */
async function expectClearedCombos(page: Page, firstDoctor: string) {
    await expect(doctorBox(page)).toHaveText(firstDoctor)
    await expect(issueFormBox(page)).toHaveText('電子処方箋')
}

/** 処方 screens + the OQS licences the 院外 EPS keys need, for this page only. */
async function routeEpsSettings(page: Page) {
    await page.route(/\/api\/tenant\/settings(\?|$)/, async (route) => {
        if (route.request().method() !== 'GET') return route.fallback()
        const res = await route.fetch()
        const json = (await res.json()) as { data?: { values?: Record<string, unknown> } }
        if (json.data?.values) {
            json.data.values['inp.rxScreenUse'] = true
            json.data.values['oqs.licensure'] = true
            json.data.values['oqs.licPrescription'] = true
        }
        await route.fulfill({ response: res, json })
    })
}

// accessToken chỉ nằm trong RAM của app nên page.request không tự mang bearer — truyền vào.
async function listYaku(page: Page, bearer: string, inHospital: boolean): Promise<Drug[]> {
    const q = `Grp=1&TrtDt=${TODAY_ISO}&AppDt=${TRT_DT}&InHospital=${inHospital}`
    const res = await page.request.get(`/api/tenant/syoho/rx-yaku?${q}`, { headers: { Authorization: bearer } })
    expect(res.ok(), `rx-yaku lỗi ${res.status()}`).toBe(true)
    const body = (await res.json()) as { data: RxYaku[] }
    return body.data
        .filter((y) => y.lines.length > 0 && y.lines[0]!.dgNm.trim() !== '')
        .map((y) => ({ trtCd: y.trtCd, trtSb: y.trtSb, name: y.lines[0]!.dgNm }))
}

const rxInf = () =>
    withDb(async (c) => {
        const r = await c.query<RxInfRow>(
            `SELECT prescription_id, access_code, issue_type, cancelled_at,
                    reception_pharmacy_name, dispensing_result_list_type
               FROM rx_inf
              WHERE pat_no = $1 AND trt_dt = $2 AND rx_type = $3
              ORDER BY id`,
            [PAT_NO, TRT_DT, RX_TYPE_OUT_HOSPITAL],
        )
        return r.rows
    })

test.describe('処方 — EPS mock (院外処方, 紙)', () => {
    let page: Page
    let bearer: string
    let drug: Drug
    let rxId: string
    /** DB clock when the spec began: every oqs_rx row after it is this spec's (one worker). */
    let startedAt: Date

    /** Plays the pharmacy on the mock EPS. */
    const pharmacy = async (action: 'accept' | 'dispense') => {
        const res = await page.request.post(`/api/tenant/eps/mock/pharmacy/${rxId}/${action}`, {
            headers: { Authorization: bearer },
            data: action === 'dispense' ? { hasMessage: false } : undefined,
        })
        expect(res.ok(), `mock pharmacy ${action} lỗi ${res.status()} (API không chạy ở Development?)`).toBe(true)
    }

    /** F11, then the 調剤結果 dialog's 電子処方箋管理サービス状況. */
    const openDispensing = async () => {
        await fkey(page, 'F11').click()
        const dlg = dispensingDialog(page)
        await expect(dlg).toBeVisible({ timeout: 30_000 })
        return dlg
    }

    test.beforeAll(async ({ authedPage }) => {
        page = authedPage
        await routeEpsSettings(page)
        startedAt = await withDb(async (c) => (await c.query<{ now: Date }>('SELECT now()')).rows[0]!.now)

        bearer = await captureBearer(page)
        const [inList, outList] = [await listYaku(page, bearer, true), await listYaku(page, bearer, false)]
        const outOnly = outList.find((b) => !inList.some((a) => a.trtCd === b.trtCd && a.trtSb === b.trtSb))
        test.skip(!outOnly, 'master 処方 không có thuốc chỉ-院外')
        drug = outOnly!

        await seedTestPatient({ patNo: PAT_NO })
        // F2 keys DMP01 on the 被保険者証 (EPSsiDMP01req reads _patData.medins of a non-公費単独 patient
        // without a check, so a patient without one only gets the NullReferenceException text).
        await withDb(async (c) => {
            await c.query(
                `INSERT INTO med_ins_inf (pat_no, medinsinf_no, ins_no, ins_mk, ins_seq, fm_type)
                 VALUES ($1, 1, '06123456', '記号', '123', 1)`,
                [PAT_NO],
            )
            await c.query('UPDATE insurance SET medinsinf_no = 1, bur_rate = 30 WHERE pat_no = $1', [PAT_NO])
        })
        // F4 sends the 処方 doctor (Prescription.DrNo): give the patient a real 主治医.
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

    test('F4 処方箋登録: EPS cấp 処方ID + 引換番号, rx_inf được ghi với 発行形態 紙', async () => {
        await openTreatmentEntry(page, String(PAT_NO), TRT_DT)
        await ryoCells(page).first().click()
        await page.keyboard.press('Shift+F5')
        await expect(page).toHaveURL(new RegExp(`/prescriptions/${PAT_NO}\\?trtDt=${TRT_DT}`))
        await tab(page, '院外処方').click()
        await expect(page.getByText(drug.name).first()).toBeVisible({ timeout: 60_000 })
        // 発行形態 defaults from mst_iin_1.med_type (often 電子); the mock flow is 紙 only.
        await page.locator('label:text-is("発行形態") + button[role="combobox"]').click()
        await page.getByRole('option', { name: '紙の処方箋' }).click()

        await expect(rxIdBox(page)).toHaveValue('')
        await expect(fkey(page, 'F7')).toBeDisabled()

        // 残薬確認対応 opens blank (OutHspOther: APPCD111 with a blank first row) and EPS requires it.
        await fkey(page, 'F4').click()
        const refused = await nextDialogText(page, 'F4 không có 残薬確認対応')
        expect(refused).toContain('EPSB0007E')
        expect(refused).toContain('残薬確認対応フラグ')
        await expectSeverity(page, 'error', 'frm210002.ePSsiPIR01req ShowErrorMsg E00100')
        await closeDialog(page, 'F4 không có 残薬確認対応')
        await expect(rxIdBox(page)).toHaveValue('')
        expect(await rxInf(), 'EPS từ chối thì không ghi rx_inf').toHaveLength(0)

        await page.locator('label:text-is("残薬確認対応") + button[role="combobox"]').click()
        await page.getByRole('option').filter({ hasText: /\S/ }).first().click()
        await fkey(page, 'F4').click()

        const text = await nextDialogText(page, 'F4 処方箋登録')
        expect(text).toContain('処方箋登録正常終了しました。')
        await expectSeverity(page, 'info', 'frm210002.ePSsiPIR01req ShowFreeMsg Information')
        await closeDialog(page, 'F4 処方箋登録')

        await expect(rxIdBox(page)).not.toHaveValue('')
        rxId = await rxIdBox(page).inputValue()
        await expect(exchangeBox(page)).toHaveValue(/^\d+$/)
        // setStatusFuncKey: a 処方ID swaps F4 for F7 / F8 / F11.
        await expect(fkey(page, 'F4')).toBeDisabled()
        await expect(fkey(page, 'F7')).toBeEnabled()
        await expect(fkey(page, 'F8')).toBeEnabled()
        await expect(fkey(page, 'F11')).toBeEnabled()

        const rows = await rxInf()
        expect(rows, 'một rx_inf 院外 cho ngày đó').toHaveLength(1)
        expect(rows[0]).toMatchObject({
            prescription_id: rxId,
            access_code: await exchangeBox(page).inputValue(),
            issue_type: '2',
            cancelled_at: null,
        })
    })

    test('≪処方ID≫ bấm được sau F4: tra lại EPS (PIR12) ra đúng 処方ID', async () => {
        const search = page.waitForResponse(
            (r) => r.url().includes(`/api/tenant/eps/rx/${PAT_NO}/id`) && r.request().method() === 'GET',
        )
        await page.getByRole('button', { name: '処方ID', exact: true }).click()
        expect((await search).ok()).toBe(true)
        await expect(rxIdBox(page)).toHaveValue(rxId)
    })

    /** The F2 body the screen sent: the 処方 the second 処方箋 below copies. */
    let checkBody: { drNo: number; leftoverMedicineFlg?: string | null; usages: unknown[] }

    test('F2 lần đầu trong ngày: DMP01 (ghi pat_no) rồi DMP02, đơn chính nó không bị tính trùng → 重複投薬等チェック正常終了しました', async () => {
        const t0 = await withDb(async (c) => (await c.query<{ now: Date }>('SELECT now()')).rows[0]!.now)
        await expect(fkey(page, 'F2')).toBeEnabled()

        const sent = page.waitForRequest(
            (r) => r.url().includes(`/api/tenant/eps/rx/${PAT_NO}/check`) && r.method() === 'POST',
        )
        await fkey(page, 'F2').click()
        checkBody = (await sent).postDataJSON() as typeof checkBody
        expect(await nextDialogText(page, 'F2 処方チェック')).toContain('重複投薬等チェック正常終了しました')
        await expectSeverity(page, 'info', 'EPSsiDMP02 ShowFreeMsg Information')
        await closeDialog(page, 'F2 処方チェック')
        await expect(checkDialog(page)).toBeHidden()

        // EPSsiDMP01 keeps the patient on its row; every other request leaves pat_no 0.
        expect(await dmpRows(t0)).toEqual([
            { if_id: DMP01, result_cd: '1', pat_no: PAT_NO },
            { if_id: DMP02, result_cd: '1', pat_no: 0 },
        ])
        // RxInf.updateCheckDateCheckCnt: the 処方 has a 処方箋ID, so the check is saved at once.
        expect(await rxCheck()).toEqual({ cnt: 0, today: true })
    })

    test('F2 khi bệnh nhân có 処方箋 khác cùng thuốc: không gửi lại DMP01, hiện 処方チェック結果 dòng 成分重複, rx_inf ghi 1 件', async () => {
        // A second 院外 処方箋 of the same patient (another day) through the API, the drug unchanged.
        const res = await page.request.post(`/api/tenant/eps/rx/${PAT_NO}/register`, {
            headers: { Authorization: bearer },
            data: {
                trtDt: TODAY_ISO,
                seqNo: 9,
                issueType: '2',
                drNo: checkBody.drNo,
                leftoverMedicineFlg: checkBody.leftoverMedicineFlg,
                usages: checkBody.usages,
            },
        })
        expect(res.ok(), `register thứ hai lỗi ${res.status()}`).toBe(true)
        expect(((await res.json()) as { data: { succeeded: boolean } }).data.succeeded).toBe(true)

        const t0 = await withDb(async (c) => (await c.query<{ now: Date }>('SELECT now()')).rows[0]!.now)
        await fkey(page, 'F2').click()
        const dlg = checkDialog(page)
        await expect(dlg).toBeVisible({ timeout: 30_000 })
        await expect(dlg.getByText('処方チェック結果').first()).toBeVisible()
        const headers = (await dlg.getByRole('columnheader').allTextContents()).map((t) => t.trim())
        expect(headers).toEqual(['メッセージ分類', '処方薬剤', 'チェック対象薬剤', 'チェック対象施設名', 'メッセージ'])
        const cells = (await dlg.getByRole('row').nth(1).getByRole('cell').allTextContents()).map((t) => t.trim())
        expect(cells).toHaveLength(5)
        expect(cells[0]).toBe('成分重複')
        expect(cells[1]).toBe(drug.name)
        expect(cells[2]).toBe(drug.name)
        expect(cells[3]).not.toBe('')
        expect(cells[4]).toBe('同一投与経路で成分が重複しています')
        await expect(dlg.getByRole('row')).toHaveCount(2)
        await captureFixedUi(dlg, 'rx-check-result-dialog')

        // A DMP01 answered earlier today stands: only the DMP02 goes out.
        expect(await dmpRows(t0)).toEqual([{ if_id: DMP02, result_cd: '1', pat_no: 0 }])
        expect(await rxCheck()).toEqual({ cnt: 1, today: true })

        await dlg.getByRole('button', { name: 'F10 戻る' }).click()
        await expect(dlg).toBeHidden()
    })

    test('F2 khi DMP01 hôm nay đã ghi lỗi: E00100 lỗi đó, không gửi gì, check của 処方 bị xoá trên màn hình', async () => {
        const failed = (sql: string) =>
            withDb((c) =>
                c.query(`UPDATE oqs_rx SET ${sql} WHERE if_id = $1 AND pat_no = $2 AND req_dt >= $3`, [
                    DMP01,
                    PAT_NO,
                    startedAt,
                ]),
            )
        await failed(`result_cd = '2', error_cd = 'EPSB3022W', error_msg = 'テストエラー'`)
        try {
            const t0 = await withDb(async (c) => (await c.query<{ now: Date }>('SELECT now()')).rows[0]!.now)
            await fkey(page, 'F2').click()
            expect(await nextDialogText(page, 'F2 khi DMP01 lỗi')).toContain('テストエラー(EPSB3022W）')
            await expectSeverity(page, 'error', 'btnF2_Click ShowErrorMsg E00100')
            await closeDialog(page, 'F2 khi DMP01 lỗi')
            expect(await dmpRows(t0)).toEqual([])
            // Nothing reached EPS, so rx_inf keeps the last check.
            expect(await rxCheck()).toEqual({ cnt: 1, today: true })
        } finally {
            await failed(`result_cd = '1', error_cd = NULL, error_msg = NULL`)
        }
    })

    test('F11 trước khi nhà thuốc nhận đơn: 薬局にて受付されていません。', async () => {
        const dlg = await openDispensing()
        await expect(dlg.getByLabel('電子処方箋管理サービス状況')).toHaveValue('薬局にて受付されていません。')
        await expect(dlg.getByLabel('受付薬局名称')).toHaveValue('')
        await dlg.getByRole('button', { name: 'F10 戻る' }).click()
        await expect(dlg).toBeHidden()
    })

    test('F11 sau khi nhà thuốc cấp phát: 調剤済, tên nhà thuốc, lưới 投薬 có thuốc đã kê', async () => {
        await pharmacy('accept')
        await pharmacy('dispense')

        const dlg = await openDispensing()
        await expect(dlg.getByLabel('電子処方箋管理サービス状況')).toHaveValue('薬局にて調剤済です。')
        await expect(dlg.getByLabel('受付薬局名称')).toHaveValue('モック薬局')
        await expect(dlg.getByRole('cell', { name: drug.name, exact: true })).toBeVisible()
        await dlg.getByRole('button', { name: 'F10 戻る' }).click()
        await expect(dlg).toBeHidden()

        // ePSsiDIM06req → updateRxInfReception.
        expect((await rxInf())[0]?.reception_pharmacy_name).toBe('モック薬局')
    })

    test('F7 処方箋変更 sau khi đã cấp phát: EPS từ chối EPSB1032W, 処方ID giữ nguyên', async () => {
        await fkey(page, 'F7').click()
        expect(await nextDialogText(page, 'F7 Q00100')).toContain('処方箋を変更します。')
        await clickDialog(page, 'accept')

        const text = await nextDialogText(page, 'F7 処方箋変更')
        expect(text).toContain('EPSB1032W')
        await expectSeverity(page, 'error', 'frm210002.ePSsiPIR03req ShowErrorMsg E00100')
        await closeDialog(page, 'F7 処方箋変更')
        await expect(rxIdBox(page)).toHaveValue(rxId)
    })

    test('F8 処方箋削除 sau khi đã cấp phát: báo EPSB1032W nhưng vẫn huỷ 処方 tại phòng khám', async () => {
        // A doctor other than the first, so the ClearForm reset below is observable.
        const doctors = await doctorOptions(page)
        expect(doctors.length, '保険医名 needs 2+ doctors').toBeGreaterThan(1)
        await doctorOptions(page, doctors.length - 1)
        await expect(doctorBox(page)).toHaveText(doctors[doctors.length - 1]!)
        await fkey(page, 'F8').click()
        expect(await nextDialogText(page, 'F8 Q00100')).toContain('処方箋を削除します。')
        await clickDialog(page, 'accept')

        expect(await nextDialogText(page, 'F8 EPS')).toContain('EPSB1032W')
        await expectSeverity(page, 'error', 'frm210002.ePSsiPIR02req ShowErrorMsg E00100')
        // The 取消 notice follows at once, so the first box is not waited out.
        await clickDialog(page, 'accept')
        await expect(topDialog(page)).toContainText('処方箋取消正常終了しました。', { timeout: 30_000 })
        await expectSeverity(page, 'info', 'frm210002.deletePrescriptionInf ShowFreeMsg Information')
        await closeDialog(page, 'F8 処方箋削除')

        // ClearForm: the tab is a blank 処方 again.
        await expect(rxIdBox(page)).toHaveValue('')
        await expect(page.getByRole('button', { name: '処方ID', exact: true })).toHaveCount(0)
        await expectClearedCombos(page, doctors[0]!)
        const rows = await rxInf()
        expect(rows).toHaveLength(1)
        expect(rows[0]?.cancelled_at, 'rx_inf.cancelled_at').not.toBeNull()
    })

    test('処方箋（患者選択） F2 調剤結果: lưu 調剤結果リスト của EPS vào rx_inf', async () => {
        await page.goto('/prescriptions', { waitUntil: 'domcontentloaded' })
        await expect(fkey(page, 'F2')).toContainText('調剤結果')
        await expect(fkey(page, 'F2')).toBeEnabled({ timeout: 30_000 })
        await fkey(page, 'F2').click()

        const text = await nextDialogText(page, 'F2 調剤結果')
        expect(text).toContain('処方箋ステータスと調剤結果リストの更新正常に完了しました')
        await closeDialog(page, 'F2 調剤結果')

        expect((await rxInf())[0]?.dispensing_result_list_type).toBe(LIST_TYPE_VALID)
    })

    test.describe('電子処方箋 + 電子署名 mock', () => {
        let eRxId: string

        // The mock keeps 電子署名 tokens in the API process across runs: start with no doctor signed in.
        test.beforeAll(async () => {
            const res = await page.request.get('/api/tenant/mst-iin-2?userKbn=0', { headers: { Authorization: bearer } })
            expect(res.ok(), `mst-iin-2 lỗi ${res.status()}`).toBe(true)
            const doctors = ((await res.json()) as { data: { userNo: number }[] }).data
            for (const { userNo } of doctors) {
                const out = await page.request.post(`/api/tenant/eps/sign/${userNo}/logout`, {
                    headers: { Authorization: bearer },
                })
                expect(out.ok(), `logout ${userNo} lỗi ${out.status()}`).toBe(true)
            }
        })

        test('F4 電子 khi bác sĩ chưa có token 電子署名: E00100 yêu cầu bấm F3', async () => {
            await openOutHospital(page, drug.name)
            await pickIssueForm(page, /電子/)
            await expect(fkey(page, 'F3')).toBeEnabled()
            await fkey(page, 'F4').click()

            const text = await nextDialogText(page, 'F4 không có token')
            expect(text).toContain('電子署名が取得できません')
            expect(text).toContain('[F3 電子署名]ボタンを押下して、電子署名してください。')
            await expectSeverity(page, 'error', 'frm210002.checkCurrentToken ShowErrorMsg E00100')
            await closeDialog(page, 'F4 không có token')
            await expect(rxIdBox(page)).toHaveValue('')
        })

        // frm210002 setStatusFuncKeyByIssueType (WINFORM-BUG): picking 電子 lights F3 / F5 from the
        // 発行形態 alone, 処方ID or not; the next tab change re-runs setStatusFuncKey (FlaUI K4 / K6).
        test('発行形態 電子 vừa chọn: F5 bật dù 処方ID trống, F5 báo 処方IDがありません。, đổi tab quay lại thì F5 tắt', async () => {
            await expect(rxIdBox(page)).toHaveValue('')
            await expect(fkey(page, 'F5')).toBeEnabled()
            await expect(fkey(page, 'F6')).toBeDisabled()
            await captureFixedUi(page, 'rx-issue-pick-f5-enabled')

            await fkey(page, 'F5').click()
            expect(await nextDialogText(page, 'F5 không có 処方ID')).toContain('処方IDがありません。')
            await expectSeverity(page, 'warning', 'frm210002.btnF5_Click ShowWarningMsg')
            await closeDialog(page, 'F5 không có 処方ID')

            await tab(page, '院内処方').click()
            await tab(page, '院外処方').click()
            await expect(issueFormBox(page)).toHaveText('電子処方箋')
            await expect(fkey(page, 'F5')).toBeDisabled()
            await expect(fkey(page, 'F3')).toBeEnabled()
            await captureFixedUi(page, 'rx-issue-pick-f5-after-tab-switch')
        })

        test('F3 電子署名: F9 khi chưa đăng nhập lỗi, F1 HPKI lấy token, hỏi 再取得 (No giữ token), F9 lưu', async () => {
            await fkey(page, 'F3').click()
            const dlg = signDialog(page)
            await expect(dlg).toBeVisible({ timeout: 30_000 })
            await expect(dlg.getByLabel('状態')).toHaveValue('無効')
            await expect(dlg.getByLabel('有効期限')).toHaveValue('未確認')

            await dlg.getByRole('button', { name: 'F9 署名' }).click()
            expect(await nextDialogText(page, 'F9 chưa đăng nhập')).toContain('まだログインしていません。')
            await expectSeverity(page, 'error', 'frm210008.btnF9_Click ShowErrorMsg E00100')
            await closeDialog(page, 'F9 chưa đăng nhập')

            await dlg.getByRole('button', { name: 'F1 HPKI認証' }).click()
            await expect(dlg.getByLabel('状態')).toHaveValue('有効')
            await expect(dlg.getByLabel('トークン')).not.toHaveValue('')
            await expect(dlg.getByLabel('有効期限')).toHaveValue(/年.+月.+日.+時.+分.+秒$/)
            const token = await dlg.getByLabel('トークン').inputValue()

            // CanSkipAuth: a live token asks before signing in again; いいえ keeps it.
            await dlg.getByRole('button', { name: 'F1 HPKI認証' }).click()
            expect(await nextDialogText(page, 'F1 再取得')).toContain('まで有効なトークンがありますが再取得しますか？')
            await clickDialog(page, 'decline')
            await expect(dlg.getByLabel('トークン')).toHaveValue(token)

            await dlg.getByRole('button', { name: 'F9 署名' }).click()
            await expect(dlg).toBeHidden()
        })

        test('F4 電子: ký qua mock rồi đăng ký, rx_inf ghi 発行形態 電子, F5 bật', async () => {
            await fkey(page, 'F4').click()
            const text = await nextDialogText(page, 'F4 電子')
            expect(text).toContain('処方箋登録正常終了しました。')
            await closeDialog(page, 'F4 電子')

            await expect(rxIdBox(page)).not.toHaveValue('')
            eRxId = await rxIdBox(page).inputValue()
            await expect(fkey(page, 'F5')).toBeEnabled()
            const live = (await rxInf()).filter((r) => r.cancelled_at === null)
            expect(live).toHaveLength(1)
            expect(live[0]).toMatchObject({ prescription_id: eRxId, issue_type: '1' })
        })

        test('F5 引換券取得: 処方内容（控え） mở PDF ở tab mới', async () => {
            const copy = page.waitForResponse((r) => r.url().includes(`/api/tenant/eps/rx/copy/${eRxId}`))
            const popup = page.waitForEvent('popup')
            await fkey(page, 'F5').click()
            const body = (await (await copy).json()) as { data: { pdfBase64: string | null } }
            expect(Buffer.from(body.data.pdfBase64 ?? '', 'base64').subarray(0, 4).toString()).toBe('%PDF')
            expect(await nextDialogText(page, 'F5 控え')).toContain('処方内容（控え）取得正常終了しました。')
            await closeDialog(page, 'F5 控え')
            // Headless Chromium hands a PDF blob to the download path, so only the new tab is checked.
            await (await popup).close()
        })

        test('F5 ghi oqs_rx như OQS_RX: 1 dòng PIR06 (if_id 16), seq_no nối tiếp trong ngày, result_cd 1', async () => {
            const PIR06 = 16
            const { max_seq: before, now: t0 } = await withDb(
                async (c) =>
                    (
                        await c.query<{ max_seq: number; now: Date }>(
                            `SELECT COALESCE(MAX(seq_no), 0)::int AS max_seq, now() AS now FROM oqs_rx
                              WHERE if_id = $1
                                AND (req_dt AT TIME ZONE 'Asia/Tokyo')::date = (now() AT TIME ZONE 'Asia/Tokyo')::date`,
                            [PIR06],
                        )
                    ).rows[0]!,
            )

            const popup = page.waitForEvent('popup')
            await fkey(page, 'F5').click()
            expect(await nextDialogText(page, 'F5 控え (oqs_rx)')).toContain('処方内容（控え）取得正常終了しました。')
            await closeDialog(page, 'F5 控え (oqs_rx)')
            await (await popup).close()

            const rows = await withDb(
                async (c) =>
                    (
                        await c.query(
                            `SELECT if_id, seq_no, result_cd, error_cd, error_msg, pat_no,
                                    res_dt IS NOT NULL AS answered, created_by IS NOT NULL AS by_user
                               FROM oqs_rx WHERE req_dt >= $1 ORDER BY req_dt`,
                            [t0],
                        )
                    ).rows,
            )
            expect(rows).toEqual([
                {
                    if_id: PIR06,
                    seq_no: before + 1,
                    result_cd: '1',
                    error_cd: null,
                    error_msg: null,
                    pat_no: 0,
                    answered: true,
                    by_user: true,
                },
            ])
        })

        test('ログアウト rồi F7: lại yêu cầu 電子署名 trước cả khi gửi EPS', async () => {
            await fkey(page, 'F3').click()
            const dlg = signDialog(page)
            await expect(dlg.getByLabel('状態')).toHaveValue('有効', { timeout: 30_000 })
            await dlg.getByRole('button', { name: 'ログアウト' }).click()
            expect(await nextDialogText(page, 'ログアウト')).toContain('ログアウトしました。')
            await expectSeverity(page, 'info', 'frm210008.clearToken ShowFreeMsg Information')
            await closeDialog(page, 'ログアウト')
            await expect(dlg.getByLabel('状態')).toHaveValue('無効')
            await dlg.getByRole('button', { name: 'F10 戻る' }).click()
            await expect(dlg).toBeHidden()

            await fkey(page, 'F7').click()
            expect(await nextDialogText(page, 'F7 Q00100')).toContain('処方箋を変更します。')
            await clickDialog(page, 'accept')
            expect(await nextDialogText(page, 'F7 không có token')).toContain('電子署名が取得できません')
            await closeDialog(page, 'F7 không có token')
            await expect(rxIdBox(page)).toHaveValue(eRxId)
        })

        test('F8 処方箋削除 đơn điện tử chưa ai nhận: EPS huỷ, 処方 tại phòng khám bị huỷ', async () => {
            await fkey(page, 'F8').click()
            await clickDialog(page, 'accept') // Q00100 処方箋を削除します。
            expect(await nextDialogText(page, 'F8 電子')).toContain('処方箋取消正常終了しました。')
            await closeDialog(page, 'F8 電子')
            await expect(rxIdBox(page)).toHaveValue('')
            expect((await rxInf()).filter((r) => r.cancelled_at === null)).toHaveLength(0)
        })
    })
})
