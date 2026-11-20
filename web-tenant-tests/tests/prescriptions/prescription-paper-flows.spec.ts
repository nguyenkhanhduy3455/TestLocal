/**
 * 処方箋 (giấy, frm503002) — các luồng nghiệp vụ mà prescription-paper.spec.ts chưa phủ:
 *   P1 F10 戻る về 診療入力: lưới không đổi, không hỏi 保存 (màn giấy không trả gì về 診療入力).
 *   P2 sửa dòng ở lưới đã chọn (frm503003): click 薬剤名 → 薬剤名編集, click 用法 → 用法編集; F9 確定 ghi vào
 *      lưới và F5 印刷 gửi đúng tên / 用法 đã sửa.
 *   P3 tab パック (F4): tick パック → mọi thuốc của gói vào lưới (tên trần, không tiền tố (内)); thuốc tick lẻ ở
 *      tab 内服 đứng riêng; bỏ tick パック chỉ gỡ thuốc của gói.
 *   P4 mở từ 精算 (from=counter-payment) với trtDt: lưới đã chọn hiện thuốc của ngày, F5 印刷 dùng được.
 *
 * Ép màn giấy bằng cách sửa GET /tenant/settings (`inp.rxScreenUse` = false), không phụ thuộc cài đặt tenant. Data: bệnh nhân seed (990000+) có 再診 + 2 dòng thuốc
 * (600/0, 601/0) hôm nay, và 1 syo_pac số trống (≥ 900) gồm 600/0 + 601/0; afterAll xoá cả hai.
 * F5 印刷 đi qua agent: agent thật khi TEST_AGENT=1 (preview bắt buộc, chặn in thật), không thì stub preview.
 */
import { type Page } from '@playwright/test'

import { AGENT_AVAILABLE, type AgentPrintStub, routeAgentPrint } from '../_shared/agent-print'
import { SEED_PAT_NO_BASE, dbEnabled, seedTestPatient, seedTreatmentRows, withDb } from '../_shared/db'
import { openTreatmentEntry, ryoCells } from '../_shared/entry'
import { TODAY_ISO } from '../_shared/env'
import { clickDialog } from '../_shared/msgtbl'
import { expect, releaseSharedPage, test } from '../_shared/session'
import { dropTestPatient } from '../_shared/test-patient'

test.skip(!dbEnabled, 'Cần TEST_DB=1 để seed bệnh nhân test')

test.describe.configure({ mode: 'serial', timeout: 240_000 })

const PAT_NO = SEED_PAT_NO_BASE + 221
const TRT_DT = TODAY_ISO
const DRUG_A = { trtCd: 600, trtSb: 0, name: 'E2E薬剤甲' }
const DRUG_B = { trtCd: 601, trtSb: 0, name: 'E2E薬剤乙' }
const PACK_NAME = 'E2E選択パック'
const EDITED = { name: 'E2E編集後の薬剤名', usage: 'E2E編集後の用法' }

const fkey = (page: Page, key: string) => page.locator(`[data-fkey="${key}"]`)

async function routePaperScreen(page: Page) {
    await page.route(/\/api\/tenant\/settings(\?|$)/, async (route) => {
        if (route.request().method() !== 'GET') return route.fallback()
        const res = await route.fetch()
        const json = (await res.json()) as { data?: { values?: Record<string, unknown> } }
        if (json.data?.values) json.data.values['inp.rxScreenUse'] = false
        await route.fulfill({ response: res, json })
    })
}

/** ≪選択済み薬剤≫ rows as { name, usage }, in display order. */
async function selectedRows(page: Page): Promise<{ name: string; usage: string }[]> {
    return page.evaluate(() => {
        const header = Array.from(document.querySelectorAll('button')).find((b) =>
            b.textContent?.trim().startsWith('選択済み薬剤名'),
        )
        const body = header?.closest('.rounded-md')?.querySelector('.overflow-y-auto')
        return Array.from(body?.children ?? []).map((r) => ({
            name: (r.children[0] as HTMLElement | undefined)?.innerText.trim() ?? '',
            usage: (r.children[1] as HTMLElement | undefined)?.innerText.trim() ?? '',
        }))
    })
}

/** Grid row of the selected-drug list whose 薬剤名 is `name`, and its two cells. */
const selectedCell = (page: Page, name: string, col: 0 | 1) =>
    page
        .getByRole('button', { name: /^選択済み薬剤名/ })
        .locator('xpath=ancestor::div[contains(@class,"rounded-md")][1]')
        .locator('.overflow-y-auto > div')
        .filter({ hasText: name })
        .first()
        .locator(':scope > div')
        .nth(col)

test.describe('処方箋 (giấy): F10, sửa dòng, パック, mở từ 精算', () => {
    let page: Page
    let agent: AgentPrintStub
    let packNo = 0

    /** 診療入力 → cursor on a row of the day → Shift+F5 → the paper screen with the day's drugs. */
    async function openFromEntry(): Promise<string[]> {
        await openTreatmentEntry(page, String(PAT_NO), TRT_DT)
        await ryoCells(page).first().click()
        const before = await gridTexts()
        await page.keyboard.press('Shift+F5')
        await expect(page).toHaveURL(new RegExp(`/prescriptions/${PAT_NO}\\?trtDt=${TRT_DT}`), { timeout: 30_000 })
        await expect(page.getByText(DRUG_A.name).first()).toBeVisible({ timeout: 30_000 })
        return before
    }

    /** 療法・処置 of every row on 診療入力 (drug rows show the master name, not the seeded dsp_trt). */
    const gridTexts = () =>
        page
            .locator('[data-grid-cell$="|2"]')
            .evaluateAll((els) => els.map((e) => (e as HTMLElement).innerText.replace(/\s+/g, ' ').trim()))

    /** F5 印刷 → Q00019 → the job the agent got; closes the preview. */
    async function printJob(): Promise<{ name: string; usage: string }[]> {
        agent.reset()
        await fkey(page, 'F5').click()
        await clickDialog(page, 'accept')
        const job = await agent.waitForStart()
        expect(job.request.path).toBe(`/tenant/report/${PAT_NO}/syoho-datasource`)
        const preview = page.getByRole('dialog').filter({ hasText: '処方箋プレビュー' })
        await expect(preview).toBeVisible({ timeout: 90_000 })
        await preview.getByRole('button', { name: 'F10 戻る' }).click()
        await expect(preview).toBeHidden({ timeout: 10_000 })
        expect(agent.pageCalls.filter((c) => c.print), 'không được in thật').toHaveLength(0)
        return (job.request.body as { drugs: { name: string; usage: string }[] }).drugs
    }

    test.beforeAll(async ({ authedPage }) => {
        page = authedPage
        agent = await routeAgentPrint(page, AGENT_AVAILABLE ? 'real' : 'preview')
        await routePaperScreen(page)
        await seedTestPatient({ patNo: PAT_NO })
        await withDb((c) =>
            c.query(
                `UPDATE person
                    SET att_dr = (SELECT att_dr FROM person WHERE att_dr > 0
                                  GROUP BY att_dr ORDER BY count(*) DESC LIMIT 1)
                  WHERE pat_no = $1`,
                [PAT_NO],
            ),
        )
        await seedTreatmentRows(PAT_NO, TRT_DT, [
            { trtCd: 110, trtSb: 0, trtPt: 59, trtCnt: 1, dspTrt: '歯科再診料' },
            { trtCd: DRUG_A.trtCd, trtSb: DRUG_A.trtSb, trtPt: 0, dspTrt: DRUG_A.name },
            { trtCd: DRUG_B.trtCd, trtSb: DRUG_B.trtSb, trtPt: 0, dspTrt: DRUG_B.name },
        ])
        packNo = await withDb(async (c) => {
            const r = await c.query<{ n: number }>('SELECT greatest(coalesce(max(pac_no), 0) + 1, 900) AS n FROM syo_pac')
            const n = Number(r.rows[0]?.n ?? 900)
            await c.query(
                'INSERT INTO syo_pac (pac_no, pac_nm, med_no_1, med_sb_1, med_no_2, med_sb_2) VALUES ($1, $2, $3, $4, $5, $6)',
                [n, PACK_NAME, DRUG_A.trtCd, DRUG_A.trtSb, DRUG_B.trtCd, DRUG_B.trtSb],
            )
            return n
        })
    })

    test.afterAll(async () => {
        await agent?.dispose()
        await withDb(async (c) => {
            await c.query('DELETE FROM syo_pac WHERE pac_no = $1', [packNo])
            await c.query('DELETE FROM syo_pac_deleted WHERE pac_no = $1', [packNo])
        }).catch(() => {})
        await dropTestPatient(PAT_NO).catch(() => {})
        await releaseSharedPage(page)
    })

    test('P1: F10 戻る về 診療入力 → lưới không đổi, không hỏi 保存', async () => {
        const before = await openFromEntry()
        expect(before).toHaveLength(3)
        // A tick on the paper screen only feeds the print.
        await page.getByRole('tabpanel').getByRole('checkbox').nth(1).click()

        await fkey(page, 'F10').click()
        await expect(page).toHaveURL(new RegExp(`/treatments/${PAT_NO}`), { timeout: 30_000 })
        await expect(ryoCells(page).first()).toBeVisible({ timeout: 60_000 })
        await page.waitForLoadState('networkidle')
        expect(await gridTexts()).toEqual(before)

        // Leaving again asks nothing: the grid holds no edit.
        await page.keyboard.press('F10')
        await expect(page.locator('[role="dialog"],[role="alertdialog"]').filter({ hasText: '保存しますか' })).toHaveCount(0)
        await expect(page).not.toHaveURL(new RegExp(`/treatments/${PAT_NO}`), { timeout: 30_000 })
    })

    test('P2: sửa 薬剤名 / 用法 trên lưới đã chọn → F9 確定 → F5 in đúng giá trị đã sửa', async () => {
        await openFromEntry()

        await selectedCell(page, DRUG_A.name, 0).click()
        const nameDlg = page.getByRole('dialog').filter({ hasText: '薬剤名編集' })
        await expect(nameDlg).toBeVisible()
        await expect(nameDlg.getByLabel('薬剤名', { exact: true })).toHaveValue(DRUG_A.name)
        await nameDlg.getByLabel('薬剤名', { exact: true }).fill(`${EDITED.name}   `)
        await nameDlg.locator('[data-fkey="F9"]').click()
        await expect(nameDlg).toBeHidden()

        await selectedCell(page, EDITED.name, 1).click()
        const usageDlg = page.getByRole('dialog').filter({ hasText: '用法編集' })
        await expect(usageDlg).toBeVisible()
        const usage = usageDlg.getByLabel('用　法', { exact: true })
        await usage.fill(EDITED.usage)
        // Typing opens the 用法 list over the F-key bar; the first Enter only closes it, then F9 確定.
        await usage.press('Enter')
        await usageDlg.locator('[data-fkey="F9"]').click()
        await expect(usageDlg).toBeHidden()

        // The 薬剤名 is trimmed at the end (frm503003).
        const rows = await selectedRows(page)
        expect(rows).toContainEqual({ name: EDITED.name, usage: EDITED.usage })
        expect(rows.some((r) => r.name === DRUG_A.name)).toBe(false)

        // F10 on the edit dialog discards.
        await selectedCell(page, DRUG_B.name, 0).click()
        const bDlg = page.getByRole('dialog').filter({ hasText: '薬剤名編集' })
        await bDlg.getByLabel('薬剤名', { exact: true }).fill('捨てる名前')
        await bDlg.locator('[data-fkey="F10"]').click()
        await expect(bDlg).toBeHidden()
        expect((await selectedRows(page)).some((r) => r.name === DRUG_B.name)).toBe(true)

        const drugs = await printJob()
        expect(drugs).toContainEqual({ name: EDITED.name, usage: EDITED.usage })
        expect(drugs.map((d) => d.name)).toContain(DRUG_B.name)
    })

    test('P3: tab パック → tick gói thêm mọi thuốc của gói; bỏ tick chỉ gỡ thuốc của gói', async () => {
        await openFromEntry()

        // A single drug from 内服 (prefixed), then the pack.
        await page.keyboard.press('F1')
        const single = page.getByRole('tabpanel').getByRole('checkbox').nth(1)
        const singleName = (await single.getAttribute('aria-label')) ?? ''
        await single.click()
        await page.keyboard.press('F4')
        const pack = page.getByRole('tabpanel').getByRole('checkbox', { name: PACK_NAME, exact: true })
        await expect(pack).toBeVisible({ timeout: 15_000 })
        await pack.click()
        await expect(pack).toBeChecked()

        await expect.poll(async () => (await selectedRows(page)).length, { timeout: 15_000 }).toBe(3)
        const withPack = await selectedRows(page)
        console.log('P3', withPack)
        // The day's drugs are gone with the first tick (WinForm bug, ported); the single drug carries its
        // 剤形 prefix, the pack's two drugs are bare.
        expect(withPack[0]!.name).toBe(`(内)${singleName}`)
        expect(withPack.slice(1).every((r) => !/^\(.\)/.test(r.name))).toBe(true)

        const drugs = await printJob()
        expect(drugs).toHaveLength(3)

        await pack.click()
        await expect(pack).not.toBeChecked()
        await expect.poll(async () => (await selectedRows(page)).map((r) => r.name)).toEqual([`(内)${singleName}`])
    })

    test('P4: mở từ 精算 (from=counter-payment) → lưới đã chọn có thuốc của ngày, F5 印刷 dùng được', async () => {
        await page.goto(`/prescriptions/${PAT_NO}?trtDt=${TRT_DT}&from=counter-payment`, { waitUntil: 'domcontentloaded' })
        await expect(page.getByText(DRUG_A.name).first()).toBeVisible({ timeout: 60_000 })
        expect((await selectedRows(page)).map((r) => r.name)).toEqual([DRUG_A.name, DRUG_B.name])
        await expect(fkey(page, 'F5')).toBeEnabled()
        const drugs = await printJob()
        expect(drugs.map((d) => d.name)).toEqual([DRUG_A.name, DRUG_B.name])
    })
})
