/**
 * Helper dùng chung cho các spec ユーザー切替 (danh sách theo máy ở bảng tenant device_user).
 * Chuỗi UI bám apps/web-tenant/src/features/auth/locales/ja.ts (switchUser.*).
 */
import { execSync } from 'node:child_process'

import { expect, type BrowserContext, type Locator, type Page } from '@playwright/test'

import { withDb } from '../_shared/db'
import { ADMIN_USER } from '../_shared/test-data'

import { openLogin, submitPassword } from '../totp/totp-helpers'

const REDIS_CONTAINER = process.env.TEST_REDIS_CONTAINER ?? 'ochacom_cache'
const REDIS_PASS = process.env.TEST_REDIS_PASSWORD ?? 'ochacom_redis_pass'

export const S = {
    trigger: 'ユーザー切替',
    title: 'ユーザーを切り替え',
    empty: 'このパソコンでログインしたアカウントはありません。',
    loginAnother: '別のアカウントでログイン',
    remove: 'リストから削除',
    back: '戻る',
    password: 'パスワード',
    submit: '切り替える',
    accountGone: 'このユーザーは存在しないため、一覧から削除しました。',
    signedInAs: 'ログイン中',
}

export const DEVICE_ID_KEY = 'ochacom.device-id'

export type SeedUser = { userNo: number; email: string; name: string }

/** Policy Login = 10/phút/IP: mỗi test xoá bộ đếm thay vì ngồi chờ. */
export function clearLoginRateLimit(): void {
    const redis = `docker exec -i ${REDIS_CONTAINER} redis-cli -a ${REDIS_PASS} --no-auth-warning`
    execSync(`${redis} --scan --pattern 'rl:*login*' | xargs -r ${redis} DEL`, { stdio: 'pipe' })
}

export async function seedUsers(users: SeedUser[]): Promise<void> {
    await withDb(async (c) => {
        const admin = await c.query<{ password_hash: string }>(
            'SELECT password_hash FROM app_user WHERE email = $1',
            [ADMIN_USER.email],
        )
        const role = await c.query<{ id: string }>(`SELECT id FROM app_role WHERE code = 'admin'`)
        for (const u of users) {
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
}

/** Xoá user seed kèm mọi bảng archive *_deleted mà việc xoá đó sinh ra. */
export async function deleteUsers(users: SeedUser[]): Promise<void> {
    await withDb(async (c) => {
        const emails = users.map((u) => u.email)
        const nos = users.map((u) => u.userNo)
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

/** Xoá workstation (cascade device_user/device_config/agent) kèm các bảng archive. */
export async function deleteDevices(deviceIds: string[]): Promise<void> {
    if (deviceIds.length === 0) return
    await withDb(async (c) => {
        await c.query('DELETE FROM device WHERE id = ANY($1)', [deviceIds])
        await c.query('DELETE FROM device_user_deleted WHERE device_id = ANY($1)', [deviceIds])
        await c.query('DELETE FROM device_config_deleted WHERE device_id = ANY($1)', [deviceIds])
        await c.query('DELETE FROM device_deleted WHERE id = ANY($1)', [deviceIds])
    })
}

export async function deviceUserEmails(deviceId: string): Promise<string[]> {
    const { rows } = await withDb((c) =>
        c.query<{ email: string }>(
            `SELECT u.email FROM device_user du JOIN app_user u ON u.id = du.user_id
             WHERE du.device_id = $1 ORDER BY u.email`,
            [deviceId],
        ),
    )
    return rows.map((r) => r.email)
}

export async function readDeviceId(page: Page): Promise<string> {
    return (await page.evaluate((k) => localStorage.getItem(k), DEVICE_ID_KEY)) ?? ''
}

/** Chờ POST ghi user vào máy (FE gọi kiểu fire-and-forget sau login/switch). */
export function waitForRecord(page: Page) {
    return page.waitForResponse(
        (r) => r.url().endsWith('/api/tenant/auth/device-accounts') && r.request().method() === 'POST',
    )
}

/** Login bằng form, chỉ bỏ cookie phiên `rt` — device-id (localStorage) và cookie td_ giữ nguyên. */
export async function loginAs(context: BrowserContext, page: Page, email: string): Promise<void> {
    await context.clearCookies({ name: 'rt' })
    await openLogin(page)
    const recorded = waitForRecord(page)
    await submitPassword(page, email)
    expect((await recorded).status(), `ghi ${email} vào máy`).toBe(204)
    await expect(page).not.toHaveURL(/\/login/)
}

/** Dialog primitive không có accessible name ⇒ tìm theo heading. */
export function switchDialog(page: Page): Locator {
    return page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: S.title }) })
}

/** Mở dialog từ sidebar, chờ danh sách tải xong (spinner che dòng khi đang tải). */
export async function openSwitchDialog(page: Page): Promise<Locator> {
    const listed = waitForList(page)
    await page.getByRole('button', { name: S.trigger }).click()
    await listed
    const dialog = switchDialog(page)
    await expectListSettled(dialog)
    return dialog
}

/** GET danh sách (dialog tải lại khi mở và khi bấm 1 user). */
export function waitForList(page: Page) {
    return page.waitForResponse(
        (r) => r.url().endsWith('/api/tenant/auth/device-accounts') && r.request().method() === 'GET',
    )
}

/** Spinner che danh sách khi đang tải: chờ tới khi có dòng hoặc thông báo trống. */
export async function expectListSettled(dialog: Locator): Promise<void> {
    await expect(dialog.getByRole('listitem').first().or(dialog.getByText(S.empty))).toBeVisible()
}

/**
 * Đóng dialog để lần mở sau tải lại danh sách. Dialog primitive là non-modal (ESC không
 * đóng); bấm vào backdrop (fixed inset-0) ở góc trang là cách đóng của nó.
 */
export async function closeSwitchDialog(page: Page): Promise<void> {
    await page.mouse.click(5, 5)
    await expect(switchDialog(page)).toHaveCount(0)
}

export function accountRow(dialog: Locator, user: { email: string }): Locator {
    return dialog.getByRole('listitem').filter({ hasText: user.email })
}

export async function listedEmails(dialog: Locator): Promise<string[]> {
    const texts = await dialog.getByRole('listitem').allInnerTexts()
    return texts.map((t) => t.match(/\S+@\S+/)?.[0] ?? t)
}

/** Bấm 1 dòng trong danh sách và nhập mật khẩu (chưa bấm 切り替える). */
export async function pickAndFillPassword(dialog: Locator, user: SeedUser, password = ADMIN_USER.password) {
    await accountRow(dialog, user).getByRole('button').first().click()
    await dialog.getByRole('textbox', { name: S.password }).fill(password)
}

/** Tên user đang đăng nhập ở khung 「ログイン中」 cuối sidebar. */
export async function expectSignedInAs(page: Page, user: SeedUser): Promise<void> {
    await expect(page.getByText(S.signedInAs).locator('..')).toContainText(user.email)
}
