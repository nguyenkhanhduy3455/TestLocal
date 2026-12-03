import { type Locator, type Page } from '@playwright/test'

import {
    AGENT_AVAILABLE,
    AGENT_SKIP_REASON,
    type AgentPrintStub,
    fetchDatasource,
    type RenderRequestBody,
    routeAgentPrint,
} from '../_shared/agent-print'
import { captureFixedUi } from '../_shared/capture'
import { dbEnabled, withDb } from '../_shared/db'
import { foldForCompare, readPdf } from '../_shared/pdf-content'
import { expect, releaseSharedPage, test } from '../_shared/session'
import { makeStep, skipWithReason } from '../_shared/step'
import { createTestPatient, dropTestPatient } from '../_shared/test-patient'

/**
 * Các bản in nhóm C của 日計表. Nhánh feat/daily-ledger, commit 50792e377.
 *
 * FACT bám theo source:
 *  - 日計データ F4 入力一覧 (frm207002.printProc): Q00019 ⇒ rpt20700101, mỗi dòng NIKEI_PAYMENT theo 精算時刻 rồi 患者番号;
 *    dòng 会計 thiếu tiền gắn " ★" sau tên; F10–F29 = 件数 / 入金額 / 未収金回収 / 入金合計 / 未収金 của 保険・自費・物品・合計.
 *  - 日計データ F5「いいえ」(全帳票, CommonNikei.nikeiPrintProc): 入力一覧 → 残高照会 (rpt20700501) → 窓口明細 → 収支明細.
 *    残高照会: 前日残高 = dòng NIKEI_REM của chính 精算日; 現金 入金 = NIKEI_ACC 入金 + 会計 đã thu, 出金 = NIKEI_ACC 出金.
 *  - 来患一覧 F1 (frm207007.printProc): Q00019 ⇒ rpt20700201, các dòng 会計 保険/自費 (không có 預り金), 精算日 = nhãn kỳ.
 *  - 月計データ F1 (frm207008.printProc): Q00019 ⇒ rpt20700901, một dòng mỗi ngày 1日…, コメント「…分　月計表」.
 *
 * IN: agent thật render preview — /v1/print bị route chặn; tải PDF soi chữ có mặt. Cần TEST_AGENT=1 (+ TEST_AGENT_BASE_URL
 * nếu agent không ở cổng mặc định).
 *
 * GHI: bệnh nhân 990226 + 4 dòng acc_dat + 1 dòng nikei_rem ngày 2024-02-18 (ngày không có dữ liệu nào khác); afterAll
 * xoá hết (kèm _deleted). Cần TEST_DB=1.
 *   TEST_DB=1 TEST_AGENT=1 TEST_AGENT_BASE_URL=https://127.0.0.1:58248 \
 *     npx playwright test tests/daily-ledger/daily-ledger-prints.spec.ts --workers=1
 */

test.describe.configure({ mode: 'serial', timeout: 180_000 })

skipWithReason(!dbEnabled, 'Cần TEST_DB=1 để seed acc_dat / nikei_rem')

const PAT_NO = 990226
const DAY = '2024-02-18'
const TERM = '令和06年02月18日'

test.describe('日計表 — 入力一覧 / 残高照会 / 来患一覧 / 月計データ の印刷', () => {
    let page: Page
    let step: () => Promise<void>
    let agent: AgentPrintStub | null = null
    let patNm = ''

    const alert = (): Locator => page.getByRole('alertdialog').first()

    test.beforeAll(async ({ authedPage }) => {
        page = authedPage
        step = makeStep(page)
        agent = await routeAgentPrint(page, AGENT_AVAILABLE ? 'real' : 'preview')
        await createTestPatient(DAY, { patNo: PAT_NO })
        await withDb(async (c) => {
            const others = await c.query('SELECT 1 FROM acc_dat WHERE acc_dt = $1 AND pat_no <> $2 LIMIT 1', [DAY, PAT_NO])
            if (others.rowCount) throw new Error(`acc_dat đã có dòng của bệnh nhân khác ngày ${DAY} — số liệu sẽ lệch`)
            const rem = await c.query('SELECT 1 FROM nikei_rem WHERE acc_dt = $1', [DAY])
            if (rem.rowCount) throw new Error(`nikei_rem đã có dòng ngày ${DAY}`)
            patNm = (await c.query('SELECT pat_nm FROM insurance WHERE pat_no = $1 ORDER BY pat_br LIMIT 1', [PAT_NO]))
                .rows[0].pat_nm as string
            const insert = `INSERT INTO acc_dat (acc_dt, acc_cnt, trt_dt, trt_cnt, pat_no, pat_br, km_cd, acc_tm,
                                                 score, claim_amt, tax, rece_amt, rece_tax, rece_kbn, pflg, nte)
                            VALUES ($1::date, $2::int2, $1::date, 1, $3,
                                    (SELECT min(pat_br) FROM insurance WHERE pat_no = $3), $4::int2,
                                    $1::date + make_interval(hours => 1, mins => $2::int), $5, $6, $7, $8, $9, $10, $11,
                                    $12)`
            // 社保本人 1,200 trả 1,000 (★); 自費 3,000 + 300 trả 1,000 + 100 (★); 預り金 500 vào 口座１;
            // 経理 租税公課 (km 100) chi 300 tiền mặt.
            await c.query(insert, [DAY, 1, PAT_NO, 40, 120, 1200, 0, 1000, 0, 1, 1, ''])
            await c.query(insert, [DAY, 2, PAT_NO, 50, 0, 3000, 300, 1000, 100, 1, 1, ''])
            await c.query(insert, [DAY, 3, PAT_NO, 85, 0, 0, 0, 500, 0, 2, 1, ''])
            await c.query(insert, [DAY, 4, PAT_NO, 100, 0, 0, 0, 300, 0, 1, 2, 'E2E租税'])
            const zeros = Array(9).fill(0)
            await c.query(
                `INSERT INTO nikei_rem (acc_dt, b_ins_due, b_own_due, b_gds_due, b_dep_due, b_cash, b_act1, b_act2, b_act3,
                                        b_other, c_ins_due, c_own_due, c_gds_due, c_dep_due, c_cash, c_act1, c_act2,
                                        c_act3, c_other)
                 VALUES ($1::date, 4000, 0, 0, 0, 10000, 0, 0, 0, 0, ${zeros.map((_, i) => `$${i + 2}`).join(', ')})`,
                [DAY, ...zeros],
            )
        })
    })

    test.afterAll(async () => {
        await agent?.dispose().catch(() => {})
        await releaseSharedPage(page)
        await withDb(async (c) => {
            await c.query('DELETE FROM acc_dat WHERE pat_no = $1', [PAT_NO])
            await c.query('DELETE FROM acc_dat_deleted WHERE pat_no = $1', [PAT_NO]).catch(() => {})
            await c.query('DELETE FROM nikei_rem WHERE acc_dt = $1', [DAY])
            await c.query('DELETE FROM nikei_rem_deleted WHERE acc_dt = $1', [DAY]).catch(() => {})
        }).catch(() => {})
        await dropTestPatient(PAT_NO).catch(() => {})
    })

    /** Preview lần lượt từng trang của job: chờ, tải PDF, trả text rồi đóng (F10) để trang sau mở. */
    const takePreviews = async (count: number, capture: string): Promise<string[]> => {
        const texts: string[] = []
        for (let i = 1; i <= count; i++) {
            const preview = page.getByRole('dialog').filter({ hasText: '日計表プレビュー' }).last()
            await expect(preview, `trang ${i}: agent không trả preview`).toBeVisible({ timeout: 90_000 })
            const src = await preview.locator('iframe').getAttribute('src')
            expect(src, `trang ${i}: iframe không có src`).toMatch(/\/tmp\/[0-9a-fA-F-]{36}\.pdf\?ticket=/)
            const res = await page.request.get(src!.split('#')[0]!)
            expect(res.ok(), `trang ${i}: tải PDF lỗi ${res.status()}`).toBe(true)
            const body = await res.body()
            await test.info().attach(`${capture}-${i}.pdf`, { body, contentType: 'application/pdf' })
            const pdf = await readPdf(body)
            console.log(`PDF ${capture} trang ${i}:`, pdf.text.replace(/\s+/g, ' ').slice(0, 400))
            texts.push(pdf.text)
            await page.waitForTimeout(1500)
            await captureFixedUi(page, `${capture}-${i}`)
            await preview.getByRole('button', { name: 'F10 戻る' }).click()
            await expect(preview).toBeHidden({ timeout: 10_000 })
        }
        return texts
    }

    const renders = async (): Promise<RenderRequestBody[]> => {
        const ds = await fetchDatasource(page, await agent!.waitForStart())
        return [ds.data.renderRequest, ...(ds.data.additionalRenderRequests ?? [])] as RenderRequestBody[]
    }

    const okQ00019 = async () => {
        await expect(alert()).toContainText('印刷してよろしいですか？')
        await alert().getByRole('button', { name: 'OK' }).click()
    }

    test('TC-1 — 日計データ F4 入力一覧: rpt20700101, dòng theo 精算時刻, ★, ô 窓口明細 / 残高照会', async () => {
        test.skip(!AGENT_AVAILABLE, AGENT_SKIP_REASON)
        await page.goto(`/daily-ledger/summary?kind=day&date=${DAY}`, { waitUntil: 'domcontentloaded' })
        await expect(page.getByRole('heading', { name: '日 計 表' })).toBeVisible({ timeout: 30_000 })
        await expect(page.getByText(TERM, { exact: true })).toBeVisible({ timeout: 30_000 })
        agent!.reset()
        await page.keyboard.press('F4')
        await okQ00019()
        const all = await renders()
        expect(all.map((r) => r.reportId)).toEqual(['rpt20700101'])
        const input = (all[0]!.dataJson as Record<string, Record<string, unknown>[]>).INPUT!
        expect(input.map((r) => r.NAME)).toEqual([`${patNm} 社保・本人 ★`, `${patNm} 自由診療１ ★`, '預かり金'])
        expect(input[0]).toMatchObject({ F1: TERM, BPNO: String(PAT_NO), INPUT: 1000, INPUT_K: '現金' })
        expect(input[2]).toMatchObject({ BPNO: '', INPUT: 500, INPUT_K: '口座１' })
        // 保険 件数 / 入金額 (+ 預り金 500 bệnh nhân gửi, getDepList) / 未収金回収 / 入金合計 / 未収金; 自費 件数 và
        // 未収金 (3,300 − 1,100).
        expect([input[0]!.F10, input[0]!.F11, input[0]!.F12, input[0]!.F13, input[0]!.F14]).toEqual([1, 1500, 0, 1500, 200])
        expect([input[0]!.F15, input[0]!.F19]).toEqual([1, 2200])
        expect([input[0]!.F58, input[0]!.F59, input[0]!.F60]).toEqual([0, 0, input[0]!.F57])

        const [pdf] = await takePreviews(1, 'daily-ledger-input-list')
        expect(pdf, '入力一覧: thiếu 日付').toContain(TERM)
        expect(foldForCompare(pdf!), '入力一覧: thiếu tên').toContain(foldForCompare(patNm).slice(0, 4))
        expect(pdf, '入力一覧: thiếu 未収金 自費').toMatch(/2,200/)
        expect(pdf, '入力一覧: thiếu 預かり金').toContain('預かり金')
        await step()
    })

    test('TC-2 — 日計データ F5「いいえ」: 入力一覧 → 残高照会 → 窓口明細 → 収支明細; 残高照会 từ 前日残高', async () => {
        test.skip(!AGENT_AVAILABLE, AGENT_SKIP_REASON)
        agent!.reset()
        await page.keyboard.press('F5')
        await expect(alert()).toContainText('入力一覧')
        await alert().getByRole('button', { name: 'いいえ' }).click()
        const all = await renders()
        expect(all.map((r) => r.reportId)).toEqual(['rpt20700801', 'rpt20700501', 'rpt20700701', 'rpt20700601'])
        const inquiry = (all[1]!.dataJson as Record<string, Record<string, unknown>[]>)['移動状況']![0]!
        expect(inquiry).toMatchObject({
            日付: TERM,
            保険＿残高: 4000,
            保険＿未収: 200,
            保険＿当日残高: 4200,
            自費＿未収: 2200,
            預り金＿預かり: 500,
            現金＿残高: 10000,
            // 会計 thu 1,000 + 1,100; chi 租税公課 300.
            現金＿入金: 2100,
            現金＿出金: 300,
            現金＿当日残高: 11800,
            // 預り金 là dòng NIKEI_ACC 入金 của 口座１.
            口座1＿入金: 500,
        })

        const [, balance] = await takePreviews(4, 'daily-ledger-all')
        expect(balance, '残高照会: thiếu 現金 当日残高').toMatch(/11,800/)
        expect(balance, '残高照会: thiếu 前日残高').toMatch(/10,000/)
        await step()
    })

    test('TC-3 — 月計データ F1: rpt20700901, 29 dòng 1日…29日, ngày 18 có số của ca seed', async () => {
        test.skip(!AGENT_AVAILABLE, AGENT_SKIP_REASON)
        await page.goto(`/daily-ledger/monthly?date=${DAY}`, { waitUntil: 'domcontentloaded' })
        await expect(page.getByRole('heading', { name: '月計データ' })).toBeVisible({ timeout: 30_000 })
        // F1 stays disabled until the month is loaded (the WinForm loads it before the screen shows).
        await expect(page.getByRole('main').getByText('29日', { exact: true })).toBeVisible({ timeout: 30_000 })
        agent!.reset()
        await page.keyboard.press('F1')
        await okQ00019()
        const all = await renders()
        expect(all.map((r) => r.reportId)).toEqual(['rpt20700901'])
        const mon = (all[0]!.dataJson as Record<string, Record<string, unknown>[]>).mon!
        expect(mon).toHaveLength(29)
        expect(mon[0]).toMatchObject({ コメント: '令和06年02月分　月計表', 日付: '1日' })
        expect(mon[17]).toMatchObject({ 日付: '18日', 保険請求額: 1200, 自費請求額: 3300 })

        const [pdf] = await takePreviews(1, 'daily-ledger-monthly-print')
        expect(pdf, '月計データ: thiếu tiêu đề').toContain('令和06年02月分')
        expect(pdf, '月計データ: thiếu 29日').toContain('29日')
        await step()
    })
    test('TC-4 — 来患一覧 F1: rpt20700201, 2 dòng 会計, 精算日 = nhãn kỳ', async () => {
        test.skip(!AGENT_AVAILABLE, AGENT_SKIP_REASON)
        await page.goto(`/daily-ledger/summary?kind=day&date=${DAY}`, { waitUntil: 'domcontentloaded' })
        await expect(page.getByText(TERM, { exact: true })).toBeVisible({ timeout: 30_000 })
        await page.keyboard.press('F2')
        await expect(page.getByRole('heading', { name: '来患一覧' })).toBeVisible({ timeout: 30_000 })
        agent!.reset()
        await page.keyboard.press('F1')
        await okQ00019()
        const all = await renders()
        expect(all.map((r) => r.reportId)).toEqual(['rpt20700201'])
        const raikan = (all[0]!.dataJson as Record<string, Record<string, unknown>[]>).RAIKAN!
        expect(raikan.map((r) => r['保険種別'])).toEqual(['社保・本人', '自由診療１'])
        expect(raikan[1]).toMatchObject({ 請求額: 3300, 入金額: 1100, 未収金: 2200, 備考: '未収金発生', 精算日: TERM })

        const [pdf] = await takePreviews(1, 'daily-ledger-visits-print')
        expect(foldForCompare(pdf!), '来患一覧: thiếu tên').toContain(foldForCompare(patNm).slice(0, 4))
        expect(pdf, '来患一覧: thiếu 請求額 自費').toMatch(/3,300/)
        await page.keyboard.press('F10')
        await expect(page.getByRole('heading', { name: '日 計 表' })).toBeVisible({ timeout: 30_000 })
        await step()
    })
})
