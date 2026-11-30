import { type Locator, type Page } from '@playwright/test'

import {
    AGENT_AVAILABLE,
    AGENT_SKIP_REASON,
    type AgentPrintStub,
    fetchDatasource,
    routeAgentPrint,
} from '../_shared/agent-print'
import { captureFixedUi } from '../_shared/capture'
import { dbEnabled, deleteTestPatient, seedTestPatient, withDb } from '../_shared/db'
import { openPatientRegistration, patientFieldInput } from '../_shared/entry'
import { MSG } from '../_shared/msgtbl'
import { foldForCompare, readPdf } from '../_shared/pdf-content'
import { expect, releaseSharedPage, test } from '../_shared/session'
import { makeStep, skipWithReason } from '../_shared/step'

/**
 * 予約明細 (frm206002) + 予約登録 (frm206003) ở /appointments/detail?date=. Nhánh feat/yoyaku-list, commit a3a27c369.
 *
 * FACT bám theo source:
 *  - WinForm YOYAKU/Forms/frm206002.cs: mỗi ngày × Chair một cột, 15 phút một dòng từ giờ 診療 sớm nhất. 予約 hiện
 *    「□患者番号_氏名・治療予定」 (□ = res_sts 10; 治療予定 trống thì không có ・) ở dòng đầu, 「 ↓」 ở các dòng sau (dgv_CellFormatting).
 *  - dgv_MouseUp: nhả ở dòng trống của cột vừa bấm ⇒ 予約登録 mới từ dòng bấm tới dòng nhả + 15 phút; nhả trên 予約
 *    ⇒ 予約登録 sửa; chuột phải trên bệnh nhân đã đăng ký ⇒ menu &1..&6.
 *  - dgv_DragDrop: kéo 予約 rời ô bấm rồi thả ⇒ 予約登録 với 予約 dời tới đó, giữ độ dài.
 *  - frm206003.entryData (sửa): cho đè đúng 1 予約 khi cùng ngày + Chair và 患者番号 KHÔNG đổi so với bản gốc — không
 *    xét 予約 bị đè có phải chính nó (WINFORM-BUG): đè đúng khung (st, ed, Chair) của 予約 khác ⇒ vỡ khoá chính ⇒
 *    catch ⇒ E99999, không ghi gì. Đổi 患者番号 rồi đè ⇒ E00008「その予約時間」. delData F8 ⇒ Q00003.
 *  - btnF1_Click: 日付入力 (hôm nay) ⇒ chkYoyaku: ngày không có 予約 ⇒ E00024「入力された日付の予約」.
 *  - F4 / F5 dời kỳ 7 ngày; F10 ⇒ 予約一覧 tháng của _selectDate.
 *
 * GHI: bệnh nhân 990212 (seedTestPatient) + 2 dòng yoyaku seed (990212 và 未登録患者 99999999 'E2E未登録') ở một
 * ngày mở cửa 12 tháng sau, cộng dòng TC-2 tự tạo; TC-6b seed thêm 1 予約 HÔM NAY cho 990212 để in; afterAll xoá
 * cả yoyaku_deleted. Cần TEST_DB=1.
 *
 * IN (TC-6b): agent thật render preview rpt206001 (予約表, mẫu theo チェア数) và rpt206002 (予約リスト) — chỉ preview,
 * /v1/print bị route chặn; tải PDF rồi soi số + tên bệnh nhân có trên giấy. Cần TEST_AGENT=1 (agent qua tunnel).
 *   TEST_DB=1 TEST_AGENT=1 npx playwright test tests/appointments/appointment-schedule.spec.ts
 */

test.describe.configure({ mode: 'serial', timeout: 180_000 })

skipWithReason(!dbEnabled, 'Cần TEST_DB=1 để seed bệnh nhân / yoyaku')

const PAT_NO = 990212
// 苗字 and 名前 split by a space, as 患者登録 requires (E00010) before it lets Shift+F8 leave.
const PAT_NM = 'E2E　予約患者'
const NEW_PAT_NO = 99999999
const UNREGISTERED_NM = 'E2E未登録'
const MONTHS_AHEAD = 12
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const
const toFullWidth = (s: string) => s.replace(/[0-9]/g, (d) => String.fromCharCode(d.charCodeAt(0) + 0xfee0))

const iso = (y: number, m: number, d: number) =>
    `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
const minutesOf = (t: string) => {
    const [h, m] = t.split(':').map(Number)
    return h * 60 + m
}
const pad2 = (n: number) => String(n).padStart(2, '0')

function jstToday(): { y: number; m: number; d: string } {
    const d = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo' }).format(new Date())
    const [y, m] = d.split('-').map(Number)
    return { y, m, d }
}

test.describe('予約明細 — lưới tuần + 予約登録 (frm206002 / frm206003)', () => {
    let page: Page
    let step: () => Promise<void>
    const now = jstToday()
    const targetIndex = now.y * 12 + (now.m - 1) + MONTHS_AHEAD
    const ty = Math.floor(targetIndex / 12)
    const tm = (targetIndex % 12) + 1
    let day = ''
    /** Phút trong ngày (JST) của 予約 seed thứ nhất. */
    let t0 = 0
    /** Dòng của t0 trong cột — đọc từ lưới ở TC-1. */
    let row0 = -1

    const column = (): Locator => page.getByRole('row', { name: `${day} Chair1`, exact: true })
    const cellAt = (row: number): Locator => column().getByRole('gridcell').nth(row)
    // DraggableDialog / 日付入力 không gắn accessible name: tìm qua heading bên trong.
    const titled = (title: string): Locator =>
        page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: title, exact: true }) })
    const dialog = (): Locator => titled('予約登録')
    const alert = (): Locator => page.getByRole('alertdialog').first()
    const closeAlert = async (name: RegExp = /^(OK|はい|Yes)$/) => {
        await alert().getByRole('button', { name }).click()
        await expect(alert()).toBeHidden()
    }
    const center = async (loc: Locator) => {
        await loc.scrollIntoViewIfNeeded()
        const box = (await loc.boundingBox())!
        return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
    }
    const press = async (from: Locator, to: Locator, button: 'left' | 'right' = 'left') => {
        const a = await center(from)
        await page.mouse.move(a.x, a.y)
        await page.mouse.down({ button })
        const b = await center(to)
        await page.mouse.move(b.x, b.y, { steps: 6 })
        await page.mouse.up({ button })
    }
    const countAt = async (minutes: number, patNo: number) =>
        withDb(async (c) =>
            Number(
                (
                    await c.query(
                        `SELECT count(*) AS n FROM yoyaku
                          WHERE pat_no = $1 AND chair = 1
                            AND st_dt = ($2::date + make_interval(mins => $3)) AT TIME ZONE 'Asia/Tokyo'`,
                        [patNo, day, minutes],
                    )
                ).rows[0].n,
            ),
        )

    let agent: AgentPrintStub | undefined

    test.beforeAll(async ({ authedPage }) => {
        page = authedPage
        step = makeStep(page)
        agent = await routeAgentPrint(page, AGENT_AVAILABLE ? 'real' : 'preview')
        await seedTestPatient({ patNo: PAT_NO, patNm: PAT_NM })
        await withDb(async (c) => {
            const iin = (await c.query('SELECT * FROM mst_iin_1 WHERE key_id = 1')).rows[0]
            // Ngày 15..25 mở cửa, buổi 1 còn ≥ 165 phút từ t0 (seed tới t0 + 150), không phải 休診日 của event_inf;
            // kỳ bắt đầu cùng tháng.
            for (let d = 15; d <= 25 && !day; d++) {
                const wd = WEEKDAYS[new Date(Date.UTC(ty, tm - 1, d)).getUTCDay()]
                const st = iin[`${wd}_st_tm`] as string | null
                const ed = iin[`${wd}_ed_tm`] as string | null
                const start = Math.ceil(minutesOf(st ?? '0:0') / 15) * 15 + 15
                if (Number(iin[wd] ?? 0) === 1 || !st || !ed || minutesOf(ed) - start < 165) continue
                const ev = await c.query('SELECT 1 FROM event_inf WHERE event_dt = $1 AND kyusin_flg = 1', [iso(ty, tm, d)])
                if (ev.rowCount) continue
                day = iso(ty, tm, d)
                t0 = start
            }
            if (!day) throw new Error('không tìm được ngày mở cửa cho seed')
            await c.query('DELETE FROM yoyaku WHERE pat_no = ANY($1) AND st_dt::date BETWEEN $2::date - 1 AND $2::date + 1', [
                [PAT_NO, NEW_PAT_NO],
                day,
            ])
            const insert = `INSERT INTO yoyaku (st_dt, ed_dt, chair, pat_no, pat_nm, res_kbn, res_sts)
                VALUES (($1::date + make_interval(mins => $2)) AT TIME ZONE 'Asia/Tokyo',
                        ($1::date + make_interval(mins => $2 + 30)) AT TIME ZONE 'Asia/Tokyo', 1, $3, $4, 0, 10)`
            await c.query(insert, [day, t0, PAT_NO, PAT_NM])
            await c.query(insert, [day, t0 + 120, NEW_PAT_NO, UNREGISTERED_NM])
        })
        // Vite dev đôi khi nhả hụt một module của 患者登録 lần nạp đầu ⇒ TanStack Router reload cả trang ⇒ mất
        // store 戻る của 予約明細 (TC-5). Nạp trước một lần (helper có retry) cho các module nóng sẵn.
        await openPatientRegistration(page, String(PAT_NO))
    })

    test.afterAll(async () => {
        await agent?.dispose()
        await releaseSharedPage(page)
        await withDb(async (c) => {
            // 予約 hôm nay của TC-6b (xoá ở yoyaku thì trigger chép sang yoyaku_deleted).
            for (const t of ['yoyaku', 'yoyaku_deleted']) {
                await c
                    .query(
                        `DELETE FROM ${t} WHERE pat_no = $1 AND st_dt >= $2::timestamp AT TIME ZONE 'Asia/Tokyo'
                            AND st_dt < ($2::timestamp + interval '1 day') AT TIME ZONE 'Asia/Tokyo'`,
                        [PAT_NO, now.d],
                    )
                    .catch(() => {})
            }
            for (const t of ['yoyaku', 'yoyaku_deleted']) {
                await c
                    .query(
                        `DELETE FROM ${t} WHERE (pat_no = $1 OR (pat_no = $2 AND pat_nm = $3))
                            AND st_dt BETWEEN $4::date - 1 AND $4::date + 2`,
                        [PAT_NO, NEW_PAT_NO, UNREGISTERED_NM, day],
                    )
                    .catch(() => {})
            }
        }).catch(() => {})
        await deleteTestPatient(PAT_NO).catch(() => {})
    })

    test('TC-1 — mở 予約明細: 予約 seed ở đúng cột ngày + Chair, nhãn □ + ↓', async () => {
        await page.goto(`/appointments/detail?date=${day}`, { waitUntil: 'domcontentloaded' })
        await expect(page.getByRole('heading', { name: '予 約 明 細' })).toBeVisible({ timeout: 30_000 })
        await expect(column()).toBeVisible({ timeout: 20_000 })

        const cells = column().getByRole('gridcell')
        await expect(cells.filter({ hasText: `□${PAT_NO}_${PAT_NM}` })).toHaveCount(1)
        const texts = await cells.allTextContents()
        row0 = texts.findIndex((t) => t.includes(`${PAT_NO}_${PAT_NM}`))
        expect(row0).toBeGreaterThanOrEqual(0)
        expect(texts[row0 + 1]?.trim()).toBe('↓')
        expect(texts[row0 + 8]).toContain(`□${NEW_PAT_NO}_${UNREGISTERED_NM}`)
        await captureFixedUi(page, 'appointment-schedule-grid')
        await step()
    })

    test('TC-2 — kéo chọn 2 dòng trống ⇒ 予約登録 mới, tra 患者番号, F9 ⇒ I00001 và hiện trên lưới', async () => {
        const start = t0 + 60
        await press(cellAt(row0 + 4), cellAt(row0 + 5))
        await expect(dialog()).toBeVisible()
        await expect(dialog().getByRole('combobox', { name: '開始 時' })).toHaveText(pad2(Math.floor(start / 60)))
        await expect(dialog().getByRole('combobox', { name: '開始 分' })).toHaveText(pad2(start % 60))
        // Dòng nhả + 15 phút.
        await expect(dialog().getByRole('combobox', { name: '終了 時' })).toHaveText(pad2(Math.floor((start + 30) / 60)))
        await expect(dialog().getByRole('combobox', { name: '終了 分' })).toHaveText(pad2((start + 30) % 60))
        await expect(dialog().getByRole('combobox', { name: 'Chair' })).toHaveText('1')

        const patNo = dialog().getByRole('combobox', { name: '患者番号' })
        await patNo.fill(String(PAT_NO))
        await patNo.press('Enter')
        await expect(dialog().getByRole('textbox', { name: '氏名' })).toHaveValue(PAT_NM)
        await captureFixedUi(dialog(), 'appointment-register-new')
        await page.keyboard.press('F9')
        await expect(alert()).toContainText(MSG.I00001())
        await closeAlert()
        await expect(dialog()).toBeHidden()

        await expect(cellAt(row0 + 4)).toContainText(`□${PAT_NO}_${PAT_NM}`)
        expect(await countAt(start, PAT_NO)).toBe(1)
        await step()
    })

    test('TC-3 — kéo 予約 thả đè đúng khung 予約 khác: giữ 患者番号 ⇒ E99999 (WINFORM-BUG), đổi 患者番号 ⇒ E00008', async () => {
        const dropOnto = async () => {
            await press(cellAt(row0), cellAt(row0 + 8))
            await expect(dialog()).toBeVisible()
            await expect(dialog().getByRole('combobox', { name: '開始 時' })).toHaveText(pad2(Math.floor((t0 + 120) / 60)))
            await expect(dialog().getByRole('combobox', { name: '開始 分' })).toHaveText(pad2((t0 + 120) % 60))
        }
        // Cùng 患者番号: lọt kiểm tra trùng giờ rồi vỡ ux_yoyaku ⇒ E99999 như WinForm catch.
        await dropOnto()
        await page.keyboard.press('F9')
        await expect(alert()).toContainText('システムエラーです。')
        await closeAlert()
        await page.keyboard.press('F10')
        await expect(dialog()).toBeHidden()

        // Đổi sang 未登録患者 (↓ chọn mục đầu của list) ⇒ E00008.
        await dropOnto()
        const patNo = dialog().getByRole('combobox', { name: '患者番号' })
        await patNo.fill('')
        await patNo.press('ArrowDown')
        await expect(patNo).toHaveValue('未登録患者')
        await page.keyboard.press('F9')
        await expect(alert()).toContainText('その予約時間は既に登録されています。')
        await closeAlert()
        await page.keyboard.press('F10')
        await expect(dialog()).toBeHidden()

        expect(await countAt(t0, PAT_NO)).toBe(1)
        expect(await countAt(t0 + 120, PAT_NO)).toBe(0)
        expect(await countAt(t0 + 120, NEW_PAT_NO)).toBe(1)
        await expect(cellAt(row0)).toContainText(`${PAT_NO}_${PAT_NM}`)
        await step()
    })

    test('TC-4 — bấm 予約 TC-2 ⇒ 予約登録 sửa; F8 ⇒ Q00003 ⇒ xoá', async () => {
        await press(cellAt(row0 + 4), cellAt(row0 + 4))
        await expect(dialog()).toBeVisible()
        await expect(dialog().getByRole('combobox', { name: '患者番号' })).toHaveValue(String(PAT_NO))
        await page.keyboard.press('F8')
        await expect(alert()).toContainText(MSG.Q00003())
        await closeAlert(/^(OK|はい|Yes)$/)
        await expect(dialog()).toBeHidden()

        await expect(cellAt(row0 + 4)).toHaveText('')
        expect(await countAt(t0 + 60, PAT_NO)).toBe(0)
        await step()
    })

    test('TC-5 — chuột phải 予約 ⇒ menu &1..&6; 2 患者登録 rồi 戻る ⇒ về 予約明細', async () => {
        await press(cellAt(row0), cellAt(row0), 'right')
        const menu = page.getByRole('menu')
        await expect(menu).toBeVisible()
        await expect(menu.getByRole('menuitem')).toHaveText([
            '1受付登録',
            '2患者登録',
            '3診療入力',
            '4カルテ印刷',
            '5窓口清算',
            '6口腔内情報',
        ])
        await captureFixedUi(page, 'appointment-schedule-menu')
        await page.keyboard.press('2')
        // TanStack Router ghi search chuỗi-số kèm ngoặc kép (%22).
        await expect(page).toHaveURL(new RegExp(`/patients/registration\\?patientNo=(%22)?${PAT_NO}`), { timeout: 20_000 })
        // Chờ form 患者登録 nạp xong bệnh nhân (tên cũng có trên lưới 予約明細 còn đang hiện, nên không chờ theo
        // text); F10 bấm sớm hơn thì 患者登録 về thẳng danh sách.
        await expect(patientFieldInput(page, '保険者番号')).toBeVisible({ timeout: 30_000 })
        await expect(page.locator(`input[value="${PAT_NM}"]`).first()).toBeVisible({ timeout: 30_000 })
        await page.keyboard.press('F10')
        await expect(page.getByRole('heading', { name: '予 約 明 細' })).toBeVisible({ timeout: 30_000 })
        await expect(page).toHaveURL(new RegExp(`/appointments/detail\\?date=${day}`))
        await step()
    })

    test('TC-5b — 2 患者登録 → Shift+F8 口腔内情報 → 戻る ⇒ 患者登録 → 戻る ⇒ 予約明細 (CommonHistory LIFO)', async () => {
        await press(cellAt(row0), cellAt(row0), 'right')
        await expect(page.getByRole('menu')).toBeVisible()
        await page.keyboard.press('2')
        await expect(page).toHaveURL(new RegExp(`/patients/registration\\?patientNo=(%22)?${PAT_NO}`), { timeout: 20_000 })
        await expect(page.locator(`input[value="${PAT_NM}"]`).first()).toBeVisible({ timeout: 30_000 })

        await page.keyboard.press('Shift+F8')
        // A prompt on the way out (validation OK / save いいえ) is answered so nothing is written.
        const oral = new RegExp(`/oral-examinations/${PAT_NO}`)
        for (let i = 0; i < 3 && !oral.test(page.url()); i++) {
            const box = alert()
            if (!(await box.isVisible().catch(() => false))) {
                await page.waitForTimeout(500)
                continue
            }
            const no = box.getByRole('button', { name: 'いいえ', exact: true })
            await ((await no.isVisible()) ? no : box.getByRole('button', { name: 'OK' })).click()
        }
        await expect(page).toHaveURL(oral, { timeout: 20_000 })
        await expect(page.getByRole('heading', { name: /口\s*腔\s*内\s*情\s*報/ })).toBeVisible({ timeout: 30_000 })

        // 口腔内情報 was opened by 患者登録, so its 戻る goes there first, not straight back to 予約明細.
        await page.keyboard.press('F10')
        // 口腔内情報 asks 登録せずに終了してよろしいですか？ on every 戻る.
        await expect(alert()).toContainText('登録せずに終了してよろしいですか')
        await closeAlert()
        await expect(page).toHaveURL(new RegExp(`/patients/registration\\?patientNo=(%22)?${PAT_NO}`), { timeout: 20_000 })
        await expect(page.locator(`input[value="${PAT_NM}"]`).first()).toBeVisible({ timeout: 30_000 })
        await page.keyboard.press('F10')
        await expect(page.getByRole('heading', { name: '予 約 明 細' })).toBeVisible({ timeout: 30_000 })
        await expect(page).toHaveURL(new RegExp(`/appointments/detail\\?date=${day}`))
        await step()
    })

    test('TC-6 — F1 印刷 ⇒ 日付入力 (hôm nay); hôm nay không có 予約 ⇒ E00024', async () => {
        await page.keyboard.press('F1')
        // <dialog> của primitive bọc thêm div role=dialog: lấy lớp trong.
        const picker = titled('日付入力').last()
        await expect(picker).toBeVisible()
        const today = await withDb(async (c) =>
            Number(
                (
                    await c.query(
                        `SELECT count(*) AS n FROM yoyaku
                          WHERE st_dt >= $1::timestamp AT TIME ZONE 'Asia/Tokyo'
                            AND st_dt < ($1::timestamp + interval '1 day') AT TIME ZONE 'Asia/Tokyo'`,
                        [now.d],
                    )
                ).rows[0].n,
            ),
        )
        if (today > 0) {
            // Có 予約 hôm nay ⇒ sẽ in thật; agent chưa có mẫu ⇒ đóng picker.
            await page.keyboard.press('F10')
            await expect(picker).toBeHidden()
            test.info().annotations.push({ type: 'skip-branch', description: `hôm nay có ${today} 予約` })
            return
        }
        await page.keyboard.press('F9')
        await expect(alert()).toContainText('入力された日付の予約がありません。')
        await closeAlert()
        await step()
    })

    test('TC-6b — F1 予約表 / F2 予約リスト: agent thật render preview, PDF có số + tên bệnh nhân', async () => {
        test.skip(!AGENT_AVAILABLE, AGENT_SKIP_REASON)
        // 予約 hôm nay 10:00–10:30 JST, Chair 1 (日付入力 mặc định hôm nay).
        await withDb((c) =>
            c.query(
                `INSERT INTO yoyaku (st_dt, ed_dt, chair, pat_no, pat_nm, res_kbn, res_sts)
                 VALUES (($1::date + time '10:00') AT TIME ZONE 'Asia/Tokyo', ($1::date + time '10:30') AT TIME ZONE 'Asia/Tokyo',
                         1, $2, $3, 0, 10)`,
                [now.d, PAT_NO, PAT_NM],
            ),
        )
        for (const [key, title] of [
            ['F1', '予約表'],
            ['F2', '予約リスト'],
        ] as const) {
            await page.keyboard.press(key)
            const picker = titled('日付入力').last()
            await expect(picker).toBeVisible()
            await page.keyboard.press('F9')
            const preview = page.getByRole('dialog').filter({ hasText: `${title}プレビュー` }).last()
            await expect(preview, `${title}: agent không trả preview`).toBeVisible({ timeout: 90_000 })
            const src = await preview.locator('iframe').getAttribute('src')
            expect(src, `${title}: iframe không có src`).toMatch(/\/tmp\/[0-9a-fA-F-]{36}\.pdf\?ticket=/)
            const res = await page.request.get(src!.split('#')[0]!)
            expect(res.ok(), `${title}: tải PDF lỗi ${res.status()}`).toBe(true)
            const body = await res.body()
            await test.info().attach(`${title}.pdf`, { body, contentType: 'application/pdf' })
            const pdf = await readPdf(body)
            console.log(`PDF ${title} (${body.length} byte, ${pdf.pageCount} trang):`, pdf.text.replace(/\s+/g, ' ').slice(0, 300))
            await test.info().attach(`${title}.txt`, { body: pdf.text, contentType: 'text/plain' })
            const text = foldForCompare(pdf.text)
            expect(text, `${title}: thiếu tên bệnh nhân`).toContain(foldForCompare(PAT_NM))
            expect(text, `${title}: thiếu số bệnh nhân`).toContain(String(PAT_NO))
            // 予約リスト in 予約時間 theo giờ Nhật.
            if (key === 'F2') expect(pdf.text, '予約リスト: sai 予約時間').toMatch(/10:00\s*～\s*10:30/)
            await captureFixedUi(page, `appointment-print-${key === 'F1' ? 'summary' : 'list'}`)
            await preview.getByRole('button', { name: 'F10 戻る' }).click()
            await expect(preview).toBeHidden({ timeout: 10_000 })
        }
        await step()
    })

    test('TC-6c — 予約表 theo チェア数 1 / 3 / 4 ⇒ rpt20600101 / 103 / 104 (getReportNo)', async () => {
        test.skip(!AGENT_AVAILABLE, AGENT_SKIP_REASON)
        // Token của job in TC-6b — gọi API 予約設定 như người dùng (API tự xoá cache tenant_config).
        const auth = agent!.starts.at(-1)?.authorization
        expect(auth, 'TC-6b chưa mở job in nào').toBeTruthy()
        const settingsUrl = '/api/tenant/settings/yoyaku'
        const headers = { Authorization: auth! }
        const original = (await (await page.request.get(settingsUrl, { headers })).json()).data as {
            appoFlg: number
            chair: number
            youbi: number
        }
        const putChair = async (chair: number) => {
            const res = await page.request.put(settingsUrl, {
                headers,
                data: { appoFlg: original.appoFlg, chair, youbi: original.youbi },
            })
            expect(res.status(), `PUT 予約設定 chair=${chair}: ${(await res.text()).slice(0, 200)}`).toBe(200)
        }
        try {
            for (const [chair, reportId] of [
                [1, 'rpt20600101'],
                [3, 'rpt20600103'],
                [4, 'rpt20600104'],
            ] as const) {
                await putChair(chair)
                agent!.reset()
                await page.keyboard.press('F1')
                await expect(titled('日付入力').last()).toBeVisible()
                await page.keyboard.press('F9')
                const preview = page.getByRole('dialog').filter({ hasText: '予約表プレビュー' }).last()
                await expect(preview, `chair=${chair}: agent không trả preview`).toBeVisible({ timeout: 90_000 })
                const ds = await fetchDatasource(page, await agent!.waitForStart())
                expect(ds.data.renderRequest?.reportId, `chair=${chair}: sai mẫu 予約表`).toBe(reportId)

                const src = await preview.locator('iframe').getAttribute('src')
                const res = await page.request.get(src!.split('#')[0]!)
                expect(res.ok(), `chair=${chair}: tải PDF lỗi ${res.status()}`).toBe(true)
                const body = await res.body()
                await test.info().attach(`${reportId}.pdf`, { body, contentType: 'application/pdf' })
                const pdf = await readPdf(body)
                console.log(`PDF ${reportId} (${pdf.pageCount} trang):`, pdf.text.replace(/\s+/g, ' ').slice(0, 300))
                const text = foldForCompare(pdf.text)
                expect(text, `${reportId}: thiếu tên bệnh nhân`).toContain(foldForCompare(PAT_NM))
                expect(text, `${reportId}: thiếu số bệnh nhân`).toContain(String(PAT_NO))
                await preview.getByRole('button', { name: 'F10 戻る' }).click()
                await expect(preview).toBeHidden({ timeout: 10_000 })
            }
        } finally {
            await putChair(original.chair)
        }
        await step()
    })

    test('TC-7 — F5 / F4 dời kỳ 7 ngày; F10 ⇒ 予約一覧 tháng của kỳ', async () => {
        const firstHeader = page.getByRole('columnheader').first()
        const before = (await firstHeader.textContent())!.trim()
        const label = page.getByLabel('対象期間')
        const period = (await label.textContent())!.trim()
        await page.keyboard.press('F5')
        await expect(label).not.toHaveText(period)
        await expect(firstHeader).not.toHaveText(before)
        await page.keyboard.press('F4')
        await expect(label).toHaveText(period)
        await expect(firstHeader).toHaveText(before)

        await page.keyboard.press('F10')
        await expect(page.getByRole('heading', { name: '予 約 一 覧' })).toBeVisible({ timeout: 30_000 })
        await expect(
            page.getByText(toFullWidth(`令和${String(ty - 2018).padStart(2, '0')}年${tm}月`), { exact: true }),
        ).toBeVisible()
        await step()
    })
})
