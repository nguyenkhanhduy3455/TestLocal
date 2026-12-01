import { type Locator, type Page } from '@playwright/test'

import { captureFixedUi } from '../_shared/capture'
import { dbEnabled, withDb } from '../_shared/db'
import { expect, releaseSharedPage, test } from '../_shared/session'
import { makeStep, skipWithReason } from '../_shared/step'
import { createTestPatient, dropTestPatient } from '../_shared/test-patient'
import { cells, rows } from '../_shared/virtual-grid'

/**
 * 経理入力一覧 (NIKEI frm207006, 日計データ F6) + 弥生会計対応テーブル (frm207009, 日計表 F7).
 * Nhánh feat/daily-ledger, commit e50af2534.
 *
 * FACT bám theo source:
 *  - frm207001.editAccData → NIKEI_ACC chỉ gồm dòng km_cd ≥ 60; NikeiAcc.getNikeiAcc ORDER BY km_cd;
 *    精算日 = ký tự đầu 元号 + yy年MM月dd日; 入／出 = 返金 (≥ 240) hoặc km_kbn ≠ 1 ⇒ 出金; 摘要 của km 85 để trống;
 *    区分 = CODMST 17 theo rece_kbn; 金額 N0.
 *  - frm207009: lưới trái 入金 = IINMST4 km_kbn (1,3), phải 出金 = km_kbn 2, INNER JOIN IINMST6, theo km_kbn, km_cd.
 *  - F10 của cả hai quay về màn trước (日計データ / 日計表).
 *
 * GHI: bệnh nhân 990223 + 4 dòng acc_dat hôm nay (giờ Nhật). afterAll xoá. Cần TEST_DB=1.
 *   TEST_DB=1 npx playwright test tests/daily-ledger/daily-ledger-lists.spec.ts --workers=1
 */

test.describe.configure({ mode: 'serial', timeout: 120_000 })

skipWithReason(!dbEnabled, 'Cần TEST_DB=1 để seed acc_dat')

const PAT_NO = 990223

function jstToday(): { y: number; m: number; d: number; iso: string } {
    const iso = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo' }).format(new Date())
    const [y, m, d] = iso.split('-').map(Number)
    return { y, m, d, iso }
}

test.describe('経理入力一覧 / 弥生会計対応テーブル (frm207006 / frm207009)', () => {
    let page: Page
    let step: () => Promise<void>
    const today = jstToday()
    const day = `令${String(today.y - 2018).padStart(2, '0')}年${String(today.m).padStart(2, '0')}月${String(today.d).padStart(2, '0')}日`

    const fkey = (name: string): Locator => page.getByRole('button', { name, exact: true })
    const cell = (root: Page | Locator, i: number, col: string): Locator => cells(rows(root).nth(i), col)

    test.beforeAll(async ({ authedPage }) => {
        page = authedPage
        step = makeStep(page)
        await createTestPatient(today.iso, { patNo: PAT_NO })
        await withDb(async (c) => {
            const others = await c.query('SELECT 1 FROM acc_dat WHERE acc_dt = $1 AND pat_no <> $2 LIMIT 1', [today.iso, PAT_NO])
            if (others.rowCount) throw new Error(`acc_dat đã có dòng của bệnh nhân khác ngày ${today.iso} — số liệu sẽ lệch`)
            const insert = `INSERT INTO acc_dat (acc_dt, acc_cnt, trt_dt, trt_cnt, pat_no, km_cd, acc_tm,
                                                 claim_amt, rece_amt, rece_kbn, pflg, nte)
                            VALUES ($1::date, 1, $1::date, 1, $2, $3::int2, now() + make_interval(secs => $3::int),
                                    $4, $5, $6::int2, $7::int2, $8)`
            // 社保本人 (không vào 経理); 租税公課 1,234 tiền mặt; 預り金 500 (摘要 bị ẩn); その他入金 30,000 qua 口座１.
            await c.query(insert, [today.iso, PAT_NO, 40, 1000, 1000, 1, 0, null])
            await c.query(insert, [today.iso, PAT_NO, 100, 0, 1234, 1, 2, 'e2e 印紙'])
            await c.query(insert, [today.iso, PAT_NO, 85, 0, 500, 1, 1, 'e2e 預り'])
            await c.query(insert, [today.iso, PAT_NO, 62, 0, 30000, 2, 1, 'e2e 雑収入'])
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

    test('TC-1 — 日計データ F6: 経理入力一覧 theo 科目, chỉ dòng ≥ 60, 摘要 của 預り金 trống', async () => {
        await page.goto('/daily-ledger', { waitUntil: 'domcontentloaded' })
        await expect(page.getByRole('heading', { name: '日 計 表' })).toBeVisible({ timeout: 30_000 })
        await page.getByRole('button', { name: '日　　計　　表' }).click()
        await expect(fkey('F6 経理')).toBeVisible({ timeout: 30_000 })
        await page.keyboard.press('F6')
        await expect(page.getByRole('heading', { name: '経理入力一覧' })).toBeVisible({ timeout: 30_000 })

        await expect(rows(page)).toHaveCount(3)
        const expected = [
            ['62', '入金', 'その他入金', '口座１', '30,000', 'e2e 雑収入'],
            ['85', '入金', '預かり金', '現金', '500', ''],
            ['100', '出金', '租税公課', '現金', '1,234', 'e2e 印紙'],
        ]
        for (const [i, [kmCd, kbn, nm, rece, amount, nte]] of expected.entries()) {
            await expect(cell(page, i, 'accDt')).toHaveText(day)
            await expect(cell(page, i, 'kmKbn')).toHaveText(kbn)
            await expect(cell(page, i, 'kmCd')).toHaveText(kmCd)
            await expect(cell(page, i, 'kmNm')).toHaveText(nm)
            await expect(cell(page, i, 'receKbnNm')).toHaveText(rece)
            await expect(cell(page, i, 'amount')).toHaveText(amount)
            await expect(cell(page, i, 'nte')).toHaveText(nte)
        }
        await captureFixedUi(page, 'daily-ledger-accounting')

        await page.keyboard.press('F10')
        await expect(fkey('F6 経理')).toBeVisible({ timeout: 30_000 })
        await page.keyboard.press('F10')
        await expect(page.getByRole('button', { name: '日　　計　　表' })).toBeVisible({ timeout: 30_000 })
        await step()
    })

    test('TC-2 — 日計表 F7: 弥生会計対応テーブル, 入金 (kbn 1,3) / 出金 (kbn 2) khớp DB', async () => {
        const db = await withDb(async (c) => {
            const q = (kbns: number[]) => c.query(
                `SELECT m4.km_cd, m4.km_nm, m6.yayoi_cd, m6.yayoi_nm, m6.kbn, COALESCE(m6.tax_kbn, '') AS tax_kbn
                 FROM mst_iin_4 m4 JOIN mst_iin_6 m6 ON m6.km_cd = m4.km_cd
                 WHERE m4.km_kbn = ANY($1::int2[]) ORDER BY m4.km_kbn, m4.km_cd LIMIT 1`, [kbns])
            return { sale: (await q([1, 3])).rows[0], pay: (await q([2])).rows[0] }
        })

        await page.keyboard.press('F7')
        await expect(page.getByRole('heading', { name: '弥生会計対応テーブル' })).toBeVisible({ timeout: 30_000 })
        const sale = page.getByRole('region', { name: '入　　金' })
        const pay = page.getByRole('region', { name: '出　　金' })
        for (const [grid, row] of [[sale, db.sale], [pay, db.pay]] as const) {
            await expect(cell(grid, 0, 'kmCd')).toHaveText(String(row.km_cd))
            await expect(cell(grid, 0, 'kmNm')).toHaveText(row.km_nm)
            await expect(cell(grid, 0, 'yayoiCd')).toHaveText(String(row.yayoi_cd))
            await expect(cell(grid, 0, 'yayoiNm')).toHaveText(row.yayoi_nm)
            await expect(cell(grid, 0, 'kbn')).toHaveText(row.kbn)
            await expect(cell(grid, 0, 'taxKbn')).toHaveText(row.tax_kbn)
        }
        await captureFixedUi(page, 'daily-ledger-yayoi')

        await page.keyboard.press('F10')
        await expect(page.getByRole('button', { name: '日　　計　　表' })).toBeVisible({ timeout: 30_000 })
        await step()
    })
})
