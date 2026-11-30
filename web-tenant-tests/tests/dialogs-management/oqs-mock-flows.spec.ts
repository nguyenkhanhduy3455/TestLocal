import { type Locator, type Page } from '@playwright/test'

import { trtDt } from '../_shared/env'
import { installOverlayHandlers } from '../_shared/overlays'
import { expect, releaseSharedPage, test } from '../_shared/session'

import {
    SEED_PAT_NO_BASE,
    dbEnabled,
    deleteTestPatient,
    seedTestPatient,
    seedTreatmentRows,
    withDb,
} from '../_shared/db'
import { captureFixedUi } from '../_shared/capture'
import { makeStep } from '../_shared/step'
import { rows } from '../_shared/virtual-grid'

/**
 * OQS chạy qua MOCK gateway (Development) — 2 luồng vừa port:
 *
 *  1. 診療入力 F2 資格確認 — frm203002.OQSsiquc01req + OQSControl.setOQSsiquc01req
 *     · gửi 保険 của ngày đang trỏ (InsNo pad 8, 記号 trim, 番号, 枝番, 生年月日,
 *       ArbitraryIdentifier "I"+patNo), ghi oqs_ctrl (if_id 1) + oqs_quc_res + oqs_qucres_result
 *     · câu hiện: 「オンライン資格確認結果は、<OQSCD006>です。」 — 有効 = info, còn lại = error
 *  2. Shift+F7 カルテ情報共有 → 検索 — Frm201045Model.SharedMedInfoReq
 *     · tab 薬剤情報 gửi YZKsiquc01 (if_id 21), oqs_ctrl.reception_number = patNo
 *     · có PDF → lưu rx_sharing_view_history (PDF nén GZip như PDFHelper.ConvertPdfToBlob),
 *       nạp lại lưới, mở preview
 *     · ResultCode 9 → E00100 「薬剤情報閲覧エラーです。\n\n<MessageId> <MessageContents>」
 *
 * MOCK (apps/api MockOqsGateway): 被保険者証番号 kết thúc "9999" ⇒ 資格確認 trả 該当資格なし,
 * 閲覧要求 trả XML lỗi thật YZKO1001E「【エラー】薬剤情報等のデータが存在しません。」.
 *
 * CHẠY CẢ FILE (serial, 1 page chung):
 *     TEST_DB=1 npx playwright test tests/dialogs-management/oqs-mock-flows.spec.ts --workers=1
 */

const PAT_NO = SEED_PAT_NO_BASE + 121
const TRT_DT = trtDt('2025-12-24')
const INS_NO = '139980'
const INS_SEQ_VALID = '123'
const INS_SEQ_NO_DATA = '129999'

const MSG = {
    valid: 'オンライン資格確認結果は、有効です。',
    none: 'オンライン資格確認結果は、該当資格なしです。',
    drugNoData: '薬剤情報閲覧エラーです。',
    drugNoDataDetail: 'YZKO1001E 【エラー】薬剤情報等のデータが存在しません。',
} as const

test.skip(!dbEnabled, 'Cần TEST_DB=1 để seed bệnh nhân có 医療保険')
test.describe.configure({ mode: 'serial' })

/** Bệnh nhân seed thêm 医療保険 (med_ins_inf 1) — seedTestPatient chỉ dựng 自費. */
async function seedMedins(insSeq: string) {
    await withDb(async (c) => {
        await c.query('DELETE FROM med_ins_inf WHERE pat_no = $1', [PAT_NO])
        await c.query(
            `INSERT INTO med_ins_inf (pat_no, medinsinf_no, ins_no, ins_mk, ins_seq, insured_branch_number, fm_type)
             VALUES ($1, 1, $2, '記号', $3, '01', 1)`,
            [PAT_NO, INS_NO, insSeq],
        )
        await c.query('UPDATE insurance SET medinsinf_no = 1, bur_rate = 30 WHERE pat_no = $1', [PAT_NO])
    })
}

/** Dọn mọi thứ 2 luồng OQS sinh ra cho bệnh nhân test (oqs_ctrl qua khoá if_id/req_dt/seq_no). */
async function cleanOqs(): Promise<void> {
    await withDb(async (c) => {
        await c.query(
            `DELETE FROM oqs_ctrl o USING oqs_quc_res q
             WHERE q.pat_no = $1 AND o.if_id = q.if_id AND o.req_dt = q.req_dt AND o.seq_no = q.seq_no`,
            [PAT_NO],
        )
        await c.query('DELETE FROM oqs_ctrl WHERE reception_number = $1', [String(PAT_NO)])
        await c.query('DELETE FROM oqs_qucres_result WHERE pat_no = $1', [PAT_NO])
        await c.query('DELETE FROM oqs_quc_res WHERE pat_no = $1', [PAT_NO])
        await c.query('DELETE FROM rx_sharing_view_history WHERE pat_no = $1', [String(PAT_NO)])
    })
}

test.describe('OQS mock — F2 資格確認 + カルテ情報共有 検索', () => {
    let page: Page
    let step: () => Promise<void>
    let disposeOverlays: (() => Promise<void>) | undefined
    let shareDialog: Locator
    let previewDialog: Locator
    /** Mốc thời gian bắt đầu — chỉ soi các dòng oqs_ctrl sinh SAU mốc này. */
    let startedAt: Date

    const alert = () => page.getByRole('alertdialog')

    async function expectAlertThenOk(capture: string, ...texts: string[]) {
        const a = alert()
        await expect(a).toBeVisible({ timeout: 20000 })
        for (const t of texts) await expect(a.getByText(t, { exact: false })).toBeVisible()
        await step()
        await captureFixedUi(page, capture)
        await a.getByRole('button', { name: 'OK' }).click()
        await expect(a).toBeHidden({ timeout: 10000 })
    }

    async function openEntry() {
        await page.goto(`/treatments/${PAT_NO}?trtDt=${TRT_DT}`, { waitUntil: 'domcontentloaded' })
        await expect(page.getByText('合計:').first()).toBeVisible({ timeout: 60000 })
        // F2 chỉ bật sau khi tenant_config oqs.licensure tải xong.
        await expect(page.getByRole('button', { name: 'F2 資格確認' })).toBeEnabled({ timeout: 20000 })
    }

    /** Preview viewOnly chỉ đóng bằng F10 戻る của chính nó. */
    async function closePreview() {
        await previewDialog.getByRole('button', { name: 'F10 戻る' }).click()
        await expect(previewDialog).toBeHidden({ timeout: 10000 })
    }

    async function ctrlRows(ifId: number) {
        return withDb(async (c) =>
            (
                await c.query<{ result_cd: string; error_cd: string | null; reception_number: string | null }>(
                    `SELECT result_cd, error_cd, reception_number FROM oqs_ctrl
                     WHERE if_id = $1 AND req_dt >= $2 ORDER BY req_dt`,
                    [ifId, startedAt],
                )
            ).rows,
        )
    }

    test.beforeAll(async ({ authedPage }) => {
        await seedTestPatient({ patNo: PAT_NO })
        await seedMedins(INS_SEQ_VALID)
        await cleanOqs()
        // 診療日 đã có 処置 ⇒ FE bỏ qua AutoSantei (không bung hộp nuốt phím).
        await seedTreatmentRows(PAT_NO, TRT_DT, [
            { trtCd: 107, trtSb: 0, trtPt: 58, trtCnt: 1, dspTrt: '再診料' },
        ])
        startedAt = new Date(Date.now() - 1000)

        page = authedPage
        disposeOverlays = await installOverlayHandlers(page, { santei: true })
        step = makeStep(page)
        shareDialog = page.getByRole('dialog').filter({ hasText: '取得年月' })
        previewDialog = page.locator('dialog[open]').filter({ has: page.locator('iframe') })
        await openEntry()
    })

    test.afterAll(async () => {
        await disposeOverlays?.()
        await releaseSharedPage(page)
        await cleanOqs().catch(() => {})
        await deleteTestPatient(PAT_NO).catch(() => {})
    })

    test('TC-1 — F2 資格確認 (有効) → info 「…有効です。」, ghi oqs_ctrl + oqs_qucres_result', async () => {
        await page.keyboard.press('F2')
        await expectAlertThenOk('oqs-f2-qualification-valid', MSG.valid)

        const ctrl = await ctrlRows(1)
        expect(ctrl, 'oqs_ctrl if_id 1 phải có đúng 1 dòng mới').toHaveLength(1)
        expect(ctrl[0].result_cd).toBe('1')

        const kept = await withDb(async (c) =>
            (
                await c.query<{ insurer_number: string; insured_identification_number: string }>(
                    `SELECT insurer_number, insured_identification_number FROM oqs_qucres_result WHERE pat_no = $1`,
                    [PAT_NO],
                )
            ).rows,
        )
        expect(kept, 'kết quả hợp lệ phải lưu vào oqs_qucres_result').toHaveLength(1)
        expect(kept[0].insured_identification_number).toBe(INS_SEQ_VALID)
    })

    test('TC-2 — 検索 tab 薬剤情報 → PDF mở preview, lưu GZip vào rx_sharing_view_history', async () => {
        await page.keyboard.press('Shift+F7')
        await expect(shareDialog).toBeVisible({ timeout: 20000 })
        await expect(rows(shareDialog)).toHaveCount(0)

        await shareDialog.getByRole('button', { name: '検索', exact: true }).click()
        await expect(previewDialog).toBeVisible({ timeout: 20000 })
        await step()
        await captureFixedUi(page, 'oqs-info-share-search-pdf')

        const saved = await withDb(async (c) =>
            (
                await c.query<{ if_id: string; magic: string; start_date: string }>(
                    `SELECT if_id, encode(substring(pdf from 1 for 2), 'hex') AS magic,
                            to_char(start_date, 'YYYY-MM-DD') AS start_date
                     FROM rx_sharing_view_history WHERE pat_no = $1 AND delete_date IS NULL`,
                    [String(PAT_NO)],
                )
            ).rows,
        )
        expect(saved).toHaveLength(1)
        expect(saved[0].if_id).toBe('21')
        expect(saved[0].magic, 'PDF phải nén GZip (1f8b) như PDFHelper.ConvertPdfToBlob').toBe('1f8b')
        expect(saved[0].start_date, 'tháng lưu ở ngày 1').toMatch(/-01$/)

        const ctrl = await ctrlRows(21)
        expect(ctrl).toHaveLength(1)
        expect(ctrl[0]).toMatchObject({ result_cd: '1', reception_number: String(PAT_NO) })

        // Đóng preview → lưới đã nạp lại, có đúng 1 dòng mới, F9 mở lại được PDF đã lưu.
        await closePreview()
        await expect(rows(shareDialog)).toHaveCount(1, { timeout: 15000 })
        await rows(shareDialog).first().dblclick()
        await shareDialog.getByRole('button', { name: 'F9 選択', exact: true }).click()
        await expect(previewDialog).toBeVisible({ timeout: 20000 })
        await step()
        await closePreview()

        await shareDialog.getByRole('button', { name: 'F10 戻る', exact: true }).click()
        await expect(shareDialog).toBeHidden({ timeout: 10000 })
    })

    test('TC-3 — 番号 …9999: F2 → error 「…該当資格なしです。」, 検索 → E00100 YZKO1001E', async () => {
        await seedMedins(INS_SEQ_NO_DATA)
        await openEntry()

        await page.keyboard.press('F2')
        await expectAlertThenOk('oqs-f2-qualification-none', MSG.none)

        await page.keyboard.press('Shift+F7')
        await expect(shareDialog).toBeVisible({ timeout: 20000 })
        await shareDialog.getByRole('button', { name: '検索', exact: true }).click()
        await expectAlertThenOk('oqs-info-share-search-e00100', MSG.drugNoData, MSG.drugNoDataDetail)
        await expect(previewDialog).toBeHidden()

        const ctrl = await ctrlRows(21)
        expect(ctrl.at(-1)).toMatchObject({ result_cd: '9', error_cd: 'YZKO1001E' })
        // Lỗi thì không lưu thêm 閲覧履歴.
        await expect(rows(shareDialog)).toHaveCount(1)

        await shareDialog.getByRole('button', { name: 'F10 戻る', exact: true }).click()
        await expect(shareDialog).toBeHidden({ timeout: 10000 })
    })
})
