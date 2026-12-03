import { execSync } from 'node:child_process'

import { type APIResponse, type Page } from '@playwright/test'

import { dbEnabled, deleteTestPatient, seedTestPatient, withDb } from '../_shared/db'
import { expect, releaseSharedPage, test } from '../_shared/session'
import { skipWithReason } from '../_shared/step'

/**
 * 予約 (feat/yoyaku-list) khi NHIỀU NGƯỜI thao tác cùng lúc — WinForm là 1 người 1 máy, web thì nhiều người chung tenant.
 * Mỗi TC khẳng định hành vi ĐÚNG; TC đỏ = lỗi xung đột có thật.
 *
 * Bản sửa ec1ef028d (2026-12-03): 予約登録 F9 xếp hàng trên advisory lock của tenant + gửi lại `updatedAt` của 予約 đã
 * mở (lệch ⇒ E00100); 治療予定登録 F9 gửi lại `expected` = master lúc mở dialog (lệch ⇒ E00100).
 * Bản sửa 01cacae39 + 820ee24f6: 窓口精算 次回予約 (RegisterAppointmentHandler) lấy cùng lock và chạy READ COMMITTED
 * (snapshot Serializable chốt TRƯỚC lúc chờ lock ⇒ vẫn đặt trùng, TC-7); 治療予定 bị từ chối thì xoá cache (TC-8);
 * イベント情報 gửi lại `expected` (TC-9).
 * TC-3 (F8 xoá theo khung trên form) là WINFORM-BUG port nguyên, GIỮ theo quyết định 2026-12-03 ⇒ `test.fail`.
 *
 * Gọi thẳng API bằng header auth bóc từ request của app (accessToken chỉ ở RAM), như
 * cross-cutting/tenant-audit-actions-coverage.spec.ts. Hai "người dùng" = hai request song song.
 *
 * ĐỒNG BỘ RACE (không dựa vào may rủi): một kết nối DB của test giữ `LOCK TABLE <t> IN SHARE MODE`. SHARE không
 * chặn SELECT (bước đếm/kiểm tra vẫn chạy) nhưng chặn INSERT/DELETE ⇒ thiếu khoá thì cả hai request cùng qua bước kiểm
 * tra rồi kẹt ở lệnh ghi; có khoá thì request thứ hai kẹt ở pg_advisory_xact_lock. Thấy đủ số request chờ lock (bảng
 * hoặc advisory) trong pg_stat_activity thì nhả lock.
 *
 * GHI: bệnh nhân 990241 / 990242, 予約 Chair 1 ở một ngày mở cửa 14 tháng sau (ngày không có 予約 nào); master
 * chiryo được khôi phục qua API (để invalidate cache Redis) + dọn chiryo_deleted / yoyaku_deleted phát sinh; event_inf
 * của ngày test (+ _deleted) xoá cứng; TC-8 ghi cache Redis qua `docker exec ochacom_cache redis-cli`.
 *   TEST_DB=1 npx playwright test tests/appointments/appointment-concurrency.spec.ts --retries=0
 */

test.describe.configure({ mode: 'serial', timeout: 180_000 })

skipWithReason(!dbEnabled, 'Cần TEST_DB=1 để seed bệnh nhân / đọc yoyaku')

const PAT_A = 990241
const PAT_B = 990242
const NM_A = 'E2E　並行Ａ'
const NM_B = 'E2E　並行Ｂ'
const MONTHS_AHEAD = 14
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const
const REDIS = `docker exec -i ${process.env.TEST_REDIS_CONTAINER ?? 'ochacom_cache'} redis-cli -a ${
    process.env.TEST_REDIS_PASSWORD ?? 'ochacom_redis_pass'
} --no-auth-warning`
const redis = (args: string, input?: string) =>
    execSync(`${REDIS} ${args}`, { input, stdio: ['pipe', 'pipe', 'pipe'] }).toString().trim()
/** Khoá cache Redis của master 治療予定 (GetChiryoHandler): tenant:{id}:cache:chiryo. */
const chiryoCacheKey = () => redis(`--scan --pattern 'tenant:*:cache:chiryo'`).split('\n').filter(Boolean)

type Outcome = { code: string | null; param: string | null }
type Key = { stDt: string; edDt: string; chair: number }
/** 予約 như 予約明細 trả về khi "mở" — khoá + version. */
type Opened = Key & { updatedAt: string }
type ScheduleReservation = Opened & { patNo: number }
type YoyakuRow = { pat_no: number; st: string; ed: string; tplan: string; oqs_req_dt: string | null }
type Tplan = { tplan: string; color: number }

const pad2 = (n: number) => String(n).padStart(2, '0')
const minutesOf = (t: string) => {
    const [h = 0, m = 0] = t.split(':').map(Number)
    return h * 60 + m
}
const hhmm = (min: number) => `${pad2(Math.floor(min / 60))}:${pad2(min % 60)}`

test.describe('予約 — xung đột khi nhiều người thao tác cùng lúc', () => {
    let page: Page
    let headers: Record<string, string> = {}
    let day = ''
    /** Phút (JST) đầu buổi sáng + 15, khung test chạy từ s tới s + 180. */
    let s = 0
    let originalTplans: Tplan[] | null = null
    const startedAt = new Date()

    const at = (min: number) => `${day}T${hhmm(min)}:00+09:00`
    const key = (st: number, ed: number): Key => ({ stDt: at(st), edDt: at(ed), chair: 1 })

    const unwrap = async <T>(res: APIResponse, what: string): Promise<T> => {
        const text = await res.text()
        expect(res.status(), `${what}: ${text.slice(0, 300)}`).toBe(200)
        return JSON.parse(text).data as T
    }
    /** Outcome: API bỏ field null khỏi JSON ⇒ chuẩn hoá về null. */
    const outcome = async (res: APIResponse, what: string): Promise<Outcome> => {
        const o = await unwrap<Partial<Outcome>>(res, what)
        return { code: o.code ?? null, param: o.param ?? null }
    }
    /** Một người "mở" 予約 của `patNo` bắt đầu lúc `stMin` trên 予約明細: lấy khoá + updatedAt từ lưới. */
    const opened = async (patNo: number, stMin: number): Promise<Opened> => {
        const schedule = await unwrap<{ reservations: ScheduleReservation[] }>(
            await page.request.get(`/api/tenant/appointment/schedule?date=${day}`, { headers }),
            'GET 予約明細',
        )
        const want = new Date(at(stMin)).getTime()
        const r = schedule.reservations.find((x) => x.patNo === patNo && new Date(x.stDt).getTime() === want)
        expect(r, `không thấy 予約 của ${patNo} lúc ${hhmm(stMin)} trên 予約明細`).toBeTruthy()
        return { stDt: r!.stDt, edDt: r!.edDt, chair: r!.chair, updatedAt: r!.updatedAt }
    }
    const save = (body: {
        original: Opened | null
        at: Key
        patNo: number
        patNm: string
        tplan?: string
    }) =>
        page.request.post('/api/tenant/appointment/schedule', {
            headers,
            data: {
                original: body.original,
                stDt: body.at.stDt,
                edDt: body.at.edDt,
                chair: body.at.chair,
                patNoText: String(body.patNo),
                patNm: body.patNm,
                userNo: null,
                tplan: body.tplan ?? '',
            },
        })
    const saveOk = async (body: Parameters<typeof save>[0], what: string) => {
        const out = await outcome(await save(body), what)
        expect(out.code, `${what} phải lưu được`).toBeNull()
    }
    const remove = (k: Key) => page.request.post('/api/tenant/appointment/schedule/delete', { headers, data: k })
    /** 窓口精算 次回予約 (RegisterAppointmentHandler, POST /tenant/appointment): đường ghi yoyaku thứ hai. */
    const nextAppointment = (at: Key, patNo: number, patNm: string) =>
        page.request.post('/api/tenant/appointment', {
            headers,
            data: {
                stDt: at.stDt,
                edDt: at.edDt,
                chair: at.chair,
                patNo,
                patNm,
                userNo: 0,
                userCl: 0,
                tplan: '',
                color: 1,
                resKbn: 0,
                resSts: 10,
                original: null,
            },
        })
    type EventInfo = { kyusin: boolean; bikou: string; drYotei: string }
    const getEvent = async () =>
        unwrap<EventInfo>(await page.request.get(`/api/tenant/appointment/event?date=${day}`, { headers }), 'GET イベント情報')
    const putEvent = (info: EventInfo, expected: EventInfo) =>
        page.request.put('/api/tenant/appointment/event', { headers, data: { date: day, ...info, expected } })
    const getChiryo = async () =>
        unwrap<Tplan[]>(await page.request.get('/api/tenant/master/chiryo', { headers }), 'GET 治療予定').then((l) =>
            l.map((x) => ({ tplan: x.tplan, color: x.color })),
        )
    const putTplans = (entries: Tplan[], expected: Tplan[]) =>
        page.request.put('/api/tenant/appointment/tplans', { headers, data: { entries, expected } })

    const rows = () =>
        withDb(async (c) =>
            (
                await c.query<YoyakuRow>(
                    `SELECT pat_no, to_char(st_dt AT TIME ZONE 'Asia/Tokyo', 'HH24:MI') AS st,
                            to_char(ed_dt AT TIME ZONE 'Asia/Tokyo', 'HH24:MI') AS ed, tplan, oqs_req_dt::text
                       FROM yoyaku
                      WHERE chair = 1 AND st_dt >= $1::timestamp AT TIME ZONE 'Asia/Tokyo'
                        AND st_dt < ($1::timestamp + interval '1 day') AT TIME ZONE 'Asia/Tokyo'
                      ORDER BY st_dt, pat_no`,
                    [day],
                )
            ).rows,
        )
    const clearDay = () =>
        withDb(async (c) => {
            for (const t of ['yoyaku', 'yoyaku_deleted']) {
                await c.query(
                    `DELETE FROM ${t} WHERE pat_no = ANY($1)
                        AND st_dt >= $2::timestamp AT TIME ZONE 'Asia/Tokyo'
                        AND st_dt < ($2::timestamp + interval '1 day') AT TIME ZONE 'Asia/Tokyo'`,
                    [[PAT_A, PAT_B], day],
                )
            }
        })
    const tplanMaster = () =>
        withDb(async (c) => (await c.query<Tplan>('SELECT tplan, color FROM chiryo ORDER BY sort')).rows)

    /**
     * Giữ SHARE lock trên `table`, bắn `fire()`, chờ tới khi `waiters` request kẹt ở lock rồi nhả.
     * Trả về số request đã thấy kẹt (nhỏ hơn `waiters` ⇒ có request không tới được bước ghi).
     */
    const raceOn = async <T>(table: string, waiters: number, fire: () => Promise<T>) =>
        withDb(async (lock) => {
            await lock.query('BEGIN')
            await lock.query(`LOCK TABLE ${table} IN SHARE MODE`)
            const pending = fire()
            let seen = 0
            try {
                await expect
                    .poll(
                        async () =>
                            (seen = await withDb(async (c) =>
                                Number(
                                    (
                                        await c.query(
                                            `SELECT count(*) AS n FROM pg_stat_activity
                                              WHERE wait_event_type = 'Lock' AND pid <> pg_backend_pid()
                                                AND (query ILIKE '%' || $1 || '%' OR wait_event = 'advisory')`,
                                            [table],
                                        )
                                    ).rows[0].n,
                                ),
                            )),
                        { timeout: 20_000 },
                    )
                    .toBeGreaterThanOrEqual(waiters)
            } catch {
                // Nhả lock dù không đủ người chờ; TC tự đánh giá qua `seen`.
            } finally {
                await lock.query('ROLLBACK')
            }
            return { results: await pending, seen }
        })

    test.beforeAll(async ({ authedPage }) => {
        page = authedPage
        page.on('request', (req) => {
            if (!req.url().includes('/tenant/')) return
            const h = req.headers()
            if (!h['authorization']) return
            headers = Object.fromEntries(
                Object.entries(h).filter(([k]) => k === 'authorization' || k.startsWith('x-') || k === 'accept'),
            )
        })

        await seedTestPatient({ patNo: PAT_A, patNm: NM_A })
        await seedTestPatient({ patNo: PAT_B, patNm: NM_B })

        const now = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo' }).format(new Date())
        const [ny = 0, nm = 0] = now.split('-').map(Number)
        const idx = ny * 12 + (nm - 1) + MONTHS_AHEAD
        const ty = Math.floor(idx / 12)
        const tm = (idx % 12) + 1
        await withDb(async (c) => {
            const iin = (await c.query('SELECT * FROM mst_iin_1 WHERE key_id = 1')).rows[0]
            for (let d = 1; d <= 28 && !day; d++) {
                const wd = WEEKDAYS[new Date(Date.UTC(ty, tm - 1, d)).getUTCDay()]!
                const st = iin[`${wd}_st_tm`] as string | null
                const ed = iin[`${wd}_ed_tm`] as string | null
                const start = Math.ceil(minutesOf(st ?? '0:0') / 15) * 15 + 15
                if (Number(iin[wd] ?? 0) === 1 || !st || !ed || minutesOf(ed) - start < 180) continue
                const date = `${ty}-${pad2(tm)}-${pad2(d)}`
                if ((await c.query('SELECT 1 FROM event_inf WHERE event_dt = $1 AND kyusin_flg = 1', [date])).rowCount)
                    continue
                const busy = await c.query(
                    `SELECT 1 FROM yoyaku WHERE st_dt >= $1::timestamp AT TIME ZONE 'Asia/Tokyo'
                        AND st_dt < ($1::timestamp + interval '1 day') AT TIME ZONE 'Asia/Tokyo'`,
                    [date],
                )
                if (busy.rowCount) continue
                // TC-9 ghi イベント情報 của ngày này rồi xoá cứng: chỉ chọn ngày chưa có dòng event_inf nào.
                if ((await c.query('SELECT 1 FROM event_inf WHERE event_dt = $1', [date])).rowCount) continue
                day = date
                s = start
            }
        })
        if (!day) throw new Error('không tìm được ngày mở cửa trống 予約')
        await clearDay()
        originalTplans = await tplanMaster()

        await page.goto('/appointments', { waitUntil: 'domcontentloaded' })
        await expect
            .poll(() => (headers['authorization'] ? 'ok' : 'chưa'), {
                timeout: 60_000,
                message: 'không bóc được header auth từ request /tenant/…',
            })
            .toBe('ok')
    })

    test.afterAll(async () => {
        if (headers['authorization'] && originalTplans) {
            await putTplans(originalTplans, await tplanMaster()).catch(() => {})
        }
        await withDb((c) => c.query('DELETE FROM chiryo_deleted WHERE deleted_at >= $1', [startedAt])).catch(() => {})
        if (day) await clearDay().catch(() => {})
        if (day) {
            await withDb(async (c) => {
                for (const t of ['event_inf', 'event_inf_deleted'])
                    await c.query(`DELETE FROM ${t} WHERE event_dt = $1`, [day])
            }).catch(() => {})
        }
        try {
            for (const k of chiryoCacheKey()) redis(`DEL ${k}`)
        } catch {
            // Redis không chạy ⇒ không có cache cũ để xoá.
        }
        await releaseSharedPage(page)
        await deleteTestPatient(PAT_A).catch(() => {})
        await deleteTestPatient(PAT_B).catch(() => {})
    })

    test('TC-0 (đối chứng) — tuần tự: người sau đặt chồng giờ bị E00008', async () => {
        await clearDay()
        await saveOk({ original: null, at: key(s, s + 30), patNo: PAT_A, patNm: NM_A }, 'A đặt')
        const out = await outcome(
            await save({ original: null, at: key(s + 15, s + 45), patNo: PAT_B, patNm: NM_B }),
            'B đặt chồng',
        )
        expect(out.code).toBe('E00008')
        expect(await rows()).toHaveLength(1)
    })

    test('TC-1 — hai người cùng lúc đặt chồng giờ (khác khung) trên cùng Chair: chỉ 1 người được lưu', async () => {
        await clearDay()
        const { results, seen } = await raceOn('yoyaku', 2, () =>
            Promise.all([
                save({ original: null, at: key(s, s + 30), patNo: PAT_A, patNm: NM_A }),
                save({ original: null, at: key(s + 15, s + 45), patNo: PAT_B, patNm: NM_B }),
            ]),
        )
        const outs = await Promise.all(results.map((r, i) => outcome(r, `request ${i}`)))
        const saved = await rows()
        console.log('TC-1 outcomes', outs, 'kẹt lock:', seen, 'rows:', saved)
        expect(saved, 'double booking: cả hai 予約 chồng giờ đều được lưu').toHaveLength(1)
        expect(outs.map((o) => o.code).sort()).toEqual(['E00008', null].sort())
    })

    test('TC-1b — hai người cùng lúc đặt ĐÚNG cùng khung: người thua phải thấy E00008 (không phải E99999)', async () => {
        await clearDay()
        const { results, seen } = await raceOn('yoyaku', 2, () =>
            Promise.all([
                save({ original: null, at: key(s, s + 30), patNo: PAT_A, patNm: NM_A }),
                save({ original: null, at: key(s, s + 30), patNo: PAT_B, patNm: NM_B }),
            ]),
        )
        const outs = await Promise.all(results.map((r, i) => outcome(r, `request ${i}`)))
        console.log('TC-1b outcomes', outs, 'kẹt lock:', seen, 'rows:', await rows())
        expect(await rows()).toHaveLength(1)
        expect(outs.map((o) => o.code), 'người thua nhận thông báo gì').toContain('E00008')
    })

    test('TC-2 — sửa 予約 theo khoá cũ khi khung đó đã là 予約 của bệnh nhân KHÁC: bị từ chối, không ghi đè', async () => {
        await clearDay()
        const k = key(s + 60, s + 90)
        await saveOk({ original: null, at: k, patNo: PAT_A, patNm: NM_A }, 'tạo X')
        // A mở 予約 X (bệnh nhân A) ở khung k.
        const seenByA = await opened(PAT_A, s + 60)
        // Trong lúc đó C dời X đi, B đặt bệnh nhân B vào đúng khung k.
        await saveOk({ original: await opened(PAT_A, s + 60), at: key(s + 150, s + 180), patNo: PAT_A, patNm: NM_A }, 'C dời X')
        await saveOk({ original: null, at: k, patNo: PAT_B, patNm: NM_B, tplan: 'B本人' }, 'B đặt vào k')
        // A (màn hình cũ) đổi giờ X sang khung trống rồi F9.
        const out = await outcome(
            await save({ original: seenByA, at: key(s + 105, s + 135), patNo: PAT_A, patNm: NM_A, tplan: 'A変更' }),
            'A sửa theo khoá cũ',
        )
        const saved = await rows()
        console.log('TC-2 outcome', out, 'rows:', saved)
        expect(
            saved.find((r) => r.pat_no === PAT_B && r.st === hhmm(s + 60)),
            '予約 của bệnh nhân B ở khung k bị ghi đè/dời mất',
        ).toBeTruthy()
        expect(out.code).toBe('E00100')
        expect(out.param).toContain('他の端末で予約が変更されています')
    })

    test('TC-2b — hai người cùng sửa một 予約: người lưu sau không được âm thầm đè thay đổi của người trước', async () => {
        await clearDay()
        const k = key(s, s + 30)
        await saveOk({ original: null, at: k, patNo: PAT_A, patNm: NM_A, tplan: '初回' }, 'tạo Y')
        // Cả A và B cùng mở Y. B lưu trước.
        const seenByA = await opened(PAT_A, s)
        await saveOk({ original: await opened(PAT_A, s), at: k, patNo: PAT_A, patNm: NM_A, tplan: 'B入力' }, 'B sửa')
        const out = await outcome(
            await save({ original: seenByA, at: k, patNo: PAT_A, patNm: NM_A, tplan: 'A入力' }),
            'A sửa (dữ liệu cũ)',
        )
        const saved = await rows()
        console.log('TC-2b outcome', out, 'rows:', saved)
        expect(out.code, 'A lưu đè thành công, thay đổi của B mất mà không ai được báo').toBe('E00100')
        expect(saved.map((x) => x.tplan)).toEqual(['B入力'])
    })

    test('TC-3 — F8 削除 trên màn hình cũ không được xoá 予約 người khác vừa đặt', async () => {
        test.fail(
            true,
            'WINFORM-BUG port nguyên, GIỮ theo quyết định 2026-12-03: F8 xoá theo khung trên form ⇒ xoá luôn 予約 của B',
        )
        await clearDay()
        const k = key(s, s + 30)
        await saveOk({ original: null, at: k, patNo: PAT_A, patNm: NM_A }, 'tạo X')
        await saveOk({ original: await opened(PAT_A, s), at: key(s + 60, s + 90), patNo: PAT_A, patNm: NM_A }, 'C dời X')
        await saveOk({ original: null, at: k, patNo: PAT_B, patNm: NM_B }, 'B đặt vào k')
        // A vẫn mở X ở khung k (màn hình cũ), xác nhận Q00003 rồi F8.
        const out = await outcome(await remove(k), 'A F8')
        const saved = await rows()
        console.log('TC-3 outcome', out, 'rows:', saved)
        expect(saved.find((r) => r.pat_no === PAT_B), '予約 của bệnh nhân B bị xoá bởi F8 của A').toBeTruthy()
    })

    test('TC-4 — 治療予定登録: lưu bằng danh sách cũ không được làm mất dòng người khác vừa thêm', async () => {
        const base = originalTplans!
        // A và B cùng mở dialog (cùng thấy `base`). B thêm một dòng rồi lưu trước.
        const byB = await outcome(await putTplans([...base, { tplan: 'E2E並行B', color: 2 }], base), 'B lưu')
        expect(byB.code).toBeNull()
        const byA = await outcome(await putTplans([...base, { tplan: 'E2E並行A', color: 3 }], base), 'A lưu')
        const master = await tplanMaster()
        console.log('TC-4 A', byA, 'master', master)
        expect(master.map((m) => m.tplan), 'dòng B vừa thêm đã mất').toContain('E2E並行B')
        expect(byA.code).toBe('E00100')
        expect(byA.param).toContain('他の端末で治療予定が変更されています')
    })

    test('TC-4b — 治療予定登録: hai người bấm F9 cùng lúc', async () => {
        const base = await tplanMaster()
        const listA = [...base, { tplan: 'E2E並行A', color: 3 }]
        const listB = [...base, { tplan: 'E2E並行B', color: 2 }]
        const { results, seen } = await raceOn('chiryo', 2, () =>
            Promise.all([putTplans(listA, base), putTplans(listB, base)]),
        )
        const outs = await Promise.all(results.map((r, i) => outcome(r, `PUT ${i}`)))
        const master = await tplanMaster()
        console.log('TC-4b outcomes', outs, 'kẹt lock:', seen, 'master:', master)
        // Master không được trộn / nhân đôi: phải đúng bằng một trong hai danh sách.
        expect([JSON.stringify(listA), JSON.stringify(listB)]).toContain(JSON.stringify(master))
        // Một người lưu được, người kia được báo master đã đổi (không phải E99999).
        expect(outs.map((o) => o.code).sort()).toEqual(['E00100', null].sort())
    })

    test('TC-6 — sửa 予約 xoá liên kết OQS mà 受付 vừa gắn (hành vi WinForm updateYoyaku)', async () => {
        await clearDay()
        const k = key(s, s + 30)
        await saveOk({ original: null, at: k, patNo: PAT_A, patNm: NM_A }, 'tạo Z')
        // 受付 ở máy khác vừa gắn 一括 オンライン資格確認 cho 予約 này.
        await withDb((c) =>
            c.query(
                `UPDATE yoyaku SET oqs_req_dt = DATE '2026-12-01', oqs_seq_no = 1
                  WHERE pat_no = $1 AND chair = 1 AND st_dt = $2::timestamptz`,
                [PAT_A, k.stDt],
            ),
        )
        await saveOk({ original: await opened(PAT_A, s), at: k, patNo: PAT_A, patNm: NM_A, tplan: '変更' }, 'sửa Z')
        const saved = await rows()
        console.log('TC-6 rows', saved)
        // Ghi nhận hành vi port từ WinForm: liên kết OQS bị xoá.
        expect(saved[0]?.oqs_req_dt).toBeNull()
    })

    test('TC-7 — 予約登録 và 窓口精算 次回予約 cùng lúc đặt chồng giờ trên cùng Chair: chỉ 1 người được lưu', async () => {
        await clearDay()
        const { results, seen } = await raceOn('yoyaku', 2, () =>
            Promise.all([
                save({ original: null, at: key(s, s + 30), patNo: PAT_A, patNm: NM_A }),
                nextAppointment(key(s + 15, s + 45), PAT_B, NM_B),
            ]),
        )
        const saved = await rows()
        console.log(
            'TC-7 予約登録',
            await results[0].text(),
            '次回予約',
            results[1].status(),
            (await results[1].text()).slice(0, 200),
            'kẹt lock:',
            seen,
            'rows:',
            saved,
        )
        expect(saved, 'double booking giữa 予約登録 và 次回予約').toHaveLength(1)

        // Đối chứng: 次回予約 một mình vào khung trống vẫn lưu được (nhánh thành công sau khi đổi isolation).
        const alone = await unwrap<{ success: boolean; assignedChair: number }>(
            await nextAppointment(key(s + 60, s + 90), PAT_B, NM_B),
            '次回予約 một mình',
        )
        expect(alone).toMatchObject({ success: true, assignedChair: 1 })
        expect((await rows()).filter((r) => r.pat_no === PAT_B && r.st === hhmm(s + 60))).toHaveLength(1)
    })

    test('TC-8 — cache 治療予定 bị cũ: F9 bị từ chối thì mở lại dialog phải thấy master mới và lưu được', async () => {
        const base = await tplanMaster()
        await getChiryo() // nạp cache bằng `base`
        const [cacheKey] = chiryoCacheKey()
        expect(cacheKey, 'không thấy khoá cache chiryo trong Redis').toBeTruthy()
        const staleRaw = redis(`GET ${cacheKey}`)
        // B thêm dòng rồi lưu (cache bị xoá) ...
        const byB = await outcome(await putTplans([...base, { tplan: 'E2E並行C', color: 2 }], base), 'B lưu')
        expect(byB.code).toBeNull()
        // ... rồi một request đọc DB trước commit ghi bản cũ vào cache sau lúc xoá (race cache-aside): giả lập bằng cách
        // ghi lại đúng giá trị cũ.
        redis(`-x SET ${cacheKey}`, staleRaw)
        redis(`EXPIRE ${cacheKey} 3600`)
        // A mở dialog: thấy bản cũ, F9 ⇒ bị từ chối (đúng, vì DB đã có dòng của B).
        const seenByA = await getChiryo()
        expect(seenByA).toEqual(base)
        const first = await outcome(await putTplans([...seenByA, { tplan: 'E2E並行D', color: 3 }], seenByA), 'A lưu')
        expect(first.code).toBe('E00100')
        // A làm theo thông báo: mở lại dialog ⇒ phải thấy master hiện tại, không phải bản cũ còn 1 giờ trong cache.
        const reopened = await getChiryo()
        console.log('TC-8 mở lại thấy', reopened)
        expect(reopened.map((x) => x.tplan), 'mở lại vẫn thấy bản cũ trong cache ⇒ F9 bị chặn tới khi cache hết hạn').toContain(
            'E2E並行C',
        )
        const second = await outcome(await putTplans([...reopened, { tplan: 'E2E並行D', color: 3 }], reopened), 'A lưu lại')
        expect(second.code).toBeNull()
    })

    test('TC-9 — イベント情報: lưu bằng dữ liệu cũ không được âm thầm đè 備考 người khác vừa lưu', async () => {
        const blank = await getEvent() // A và B cùng mở イベント情報 của ngày
        expect(blank).toMatchObject({ kyusin: false, bikou: '', drYotei: '' })
        const seen = { kyusin: blank.kyusin, bikou: blank.bikou, drYotei: blank.drYotei }
        const byB = await putEvent({ kyusin: false, bikou: 'B備考', drYotei: '' }, seen)
        expect(byB.status(), await byB.text()).toBe(200)
        const byA = await putEvent({ kyusin: false, bikou: 'A備考', drYotei: '' }, seen)
        const bodyA = await byA.text()
        const now = await getEvent()
        console.log('TC-9 A', byA.status(), bodyA.slice(0, 200), 'hiện tại', now)
        expect(now.bikou, '備考 của B bị A đè mất').toBe('B備考')
        expect((JSON.parse(bodyA).data as Partial<Outcome>).code).toBe('E00100')
    })
})
