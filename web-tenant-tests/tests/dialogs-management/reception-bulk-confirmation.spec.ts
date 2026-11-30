import { type Locator, type Page } from '@playwright/test'

import { captureFixedUi } from '../_shared/capture'
import { dbEnabled, withDb } from '../_shared/db'
import { installOverlayHandlers } from '../_shared/overlays'
import { expect, releaseSharedPage, test } from '../_shared/session'
import { makeStep } from '../_shared/step'
import { createTestPatient, dropTestPatient } from '../_shared/test-patient'

/**
 * 受付患者一覧 (frm208001) + 資格確認一括照会 (OQSmuquc01/02) qua MOCK gateway (Development):
 *
 *  · Seed 6 bệnh nhân clone từ 11515 (医療保険 06120620 / 27909, 3割 本人). Đuôi 被保険者証番号 quyết định
 *    câu MOCK trả: 7777 → 2割 (負担割合変更あり), 6666 → 家族 (本人家族変更あり), 9999 → 該当資格なし,
 *    8888 → từ chối (ProcessingResultMessage), còn lại 有効.
 *  · 5 người đầu có 受付 hôm nay (990321 chờ 45 phút → 待ち時間 đỏ); 990321 + 990322 có 予約 ngày 2027-03-15
 *    (ngày không có 予約 thật nào, để F2 tab 予約 không gửi bệnh nhân thật).
 *  · Timer 30 s: lần tải đầu MOCK trả 処理中, lần sau mới có kết quả ⇒ chờ tới ~90 s.
 *  · WINFORM-BUG port nguyên: F2 tab 受付 không tick gì vẫn hỏi Q00100 (chỉ lưới rỗng mới E00021).
 *
 * CHẠY CẢ FILE (serial, 1 page chung):
 *     TEST_DB=1 TEST_ALLOW_SAVE=1 npx playwright test tests/dialogs-management/reception-bulk-confirmation.spec.ts --workers=1
 */

const TEMPLATE_PAT_NO = 11515
const RESERVE_DATE = '2027-03-15'
const IF = { request: 5, download: 7 } as const
const RESULT_TIMEOUT = 100_000

const PATIENTS = [
    { patNo: 990321, name: '受付　一郎', number: '27909' },
    { patNo: 990322, name: '受付　二郎', number: '127777' },
    { patNo: 990323, name: '受付　三郎', number: '126666' },
    { patNo: 990324, name: '受付　四郎', number: '129999' },
    { patNo: 990325, name: '受付　五郎', number: '128888' },
    { patNo: 990326, name: '受付　六郎', number: '27909' },
] as const
const PAT_NOS = PATIENTS.map((p) => p.patNo)
const VISITORS = PAT_NOS.slice(0, 5)
const NEW_VISITOR = PATIENTS[5]

test.skip(!dbEnabled, 'Cần TEST_DB=1 để seed bệnh nhân / 受付 / 予約')
test.describe.configure({ mode: 'serial' })

async function cleanOqs(since: Date) {
    await withDb(async (c) => {
        await c.query('DELETE FROM oqs_quc_res WHERE if_id = $1 AND pat_no = ANY($2)', [IF.request, PAT_NOS])
        await c.query('DELETE FROM oqs_qucres_result WHERE pat_no = ANY($1)', [PAT_NOS])
        await c.query('DELETE FROM oqs_ctrl WHERE if_id = ANY($1) AND req_dt >= $2', [[IF.request, IF.download], since])
    })
}

test.describe('受付患者一覧 (frm208001) — 資格確認一括照会 qua MOCK', () => {
    let page: Page
    let step: () => Promise<void>
    let disposeOverlays: (() => Promise<void>) | undefined
    let startedAt: Date

    const alert = () => page.getByRole('alertdialog')
    const grid = (name: '受付一覧' | '予約一覧') => page.getByRole('grid', { name })
    const rows = (name: '受付一覧' | '予約一覧') =>
        grid(name).getByRole('row').filter({ has: page.getByRole('gridcell') })
    const visitRow = (patNo: number) => rows('受付一覧').filter({ hasText: String(patNo) })
    const tick = (patNo: number) => page.getByRole('checkbox', { name: `${patNo} を選択` })
    const cellOf = (row: Locator, index: number) => row.getByRole('gridcell').nth(index)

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

    test.beforeAll(async ({ authedPage }) => {
        startedAt = new Date(Date.now() - 1000)
        const today = new Date().toISOString().slice(0, 10)
        const reserved = await dbRows<{ n: string }>(
            `SELECT count(*) AS n FROM yoyaku WHERE st_dt >= $1::date AND st_dt < $1::date + 1 AND pat_no <> ALL($2)`,
            [RESERVE_DATE, PAT_NOS],
        )
        expect(Number(reserved[0].n), `ngày ${RESERVE_DATE} phải không có 予約 thật`).toBe(0)
        const waiting = await dbRows<{ n: string }>('SELECT count(*) AS n FROM wait WHERE pat_no <> ALL($1)', [PAT_NOS])
        expect(Number(waiting[0].n), 'wait phải không có 受付 thật (F2 tab 受付 gửi mọi dòng tick)').toBe(0)

        for (const p of PATIENTS) {
            await createTestPatient(today, { patNo: p.patNo, templatePatNo: TEMPLATE_PAT_NO })
            await withDb(async (c) => {
                await c.query('UPDATE insurance SET pat_nm = $2 WHERE pat_no = $1', [p.patNo, p.name])
                await c.query('UPDATE med_ins_inf SET ins_seq = $2 WHERE pat_no = $1', [p.patNo, p.number])
            })
        }
        await withDb(async (c) => {
            for (const [i, patNo] of VISITORS.entries()) {
                await c.query(
                    `INSERT INTO wait (pat_no, user_no, tplan, chair, rdate)
                     VALUES ($1, 0, '定期検診', -1, now() - make_interval(mins => $2))`,
                    [patNo, i === 0 ? 45 : 5],
                )
            }
            for (const [i, p] of PATIENTS.slice(0, 2).entries()) {
                await c.query(
                    `INSERT INTO yoyaku (st_dt, ed_dt, chair, pat_no, pat_nm, user_no, tplan, res_sts)
                     VALUES (($1::date + make_interval(hours => $2)) AT TIME ZONE 'Asia/Tokyo',
                             ($1::date + make_interval(hours => $2, mins => 30)) AT TIME ZONE 'Asia/Tokyo',
                             1, $3, $4, 0, '予約検診', 10)`,
                    [RESERVE_DATE, 10 + i, p.patNo, p.name],
                )
            }
        })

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
        await withDb(async (c) => {
            await c.query('DELETE FROM wait WHERE pat_no = ANY($1)', [PAT_NOS])
            await c.query('DELETE FROM wait_deleted WHERE pat_no = ANY($1)', [PAT_NOS]).catch(() => {})
            await c.query('DELETE FROM yoyaku WHERE pat_no = ANY($1)', [PAT_NOS])
            await c.query('DELETE FROM yoyaku_deleted WHERE pat_no = ANY($1)', [PAT_NOS]).catch(() => {})
        }).catch(() => {})
        for (const patNo of PAT_NOS) await dropTestPatient(patNo).catch(() => {})
    })

    test('TC-1 — mở màn: tab 受付一覧, 5 dòng tự tick, 待ち時間 45 分 đỏ', async () => {
        await page.goto('/reception/patients', { waitUntil: 'domcontentloaded' })
        await expect(page.getByRole('heading', { name: /受 付 患 者 一 覧/ })).toBeVisible({ timeout: 30000 })
        await expect(rows('受付一覧')).toHaveCount(5, { timeout: 20000 })
        for (const patNo of VISITORS) await expect(tick(patNo)).toBeChecked()
        const wait = cellOf(visitRow(990321), 5)
        await expect(wait).toHaveText('45 分')
        await expect(wait).toHaveClass(/text-red-600/)
        await expect(cellOf(visitRow(990322), 5)).not.toHaveClass(/text-red-600/)
        await expect(cellOf(visitRow(990321), 2)).toHaveText('受付　一郎')
        await expect(page.getByRole('button', { name: 'F2 資格確認' })).toBeEnabled()
        await step()
        await captureFixedUi(page, 'reception-patients-open')
    })

    test('TC-2 — không tick: F8 → E00021 削除対象; F2 vẫn hỏi Q00100 (WINFORM-BUG) rồi huỷ', async () => {
        for (const patNo of VISITORS) await tick(patNo).click()
        await page.keyboard.press('F8')
        await expectAlertThen('OK', null, '削除対象が選択されていません。')

        await page.keyboard.press('F2')
        await expectAlertThen(
            'キャンセル',
            'reception-patients-f2-nothing-ticked',
            '受付一覧の選択された患者の一括資格確認要求を行います。よろしいですか？',
        )
        expect(await dbRows('SELECT 1 FROM oqs_ctrl WHERE if_id = $1 AND req_dt >= $2', [IF.request, startedAt])).toHaveLength(0)
    })

    test('TC-3 — tick 5 dòng → F2: gửi OQSmuquc01, bỏ tick, timer tải kết quả và tô màu', async () => {
        for (const patNo of VISITORS) await tick(patNo).click()
        await page.keyboard.press('F2')
        await expectAlertThen('OK', null, '受付一覧の選択された患者の一括資格確認要求を行います。よろしいですか？')
        for (const patNo of VISITORS) await expect(tick(patNo)).not.toBeChecked()

        await expect
            .poll(async () => (await dbRows('SELECT 1 FROM wait WHERE pat_no = ANY($1) AND oqs_req_dt IS NOT NULL', [VISITORS])).length, {
                timeout: 20000,
            })
            .toBe(5)

        const validity = (patNo: number) => cellOf(visitRow(patNo), 9)
        await expect(validity(990321)).toHaveText('有効', { timeout: RESULT_TIMEOUT })
        await expect(validity(990321)).not.toHaveClass(/text-red-600/)
        await expect(validity(990322)).toHaveText('有効（負担割合変更あり）')
        await expect(validity(990322)).toHaveClass(/text-red-600/)
        await expect(validity(990323)).toHaveText('有効（本人家族変更あり）')
        await expect(validity(990323)).toHaveClass(/text-red-600/)
        await expect(validity(990324)).toHaveText('該当資格なし')
        await expect(validity(990324)).toHaveClass(/text-red-600/)
        await expect(validity(990325)).toHaveText('照会対象の資格情報が見つかりません。（モック）')
        await expect(validity(990325)).not.toHaveClass(/text-red-600/)
        await step()
        await captureFixedUi(page, 'reception-patients-results')

        const kept = await dbRows<{ pat_no: number; unit: number; status: string; validity: string | null }>(
            `SELECT pat_no, bulk_confirm_unit_no AS unit, processing_result_status AS status,
                    qualification_validity AS validity
             FROM oqs_quc_res WHERE if_id = $1 AND pat_no = ANY($2) ORDER BY pat_no`,
            [IF.request, VISITORS],
        )
        expect(kept.map((r) => [r.pat_no, r.unit, r.status, r.validity ?? ''])).toEqual([
            [990321, 1, '1', '1'],
            [990322, 1, '1', '1'],
            [990323, 1, '1', '1'],
            [990324, 1, '1', '4'],
            [990325, 1, '2', ''],
        ])
        const downloads = await dbRows<{ result_cd: string }>(
            'SELECT result_cd FROM oqs_ctrl WHERE if_id = $1 AND req_dt >= $2 ORDER BY req_dt, seq_no',
            [IF.download, startedAt],
        )
        expect(downloads.map((r) => r.result_cd), 'lần tải đầu 処理中, lần sau xong').toEqual(['2', '1'])
    })

    test('TC-4 — tab 予約: 予約日 2027-03-15 → 検索 → F2 hỏi Q00100 予約, kết quả về cả 2 dòng', async () => {
        const date = page.getByRole('group', { name: '予約日' })
        const box = (name: string) => date.getByRole('textbox', { name, exact: true })
        await box('和暦年').fill('9')
        await box('月').fill('3')
        await box('日').fill('15')
        await box('日').press('Tab')
        await page.getByRole('button', { name: '検索', exact: true }).click()
        await expect(rows('予約一覧')).toHaveCount(2, { timeout: 20000 })
        await expect(rows('予約一覧').first()).toContainText('10:00')

        await page.keyboard.press('F2')
        await expectAlertThen('OK', null, '予約一覧患者の一括資格確認要求を行います。よろしいですか？')
        const validity = (patNo: number) => cellOf(rows('予約一覧').filter({ hasText: String(patNo) }), 7)
        await expect(validity(990321)).toHaveText('有効', { timeout: RESULT_TIMEOUT })
        await expect(validity(990322)).toHaveText('有効（負担割合変更あり）')
        await step()
        await captureFixedUi(page, 'reception-patients-reserve-results')

        // oqs_req_dt là ngày của yêu cầu (OQS_CTRL.req_dt), không phải 予約日.
        const linked = await dbRows<{ seq: number }>(
            `SELECT y.oqs_seq_no AS seq FROM yoyaku y
             JOIN oqs_ctrl c ON c.if_id = $2 AND c.req_dt::date = y.oqs_req_dt AND c.seq_no = y.oqs_seq_no
             WHERE y.pat_no = ANY($1) AND c.req_dt >= $3`,
            [PAT_NOS, IF.request, startedAt],
        )
        expect(linked).toHaveLength(2)
    })

    test('TC-5 — F4 → F9 trên 受付: 受付登録 sửa (患者番号 khoá, F1 tắt), đổi 治療予定 → F9 lưu', async () => {
        await page.keyboard.press('F4')
        await visitRow(990322).getByRole('gridcell').nth(2).click()
        await page.keyboard.press('F9')
        const dialog = page.getByRole('dialog').filter({ hasText: '受付登録' })
        await expect(dialog).toBeVisible({ timeout: 10000 })
        await expect(dialog.getByLabel('患者番号')).toBeDisabled()
        await expect(dialog.getByLabel('患者番号')).toHaveValue('990322')
        await expect(dialog.getByLabel('氏名')).toHaveValue('受付　二郎')
        await expect(dialog.getByRole('button', { name: 'F1 予約一覧' })).toBeDisabled()
        const tplan = dialog.getByRole('combobox', { name: '治療予定' })
        await tplan.fill('抜歯')
        await step()
        await captureFixedUi(page, 'reception-visit-entry-update')
        await page.keyboard.press('F9')
        await expect(dialog).toBeHidden({ timeout: 10000 })
        await expect(cellOf(visitRow(990322), 6)).toHaveText('抜歯', { timeout: 10000 })
        const saved = await dbRows<{ tplan: string }>('SELECT tplan FROM wait WHERE pat_no = $1', [990322])
        expect(saved[0].tplan).toBe('抜歯')
    })

    test('TC-6 — F1 thêm 受付: 患者番号 Enter tra 氏名; bệnh nhân đã 受付 → E00008; bệnh nhân mới lưu', async () => {
        const dialog = page.getByRole('dialog').filter({ hasText: '受付登録' })
        await page.keyboard.press('F1')
        await expect(dialog).toBeVisible({ timeout: 10000 })
        const patNo = dialog.getByLabel('患者番号')
        await expect(patNo).toBeEnabled()
        await patNo.fill('990321')
        await page.keyboard.press('F9')
        await expectAlertThen('OK', 'reception-visit-entry-duplicate', '入力患者は既に登録されています。')

        await patNo.fill(String(NEW_VISITOR.patNo))
        await patNo.press('Enter')
        await expect(dialog.getByLabel('氏名')).toHaveValue(NEW_VISITOR.name, { timeout: 10000 })
        await page.keyboard.press('F9')
        await expect(dialog).toBeHidden({ timeout: 10000 })
        await expect(rows('受付一覧')).toHaveCount(6, { timeout: 10000 })
        await expect(tick(NEW_VISITOR.patNo), 'dòng mới chưa có yêu cầu nên tự tick').toBeChecked()
        const saved = await dbRows<{ chair: number }>('SELECT chair FROM wait WHERE pat_no = $1', [NEW_VISITOR.patNo])
        expect(saved).toEqual([{ chair: -1 }])
    })

    test('TC-7 — F8 xoá dòng tick: Q00003 → OK, 受付 mất khỏi lưới và DB', async () => {
        await page.keyboard.press('F8')
        await expectAlertThen('OK', null, '削除してよろしいですか？')
        await expect(rows('受付一覧')).toHaveCount(5, { timeout: 10000 })
        await expect(visitRow(NEW_VISITOR.patNo)).toHaveCount(0)
        expect(await dbRows('SELECT 1 FROM wait WHERE pat_no = $1', [NEW_VISITOR.patNo])).toHaveLength(0)
        await step()
        await captureFixedUi(page, 'reception-patients-deleted')
    })
})
