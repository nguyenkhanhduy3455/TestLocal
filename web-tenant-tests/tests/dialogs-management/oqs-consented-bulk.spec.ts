import { type Locator, type Page } from '@playwright/test'

import { installOverlayHandlers } from '../_shared/overlays'
import { expect, releaseSharedPage, test } from '../_shared/session'

import { SEED_PAT_NO_BASE, dbEnabled, deleteTestPatient, seedTestPatient, withDb } from '../_shared/db'
import { captureFixedUi } from '../_shared/capture'
import { makeStep } from '../_shared/step'

/**
 * 同意済資格情報一括取得 (frm201044) qua MOCK gateway (Development):
 *
 *  · 患者選択 F5 訪問診療 chỉ bật khi oqs.licensure + oqs.licVisitMedical (LICVisitMedical) — spec vá
 *    GET /tenant/settings để bật licVisitMedical, không đụng tenant_config.
 *  · 検索 → OQSmuhvq01 (oqs_ctrl if_id 25) → poll OQSmuhvq02 mỗi 10 s (if_id 27): MOCK lần 1 trả 処理中,
 *    lần 2 trả 3 一括照会単位:
 *      1. ReferenceNumber rỗng, 訪問　花子, 06139980 / 訪問 / 4001
 *      2. ReferenceNumber 990141, 訪問　太郎, 39131001 / (không 記号) / 4002
 *      3. ReferenceNumber rỗng, 訪問　次郎, 06139980 / 訪問 / 4009999 (同意取消 bị MOCK từ chối)
 *    → insertData: oqs_quc_res if_id 28 (bulk_confirm_unit_no 1..3) + oqs_qucres_result.
 *  · F8 同意取消: không tick → E00021 削除データ; tick cả 3 → dòng 2 thiếu 記号 (validateDataRowRes),
 *    dòng 3 bị từ chối, dòng 1 rời lưới. WINFORM-BUG port nguyên: dấu thời gian huỷ ghi vào
 *    bulk_confirm_unit_no - 1 ⇒ dòng của unit 1 KHÔNG được ghi.
 *  · F9 選択: dòng 990141 → 患者登録 (sửa) → F2 オンライン資格確認 mở sẵn tab「990141:訪問　太郎」;
 *    dòng không 患者番号 → 患者登録 新患, hộp オンライン資格確認 lúc vào mở sẵn tab「訪問　次郎」.
 *    戻る từ 患者登録 → màn 一括取得 hiện lại với lưới cũ.
 *
 * CHẠY CẢ FILE (serial, 1 page chung):
 *     TEST_DB=1 npx playwright test tests/dialogs-management/oqs-consented-bulk.spec.ts --workers=1
 */

// MockOqsGateway.BulkRegisteredPatNo.
const PAT_NO = SEED_PAT_NO_BASE + 141
const BULK_NUMBERS = ['4001', '4002', '4009999']
const IF = { request: 25, download: 27, result: 28, cancel: 29 } as const

test.skip(!dbEnabled, 'Cần TEST_DB=1 để seed bệnh nhân và soi oqs_quc_res')
test.describe.configure({ mode: 'serial' })

/** Dọn mọi dòng 3 unit của MOCK sinh ra + oqs_ctrl của 4 interface. */
async function cleanBulk(since?: Date): Promise<void> {
    await withDb(async (c) => {
        await c.query(
            `DELETE FROM oqs_quc_res WHERE if_id = $1 AND insured_identification_number = ANY($2)`,
            [IF.result, BULK_NUMBERS],
        )
        await c.query(`DELETE FROM oqs_qucres_result WHERE insured_identification_number = ANY($1)`, [
            BULK_NUMBERS,
        ])
        if (since) {
            await c.query(`DELETE FROM oqs_ctrl WHERE if_id = ANY($1) AND req_dt >= $2`, [
                [IF.request, IF.download, IF.cancel],
                since,
            ])
        }
    })
}

test.describe('OQS mock — 同意済資格情報一括取得 (frm201044)', () => {
    let page: Page
    let step: () => Promise<void>
    let disposeOverlays: (() => Promise<void>) | undefined
    let screen: Locator
    let startedAt: Date

    const alert = () => page.getByRole('alertdialog')
    const gridRows = () =>
        page.getByRole('grid', { name: '同意済資格情報一括取得一覧' }).getByRole('row').filter({ has: page.getByRole('gridcell') })
    const rowOf = (name: string) => gridRows().filter({ hasText: name })

    async function expectAlertThenOk(capture: string | null, ...texts: string[]) {
        const a = alert()
        await expect(a).toBeVisible({ timeout: 20000 })
        for (const t of texts) await expect(a.getByText(t, { exact: false })).toBeVisible()
        await step()
        if (capture) await captureFixedUi(page, capture)
        await a.getByRole('button', { name: 'OK' }).click()
        // Các message nối nhau: alert sau có thể hiện ngay, nên chỉ chờ chữ của alert này đi.
        await expect(a.getByText(texts[0], { exact: false })).toBeHidden({ timeout: 10000 })
    }

    async function ctrlCount(ifId: number) {
        return withDb(async (c) =>
            Number(
                (
                    await c.query<{ n: string }>(
                        'SELECT count(*) AS n FROM oqs_ctrl WHERE if_id = $1 AND req_dt >= $2',
                        [ifId, startedAt],
                    )
                ).rows[0].n,
            ),
        )
    }

    async function openScreen() {
        await page.goto('/patients', { waitUntil: 'domcontentloaded' })
        const f5 = page.getByRole('button', { name: 'F5 訪問診療' })
        await expect(f5).toBeEnabled({ timeout: 30000 })
        await f5.click()
        await expect(screen).toBeVisible({ timeout: 15000 })
    }

    test.beforeAll(async ({ authedPage }) => {
        await seedTestPatient({ patNo: PAT_NO, patNm: '訪問　太郎', birthDt: '1938-05-15' })
        startedAt = new Date(Date.now() - 1000)
        await cleanBulk()

        page = authedPage
        disposeOverlays = await installOverlayHandlers(page, {})
        step = makeStep(page)
        screen = page.getByRole('heading', { name: /同 意 済 資 格/ })

        // Làm nóng chunk của 患者登録: lần đầu tải lazy chunk trên dev đôi khi ERR_FAILED, router reload cả
        // trang và store 一括取得 (chỉ trong bộ nhớ, như các return-store khác) mất selection.
        await page.goto(`/patients/registration?patientNo=%22${PAT_NO}%22`, { waitUntil: 'domcontentloaded' })
        await expect(page.getByRole('heading', { name: '患者登録', level: 1 })).toBeVisible({ timeout: 60000 })

        // LICVisitMedical: bật oqs.licVisitMedical trong câu trả lời GET /tenant/settings.
        await page.route('**/tenant/settings?*', async (route) => {
            const response = await route.fetch()
            const json = await response.json()
            if (json?.data?.values && route.request().url().includes('licVisitMedical')) {
                json.data.values['oqs.licVisitMedical'] = true
                json.data.values['oqs.licensure'] = true
            }
            await route.fulfill({ response, json })
        })
    })

    test.afterAll(async () => {
        await page.unroute('**/tenant/settings?*').catch(() => {})
        await disposeOverlays?.()
        await releaseSharedPage(page)
        await cleanBulk(startedAt).catch(() => {})
        await deleteTestPatient(PAT_NO).catch(() => {})
    })

    test('TC-1 — F5 → 検索: poll tới khi có kết quả, 3 dòng + lưu oqs_quc_res / oqs_qucres_result', async () => {
        await openScreen()
        await step()
        await page.getByRole('button', { name: '検索', exact: true }).click()

        // Lần poll đầu (10 s) là 処理中, lần 2 (20 s) mới có dữ liệu.
        await expect(gridRows()).toHaveCount(3, { timeout: 45000 })
        await expect(rowOf('訪問　花子')).toContainText('女性')
        await expect(rowOf('訪問　花子')).toContainText('昭和15年03月01日')
        await expect(rowOf('訪問　花子')).toContainText('有効')
        await expect(rowOf('訪問　太郎')).toContainText(String(PAT_NO))
        await step()
        await captureFixedUi(page, 'oqs-consented-bulk-search')

        expect(await ctrlCount(IF.request), 'OQSmuhvq01 ghi 1 dòng oqs_ctrl').toBe(1)
        expect(await ctrlCount(IF.download), 'OQSmuhvq02 poll 2 lần').toBe(2)

        const kept = await withDb(async (c) =>
            (
                await c.query<{ pat_no: number; bulk_confirm_unit_no: number; number: string; cons: string | null }>(
                    `SELECT pat_no, bulk_confirm_unit_no, insured_identification_number AS number,
                            to_char(qualification_cons_time AT TIME ZONE 'Asia/Tokyo', 'HH24:MI') AS cons
                     FROM oqs_quc_res WHERE if_id = $1 AND insured_identification_number = ANY($2)
                     ORDER BY bulk_confirm_unit_no`,
                    [IF.result, BULK_NUMBERS],
                )
            ).rows,
        )
        expect(kept.map((r) => [r.pat_no, r.bulk_confirm_unit_no, r.number])).toEqual([
            [-1, 1, '4001'],
            [PAT_NO, 2, '4002'],
            [-1, 3, '4009999'],
        ])
        expect(kept[0].cons, '資格同意日時 lưu theo giờ Nhật của MOCK').toBe('10:00')

        const results = await withDb(async (c) =>
            Number(
                (
                    await c.query<{ n: string }>(
                        'SELECT count(*) AS n FROM oqs_qucres_result WHERE insured_identification_number = ANY($1)',
                        [BULK_NUMBERS],
                    )
                ).rows[0].n,
            ),
        )
        expect(results, 'mỗi kết quả 有効 có 1 dòng oqs_qucres_result').toBe(3)

        // WinForm ghi InsuredCardExpirationDate vào cột 有効開始年月日; web lưu đúng InsuredCardValidDate MOCK gửi.
        const validDates = await withDb(async (c) =>
            (
                await c.query<{ d: string | null }>(
                    `SELECT to_char(insured_card_valid_date, 'YYYY-MM-DD') AS d FROM oqs_qucres_result
                     WHERE insured_identification_number = ANY($1)`,
                    [BULK_NUMBERS],
                )
            ).rows.map((r) => r.d),
        )
        expect(validDates).toEqual(['2020-04-01', '2020-04-01', '2020-04-01'])
    })

    test('TC-2 — F8 không tick → E00021 削除データ; tick cả 3 → lý do từng dòng, chỉ dòng hợp lệ rời lưới', async () => {
        await rowOf('訪問　花子').click()
        await page.keyboard.press('F8')
        await expectAlertThenOk(null, '削除データ')

        for (const name of ['訪問　花子', '訪問　太郎', '訪問　次郎']) {
            await page.getByRole('checkbox', { name: `${name} を選択` }).click()
        }
        await page.keyboard.press('F8')
        await expectAlertThenOk(
            'oqs-consented-bulk-cancel-missing-symbol',
            '被保険者証番号は空の文字列です。閲覧同意取り消し要求は実行できません。',
        )
        await expectAlertThenOk(null, '閲覧同意の取り消しができません。（モック）(MOCK0201E）')
        await expect(gridRows()).toHaveCount(2, { timeout: 10000 })
        await expect(rowOf('訪問　花子')).toHaveCount(0)
        await step()
        await captureFixedUi(page, 'oqs-consented-bulk-cancelled')

        expect(await ctrlCount(IF.cancel), 'OQSsihvd01 chỉ gửi cho 2 dòng đủ khoá').toBe(2)
        const stamped = await withDb(async (c) =>
            (
                await c.query<{ unit: number }>(
                    `SELECT bulk_confirm_unit_no AS unit FROM oqs_quc_res
                     WHERE if_id = $1 AND insured_identification_number = ANY($2) AND cancellation_cons_time IS NOT NULL`,
                    [IF.result, BULK_NUMBERS],
                )
            ).rows,
        )
        // Chỉ unit 1 (訪問　花子) được huỷ ⇒ chỉ dòng unit 1 có 取消日時. WinForm ghi vào unit 0 (= 1 - 1).
        expect(stamped).toEqual([{ unit: 1 }])
    })

    test('TC-3 — F9 trên dòng 990141 → 患者登録, F2 mở sẵn tab của unit; 戻る về lại lưới', async () => {
        await rowOf('訪問　太郎').click()
        await page.keyboard.press('F9')
        // TanStack Router ghi search chuỗi dạng JSON: ?patientNo=%22990141%22.
        await expect(page).toHaveURL(new RegExp(`patientNo=(%22)?${PAT_NO}`), { timeout: 20000 })
        await expect(page.getByRole('button', { name: 'F2 資格確認' })).toBeEnabled({ timeout: 30000 })

        await page.getByRole('button', { name: 'F2 資格確認' }).click()
        const verification = page.getByRole('dialog').filter({ hasText: '資格確認日' })
        await expect(verification).toBeVisible({ timeout: 15000 })
        await expect(verification.getByText(`${PAT_NO}:訪問　太郎`)).toBeVisible({ timeout: 15000 })
        await step()
        await captureFixedUi(page, 'oqs-consented-bulk-select-registered')

        await verification.getByRole('button', { name: 'F10 戻る' }).click()
        await expect(verification).toBeHidden({ timeout: 10000 })
        await page.getByRole('button', { name: 'F10 戻る' }).click()

        await expect(screen).toBeVisible({ timeout: 20000 })
        await expect(gridRows()).toHaveCount(2)
        await expect(rowOf('訪問　太郎')).toContainText(String(PAT_NO))
    })

    test('TC-4 — F9 trên dòng không 患者番号 → 新患, オンライン資格確認 lúc vào mở sẵn tab「訪問　次郎」', async () => {
        await rowOf('訪問　次郎').dblclick()
        const verification = page.getByRole('dialog').filter({ hasText: '資格確認日' })
        await expect(verification).toBeVisible({ timeout: 30000 })
        await expect(verification.getByRole('tab', { name: '訪問　次郎' }).or(verification.getByText('訪問　次郎').first())).toBeVisible({ timeout: 15000 })
        await step()
        await captureFixedUi(page, 'oqs-consented-bulk-select-new')

        await verification.getByRole('button', { name: 'F10 戻る' }).click()
        await expect(verification).toBeHidden({ timeout: 10000 })
    })
})
