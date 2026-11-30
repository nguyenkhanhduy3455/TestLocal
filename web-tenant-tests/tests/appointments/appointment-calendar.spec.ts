import { type Locator, type Page } from '@playwright/test'

import { captureFixedUi } from '../_shared/capture'
import { dbEnabled, withDb } from '../_shared/db'
import { MSG } from '../_shared/msgtbl'
import { expect, releaseSharedPage, test } from '../_shared/session'
import { makeStep, skipWithReason } from '../_shared/step'

/**
 * 予約一覧 (frm206001) — lịch tháng 42 ô ở /appointments. Nhánh feat/yoyaku-list, commit 216508eb4.
 *
 * FACT bám theo source:
 *  - WinForm YOYAKU/Forms/frm206001.cs setCalendar: mỗi ô = ngày + 「予定あり」 (event_inf bikou/dr_yotei khác rỗng)
 *    + 8 dòng Chair: '■' mỗi 10 予約, '□' phần lẻ (Yoyaku.getChairCnt, bỏ res_kbn 2 取消).
 *    休診曜日 (mst_iin_1 sun..sat = 1) hoặc event_inf.kyusin_flg = 1 ⇒ nền LavenderBlush; hôm nay Honeydew.
 *  - setMon: 「令和０９年１１月」 — năm 2 chữ số, tháng bỏ số 0, chữ số toàn角.
 *  - F2 設定 không có ngày chọn ⇒ E00021「設定日」; F4/F5 đổi tháng (web bỏ chọn khi đổi tháng — setCalendar ghi đè
 *    mọi ô nên F2 sau đó cũng ra E00021). Double-click ngày 診察日 ⇒ 予約明細 (frm206002, F10 về lại tháng đó);
 *    double-click ngày 休診 ⇒ không có gì.
 *  - web: apps/web-tenant/src/features/appointments/components/appointment-calendar-page.tsx — ô là
 *    role=gridcell, aria-label = YYYY-MM-DD, aria-selected khi chọn.
 *
 * GHI: 13 dòng yoyaku pat_no 990211 + 1 dòng event_inf ở tháng (hôm nay + 12 tháng, giờ Nhật); afterAll xoá cả
 * bảng _deleted, trả event_inf ngày đó về như cũ. Cần TEST_DB=1. Login: authedPage.
 *   TEST_DB=1 npx playwright test tests/appointments/appointment-calendar.spec.ts
 */

test.describe.configure({ mode: 'serial', timeout: 180_000 })

skipWithReason(!dbEnabled, 'Cần TEST_DB=1 để seed yoyaku / event_inf')

const PAT_NO = 990211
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
    let savedEvent: { kyusin_flg: number; bikou: string | null; dr_yotei: string | null } | null = null

    const cell = (date: string): Locator => page.getByRole('gridcell', { name: date, exact: true })
    const alert = (): Locator => page.getByRole('alertdialog').first()
    const closeAlert = async () => {
        await alert().getByRole('button', { name: /^(OK|はい|Yes)$/ }).click()
        await expect(alert()).toBeHidden()
    }

    test.beforeAll(async ({ authedPage }) => {
        page = authedPage
        step = makeStep(page)
        await withDb(async (c) => {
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
                    break
                }
            }
            const ev = await c.query('SELECT kyusin_flg, bikou, dr_yotei FROM event_inf WHERE event_dt = $1', [eventDay])
            savedEvent = ev.rows[0] ?? null
            await c.query(
                `INSERT INTO event_inf (event_dt, kyusin_flg, bikou) VALUES ($1, 1, 'e2e')
                 ON CONFLICT (event_dt) DO UPDATE SET kyusin_flg = 1, bikou = 'e2e'`,
                [eventDay],
            )
            // Từ 08:00 JST — ngày UTC là hôm trước, vẫn phải đếm vào openDay. Mỗi dòng lệch 5 phút
            // (ux_yoyaku: st_dt, ed_dt, chair là duy nhất).
            for (let i = 0; i < COUNT_ON_DAY; i++) {
                await c.query(
                    `INSERT INTO yoyaku (st_dt, ed_dt, chair, pat_no, res_kbn, res_sts)
                     VALUES (($1::date + interval '8 hours' + make_interval(mins => $3 * 5)) AT TIME ZONE 'Asia/Tokyo',
                             ($1::date + interval '8 hours 30 minutes' + make_interval(mins => $3 * 5))
                                 AT TIME ZONE 'Asia/Tokyo', 1, $2, 0, 10)`,
                    [openDay, PAT_NO, i],
                )
            }
            // 取消 (res_kbn 2) trên Chair 2 — không được đếm.
            await c.query(
                `INSERT INTO yoyaku (st_dt, ed_dt, chair, pat_no, res_kbn, res_sts)
                 VALUES (($1::date + interval '10 hours') AT TIME ZONE 'Asia/Tokyo',
                         ($1::date + interval '10 hours 30 minutes') AT TIME ZONE 'Asia/Tokyo', 2, $2, 2, 11)`,
                [openDay, PAT_NO],
            )
        })
    })

    test.afterAll(async () => {
        await releaseSharedPage(page)
        await withDb(async (c) => {
            await c.query('DELETE FROM yoyaku WHERE pat_no = $1', [PAT_NO])
            await c.query('DELETE FROM yoyaku_deleted WHERE pat_no = $1', [PAT_NO]).catch(() => {})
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

    test('TC-3 — chọn ngày rồi F2 ⇒ 開発中; double-click 休診日 không mở gì, 診察日 ⇒ 予約明細, F10 về tháng đó', async () => {
        await cell(openDay).click()
        await expect(cell(openDay)).toHaveAttribute('aria-selected', 'true')
        await page.keyboard.press('F2')
        await expect(alert()).toContainText('開発中')
        await closeAlert()

        await cell(eventDay).dblclick()
        await expect(alert()).toBeHidden()

        await cell(openDay).dblclick()
        await expect(page.getByRole('heading', { name: '予 約 明 細' })).toBeVisible({ timeout: 30_000 })
        await expect(page).toHaveURL(new RegExp(`/appointments/detail\\?date=${openDay}`))
        await step()
        await page.keyboard.press('F10')
        await expect(page.getByText(monthLabel(ty, tm), { exact: true })).toBeVisible({ timeout: 30_000 })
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
})
