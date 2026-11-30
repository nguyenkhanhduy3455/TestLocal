import { type Locator, type Page } from '@playwright/test'

import { captureFixedUi } from '../_shared/capture'
import { dbEnabled, withDb } from '../_shared/db'
import { installOverlayHandlers } from '../_shared/overlays'
import { expect, releaseSharedPage, test } from '../_shared/session'
import { makeStep } from '../_shared/step'
import { createTestPatient, dropTestPatient } from '../_shared/test-patient'

/**
 * 診療チェック: 処置チェック (frm301001) + オンライン資格確認 (frm301003) qua MOCK gateway (Development):
 *
 *  · Seed 4 bệnh nhân clone từ 11515 (医療保険 06120620, 3割 本人), có trn_status + trn_trn ở tháng 2027-03
 *    (tháng không có dữ liệu thật): 990331 khám ngày 3 và 5, 3 người còn lại ngày 3. Đuôi 被保険者証番号 quyết
 *    định câu MOCK: 7777 → 2割 (負担割合変更あり), 9999 → 該当資格なし, 8888 → từ chối (ProcessingResultMessage).
 *  · F2: một OQSmuquc01req cho mỗi 診療日 (2 yêu cầu), oqs_qucres_monthly ghi 5 dòng, lưới xếp lại theo 診療日 →
 *    患者番号, timer 30 s tải kết quả (lần đầu MOCK trả 処理中) ⇒ chờ tới ~100 s.
 *
 * CHẠY CẢ FILE (serial, 1 page chung):
 *     TEST_DB=1 TEST_ALLOW_SAVE=1 npx playwright test tests/dialogs-management/oqs-monthly-check.spec.ts --workers=1
 */

const TEMPLATE_PAT_NO = 11515
const MONTH = '202703'
const IF = { request: 5, download: 7 } as const
const RESULT_TIMEOUT = 100_000

const PATIENTS = [
    { patNo: 990331, name: '月次　一郎', kana: 'ｹﾞｯｼﾞ ｲﾁﾛｳ', number: '27909', days: [3, 5] },
    { patNo: 990332, name: '月次　二郎', kana: 'ｱｱ ｼﾞﾛｳ', number: '127777', days: [3] },
    { patNo: 990333, name: '月次　三郎', kana: 'ﾜﾜ ｻﾌﾞﾛｳ', number: '129999', days: [3] },
    { patNo: 990334, name: '月次　四郎', kana: 'ｶｶ ｼﾛｳ', number: '128888', days: [3] },
] as const
const PAT_NOS = PATIENTS.map((p) => p.patNo)

test.skip(!dbEnabled, 'Cần TEST_DB=1 để seed bệnh nhân / trn_trn / trn_status')
test.describe.configure({ mode: 'serial' })

async function cleanOqs(since: Date) {
    await withDb(async (c) => {
        await c.query('DELETE FROM oqs_qucres_monthly WHERE pat_no = ANY($1)', [PAT_NOS])
        await c.query('DELETE FROM oqs_qucres_monthly_deleted WHERE pat_no = ANY($1)', [PAT_NOS]).catch(() => {})
        await c.query('DELETE FROM oqs_quc_res WHERE if_id = $1 AND pat_no = ANY($2)', [IF.request, PAT_NOS])
        await c.query('DELETE FROM oqs_qucres_result WHERE pat_no = ANY($1)', [PAT_NOS])
        await c.query('DELETE FROM oqs_ctrl WHERE if_id = ANY($1) AND req_dt >= $2', [[IF.request, IF.download], since])
    })
}

test.describe('診療チェック (frm301001 / frm301003) — 資格確認一括照会 theo 診療日 qua MOCK', () => {
    let page: Page
    let step: () => Promise<void>
    let disposeOverlays: (() => Promise<void>) | undefined
    let startedAt: Date

    const alert = () => page.getByRole('alertdialog')
    const grid = () => page.getByRole('grid', { name: 'オンライン資格確認一覧' })
    const rows = () => grid().getByRole('row').filter({ has: page.getByRole('gridcell') })
    const cellOf = (row: Locator, index: number) => row.getByRole('gridcell').nth(index)
    const COL = { patNo: 0, patNm: 1, rcpType: 2, insurer: 3, number: 5, day: 9, validity: 10, limit: 11 } as const

    async function expectAlertThen(button: 'OK' | 'キャンセル', capture: string | null, ...texts: string[]) {
        const a = alert()
        await expect(a).toBeVisible({ timeout: 20000 })
        for (const t of texts) await expect(a.getByText(t, { exact: false })).toBeVisible()
        await step()
        if (capture) await captureFixedUi(page, capture)
        await a.getByRole('button', { name: button }).click()
        await expect(a.getByText(texts[0], { exact: false })).toBeHidden({ timeout: 10000 })
    }

    async function dbRows<T extends Record<string, unknown>>(sql: string, params: unknown[]) {
        return withDb(async (c) => (await c.query<T>(sql, params)).rows)
    }

    async function typeMonth(year: string, month: string) {
        const field = page.getByRole('group', { name: '診療年月' })
        await field.getByRole('textbox', { name: '和暦年', exact: true }).fill(year)
        const m = field.getByRole('textbox', { name: '月', exact: true })
        await m.fill(month)
        await m.press('Tab')
    }

    test.beforeAll(async ({ authedPage }) => {
        startedAt = new Date(Date.now() - 1000)
        const today = new Date().toISOString().slice(0, 10)
        const taken = await dbRows<{ n: string }>(
            `SELECT (SELECT count(*) FROM trn_status WHERE sinryo_ym IN ('202703', '202704') AND pat_no <> ALL($1))
                  + (SELECT count(*) FROM trn_trn WHERE trt_dt >= DATE '2027-03-01' AND trt_dt < DATE '2027-05-01'
                     AND pat_no <> ALL($1)) AS n`,
            [PAT_NOS],
        )
        expect(Number(taken[0].n), 'tháng 2027-03 / 04 phải không có dữ liệu thật').toBe(0)

        let seq = 990331000
        for (const p of PATIENTS) {
            await createTestPatient(today, { patNo: p.patNo, templatePatNo: TEMPLATE_PAT_NO })
            await withDb(async (c) => {
                await c.query('UPDATE insurance SET pat_nm = $2, pat_kn = $3 WHERE pat_no = $1', [p.patNo, p.name, p.kana])
                await c.query('UPDATE med_ins_inf SET ins_seq = $2 WHERE pat_no = $1', [p.patNo, p.number])
                await c.query(
                    `INSERT INTO trn_status (pat_no, pat_sb, sinryo_ym, seikyu_ym, miraiin_kbn, jihi_flg)
                     VALUES ($1, 1, $2, $2, 0, 0)`,
                    [p.patNo, MONTH],
                )
                for (const day of p.days) {
                    seq += 1
                    await c.query(
                        `INSERT INTO trn_trn
                         SELECT (jsonb_populate_record(NULL::trn_trn, to_jsonb(t) || jsonb_build_object(
                             'id', uuidv7(), 'pat_no', $1::int, 'trt_dt', $2::date, 'seq', $3::int,
                             'pat_br', (SELECT min(pat_br) FROM insurance WHERE pat_no = $1)))).*
                         FROM trn_trn t WHERE t.pat_no = $4 LIMIT 1`,
                        [p.patNo, `2027-03-${String(day).padStart(2, '0')}`, seq, TEMPLATE_PAT_NO],
                    )
                }
            })
        }

        page = authedPage
        disposeOverlays = await installOverlayHandlers(page, {})
        step = makeStep(page)

        // オンライン資格確認 licence: F2 chỉ bật khi oqs.licensure.
        await page.route('**/tenant/settings?*', async (route) => {
            const response = await route.fetch()
            const json = await response.json()
            if (json?.data?.values && route.request().url().includes('licensure')) {
                json.data.values['oqs.licensure'] = true
            }
            await route.fulfill({ response, json })
        })
    })

    test.afterAll(async () => {
        await page.unroute('**/tenant/settings?*').catch(() => {})
        await disposeOverlays?.()
        await releaseSharedPage(page)
        await cleanOqs(startedAt).catch(() => {})
        for (const patNo of PAT_NOS) await dropTestPatient(patNo).catch(() => {})
    })

    test('TC-1 — 処置チェック: 5 保険区分 tick sẵn, チェック開始 tắt, F2 mở オンライン資格確認', async () => {
        await page.goto('/treatments/review', { waitUntil: 'domcontentloaded' })
        await expect(page.getByRole('heading', { name: /処 置 チ ェ ッ ク/ })).toBeVisible({ timeout: 30000 })
        for (const name of ['社保本人', '社保家族', '公費単独', '国保', '後期高齢者']) {
            await expect(page.getByRole('checkbox', { name })).toBeChecked()
        }
        await expect(page.getByRole('button', { name: 'チェック開始' })).toBeDisabled()
        await expect(page.getByRole('combobox', { name: 'チェックタイプ' })).toContainText('ALL')
        await step()
        await captureFixedUi(page, 'treatment-check-criteria')

        await page.keyboard.press('F2')
        await expect(page.getByRole('heading', { name: /オ ン ラ イ ン 資 格 確 認/ })).toBeVisible({ timeout: 20000 })
        await expect(rows()).toHaveCount(0)
        await expect(page.getByRole('button', { name: 'F2 資格確認' })).toBeEnabled()
    })

    test('TC-2 — tháng không có dữ liệu (2027-04) → 検索 → E00003', async () => {
        await typeMonth('9', '4')
        await page.getByRole('button', { name: '検索', exact: true }).click()
        await expectAlertThen('OK', null, '該当データがありません。')
        await expect(rows()).toHaveCount(0)
    })

    test('TC-3 — 2027-03 → End (検索): 5 dòng theo 患者番号 → 診療日; dòng ngày 5 của 990331 gộp ô', async () => {
        await typeMonth('9', '3')
        await page.keyboard.press('End')
        await expect(rows()).toHaveCount(5, { timeout: 20000 })
        const first = rows().nth(0)
        const second = rows().nth(1)
        await expect(cellOf(first, COL.patNo)).toHaveText('990331')
        await expect(cellOf(first, COL.day)).toHaveText('3')
        await expect(cellOf(first, COL.insurer)).toHaveText('06120620')
        // Cùng bệnh nhân / cùng 保険 với dòng trên ⇒ 患者番号..枝番 để trống.
        await expect(cellOf(second, COL.patNo)).toHaveText('')
        await expect(cellOf(second, COL.patNm)).toHaveText('')
        await expect(cellOf(second, COL.number)).toHaveText('')
        await expect(cellOf(second, COL.day)).toHaveText('5')
        await expect(cellOf(rows().nth(2), COL.patNo)).toHaveText('990332')
        await expect(cellOf(first, COL.validity)).toHaveText('')
        await step()
        await captureFixedUi(page, 'oqs-monthly-check-search')
    })

    test('TC-4 — click tiêu đề 氏名: xếp theo カナ tăng rồi giảm', async () => {
        const header = grid().getByRole('columnheader', { name: '氏　　名' })
        await header.click()
        await expect(cellOf(rows().nth(0), COL.patNo)).toHaveText('990332') // ｱｱ
        await expect(cellOf(rows().nth(1), COL.patNo)).toHaveText('990334') // ｶｶ
        await header.click()
        await expect(cellOf(rows().nth(0), COL.patNo)).toHaveText('990333') // ﾜﾜ
    })

    test('TC-5 — F2 → Q00100: 1 yêu cầu / 診療日, lưới xếp 診療日 → 患者番号, timer tô kết quả', async () => {
        await page.keyboard.press('F2')
        await expectAlertThen('OK', 'oqs-monthly-check-f2-confirm', '一括資格確認要求を行います。')

        await expect(cellOf(rows().nth(0), COL.patNo)).toHaveText('990331')
        await expect(cellOf(rows().nth(3), COL.patNo)).toHaveText('990334')
        await expect(cellOf(rows().nth(4), COL.patNo)).toHaveText('990331')
        await expect(cellOf(rows().nth(4), COL.day)).toHaveText('5')

        await expect
            .poll(async () => (await dbRows('SELECT 1 FROM oqs_qucres_monthly WHERE pat_no = ANY($1)', [PAT_NOS])).length, {
                timeout: 20000,
            })
            .toBe(5)
        const links = await dbRows<{ pat_no: number; trt_dt: string; seq_no: number }>(
            `SELECT pat_no, to_char(trt_dt, 'YYYY-MM-DD') AS trt_dt, seq_no FROM oqs_qucres_monthly
             WHERE pat_no = ANY($1) ORDER BY trt_dt, pat_no`,
            [PAT_NOS],
        )
        expect(new Set(links.filter((l) => l.trt_dt === '2027-03-03').map((l) => l.seq_no)).size).toBe(1)
        expect(links.find((l) => l.trt_dt === '2027-03-05')?.seq_no).not.toBe(links[0].seq_no)
        const requests = await dbRows('SELECT 1 FROM oqs_ctrl WHERE if_id = $1 AND req_dt >= $2', [IF.request, startedAt])
        expect(requests, 'một yêu cầu cho mỗi 診療日').toHaveLength(2)

        const validity = (index: number) => cellOf(rows().nth(index), COL.validity)
        await expect(validity(0)).toHaveText('有効', { timeout: RESULT_TIMEOUT })
        await expect(validity(4)).toHaveText('有効', { timeout: RESULT_TIMEOUT })
        await expect(validity(0)).not.toHaveClass(/text-red-600/)
        await expect(validity(1)).toHaveText('有効（負担割合変更あり）')
        await expect(validity(1)).toHaveClass(/text-red-600/)
        await expect(validity(2)).toHaveText('該当資格なし')
        await expect(validity(2)).toHaveClass(/text-red-600/)
        await expect(validity(3)).toHaveText('照会対象の資格情報が見つかりません。（モック）')
        await expect(validity(3)).toHaveClass(/text-red-600/)
        await step()
        await captureFixedUi(page, 'oqs-monthly-check-results')
    })

    test('TC-6 — F5 患者登録 dòng 990332 → 戻る: màn hiện lại như cũ (lưới + kết quả)', async () => {
        await cellOf(rows().nth(1), COL.patNm).click()
        await page.keyboard.press('F5')
        // String(patNo) như mọi nơi khác của app ⇒ URL mang chuỗi JSON "990332".
        await expect(page).toHaveURL(/patients\/registration\?patientNo=%22990332%22/, { timeout: 20000 })
        // Route lazy-load: lưới cũ còn trên màn tới khi 患者登録 hiện, đợi heading của nó rồi mới F10.
        await expect(page.getByRole('heading', { name: '患者登録', level: 1 })).toBeVisible({ timeout: 60000 })
        await step()
        await captureFixedUi(page, 'oqs-monthly-check-f5-registration')
        await page.keyboard.press('F10')
        await expect(page.getByRole('heading', { name: /オ ン ラ イ ン 資 格 確 認/ })).toBeVisible({ timeout: 20000 })
        await expect(rows()).toHaveCount(5)
        await expect(cellOf(rows().nth(1), COL.validity)).toHaveText('有効（負担割合変更あり）')
        await expect(rows().nth(1)).toHaveAttribute('aria-selected', 'true')
    })

    test('TC-7 — F10 戻る về 処置チェック', async () => {
        await page.keyboard.press('F10')
        await expect(page.getByRole('heading', { name: /処 置 チ ェ ッ ク/ })).toBeVisible({ timeout: 20000 })
    })
})
