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
import { MSG } from '../_shared/msgtbl'
import { foldForCompare, readPdf } from '../_shared/pdf-content'
import { expect, releaseSharedPage, test } from '../_shared/session'
import { makeStep, skipWithReason } from '../_shared/step'
import { createTestPatient, dropTestPatient } from '../_shared/test-patient'
import { cells, rows } from '../_shared/virtual-grid'

/**
 * 日計表 (NIKEI frm207001) + 日計データ (frm207002) ở /daily-ledger. Nhánh feat/daily-ledger, commit 132f55d26.
 *
 * FACT bám theo source:
 *  - frm207001.initProc: 精算日 = hôm nay; mst_iin_1.pass_flg = 1 ⇒ 月計表 / 年計表 khoá + dòng ※, F1 ﾊﾟｽﾜｰﾄﾞ bật.
 *  - frm902014: sai mật khẩu ⇒ E00002「パスワード」; đúng ⇒ đóng, mở khoá 月計表 / 年計表, F1 tắt.
 *  - frm207001.getTotalData: 社保本人 (km 40) nhận 預り金 (km 85) của bệnh nhân một lần (入金額 = rece + appr);
 *    自費 (km 50) 請求額 gồm thuế, 未収金 = 請求 − 入金; dòng 合計 bỏ 3 dòng 消費税.
 *  - frm207002.preInit: 日計表 ẩn F7 / F8; 月計表 ẩn F2–F4; lblTerm 日計 = 和暦 đầy đủ, 月計 = năm tháng.
 *  - F10 của 日計データ ⇒ 日計表 như cũ (vẫn mở khoá).
 *  - frm207002.btnF5_Click → CommonNikei.nikeiPrintProc: 日計表 hỏi Q00027, はい ⇒ 入力一覧 (rpt20700801) +
 *    窓口明細 (rpt20700701); 月計表 hỏi Q00019 ⇒ 窓口明細 + 収支明細 (rpt20700601), tiêu đề （月計表）.
 *
 * IN (TC-3b, TC-4b): agent thật render preview từng trang — /v1/print bị route chặn; tải PDF soi số tiền + tên.
 * Cần TEST_AGENT=1 (agent qua tunnel).
 *
 * GHI: bệnh nhân 990221 + 3 dòng acc_dat hôm nay (giờ Nhật); mst_iin_1.pass_flg/pass đổi tạm. afterAll xoá bệnh nhân
 * (kèm acc_dat, _deleted) và trả mst_iin_1 về như cũ. Cần TEST_DB=1. Login: authedPage.
 *   TEST_DB=1 npx playwright test tests/daily-ledger/daily-ledger.spec.ts --workers=1
 */

test.describe.configure({ mode: 'serial', timeout: 180_000 })

skipWithReason(!dbEnabled, 'Cần TEST_DB=1 để seed acc_dat / mst_iin_1')

const PAT_NO = 990221
const PASSWORD = 'e2e123'
const SHAHO_HONNIN = 0
const OWN = 12
const TOTAL = 18

function jstToday(): { y: number; m: number; d: number; iso: string } {
    const iso = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo' }).format(new Date())
    const [y, m, d] = iso.split('-').map(Number)
    return { y, m, d, iso }
}

test.describe('日計表 (frm207001 / frm207002)', () => {
    let page: Page
    let step: () => Promise<void>
    const today = jstToday()
    const reiwa = String(today.y - 2018).padStart(2, '0')
    const mm = String(today.m).padStart(2, '0')
    let savedIin: { pass_flg: number | null; pass: string | null } | null = null
    let agent: AgentPrintStub | null = null
    let patNm = ''

    const alert = (): Locator => page.getByRole('alertdialog').first()
    const closeAlert = async () => {
        await alert().getByRole('button', { name: /^(OK|はい|Yes)$/ }).click()
        await expect(alert()).toBeHidden()
    }
    const fkey = (name: string): Locator => page.getByRole('button', { name, exact: true })
    const totalButton = (label: string): Locator => page.getByRole('button', { name: label })
    const row = (i: number): Locator => rows(page).nth(i)
    const cell = (i: number, col: string): Locator => cells(row(i), col)

    test.beforeAll(async ({ authedPage }) => {
        page = authedPage
        step = makeStep(page)
        agent = await routeAgentPrint(page, AGENT_AVAILABLE ? 'real' : 'preview')
        await createTestPatient(today.iso, { patNo: PAT_NO })
        await withDb(async (c) => {
            const others = await c.query('SELECT 1 FROM acc_dat WHERE acc_dt = $1 AND pat_no <> $2 LIMIT 1', [today.iso, PAT_NO])
            if (others.rowCount) throw new Error(`acc_dat đã có dòng của bệnh nhân khác ngày ${today.iso} — số liệu sẽ lệch`)
            savedIin = (await c.query('SELECT pass_flg, pass FROM mst_iin_1 WHERE key_id = 1')).rows[0] ?? null
            await c.query('UPDATE mst_iin_1 SET pass_flg = 1, pass = $1 WHERE key_id = 1', [PASSWORD])
            // pat_br: 日計 joins the patient name by pat_no + pat_br, as WinForm does.
            const insert = `INSERT INTO acc_dat (acc_dt, acc_cnt, trt_dt, trt_cnt, pat_no, pat_br, km_cd, acc_tm,
                                                 score, claim_amt, tax, rece_amt, rece_tax)
                            VALUES ($1::date, 1, $1::date, 1, $2, (SELECT min(pat_br) FROM insurance WHERE pat_no = $2),
                                    $3::int2, now() + make_interval(secs => $3::int), $4, $5, $6, $7, $8)`
            // 社保本人 trả đủ 1,200; 預り金 500; 自費 3,000 + thuế 300, trả 1,000 + thuế 100.
            await c.query(insert, [today.iso, PAT_NO, 40, 120, 1200, 0, 1200, 0])
            await c.query(insert, [today.iso, PAT_NO, 85, 0, 0, 0, 500, 0])
            await c.query(insert, [today.iso, PAT_NO, 50, 0, 3000, 300, 1000, 100])
            patNm = (await c.query('SELECT pat_nm FROM insurance WHERE pat_no = $1 ORDER BY pat_br LIMIT 1', [PAT_NO]))
                .rows[0]?.pat_nm ?? ''
        })
    })

    test.afterAll(async () => {
        await agent?.dispose().catch(() => {})
        await releaseSharedPage(page)
        await withDb(async (c) => {
            await c.query('DELETE FROM acc_dat WHERE pat_no = $1', [PAT_NO])
            await c.query('DELETE FROM acc_dat_deleted WHERE pat_no = $1', [PAT_NO]).catch(() => {})
            if (savedIin) {
                await c.query('UPDATE mst_iin_1 SET pass_flg = $1, pass = $2 WHERE key_id = 1', [
                    savedIin.pass_flg,
                    savedIin.pass,
                ])
            }
        }).catch(() => {})
        await dropTestPatient(PAT_NO).catch(() => {})
    })

    test('TC-1 — mở màn: khoá 月計表 / 年計表, hiện dòng ※, F1 bật', async () => {
        await page.goto('/daily-ledger', { waitUntil: 'domcontentloaded' })
        await expect(page.getByRole('heading', { name: '日 計 表' })).toBeVisible({ timeout: 30_000 })
        await expect(page.getByText('※月計表及び年計表を使用する場合、パスワードを入力して下さい')).toBeVisible()
        await expect(totalButton('日　　計　　表')).toBeEnabled()
        await expect(totalButton('月　　計　　表')).toBeDisabled()
        await expect(totalButton('年　　計　　表')).toBeDisabled()
        await expect(fkey('F1 ﾊﾟｽﾜｰﾄﾞ')).toBeEnabled()
        await captureFixedUi(page, 'daily-ledger-locked')
        await step()
    })

    test('TC-2 — F1 ﾊﾟｽﾜｰﾄﾞ: sai ⇒ E00002, đúng ⇒ mở khoá', async () => {
        await page.keyboard.press('F1')
        const dialog = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'パスワード入力' }) })
        await expect(dialog).toBeVisible()
        const input = dialog.getByLabel('パスワード：')
        await expect(input).toBeFocused()

        await input.fill('wrong')
        await input.press('Enter')
        await expect(alert()).toContainText(MSG.E00002('パスワード'))
        await closeAlert()
        await expect(input).toBeFocused()

        await input.fill(PASSWORD)
        await page.keyboard.press('F9')
        await expect(dialog).toBeHidden()
        await expect(page.getByText('※月計表及び年計表を使用する場合、パスワードを入力して下さい')).toBeHidden()
        await expect(totalButton('月　　計　　表')).toBeEnabled()
        await expect(fkey('F1 ﾊﾟｽﾜｰﾄﾞ')).toBeDisabled()
        await step()
    })

    test('TC-3 — 日計表: 19 dòng, 預り金 vào 社保本人, 自費 có 未収金, 合計 bỏ thuế; ẩn F7 / F8', async () => {
        await totalButton('日　　計　　表').click()
        await expect(page).toHaveURL(new RegExp(`/daily-ledger/summary\\?.*kind=day`))
        await expect(page.getByText(`令和${reiwa}年${mm}月${String(today.d).padStart(2, '0')}日`)).toBeVisible({
            timeout: 30_000,
        })
        await expect(rows(page)).toHaveCount(19)
        await expect(cell(SHAHO_HONNIN, 'label')).toHaveText('社保本人')
        await expect(cell(SHAHO_HONNIN, 'cnt')).toHaveText('1')
        await expect(cell(SHAHO_HONNIN, 'score')).toHaveText('120')
        await expect(cell(SHAHO_HONNIN, 'claim')).toHaveText('1,200')
        await expect(cell(SHAHO_HONNIN, 'dRece')).toHaveText('1,700')
        await expect(cell(SHAHO_HONNIN, 'appr')).toHaveText('500')
        await expect(cell(OWN, 'label')).toHaveText('自由診療')
        await expect(cell(OWN, 'claim')).toHaveText('3,300')
        await expect(cell(OWN, 'dRece')).toHaveText('1,100')
        await expect(cell(OWN, 'upaid')).toHaveText('2,200')
        await expect(cell(TOTAL, 'claim')).toHaveText('4,500')
        await expect(cell(TOTAL, 'appr')).toHaveText('500')
        await expect(cell(TOTAL, 'upaid')).toHaveText('2,200')

        await expect(fkey('F5 印刷')).toBeVisible()
        await expect(fkey('F7 月計データ')).toBeHidden()
        await expect(fkey('F8 自費一覧')).toBeHidden()
        await captureFixedUi(page, 'daily-ledger-day')
        await step()
    })

    /** Preview lần lượt từng trang của job: chờ, tải PDF, trả text rồi đóng (F10) để trang sau mở. */
    const takePreviews = async (count: number): Promise<string[]> => {
        const texts: string[] = []
        for (let i = 1; i <= count; i++) {
            const preview = page.getByRole('dialog').filter({ hasText: '日計表プレビュー' }).last()
            await expect(preview, `trang ${i}: agent không trả preview`).toBeVisible({ timeout: 90_000 })
            const src = await preview.locator('iframe').getAttribute('src')
            expect(src, `trang ${i}: iframe không có src`).toMatch(/\/tmp\/[0-9a-fA-F-]{36}\.pdf\?ticket=/)
            const res = await page.request.get(src!.split('#')[0]!)
            expect(res.ok(), `trang ${i}: tải PDF lỗi ${res.status()}`).toBe(true)
            const body = await res.body()
            await test.info().attach(`page-${i}.pdf`, { body, contentType: 'application/pdf' })
            const pdf = await readPdf(body)
            console.log(`PDF trang ${i}:`, pdf.text.replace(/\s+/g, ' ').slice(0, 300))
            texts.push(pdf.text)
            if (i === 1) await captureFixedUi(page, 'daily-ledger-print-preview')
            await preview.getByRole('button', { name: 'F10 戻る' }).click()
            await expect(preview).toBeHidden({ timeout: 10_000 })
        }
        return texts
    }

    const reportIds = async (): Promise<string[]> => {
        const ds = await fetchDatasource(page, await agent!.waitForStart())
        const all = [ds.data.renderRequest, ...(ds.data.additionalRenderRequests ?? [])] as RenderRequestBody[]
        return all.map((r) => r.reportId)
    }

    test('TC-3b — 日計表 F5 「はい」: 入力一覧 + 窓口明細, PDF có tên + số tiền', async () => {
        test.skip(!AGENT_AVAILABLE, AGENT_SKIP_REASON)
        agent!.reset()
        await page.keyboard.press('F5')
        await expect(alert()).toContainText('入力一覧')
        await alert().getByRole('button', { name: 'はい' }).click()
        const ids = await reportIds()
        expect(ids).toEqual(['rpt20700801', 'rpt20700701'])
        const [inputList, deskBill] = await takePreviews(2)
        const list = foldForCompare(inputList!)
        if (patNm) expect(list, '入力一覧: thiếu tên bệnh nhân').toContain(foldForCompare(patNm).slice(0, 4))
        // 社保 1,200 + 預り金 500; 自費 1,000 + thuế 100.
        expect(inputList, '入力一覧: thiếu 金額 社保').toMatch(/1,?700/)
        expect(inputList, '入力一覧: thiếu 金額 自費').toMatch(/1,?100/)
        expect(deskBill, '窓口明細: thiếu 請求額 合計').toMatch(/4,?500/)
        await step()
    })

    test('TC-4 — F10 về 日計表 vẫn mở khoá; 月計表 ẩn F2–F4, nhãn năm tháng', async () => {
        await page.keyboard.press('F10')
        await expect(page.getByRole('heading', { name: '日 計 表' })).toBeVisible()
        await expect(totalButton('月　　計　　表')).toBeEnabled()

        await totalButton('月　　計　　表').click()
        await expect(page).toHaveURL(/kind=month/)
        await expect(page.getByText(`令和${reiwa}年${mm}月`, { exact: true })).toBeVisible({ timeout: 30_000 })
        await expect(cell(OWN, 'claim')).toHaveText('3,300')
        await expect(fkey('F2 来患一覧')).toBeHidden()
        await expect(fkey('F4 入力一覧')).toBeHidden()
        await expect(fkey('F7 月計データ')).toBeVisible()
        await step()
    })

    test('TC-4b — 月計表 F5 Q00019: 窓口明細 + 収支明細, tiêu đề （月計表）', async () => {
        test.skip(!AGENT_AVAILABLE, AGENT_SKIP_REASON)
        agent!.reset()
        await page.keyboard.press('F5')
        await expect(alert()).toContainText('印刷してよろしいですか？')
        await alert().getByRole('button', { name: 'OK' }).click()
        expect(await reportIds()).toEqual(['rpt20700701', 'rpt20700601'])
        const [deskBill, balance] = await takePreviews(2)
        // Tháng có cả 会計 ngày khác của tenant ⇒ chỉ soi tiêu đề.
        expect(deskBill, '窓口明細: thiếu tiêu đề').toContain('月計表')
        expect(balance, '収支明細: thiếu tiêu đề').toContain('月計表')
        await step()
    })

    test('TC-4c — F10 về 日計表', async () => {
        await page.keyboard.press('F10')
        await expect(page.getByRole('heading', { name: '日 計 表' })).toBeVisible()
    })
})
