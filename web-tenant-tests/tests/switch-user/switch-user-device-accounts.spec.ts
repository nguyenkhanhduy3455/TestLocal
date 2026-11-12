import { expect, test, type BrowserContext, type Page } from '@playwright/test'

import { captureFixedUi } from '../_shared/capture'
import { dbEnabled, withDb } from '../_shared/db'
import { skipWithReason } from '../_shared/step'
import { ADMIN_USER } from '../_shared/test-data'

import { openLogin, submitPassword } from '../totp/totp-helpers'

import {
    S,
    accountRow,
    clearLoginRateLimit,
    closeSwitchDialog,
    deleteDevices,
    deleteUsers,
    deviceUserEmails,
    expectSignedInAs,
    listedEmails,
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
 * ユーザー切替 — danh sách theo máy (bảng tenant `device_user`, nhánh
 * feat/switch-user-device-accounts). Spec TOTP kết hợp nằm ở switch-user-totp.spec.ts.
 *
 * FACT bám source (apps/web-tenant/src/features/auth + BE DeviceAccountQueries):
 *  - Sau login/switch FE gọi ensureDeviceId() (chưa có ⇒ enroll workstation) rồi POST
 *    /api/tenant/auth/device-accounts (header X-Ochacom-Device-Id). 1 dòng / (máy, user).
 *  - GET danh sách: bỏ chính mình; chỉ user còn đăng nhập được (không is_disabled, có email,
 *    có password_hash); last_login_at trong 30 ngày; tối đa 8; mới nhất trước.
 *  - Nút X = DELETE; bấm 1 user ⇒ tải lại, user không còn ⇒ toast + dòng biến mất.
 *  - Xoá user / xoá workstation ⇒ FK cascade xoá dòng device_user.
 *
 * Dữ liệu: seed user riêng 9931–9944 (mật khẩu = ADMIN_USER). Mỗi context mới ⇒ 1 workstation
 * mới; afterAll xoá mọi workstation spec tạo ra + user seed + các bảng archive *_deleted.
 * Ngân sách login: mỗi test xoá bộ đếm rate-limit trước (clearLoginRateLimit).
 */

test.describe.configure({ mode: 'serial' })

const user = (n: number, label: string): SeedUser => ({
    userNo: 9930 + n,
    email: `e2e-switch-${label}@example.test`,
    name: `E2E 切替 ${label.toUpperCase()}`,
})
const A = user(1, 'a')
const B = user(2, 'b')
const C = user(3, 'c')
const D = user(4, 'd')
/** 9 user chỉ dùng cho case "tối đa 8": ghi thẳng device_user, không login. */
const BULK = Array.from({ length: 9 }, (_, i) => user(5 + i, `bulk${i + 1}`))
const SEEDED = [A, B, C, D, ...BULK]

async function setUser(email: string, set: string, params: unknown[] = []): Promise<void> {
    await withDb((c) => c.query(`UPDATE app_user SET ${set} WHERE email = $1`, [email, ...params]))
}

test.describe('ユーザー切替: danh sách theo máy (device_user)', () => {
    let context: BrowserContext
    let page: Page
    let deviceId = ''
    const devices: string[] = []
    let passwordHash = ''

    test.beforeAll(async ({ browser }) => {
        skipWithReason(!dbEnabled, 'cần DB (TEST_DB=1) để seed user riêng cho ユーザー切替')
        await deleteUsers(SEEDED)
        await seedUsers(SEEDED)
        const { rows } = await withDb((c) =>
            c.query<{ password_hash: string }>('SELECT password_hash FROM app_user WHERE email = $1', [
                ADMIN_USER.email,
            ]),
        )
        passwordHash = rows[0]!.password_hash
        context = await browser.newContext({ ignoreHTTPSErrors: true })
        page = await context.newPage()
    })

    test.beforeEach(() => clearLoginRateLimit())

    test.afterAll(async () => {
        // Whatever workstation the browser ended on, even if a test failed before noting it.
        if (page) devices.push(await readDeviceId(page).catch(() => ''))
        await context?.close()
        if (!dbEnabled) return
        await deleteDevices(devices.filter(Boolean))
        await deleteUsers(SEEDED)
    })

    test('máy mới: login lần đầu → enroll workstation, danh sách trống', async () => {
        await loginAs(context, page, A.email)
        deviceId = await readDeviceId(page)
        expect(deviceId, 'login phải enroll workstation cho trình duyệt mới').toMatch(/^[0-9a-f-]{36}$/)
        devices.push(deviceId)
        expect(await deviceUserEmails(deviceId)).toEqual([A.email])

        const dialog = await openSwitchDialog(page)
        await expect(dialog.getByText(S.empty)).toBeVisible()
        await expect(dialog.getByRole('listitem')).toHaveCount(0)
        await captureFixedUi(dialog, 'switch-user-empty')
        await closeSwitchDialog(page)
    })

    test('login nhiều lần → mỗi user 1 dòng, không có chính mình, mới nhất trước', async () => {
        for (const u of [B, C, D, B]) await loginAs(context, page, u.email)

        expect(await deviceUserEmails(deviceId), '1 dòng cho mỗi (máy, user)').toEqual(
            [A, B, C, D].map((u) => u.email).sort(),
        )
        const dialog = await openSwitchDialog(page)
        expect(await listedEmails(dialog), 'B đang đăng nhập bị loại; D → C → A').toEqual([
            D.email,
            C.email,
            A.email,
        ])
        await captureFixedUi(dialog, 'switch-user-device-list')
    })

    test('sai mật khẩu → báo lỗi, vẫn là B; 戻る về danh sách; đúng mật khẩu → chuyển sang A', async () => {
        const dialog = switchDialog(page)
        await pickAndFillPassword(dialog, A, 'wrong-password-123')
        await dialog.getByRole('button', { name: S.submit }).click()
        await expect(dialog.getByRole('alert')).toBeVisible()
        await expect(dialog.getByRole('textbox', { name: S.password }), 'vẫn ở bước mật khẩu').toBeVisible()
        await expectSignedInAs(page, B)

        await dialog.getByRole('button', { name: S.back }).click()
        await expect(accountRow(dialog, A)).toHaveCount(1)

        await pickAndFillPassword(dialog, A)
        const recorded = waitForRecord(page)
        await dialog.getByRole('button', { name: S.submit }).click()
        expect((await recorded).status()).toBe(204)
        await expect(switchDialog(page)).toHaveCount(0)
        await expectSignedInAs(page, A)

        const reopened = await openSwitchDialog(page)
        expect(await listedEmails(reopened)).toEqual([B.email, D.email, C.email])
    })

    test('nút X → bỏ C khỏi máy; mở lại vẫn mất; C login lại → xuất hiện lại', async () => {
        const dialog = switchDialog(page)
        await accountRow(dialog, C).getByRole('button', { name: S.remove }).click()
        await expect(accountRow(dialog, C)).toHaveCount(0)
        expect(await deviceUserEmails(deviceId)).not.toContain(C.email)

        await closeSwitchDialog(page)
        const reopened = await openSwitchDialog(page)
        await expect(accountRow(reopened, C)).toHaveCount(0)
        await closeSwitchDialog(page)

        await loginAs(context, page, C.email)
        expect(await deviceUserEmails(deviceId)).toContain(C.email)
        const asC = await openSwitchDialog(page)
        expect(await listedEmails(asC)).toEqual([A.email, B.email, D.email])
        await closeSwitchDialog(page)
    })

    test('user bị vô hiệu hoá: không hiện; bị vô hiệu hoá khi dialog đang mở → bấm vào báo lỗi', async () => {
        await setUser(B.email, 'is_disabled = true')
        let dialog = await openSwitchDialog(page)
        await expect(accountRow(dialog, B)).toHaveCount(0)
        await closeSwitchDialog(page)

        await setUser(B.email, 'is_disabled = false')
        dialog = await openSwitchDialog(page)
        await expect(accountRow(dialog, B)).toHaveCount(1)

        await setUser(B.email, 'is_disabled = true')
        await accountRow(dialog, B).getByRole('button').first().click()
        await expect(page.getByText(S.accountGone)).toBeVisible()
        await expect(accountRow(dialog, B)).toHaveCount(0)
        await expect(dialog.getByRole('textbox', { name: S.password })).toHaveCount(0)

        await setUser(B.email, 'is_disabled = false')
        await closeSwitchDialog(page)
    })

    test('user chưa kích hoạt (không có mật khẩu) không hiện', async () => {
        await setUser(A.email, 'password_hash = NULL')
        let dialog = await openSwitchDialog(page)
        await expect(accountRow(dialog, A)).toHaveCount(0)
        await closeSwitchDialog(page)

        await setUser(A.email, 'password_hash = $2', [passwordHash])
        dialog = await openSwitchDialog(page)
        await expect(accountRow(dialog, A)).toHaveCount(1)
        await closeSwitchDialog(page)
    })

    test('quá 30 ngày không dùng trên máy này → không hiện', async () => {
        const setLastLogin = (interval: string) =>
            withDb((c) =>
                c.query(
                    `UPDATE device_user SET last_login_at = now() - $3::interval
                     WHERE device_id = $1 AND user_id = (SELECT id FROM app_user WHERE email = $2)`,
                    [deviceId, A.email, interval],
                ),
            )
        await setLastLogin('31 days')
        let dialog = await openSwitchDialog(page)
        await expect(accountRow(dialog, A)).toHaveCount(0)
        await closeSwitchDialog(page)

        await setLastLogin('29 days')
        dialog = await openSwitchDialog(page)
        await expect(accountRow(dialog, A), '29 ngày vẫn trong hạn').toHaveCount(1)
        await closeSwitchDialog(page)
    })

    test('user bị xoá khi dialog đang mở → bấm vào: báo lỗi, dòng biến mất, DB không còn dòng', async () => {
        const dialog = await openSwitchDialog(page)
        await expect(accountRow(dialog, D)).toHaveCount(1)

        await withDb((c) => c.query('DELETE FROM app_user WHERE email = $1', [D.email]))
        await accountRow(dialog, D).getByRole('button').first().click()

        await expect(page.getByText(S.accountGone)).toBeVisible()
        await expect(accountRow(dialog, D)).toHaveCount(0)
        await expect(dialog.getByRole('textbox', { name: S.password }), 'không sang bước mật khẩu').toHaveCount(0)
        expect(await deviceUserEmails(deviceId), 'FK cascade xoá dòng của D').not.toContain(D.email)
        await captureFixedUi(page, 'switch-user-account-gone')
        await closeSwitchDialog(page)
    })

    test('tối đa 8 user, mới nhất trước', async () => {
        // Older than every user who signed in for real, newest bulk first.
        await withDb((c) =>
            c.query(
                `INSERT INTO device_user (device_id, user_id, last_login_at)
                 SELECT $1, u.id, now() - interval '1 day' - (u.user_no || ' minutes')::interval
                 FROM app_user u WHERE u.email = ANY($2)`,
                [deviceId, BULK.map((u) => u.email)],
            ),
        )
        const dialog = await openSwitchDialog(page)
        await expect(dialog.getByRole('listitem')).toHaveCount(8)
        // 9 candidates besides the caller (C): B (signed in today), bulk1..7 (1 day ago), and
        // A (29 days ago since the previous test) — the 9th and oldest, so A is the one cut.
        expect(await listedEmails(dialog)).toEqual([B.email, ...BULK.slice(0, 7).map((u) => u.email)])
        await expect(accountRow(dialog, A), 'người thứ 9 (cũ nhất) bị cắt').toHaveCount(0)
        await closeSwitchDialog(page)

        await withDb((c) =>
            c.query(
                `DELETE FROM device_user WHERE device_id = $1
                 AND user_id IN (SELECT id FROM app_user WHERE email = ANY($2))`,
                [deviceId, BULK.map((u) => u.email)],
            ),
        )
    })

    test('máy khác có danh sách riêng', async ({ browser }) => {
        const other = await browser.newContext({ ignoreHTTPSErrors: true })
        try {
            const otherPage = await other.newPage()
            await loginAs(other, otherPage, A.email)
            const otherDevice = await readDeviceId(otherPage)
            devices.push(otherDevice)
            expect(otherDevice).not.toBe(deviceId)
            expect(await deviceUserEmails(otherDevice)).toEqual([A.email])

            const dialog = await openSwitchDialog(otherPage)
            await expect(dialog.getByText(S.empty), 'B, C của máy 1 không lọt sang máy 2').toBeVisible()
        } finally {
            await other.close()
        }
    })

    test('workstation bị xoá (device-id cũ trong trình duyệt) → login vẫn được ghi vào máy mới', async () => {
        await deleteDevices([deviceId])

        // The first POST names the deleted workstation and is refused (403); the app then
        // forgets that id, enrols a new workstation and records again — that one must land.
        await context.clearCookies({ name: 'rt' })
        await openLogin(page)
        const refused = page.waitForResponse(
            (r) => r.url().endsWith('/api/tenant/auth/device-accounts') && r.status() === 403,
        )
        const recorded = page.waitForResponse(
            (r) => r.url().endsWith('/api/tenant/auth/device-accounts') && r.status() === 204,
        )
        await submitPassword(page, B.email)
        await refused
        await recorded
        await expect(page).not.toHaveURL(/\/login/)
        const reenrolled = await readDeviceId(page)
        devices.push(reenrolled)
        expect(reenrolled, 'device-id cũ bị bỏ, enroll lại').not.toBe(deviceId)
        expect(await deviceUserEmails(reenrolled)).toEqual([B.email])

        const dialog = await openSwitchDialog(page)
        await expect(dialog.getByText(S.empty)).toBeVisible()
        deviceId = reenrolled
    })

    test('別のアカウントでログイン → về màn login', async () => {
        const dialog = switchDialog(page)
        await dialog.getByRole('button', { name: S.loginAnother }).click()
        await expect(switchDialog(page)).toHaveCount(0)
        await expect(page).toHaveURL(/\/login/)
        await expect(page.getByLabel('メールアドレス')).toBeVisible()
    })
})
