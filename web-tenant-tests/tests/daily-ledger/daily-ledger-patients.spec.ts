import { type Locator, type Page } from '@playwright/test'

import { captureFixedUi } from '../_shared/capture'
import { dbEnabled, withDb } from '../_shared/db'
import { expect, releaseSharedPage, test } from '../_shared/session'
import { makeStep, skipWithReason } from '../_shared/step'
import { createTestPatient, dropTestPatient } from '../_shared/test-patient'
import { cells, expectNoSortGlyph, expectSortBehaviour, rows } from '../_shared/virtual-grid'

/**
 * 自費患者一覧 / 物品患者一覧 / 預り金患者一覧 / 未収金患者一覧 (NIKEI frm207004, 日計表 F3–F6).
 * Nhánh feat/daily-ledger, commit 4a61e251b.
 *
 * FACT bám theo source:
 *  - 会計期間 = 2 ô năm-tháng, mặc định tháng hiện tại; chưa bấm 検索 thì lưới trống. Kỳ = ngày 1 tháng đầu → ngày cuối
 *    tháng cuối (getViewData).
 *  - 自費 (km 50–56) / 物品 (59): getAccDatListNikei GROUP BY acc_dt, pat_no, rece_kbn; 請求金額 = 請求 − 割引 + 税;
 *    入金金額 = 入金 + 入金税; 物品 tách 対象額 / 外税 theo meds (標準 / 軽減). F3 患者別 ⇒ GROUP BY pat_no, rece_kbn,
 *    延べ日数 = COUNT(*) + 日, 精算日 trống; nút đổi tên ﾃﾞｰﾀ別.
 *  - 預り金: km 85 → 預り金, km 136 cùng ngày → 預り金取消, 預り金残 = cộng dồn (WINFORM-BUG khi đổi bệnh nhân).
 *  - 未収金: theo từng 科目; 未収金 = 請求 − 割引 − (入金 − 回収) + phần thuế; 未収金現在残高 = PERSON_EXP. Ẩn F1,
 *    hiện F4 貸倒金入力 (ACCDAT km 140+科目, accr = 未収金−貸倒金, pflg 2, rece_kbn 5, nte 貸倒損失, ngày cuối tháng
 *    終了; hỏi tiếp 0 円 khi 未収金現在残高 > 0) và F5 会計情報.
 *  - Dòng 合計: 患者番号 = số dòng, 氏名 = 人 (未収金: 件).
 *
 * GHI: bệnh nhân 990224 + 4 dòng acc_dat hôm nay (giờ Nhật) + PERSON_EXP own_due_bal; F4 ghi 1 dòng 貸倒.
 * afterAll xoá. Cần TEST_DB=1.
 *   TEST_DB=1 npx playwright test tests/daily-ledger/daily-ledger-patients.spec.ts --workers=1
 */

test.describe.configure({ mode: 'serial', timeout: 120_000 })

skipWithReason(!dbEnabled, 'Cần TEST_DB=1 để seed acc_dat')

const PAT_NO = 990224

function jstToday(): { y: number; m: number; d: number; iso: string } {
    const iso = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo' }).format(new Date())
    const [y, m, d] = iso.split('-').map(Number)
    return { y, m, d, iso }
}

test.describe('患者一覧 (frm207004)', () => {
    let page: Page
    let step: () => Promise<void>
    let patNm = ''
    const today = jstToday()
    const eraYear = String(today.y - 2018).padStart(2, '0')
    const day = `令${eraYear}年${String(today.m).padStart(2, '0')}月${String(today.d).padStart(2, '0')}日`
    const lastDay = new Date(Date.UTC(today.y, today.m, 0)).getUTCDate()
    const lastIso = `${today.y}-${String(today.m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`

    const fkey = (name: string): Locator => page.getByRole('button', { name, exact: true })
    const mine = (): Locator =>
        rows(page).filter({ has: page.getByTestId('cell-patNo').getByText(String(PAT_NO), { exact: true }) })
    const total = (id: string): Locator => page.getByTestId(`total-${id}`)

    // Mở từ 日計表; chỉ TC-1 goto — reload giữa chừng trên dev server hay hỏng module (cả màn cũ), nên các TC
    // sau quay về 日計表 bằng F10.
    const open = async (key: string, title: string) => {
        await expect(page.getByRole('heading', { name: '日 計 表' })).toBeVisible({ timeout: 30_000 })
        await page.keyboard.press(key)
        await expect(page.getByRole('heading', { name: title })).toBeVisible({ timeout: 30_000 })
    }

    test.beforeAll(async ({ authedPage }) => {
        page = authedPage
        step = makeStep(page)
        await createTestPatient(today.iso, { patNo: PAT_NO })
        await withDb(async (c) => {
            patNm = (await c.query('SELECT pat_nm FROM insurance WHERE pat_no = $1 ORDER BY pat_br LIMIT 1', [PAT_NO]))
                .rows[0].pat_nm as string
            const insert = `INSERT INTO acc_dat (acc_dt, acc_cnt, trt_dt, trt_cnt, pat_no, pat_br, km_cd, acc_tm,
                                                 claim_amt, tax, rece_amt, rece_tax, meds, rece_kbn, pflg)
                            VALUES ($1::date, 1, $1::date, 1, $2,
                                    (SELECT min(pat_br) FROM insurance WHERE pat_no = $2), $3::int2,
                                    now() + make_interval(secs => $3::int), $4, $5, $6, $7, $8, 1, 1)`
            // 自由診療１ 3,000 + thuế 300, trả 1,000 + 100 ⇒ còn nợ 2,000 + 200.
            await c.query(insert, [today.iso, PAT_NO, 50, 3000, 300, 1000, 100, 0])
            // 物品 1,000 + thuế 100 (税率 10%) trả đủ.
            await c.query(insert, [today.iso, PAT_NO, 59, 1000, 100, 1000, 100, 10])
            // 預り金 2,000, cùng ngày 預り金戻し 1,500.
            await c.query(insert, [today.iso, PAT_NO, 85, 0, 0, 2000, 0, 0])
            await c.query(insert, [today.iso, PAT_NO, 136, 0, 0, 1500, 0, 0])
            await c.query(
                `UPDATE person_exp SET ins_due_bal = 0, own_due_bal = 2000, own_due_exc = 200, gds_due_bal = 0,
                                       gds_due_exc = 0 WHERE pat_no = $1`, [PAT_NO])
        })
    })

    test.afterAll(async () => {
        await releaseSharedPage(page)
        await withDb(async (c) => {
            await c.query('DELETE FROM acc_dat WHERE pat_no = $1', [PAT_NO])
            await c.query('DELETE FROM acc_dat_deleted WHERE pat_no = $1', [PAT_NO]).catch(() => {})
        }).catch(() => {})
        await dropTestPatient(PAT_NO).catch(() => {})
    })

    test('TC-1 — F3 自費一覧: trống tới khi 検索, dòng theo ngày; F3 患者別 ⇒ 延べ日数, nút thành ﾃﾞｰﾀ別', async () => {
        await page.goto('/daily-ledger', { waitUntil: 'domcontentloaded' })
        await open('F3', '自費患者一覧')
        await expect(rows(page)).toHaveCount(0)
        await expect(fkey('F1 印刷')).toBeVisible()
        await expect(fkey('F4 貸倒金入力')).toBeHidden()

        await page.getByRole('button', { name: '検索', exact: true }).click()
        await expect(mine()).toHaveCount(1)
        await expect(cells(mine(), 'patNm')).toHaveText(patNm)
        await expect(cells(mine(), 'dClaim')).toHaveText('3,300')
        await expect(cells(mine(), 'receAmt')).toHaveText('1,000')
        await expect(cells(mine(), 'receTax')).toHaveText('100')
        await expect(cells(mine(), 'dRece')).toHaveText('1,100')
        await expect(cells(mine(), 'accDt')).toHaveText(day)
        await expect(cells(mine(), 'receKbnNm')).toHaveText('現金')
        await expect(cells(mine(), 'cnt')).toHaveText('')
        await expect(total('patNo')).toHaveText(String(await rows(page).count()))
        await expect(total('patNm')).toHaveText('人')
        await captureFixedUi(page, 'daily-ledger-own-patients')

        // GradientDataGridView: cột text box sort khi click header (Int32 ⇒ số); bind DataTable mới ⇒ mất sort.
        await expectSortBehaviour(page, '自費一覧', '請求金額', 'dClaim', true)
        await page.keyboard.press('F3')
        await expect(fkey('F3 ﾃﾞｰﾀ別')).toBeVisible({ timeout: 30_000 })
        await expect(cells(mine(), 'cnt')).toHaveText('1日')
        await expectNoSortGlyph(page, '自費一覧 患者別')
        await expect(cells(mine(), 'accDt')).toHaveText('')

        await page.keyboard.press('F10')
        await expect(page.getByRole('heading', { name: '日 計 表' })).toBeVisible({ timeout: 30_000 })
        await step()
    })

    test('TC-2 — F4 物品一覧: header 外税 theo 税率, tách 標準 / 軽減', async () => {
        await open('F4', '物品患者一覧')
        await page.keyboard.press('End')
        await expect(mine()).toHaveCount(1)
        await expect(page.getByText('外税10%対象額', { exact: true })).toBeVisible()
        await expect(page.getByText('外税8%対象額', { exact: true })).toBeVisible()
        await expect(cells(mine(), 'dClaim')).toHaveText('1,100')
        await expect(cells(mine(), 'receAmt')).toHaveText('1,000')
        await expect(cells(mine(), 'receTax')).toHaveText('100')
        await expect(cells(mine(), 'receAmtR')).toHaveText('0')
        await expect(cells(mine(), 'receTaxR')).toHaveText('0')
        await expect(cells(mine(), 'dRece')).toHaveText('1,100')
        await captureFixedUi(page, 'daily-ledger-goods-patients')
        await page.keyboard.press('F10')
        await expect(page.getByRole('heading', { name: '日 計 表' })).toBeVisible({ timeout: 30_000 })
        await step()
    })

    test('TC-3 — F5 預り金一覧: 預り金 / 預り金取消 cùng ngày gộp 1 dòng, 預り金残', async () => {
        await open('F5', '預り金患者一覧')
        await expect(fkey('F3 患者別')).toBeHidden()
        await page.getByRole('button', { name: '検索', exact: true }).click()
        await expect(mine()).toHaveCount(1)
        await expect(cells(mine(), 'deposit')).toHaveText('2,000')
        await expect(cells(mine(), 'cancel')).toHaveText('1,500')
        await expect(cells(mine(), 'balance')).toHaveText('500')
        await expect(cells(mine(), 'accDt')).toHaveText(day)
        await captureFixedUi(page, 'daily-ledger-deposit-patients')
        await page.keyboard.press('F10')
        await expect(page.getByRole('heading', { name: '日 計 表' })).toBeVisible({ timeout: 30_000 })
        await step()
    })

    test('TC-4 — F6 未収金一覧: dòng 自費; F4 貸倒金入力 ghi ACCDAT + 0 円 PERSON_EXP; F5 会計情報', async () => {
        await open('F6', '未収金患者一覧')
        await expect(fkey('F1 印刷')).toBeHidden()
        await page.getByRole('button', { name: '検索', exact: true }).click()
        await expect(mine()).toHaveCount(1)
        await expect(cells(mine(), 'uncollectedDt')).toHaveText(day)
        await expect(cells(mine(), 'subject')).toHaveText('自費')
        await expect(cells(mine(), 'uncollected')).toHaveText('2,200')
        await expect(cells(mine(), 'badDebts')).toHaveText('0')
        await expect(cells(mine(), 'balance')).toHaveText('2,200')
        await expect(cells(mine(), 'dueBalance')).toHaveText('2,200')
        await expect(total('patNm')).toHaveText('件')
        await captureFixedUi(page, 'daily-ledger-unpaid-patients')

        await mine().click()
        await page.keyboard.press('F4')
        const dialog = page.getByRole('alertdialog')
        await expect(dialog).toContainText(
            `令和${eraYear}年${String(today.m).padStart(2, '0')}月${lastDay}日 貸倒損失金２，２００円を計上します。`)
        await dialog.getByRole('button', { name: 'はい' }).click()
        await expect(dialog).toContainText('未収金現在残高へ０円に設定しますか？')
        await dialog.getByRole('button', { name: 'はい' }).click()

        await expect(cells(mine(), 'badDebts')).toHaveText('2,200', { timeout: 30_000 })
        await expect(cells(mine(), 'balance')).toHaveText('0')
        await expect(cells(mine(), 'dueBalance')).toHaveText('0')
        const db = await withDb(async (c) => ({
            acc: (await c.query(
                `SELECT acc_dt::text AS acc_dt, accr_amt, accr_tax, pflg, rece_kbn, nte
                 FROM acc_dat WHERE pat_no = $1 AND km_cd = 141`, [PAT_NO])).rows,
            exp: (await c.query('SELECT own_due_bal, own_due_exc FROM person_exp WHERE pat_no = $1', [PAT_NO])).rows[0],
        }))
        expect(db.acc).toEqual([
            { acc_dt: lastIso, accr_amt: 2000, accr_tax: 200, pflg: 2, rece_kbn: 5, nte: '貸倒損失' },
        ])
        expect(db.exp).toEqual({ own_due_bal: 0, own_due_exc: 0 })

        const accounting = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: '会 計 情 報 編 集' }) })
        await mine().click()
        await page.keyboard.press('F5')
        await expect(accounting).toBeVisible({ timeout: 30_000 })
        await page.keyboard.press('F10')
        await expect(accounting).toBeHidden()
        await expect(mine()).toHaveCount(1)

        await page.keyboard.press('F10')
        await expect(page.getByRole('heading', { name: '日 計 表' })).toBeVisible({ timeout: 30_000 })
        await step()
    })
})
