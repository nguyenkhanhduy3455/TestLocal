import { type Locator, type Page } from '@playwright/test'

import { captureFixedUi } from '../_shared/capture'
import { execSync } from 'node:child_process'

import { dbEnabled, withDb } from '../_shared/db'
import { MSG } from '../_shared/msgtbl'
import { expect, releaseSharedPage, test } from '../_shared/session'
import { makeStep, skipWithReason } from '../_shared/step'
import { createTestPatient, dropTestPatient } from '../_shared/test-patient'
import { cells, header, rows } from '../_shared/virtual-grid'

/**
 * 予約一覧 (frm206001) — lịch tháng 42 ô ở /appointments. Nhánh feat/yoyaku-list, commit 216508eb4.
 *
 * FACT bám theo source:
 *  - WinForm YOYAKU/Forms/frm206001.cs setCalendar: mỗi ô = ngày + 「予定あり」 (event_inf bikou/dr_yotei khác rỗng)
 *    + 8 dòng Chair: '■' mỗi 10 予約, '□' phần lẻ (Yoyaku.getChairCnt, bỏ res_kbn 2 取消).
 *    休診曜日 (mst_iin_1 sun..sat = 1) hoặc event_inf.kyusin_flg = 1 ⇒ nền LavenderBlush; hôm nay Honeydew.
 *  - setMon: 「令和０９年１１月」 — năm 2 chữ số, tháng bỏ số 0, chữ số toàn角.
 *  - F2 設定 không có ngày chọn ⇒ E00021「設定日」; có ngày ⇒ イベント情報登録 (frm206004): イベント日 khoá, con trỏ ở
 *    休診日; F9 / End / ESC ghi (thêm hoặc sửa event_inf, trim 備考 / ドクター予定) ⇒ I00001, đóng, lịch đọc lại; F10
 *    đóng không ghi; Enter trong 備考 / ドクター予定 xuống dòng. F4/F5 đổi tháng (web bỏ chọn khi đổi tháng — setCalendar ghi đè
 *    mọi ô nên F2 sau đó cũng ra E00021). Double-click ngày 診察日 ⇒ 予約明細 (frm206002, F10 về lại tháng đó);
 *    double-click ngày 休診 ⇒ không có gì.
 *  - web: apps/web-tenant/src/features/appointments/components/appointment-calendar-page.tsx — ô là
 *    role=gridcell, aria-label = YYYY-MM-DD, aria-selected khi chọn.
 *
 *  - F1 予約患者検索 (frm206005 + Yoyaku.getYoyakuList): lọc 患者番号 (khớp đúng) / カナ (đầu chuỗi pat_kn của
 *    insurance), không tick 過去 ⇒ chỉ st_dt >= hôm nay; KHÔNG bỏ 取消. Rỗng ⇒ E00003; F9 lưới rỗng ⇒ E00007.
 *    Chọn dòng ⇒ 予約明細 ngày đó, cuộn tới giờ đó (URL ?hour=); F10 của 予約明細 về 予約一覧.
 *  - F7 治療予定登録 (frm206006): 追加/更新/削除/↑↓, F9 ghi lại cả bảng chiryo (sort 1..n). F9 lưới rỗng ⇒
 *    E00001「治療情報」; 治療予定 trống ⇒ E00001「治療予定」; 色番号 9 ⇒ E00002「色番号」; F10 sau khi sửa ⇒ Q00004.
 *
 * GHI: bệnh nhân 990211 (clone, pat_kn ﾖﾔｸｹﾝｻｸ) + 13 dòng yoyaku ở tháng (hôm nay + 12 tháng, giờ Nhật) + 1 dòng
 * yoyaku năm 2020 + 1 dòng event_inf; bảng chiryo bị ghi đè ở TC-6. afterAll xoá bệnh nhân + bảng _deleted, trả
 * event_inf và chiryo về như cũ, xoá cache Redis chiryo. Cần TEST_DB=1. Login: authedPage.
 *   TEST_DB=1 npx playwright test tests/appointments/appointment-calendar.spec.ts
 */

test.describe.configure({ mode: 'serial', timeout: 180_000 })

skipWithReason(!dbEnabled, 'Cần TEST_DB=1 để seed yoyaku / event_inf')

const PAT_NO = 990211
const PAT_KANA = 'ﾖﾔｸｹﾝｻｸ'
const PAT_NM = 'E2E　予約検索'
const REDIS_CONTAINER = process.env.TEST_REDIS_CONTAINER ?? 'ochacom_cache'
const REDIS_PASS = process.env.TEST_REDIS_PASSWORD ?? 'ochacom_redis_pass'

/** GetChiryoHandler cache ~5 phút: ghi chiryo bằng SQL xong phải xoá thì API mới đọc lại. */
function flushChiryoCache(): void {
    const redis = `docker exec -i ${REDIS_CONTAINER} redis-cli -a ${REDIS_PASS} --no-auth-warning`
    execSync(`${redis} --scan --pattern 'tenant:*:cache:chiryo' | xargs -r ${redis} DEL`, { stdio: 'pipe' })
}

type ChiryoRow = {
    id: string
    sort: number
    tplan: string
    color: number
    created_at: Date
    created_by: string | null
    updated_at: Date
    updated_by: string | null
}
const MONTHS_AHEAD = 12
const COUNT_ON_DAY = 12

const toFullWidth = (s: string) => s.replace(/[0-9]/g, (d) => String.fromCharCode(d.charCodeAt(0) + 0xfee0))

function jstToday(): { y: number; m: number } {
    const [y, m] = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit' })
        .format(new Date())
        .split('-')
        .map(Number)
    return { y, m }
}

const iso = (y: number, m: number, d: number) =>
    `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`

function monthLabel(y: number, m: number): string {
    return toFullWidth(`令和${String(y - 2018).padStart(2, '0')}年${m}月`)
}

test.describe('予約一覧 — lịch tháng (frm206001)', () => {
    let page: Page
    let step: () => Promise<void>
    const now = jstToday()
    const targetIndex = now.y * 12 + (now.m - 1) + MONTHS_AHEAD
    const ty = Math.floor(targetIndex / 12)
    const tm = (targetIndex % 12) + 1
    const prevIndex = targetIndex - 1
    let openDay = ''
    let eventDay = ''
    let newDay = ''
    let savedNewEvent: { kyusin_flg: number; bikou: string | null; dr_yotei: string | null } | null = null
    let savedEvent: { kyusin_flg: number; bikou: string | null; dr_yotei: string | null } | null = null
    let savedChiryo: ChiryoRow[] = []
    let startedAt = new Date()

    const cell = (date: string): Locator => page.getByRole('gridcell', { name: date, exact: true })
    const alert = (): Locator => page.getByRole('alertdialog').first()
    const closeAlert = async () => {
        await alert().getByRole('button', { name: /^(OK|はい|Yes)$/ }).click()
        await expect(alert()).toBeHidden()
    }

    test.beforeAll(async ({ authedPage }) => {
        page = authedPage
        step = makeStep(page)
        startedAt = new Date()
        await createTestPatient(iso(now.y, now.m, 1), { patNo: PAT_NO })
        await withDb(async (c) => {
            await c.query('UPDATE insurance SET pat_kn = $2 WHERE pat_no = $1', [PAT_NO, PAT_KANA])
            savedChiryo = (await c.query<ChiryoRow>('SELECT * FROM chiryo ORDER BY sort')).rows
            const flags = (
                await c.query<{ f: number[] }>(
                    `SELECT ARRAY[COALESCE(sun,0), COALESCE(mon,0), COALESCE(tue,0), COALESCE(wed,0),
                                  COALESCE(thu,0), COALESCE(fri,0), COALESCE(sat,0)]::int[] AS f
                       FROM mst_iin_1 WHERE key_id = 1`,
                )
            ).rows[0]?.f ?? [0, 0, 0, 0, 0, 0, 0]
            // Ngày mở được 予約明細: thứ không phải 休診曜日; ngày kế tiếp làm 休診日 của event_inf.
            for (let d = 10; d <= 25; d++) {
                if (flags[new Date(Date.UTC(ty, tm - 1, d)).getUTCDay()] === 0) {
                    openDay = iso(ty, tm, d)
                    eventDay = iso(ty, tm, d + 1)
                    newDay = iso(ty, tm, d + 2)
                    break
                }
            }
            const ev = await c.query('SELECT kyusin_flg, bikou, dr_yotei FROM event_inf WHERE event_dt = $1', [eventDay])
            savedEvent = ev.rows[0] ?? null
            savedNewEvent =
                (await c.query('SELECT kyusin_flg, bikou, dr_yotei FROM event_inf WHERE event_dt = $1', [newDay])).rows[0] ??
                null
            await c.query('DELETE FROM event_inf WHERE event_dt = $1', [newDay])
            await c.query(
                `INSERT INTO event_inf (event_dt, kyusin_flg, bikou) VALUES ($1, 1, 'e2e')
                 ON CONFLICT (event_dt) DO UPDATE SET kyusin_flg = 1, bikou = 'e2e'`,
                [eventDay],
            )
            // Từ 08:00 JST — ngày UTC là hôm trước, vẫn phải đếm vào openDay. Mỗi dòng lệch 5 phút
            // (ux_yoyaku: st_dt, ed_dt, chair là duy nhất).
            for (let i = 0; i < COUNT_ON_DAY; i++) {
                await c.query(
                    `INSERT INTO yoyaku (st_dt, ed_dt, chair, pat_no, pat_nm, tplan, res_kbn, res_sts)
                     VALUES (($1::date + interval '8 hours' + make_interval(mins => $3 * 5)) AT TIME ZONE 'Asia/Tokyo',
                             ($1::date + interval '8 hours 30 minutes' + make_interval(mins => $3 * 5))
                                 AT TIME ZONE 'Asia/Tokyo', 1, $2, $4, 'E2E治療', 0, 10)`,
                    [openDay, PAT_NO, i, PAT_NM],
                )
            }
            // 取消 (res_kbn 2) trên Chair 2 — không được đếm.
            await c.query(
                `INSERT INTO yoyaku (st_dt, ed_dt, chair, pat_no, res_kbn, res_sts)
                 VALUES (($1::date + interval '10 hours') AT TIME ZONE 'Asia/Tokyo',
                         ($1::date + interval '10 hours 30 minutes') AT TIME ZONE 'Asia/Tokyo', 2, $2, 2, 11)`,
                [openDay, PAT_NO],
            )
            // Một 予約 quá khứ — chỉ hiện khi tick 過去の予約も検索する.
            await c.query(
                `INSERT INTO yoyaku (st_dt, ed_dt, chair, pat_no, pat_nm, res_kbn, res_sts)
                 VALUES (TIMESTAMP '2020-06-01 09:00' AT TIME ZONE 'Asia/Tokyo',
                         TIMESTAMP '2020-06-01 09:30' AT TIME ZONE 'Asia/Tokyo', 1, $1, $2, 0, 10)`,
                [PAT_NO, PAT_NM],
            )
        })
    })

    test.afterAll(async () => {
        await releaseSharedPage(page)
        await withDb(async (c) => {
            await c.query('DELETE FROM chiryo')
            for (const r of savedChiryo) {
                await c.query(
                    `INSERT INTO chiryo (id, sort, tplan, color, created_at, created_by, updated_at, updated_by)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
                    [r.id, r.sort, r.tplan, r.color, r.created_at, r.created_by, r.updated_at, r.updated_by],
                )
            }
            await c.query('DELETE FROM chiryo_deleted WHERE deleted_at >= $1', [startedAt])
        }).catch(() => {})
        try {
            flushChiryoCache()
        } catch {
            // Redis không chạy ⇒ cũng không có cache cũ để xoá.
        }
        await dropTestPatient(PAT_NO).catch(() => {})
        await withDb(async (c) => {
            await c.query('DELETE FROM yoyaku WHERE pat_no = $1', [PAT_NO])
            await c.query('DELETE FROM yoyaku_deleted WHERE pat_no = $1', [PAT_NO]).catch(() => {})
            await c.query('DELETE FROM event_inf WHERE event_dt = $1', [newDay])
            if (savedNewEvent) {
                await c.query('INSERT INTO event_inf (event_dt, kyusin_flg, bikou, dr_yotei) VALUES ($1, $2, $3, $4)', [
                    newDay,
                    savedNewEvent.kyusin_flg,
                    savedNewEvent.bikou,
                    savedNewEvent.dr_yotei,
                ])
            }
            await c.query('DELETE FROM event_inf_deleted WHERE event_dt = $1', [newDay]).catch(() => {})
            if (savedEvent) {
                await c.query('UPDATE event_inf SET kyusin_flg = $2, bikou = $3, dr_yotei = $4 WHERE event_dt = $1', [
                    eventDay,
                    savedEvent.kyusin_flg,
                    savedEvent.bikou,
                    savedEvent.dr_yotei,
                ])
            } else {
                await c.query('DELETE FROM event_inf WHERE event_dt = $1', [eventDay])
                await c.query('DELETE FROM event_inf_deleted WHERE event_dt = $1', [eventDay]).catch(() => {})
            }
        }).catch(() => {})
    })

    test('TC-1 — mở màn: tháng hiện tại, F2 khi chưa chọn ngày ⇒ E00021', async () => {
        await page.goto('/appointments', { waitUntil: 'domcontentloaded' })
        await expect(page.getByRole('heading', { name: '予 約 一 覧' })).toBeVisible({ timeout: 30_000 })
        await expect(page.getByText(monthLabel(now.y, now.m), { exact: true })).toBeVisible({ timeout: 20_000 })
        await step()

        await page.keyboard.press('F2')
        await expect(alert()).toContainText(MSG.E00021('設定日'))
        await closeAlert()
    })

    test('TC-2 — F5 tới tháng seed: đếm ■□ theo Chair, bỏ 取消, 休診日 + 予定あり', async () => {
        for (let i = 0; i < MONTHS_AHEAD; i++) {
            await page.keyboard.press('F5')
            await expect(page.getByText(monthLabel(Math.floor((targetIndex - MONTHS_AHEAD + i + 1) / 12), ((targetIndex - MONTHS_AHEAD + i + 1) % 12) + 1), { exact: true })).toBeVisible()
        }
        await expect(page.getByText(monthLabel(ty, tm), { exact: true })).toBeVisible()

        const open = cell(openDay)
        await expect(open).toBeVisible()
        // 12 予約 trên Chair 1 ⇒ ■ + □□; Chair 2 chỉ có 取消 ⇒ trống.
        await expect(open.locator('span.h-\\[8px\\]').nth(0)).toHaveText('■□□')
        await expect(open.locator('span.h-\\[8px\\]').nth(1)).toHaveText('')

        const ev = cell(eventDay)
        await expect(ev).toContainText('予定あり')
        await expect(ev).toHaveClass(/bg-\[#fff0f5\]/)
        await captureFixedUi(page, 'appointment-calendar-month')
        await step()
    })

    test('TC-3 — double-click 休診日 không mở gì, 診察日 ⇒ 予約明細, F10 về tháng đó', async () => {
        await cell(openDay).click()
        await expect(cell(openDay)).toHaveAttribute('aria-selected', 'true')

        await cell(eventDay).dblclick()
        await expect(alert()).toBeHidden()

        await cell(openDay).dblclick()
        await expect(page.getByRole('heading', { name: '予 約 明 細' })).toBeVisible({ timeout: 30_000 })
        await expect(page).toHaveURL(new RegExp(`/appointments/detail\\?date=${openDay}`))
        await step()
        await page.keyboard.press('F10')
        await expect(page.getByText(monthLabel(ty, tm), { exact: true })).toBeVisible({ timeout: 30_000 })
    })

    test('TC-3b — F2 イベント情報登録: thêm ngày mới bằng ESC, sửa ngày có sẵn bằng F9, F10 không ghi', async () => {
        const ed = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'イベント情報登録', exact: true }) })
        const kyusin = ed.getByRole('checkbox', { name: '休診日' })
        const bikou = ed.getByRole('textbox', { name: '備考' })
        const drYotei = ed.getByRole('textbox', { name: 'ドクター予定' })
        const readEvent = (day: string) =>
            withDb(
                async (c) =>
                    (
                        await c.query<{ kyusin_flg: number; bikou: string; dr_yotei: string }>(
                            'SELECT kyusin_flg, bikou, dr_yotei FROM event_inf WHERE event_dt = $1',
                            [day],
                        )
                    ).rows[0] ?? null,
            )

        // Ngày chưa có event_inf ⇒ form trống, イベント日 khoá, con trỏ ở 休診日.
        await cell(newDay).click()
        await page.keyboard.press('F2')
        await expect(ed).toBeVisible()
        await expect(kyusin).toBeFocused()
        await expect(kyusin).not.toBeChecked()
        await expect(bikou).toHaveValue('')
        await expect(ed.locator('input:disabled').first()).toBeVisible()

        await page.keyboard.press('Space')
        await expect(kyusin).toBeChecked()
        await page.keyboard.press('Enter')
        await expect(bikou).toBeFocused()
        await page.keyboard.type(' 午前のみ')
        await page.keyboard.press('Enter')
        await page.keyboard.type('午後休診 ')
        await expect(bikou).toHaveValue(' 午前のみ\n午後休診 ')
        await drYotei.fill('学会')
        await captureFixedUi(page, 'event-info-dialog')
        await step()

        // ESC = 登録 (formBase_KeyDown).
        await page.keyboard.press('Escape')
        await expect(alert()).toContainText(MSG.I00001())
        await closeAlert()
        await expect(ed).toBeHidden()
        expect(await readEvent(newDay)).toEqual({ kyusin_flg: 1, bikou: '午前のみ\n午後休診', dr_yotei: '学会' })
        await expect(cell(newDay)).toContainText('予定あり')
        await expect(cell(newDay)).toHaveClass(/bg-\[#fff0f5\]|bg-\[#0078d7\]/)

        // Ngày đã có (seed kyusin 1, 'e2e') ⇒ hiện sẵn; F10 không ghi.
        await cell(eventDay).click()
        await page.keyboard.press('F2')
        await expect(kyusin).toBeChecked()
        await expect(bikou).toHaveValue('e2e')
        await kyusin.click()
        await page.keyboard.press('F10')
        await expect(ed).toBeHidden()
        expect((await readEvent(eventDay))?.kyusin_flg).toBe(1)

        // Mở lại, bỏ 休診日 rồi F9 ⇒ sửa dòng có sẵn.
        await page.keyboard.press('F2')
        await expect(kyusin).toBeChecked()
        await kyusin.click()
        await bikou.fill('e2e更新')
        await page.keyboard.press('F9')
        await expect(alert()).toContainText(MSG.I00001())
        await closeAlert()
        await expect(ed).toBeHidden()
        expect(await readEvent(eventDay)).toMatchObject({ kyusin_flg: 0, bikou: 'e2e更新' })
        await expect(cell(eventDay)).not.toHaveClass(/bg-\[#fff0f5\]/)
    })

    test('TC-4 — F4 về tháng trước ⇒ bỏ chọn, F2 lại ra E00021', async () => {
        await page.keyboard.press('F4')
        await expect(
            page.getByText(monthLabel(Math.floor(prevIndex / 12), (prevIndex % 12) + 1), { exact: true }),
        ).toBeVisible()
        await page.keyboard.press('F2')
        await expect(alert()).toContainText(MSG.E00021('設定日'))
        await closeAlert()
    })

    test('TC-5 — F1 予約患者検索: E00007 / E00003, lọc 患者番号 + 過去, lọc カナ, sort, chọn ⇒ 予約明細 tới giờ đó', async () => {
        await page.keyboard.press('F1')
        const sd = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: '予約患者検索', exact: true }) })
        await expect(sd).toBeVisible()
        const search = sd.getByRole('button', { name: '検索', exact: true })
        await expect(search).toBeFocused()

        await page.keyboard.press('F9')
        await expect(alert()).toContainText(MSG.E00007())
        await closeAlert()

        const patNo = sd.getByRole('textbox', { name: '患者番号', exact: true })
        // Num_KeyPress: gõ từng phím, chữ bị từ chối.
        await patNo.pressSequentially('9x')
        await expect(patNo).toHaveValue('9')
        await patNo.fill('99999998')
        await search.click()
        await expect(alert()).toContainText(MSG.E00003())
        await closeAlert()

        // 12 予約 + 1 取消 (getYoyakuList không bỏ 取消), không có dòng 2020.
        await patNo.fill(String(PAT_NO))
        await search.click()
        await expect(rows(sd)).toHaveCount(13)
        await expect(cells(sd, 'patNm').first()).toHaveText(PAT_NM)
        await expect(cells(sd, 'tplan').first()).toHaveText('E2E治療')
        await expect(cells(sd, 'reservation').first()).toHaveText(
            `令${String(ty - 2018).padStart(2, '0')}年${openDay.slice(5, 7)}月${openDay.slice(8, 10)}日`,
        )
        await expect(cells(sd, 'hour').first()).toHaveText('08:00')
        await expect(cells(sd, 'hour').last()).toHaveText('10:00')

        await sd.getByRole('checkbox', { name: '過去の予約も検索する' }).click()
        await search.click()
        await expect(rows(sd)).toHaveCount(14)
        await expect(cells(sd, 'reservation').first()).toHaveText('令02年06月01日')
        await step()

        // 予約時間 sort được; 検索 lại ⇒ mất sort.
        const hour = header(sd, '予約時間')
        await hour.click()
        await hour.click()
        await expect(hour).toHaveAttribute('aria-sort', 'descending')
        await expect(cells(sd, 'hour').first()).toHaveText('10:00')
        await search.click()
        await expect(hour).toHaveAttribute('aria-sort', 'none')

        // Chỉ カナ ⇒ đúng bệnh nhân seed.
        await patNo.fill('')
        await sd.getByRole('textbox', { name: '氏名（カナ）' }).fill(PAT_KANA)
        await search.click()
        await expect(rows(sd)).toHaveCount(14)
        expect(new Set(await cells(sd, 'patNo').allTextContents())).toEqual(new Set([String(PAT_NO)]))
        await captureFixedUi(page, 'appointment-reservation-search')

        // Dòng 10:00 (cuối) ⇒ Enter ⇒ 予約明細 ngày openDay, hour=10.
        await cells(sd, 'hour').last().click()
        await page.keyboard.press('Enter')
        await expect(page.getByRole('heading', { name: '予 約 明 細' })).toBeVisible({ timeout: 30_000 })
        await expect(page).toHaveURL(new RegExp(`/appointments/detail\\?date=${openDay}&hour=10`))
        await step()
        await page.keyboard.press('F10')
        await expect(page.getByText(monthLabel(ty, tm), { exact: true })).toBeVisible({ timeout: 30_000 })
    })

    test('TC-6 — F7 治療予定登録: kiểm lỗi, 追加/更新/↑↓/削除, F10 Q00004, F9 ghi chiryo theo thứ tự', async () => {
        await withDb((c) => c.query('DELETE FROM chiryo'))
        flushChiryoCache()

        await page.keyboard.press('F7')
        const td = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: '治療予定登録', exact: true }) })
        await expect(td).toBeVisible()
        const tplan = td.getByRole('textbox', { name: '治療予定', exact: true })
        const color = td.getByRole('textbox', { name: '色番号', exact: true })
        const add = td.getByRole('button', { name: /^(追加|更新)$/ })
        await expect(tplan).toBeFocused()

        await page.keyboard.press('F9')
        await expect(alert()).toContainText(MSG.E00001('治療情報'))
        await closeAlert()

        await add.click()
        await expect(alert()).toContainText(MSG.E00001('治療予定'))
        await closeAlert()
        await expect(tplan).toBeFocused()

        await tplan.fill('E2E-A')
        await color.fill('9')
        await add.click()
        await expect(alert()).toContainText(MSG.E00002('色番号'))
        await closeAlert()
        await expect(color).toBeFocused()

        // 色見本 3 ⇒ 色番号 3; 色番号 trống ⇒ 0.
        await td.getByRole('button', { name: '色見本3' }).click()
        await expect(color).toHaveValue('3')
        await add.click()
        await expect(tplan).toHaveValue('')
        await tplan.fill('E2E-B')
        await add.click()
        await tplan.fill('E2E-C')
        await color.fill('8')
        await add.click()
        await expect(rows(td)).toHaveCount(3)
        await expect(cells(td, 'tplan')).toHaveText(['E2E-A', 'E2E-B', 'E2E-C'])
        await expect(cells(td, 'color')).toHaveText(['3', '0', '8'])

        // Double-click dòng B ⇒ 更新, sửa thành B2 màu 5.
        await cells(td, 'tplan').nth(1).dblclick()
        await expect(tplan).toHaveValue('E2E-B')
        await expect(color).toHaveValue('0')
        await expect(add).toHaveText('更新')
        await tplan.fill('E2E-B2')
        await color.fill('5')
        await add.click()
        await expect(add).toHaveText('追加')
        await expect(cells(td, 'tplan')).toHaveText(['E2E-A', 'E2E-B2', 'E2E-C'])

        // Chọn C rồi ↑ ⇒ A, C, B2.
        await cells(td, 'tplan').nth(2).click()
        await td.getByRole('button', { name: '上へ' }).click()
        await expect(cells(td, 'tplan')).toHaveText(['E2E-A', 'E2E-C', 'E2E-B2'])

        // Chọn A rồi 削除 ⇒ Q00006, OK ⇒ C, B2.
        await cells(td, 'tplan').first().click()
        await td.getByRole('button', { name: '削除', exact: true }).click()
        await expect(alert()).toContainText('選択されている行（E2E-A）を削除します。よろしいですか？')
        await alert().getByRole('button', { name: 'OK' }).click()
        await expect(cells(td, 'tplan')).toHaveText(['E2E-C', 'E2E-B2'])
        await captureFixedUi(page, 'tplan-master-dialog')
        await step()

        // F10 sau khi sửa ⇒ Q00004, キャンセル ⇒ ở lại.
        await page.keyboard.press('F10')
        await expect(alert()).toContainText(MSG.Q00004('登録せずに'))
        await alert().getByRole('button', { name: 'キャンセル' }).click()
        await expect(td).toBeVisible()

        await page.keyboard.press('F9')
        await expect(alert()).toContainText('登録してよろしいですか？')
        await alert().getByRole('button', { name: 'OK' }).click()
        await expect(alert()).toContainText(MSG.I00001())
        await closeAlert()
        await expect(td).toBeHidden()

        const saved = await withDb(
            async (c) =>
                (await c.query<{ sort: number; tplan: string; color: number }>('SELECT sort, tplan, color FROM chiryo ORDER BY sort'))
                    .rows,
        )
        expect(saved).toEqual([
            { sort: 1, tplan: 'E2E-C', color: 8 },
            { sort: 2, tplan: 'E2E-B2', color: 5 },
        ])

        // Mở lại ⇒ đọc lại master vừa ghi (cache đã bị xoá sau khi lưu); F10 không sửa gì ⇒ đóng luôn.
        await page.keyboard.press('F7')
        await expect(cells(td, 'tplan')).toHaveText(['E2E-C', 'E2E-B2'])
        await page.keyboard.press('F10')
        await expect(td).toBeHidden()

        // ✕ (FixedToolWindow, không có FormClosing) ⇒ đóng luôn dù đã sửa, không Q00004, không ghi.
        await page.keyboard.press('F7')
        await cells(td, 'tplan').first().click()
        await td.getByRole('button', { name: '下へ' }).click()
        await expect(cells(td, 'tplan')).toHaveText(['E2E-B2', 'E2E-C'])
        await td.getByRole('button', { name: '閉じる', exact: true }).click()
        await expect(td).toBeHidden()
        await expect(alert()).toBeHidden()
        expect(
            await withDb(async (c) => (await c.query<{ tplan: string }>('SELECT tplan FROM chiryo ORDER BY sort')).rows.map((r) => r.tplan)),
        ).toEqual(['E2E-C', 'E2E-B2'])
    })
})
