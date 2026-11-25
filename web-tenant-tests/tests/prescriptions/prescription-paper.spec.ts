/**
 * 処方箋 (paper, frm503002) — Shift+F5 from 診療入力, 用法登録 (frm503004) and
 * 処方箋パック登録 (frm503003).
 *
 * Runs on the paper screen: GET /tenant/settings is rewritten to `inp.rxScreenUse` = false, so the spec
 * does not depend on the tenant's own setting.
 *
 * Data: one self-built patient (990000+) with a 再診 row (so AutoSantei stays quiet)
 * and two drug rows (trt_cd 600/601, trt_pt 0) on the test day. The 用法 / パック
 * tests write real `mst_med` / `syo_pac` rows, so they pick a code / pack number that
 * is FREE at the start and delete only what they created.
 *
 * F5 印刷 goes through the print agent: real agent (tunnel) when TEST_AGENT=1, with
 * preview forced and every real print / save-pdf blocked (tests/_shared/agent-print.ts);
 * otherwise a stubbed preview.
 */
import { type Page } from '@playwright/test'

import {
    AGENT_AVAILABLE,
    AGENT_SKIP_REASON,
    type AgentPrintStub,
    fetchDatasource,
    routeAgentPrint,
} from '../_shared/agent-print'
import { SEED_PAT_NO_BASE, dbEnabled, seedTestPatient, seedTreatmentRows, withDb } from '../_shared/db'
import { ryoCells, openTreatmentEntry } from '../_shared/entry'
import { TODAY_ISO } from '../_shared/env'
import { clickDialog, topDialog } from '../_shared/msgtbl'
import { foldForCompare, readPdf } from '../_shared/pdf-content'
import { expect, releaseSharedPage, test } from '../_shared/session'
import { dropTestPatient } from '../_shared/test-patient'

test.skip(!dbEnabled, 'Cần TEST_DB=1 để seed bệnh nhân test')

test.describe.configure({ mode: 'serial', timeout: 300_000 })

const PAT_NO = SEED_PAT_NO_BASE + 210
const TRT_DT = TODAY_ISO
const DRUG_A = { trtCd: 600, trtSb: 0, name: 'E2E薬剤甲' }
const DRUG_B = { trtCd: 601, trtSb: 0, name: 'E2E薬剤乙' }
/** A code that is certainly not in the 処置マスタ at sub-code 99 (E00024 case). */
const MISSING = { cd: '698', sb: '99' }

/**
 * Header patient, opened straight on /prescriptions/<patNo>: a 医療保険 with no 記号 (ins_mk NULL)
 * and a 前期高齢者 (old_flg 4, 負担 20%) record, so 備考1 starts as 高一.
 */
const PAT_HDR = SEED_PAT_NO_BASE + 217
const HDR_INS = { no: '06139999', seq: 'E2E77' }
const OLD_FLG_ZENKI_KOUREI = 4
const PRESCRIPTION_PRINTER_KEY = 5
const PRINTER_NOTICE = '処方せん印刷用プリンタ設定が可能になりました。'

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

const AGENT_CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
}

/**
 * Answers the agent's GET /v1/config with `printMappings` while `fn` runs — what the 処方せん印刷用
 * プリンタ notice reads on opening the paper screen. Returns how many GETs were served.
 */
async function withAgentPrintMappings(page: Page, printMappings: { reportId: number }[], fn: (served: () => number) => Promise<void>) {
    let served = 0
    const handler = async (route: import('@playwright/test').Route) => {
        const method = route.request().method()
        if (method === 'OPTIONS') return route.fulfill({ status: 204, headers: AGENT_CORS })
        if (method !== 'GET') return route.fallback()
        served++
        return route.fulfill({
            status: 200,
            headers: { ...AGENT_CORS, 'Content-Type': 'application/json' },
            body: JSON.stringify({ connectors: [], printMappings, settings: {}, configVersion: 1, configStale: false }),
        })
    }
    await page.route(/\/v1\/config(\?|$)/, handler)
    try {
        await fn(() => served)
    } finally {
        await page.unroute(/\/v1\/config(\?|$)/, handler)
    }
}

/** Opens the paper screen of PAT_HDR with the notice silenced (a 処方せん printer is mapped). */
async function openHeaderPatient(page: Page) {
    await withAgentPrintMappings(page, [{ reportId: PRESCRIPTION_PRINTER_KEY }], async (served) => {
        await page.goto(`/prescriptions/${PAT_HDR}`, { waitUntil: 'domcontentloaded' })
        await expect(fkey(page, 'F5')).toBeVisible({ timeout: 60_000 })
        await expect.poll(served, { timeout: 15_000 }).toBeGreaterThan(0)
    })
}

/** Alert text only; a click on OK closes it. */
async function expectAlert(page: Page, text: string) {
    await expect(topDialog(page)).toContainText(text)
    await clickDialog(page, 'accept')
    await expect(topDialog(page)).toBeHidden()
}

test.describe('処方箋 (paper)', () => {
    let page: Page
    /** 用法登録 target: a master drug that has no 用法 yet. */
    let medCd = 0
    let packNo = 0
    let agent: AgentPrintStub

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

        // Free 用法 target: an active drug (not "!"-suffixed) without a mst_med row.
        medCd = await withDb(async (c) => {
            const r = await c.query<{ trt_cd: number }>(
                `SELECT t.trt_cd FROM mst_trt t
                  WHERE t.version_id = (SELECT version_id FROM mst_trt_ver
                                         WHERE table_name LIKE 'MST_TRT%'
                                           AND start_date <= now() AND end_date >= now()
                                         ORDER BY start_date DESC LIMIT 1)
                    AND t.trt_cd BETWEEN 600 AND 699 AND t.trt_sb = 0 AND t.active_flg = 1
                    AND right(t.trt_nm, 1) <> '!'
                    AND NOT EXISTS (SELECT 1 FROM mst_med m WHERE m.trt_cd = t.trt_cd AND m.trt_sb = 0)
                  ORDER BY t.trt_cd DESC LIMIT 1`,
            )
            return r.rows[0]?.trt_cd ?? 0
        })
        packNo = await withDb(async (c) => {
            const r = await c.query<{ n: number }>(
                'SELECT greatest(coalesce(max(pac_no), 0) + 1, 900) AS n FROM syo_pac',
            )
            return Number(r.rows[0]?.n ?? 900)
        })

        await seedTestPatient({ patNo: PAT_HDR, birthDt: '1953-06-01' })
        await withDb(async (c) => {
            await c.query(
                `INSERT INTO med_ins_inf (pat_no, medinsinf_no, ins_no, ins_mk, ins_seq, fm_type)
                 VALUES ($1, 1, $2, NULL, $3, 1)`,
                [PAT_HDR, HDR_INS.no, HDR_INS.seq],
            )
            await c.query(
                'UPDATE insurance SET medinsinf_no = 1, old_flg = $2, bur_rate = 20 WHERE pat_no = $1',
                [PAT_HDR, OLD_FLG_ZENKI_KOUREI],
            )
        })
    })

    test.afterAll(async () => {
        await agent?.dispose()
        await withDb(async (c) => {
            if (medCd > 0) {
                await c.query('DELETE FROM mst_med WHERE trt_cd = $1 AND trt_sb = 0 AND usage_nm LIKE $2', [
                    medCd,
                    'E2E%',
                ])
                await c.query('DELETE FROM mst_med_deleted WHERE trt_cd = $1 AND trt_sb = 0 AND usage_nm LIKE $2', [
                    medCd,
                    'E2E%',
                ])
            }
            await c.query('DELETE FROM syo_pac WHERE pac_no = $1', [packNo])
            await c.query('DELETE FROM syo_pac_deleted WHERE pac_no = $1', [packNo])
        }).catch(() => {})
        await dropTestPatient(PAT_NO).catch(() => {})
        await dropTestPatient(PAT_HDR).catch(() => {})
        await releaseSharedPage(page)
    })

    test('Shift+F5 trên 診療入力 mở 処方箋 với thuốc của đúng ngày đó', async () => {
        await openTreatmentEntry(page, String(PAT_NO), TRT_DT)

        // frm203002.cs:131: RXScreenUse false → Shift layer F5 reads 処方箋.
        await page.keyboard.down('Shift')
        try {
            await expect(page.locator('[data-fkey="F5"]').last()).toContainText('処方箋')
        } finally {
            await page.keyboard.up('Shift')
        }

        // The cursor must sit on a row that carries a day.
        await ryoCells(page).first().click()
        await page.keyboard.press('Shift+F5')

        await expect(page).toHaveURL(new RegExp(`/prescriptions/${PAT_NO}\\?trtDt=${TRT_DT}`))
        const a = page.getByText(DRUG_A.name, { exact: false }).first()
        const b = page.getByText(DRUG_B.name, { exact: false }).first()
        await expect(a).toBeVisible()
        await expect(b).toBeVisible()
        // disp_no order is kept, and the 再診 row is not a drug.
        const [boxA, boxB] = [await a.boundingBox(), await b.boundingBox()]
        expect(boxA!.y).toBeLessThan(boxB!.y)
        await expect(page.getByText('歯科再診料')).toHaveCount(0)
    })

    test('bug WinForm port nguyên: tick thuốc đầu tiên làm mất thuốc của ngày khỏi lưới đã chọn', async () => {
        await openTreatmentEntry(page, String(PAT_NO), TRT_DT)
        await ryoCells(page).first().click()
        await page.keyboard.press('Shift+F5')
        await expect(page.getByText(DRUG_A.name).first()).toBeVisible()

        // Row checkboxes of the open list; the first one is 全選択.
        const rowBox = page.getByRole('tabpanel').getByRole('checkbox').nth(1)
        const picked = await rowBox.getAttribute('aria-label')
        await rowBox.click()
        await expect(page.getByText(DRUG_A.name)).toHaveCount(0)
        await expect(page.getByText(DRUG_B.name)).toHaveCount(0)
        // The ticked drug lands with its (内) / (屯) / (外) prefix.
        const escaped = (picked ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        await expect(page.getByText(new RegExp(`^\\(.\\)${escaped}$`))).toBeVisible()
    })

    test('mở 処方箋 không kèm trtDt thì lưới thuốc đã chọn để trống', async () => {
        await page.goto(`/prescriptions/${PAT_NO}`, { waitUntil: 'domcontentloaded' })
        await expect(fkey(page, 'F6')).toBeVisible({ timeout: 60_000 })
        await expect(page.getByText(DRUG_A.name)).toHaveCount(0)
    })

    test('thông báo máy in 処方せん: chưa map reportId 5 trên agent → hiện; đã map → không hiện', async () => {
        await withAgentPrintMappings(page, [], async (served) => {
            await page.goto(`/prescriptions/${PAT_HDR}`, { waitUntil: 'domcontentloaded' })
            await expect.poll(served, { timeout: 30_000 }).toBeGreaterThan(0)
            await expectAlert(page, PRINTER_NOTICE)
        })
        await openHeaderPatient(page)
        await expect(fkey(page, 'F6')).toBeVisible()
        await expect(topDialog(page)).toBeHidden()
    })

    test('header: con trỏ ở 元号 của 交付日; 保険医療機関 = mst_iin_1; 記号 trống vẫn có "・"; 備考1 = 高一; 保険医名 = bác sĩ user_no nhỏ nhất', async () => {
        const doctorsRes = page.waitForResponse(
            (r) => /\/api\/tenant\/mst-iin-2\?.*userKbn=0/.test(r.url()) && r.request().method() === 'GET',
            { timeout: 60_000 },
        )
        await openHeaderPatient(page)

        // frm503002: the 交付日 field takes the focus on open (its 元号 combo comes first).
        const issue = page.getByRole('group', { name: '和暦日付' }).last()
        await expect(issue.getByRole('combobox', { name: '元号' })).toBeFocused()

        const clinic = await withDb(async (c) => {
            const r = await c.query<{ add_1: string | null; add_2: string | null; nm: string | null }>(
                'SELECT add_1, add_2, nm FROM mst_iin_1 LIMIT 1',
            )
            return r.rows[0]!
        })
        const clinicRows = page
            .locator('span', { hasText: '保険医療機関' })
            .locator('xpath=following-sibling::*[1]')
            .locator('input')
        await expect(clinicRows).toHaveCount(3)
        await expect(clinicRows.nth(0)).toHaveValue(clinic.add_1 ?? '')
        await expect(clinicRows.nth(1)).toHaveValue(clinic.add_2 ?? '')
        await expect(clinicRows.nth(2)).toHaveValue(clinic.nm ?? '')

        await expect(page.locator('span:text-is("保険者番号") + input')).toHaveValue(HDR_INS.no)
        // dspPatInfo joins ins_mk + "・" + ins_seq even when 記号 is empty.
        await expect(page.locator('span:text-is("記号・番号 (枝番)") + input')).toHaveValue(`・${HDR_INS.seq}`)

        // 前期高齢者 at 負担 20% → 高一 (高７ only at 30%).
        const note1 = page.locator('label:text-is("備　考") + div input').first()
        await expect(note1).toHaveValue('高一')

        const body = (await (await doctorsRes).json()) as unknown
        const list = (Array.isArray(body) ? body : (body as { data: unknown }).data) as { userNo: number; userNm: string }[]
        expect(list.length, 'tenant không có bác sĩ (mst_iin_2 user_kbn 0)').toBeGreaterThan(0)
        const first = list.reduce((a, b) => (b.userNo < a.userNo ? b : a))
        await expect(page.locator('span:text-is("保険医名") + button[role="combobox"]')).toHaveText(first.userNm)
    })

    test('danh sách thuốc: mở ra chọn sẵn dòng đầu; click dòng chỉ chọn không tick; 全選択 tick/bỏ tick tất cả', async () => {
        await openHeaderPatient(page)
        const panel = page.getByRole('tabpanel')
        const listRows = panel.getByRole('row')
        await expect(listRows.first()).toBeVisible({ timeout: 30_000 })
        expect(await listRows.count(), 'master 薬剤 cần ≥ 2 dòng').toBeGreaterThanOrEqual(2)
        await expect(listRows.nth(0)).toHaveAttribute('aria-selected', 'true')

        // A click on the name selects the row but does not tick it.
        await listRows.nth(1).locator('div').last().click()
        await expect(listRows.nth(1)).toHaveAttribute('aria-selected', 'true')
        await expect(listRows.nth(0)).toHaveAttribute('aria-selected', 'false')
        await expect(listRows.nth(1).getByRole('checkbox')).not.toBeChecked()

        const all = panel.getByRole('checkbox', { name: '全選択' })
        await all.click()
        const rowBoxes = listRows.getByRole('checkbox')
        const n = await rowBoxes.count()
        for (let i = 0; i < n; i++) await expect(rowBoxes.nth(i)).toBeChecked()
        await expect(all).toBeChecked()

        await all.click()
        for (let i = 0; i < n; i++) await expect(rowBoxes.nth(i)).not.toBeChecked()
    })

    test('lưới đã chọn: click header 選択済み薬剤名 sắp xếp ▲/▼, F5 gửi thuốc theo thứ tự đang hiện', async () => {
        await openTreatmentEntry(page, String(PAT_NO), TRT_DT)
        await ryoCells(page).first().click()
        await page.keyboard.press('Shift+F5')
        const a = page.getByText(DRUG_A.name, { exact: false }).first()
        const b = page.getByText(DRUG_B.name, { exact: false }).first()
        await expect(a).toBeVisible()
        await expect(b).toBeVisible()
        const aAbove = async () => (await a.boundingBox())!.y < (await b.boundingBox())!.y

        // Unsorted: disp_no order (甲 then 乙). Japanese collation puts 乙 before 甲.
        expect(await aAbove()).toBe(true)
        const nameHeader = page.getByRole('button', { name: /^選択済み薬剤名/ })
        await expect(nameHeader).toHaveAttribute('aria-sort', 'none')
        await nameHeader.click()
        await expect(nameHeader).toHaveAttribute('aria-sort', 'ascending')
        await expect(nameHeader).toContainText('▲')
        await expect.poll(aAbove).toBe(false)

        // dgvView prints its sorted rows.
        agent.reset()
        await fkey(page, 'F5').click()
        await clickDialog(page, 'accept')
        const job = await agent.waitForStart()
        expect((job.request.body as { drugs: { name: string }[] }).drugs.map((d) => d.name)).toEqual([
            DRUG_B.name,
            DRUG_A.name,
        ])
        const preview = page.getByRole('dialog').filter({ hasText: '処方箋プレビュー' })
        await expect(preview).toBeVisible({ timeout: 90_000 })
        await preview.getByRole('button', { name: 'F10 戻る' }).click()
        await expect(preview).toBeHidden({ timeout: 10_000 })

        await nameHeader.click()
        await expect(nameHeader).toHaveAttribute('aria-sort', 'descending')
        await expect(nameHeader).toContainText('▼')
        await expect.poll(aAbove).toBe(true)
    })

    test('F5 印刷: job trỏ syoho-datasource với đúng thuốc; xem trước PDF có tên thuốc', async () => {
        await openTreatmentEntry(page, String(PAT_NO), TRT_DT)
        await ryoCells(page).first().click()
        await page.keyboard.press('Shift+F5')
        await expect(page.getByText(DRUG_A.name).first()).toBeVisible()

        agent.reset()
        await fkey(page, 'F5').click()
        // Q00019 confirm.
        await clickDialog(page, 'accept')

        const job = await agent.waitForStart()
        expect(job.request.path).toBe(`/tenant/report/${PAT_NO}/syoho-datasource`)
        const body = job.request.body as { drugs: { name: string }[] }
        expect(body.drugs.map((d) => d.name)).toEqual([DRUG_A.name, DRUG_B.name])

        const env = await fetchDatasource(page, job)
        expect(env.data.shouldPrint).toBe(true)

        const preview = page.getByRole('dialog').filter({ hasText: '処方箋プレビュー' })
        await expect(preview).toBeVisible({ timeout: 90_000 })
        if (!AGENT_AVAILABLE) {
            test.info().annotations.push({ type: 'pdf', description: `không soi PDF: ${AGENT_SKIP_REASON}` })
        } else {
            const src = await preview.locator('iframe').getAttribute('src')
            const res = await page.request.get(src!.split('#')[0]!)
            expect(res.ok(), `tải PDF preview lỗi ${res.status()}`).toBe(true)
            const pdf = await readPdf(await res.body())
            expect(pdf.pageCount).toBeGreaterThanOrEqual(1)
            for (const d of [DRUG_A, DRUG_B]) {
                expect(pdf.folded, `PDF thiếu "${d.name}"`).toContain(foldForCompare(d.name))
            }
        }
        expect(agent.pageCalls.filter((c) => c.print), 'không được in thật').toHaveLength(0)
        await preview.getByRole('button', { name: 'F10 戻る' }).click()
        await expect(preview).toBeHidden({ timeout: 10_000 })
    })

    // chkIssueDt: 交付日 picks the RPT503001 layout (before 2010-04-01 → rpt_no 1, 2010-04-01..2012-03-31 → 2).
    // Both old templates carry 元号 formulas on Birth0, so a Birth0 of the wrong type makes Crystal fail
    // ("A string is required here") — which only a real agent shows; the stubbed preview has no report behind it.
    for (const c of [
        { layout: 1, report: 'rpt50300101', iso: '2009-12-15', era: '平成', y: 21, m: 12, d: 15 },
        { layout: 2, report: 'rpt50300102', iso: '2011-06-15', era: '平成', y: 23, m: 6, d: 15 },
    ]) {
        test(`F5 印刷 với 交付日 ${c.iso}: layout ${c.layout} (${c.report}) in được, PDF có tên thuốc`, async () => {
            await openTreatmentEntry(page, String(PAT_NO), TRT_DT)
            await ryoCells(page).first().click()
            await page.keyboard.press('Shift+F5')
            await expect(page.getByText(DRUG_A.name).first()).toBeVisible()

            // The panel holds two 和暦日付 groups: 生年月日 (read-only, left) then 処方箋交付日 (right).
            const issue = page.getByRole('group', { name: '和暦日付' }).last()
            await issue.getByRole('combobox', { name: '元号' }).click()
            await page.getByRole('option', { name: c.era, exact: true }).click()
            const two = (n: number) => String(n).padStart(2, '0')
            const cells = issue.getByRole('textbox')
            await cells.nth(0).fill(two(c.y))
            await cells.nth(1).fill(two(c.m))
            await cells.nth(2).fill(two(c.d))
            await cells.nth(2).press('Tab')

            agent.reset()
            await fkey(page, 'F5').click()
            await clickDialog(page, 'accept')

            const job = await agent.waitForStart()
            expect(job.request.path).toBe(`/tenant/report/${PAT_NO}/syoho-datasource`)
            expect((job.request.body as { issueDate: string }).issueDate).toBe(c.iso)

            const env = await fetchDatasource(page, job)
            expect(env.data.shouldPrint).toBe(true)
            expect(env.data.renderRequest?.reportId.toLowerCase()).toContain(c.report)

            const preview = page.getByRole('dialog').filter({ hasText: '処方箋プレビュー' })
            await expect(preview).toBeVisible({ timeout: 90_000 })
            if (!AGENT_AVAILABLE) {
                test.info().annotations.push({ type: 'pdf', description: `không soi PDF: ${AGENT_SKIP_REASON}` })
            } else {
                const src = await preview.locator('iframe').getAttribute('src')
                const res = await page.request.get(src!.split('#')[0]!)
                expect(res.ok(), `tải PDF preview lỗi ${res.status()}`).toBe(true)
                const pdf = await readPdf(await res.body())
                expect(pdf.pageCount).toBeGreaterThanOrEqual(1)
                for (const d of [DRUG_A, DRUG_B]) {
                    expect(pdf.folded, `PDF thiếu "${d.name}"`).toContain(foldForCompare(d.name))
                }
            }
            expect(agent.pageCalls.filter((p) => p.print), 'không được in thật').toHaveLength(0)
            await preview.getByRole('button', { name: 'F10 戻る' }).click()
            await expect(preview).toBeHidden({ timeout: 10_000 })
        })
    }

    test.describe('用法登録 (F9)', () => {
        const dialog = () =>
            page.getByRole('dialog').filter({ has: page.getByLabel('枝番', { exact: true }) })

        test.beforeAll(async () => {
            test.skip(medCd === 0, 'Không có thuốc 600-699 nào chưa có 用法 để dùng làm đích')
        })

        test('mở dialog; mã ngoài 600-699 → E00055, mã không có trong master → E00024', async () => {
            await page.goto(`/prescriptions/${PAT_NO}`, { waitUntil: 'domcontentloaded' })
            await expect(fkey(page, 'F9')).toBeVisible({ timeout: 60_000 })
            await fkey(page, 'F9').click()
            await expect(dialog()).toBeVisible()

            await dialog().getByLabel('コード', { exact: true }).fill('700')
            await page.keyboard.press('Tab') // → sb gets "0"
            await page.keyboard.press('Tab') // leave sb → validate
            await expectAlert(page, '600～699')

            await dialog().getByLabel('コード', { exact: true }).fill(MISSING.cd)
            await page.keyboard.press('Tab')
            await dialog().getByLabel('枝番', { exact: true }).fill(MISSING.sb)
            await page.keyboard.press('Tab')
            await expectAlert(page, '処置マスタに入力されたコードがありません。')
        })

        test('thiếu コード / 用法 → E00001; đủ thì ghi mst_med rồi xoá form', async () => {
            const cd = dialog().getByLabel('コード', { exact: true })
            await cd.fill('')
            await dialog().locator('[data-fkey="F9"]').click()
            await expectAlert(page, 'コードが入力されていません。')

            await cd.fill(String(medCd))
            await page.keyboard.press('Tab')
            await page.keyboard.press('Tab')
            // Name comes from the master and focus moves to 用法.
            await expect(dialog().getByLabel('名称', { exact: true })).not.toHaveValue('')
            await dialog().locator('[data-fkey="F9"]').click()
            await expectAlert(page, '用法が入力されていません。')

            await dialog().getByLabel('用法', { exact: true }).fill('E2E 用法 初回')
            await dialog().locator('[data-fkey="F9"]').click()
            await expect(cd).toHaveValue('')
            const rows = await withDb((c) =>
                c.query('SELECT usage_nm FROM mst_med WHERE trt_cd = $1 AND trt_sb = 0', [medCd]),
            )
            expect(rows.rows.map((r) => r.usage_nm)).toEqual(['E2E 用法 初回'])
        })

        test('ghi lại cùng mã thì cập nhật (không nhân đôi); F8 xoá sau khi xác nhận', async () => {
            const cd = dialog().getByLabel('コード', { exact: true })
            await cd.fill(String(medCd))
            await page.keyboard.press('Tab')
            await page.keyboard.press('Tab')
            await dialog().getByLabel('用法', { exact: true }).fill('E2E 用法 更新')
            await dialog().locator('[data-fkey="F9"]').click()
            await expect(cd).toHaveValue('')
            const rows = await withDb((c) =>
                c.query('SELECT usage_nm FROM mst_med WHERE trt_cd = $1 AND trt_sb = 0', [medCd]),
            )
            expect(rows.rows.map((r) => r.usage_nm)).toEqual(['E2E 用法 更新'])

            // Delete: nothing selected → E00021; then load the row and delete it.
            await dialog().locator('[data-fkey="F8"]').click()
            await expectAlert(page, '削除データが選択されていません。')
            await cd.fill(String(medCd))
            await page.keyboard.press('Tab')
            await page.keyboard.press('Tab')
            await dialog().locator('[data-fkey="F8"]').click()
            await expect(topDialog(page)).toContainText('削除してよろしいですか？')
            await clickDialog(page, 'accept')
            await expect
                .poll(async () =>
                    (await withDb((c) => c.query('SELECT 1 FROM mst_med WHERE trt_cd = $1 AND trt_sb = 0', [medCd])))
                        .rowCount,
                )
                .toBe(0)
            await dialog().locator('[data-fkey="F10"]').click()
            await expect(dialog()).toBeHidden()
        })

        test('bố cục frm503006: lưới trên, khung nhập dưới, グループ dòng riêng; click chỉ chọn, double-click / Enter mới nạp', async () => {
            await fkey(page, 'F9').click()
            await expect(dialog()).toBeVisible()
            const cd = dialog().getByLabel('コード', { exact: true })
            const rows = dialog().locator('div.grid.cursor-pointer')
            // The selected row's own class, not the `hover:bg-primary/5` every row carries.
            const SELECTED_ROW = /(^|\s)bg-primary(\s|$)/
            await expect(rows.nth(1)).toBeVisible()

            // Designer: dgvView (y 21) sits above the input box (コード y 261, グループ y 290, 用法 y 320).
            const gridBox = (await rows.first().boundingBox())!
            const cdBox = (await cd.boundingBox())!
            const grpBox = (await dialog().getByLabel('グループ', { exact: true }).boundingBox())!
            const usageBox = (await dialog().getByLabel('用法', { exact: true }).boundingBox())!
            expect(gridBox.y).toBeLessThan(cdBox.y)
            expect(cdBox.y).toBeLessThan(grpBox.y)
            expect(grpBox.y).toBeLessThan(usageBox.y)
            await expect(dialog().getByText('グループ', { exact: true })).toBeVisible()

            // A WinForm grid always has a selected row: the first one on open.
            await expect(rows.first()).toHaveClass(SELECTED_ROW)

            // Click only moves the selection (dgvView has no CellClick handler).
            await rows.nth(1).click()
            await expect(rows.nth(1)).toHaveClass(SELECTED_ROW)
            await expect(rows.first()).not.toHaveClass(SELECTED_ROW)
            await expect(cd).toHaveValue('')

            // CellDoubleClick → defData.
            const secondCd = (await rows.nth(1).locator('div').first().innerText()).trim()
            await rows.nth(1).dblclick()
            await expect(cd).toHaveValue(secondCd)

            // Enter on the selected row → defData.
            await rows.first().click()
            const firstCd = (await rows.first().locator('div').first().innerText()).trim()
            await rows.first().press('Enter')
            await expect(cd).toHaveValue(firstCd)

            await dialog().locator('[data-fkey="F10"]').click()
            await expect(dialog()).toBeHidden()
        })
    })

    test.describe('処方箋パック登録 (F6)', () => {
        const dialog = () =>
            page.getByRole('dialog').filter({ has: page.getByLabel('パック名', { exact: true }) })

        test('検証: パック№ / パック名 / 明細 / 範囲外コード', async () => {
            await page.goto(`/prescriptions/${PAT_NO}`, { waitUntil: 'domcontentloaded' })
            await expect(fkey(page, 'F6')).toBeVisible({ timeout: 60_000 })
            await fkey(page, 'F6').click()
            await expect(dialog()).toBeVisible()

            await dialog().locator('[data-fkey="F9"]').click()
            await expectAlert(page, 'パック№が入力されていません。')

            await dialog().getByLabel('パック№', { exact: true }).fill(String(packNo))
            await dialog().locator('[data-fkey="F9"]').click()
            await expectAlert(page, 'パック名が入力されていません。')

            await dialog().getByLabel('パック名', { exact: true }).fill('E2Eパック')
            await dialog().locator('[data-fkey="F9"]').click()
            await expectAlert(page, '明細が入力されていません。')

            await dialog().getByLabel('コード1', { exact: true }).fill('700')
            await page.keyboard.press('Tab')
            await page.keyboard.press('Tab')
            await expectAlert(page, '600～699')
        })

        test('登録 → syo_pac に 1 行; 同じ番号で開き直すと内容が読み込まれ、F8 で削除', async () => {
            const code1 = dialog().getByLabel('コード1', { exact: true })
            await code1.fill(String(DRUG_A.trtCd))
            await page.keyboard.press('Tab')
            await page.keyboard.press('Tab')
            await expect(dialog().getByLabel('薬剤名1', { exact: true })).not.toHaveValue('')

            await dialog().locator('[data-fkey="F9"]').click()
            await expect(topDialog(page)).toContainText('更新してよろしいですか？')
            await clickDialog(page, 'accept')
            await expect(topDialog(page)).toContainText('登録が完了しました。')
            await clickDialog(page, 'accept')
            await expect(dialog()).toBeHidden()

            const saved = await withDb((c) =>
                c.query('SELECT pac_nm, med_no_1, med_sb_1 FROM syo_pac WHERE pac_no = $1', [packNo]),
            )
            expect(saved.rows).toEqual([{ pac_nm: 'E2Eパック', med_no_1: DRUG_A.trtCd, med_sb_1: 0 }])

            // Re-open: the pack is loaded on leaving パック№, so a second save is an update (I00002).
            await fkey(page, 'F6').click()
            await dialog().getByLabel('パック№', { exact: true }).fill(String(packNo))
            await page.keyboard.press('Tab')
            await expect(dialog().getByLabel('パック名', { exact: true })).toHaveValue('E2Eパック')
            await expect(dialog().getByLabel('コード1', { exact: true })).toHaveValue(String(DRUG_A.trtCd))

            await dialog().locator('[data-fkey="F8"]').click()
            await expect(topDialog(page)).toContainText('削除してよろしいですか？')
            await clickDialog(page, 'accept')
            await expect(dialog()).toBeHidden()
            const gone = await withDb((c) => c.query('SELECT 1 FROM syo_pac WHERE pac_no = $1', [packNo]))
            expect(gone.rowCount).toBe(0)
        })
    })
})
