import { type Locator, type Page } from '@playwright/test'

import { captureFixedUi } from '../_shared/capture'
import { dbEnabled, withDb } from '../_shared/db'
import { MSG } from '../_shared/msgtbl'
import { expect, releaseSharedPage, test } from '../_shared/session'
import { makeStep, skipWithReason } from '../_shared/step'
import { createTestPatient, dropTestPatient } from '../_shared/test-patient'

/**
 * 残高設定 / 残高照会 (NIKEI frm207003) — 日計表 F2 và 日計データ F3. Nhánh feat/daily-ledger, commit eaf2a1453.
 *
 * FACT bám theo source:
 *  - frm207001.getTotalData → rData: 未収 = 請求 − 入金 theo nhóm (保険 / 自費 / 物品), 預り = km 85, 入金 / 出金
 *    theo 入金区分 (1 現金, 2 口座１ …); 経理 (km ≥ 60) theo pflg (1 入金, khác 出金).
 *  - frm207003.getRemData: chưa có dòng NIKEI_REM của 精算日 ⇒ INSERT dòng toàn 0 ngay lúc mở (cả 照会).
 *  - 当日残高 = 前日残高 + 未収 − 回収; chỉ tính lại khi Enter trong ô 前日残高 (bInput).
 *  - F1 残高更新: Q00002 → UPDATE cả 前日残高 lẫn 当日残高 đang hiện → quay lại màn trước.
 *  - 残高照会: ô 前日残高 bị khoá, F1 tắt; F10 về 日計データ.
 *
 * GHI: bệnh nhân 990222 + 4 dòng acc_dat hôm nay (giờ Nhật); dòng nikei_rem hôm nay. afterAll xoá hết và trả dòng
 * nikei_rem cũ (nếu có). Cần TEST_DB=1.
 *   TEST_DB=1 npx playwright test tests/daily-ledger/daily-ledger-balance.spec.ts --workers=1
 */

test.describe.configure({ mode: 'serial', timeout: 120_000 })

skipWithReason(!dbEnabled, 'Cần TEST_DB=1 để seed acc_dat / nikei_rem')

const PAT_NO = 990222

function jstToday(): string {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo' }).format(new Date())
}

test.describe('残高設定 / 残高照会 (frm207003)', () => {
    let page: Page
    let step: () => Promise<void>
    const today = jstToday()
    let savedRem: Record<string, unknown> | null = null

    const alert = (): Locator => page.getByRole('alertdialog').first()
    const fkey = (name: string): Locator => page.getByRole('button', { name, exact: true })
    const box = (label: string): Locator => page.getByLabel(label, { exact: true })

    test.beforeAll(async ({ authedPage }) => {
        page = authedPage
        step = makeStep(page)
        await createTestPatient(today, { patNo: PAT_NO })
        await withDb(async (c) => {
            const others = await c.query('SELECT 1 FROM acc_dat WHERE acc_dt = $1 AND pat_no <> $2 LIMIT 1', [today, PAT_NO])
            if (others.rowCount) throw new Error(`acc_dat đã có dòng của bệnh nhân khác ngày ${today} — số liệu sẽ lệch`)
            savedRem = (await c.query('SELECT * FROM nikei_rem WHERE acc_dt = $1', [today])).rows[0] ?? null
            await c.query('DELETE FROM nikei_rem WHERE acc_dt = $1', [today])
            const insert = `INSERT INTO acc_dat (acc_dt, acc_cnt, trt_dt, trt_cnt, pat_no, km_cd, acc_tm,
                                                 claim_amt, tax, rece_amt, rece_tax, rece_kbn, pflg)
                            VALUES ($1::date, 1, $1::date, 1, $2, $3::int2, now() + make_interval(secs => $3::int),
                                    $4, $5, $6, $7, $8::int2, $9::int2)`
            // 社保本人 請求 1,200 trả 800 tiền mặt; 預り金 500; 自費 3,000 + thuế 300 trả 1,000 + 100 qua 口座１;
            // 経理 km 100 出金 700 tiền mặt.
            await c.query(insert, [today, PAT_NO, 40, 1200, 0, 800, 0, 1, 0])
            await c.query(insert, [today, PAT_NO, 85, 0, 0, 500, 0, 1, 1])
            await c.query(insert, [today, PAT_NO, 50, 3000, 300, 1000, 100, 2, 0])
            await c.query(insert, [today, PAT_NO, 100, 0, 0, 700, 0, 1, 2])
        })
    })

    test.afterAll(async () => {
        await releaseSharedPage(page)
        await withDb(async (c) => {
            await c.query('DELETE FROM acc_dat WHERE pat_no = $1', [PAT_NO])
            await c.query('DELETE FROM acc_dat_deleted WHERE pat_no = $1', [PAT_NO]).catch(() => {})
            await c.query('DELETE FROM nikei_rem WHERE acc_dt = $1', [today])
            await c.query('DELETE FROM nikei_rem_deleted WHERE acc_dt = $1', [today]).catch(() => {})
            if (savedRem) {
                const cols = Object.keys(savedRem)
                await c.query(
                    `INSERT INTO nikei_rem (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
                    cols.map((k) => savedRem![k]),
                )
            }
        }).catch(() => {})
        await dropTestPatient(PAT_NO).catch(() => {})
    })

    test('TC-1 — 日計表 F2: mở 残高設定, tạo dòng nikei_rem toàn 0, 未収 / 回収 theo ngày', async () => {
        await page.goto('/daily-ledger', { waitUntil: 'domcontentloaded' })
        await expect(page.getByRole('heading', { name: '日 計 表' })).toBeVisible({ timeout: 30_000 })
        await page.keyboard.press('F2')
        await expect(page.getByRole('heading', { name: '残高設定' })).toBeVisible({ timeout: 30_000 })

        await expect(box('未収金保険 前日残高')).toHaveValue('0')
        await expect(box('未収金保険 増')).toHaveValue('400')
        await expect(box('未収金保険 当日残高')).toHaveValue('400')
        await expect(box('未収金自費 増')).toHaveValue('2200')
        await expect(box('預り金 増')).toHaveValue('500')
        await expect(box('現金 増')).toHaveValue('1300')
        await expect(box('現金 減')).toHaveValue('700')
        await expect(box('現金 当日残高')).toHaveValue('600')
        await expect(box('口座１ 増')).toHaveValue('1100')
        await expect(box('未収金保険 前日残高')).toBeEnabled()
        await expect(fkey('F1 残高更新')).toBeEnabled()

        const row = await withDb(async (c) =>
            (await c.query('SELECT b_cash, c_cash, b_ins_due FROM nikei_rem WHERE acc_dt = $1', [today])).rows[0])
        expect(row).toEqual({ b_cash: 0, c_cash: 0, b_ins_due: 0 })
        await captureFixedUi(page, 'daily-ledger-balance-set')
        await step()
    })

    test('TC-2 — Enter tính lại 当日残高; không Enter thì giữ; F1 lưu đúng giá trị đang hiện rồi quay lại', async () => {
        const cash = box('現金 前日残高')
        await cash.click()
        await cash.fill('1000')
        await cash.press('Enter')
        await expect(box('現金 当日残高')).toHaveValue('1600')
        // Ô kế tiếp là 口座１ (Enter = Tab).
        await expect(box('口座１ 前日残高')).toBeFocused()

        // Gõ mà không Enter: 当日残高 giữ số cũ (WinForm chỉ tính trong bInput).
        await box('口座１ 前日残高').fill('50')
        await expect(box('口座１ 当日残高')).toHaveValue('1100')

        // Ô chỉ nhận chữ số.
        await box('口座２ 前日残高').fill('')
        await box('口座２ 前日残高').pressSequentially('1a2')
        await expect(box('口座２ 前日残高')).toHaveValue('12')

        await page.keyboard.press('F1')
        await expect(alert()).toContainText(MSG.Q00002())
        await alert().getByRole('button', { name: 'OK' }).click()
        await expect(page.getByRole('heading', { name: '日 計 表' })).toBeVisible({ timeout: 30_000 })
        await expect(page.getByRole('button', { name: '日　　計　　表' })).toBeVisible()

        const row = await withDb(async (c) =>
            (await c.query(
                'SELECT b_cash, c_cash, b_act1, c_act1, b_act2, c_act2, b_ins_due, c_ins_due FROM nikei_rem WHERE acc_dt = $1',
                [today],
            )).rows[0])
        expect(row).toEqual({
            b_cash: 1000, c_cash: 1600, b_act1: 50, c_act1: 1100, b_act2: 12, c_act2: 0, b_ins_due: 0, c_ins_due: 400,
        })
        await step()
    })

    test('TC-3 — 日計データ F3: 残高照会 chỉ xem, 前日残高 từ DB, F10 về 日計データ', async () => {
        await page.getByRole('button', { name: '日　　計　　表' }).click()
        await expect(fkey('F3 残高照会')).toBeVisible({ timeout: 30_000 })
        await page.keyboard.press('F3')
        await expect(page.getByRole('heading', { name: '残高照会' })).toBeVisible({ timeout: 30_000 })

        await expect(box('現金 前日残高')).toHaveValue('1000')
        await expect(box('現金 前日残高')).toBeDisabled()
        await expect(box('現金 当日残高')).toHaveValue('1600')
        await expect(box('口座１ 前日残高')).toHaveValue('50')
        await expect(box('口座１ 当日残高')).toHaveValue('1150')
        await expect(fkey('F1 残高更新')).toBeDisabled()
        await captureFixedUi(page, 'daily-ledger-balance-ref')

        await page.keyboard.press('F10')
        await expect(fkey('F5 印刷')).toBeVisible({ timeout: 30_000 })
        await page.keyboard.press('F10')
        await expect(page.getByRole('button', { name: '日　　計　　表' })).toBeVisible({ timeout: 30_000 })
        await step()
    })
})
