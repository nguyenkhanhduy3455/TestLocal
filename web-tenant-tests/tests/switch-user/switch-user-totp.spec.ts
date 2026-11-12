import { expect, test, type BrowserContext, type Page } from '@playwright/test'

import { captureFixedUi } from '../_shared/capture'
import { dbEnabled, withDb } from '../_shared/db'
import { skipWithReason } from '../_shared/step'

import {
    T,
    enableTotpFromProfile,
    fillCode,
    flushConfigCache,
    nextCode,
    openLogin,
    readRecoveryCodes,
    readSecret,
    submitPassword,
    type TotpState,
} from '../totp/totp-helpers'

import {
    S,
    accountRow,
    clearLoginRateLimit,
    deleteDevices,
    deleteUsers,
    deviceUserEmails,
    expectSignedInAs,
    loginAs,
    openSwitchDialog,
    pickAndFillPassword,
    readDeviceId,
    seedUsers,
    switchDialog,
    waitForRecord,
    type SeedUser,
} from './switch-user-shared'

/**
 * ユーザー切替 × 二段階認証 (TOTP) — dialog chuyển user khi tài khoản đích có / bắt buộc TOTP.
 *
 * FACT bám source:
 *  - BE TenantSwitchHandler: user đích có TOTP ⇒ trả challenge, KHÔNG phát phiên, phiên hiện
 *    tại giữ nguyên; phiên cũ chỉ bị thu hồi khi bước mã thành công (TenantTotpSignIn).
 *  - FE switch-password-form: challenge ⇒ TotpLoginChallenge ngay trong dialog (noticeInline:
 *    thông báo 「医院の設定で必須になりました。」 nằm trong dialog, không bật modal thứ 2).
 *    戻る ⇒ về bước mật khẩu. Đăng nhập xong (adoptSwitchedSession) mới ghi user vào máy.
 *  - 「このブラウザでは省略」 (mặc định bật) ⇒ cookie td_ ⇒ lần sau bỏ qua bước mã.
 *
 * Dữ liệu: seed P (không TOTP), T (bật TOTP trong spec), N (chưa có TOTP, dùng cho case bắt
 * buộc) — 9951–9953. Case bắt buộc sửa tenant_config `sec` ⇒ chạy spec này MỘT MÌNH (giống
 * totp.spec.ts); afterAll trả `sec` về như cũ + xoá cache config Redis, xoá workstation và user.
 */

test.describe.configure({ mode: 'serial' })

const P: SeedUser = { userNo: 9951, email: 'e2e-switch-totp-p@example.test', name: 'E2E 切替 P' }
const TU: SeedUser = { userNo: 9952, email: 'e2e-switch-totp-t@example.test', name: 'E2E 切替 TOTP' }
const N: SeedUser = { userNo: 9953, email: 'e2e-switch-totp-n@example.test', name: 'E2E 切替 N' }
const SEEDED = [P, TU, N]

const REQUIRED_INLINE = '医院の設定で必須になりました。'

let secOriginal: unknown = undefined

async function setForceTotp(on: boolean): Promise<void> {
    await withDb((c) =>
        c.query(
            `INSERT INTO tenant_config (namespace, value) VALUES ('sec', $1)
             ON CONFLICT (namespace) DO UPDATE SET value = EXCLUDED.value`,
            [{ forceTotp: on }],
        ),
    )
    flushConfigCache()
}

async function restoreSecConfig(): Promise<void> {
    await withDb(async (c) => {
        if (secOriginal === undefined) await c.query(`DELETE FROM tenant_config WHERE namespace = 'sec'`)
        else await c.query(`UPDATE tenant_config SET value = $1 WHERE namespace = 'sec'`, [secOriginal])
        await c.query(`DELETE FROM tenant_config_deleted WHERE namespace = 'sec'`)
    })
    flushConfigCache()
}

test.describe('ユーザー切替 × 二段階認証', () => {
    let context: BrowserContext
    let page: Page
    let deviceId = ''
    let totp: TotpState = { secret: '', lastStep: 0 }
    let recovery: string[] = []

    /** Chọn user, nhập mật khẩu, bấm 切り替える — dừng ở bước kế tiếp (mã / thông báo / xong). */
    async function submitSwitch(user: SeedUser) {
        const dialog = await openSwitchDialog(page)
        await pickAndFillPassword(dialog, user)
        await dialog.getByRole('button', { name: S.submit }).click()
        return dialog
    }

    /** Chuyển sang user không có TOTP (khi không bắt buộc): xong ngay, có ghi vào máy. */
    async function switchDirect(user: SeedUser) {
        const recorded = waitForRecord(page)
        await submitSwitch(user)
        expect((await recorded).status()).toBe(204)
        await expect(switchDialog(page)).toHaveCount(0)
        await expectSignedInAs(page, user)
    }

    test.beforeAll(async ({ browser }) => {
        skipWithReason(!dbEnabled, 'cần DB (TEST_DB=1) để seed user riêng cho ユーザー切替 × TOTP')
        await deleteUsers(SEEDED)
        await seedUsers(SEEDED)
        const sec = await withDb((c) =>
            c.query<{ value: unknown }>(`SELECT value FROM tenant_config WHERE namespace = 'sec'`),
        )
        secOriginal = sec.rows[0]?.value
        await setForceTotp(false)
        context = await browser.newContext({ ignoreHTTPSErrors: true })
        page = await context.newPage()
    })

    test.beforeEach(() => clearLoginRateLimit())

    test.afterAll(async () => {
        // Whatever workstation the browser ended on, even if a test failed before noting it.
        if (page) deviceId = (await readDeviceId(page).catch(() => '')) || deviceId
        await context?.close()
        if (!dbEnabled) return
        await restoreSecConfig()
        if (deviceId) await deleteDevices([deviceId])
        await deleteUsers(SEEDED)
    })

    test('chuẩn bị: N, T login trên máy; T bật TOTP; cuối cùng đăng nhập bằng P', async () => {
        await loginAs(context, page, N.email)
        deviceId = await readDeviceId(page)
        await loginAs(context, page, TU.email)
        ;({ totp, recoveryCodes: recovery } = await enableTotpFromProfile(page))
        await loginAs(context, page, P.email)
        expect(await deviceUserEmails(deviceId)).toEqual([N.email, P.email, TU.email].sort())
    })

    test('chuyển sang user có TOTP → bước mã trong dialog; 戻る → vẫn là P (phiên không đổi)', async () => {
        const dialog = await submitSwitch(TU)
        await expect(dialog.getByRole('heading', { name: T.name })).toBeVisible()
        await expect(dialog.getByRole('group', { name: T.codeLabel })).toBeVisible()
        await captureFixedUi(dialog, 'switch-user-totp-code-step')
        await expectSignedInAs(page, P)

        await dialog.getByRole('button', { name: S.back }).click()
        await expect(dialog.getByRole('textbox', { name: S.password }), 'về bước mật khẩu').toBeVisible()

        // The session the browser holds is still P's: a reload signs P back in.
        await page.reload()
        await expectSignedInAs(page, P)
    })

    test('mã sai → báo lỗi, vẫn là P; mã đúng (không ghi nhớ) → chuyển sang T và ghi vào máy', async () => {
        const dialog = await submitSwitch(TU)
        // Not 000000: demo1 carries a TEMP commit (125c6baa1) accepting 000000 in Development.
        await fillCode(dialog, '111111')
        await dialog.getByRole('button', { name: T.submitCode, exact: true }).click()
        await expect(dialog.getByRole('alert')).toBeVisible()
        await expectSignedInAs(page, P)

        await dialog.getByLabel(T.rememberDevice).uncheck()
        await fillCode(dialog, await nextCode(page, totp))
        const recorded = waitForRecord(page)
        await dialog.getByRole('button', { name: T.submitCode, exact: true }).click()
        expect((await recorded).status()).toBe(204)
        await expect(switchDialog(page)).toHaveCount(0)
        await expectSignedInAs(page, TU)

        const list = await openSwitchDialog(page)
        await expect(accountRow(list, P)).toHaveCount(1)
        await expect(accountRow(list, TU), 'không liệt kê chính mình').toHaveCount(0)
        await page.mouse.click(5, 5)
    })

    test('không ghi nhớ ⇒ lần sau vẫn hỏi mã; dùng リカバリーコード + ghi nhớ → chuyển sang T', async () => {
        await switchDirect(P)

        const dialog = await submitSwitch(TU)
        await expect(dialog.getByRole('group', { name: T.codeLabel }), 'lần trước bỏ ghi nhớ').toBeVisible()
        await dialog.getByRole('button', { name: T.useRecovery }).click()
        await dialog.getByRole('textbox', { name: T.recoveryLabel }).fill(recovery[0]!)
        await expect(dialog.getByLabel(T.rememberDevice)).toBeChecked()
        const recorded = waitForRecord(page)
        await dialog.getByRole('button', { name: T.submitCode, exact: true }).click()
        expect((await recorded).status()).toBe(204)
        await expectSignedInAs(page, TU)
    })

    test('trình duyệt đã ghi nhớ cho T → chuyển P → T không hỏi mã', async () => {
        await switchDirect(P)
        await switchDirect(TU)
    })

    test('login thường có bước mã TOTP cũng ghi user vào máy', async () => {
        await withDb((c) =>
            c.query(
                `DELETE FROM device_user WHERE device_id = $1
                 AND user_id = (SELECT id FROM app_user WHERE email = $2)`,
                [deviceId, TU.email],
            ),
        )
        // Every cookie, the remembered-browser one too, so the code step comes back.
        await context.clearCookies()
        await openLogin(page)
        await submitPassword(page, TU.email)
        await expect(page.getByRole('heading', { name: T.name })).toBeVisible()
        await fillCode(page, await nextCode(page, totp))
        const recorded = waitForRecord(page)
        await page.getByRole('button', { name: T.submitCode, exact: true }).click()
        expect((await recorded).status()).toBe(204)
        await expect(page).not.toHaveURL(/\/login/)
        expect(await deviceUserEmails(deviceId)).toContain(TU.email)
    })

    test('bắt buộc TOTP: chuyển sang N (chưa có) → thông báo ngay trong dialog; 戻る → vẫn là T', async () => {
        await setForceTotp(true)
        const dialog = await submitSwitch(N)
        await expect(dialog.getByText(REQUIRED_INLINE)).toBeVisible()
        await expect(
            page.getByRole('heading', { name: T.requiredTitle }),
            'trong dialog chuyển user thì không bật modal thông báo thứ 2',
        ).toHaveCount(0)
        await captureFixedUi(dialog, 'switch-user-totp-required-inline')

        await dialog.getByRole('button', { name: S.back }).click()
        await expect(dialog.getByRole('textbox', { name: S.password })).toBeVisible()
        await expectSignedInAs(page, TU)
        await page.mouse.click(5, 5)
    })

    test('bắt buộc TOTP: thiết lập ngay trong dialog → QR → mã → リカバリーコード → chuyển sang N', async () => {
        const dialog = await submitSwitch(N)
        await dialog.getByRole('button', { name: T.requiredOk, exact: true }).click()

        const nTotp: TotpState = { secret: await readSecret(dialog), lastStep: 0 }
        await captureFixedUi(dialog, 'switch-user-totp-setup')
        await fillCode(dialog, await nextCode(page, nTotp))
        await dialog.getByRole('button', { name: T.confirmSetup, exact: true }).click()

        await readRecoveryCodes(dialog)
        await dialog.getByLabel(T.saved).click()
        const recorded = waitForRecord(page)
        await dialog.getByRole('button', { name: T.continue }).click()
        expect((await recorded).status()).toBe(204)
        await expect(switchDialog(page)).toHaveCount(0)
        await expectSignedInAs(page, N)

        const { rows } = await withDb((c) =>
            c.query<{ totp_enabled_at: Date | null }>('SELECT totp_enabled_at FROM app_user WHERE email = $1', [
                N.email,
            ]),
        )
        expect(rows[0]!.totp_enabled_at, 'N đã bật TOTP qua luồng thiết lập').not.toBeNull()
        expect(await deviceUserEmails(deviceId)).toEqual([N.email, P.email, TU.email].sort())
    })

    test('bắt buộc TOTP: chuyển sang P (chưa có TOTP) cũng phải thiết lập', async () => {
        const dialog = await submitSwitch(P)
        await expect(dialog.getByText(REQUIRED_INLINE)).toBeVisible()
        await dialog.getByRole('button', { name: S.back }).click()
        await expectSignedInAs(page, N)
    })
})
