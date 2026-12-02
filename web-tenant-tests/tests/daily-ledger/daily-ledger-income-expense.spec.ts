import { type Locator, type Page } from '@playwright/test'

import { captureFixedUi } from '../_shared/capture'
import { dbEnabled, withDb } from '../_shared/db'
import { expect, releaseSharedPage, test } from '../_shared/session'
import { makeStep, skipWithReason } from '../_shared/step'
import { createTestPatient, dropTestPatient } from '../_shared/test-patient'
import { cells, expectSortBehaviour, rows } from '../_shared/virtual-grid'

/**
 * 収支明細 (NIKEI frm207005, 日計データ F1) + F1 弥生変換. Nhánh feat/daily-ledger, commit 6168975a0.
 *
 * FACT bám theo source:
 *  - Dòng theo 科目: 保険窓口 (12 dòng 保険), 自由診療 (dòng 自由診療, KHÔNG gồm dòng 消費税), 診療外 (物品 標準 +
 *    軽減), rồi từng 科目 IINMST4 区分 1/2 với 件数 + 入金額 (pflg 1) / 支出額 của dòng 経理. Số 0 hiện trống.
 *    入金額 / 入金合計 lấy từ 日計データ TRỪ (預り金) (getTotal đọc cột rece / total, không phải d_rece / d_total).
 *  - 収入合計 = các dòng 診療 + tiền vào; 支出合計 = 件数 + 支出額 tiền ra.
 *  - F1: Q00026 はい ⇒ 09形式, いいえ ⇒ 04形式; file 弥生会計変換.txt Shift_JIS CRLF; I00005 TXT出力.
 *    09形式: 経理 借方 仕入 ⇒ 課対仕入込[軽減]X% + 適格 (lflg 0) / CODMST 904 (区分80%); 貸方 売上 ⇒ 課税売上込X%.
 *    会計 未収金 ⇒ 2 dòng 売掛金/未収金 (税別 + 仮受消費税), 摘要 = tên bệnh nhân.
 *
 * Ngày 2024-02-18 không có acc_dat nào ⇒ số liệu xác định. GHI: bệnh nhân 990225 + 4 dòng acc_dat ngày đó; afterAll
 * xoá. Cần TEST_DB=1.
 *   TEST_DB=1 npx playwright test tests/daily-ledger/daily-ledger-income-expense.spec.ts --workers=1
 */

test.describe.configure({ mode: 'serial', timeout: 120_000 })

skipWithReason(!dbEnabled, 'Cần TEST_DB=1 để seed acc_dat')

const PAT_NO = 990225
const DAY = '2024-02-18'
const BUS_DT = '2024/02/18'

test.describe('収支明細 (frm207005)', () => {
    let page: Page
    let step: () => Promise<void>
    let patNm = ''

    const line = (kmNm: string): Locator =>
        rows(page).filter({ has: page.getByTestId('cell-kmNm').getByText(kmNm, { exact: true }) })
    const num = async (l: Locator, id: string) =>
        Number(((await cells(l, id).textContent()) ?? '').replace(/[^\d-]/g, '') || 0)

    test.beforeAll(async ({ authedPage }) => {
        page = authedPage
        step = makeStep(page)
        await createTestPatient(DAY, { patNo: PAT_NO })
        await withDb(async (c) => {
            patNm = (await c.query('SELECT pat_nm FROM insurance WHERE pat_no = $1 ORDER BY pat_br LIMIT 1', [PAT_NO]))
                .rows[0].pat_nm as string
            const insert = `INSERT INTO acc_dat (acc_dt, acc_cnt, trt_dt, trt_cnt, pat_no, pat_br, km_cd, acc_tm,
                                                 claim_amt, tax, rece_amt, rece_tax, meds, rece_kbn, pflg, nte, lflg)
                            VALUES ($1::date, $2::int2, $1::date, 1, $3,
                                    (SELECT min(pat_br) FROM insurance WHERE pat_no = $3), $4::int2,
                                    $1::date + make_interval(hours => 1, mins => $2::int), $5, $6, $7, $8, $9, 1, $10,
                                    $11, $12)`
            // 自由診療１ 3,000 + 300, trả 1,000 + 100 ⇒ nợ 2,000 + 200.
            await c.query(insert, [DAY, 1, PAT_NO, 50, 3000, 300, 1000, 100, 0, 1, '', 0])
            // 経理: その他入金 (vào), 消耗材料 ×2 (ra, 8% 適格 + 10% 区分記載).
            await c.query(insert, [DAY, 2, PAT_NO, 62, 0, 0, 500, 50, 10, 1, 'E2E入金', 0])
            await c.query(insert, [DAY, 3, PAT_NO, 91, 0, 0, 1000, 80, 8, 2, 'E2E軽減', 0])
            await c.query(insert, [DAY, 4, PAT_NO, 91, 0, 0, 2000, 200, 10, 2, 'E2E区分', 1])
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

    test('TC-1 — 日計データ F1: dòng 診療 khớp 日計データ trừ (預り金), dòng 科目 + 2 dòng 合計, sort', async () => {
        await page.goto(`/daily-ledger/summary?kind=day&date=${DAY}`, { waitUntil: 'domcontentloaded' })
        await expect(page.getByRole('heading', { name: '日 計 表' })).toBeVisible({ timeout: 30_000 })
        const own = rows(page).filter({ has: page.getByTestId('cell-label').getByText('自由診療', { exact: true }) })
        await expect(cells(own, 'claim')).not.toHaveText('0', { timeout: 30_000 })
        const appr = await num(own, 'appr')
        const expected = {
            cnt: await num(own, 'cnt'),
            claim: await num(own, 'claim'),
            rece: (await num(own, 'dRece')) - appr,
            accr: await num(own, 'accr'),
            receTotal: (await num(own, 'dTotal')) - appr,
            unp: await num(own, 'upaid'),
        }
        await page.keyboard.press('F1')
        await expect(page.getByRole('heading', { name: '収支明細' })).toBeVisible({ timeout: 30_000 })
        await expect(page.getByText('令和06年02月18日', { exact: true })).toBeVisible({ timeout: 30_000 })

        const fmt = (n: number) => (n === 0 ? '' : n.toLocaleString('en-US'))
        for (const [id, v] of Object.entries(expected)) {
            await expect(cells(line('自由診療'), id), `自由診療 ${id}`).toHaveText(fmt(v))
        }
        await expect(cells(line('保険窓口'), 'cnt')).toHaveText('')
        await expect(cells(line('診療外'), 'claim')).toHaveText('')
        await expect(cells(line('その他入金'), 'cnt')).toHaveText('1')
        await expect(cells(line('その他入金'), 'rece')).toHaveText('500')
        await expect(cells(line('消耗材料'), 'cnt')).toHaveText('2')
        await expect(cells(line('消耗材料'), 'exp')).toHaveText('3,000')
        // Thứ tự theo 科目: 保険窓口(0), 自由診療(2), 診療外(3), rồi 61 国保連合会...
        await expect(cells(rows(page).nth(0), 'kmNm')).toHaveText('保険窓口')
        await expect(cells(rows(page).nth(1), 'kmNm')).toHaveText('自由診療')
        await expect(cells(rows(page).nth(2), 'kmNm')).toHaveText('診療外')

        const income = page.getByRole('row', { name: '収入合計' })
        const expense = page.getByRole('row', { name: '支出合計' })
        await expect(income.getByTestId('total-kmNm')).toHaveText('収入合計')
        await expect(income.getByTestId('total-cnt')).toHaveText(fmt(expected.cnt + 1))
        await expect(income.getByTestId('total-rece')).toHaveText(fmt(expected.rece + 500))
        await expect(income.getByTestId('total-exp')).toHaveText('')
        await expect(expense.getByTestId('total-cnt')).toHaveText('2')
        await expect(expense.getByTestId('total-exp')).toHaveText('3,000')
        await expect(expense.getByTestId('total-claim')).toHaveText('')
        await captureFixedUi(page, 'daily-ledger-income-expense')

        await expectSortBehaviour(page, '収支明細', '支出額', 'exp', true)
        await step()
    })

    test('TC-2 — F1 弥生変換: キャンセル không làm gì; いいえ ⇒ 04形式, はい ⇒ 09形式 (Shift_JIS)', async () => {
        // Không có hộp chọn nơi lưu ⇒ tải xuống thường, bắt được 'download'. goto kế tiếp tự trả lại.
        await page.evaluate(() => {
            delete (window as { showSaveFilePicker?: unknown }).showSaveFilePicker
        })
        const dialog = page.getByRole('alertdialog')

        await page.keyboard.press('F1')
        await expect(dialog).toContainText('弥生会計09形式で出力します。')
        await dialog.getByRole('button', { name: 'キャンセル' }).click()
        await expect(dialog).toBeHidden()

        const download = async (answer: 'はい' | 'いいえ') => {
            await page.keyboard.press('F1')
            await expect(dialog).toContainText('弥生会計09形式で出力します。')
            const [file] = await Promise.all([
                page.waitForEvent('download', { timeout: 60_000 }),
                dialog.getByRole('button', { name: answer }).click(),
            ])
            expect(file.suggestedFilename()).toBe('弥生会計変換.txt')
            const saved = test.info().outputPath(`yayoi-${answer}.txt`)
            await file.saveAs(saved)
            await expect(dialog).toContainText('TXT出力が完了しました。')
            await dialog.getByRole('button').first().click()
            const bytes = await import('node:fs/promises').then((fs) => fs.readFile(saved))
            const text = new TextDecoder('shift_jis').decode(bytes)
            expect(text.endsWith('\r\n'), 'mỗi dòng kết thúc CRLF').toBe(true)
            return text.split('\r\n').slice(0, -1)
        }

        expect(await download('いいえ')).toEqual([
            `1000,1,${BUS_DT},現金,,,対象外,500,雑収入,,,売上,500,E2E入金,0, ,0,0,0,0, ,no,no,no`,
            `1000,2,${BUS_DT},消耗品費,,,仕入,2000,現金,,,対象外,2000,E2E区分,0, ,0,0,0,0, ,no,no,no`,
            `1000,3,${BUS_DT},消耗品費,,,仕入,1000,現金,,,対象外,1000,E2E軽減,0, ,0,0,0,0, ,no,no,no`,
            `1000,4,${BUS_DT},売掛金,未収金,,対象外,2000,自由診療,,,売上,2000,${patNm},0, ,0,0,0,0, ,no,no,no`,
            `1000,5,${BUS_DT},売掛金,未収金,,対象外,200,仮受消費税,,,売上,200,${patNm},0, ,0,0,0,0, ,no,no,no`,
        ])
        expect(await download('はい')).toEqual([
            `2000,1, ,${BUS_DT},現金,,,対象外,500,0,雑収入,,,課税売上込10%,500,50,E2E入金, , ,0, , , , ,no`,
            `2000,2, ,${BUS_DT},消耗品費,,,課対仕入込10%区分80%,2000,200,現金,,,対象外,2000,0,E2E区分, , ,0, , , , ,no`,
            `2000,3, ,${BUS_DT},消耗品費,,,課対仕入込軽減8%適格,1000,80,現金,,,対象外,1000,0,E2E軽減, , ,0, , , , ,no`,
            `2000,4, ,${BUS_DT},売掛金,未収金,,対象外,2000,0,自由診療,,,売上,2000,0,${patNm}, , ,0, , , , ,no`,
            `2000,5, ,${BUS_DT},売掛金,未収金,,対象外,200,0,仮受消費税,,,売上,200,0,${patNm}, , ,0, , , , ,no`,
        ])

        await page.keyboard.press('F10')
        await expect(page.getByRole('heading', { name: '日 計 表' })).toBeVisible({ timeout: 30_000 })
        await step()
    })
})
