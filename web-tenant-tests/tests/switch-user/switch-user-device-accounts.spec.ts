import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test'

import { captureFixedUi } from '../_shared/capture'
import { dbEnabled, withDb } from '../_shared/db'
import { skipWithReason } from '../_shared/step'
import { ADMIN_USER } from '../_shared/test-data'

import { openLogin, submitPassword } from '../totp/totp-helpers'

/**
 * ユーザー切替 (chuyển user trên máy dùng chung) — danh sách theo từng máy lưu ở bảng
 * tenant `device_user` (nhánh feat/switch-user-device-accounts), KHÔNG còn localStorage.
 *
 * FACT bám source (apps/web-tenant/src/features/auth):
 *  - Sau login/switch thành công FE gọi ensureDeviceId() (chưa có thì enroll workstation mới)
 *    rồi POST /api/tenant/auth/device-accounts kèm header X-Ochacom-Device-Id.
 *  - Dialog 「ユーザーを切り替え」 GET danh sách (bỏ chính mình, mỗi user 1 dòng); nút X
 *    「リストから削除」 = DELETE; bấm 1 user ⇒ tải lại, user không còn ⇒ toast
 *    「このユーザーは存在しないため、一覧から削除しました。」 và dòng biến mất.
 *
 * Dữ liệu: spec seed 3 user riêng (dùng lại password_hash của ADMIN_USER). Context trình
 * duyệt mới ⇒ máy chưa có device-id ⇒ app tự enroll 1 workstation; afterAll xoá workstation đó
 * (cascade device_user) cùng các bảng archive *_deleted, và xoá 3 user.
 *
 * Ngân sách login (policy Login = 10/phút/IP): 6 lượt (login ×5, switch ×1).
 */

test.describe.configure({ mode: 'serial' })

const USER_A = { userNo: 9911, email: 'e2e-switch-a@example.test', name: 'E2E 切替 A' }
const USER_B = { userNo: 9912, email: 'e2e-switch-b@example.test', name: 'E2E 切替 B' }
const USER_C = { userNo: 9913, email: 'e2e-switch-c@example.test', name: 'E2E 切替 C' }
const SEEDED = [USER_A, USER_B, USER_C]

const DEVICE_ID_KEY = 'ochacom.device-id'
const ACCOUNT_GONE = 'このユーザーは存在しないため、一覧から削除しました。'

async function deleteSeededUsers(): Promise<void> {
    await withDb(async (c) => {
        const emails = SEEDED.map((u) => u.email)
        const nos = SEEDED.map((u) => u.userNo)
        const { rows } = await c.query<{ id: string }>(
            `SELECT id FROM app_user WHERE email = ANY($1) OR user_no = ANY($2)
             UNION SELECT id FROM app_user_deleted WHERE email = ANY($1) OR user_no = ANY($2)`,
            [emails, nos],
        )
        const ids = rows.map((r) => r.id)
        await c.query('DELETE FROM app_user WHERE id = ANY($1)', [ids])
        await c.query('DELETE FROM app_user_role_deleted WHERE user_id = ANY($1)', [ids])
        await c.query('DELETE FROM user_config_deleted WHERE user_id = ANY($1)', [ids])
        await c.query('DELETE FROM device_user_deleted WHERE user_id = ANY($1)', [ids])
        await c.query('DELETE FROM app_user_deleted WHERE id = ANY($1)', [ids])
    })
}

async function deleteDevice(deviceId: string): Promise<void> {
    await withDb(async (c) => {
        await c.query('DELETE FROM device WHERE id = $1', [deviceId])
        await c.query('DELETE FROM device_user_deleted WHERE device_id = $1', [deviceId])
        await c.query('DELETE FROM device_config_deleted WHERE device_id = $1', [deviceId])
        await c.query('DELETE FROM device_deleted WHERE id = $1', [deviceId])
    })
}

async function deviceUserCount(deviceId: string): Promise<number> {
    const { rows } = await withDb((c) =>
        c.query<{ n: string }>('SELECT count(*) AS n FROM device_user WHERE device_id = $1', [deviceId]),
    )
    return Number(rows[0]!.n)
}

/** Waits for the fire-and-forget POST that records the signed-in user on this workstation. */
function waitForRecord(page: Page) {
    return page.waitForResponse(
        (r) => r.url().endsWith('/api/tenant/auth/device-accounts') && r.request().method() === 'POST',
    )
}

test.describe('ユーザー切替: danh sách theo máy (device_user)', () => {
    let context: BrowserContext
    let page: Page
    let deviceId = ''

    /** Login as `email` with only the session cookie dropped — the workstation id stays. */
    async function loginAs(email: string): Promise<void> {
        await context.clearCookies({ name: 'rt' })
        await openLogin(page)
        const recorded = waitForRecord(page)
        await submitPassword(page, email)
        expect((await recorded).status()).toBe(204)
        await expect(page).not.toHaveURL(/\/login/)
    }

    // The Dialog primitive carries no accessible name, so the dialog is found by its heading.
    const switchDialog = () =>
        page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'ユーザーを切り替え' }) })

    async function openSwitchDialog(): Promise<Locator> {
        await page.getByRole('button', { name: 'ユーザー切替' }).click()
        const dialog = switchDialog()
        await expect(dialog).toBeVisible()
        // The list is refetched on open; the spinner hides the rows until it lands.
        await expect(dialog.getByRole('button', { name: '別のアカウントでログイン' })).toBeVisible()
        return dialog
    }

    const row = (dialog: Locator, user: { email: string }) =>
        dialog.getByRole('listitem').filter({ hasText: user.email })

    test.beforeAll(async ({ browser }) => {
        skipWithReason(!dbEnabled, 'cần DB (TEST_DB=1) để seed user riêng cho ユーザー切替')
        await deleteSeededUsers()
        await withDb(async (c) => {
            const admin = await c.query<{ password_hash: string }>(
                'SELECT password_hash FROM app_user WHERE email = $1',
                [ADMIN_USER.email],
            )
            const role = await c.query<{ id: string }>(`SELECT id FROM app_role WHERE code = 'admin'`)
            for (const u of SEEDED) {
                const ins = await c.query<{ id: string }>(
                    `INSERT INTO app_user (user_no, email, display_name, password_hash)
                     VALUES ($1, $2, $3, $4) RETURNING id`,
                    [u.userNo, u.email, u.name, admin.rows[0]!.password_hash],
                )
                await c.query(
                    'INSERT INTO app_user_role (user_id, role_id, created_at) VALUES ($1, $2, now())',
                    [ins.rows[0]!.id, role.rows[0]!.id],
                )
            }
        })
        context = await browser.newContext({ ignoreHTTPSErrors: true })
        page = await context.newPage()
    })

    test.afterAll(async () => {
        await context?.close()
        if (!dbEnabled) return
        if (deviceId) await deleteDevice(deviceId)
        await deleteSeededUsers()
    })

    test('login nhiều lần trên cùng máy → mỗi user chỉ 1 dòng, không có chính mình', async () => {
        // A and B sign in twice each: the list must still name each of them once.
        for (const user of [USER_A, USER_B, USER_C, USER_A, USER_B]) await loginAs(user.email)

        deviceId = (await page.evaluate((k) => localStorage.getItem(k), DEVICE_ID_KEY)) ?? ''
        expect(deviceId, 'login phải enroll workstation cho trình duyệt mới').toMatch(/^[0-9a-f-]{36}$/)
        expect(await deviceUserCount(deviceId), '1 dòng cho mỗi (máy, user)').toBe(3)

        const dialog = await openSwitchDialog()
        await expect(row(dialog, USER_A)).toHaveCount(1)
        await expect(row(dialog, USER_C)).toHaveCount(1)
        await expect(row(dialog, USER_B), 'không liệt kê chính user đang đăng nhập').toHaveCount(0)
        await expect(dialog.getByRole('listitem')).toHaveCount(2)
        await captureFixedUi(dialog, 'switch-user-device-list')
    })

    test('chuyển sang A qua dialog → danh sách giờ là B, C', async () => {
        const dialog = switchDialog()
        await row(dialog, USER_A).getByRole('button').first().click()
        await dialog.getByRole('textbox', { name: 'パスワード' }).fill(ADMIN_USER.password)
        const recorded = waitForRecord(page)
        await dialog.getByRole('button', { name: '切り替える' }).click()
        expect((await recorded).status()).toBe(204)
        await expect(dialog).toBeHidden()

        const reopened = await openSwitchDialog()
        await expect(row(reopened, USER_B)).toHaveCount(1)
        await expect(row(reopened, USER_C)).toHaveCount(1)
        await expect(row(reopened, USER_A)).toHaveCount(0)
    })

    test('nút X → bỏ C khỏi danh sách của máy (xoá dòng device_user)', async () => {
        const dialog = switchDialog()
        await row(dialog, USER_C).getByRole('button', { name: 'リストから削除' }).click()
        await expect(row(dialog, USER_C)).toHaveCount(0)
        expect(await deviceUserCount(deviceId)).toBe(2)
    })

    test('user bị xoá khi dialog đang mở → bấm vào: báo lỗi và dòng biến mất', async () => {
        const dialog = switchDialog()
        await expect(row(dialog, USER_B)).toHaveCount(1)

        await withDb((c) => c.query('DELETE FROM app_user WHERE email = $1', [USER_B.email]))
        await row(dialog, USER_B).getByRole('button').first().click()

        await expect(page.getByText(ACCOUNT_GONE)).toBeVisible()
        await expect(row(dialog, USER_B)).toHaveCount(0)
        await expect(dialog.getByRole('textbox', { name: 'パスワード' }), 'không sang bước mật khẩu').toHaveCount(0)
        await expect(dialog.getByText('このパソコンに保存されたアカウントはありません。')).toBeVisible()
        await captureFixedUi(page, 'switch-user-account-gone')
    })
})
