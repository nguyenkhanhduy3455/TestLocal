import { type Locator, type Page } from '@playwright/test'

import { login } from '../_shared/auth'
import { dbEnabled, withDb } from '../_shared/db'
import { newTestPage } from '../_shared/entry'
import { MSG } from '../_shared/msgtbl'
import { expect, releaseSharedPage, test } from '../_shared/session'
import { skipWithReason } from '../_shared/step'
import { createTestPatient, dropTestPatient } from '../_shared/test-patient'
import { cells, rows } from '../_shared/virtual-grid'

/**
 * 日計表 — hai người thao tác cùng lúc (legacy: 1 người 1 máy; web: nhiều người trong 1 tenant).
 *
 * Kịch bản tuần tự, có kiểm soát (không stress, không sleep): A = page dùng chung, B = page thứ hai đăng nhập riêng.
 *  - TC-1 未収金患者一覧 F4: A ghi 貸倒 xong, B vẫn để màn cũ (số dư cũ) rồi bấm F4 ⇒ phải báo dữ liệu đã đổi,
 *    không ghi thêm dòng 貸倒 nào.
 *  - TC-2 残高設定 F1: A và B cùng mở 残高設定 hôm nay; A lưu 現金, sau đó B lưu 口座１ ⇒ B phải bị báo, số của A
 *    không bị đè.
 *  - TC-3 残高設定 F1: A mở 残高設定, trong lúc đó quầy thu thêm tiền ⇒ F1 phải báo mở lại, không lưu 当日残高
 *    khác số đang hiện.
 *  - TC-4 自費患者一覧 F2: A đã 検索, quầy thu thêm tiền (số dòng không đổi, số tiền đổi) ⇒ Excel phải báo tìm lại,
 *    không xuất file theo thứ tự cũ.
 *
 * GHI: bệnh nhân 990230 + acc_dat hôm nay (giờ Nhật) + nikei_rem hôm nay; afterAll xoá và trả nikei_rem cũ.
 *   TEST_DB=1 npx playwright test tests/daily-ledger/daily-ledger-multi-user.spec.ts --workers=1 --retries=0
 */

test.describe.configure({ mode: 'serial', timeout: 180_000 })

skipWithReason(!dbEnabled, 'Cần TEST_DB=1 để seed acc_dat / nikei_rem')

const PAT_NO = 990230
const CHANGED_ELSEWHERE = '他の端末で'

function jstToday(): string {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo' }).format(new Date())
}

const INSERT = `INSERT INTO acc_dat (acc_dt, acc_cnt, trt_dt, trt_cnt, pat_no, pat_br, km_cd, acc_tm,
                                     claim_amt, tax, rece_amt, rece_tax, rece_kbn, pflg)
                VALUES ($1::date, $2::int2, $1::date, 1, $3, (SELECT min(pat_br) FROM insurance WHERE pat_no = $3),
                        $4::int2, now(), $5, $6, $7, $8, 1, $9::int2)`

test.describe('日計表 — nhiều người thao tác cùng lúc', () => {
    let a: Page
    let b: Page
    const today = jstToday()
    let savedRem: Record<string, unknown> | null = null

    const alertOf = (p: Page): Locator => p.getByRole('alertdialog').first()
    const box = (p: Page, label: string): Locator => p.getByLabel(label, { exact: true })
    const mine = (p: Page): Locator =>
        rows(p).filter({ has: p.getByTestId('cell-patNo').getByText(String(PAT_NO), { exact: true }) })

    // Chỉ TC-1 goto; reload giữa chừng trên dev server hay hỏng module (trang trắng), nên các TC sau về 日計表 bằng F10.
    const openFromLedger = async (p: Page, key: string, title: string) => {
        const ledger = p.getByRole('heading', { name: '日 計 表' })
        if (!(await ledger.isVisible())) await p.keyboard.press('F10')
        await expect(ledger).toBeVisible({ timeout: 30_000 })
        await p.keyboard.press(key)
        await expect(p.getByRole('heading', { name: title })).toBeVisible({ timeout: 30_000 })
    }

    test.beforeAll(async ({ authedPage, browser }) => {
        a = authedPage
        b = await newTestPage(browser)
        await login(b)
        await createTestPatient(today, { patNo: PAT_NO })
        await withDb(async (c) => {
            const others = await c.query('SELECT 1 FROM acc_dat WHERE acc_dt = $1 AND pat_no <> $2 LIMIT 1', [today, PAT_NO])
            if (others.rowCount) throw new Error(`acc_dat đã có dòng của bệnh nhân khác ngày ${today} — số liệu sẽ lệch`)
            savedRem = (await c.query('SELECT * FROM nikei_rem WHERE acc_dt = $1', [today])).rows[0] ?? null
            await c.query('DELETE FROM nikei_rem WHERE acc_dt = $1', [today])
            // 自由診療１ 3,000 + thuế 300, trả 1,000 + 100 ⇒ còn nợ 2,200.
            await c.query(INSERT, [today, 1, PAT_NO, 50, 3000, 300, 1000, 100, 0])
            await c.query(
                `UPDATE person_exp SET ins_due_bal = 0, own_due_bal = 2000, own_due_exc = 200, gds_due_bal = 0,
                                       gds_due_exc = 0 WHERE pat_no = $1`, [PAT_NO])
        })
    })

    test.afterAll(async () => {
        await releaseSharedPage(a)
        await b?.close().catch(() => {})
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

    test('TC-1 — 貸倒金入力: B bấm F4 trên danh sách cũ sau khi A đã ghi ⇒ báo đổi, không ghi thêm', async () => {
        for (const p of [a, b]) {
            await p.goto('/daily-ledger', { waitUntil: 'domcontentloaded' })
            await openFromLedger(p, 'F6', '未収金患者一覧')
            await p.getByRole('button', { name: '検索', exact: true }).click()
            await expect(cells(mine(p), 'balance')).toHaveText('2,200', { timeout: 30_000 })
        }

        // A: 貸倒 2,200, giữ 未収金現在残高.
        await mine(a).click()
        await a.keyboard.press('F4')
        await alertOf(a).getByRole('button', { name: 'はい' }).click()
        await expect(alertOf(a)).toContainText('未収金現在残高へ０円に設定しますか？')
        await alertOf(a).getByRole('button', { name: 'いいえ' }).click()
        await expect(cells(mine(a), 'balance')).toHaveText('0', { timeout: 30_000 })

        // B: màn vẫn hiện 2,200.
        await mine(b).click()
        await b.keyboard.press('F4')
        await expect(alertOf(b)).toContainText('貸倒損失金２，２００円を計上します。')
        await alertOf(b).getByRole('button', { name: 'はい' }).click()
        await expect(alertOf(b)).toContainText('未収金現在残高へ０円に設定しますか？')
        await alertOf(b).getByRole('button', { name: 'いいえ' }).click()

        await expect(alertOf(b)).toContainText(CHANGED_ELSEWHERE, { timeout: 30_000 })
        await alertOf(b).getByRole('button', { name: 'OK' }).click()
        const booked = await withDb(async (c) =>
            (await c.query('SELECT accr_amt, accr_tax FROM acc_dat WHERE pat_no = $1 AND km_cd = 141 ORDER BY acc_cnt',
                [PAT_NO])).rows)
        console.log('貸倒 rows:', JSON.stringify(booked))
        expect(booked).toEqual([{ accr_amt: 2000, accr_tax: 200 }])
        // Danh sách của B được tìm lại: dòng đã về 0.
        await expect(cells(mine(b), 'balance')).toHaveText('0', { timeout: 30_000 })
    })

    test('TC-2 — 残高更新: A lưu trước, B lưu sau trên màn cũ ⇒ B bị báo, số của A còn nguyên', async () => {
        for (const p of [a, b]) {
            await openFromLedger(p, 'F2', '残高設定')
            await expect(box(p, '現金 前日残高')).toHaveValue('0')
        }

        await box(a, '現金 前日残高').fill('1000')
        await box(a, '現金 前日残高').press('Enter')
        await a.keyboard.press('F1')
        await alertOf(a).getByRole('button', { name: 'OK' }).click()
        await expect(a.getByRole('heading', { name: '日 計 表' })).toBeVisible({ timeout: 30_000 })

        await box(b, '口座１ 前日残高').fill('50')
        await box(b, '口座１ 前日残高').press('Enter')
        await b.keyboard.press('F1')
        await expect(alertOf(b)).toContainText(MSG.Q00002())
        await alertOf(b).getByRole('button', { name: 'OK' }).click()

        await expect(alertOf(b)).toContainText(CHANGED_ELSEWHERE, { timeout: 30_000 })
        await alertOf(b).getByRole('button', { name: 'OK' }).click()
        const row = await withDb(async (c) =>
            (await c.query('SELECT b_cash, b_act1 FROM nikei_rem WHERE acc_dt = $1', [today])).rows[0])
        console.log('nikei_rem after B:', JSON.stringify(row))
        expect(row).toEqual({ b_cash: 1000, b_act1: 0 })
        // B thấy số mới nhất để nhập lại.
        await expect(box(b, '現金 前日残高')).toHaveValue('1000')
        await expect(box(b, '口座１ 前日残高')).toHaveValue('0')
    })

    test('TC-3 — 残高更新: quầy thu thêm tiền sau khi mở ⇒ F1 báo mở lại, không lưu số khác màn', async () => {
        await openFromLedger(a, 'F2', '残高設定')
        await expect(box(a, '現金 前日残高')).toHaveValue('1000')
        const shownCash = await box(a, '現金 当日残高').inputValue()

        // Quầy (người khác) thu thêm 500 tiền mặt.
        await withDb(async (c) => { await c.query(INSERT, [today, 2, PAT_NO, 50, 500, 0, 500, 0, 0]) })

        await box(a, '口座１ 前日残高').fill('70')
        await box(a, '口座１ 前日残高').press('Enter')
        await a.keyboard.press('F1')
        await alertOf(a).getByRole('button', { name: 'OK' }).click()

        const row = await withDb(async (c) =>
            (await c.query('SELECT b_act1, c_cash FROM nikei_rem WHERE acc_dt = $1', [today])).rows[0])
        console.log(`shown 現金 当日残高 ${shownCash}, nikei_rem:`, JSON.stringify(row))
        await expect(alertOf(a)).toContainText(CHANGED_ELSEWHERE, { timeout: 30_000 })
        await alertOf(a).getByRole('button', { name: 'OK' }).click()
        expect(row).toEqual({ b_act1: 0, c_cash: Number(shownCash) })
        // Màn đã tải lại: 当日残高 tính cả 500 vừa thu.
        await expect(box(a, '現金 当日残高')).toHaveValue(String(Number(shownCash) + 500))
    })

    test('TC-4 — 自費患者一覧 F2: danh sách đổi sau khi 検索 (cùng số dòng) ⇒ báo tìm lại, không xuất Excel', async () => {
        await openFromLedger(a, 'F3', '自費患者一覧')
        await a.getByRole('button', { name: '検索', exact: true }).click()
        await expect(mine(a)).toHaveCount(1, { timeout: 30_000 })
        const before = await cells(mine(a), 'dClaim').innerText()

        // Quầy thu thêm 1 lần 自費 cùng ngày, cùng 入金区分: vẫn 1 dòng, số tiền đổi.
        await withDb(async (c) => { await c.query(INSERT, [today, 3, PAT_NO, 50, 1000, 0, 1000, 0, 0]) })

        let excelPosted = false
        a.on('request', (r) => { if (r.url().includes('/v1/excel')) excelPosted = true })
        await a.keyboard.press('F2')
        await alertOf(a).getByRole('button', { name: 'OK' }).click()
        await expect(alertOf(a)).toContainText(CHANGED_ELSEWHERE, { timeout: 30_000 })
        await alertOf(a).getByRole('button', { name: 'OK' }).click()
        expect(excelPosted).toBe(false)

        // Tìm lại thì thấy số mới và xuất được.
        await a.getByRole('button', { name: '検索', exact: true }).click()
        await expect(cells(mine(a), 'dClaim')).not.toHaveText(before, { timeout: 30_000 })
    })
})
