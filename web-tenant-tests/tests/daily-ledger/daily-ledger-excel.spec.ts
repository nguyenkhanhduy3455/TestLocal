import { execFileSync } from 'node:child_process'

import { type Locator, type Page, type Request } from '@playwright/test'

import { AGENT_AVAILABLE, AGENT_SKIP_REASON } from '../_shared/agent-print'
import { WIN_HOST } from '../_shared/agent-linkage'
import { dbEnabled, withDb } from '../_shared/db'
import { expect, releaseSharedPage, test } from '../_shared/session'
import { makeStep, skipWithReason } from '../_shared/step'
import { createTestPatient, dropTestPatient } from '../_shared/test-patient'
import { rows } from '../_shared/virtual-grid'

/**
 * Xuất Excel của 日計表 qua agent (POST /v1/excel). Nhánh feat/daily-ledger.
 *
 * FACT bám theo source WinForm (ExcelIO.outputExcel): KHÔNG hỏi chỗ lưu, ghi đè vào <DbPath>NEW_SIM2000\Excel\
 * (DbPath = C:\ ⇒ C:\NEW_SIM2000\Excel\), định dạng XML Spreadsheet 2003; mỗi ô là CHUỖI gán vào Value2 nên Excel
 * tự đọc: "1,234 " ⇒ số 1234 kiểu #,##0, "5" ⇒ số, "=SUM(..)" ⇒ công thức, còn lại là chữ. Xong ⇒ I00005「Excel出力」,
 * lỗi ⇒ E00026「Excel出力」.
 *  - frm207004 F2 EXCEL変換 (Q00020): file「<getTitle><開始 年月>～<終了 年月>.xls」, sheet = getTitle; cột 2..endCol
 *    format {0:N0}+space. WINFORM-BUG 未収金: endCol 3 ⇒ format 未収金発生日/科目 (thêm space), tiền để thô.
 *  - frm207008 F2 EXCEL出力 (Q00020): file「月計表 <term>.xls」, 13 cột cả 4 cột ẩn 物品, cột 11 đổi tên 物品入金額合計,
 *    dòng 合計 là =SUM(B3:B<n>).
 *  - frm207002 F9 月計表 (Q00028 term): file「<term>.xls」, 23 dòng 窓口明細 + 小計/合計; WINFORM-BUG 小計 thiếu 返金.
 *  - frm207002 F9 日計表: 集計範囲入力 (frm207011) ⇒ Q00028「<開始>～<終了>」⇒ 入力一覧表, sheet tên era mark+yyMMdd.
 *    WINFORM-BUG: mọi ngày trong khoảng đọc cùng NIKEI_PAYMENT (chỉ ngày 精算日) ⇒ >1 ngày có dữ liệu thì trùng tên
 *    sheet ⇒ E00026.
 *
 * Agent thật trên ochacom-win (TEST_AGENT=1); file đọc qua ssh rồi xoá ở afterAll.
 * GHI: bệnh nhân 990228 + 2 dòng acc_dat hôm nay (giờ Nhật); afterAll xoá (kèm _deleted). Cần TEST_DB=1.
 *   TEST_DB=1 TEST_AGENT=1 TEST_AGENT_BASE_URL=https://127.0.0.1:58248 \
 *     npx playwright test tests/daily-ledger/daily-ledger-excel.spec.ts --workers=1
 */

test.describe.configure({ mode: 'serial', timeout: 180_000 })

skipWithReason(!dbEnabled, 'Cần TEST_DB=1 để seed acc_dat')

const PAT_NO = 990228

function jstToday(): { y: number; m: number; d: number; iso: string } {
    const iso = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo' }).format(new Date())
    const [y, m, d] = iso.split('-').map(Number)
    return { y, m, d, iso }
}

/** Chạy PowerShell trên máy agent; -EncodedCommand để đường dẫn tiếng Nhật không vỡ encoding. */
function winPs(script: string): string {
    const enc = Buffer.from(script, 'utf16le').toString('base64')
    return execFileSync('ssh', ['-o', 'BatchMode=yes', WIN_HOST, `powershell -NoProfile -NonInteractive -EncodedCommand ${enc}`], {
        encoding: 'utf8',
        timeout: 30_000,
    })
}

const EXCEL_DIR = 'C:\\NEW_SIM2000\\Excel\\'
const quote = (path: string) => `'${path.replace(/'/g, "''")}'`

function winReadText(path: string): string {
    const b64 = winPs(`[Convert]::ToBase64String([IO.File]::ReadAllBytes(${quote(path)}))`)
    return Buffer.from(b64.trim(), 'base64').toString('utf8')
}

function winExists(path: string): boolean {
    return winPs(`Test-Path -LiteralPath ${quote(path)}`).trim() === 'True'
}

function winDelete(path: string): void {
    if (!path.startsWith(EXCEL_DIR) || path.includes('..')) throw new Error(`${path} nằm ngoài ${EXCEL_DIR}`)
    winPs(`Remove-Item -LiteralPath ${quote(path)} -Force -ErrorAction SilentlyContinue`)
}

type Cell = { type: 'String' | 'Number' | 'Formula'; value: string; style?: string }
type Sheet = { name: string; cells: Map<string, Cell> }

const unescape = (s: string) =>
    s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')

/** Đọc XML Spreadsheet 2003: key "r,c" (1-based), bỏ qua ss:Index như Excel. */
function parseWorkbook(xml: string): Sheet[] {
    const sheets: Sheet[] = []
    for (const ws of xml.matchAll(/<Worksheet ss:Name="([^"]*)">([\s\S]*?)<\/Worksheet>/g)) {
        const cells = new Map<string, Cell>()
        let r = 0
        for (const row of ws[2].matchAll(/<Row(?: ss:Index="(\d+)")?>([\s\S]*?)<\/Row>/g)) {
            r = row[1] ? Number(row[1]) : r + 1
            let c = 0
            for (const cell of row[2].matchAll(/<Cell([^>]*?)(?:\/>|>([\s\S]*?)<\/Cell>)/g)) {
                const attrs = cell[1]
                c = /ss:Index="(\d+)"/.exec(attrs) ? Number(/ss:Index="(\d+)"/.exec(attrs)![1]) : c + 1
                const formula = /ss:Formula="([^"]*)"/.exec(attrs)
                const style = /ss:StyleID="([^"]*)"/.exec(attrs)?.[1]
                if (formula) {
                    cells.set(`${r},${c}`, { type: 'Formula', value: unescape(formula[1]) })
                    continue
                }
                const data = /<Data ss:Type="(\w+)">([\s\S]*?)<\/Data>/.exec(cell[2] ?? '')!
                cells.set(`${r},${c}`, { type: data[1] as Cell['type'], value: unescape(data[2]), style })
            }
        }
        sheets.push({ name: unescape(ws[1]), cells })
    }
    return sheets
}

const at = (sheet: Sheet, r: number, c: number) => sheet.cells.get(`${r},${c}`)
const rowOf = (sheet: Sheet, col: number, value: string): number => {
    for (const [key, cell] of sheet.cells) {
        const [r, c] = key.split(',').map(Number)
        if (c === col && cell.value === value) return r
    }
    return -1
}
const textRow = (sheet: Sheet, r: number, from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => at(sheet, r, from + i)?.value ?? '')

test.describe('日計表 Excel 出力 (ExcelIO.outputExcel qua agent)', () => {
    let page: Page
    let step: () => Promise<void>
    const written = new Set<string>()
    let savedPassFlg: number | null | undefined
    const today = jstToday()
    const eraYear = String(today.y - 2018).padStart(2, '0')
    const mm = String(today.m).padStart(2, '0')
    const dd = String(today.d).padStart(2, '0')
    const ym = `令和${eraYear}年${mm}月`
    const dayLabel = `令和${eraYear}年${mm}月${dd}日`

    const alert = (): Locator => page.getByRole('alertdialog').first()
    const answer = async (text: string, button: string) => {
        await expect(alert()).toContainText(text, { timeout: 30_000 })
        await alert().getByRole('button', { name: button }).click()
    }

    /** Nhấn phím, trả lời câu hỏi, chờ I00005; trả body gửi agent + file đọc lại từ máy agent. */
    const exportVia = async (key: string, question: string) => {
        const request: Promise<Request> = page.waitForRequest(
            (r) => r.url().includes('/v1/excel') && r.method() === 'POST',
        )
        await page.keyboard.press(key)
        await answer(question, 'OK')
        const req = await request
        const res = await req.response()
        expect(res?.status(), 'agent /v1/excel').toBe(200)
        const body = req.postDataJSON() as { fileName: string }
        const { path } = (await res!.json()) as { path: string }
        written.add(path)
        expect(path).toBe(`${EXCEL_DIR}${body.fileName}`)
        await answer('Excel出力が完了しました。', 'OK')
        return { fileName: body.fileName, sheets: parseWorkbook(winReadText(path)) }
    }

    test.beforeAll(async ({ authedPage }) => {
        test.skip(!AGENT_AVAILABLE, AGENT_SKIP_REASON)
        page = authedPage
        step = makeStep(page)
        await createTestPatient(today.iso, { patNo: PAT_NO })
        await withDb(async (c) => {
            // 月計表 khoá khi pass_flg = 1; spec đi trong app nên tạm mở.
            savedPassFlg = (await c.query('SELECT pass_flg FROM mst_iin_1 WHERE key_id = 1')).rows[0]?.pass_flg
            await c.query('UPDATE mst_iin_1 SET pass_flg = 0 WHERE key_id = 1')
            const insert = `INSERT INTO acc_dat (acc_dt, acc_cnt, trt_dt, trt_cnt, pat_no, pat_br, km_cd, acc_tm,
                                                 claim_amt, tax, rece_amt, rece_tax, meds, rece_kbn, pflg)
                            VALUES ($1::date, 1, $1::date, 1, $2,
                                    (SELECT min(pat_br) FROM insurance WHERE pat_no = $2), $3::int2,
                                    now() + make_interval(secs => $3::int), $4, $5, $6, $7, $8, 1, 1)`
            // 自由診療１ 3,000 + thuế 300, trả 1,000 + 100 ⇒ còn nợ 2,200.
            await c.query(insert, [today.iso, PAT_NO, 50, 3000, 300, 1000, 100, 0])
            // 物品 1,000 + thuế 100 (10%) trả đủ.
            await c.query(insert, [today.iso, PAT_NO, 59, 1000, 100, 1000, 100, 10])
        })
    })

    test.afterAll(async () => {
        for (const path of written) {
            try {
                winDelete(path)
            } catch {
                /* đã xoá */
            }
        }
        if (page) await releaseSharedPage(page)
        await withDb(async (c) => {
            await c.query('DELETE FROM acc_dat WHERE pat_no = $1', [PAT_NO])
            await c.query('DELETE FROM acc_dat_deleted WHERE pat_no = $1', [PAT_NO]).catch(() => {})
            if (savedPassFlg !== undefined)
                await c.query('UPDATE mst_iin_1 SET pass_flg = $1 WHERE key_id = 1', [savedPassFlg])
        }).catch(() => {})
        await dropTestPatient(PAT_NO).catch(() => {})
    })

    /** Từ màn 日計表 mở danh sách; TC đầu tiên goto, các TC sau quay về bằng F10 như WinForm. */
    const openList = async (key: string, title: string, fromStart = false) => {
        if (fromStart) await page.goto('/daily-ledger', { waitUntil: 'domcontentloaded' })
        await expect(page.getByRole('heading', { name: '日 計 表' })).toBeVisible({ timeout: 30_000 })
        await page.keyboard.press(key)
        await expect(page.getByRole('heading', { name: title })).toBeVisible({ timeout: 30_000 })
        await page.getByRole('button', { name: '検索', exact: true }).click()
        await expect(rows(page).filter({ hasText: String(PAT_NO) }).first()).toBeVisible({ timeout: 30_000 })
    }
    const back = async () => {
        await page.keyboard.press('F10')
        await expect(page.getByRole('heading', { name: '日 計 表' })).toBeVisible({ timeout: 30_000 })
    }

    test('TC-1 — 自費患者一覧 F2: Q00020 ⇒ file title+kỳ, tiền thành số #,##0, dòng 合計', async () => {
        await openList('F3', '自費患者一覧', true)
        const { fileName, sheets } = await exportVia('F2', 'EXCEL出力してよろしいですか？')
        const title = `自費治療患者一覧　${ym}～${ym}`
        expect(fileName).toBe(`${title}.xls`)
        const [sheet] = sheets
        expect(sheets).toHaveLength(1)
        expect(sheet.name).toBe('自費治療患者一覧　')
        expect(at(sheet, 1, 1)?.value).toBe(title)
        expect(textRow(sheet, 2, 1, 9)).toEqual([
            '患者番号', '患者氏名', '請求金額', '税別金額', '消費税', '入金金額', '精算日', '入金区分', '延べ日数',
        ])
        const r = rowOf(sheet, 1, String(PAT_NO))
        expect(r, 'dòng của bệnh nhân seed').toBeGreaterThan(2)
        expect(at(sheet, r, 1)).toMatchObject({ type: 'Number' })
        // "3,300 " ⇒ số 3300 kiểu #,##0.
        expect(at(sheet, r, 3)).toMatchObject({ type: 'Number', value: '3300', style: 's21' })
        expect(at(sheet, r, 6)).toMatchObject({ type: 'Number', value: '1100' })
        expect(at(sheet, r, 7)).toMatchObject({ type: 'String', value: `令${eraYear}年${mm}月${dd}日` })
        // Dòng cuối là 合計: 患者番号 = số người, 患者氏名 = 人.
        const last = Math.max(...[...sheet.cells.keys()].map((k) => Number(k.split(',')[0])))
        expect(at(sheet, last, 2)?.value).toBe('人')
        await back()
        await step()
    })

    test('TC-2 — 未収金患者一覧 F2: cột ẩn 消費税 có mặt; WINFORM-BUG ngày/科目 thêm space, tiền thô', async () => {
        await openList('F6', '未収金患者一覧')
        const { fileName, sheets } = await exportVia('F2', 'EXCEL出力してよろしいですか？')
        expect(fileName).toBe(`未収金患者一覧　${ym}～${ym}.xls`)
        const [sheet] = sheets
        expect(textRow(sheet, 2, 9, 10)).toEqual(['未収金', '貸倒損失金'])
        const r = rowOf(sheet, 1, String(PAT_NO))
        expect(r).toBeGreaterThan(2)
        expect(at(sheet, r, 3)).toMatchObject({ type: 'String', value: `令${eraYear}年${mm}月${dd}日 ` })
        expect(at(sheet, r, 4)).toMatchObject({ type: 'String', value: '自費 ' })
        // 未収金 2,200 ghi thô "2200" ⇒ số, không kiểu #,##0.
        expect(at(sheet, r, 5)).toMatchObject({ type: 'Number', value: '2200' })
        expect(at(sheet, r, 5)?.style).toBeUndefined()
        await back()
        await step()
    })

    test('TC-3 — 月計表 F9: Q00028 kỳ ⇒ 窓口明細 23 dòng; WINFORM-BUG 小計 thiếu 返金', async () => {
        // Đi trong app: goto tải lại cả trang làm Vite dev qua nginx rớt module (ERR_FAILED) ⇒ trang trắng.
        await page.getByRole('button', { name: '月 計 表', exact: true }).click()
        await expect(page.getByRole('heading', { name: '月 計 表' })).toBeVisible({ timeout: 30_000 })
        await expect(page.getByText(ym, { exact: true })).toBeVisible({ timeout: 30_000 })
        const { fileName, sheets } = await exportVia('F9', `${ym}のデータをEXCELデータに変換します。`)
        expect(fileName).toBe(`${ym}.xls`)
        const [sheet] = sheets
        expect(sheet.name).toBe(ym)
        expect(at(sheet, 1, 1)?.value).toBe(`窓口明細（月計表）${ym}`)
        expect(textRow(sheet, 2, 1, 11)).toEqual([
            '会計種別', '人　数', '点　数', '請求額', '入金額', '未収金回収', '入金合計', '(預り金)', '未収金', '未収金累計', '返　金',
        ])
        expect(textRow(sheet, 3, 1, 1)).toEqual(['社保・本人'])
        expect(at(sheet, 8, 1)?.value).toBe('小　　　計')
        expect(at(sheet, 8, 10)).toBeDefined()
        expect(at(sheet, 8, 11), '小計 không có cột 返金').toBeUndefined()
        // 自由診療 (dòng 18): 点数 để " ".
        expect(at(sheet, 18, 1)?.value).toBe('自由診療　')
        expect(at(sheet, 18, 3)).toMatchObject({ type: 'String', value: ' ' })
        expect(at(sheet, 25, 1)?.value).toBe('消　費　税')
        expect(at(sheet, 26, 1)).toBeUndefined()
        await step()
    })

    test('TC-4 — 月計データ F2: 13 cột (cả 4 cột ẩn 物品), 物品入金額合計, dòng 合計 =SUM', async () => {
        await page.keyboard.press('F7')
        await expect(page.getByRole('heading', { name: '月計データ' })).toBeVisible({ timeout: 30_000 })
        // lblDate: F2 đọc kỳ đã tải, chờ nó hiện trước khi bấm.
        await expect(page.getByText(ym, { exact: true })).toBeVisible({ timeout: 30_000 })
        await expect(rows(page).filter({ hasText: `${today.d}日` }).first()).toBeVisible({ timeout: 30_000 })
        const { fileName, sheets } = await exportVia('F2', 'EXCEL出力してよろしいですか？')
        expect(fileName).toBe(`月計表 ${ym}.xls`)
        const [sheet] = sheets
        expect(sheet.name).toBe(`${ym}分　月計表`)
        expect(textRow(sheet, 2, 1, 14)).toEqual([
            '日付', '総人数', '保険点数', '保険請求額', '保険入金額', '自費人数', '自費請求額', '自費入金額',
            '物品入金額(標準)', '物品消費税(標準)', '物品入金額(軽減)', '物品消費税(軽減)', '物品入金額合計', '窓口総入金額',
        ])
        const dayRow = 2 + today.d
        expect(at(sheet, dayRow, 1)?.value).toBe(`${today.d}日`)
        expect(Number(at(sheet, dayRow, 9)?.value)).toBeGreaterThanOrEqual(1000)
        expect(Number(at(sheet, dayRow, 10)?.value)).toBeGreaterThanOrEqual(100)
        const days = new Date(Date.UTC(today.y, today.m, 0)).getUTCDate()
        const sumRow = 3 + days
        expect(at(sheet, sumRow, 1)?.value).toBe('合計')
        expect(at(sheet, sumRow, 2)).toMatchObject({ type: 'Formula', value: `=SUM(R3C2:R${2 + days}C2)` })
        expect(at(sheet, sumRow, 14)).toMatchObject({ type: 'Formula', value: `=SUM(R3C14:R${2 + days}C14)` })
        // 戻る: 月計データ ⇒ 月計表 ⇒ 日計表.
        await page.keyboard.press('F10')
        await expect(page.getByRole('heading', { name: '月 計 表' })).toBeVisible({ timeout: 30_000 })
        await back()
        await step()
    })

    test('TC-5 — 日計表 F9: 集計範囲入力 mặc định 精算日 ⇒ 入力一覧表 1 sheet', async () => {
        await page.getByRole('button', { name: '日 計 表', exact: true }).click()
        await expect(page.getByRole('heading', { name: '日 計 表' })).toBeVisible({ timeout: 30_000 })
        await expect(page.getByText(dayLabel, { exact: true })).toBeVisible({ timeout: 30_000 })
        const request: Promise<Request> = page.waitForRequest(
            (r) => r.url().includes('/v1/excel') && r.method() === 'POST',
        )
        await page.keyboard.press('F9')
        const dialog = page.getByRole('dialog').filter({ hasText: '集計範囲入力' })
        await expect(dialog).toBeVisible()
        await dialog.getByRole('button', { name: 'F9 確定' }).click()
        await answer(`${dayLabel}～${dayLabel}のデータをEXCELデータに変換します。`, 'OK')
        const req = await request
        const res = await req.response()
        expect(res?.status()).toBe(200)
        const { path } = (await res!.json()) as { path: string }
        written.add(path)
        expect(path).toBe(`${EXCEL_DIR}${dayLabel}～${dayLabel}.xls`)
        await answer('Excel出力が完了しました。', 'OK')

        const sheets = parseWorkbook(winReadText(path))
        expect(sheets.map((s) => s.name)).toEqual([`R${eraYear}${mm}${dd}`])
        const [sheet] = sheets
        expect(at(sheet, 1, 1)?.value).toBe(`入力一覧表 ${dayLabel}`)
        expect(textRow(sheet, 2, 1, 1)).toEqual(['社　保'])
        expect(textRow(sheet, 2, 7, 7)).toEqual(['国　保'])
        expect(textRow(sheet, 2, 13, 13)).toEqual(['自由診療'])
        expect(textRow(sheet, 3, 13, 17)).toEqual(['NO', '入金先', '入金総合計', '未収金回収', '預リ金'])
        // Dòng 自費 của bệnh nhân seed: 1,000 + 税 100 ⇒ 1,100.
        const name = (await withDb(async (c) =>
            (await c.query('SELECT pat_nm FROM insurance WHERE pat_no = $1 ORDER BY pat_br LIMIT 1', [PAT_NO])).rows[0]
                .pat_nm as string))!
        const r = rowOf(sheet, 14, name.slice(0, 20))
        expect(r, 'dòng 自費 của bệnh nhân seed').toBeGreaterThan(3)
        expect(at(sheet, r, 15)).toMatchObject({ type: 'Number', value: '1100', style: 's21' })
        await step()
    })

    test('TC-6 — 日計表 F9: 開始 > 終了 ⇒ E00002; khoảng 2 ngày ⇒ WINFORM-BUG trùng tên sheet ⇒ E00026', async () => {
        test.skip(today.d === 1, 'Cần hôm qua cùng tháng để sửa ô 日')
        const dialog = page.getByRole('dialog').filter({ hasText: '集計範囲入力' })
        const day = (group: string) => dialog.getByRole('group', { name: group }).getByLabel('日', { exact: true })

        await page.keyboard.press('F9')
        await expect(dialog).toBeVisible()
        await day('集計範囲終了').fill(String(today.d - 1))
        await day('集計範囲終了').press('Tab')
        await dialog.getByRole('button', { name: 'F9 確定' }).click()
        await answer('対象期間が間違っています。', 'OK')

        await day('集計範囲終了').fill(String(today.d))
        await day('集計範囲開始').fill(String(today.d - 1))
        await day('集計範囲開始').press('Tab')
        const yesterday = `令和${eraYear}年${mm}月${String(today.d - 1).padStart(2, '0')}日`
        const before = `${EXCEL_DIR}${yesterday}～${dayLabel}.xls`
        await dialog.getByRole('button', { name: 'F9 確定' }).click()
        await answer(`${yesterday}～${dayLabel}のデータをEXCELデータに変換します。`, 'OK')
        await expect(alert()).toContainText('Excel出力に失敗しました。', { timeout: 30_000 })
        await alert().getByRole('button', { name: 'OK' }).click()
        expect(winExists(before), 'không ghi file khi Excel từ chối').toBe(false)
        await step()
    })
})
