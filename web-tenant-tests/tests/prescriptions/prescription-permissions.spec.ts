/**
 * 処方 / 処方箋 theo quyền (prescriptions.use / .register / .print), đăng nhập bằng user seed:
 *   · N (9921) — role 「E2E処方なし」: treatments.use + patients.use, KHÔNG có prescriptions.*.
 *       PM1 sidebar không có 処方箋; mở thẳng /prescriptions/<patNo> → この画面を表示する権限がありません.
 *       PM2 trên 診療入力, Shift+F5 không làm gì (vẫn ở 診療入力) — cả màn giấy lẫn điện tử.
 *       PM5 trên 窓口精算, nút 薬 (「処方せん」) hiện nhưng bấm không mở 処方 (lblMed_Click bị chặn).
 *   · U (9922) — role 「E2E処方利用のみ」: thêm prescriptions.use, KHÔNG có .register / .print.
 *       PM3 màn giấy: F5 印刷, F6 パック登録, F9 用法登録 bị khoá; F1–F4, F10 vẫn dùng được.
 *       PM4 màn điện tử: F6 (薬情 / 処方箋印刷) bị khoá; F9 確定 vẫn dùng được (lưu là quyền 診療入力).
 *       PM6 trên 窓口精算, bấm nút 「処方せん」 → mở 処方箋 của ngày chưa thanh toán (from=counter-payment).
 * Quyền phía API (403) đã có ở role-master/permission-contract.ts — ở đây chỉ phần UI.
 *
 * Data: user + role do spec tự tạo (mật khẩu = mật khẩu owner, không TOTP), bệnh nhân seed (990000+) có
 * 再診 + 2 thuốc (600/0, 601/0) + 処方箋料 (117/6) hôm nay và một dòng unpaid 保険 của ngày đó (nút 薬 của
 * 窓口精算 hiện 「処方せん」 khi ngày có 処方せん料); beforeAll / afterAll đều dọn (dropTestPatient xoá cả
 * unpaid / acc_dat). Mỗi user tốn 1 lần login UI.
 */
import { type APIRequestContext, type Page } from '@playwright/test'

import { SEED_PAT_NO_BASE, dbEnabled, seedTestPatient, seedTreatmentRows, withDb } from '../_shared/db'
import { newTestPage, openTreatmentEntry, ryoCells } from '../_shared/entry'
import { TODAY_ISO } from '../_shared/env'
import { expect, releaseSharedPage, test } from '../_shared/session'
import { ADMIN_USER, JA } from '../_shared/test-data'
import { dropTestPatient } from '../_shared/test-patient'
import { adminToken, createRole, newApi, purge, seedUser, type TestUser } from '../role-master/_role-api'

test.skip(!dbEnabled, 'Cần TEST_DB=1 để seed user / bệnh nhân test')

test.describe.configure({ mode: 'serial', timeout: 180_000 })

const PAT_NO = SEED_PAT_NO_BASE + 222
const TRT_DT = TODAY_ISO
const DRUG_A = { trtCd: 600, trtSb: 0, name: 'E2E薬剤甲' }

const ROLE_NONE = { code: 'e2e-rx-none', name: 'E2E処方なし', permissions: ['patients.use', 'treatments.use', 'counter-payments.use'] }
const ROLE_USE = {
    code: 'e2e-rx-use',
    name: 'E2E処方利用のみ',
    permissions: ['patients.use', 'treatments.use', 'counter-payments.use', 'prescriptions.use'],
}
const N: TestUser = { userNo: 9921, email: 'e2e-rx-none@example.test', name: 'E2E 処方なし' }
const U: TestUser = { userNo: 9922, email: 'e2e-rx-use@example.test', name: 'E2E 処方利用のみ' }
const FORBIDDEN = 'この画面を表示する権限がありません'
/** 窓口精算's 薬 button reads 処方せん when the day carries 処方せん料 (buildMedList). */
const MED_BUTTON = '処方せん'

const fkey = (page: Page, key: string) => page.locator(`[data-fkey="${key}"]`)

/** Forces the paper (false) or electronic (true) screen on this page, whatever the tenant has. */
async function routeRxScreen(page: Page, electronic: boolean) {
    await page.unroute(/\/api\/tenant\/settings(\?|$)/)
    await page.route(/\/api\/tenant\/settings(\?|$)/, async (route) => {
        if (route.request().method() !== 'GET') return route.fallback()
        const res = await route.fetch()
        const json = (await res.json()) as { data?: { values?: Record<string, unknown> } }
        if (json.data?.values) {
            json.data.values['inp.rxScreenUse'] = electronic
            json.data.values['oqs.licPrescription'] = false
            json.data.values['oqs.licPrescriptionInClinic'] = false
        }
        await route.fulfill({ response: res, json })
    })
}

/** UI login of a seeded user on a fresh page (1 login). */
async function signIn(admin: Page, user: TestUser): Promise<Page> {
    const page = await newTestPage(admin.context().browser()!)
    await page.goto('/login', { waitUntil: 'domcontentloaded' })
    await page.getByLabel(JA.emailLabel).fill(user.email)
    await page.getByLabel(JA.passwordLabel, { exact: true }).fill(ADMIN_USER.password)
    await page.getByRole('button', { name: JA.submit }).click()
    await expect(page, `${user.email} không đăng nhập được (rate-limit?)`).not.toHaveURL(/\/login/, { timeout: 30_000 })
    return page
}

/** 窓口精算 of the seed patient, once the unpaid day has loaded and its 薬 button shows. */
async function openCounterPayment(page: Page) {
    await page.goto(`/counter-payments/${PAT_NO}`, { waitUntil: 'domcontentloaded' })
    await expect(page.getByText('入金日').first()).toBeVisible({ timeout: 60_000 })
    await expect(page.getByRole('button', { name: MED_BUTTON, exact: true })).toBeVisible({ timeout: 30_000 })
}

/** 診療入力 of the seed patient with the cursor on a row of the day. */
async function openEntry(page: Page) {
    await openTreatmentEntry(page, String(PAT_NO), TRT_DT)
    await ryoCells(page).first().click()
}

test.describe('処方 theo quyền prescriptions.*', () => {
    let admin: Page
    let api: APIRequestContext

    test.beforeAll(async ({ authedPage }) => {
        admin = authedPage
        await purge([N, U], [ROLE_NONE.code, ROLE_USE.code])
        api = await newApi()
        const token = await adminToken(admin)
        for (const r of [ROLE_NONE, ROLE_USE]) await createRole(api, token, r.code, r.name, r.permissions)
        await seedUser(N, ROLE_NONE.code)
        await seedUser(U, ROLE_USE.code)

        await seedTestPatient({ patNo: PAT_NO })
        await seedTreatmentRows(PAT_NO, TRT_DT, [
            { trtCd: 110, trtSb: 0, trtPt: 59, trtCnt: 1, dspTrt: '歯科再診料' },
            { trtCd: DRUG_A.trtCd, trtSb: DRUG_A.trtSb, trtPt: 0, dspTrt: DRUG_A.name },
            { trtCd: 601, trtSb: 0, trtPt: 0, dspTrt: 'E2E薬剤乙' },
            { trtCd: 117, trtSb: 6, trtPt: 60, trtCnt: 1, dspTrt: '処方箋料(その他)' },
        ])
        await withDb(async (c) => {
            await c.query('DELETE FROM unpaid WHERE pat_no = $1', [PAT_NO])
            // One 保険 unpaid row for the day: 精算 opens on it and reads that day's 処置.
            await c.query(
                `INSERT INTO unpaid (trt_dt, trt_cnt, pat_no, km_cd, score, claim_amt, discount, tax, rece_amt,
                                     rece_kbn, sflg, att_dr, acc_tm, pat_br, lflg, score_d_1, score_d_9)
                 VALUES ($1::date, 1, $2, 40, 119, 360, 0, 0, -1, 1, 1, 1, now(), 1, 0, 59, 60)`,
                [TRT_DT, PAT_NO],
            )
        })
    })

    test.afterAll(async () => {
        await api?.dispose()
        await purge([N, U], [ROLE_NONE.code, ROLE_USE.code]).catch(() => {})
        await dropTestPatient(PAT_NO).catch(() => {})
        await releaseSharedPage(admin)
    })

    test.describe('N: không có prescriptions.use', () => {
        let page: Page
        test.beforeAll(async () => {
            page = await signIn(admin, N)
        })
        test.afterAll(async () => {
            await page?.close()
        })

        test('PM1: sidebar không có 処方箋; mở thẳng URL 処方 → màn không có quyền', async () => {
            await routeRxScreen(page, false)
            await openEntry(page)
            await expect(page.getByRole('link', { name: '診療入力' }).first()).toBeVisible()
            await expect(page.getByRole('link', { name: '処方箋', exact: true })).toHaveCount(0)

            await page.goto(`/prescriptions/${PAT_NO}?trtDt=${TRT_DT}`, { waitUntil: 'domcontentloaded' })
            await expect(page.getByText(FORBIDDEN)).toBeVisible({ timeout: 30_000 })
            await expect(page.getByText(DRUG_A.name)).toHaveCount(0)
        })

        for (const electronic of [false, true]) {
            test(`PM2: Shift+F5 trên 診療入力 không mở ${electronic ? '処方 (điện tử)' : '処方箋 (giấy)'}`, async () => {
                await routeRxScreen(page, electronic)
                await openEntry(page)
                await page.keyboard.press('Shift+F5')
                await page.waitForTimeout(1_500)
                await expect(page).toHaveURL(new RegExp(`/treatments/${PAT_NO}`))
                await expect(page.locator('[role="dialog"],[role="alertdialog"]')).toHaveCount(0)
                await expect(ryoCells(page).first()).toBeVisible()
            })
        }

        test('PM5: 窓口精算 — bấm nút 「処方せん」 không mở 処方', async () => {
            await routeRxScreen(page, false)
            await openCounterPayment(page)
            await page.getByRole('button', { name: MED_BUTTON, exact: true }).click()
            await page.waitForTimeout(1_500)
            await expect(page).toHaveURL(new RegExp(`/counter-payments/${PAT_NO}`))
            await expect(page.getByText('入金日').first()).toBeVisible()
        })
    })

    test.describe('U: có prescriptions.use, không có .register / .print', () => {
        let page: Page
        test.beforeAll(async () => {
            page = await signIn(admin, U)
        })
        test.afterAll(async () => {
            await page?.close()
        })

        test('PM3: 処方箋 giấy — F5 印刷 / F6 パック登録 / F9 用法登録 bị khoá, F1–F4 / F10 dùng được', async () => {
            await routeRxScreen(page, false)
            await openEntry(page)
            // On 診療入力 the 日常業務 group is open (it holds the current page).
            await expect(page.getByRole('link', { name: '診療入力' }).first()).toBeVisible()
            await expect(page.getByRole('link', { name: '処方箋', exact: true }).first()).toBeVisible()
            await page.keyboard.press('Shift+F5')
            await expect(page).toHaveURL(new RegExp(`/prescriptions/${PAT_NO}\\?trtDt=${TRT_DT}`), { timeout: 30_000 })
            await expect(page.getByText(DRUG_A.name).first()).toBeVisible({ timeout: 30_000 })

            for (const k of ['F5', 'F6', 'F9']) await expect(fkey(page, k), `${k} phải bị khoá`).toBeDisabled()
            for (const k of ['F1', 'F2', 'F3', 'F4', 'F10']) await expect(fkey(page, k), `${k} phải dùng được`).toBeEnabled()

            // A disabled key does nothing from the keyboard either.
            await page.keyboard.press('F9')
            await expect(page.getByRole('dialog')).toHaveCount(0)
        })

        test('PM4: 処方 điện tử — F6 in bị khoá, F9 確定 vẫn dùng được', async () => {
            await routeRxScreen(page, true)
            await openEntry(page)
            await page.keyboard.press('Shift+F5')
            await expect(page).toHaveURL(new RegExp(`/prescriptions/${PAT_NO}\\?trtDt=${TRT_DT}`), { timeout: 30_000 })
            await expect(page.getByRole('tab', { name: '院内処方', exact: true })).toBeVisible({ timeout: 60_000 })

            await expect(fkey(page, 'F6')).toBeDisabled()
            await expect(fkey(page, 'F9')).toBeEnabled()
            await fkey(page, 'F9').click()
            await expect(page).toHaveURL(new RegExp(`/treatments/${PAT_NO}`), { timeout: 30_000 })
        })

        test('PM6: 窓口精算 — bấm nút 「処方せん」 mở 処方箋 của ngày chưa thanh toán', async () => {
            await routeRxScreen(page, false)
            await openCounterPayment(page)
            await page.getByRole('button', { name: MED_BUTTON, exact: true }).click()
            await expect(page).toHaveURL(
                new RegExp(`/prescriptions/${PAT_NO}\\?trtDt=${TRT_DT}&from=counter-payment`),
                { timeout: 30_000 },
            )
            await expect(page.getByText(DRUG_A.name).first()).toBeVisible({ timeout: 30_000 })
        })
    })
})
