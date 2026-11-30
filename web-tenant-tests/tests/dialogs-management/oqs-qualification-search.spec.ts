import { type Locator, type Page } from '@playwright/test'

import { installOverlayHandlers } from '../_shared/overlays'
import { expect, releaseSharedPage, test } from '../_shared/session'

import { SEED_PAT_NO_BASE, dbEnabled, deleteTestPatient, seedTestPatient, withDb } from '../_shared/db'
import { captureFixedUi } from '../_shared/capture'
import { makeStep } from '../_shared/step'

/**
 * 患者登録 F2 オンライン資格確認 (frm201041) qua MOCK gateway (Development):
 *
 *  · 検索 = DoSearch: kiểm tra input theo thứ tự WinForm (保険者番号 có mà 番号 trống → E00002 番号, cảnh báo),
 *    rồi OQSsiquc01req với ArbitraryIdentifier "P"+patNo (oqs_ctrl if_id 1, oqs_quc_res của bệnh nhân).
 *  · Trả lời có kết quả → 1 tab「<照会番号>:<氏名>」+ lưới so sánh OQSsiquc01resInfo: dòng khác dữ liệu đăng ký
 *    được tick sẵn (氏名 của MOCK「資格　一郎」≠「E2Eテスト患者」).
 *  · F9 選択 = getPatInfoData: chép các dòng tick vào form 患者登録, hộp thoại đóng.
 *  · 番号 kết thúc 9999 → MOCK trả 該当資格なし → E00100「該当する資格はありません。」, không tab.
 *
 * CHẠY CẢ FILE (serial, 1 page chung):
 *     TEST_DB=1 npx playwright test tests/dialogs-management/oqs-qualification-search.spec.ts --workers=1
 */

const PAT_NO = SEED_PAT_NO_BASE + 122
const INS_NO = '139980'
const INS_SEQ = '123'
const MOCK_NAME = '資格　一郎'

test.skip(!dbEnabled, 'Cần TEST_DB=1 để seed bệnh nhân có 医療保険')
test.describe.configure({ mode: 'serial' })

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

async function cleanOqs(): Promise<void> {
    await withDb(async (c) => {
        await c.query(
            `DELETE FROM oqs_ctrl o USING oqs_quc_res q
             WHERE q.pat_no = $1 AND o.if_id = q.if_id AND o.req_dt = q.req_dt AND o.seq_no = q.seq_no`,
            [PAT_NO],
        )
        await c.query('DELETE FROM oqs_qucres_result WHERE pat_no = $1', [PAT_NO])
        await c.query('DELETE FROM oqs_quc_res WHERE pat_no = $1', [PAT_NO])
    })
}

test.describe('OQS mock — 患者登録 オンライン資格確認 検索 (frm201041)', () => {
    let page: Page
    let step: () => Promise<void>
    let disposeOverlays: (() => Promise<void>) | undefined
    let verification: Locator

    const alert = () => page.getByRole('alertdialog')

    async function expectAlertThenOk(capture: string | null, text: string) {
        const a = alert()
        await expect(a).toBeVisible({ timeout: 20000 })
        await expect(a.getByText(text, { exact: false })).toBeVisible()
        await step()
        if (capture) await captureFixedUi(page, capture)
        await a.getByRole('button', { name: 'OK' }).click()
        await expect(a.getByText(text, { exact: false })).toBeHidden({ timeout: 10000 })
    }

    async function openVerification() {
        await page.goto(`/patients/registration?patientNo=%22${PAT_NO}%22`, { waitUntil: 'domcontentloaded' })
        const f2 = page.getByRole('button', { name: 'F2 資格確認' })
        await expect(f2).toBeEnabled({ timeout: 60000 })
        await f2.click()
        await expect(verification).toBeVisible({ timeout: 15000 })
    }

    /** Ô 番号: textbox thứ 2 của hộp thoại (保険者番号 → 記号 là combobox → 番号). */
    const numberInput = () => verification.getByRole('textbox').nth(1)

    test.beforeAll(async ({ authedPage }) => {
        await seedTestPatient({ patNo: PAT_NO, birthDt: '1980-04-01' })
        await seedMedins(INS_SEQ)
        await cleanOqs()

        page = authedPage
        disposeOverlays = await installOverlayHandlers(page, {})
        step = makeStep(page)
        verification = page.getByRole('dialog').filter({ hasText: '資格確認日' })
    })

    test.afterAll(async () => {
        await disposeOverlays?.()
        await releaseSharedPage(page)
        await cleanOqs().catch(() => {})
        await deleteTestPatient(PAT_NO).catch(() => {})
    })

    test('TC-1 — 保険者番号 có, 番号 trống → E00002 番号 (không gửi gì)', async () => {
        await openVerification()
        await expect(numberInput()).toHaveValue(INS_SEQ)
        await numberInput().fill('')
        await verification.getByRole('button', { name: '検索', exact: true }).click()
        await expectAlertThenOk(null, '番号')
        await expect(verification.getByRole('tab')).toHaveCount(0)

        const sent = await withDb(async (c) =>
            Number((await c.query<{ n: string }>('SELECT count(*) AS n FROM oqs_quc_res WHERE pat_no = $1', [PAT_NO])).rows[0].n),
        )
        expect(sent).toBe(0)
        await verification.getByRole('button', { name: 'F10 戻る' }).click()
        await expect(verification).toBeHidden({ timeout: 10000 })
    })

    test('TC-2 — 検索 → tab「990122:資格　一郎」, 氏名 tick sẵn; F9 chép vào form', async () => {
        await openVerification()
        await verification.getByRole('button', { name: '検索', exact: true }).click()

        const tab = verification.getByRole('tab', { name: `${PAT_NO}:${MOCK_NAME}` })
        await expect(tab).toBeVisible({ timeout: 20000 })
        const grid = verification.getByRole('table', { name: '資格確認結果' })
        const nameRow = grid.getByRole('row').filter({ hasText: '氏名' }).filter({ hasText: MOCK_NAME }).first()
        await expect(nameRow).toBeVisible()
        await expect(nameRow.getByRole('checkbox').first()).toBeChecked()
        await step()
        await captureFixedUi(page, 'oqs-qualification-search-tab')

        const kept = await withDb(async (c) =>
            (
                await c.query<{ arbitrary_identifier: string; insured_identification_number: string }>(
                    'SELECT arbitrary_identifier, insured_identification_number FROM oqs_quc_res WHERE pat_no = $1',
                    [PAT_NO],
                )
            ).rows,
        )
        expect(kept).toHaveLength(1)
        expect(kept[0]).toMatchObject({ arbitrary_identifier: `P${PAT_NO}`, insured_identification_number: INS_SEQ })

        await verification.getByRole('button', { name: 'F9 選択' }).click()
        await expect(verification).toBeHidden({ timeout: 15000 })
        await expect
            .poll(() =>
                page.evaluate(
                    (name) => [...document.querySelectorAll('main input')].some((i) => (i as HTMLInputElement).value === name),
                    MOCK_NAME,
                ),
            )
            .toBe(true)
        await step()
        await captureFixedUi(page, 'oqs-qualification-search-chosen')
    })

    test('TC-3 — 番号 …9999 → E00100「該当する資格はありません。」, không tab', async () => {
        await seedMedins('129999')
        await openVerification()
        await verification.getByRole('button', { name: '検索', exact: true }).click()
        await expectAlertThenOk('oqs-qualification-search-none', '該当する資格はありません。')
        await expect(verification.getByRole('tab')).toHaveCount(0)
    })
})
