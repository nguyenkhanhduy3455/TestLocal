/**
 * 処方 (電子処方箋対応版, frm210002) — F5 from 診療入力, the per-tab ≪薬剤≫ grids, F6 印刷,
 * F9 確定 handing the 処方 back to 診療入力, and the 処方 sync (rx_inf / rx_usage / rx_detail)
 * that 診療入力 does when it saves.
 *
 * `inp.rxScreenUse` is switched on by rewriting the GET /tenant/settings response (no DB
 * write), so the spec never touches the tenant config.
 *
 * Data: one self-built patient (990000+) with a 再診 row and one drug row of each side on a
 * day of the PREVIOUS month (keeps 自動算定 quiet and out of today's data). The drugs are
 * real 薬剤処方マスタ entries found through GET /tenant/syoho/rx-yaku: one that only the
 * 院内 master lists and one that only the 院外 master lists. The F9 test saves, so it needs
 * TEST_ALLOW_SAVE=1; afterAll deletes the patient and every rx row (and its archive).
 *
 * F6 goes through the print agent exactly like prescription-paper.spec.ts (real agent when
 * TEST_AGENT=1 with preview forced, otherwise a stubbed preview); nothing is printed for real.
 */
import { type Page } from '@playwright/test'

import { AGENT_AVAILABLE, AGENT_SKIP_REASON, type AgentPrintStub, routeAgentPrint } from '../_shared/agent-print'
import { captureBearer } from '../_shared/agent-linkage'
import { SEED_PAT_NO_BASE, dbEnabled, seedTestPatient, seedTreatmentRows, withDb } from '../_shared/db'
import { openTreatmentEntry, ryoCells } from '../_shared/entry'
import { foldForCompare, readPdf } from '../_shared/pdf-content'
import { TODAY_ISO, allowSave, trtDt } from '../_shared/env'
import { clickDialog } from '../_shared/msgtbl'
import { expect, releaseSharedPage, test } from '../_shared/session'
import { dropTestPatient } from '../_shared/test-patient'

test.skip(!dbEnabled, 'Cần TEST_DB=1 để seed bệnh nhân test')

test.describe.configure({ mode: 'serial', timeout: 300_000 })

const PAT_NO = SEED_PAT_NO_BASE + 212
const [Y, M] = trtDt(TODAY_ISO).split('-').map(Number) as [number, number]
const TRT_DT = M === 1 ? `${Y - 1}-12-15` : `${Y}-${String(M - 1).padStart(2, '0')}-15`

interface RxYaku {
    trtCd: number
    trtSb: number
    trtNm: string
    lines: { dgCd: string; dgNm: string }[]
}
interface Drug {
    trtCd: number
    trtSb: number
    /** Name of the first drug line — what the ≪薬剤≫ grid prints. */
    name: string
    dgCd: string
}

const fkey = (page: Page, key: string) => page.locator(`[data-fkey="${key}"]`)
const tab = (page: Page, name: string) => page.getByRole('tab', { name })

/** Switches the tenant to the 電子処方箋対応版 screens for this page only. */
async function routeElectronicScreen(page: Page) {
    await page.route(/\/api\/tenant\/settings(\?|$)/, async (route) => {
        if (route.request().method() !== 'GET') return route.fallback()
        const res = await route.fetch()
        const json = (await res.json()) as { data?: { values?: Record<string, unknown> } }
        if (json.data?.values) json.data.values['inp.rxScreenUse'] = true
        await route.fulfill({ response: res, json })
    })
}

// accessToken chỉ nằm trong RAM của app nên page.request không tự mang bearer — truyền vào.
async function listYaku(page: Page, bearer: string, inHospital: boolean): Promise<Drug[]> {
    const q = `Grp=1&TrtDt=${TODAY_ISO}&AppDt=${TRT_DT}&InHospital=${inHospital}`
    const res = await page.request.get(`/api/tenant/syoho/rx-yaku?${q}`, { headers: { Authorization: bearer } })
    expect(res.ok(), `rx-yaku lỗi ${res.status()}`).toBe(true)
    const body = (await res.json()) as { data: RxYaku[] }
    return body.data
        .filter((y) => y.lines.length > 0 && y.lines[0]!.dgNm.trim() !== '')
        .map((y) => ({ trtCd: y.trtCd, trtSb: y.trtSb, name: y.lines[0]!.dgNm, dgCd: y.lines[0]!.dgCd }))
}

const rxRows = () =>
    withDb(async (c) => {
        const r = await c.query<{ rx_type: number; trt_cd: number; trt_sb: number; dg_cd: string | null }>(
            `SELECT i.rx_type, u.trt_cd, u.trt_sb, d.dg_cd
               FROM rx_inf i
               JOIN rx_usage u ON u.rx_inf_id = i.id
               JOIN rx_detail d ON d.rx_inf_id = i.id AND d.rp_no = u.rp_no
              WHERE i.pat_no = $1 AND i.trt_dt = $2 AND i.cancelled_at IS NULL
              ORDER BY i.rx_type, u.rp_no, d.rp_no_sub`,
            [PAT_NO, TRT_DT],
        )
        return r.rows
    })

/** Shift+F5 on 診療入力 with the cursor on a row that carries the day. */
async function openRxScreen(page: Page) {
    await openTreatmentEntry(page, String(PAT_NO), TRT_DT)
    await ryoCells(page).first().click()
    await page.keyboard.press('Shift+F5')
    await expect(page).toHaveURL(new RegExp(`/prescriptions/${PAT_NO}\\?trtDt=${TRT_DT}`))
    await expect(tab(page, '院内処方')).toBeVisible({ timeout: 60_000 })
}

test.describe('処方 (電子処方箋対応版)', () => {
    let page: Page
    let agent: AgentPrintStub
    let inDrug: Drug
    let outDrug: Drug

    test.beforeAll(async ({ authedPage }) => {
        page = authedPage
        agent = await routeAgentPrint(page, AGENT_AVAILABLE ? 'real' : 'preview')
        await routeElectronicScreen(page)

        const bearer = await captureBearer(page)
        const [inList, outList] = [await listYaku(page, bearer, true), await listYaku(page, bearer, false)]
        const inOnly = inList.find((a) => !outList.some((b) => b.trtCd === a.trtCd && b.trtSb === a.trtSb))
        const outOnly = outList.find((b) => !inList.some((a) => a.trtCd === b.trtCd && a.trtSb === b.trtSb))
        test.skip(!inOnly || !outOnly, 'master 処方 không có thuốc chỉ-院内 và thuốc chỉ-院外')
        inDrug = inOnly!
        outDrug = outOnly!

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
            { trtCd: inDrug.trtCd, trtSb: inDrug.trtSb, trtPt: 0, trtCnt: 3, dspTrt: inDrug.name },
            { trtCd: outDrug.trtCd, trtSb: outDrug.trtSb, trtPt: 0, trtCnt: 5, dspTrt: outDrug.name },
        ])
    })

    test.afterAll(async () => {
        await agent?.dispose()
        await withDb(async (c) => {
            for (const t of ['rx_detail', 'rx_usage']) {
                await c.query(`DELETE FROM ${t} WHERE rx_inf_id IN (SELECT id FROM rx_inf WHERE pat_no = $1)`, [PAT_NO])
                await c.query(
                    `DELETE FROM ${t}_deleted WHERE rx_inf_id IN (SELECT id FROM rx_inf_deleted WHERE pat_no = $1)`,
                    [PAT_NO],
                )
            }
            await c.query('DELETE FROM rx_inf WHERE pat_no = $1', [PAT_NO])
            await c.query('DELETE FROM rx_inf_deleted WHERE pat_no = $1', [PAT_NO])
        }).catch(() => {})
        await dropTestPatient(PAT_NO).catch(() => {})
        await releaseSharedPage(page)
    })

    test('Shift+F5 mở màn 処方 điện tử: mỗi tab chỉ có thuốc của master tab đó', async () => {
        await openRxScreen(page)

        // 院内処方 (default tab): the 院内-only drug, not the 院外 one.
        await expect(page.getByText(inDrug.name).first()).toBeVisible()
        await expect(page.getByText(outDrug.name)).toHaveCount(0)

        await tab(page, '院外処方').click()
        await expect(page.getByText(outDrug.name).first()).toBeVisible()
        await expect(page.getByText(inDrug.name)).toHaveCount(0)

        // 処置・手術・麻酔用 lists only the 院内 drugs outside 内服 / 頓服 / 外用 (getMstTrtYakuOtherListAdmin),
        // so neither 内服 drug lands on it.
        await tab(page, '処置・手術・麻酔用').click()
        await expect(page.getByText('薬剤を選択してください')).toBeVisible()
        await expect(page.getByText(inDrug.name)).toHaveCount(0)
        await expect(page.getByText(outDrug.name)).toHaveCount(0)
        // 再診 is not a drug.
        await expect(page.getByText('歯科再診料')).toHaveCount(0)
    })

    test('入力 của từng tab được giữ riêng khi chuyển tab', async () => {
        await openRxScreen(page)
        await tab(page, '院外処方').click()
        await expect(page.getByText(outDrug.name).first()).toBeVisible()
        await tab(page, '院内処方').click()
        await expect(page.getByText(inDrug.name).first()).toBeVisible()
        await tab(page, '院外処方').click()
        // Still there after the round trip.
        await expect(page.getByText(outDrug.name).first()).toBeVisible()
    })

    test('F6 trên tab 院内: 薬剤情報提供書 gọi drug-info-datasource với dgCd của thuốc', async () => {
        await openRxScreen(page)
        agent.reset()
        await fkey(page, 'F6').click()
        await clickDialog(page, 'accept') // Q00019

        const job = await agent.waitForStart()
        expect(job.request.path).toBe(`/tenant/report/${PAT_NO}/drug-info-datasource`)
        const body = job.request.body as { lines: { dgCd: string; dosageFormId: string }[] }
        expect(body.lines.map((l) => l.dgCd)).toContain(inDrug.dgCd)
        await checkPreviewPdfAndClose(page, inDrug.name)
        expect(agent.pageCalls.filter((c) => c.print), 'không được in thật').toHaveLength(0)
    })

    test('F6 trên tab 院外: 処方箋 gọi syoho-datasource với nhóm thuốc điện tử', async () => {
        await openRxScreen(page)
        await tab(page, '院外処方').click()
        await expect(page.getByText(outDrug.name).first()).toBeVisible()
        // 発行形態 defaults from mst_iin_1.med_type (often 電子); F6 処方箋印刷 is enabled only for 紙.
        await page.locator('label:text-is("発行形態") + button[role="combobox"]').click()
        await page.getByRole('option', { name: '紙の処方箋' }).click()
        agent.reset()
        await fkey(page, 'F6').click()
        await clickDialog(page, 'accept') // Q00019

        const job = await agent.waitForStart()
        expect(job.request.path).toBe(`/tenant/report/${PAT_NO}/syoho-datasource`)
        const body = job.request.body as { electronic?: { groups: { drugs: { name: string }[] }[] } }
        const names = (body.electronic?.groups ?? []).flatMap((g) => g.drugs.map((d) => d.name))
        expect(names).toContain(outDrug.name)
        await checkPreviewPdfAndClose(page, outDrug.name)
        expect(agent.pageCalls.filter((c) => c.print), 'không được in thật').toHaveLength(0)
    })

    test.describe('F9 確定 → 診療入力 lưu → rx_inf / rx_usage / rx_detail', () => {
        test.skip(!allowSave, 'Cần TEST_ALLOW_SAVE=1: spec bấm F9 登録 trên 診療入力 (ghi DB của bệnh nhân seed)')

        test('F9 trên 処方 chỉ quay về 診療入力, chưa ghi rx_*', async () => {
            expect(await rxRows(), 'chưa có 処方 nào').toHaveLength(0)
            await openRxScreen(page)
            await fkey(page, 'F9').click()
            await expect(page).toHaveURL(new RegExp(`/treatments/${PAT_NO}`), { timeout: 30_000 })
            expect(await rxRows(), 'F9 trên 処方 chưa được ghi DB').toHaveLength(0)
        })

        test('lưu 診療入力 (F9) ghi 処方 của cả hai tab', async () => {
            await openRxScreen(page)
            // F9 before the tabs took the day's drugs would hand back an empty 処方.
            await expect(page.getByText(inDrug.name).first()).toBeVisible({ timeout: 15_000 })
            await fkey(page, 'F9').click()
            await expect(page).toHaveURL(new RegExp(`/treatments/${PAT_NO}`), { timeout: 30_000 })
            await expect(ryoCells(page).first()).toBeVisible({ timeout: 60_000 })

            await page.keyboard.press('F9')
            const box = page.locator('[role="dialog"],[role="alertdialog"]').filter({ hasText: '保存しますか' })
            await expect(box).toBeVisible({ timeout: 15_000 })
            await box.getByRole('button', { name: /^(はい|Yes)$/ }).click()
            await expect(page).not.toHaveURL(/\/treatments\/\d+/, { timeout: 30_000 })

            await expect
                .poll(async () => (await rxRows()).length, { timeout: 15_000, message: 'rx_* chưa được ghi' })
                .toBeGreaterThan(0)
            const rows = await rxRows()
            const of = (rxType: number) => rows.filter((r) => r.rx_type === rxType)
            expect(of(1).map((r) => [r.trt_cd, r.trt_sb, r.dg_cd])).toContainEqual([
                inDrug.trtCd,
                inDrug.trtSb,
                inDrug.dgCd,
            ])
            expect(of(2).map((r) => [r.trt_cd, r.trt_sb, r.dg_cd])).toContainEqual([
                outDrug.trtCd,
                outDrug.trtSb,
                outDrug.dgCd,
            ])
            expect(of(1).some((r) => r.trt_cd === outDrug.trtCd), '院内 không chứa thuốc 院外').toBe(false)
        })

        test('mở lại 処方: dòng đã lưu được nạp, ghi lại không nhân đôi', async () => {
            const before = (await rxRows()).length
            await openRxScreen(page)
            await expect(page.getByText(inDrug.name).first()).toBeVisible()
            await fkey(page, 'F9').click()
            await expect(page).toHaveURL(new RegExp(`/treatments/${PAT_NO}`), { timeout: 30_000 })
            await expect(ryoCells(page).first()).toBeVisible({ timeout: 60_000 })
            await page.keyboard.press('F9')
            const box = page.locator('[role="dialog"],[role="alertdialog"]').filter({ hasText: '保存しますか' })
            await expect(box).toBeVisible({ timeout: 15_000 })
            await box.getByRole('button', { name: /^(はい|Yes)$/ }).click()
            await expect(page).not.toHaveURL(/\/treatments\/\d+/, { timeout: 30_000 })
            await expect.poll(async () => (await rxRows()).length, { timeout: 15_000 }).toBe(before)
        })

        test('mở 処方 từ 診療入力 mới mở: dòng thuốc hiện theo Tag của dòng, không theo đơn đã lưu', async () => {
            // Đo trên WinForm (FlaUI, 4031): F5 đè Tag lên đơn — 回数 theo dòng 診療入力, コメント rỗng,
            // 用法補足 theo master (bug WinForm, port nguyên).
            await withDb(async (c) => {
                const inf = `SELECT id FROM rx_inf WHERE pat_no = $1 AND trt_dt = $2 AND rx_type = 1 AND cancelled_at IS NULL`
                await c.query(`UPDATE rx_detail SET comment = 'PROBECMT' WHERE rx_inf_id IN (${inf})`, [PAT_NO, TRT_DT])
                await c.query(
                    `UPDATE rx_usage SET usage_suppl_inf = 'PROBEINF', trt_cnt = 9 WHERE rx_inf_id IN (${inf})`,
                    [PAT_NO, TRT_DT],
                )
            })
            await openRxScreen(page)
            await expect(page.getByText(inDrug.name).first()).toBeVisible({ timeout: 15_000 })
            await expect(page.getByLabel('回数', { exact: true }).first()).toHaveValue('3')
            await expect(page.getByLabel('コメント', { exact: true }).first()).toHaveValue('')
            await expect(page.getByLabel('用法補足情報', { exact: true }).first()).not.toHaveValue('PROBEINF')
        })

        test('trong cùng phiên: Tag sau F9 chỉ nhận コメント khi 薬品補足区分 đổi', async () => {
            // Đo trên WinForm (FlaUI RxTagSessionProbeTests, 4031): B1 chỉ sửa コメント + 用法補足情報 → F9 →
            // mở lại: コメント mất, 補足情報 còn. B2 đổi 薬品補足区分 + コメント → F9 → mở lại: cả hai còn.
            const visible = (label: string) => page.getByLabel(label, { exact: true }).filter({ visible: true }).first()
            const backAndReopen = async () => {
                await fkey(page, 'F9').click()
                await expect(page).toHaveURL(new RegExp(`/treatments/${PAT_NO}`), { timeout: 30_000 })
                await expect(ryoCells(page).first()).toBeVisible({ timeout: 60_000 })
                await page.waitForLoadState('networkidle')
                await ryoCells(page).first().click()
                // 処方 (electronic): frm203002 only hides, so Shift+F5 asks nothing and nothing is saved.
                await page.keyboard.press('Shift+F5')
                await expect(page).toHaveURL(new RegExp(`/prescriptions/${PAT_NO}\\?trtDt=${TRT_DT}`), { timeout: 30_000 })
                expect(
                    await page.locator('[role="dialog"],[role="alertdialog"]').filter({ hasText: '保存しますか' }).count(),
                ).toBe(0)
                await tab(page, '院外処方').click()
                await expect(page.getByText(outDrug.name).first()).toBeVisible({ timeout: 15_000 })
            }

            await openRxScreen(page)
            await tab(page, '院外処方').click()
            await expect(page.getByText(outDrug.name).first()).toBeVisible({ timeout: 15_000 })
            await visible('コメント').fill('CMTA')
            await visible('コメント').press('Enter')
            await visible('用法補足情報').fill('INFA')
            await visible('用法補足情報').press('Enter')
            await backAndReopen()
            await expect(visible('コメント')).toHaveValue('')
            await expect(visible('用法補足情報')).toHaveValue('INFA')

            await visible('薬品補足区分').click()
            await page.getByRole('option', { name: '一包化', exact: true }).click()
            await visible('コメント').fill('CMTB')
            await visible('コメント').press('Enter')
            await backAndReopen()
            await expect(visible('コメント')).toHaveValue('CMTB')
            await expect(visible('薬品補足区分')).toHaveText('一包化')
        })

        test('xoá dòng thuốc khỏi 診療入力 rồi lưu: 処方 của ngày đó bị xoá', async () => {
            await withDb((c) =>
                c.query(`DELETE FROM trn_trn WHERE pat_no = $1 AND trt_dt = $2 AND trt_cd BETWEEN 600 AND 699`, [
                    PAT_NO,
                    TRT_DT,
                ]),
            )
            await openTreatmentEntry(page, String(PAT_NO), TRT_DT)
            await page.keyboard.press('F9')
            const box = page.locator('[role="dialog"],[role="alertdialog"]').filter({ hasText: '保存しますか' })
            await expect(box).toBeVisible({ timeout: 15_000 })
            await box.getByRole('button', { name: /^(はい|Yes)$/ }).click()
            await expect(page).not.toHaveURL(/\/treatments\/\d+/, { timeout: 30_000 })
            await expect.poll(async () => (await rxRows()).length, { timeout: 15_000 }).toBe(0)
        })
    })
})

/**
 * Waits for the print preview the agent opened, checks that its PDF carries `drugName` (real agent
 * only — the stubbed preview has no report behind it), then closes it.
 */
async function checkPreviewPdfAndClose(page: Page, drugName: string) {
    const preview = page.getByRole('dialog').filter({ hasText: 'プレビュー' })
    await expect(preview).toBeVisible({ timeout: 90_000 })
    if (!AGENT_AVAILABLE) {
        test.info().annotations.push({ type: 'pdf', description: `không soi PDF: ${AGENT_SKIP_REASON}` })
    } else {
        const src = await preview.locator('iframe').getAttribute('src')
        const res = await page.request.get(src!.split('#')[0]!)
        expect(res.ok(), `tải PDF preview lỗi ${res.status()}`).toBe(true)
        const pdf = await readPdf(await res.body())
        expect(pdf.pageCount).toBeGreaterThanOrEqual(1)
        expect(pdf.folded, `PDF thiếu "${drugName}"`).toContain(foldForCompare(drugName))
    }
    await preview.getByRole('button', { name: 'F10 戻る' }).click()
    await expect(preview).toBeHidden({ timeout: 10_000 })
}
