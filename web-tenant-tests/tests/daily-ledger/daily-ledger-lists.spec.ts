import { type Locator, type Page } from '@playwright/test'

import { captureFixedUi } from '../_shared/capture'
import { dbEnabled, withDb } from '../_shared/db'
import { expect, releaseSharedPage, test } from '../_shared/session'
import { makeStep, skipWithReason } from '../_shared/step'
import { createTestPatient, dropTestPatient } from '../_shared/test-patient'
import { cells, expectSortBehaviour, header, rows } from '../_shared/virtual-grid'

/**
 * 経理入力一覧 (NIKEI frm207006, 日計データ F6) + 弥生会計対応テーブル (frm207009, 日計表 F7)
 * + 来患一覧 / 自費患者一覧 (frm207007, 日計データ F2 / 月計データ F8) + 月計データ theo ngày (frm207008, F7).
 * Nhánh feat/daily-ledger, commit e50af2534 + bdae1de99 + e1f3e75c2.
 *
 * FACT bám theo source:
 *  - frm207001.editAccData → NIKEI_ACC chỉ gồm dòng km_cd ≥ 60; NikeiAcc.getNikeiAcc ORDER BY km_cd;
 *    精算日 = ký tự đầu 元号 + yy年MM月dd日; 入／出 = 返金 (≥ 240) hoặc km_kbn ≠ 1 ⇒ 出金; 摘要 của km 85 để trống;
 *    区分 = CODMST 17 theo rece_kbn; 金額 N0.
 *  - frm207009: lưới trái 入金 = IINMST4 km_kbn (1,3), phải 出金 = km_kbn 2, INNER JOIN IINMST6, theo km_kbn, km_cd.
 *  - F10 của cả hai quay về màn trước (日計データ / 日計表).
 *  - frm207007.editDspData: 日計 lấy 科目 40–59 + 240–259, 月計 chỉ 50–56, theo acc_tm; 請求額 = 請求 − 割引 + 税;
 *    預り金 (km 85) của bệnh nhân gán cho dòng 会計 đầu tiên (getDepList) ⇒ 入金額 cộng thêm, 備考 預り金充当;
 *    trả thiếu ⇒ 未収金発生; dòng 合計 không header: 患者番号 = số dòng, 氏名 = 人. F2 経理 → 経理入力一覧 → F10
 *    về 日計データ (history WinForm).
 *  - frm207008.editDspData: 1 dòng / ngày (N日); 保険 gồm cả 預り金 85; 自費 cộng thuế; 経理 không cộng tiền nhưng
 *    vẫn đếm 総人数; 自費入金額 không có dấu phẩy (WINFORM-BUG: CellFormatting ghi nhầm "r_rece").
 *
 * GHI: bệnh nhân 990223 + 5 dòng acc_dat hôm nay (giờ Nhật). afterAll xoá. Cần TEST_DB=1.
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
            // pat_br theo bảo hiểm của bệnh nhân clone để 氏名 (join insurance) hiện ra.
            const insert = `INSERT INTO acc_dat (acc_dt, acc_cnt, trt_dt, trt_cnt, pat_no, pat_br, km_cd, acc_tm,
                                                 claim_amt, rece_amt, rece_kbn, pflg, nte, tax)
                            VALUES ($1::date, 1, $1::date, 1, $2,
                                    (SELECT min(pat_br) FROM insurance WHERE pat_no = $2), $3::int2,
                                    now() + make_interval(secs => $3::int), $4, $5, $6::int2, $7::int2, $8, $9)`
            // 社保本人 (không vào 経理); 租税公課 1,234 tiền mặt; 預り金 500 (摘要 bị ẩn); その他入金 30,000 qua 口座１.
            // 自由診療１ 3,000 + thuế 300 trả 1,000 (未収金発生).
            await c.query(insert, [today.iso, PAT_NO, 40, 1000, 1000, 1, 0, null, 0])
            await c.query(insert, [today.iso, PAT_NO, 100, 0, 1234, 1, 2, 'e2e 印紙', 0])
            await c.query(insert, [today.iso, PAT_NO, 85, 0, 500, 1, 1, 'e2e 預り', 0])
            await c.query(insert, [today.iso, PAT_NO, 62, 0, 30000, 2, 1, 'e2e 雑収入', 0])
            await c.query(insert, [today.iso, PAT_NO, 50, 3000, 1000, 1, 0, null, 300])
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

    test('TC-3 — 日計データ F2: 来患一覧 theo 精算時刻, 預り金 gán dòng đầu, dòng 合計; F2 経理 → F10 về 日計データ', async () => {
        const who = await withDb(async (c) => {
            const nm = (await c.query('SELECT pat_nm FROM insurance WHERE pat_no = $1 ORDER BY pat_br LIMIT 1', [PAT_NO])).rows[0].pat_nm as string
            const due = (await c.query(
                `SELECT ins_due_bal + own_due_bal + own_due_exc + gds_due_bal + gds_due_exc AS due
                 FROM person_exp WHERE pat_no = $1`, [PAT_NO])).rows[0]?.due as number | undefined
            return { nm, due: due === undefined ? '' : due.toLocaleString('en-US') }
        })

        await page.getByRole('button', { name: '日　　計　　表' }).click()
        await expect(fkey('F2 来患一覧')).toBeVisible({ timeout: 30_000 })
        // frm207002 tắt sort mọi cột (NotSortable).
        await expect(page.locator('[aria-sort]')).toHaveCount(0)
        await page.keyboard.press('F2')
        await expect(page.getByRole('heading', { name: '来患一覧' })).toBeVisible({ timeout: 30_000 })

        await expect(rows(page)).toHaveCount(2)
        const expected = [
            // 社保・本人: 預り金 500 gán vào đây ⇒ 入金額 1,500.
            ['社保・本人', '1,000', '1,500', '0', '1,500', '500', '0', '預り金充当'],
            ['自由診療１', '3,300', '1,000', '0', '1,000', '0', '2,300', '未収金発生'],
        ]
        for (const [i, [kmNm, claim, rece, accr, total, dep, misyu, nte]] of expected.entries()) {
            await expect(cell(page, i, 'patNo')).toHaveText(String(PAT_NO))
            await expect(cell(page, i, 'patNm')).toHaveText(who.nm)
            await expect(cell(page, i, 'kmNm')).toHaveText(kmNm)
            await expect(cell(page, i, 'claim')).toHaveText(claim)
            await expect(cell(page, i, 'rece')).toHaveText(rece)
            await expect(cell(page, i, 'accr')).toHaveText(accr)
            await expect(cell(page, i, 'totalRece')).toHaveText(total)
            await expect(cell(page, i, 'dep')).toHaveText(dep)
            await expect(cell(page, i, 'misyu')).toHaveText(misyu)
            await expect(cell(page, i, 'nte')).toHaveText(nte)
            await expect(cell(page, i, 'misyuDue')).toHaveText(who.due)
        }
        await expect(page.getByLabel('該当人数')).toHaveText('該当人数：2人')
        const total = (id: string): Locator => page.getByTestId(`total-${id}`)
        await expect(total('patNo')).toHaveText('2')
        await expect(total('patNm')).toHaveText('人')
        await expect(total('claim')).toHaveText('4,300')
        await expect(total('rece')).toHaveText('2,500')
        await expect(total('totalRece')).toHaveText('2,500')
        await expect(total('dep')).toHaveText('500')
        await expect(total('misyu')).toHaveText('2,300')
        await captureFixedUi(page, 'daily-ledger-visits')

        // frm207007 không tắt sort: click 請求額 ⇒ tăng dần, lần nữa ⇒ giảm dần.
        await expectSortBehaviour(page, '来患一覧', '請求額', 'claim', true)
        await header(page, '請求額').click()
        await expect(cell(page, 0, 'claim')).toHaveText('3,300')

        await page.keyboard.press('F2')
        await expect(page.getByRole('heading', { name: '経理入力一覧' })).toBeVisible({ timeout: 30_000 })
        await page.keyboard.press('F10')
        await expect(fkey('F2 来患一覧')).toBeVisible({ timeout: 30_000 })
        await page.keyboard.press('F10')
        await expect(page.getByRole('button', { name: '月　　計　　表' })).toBeVisible({ timeout: 30_000 })
        await step()
    })

    test('TC-4 — 月計データ F8: 自費患者一覧 chỉ có 自費, có dòng của 990223', async () => {
        await page.getByRole('button', { name: '月　　計　　表' }).click()
        await expect(fkey('F8 自費一覧')).toBeVisible({ timeout: 30_000 })
        await expect(fkey('F2 来患一覧')).toBeHidden()
        // Nút ẩn (btnChgVisible false) thì phím cũng không chạy.
        await page.keyboard.press('F2')
        await expect(page.getByRole('heading', { name: '来患一覧' })).toBeHidden()
        await expect(page.getByRole('heading', { name: '月 計 表' })).toBeVisible()
        await page.keyboard.press('F8')
        await expect(page.getByRole('heading', { name: '自費患者一覧' })).toBeVisible({ timeout: 30_000 })

        // Cả tháng có thể có 会計 của bệnh nhân khác: chỉ soi dòng của 990223 và việc mọi dòng đều là 自費.
        const mine = rows(page).filter({ has: page.getByTestId('cell-patNo').getByText(String(PAT_NO), { exact: true }) })
        await expect(mine).toHaveCount(1)
        await expect(cells(mine, 'kmNm')).toHaveText('自由診療１')
        await expect(cells(mine, 'claim')).toHaveText('3,300')
        await expect(cells(mine, 'misyu')).toHaveText('2,300')
        for (const name of await cells(page, 'kmNm').allTextContents()) expect(name).toMatch(/^自由診療/)
        await captureFixedUi(page, 'daily-ledger-own-pay')

        await page.keyboard.press('F10')
        await expect(fkey('F8 自費一覧')).toBeVisible({ timeout: 30_000 })
        await page.keyboard.press('F10')
        await expect(page.getByRole('button', { name: '月　　計　　表' })).toBeVisible({ timeout: 30_000 })
        await step()
    })

    test('TC-5 — 月計データ F7: 1 dòng / ngày, dòng hôm nay khớp seed', async () => {
        await page.getByRole('button', { name: '月　　計　　表' }).click()
        await expect(fkey('F7 月計データ')).toBeVisible({ timeout: 30_000 })
        await page.keyboard.press('F7')
        await expect(page.getByRole('heading', { name: '月計データ' })).toBeVisible({ timeout: 30_000 })

        const daysInMonth = new Date(Date.UTC(today.y, today.m, 0)).getUTCDate()
        await expect(rows(page)).toHaveCount(daysInMonth)
        const i = today.d - 1
        await expect(cell(page, i, 'day')).toHaveText(`${today.d}日`)
        await expect(cell(page, i, 'cnt')).toHaveText('1')
        await expect(cell(page, i, 'score')).toHaveText('0')
        await expect(cell(page, i, 'claim')).toHaveText('1,000')
        // 社保 1,000 + 預り金 500.
        await expect(cell(page, i, 'rece')).toHaveText('1,500')
        await expect(cell(page, i, 'jCnt')).toHaveText('1')
        await expect(cell(page, i, 'jClaim')).toHaveText('3,300')
        await expect(cell(page, i, 'jRece')).toHaveText('1000')
        await expect(cell(page, i, 'bTotalRece')).toHaveText('0')
        await expect(cell(page, i, 'totalRece')).toHaveText('2,500')
        await captureFixedUi(page, 'daily-ledger-monthly')

        await page.keyboard.press('F10')
        await expect(fkey('F7 月計データ')).toBeVisible({ timeout: 30_000 })
        await page.keyboard.press('F10')
        await expect(page.getByRole('button', { name: '月　　計　　表' })).toBeVisible({ timeout: 30_000 })
        await step()
    })
})
