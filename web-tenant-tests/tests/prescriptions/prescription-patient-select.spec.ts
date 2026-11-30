/**
 * 処方箋（患者選択）— the picker in front of the 処方 screens, in both variants:
 *
 *   - 処方 (電子処方箋対応版, frm210001, `inp.rxScreenUse` true): opens on 患者番号, lists
 *     ≪処方箋患者一覧≫ from rx_inf for the 交付日 range, opens a listed 処方 with its saved header,
 *     opens straight on 患者番号 + Enter with only the 院外処方 tab, and 戻る brings the picker back
 *     with 交付日 kept and 患者番号 kept only when the 処方 was opened through the box.
 *   - 処方箋 (paper, frm503001, `inp.rxScreenUse` false): opens on 患者番号 with no 交付日 range and
 *     no F1/F2, and 戻る from the paper screen comes back to a fresh picker.
 *
 * `inp.rxScreenUse` is set by rewriting GET /tenant/settings (no DB write).
 *
 * Data: two self-built patients (990000+). The electronic one gets one rx_inf header (院外, the
 * business day of today, 同意あり, no 発行形態) and no 処方 lines; afterAll deletes the patients
 * and every rx row (and its archive).
 */
import { type Page } from '@playwright/test'

import { SEED_PAT_NO_BASE, dbEnabled, seedTestPatient, withDb } from '../_shared/db'
import { clickDialog, topDialog } from '../_shared/msgtbl'
import { expect, releaseSharedPage, test } from '../_shared/session'
import { dropTestPatient } from '../_shared/test-patient'
import { cells, rows } from '../_shared/virtual-grid'

test.skip(!dbEnabled, 'Cần TEST_DB=1 để seed bệnh nhân test')

test.describe.configure({ mode: 'serial', timeout: 300_000 })

const PAT_E = SEED_PAT_NO_BASE + 215
const PAT_P = SEED_PAT_NO_BASE + 216
const PAT_E_NAME = 'E2E処方一覧患者'
/** The business day (Asia/Tokyo) — the picker's 交付日 range starts on it, not on the UTC date. */
const BUSINESS_TODAY = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(new Date())
/** rx_inf.pharmacists_info_cons_flg / OQSCD016 「同意あり」. */
const INFO_CONSENT_GIVEN = '1'
/** rx_inf.rx_type of 院外処方. */
const RX_TYPE_OUT = 2

const fkey = (page: Page, key: string) => page.locator(`[data-fkey="${key}"]`)
const tab = (page: Page, name: string) => page.getByRole('tab', { name, exact: true })
const patNoBox = (page: Page) =>
    page.locator('label:text-is("患者番号")').first().locator('xpath=following-sibling::*[1]').locator('input').first()
/** The two 和暦 fields (from / to) of the picker's 交付日 range. */
const issueRange = (page: Page) =>
    page.locator('label:text-is("交付日")').locator('xpath=following-sibling::*[1]').getByRole('group')

/** Previous month's 1st as a 令和 date — a 交付日 the picker does not open on. */
function prevMonthFirst() {
    const [y, m] = BUSINESS_TODAY.split('-').map(Number) as [number, number]
    const year = m === 1 ? y - 1 : y
    const month = m === 1 ? 12 : m - 1
    return { era: '令和', y: year - 2018, m: month, d: 1 }
}

test.describe('処方箋（患者選択）', () => {
    let page: Page
    let electronic = true

    test.beforeAll(async ({ authedPage }) => {
        page = authedPage
        await page.route(/\/api\/tenant\/settings(\?|$)/, async (route) => {
            if (route.request().method() !== 'GET') return route.fallback()
            const res = await route.fetch()
            const json = (await res.json()) as { data?: { values?: Record<string, unknown> } }
            if (json.data?.values) json.data.values['inp.rxScreenUse'] = electronic
            await route.fulfill({ response: res, json })
        })

        await seedTestPatient({ patNo: PAT_E, patNm: PAT_E_NAME })
        await seedTestPatient({ patNo: PAT_P })
        await withDb((c) =>
            c.query(
                `INSERT INTO rx_inf (pat_no, rx_type, trt_dt, seq_no, entry_date, pharmacists_info_cons_flg)
                 VALUES ($1, $2, $3::date, 1, now(), $4)`,
                [PAT_E, RX_TYPE_OUT, BUSINESS_TODAY, INFO_CONSENT_GIVEN],
            ),
        )
    })

    test.afterAll(async () => {
        await withDb(async (c) => {
            for (const t of ['rx_detail', 'rx_usage']) {
                await c.query(`DELETE FROM ${t} WHERE rx_inf_id IN (SELECT id FROM rx_inf WHERE pat_no = $1)`, [PAT_E])
                await c.query(
                    `DELETE FROM ${t}_deleted WHERE rx_inf_id IN (SELECT id FROM rx_inf_deleted WHERE pat_no = $1)`,
                    [PAT_E],
                )
            }
            await c.query('DELETE FROM rx_inf WHERE pat_no = $1', [PAT_E])
            await c.query('DELETE FROM rx_inf_deleted WHERE pat_no = $1', [PAT_E])
        }).catch(() => {})
        await dropTestPatient(PAT_E).catch(() => {})
        await dropTestPatient(PAT_P).catch(() => {})
        await releaseSharedPage(page)
    })

    test.describe('処方 (電子)', () => {
        test.beforeAll(() => {
            electronic = true
        })

        test('mở màn: con trỏ ở 患者番号, có 交付日 từ–đến, F1 là 患者検索', async () => {
            await page.goto('/prescriptions', { waitUntil: 'domcontentloaded' })
            await expect(patNoBox(page)).toBeFocused({ timeout: 60_000 })
            await expect(issueRange(page)).toHaveCount(2)
            await expect(fkey(page, 'F1')).toContainText('患者検索')
            await expect(fkey(page, 'F2')).toContainText('調剤結果')
            await expect(page.getByRole('button', { name: '検索', exact: true })).toBeDisabled()

            // F1 switches to 患者検索: the conditions open, 交付日 hides, 調剤結果 goes dead.
            await fkey(page, 'F1').click()
            await expect(fkey(page, 'F1')).toContainText('処方箋患者')
            await expect(page.getByRole('button', { name: '検索', exact: true })).toBeEnabled()
            await expect(issueRange(page)).toHaveCount(0)
            await expect(fkey(page, 'F2')).toBeDisabled()

            await fkey(page, 'F1').click()
            await expect(fkey(page, 'F1')).toContainText('患者検索')
            await expect(issueRange(page)).toHaveCount(2)
            await expect(page.getByRole('button', { name: '検索', exact: true })).toBeDisabled()
        })

        test('処方箋患者一覧 lấy từ rx_inf của 交付日 hôm nay, lọc theo 患者番号 đang gõ', async () => {
            await page.goto('/prescriptions', { waitUntil: 'domcontentloaded' })
            await expect(patNoBox(page)).toBeFocused({ timeout: 60_000 })
            // Typing narrows the list (int.TryParse(cboPatNo.Text)) without opening anything.
            await patNoBox(page).fill(String(PAT_E))
            await expect(rows(page)).toHaveCount(1, { timeout: 30_000 })
            await expect(cells(page, 'patNo').first()).toHaveText(String(PAT_E))
            await expect(cells(page, 'name').first()).toHaveText(PAT_E_NAME)
            await expect(cells(page, 'rxKind').first()).toHaveText('院 外 処 方')
            await expect(page).toHaveURL(/\/prescriptions$/)
        })

        test('double-click dòng → mở đúng 処方 đó: tab 院外処方, 同意フラグ từ đơn, 発行形態 để trống; 戻る xoá 患者番号', async () => {
            await page.goto('/prescriptions', { waitUntil: 'domcontentloaded' })
            await expect(patNoBox(page)).toBeFocused({ timeout: 60_000 })
            await patNoBox(page).fill(String(PAT_E))
            await expect(rows(page)).toHaveCount(1, { timeout: 30_000 })
            await rows(page).first().dblclick()

            await expect(page).toHaveURL(
                new RegExp(`/prescriptions/${PAT_E}\\?.*rxType=${RX_TYPE_OUT}.*rxDt=${BUSINESS_TODAY}.*rxSeq=1`),
            )
            await expect(tab(page, '院外処方')).toHaveAttribute('aria-selected', 'true', { timeout: 60_000 })
            await expect(page.getByRole('combobox', { name: '薬剤情報閲覧同意' })).toHaveText('同意あり')
            // A listed 処方 keeps its own (blank) 発行形態: no default from mst_iin_1.
            await expect(page.locator('label:text-is("発行形態") + button[role="combobox"]')).toHaveText('')

            // Opened from the list, not the box: 患者番号 comes back blank (makePatInfoCombo).
            await fkey(page, 'F10').click()
            await expect(page).toHaveURL(/\/prescriptions$/, { timeout: 30_000 })
            await expect(patNoBox(page)).toHaveValue('')
        })

        test('患者番号 + Enter mở thẳng 処方 (chỉ tab 院外処方); 戻る giữ 患者番号 và 交付日', async () => {
            await page.goto('/prescriptions', { waitUntil: 'domcontentloaded' })
            await expect(patNoBox(page)).toBeFocused({ timeout: 60_000 })

            const from = issueRange(page).first()
            const d = prevMonthFirst()
            await from.getByRole('combobox', { name: '元号' }).click()
            await page.getByRole('option', { name: d.era, exact: true }).click()
            const two = (n: number) => String(n).padStart(2, '0')
            const parts = from.getByRole('textbox')
            await parts.nth(0).fill(two(d.y))
            await parts.nth(1).fill(two(d.m))
            await parts.nth(2).fill(two(d.d))
            await parts.nth(2).press('Tab')

            await patNoBox(page).fill(String(PAT_E))
            await patNoBox(page).press('Enter')
            await expect(page).toHaveURL(new RegExp(`/prescriptions/${PAT_E}$`), { timeout: 30_000 })
            await expect(tab(page, '院外処方')).toBeVisible({ timeout: 60_000 })
            await expect(tab(page, '院内処方')).toHaveCount(0)
            await expect(tab(page, '処置・手術・麻酔用')).toHaveCount(0)

            await fkey(page, 'F10').click()
            await expect(page).toHaveURL(/\/prescriptions$/, { timeout: 30_000 })
            await expect(patNoBox(page)).toHaveValue(String(PAT_E))
            // The 和暦 parts show without zero padding once committed.
            const back = issueRange(page).first().getByRole('textbox')
            await expect(back.nth(0)).toHaveValue(String(d.y))
            await expect(back.nth(1)).toHaveValue(String(d.m))
            await expect(back.nth(2)).toHaveValue(String(d.d))
        })
    })

    test.describe('処方箋 (giấy)', () => {
        test.beforeAll(async () => {
            electronic = false
            // The electronic tests end on /prescriptions with their snapshot in history.state, and a
            // goto to the same URL reloads that entry with its state kept — drop it first.
            await page.evaluate(() => history.replaceState(null, ''))
        })

        test('mở màn: con trỏ ở 患者番号, không có 交付日, không có F1/F2', async () => {
            await page.goto('/prescriptions', { waitUntil: 'domcontentloaded' })
            await expect(patNoBox(page)).toBeFocused({ timeout: 60_000 })
            await expect(page.locator('label:text-is("交付日")')).toHaveCount(0)
            await expect(fkey(page, 'F9')).toContainText('選択')
            await expect(fkey(page, 'F1').filter({ hasText: '患者検索' })).toHaveCount(0)
            await expect(fkey(page, 'F2').filter({ hasText: '調剤結果' })).toHaveCount(0)
        })

        test('患者番号 + Enter mở 処方箋 giấy; 戻る về màn chọn trống', async () => {
            await page.goto('/prescriptions', { waitUntil: 'domcontentloaded' })
            await expect(patNoBox(page)).toBeFocused({ timeout: 60_000 })
            await patNoBox(page).fill(String(PAT_P))
            await patNoBox(page).press('Enter')
            await expect(page).toHaveURL(new RegExp(`/prescriptions/${PAT_P}$`), { timeout: 30_000 })
            await expect(page.getByText('処　方　箋', { exact: true })).toBeVisible({ timeout: 60_000 })
            // The printer notice (agent config) may pop on opening; it is not what this test is about.
            if (await topDialog(page).isVisible().catch(() => false)) await clickDialog(page, 'accept')

            await fkey(page, 'F10').click()
            await expect(page).toHaveURL(/\/prescriptions$/, { timeout: 30_000 })
            // frm503001 closes instead of hiding, so the picker starts over.
            await expect(patNoBox(page)).toHaveValue('')
        })
    })
})
