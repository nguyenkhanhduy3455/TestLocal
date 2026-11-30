import { type Page } from '@playwright/test'

import { captureFixedUi } from '../_shared/capture'
import { expect, releaseSharedPage, test } from '../_shared/session'
import { cells, rows } from '../_shared/virtual-grid'

/**
 * 福祉医療設定 (frm506006) — cột 有効終了日 của lưới.
 *
 * FACT bám theo source: LocalFlg.getLocalFlgList trả `case when exp_ed_dt = '9999/12/31' then '' else ...` vào
 * exp_ed_dt_ed, lưới không CellFormatting cột này ⇒ dòng không có ngày kết thúc để TRỐNG (web cũ hiện 「—」).
 *
 * Chỉ đọc dữ liệu master có sẵn (local_flg luôn có dòng mở 9999-12-31), không ghi DB.
 *   npx playwright test tests/parity-settings/welfare-settings-list.spec.ts
 */

test.describe.configure({ mode: 'serial', timeout: 120_000 })

test.describe('福祉医療設定 — 有効終了日 trống khi không có ngày kết thúc', () => {
    let page: Page

    test.beforeAll(async ({ authedPage }) => {
        page = authedPage
    })

    test.afterAll(async () => {
        await releaseSharedPage(page)
    })

    test('TC-1 — 検索 mặc định: ô 有効終了日 của dòng mở để trống, không có 「—」', async () => {
        await page.goto('/settings/general', { waitUntil: 'domcontentloaded' })
        const open = page.getByRole('button', { name: '福祉医療設定' }).first()
        await expect(open).toBeVisible({ timeout: 30_000 })
        await open.click()
        const sd = page.getByRole('dialog').filter({ hasText: '前方一致' })
        await expect(sd).toBeVisible({ timeout: 30_000 })
        await sd.getByRole('button', { name: '検索', exact: true }).click()
        await expect(rows(sd).first()).toBeVisible({ timeout: 20_000 })

        const ends = (await cells(sd, 'expEdDt').allTextContents()).map((t) => t.trim())
        expect(ends.length).toBeGreaterThan(0)
        expect(ends).not.toContain('—')
        expect(ends).toContain('')
        await captureFixedUi(page, 'welfare-settings-open-end-blank')
    })
})
