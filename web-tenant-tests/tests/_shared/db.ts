/**
 * Truy cập Postgres TRỰC TIẾP cho các testcase cần seed/verify/dọn dữ liệu ở
 * tầng DB — dùng cho những gì UI không làm được (vd frm203023 KHÔNG có nút xoá,
 * nên phải DELETE thẳng bảng để dọn record test).
 *
 * `dbEnabled` = có `TEST_DB=1` HOẶC có `TEST_DB_URL` / `TEST_DB_HOST`. Không đặt
 * biến nào → `dbEnabled = false` → mọi testcase can thiệp DB tự `test.skip`,
 * KHÔNG mở kết nối nào. `pg` chỉ được `import` (resolve module), còn
 * `new Client()` chỉ chạy bên trong `withDb`, tức chỉ khi đã bật.
 *
 * ── Cấu hình ────────────────────────────────────────────────────────────────
 * Chạy Playwright trên MÁY KHÁC với máy chạy Postgres (rất hay gặp: app + DB ở
 * server, test chạy ở máy tester) thì phải trỏ DB ra ngoài localhost — nếu không
 * sẽ nhận `ECONNREFUSED 127.0.0.1:5432`.
 *
 * Cách 1 — theo mảnh (gọn nhất khi chỉ đổi IP):
 *   TEST_DB=1
 *   TEST_DB_HOST=192.168.1.50
 *   TEST_DB_PORT=5432            # optional, mặc định 5432
 *   TEST_DB_NAME=ochacom-dev     # optional
 *   TEST_DB_USER=ochacom         # optional
 *   TEST_DB_PASSWORD=ochacom_pass# optional
 *
 * Cách 2 — nguyên URL (ưu tiên hơn cách 1 nếu đặt cả hai):
 *   TEST_DB_URL=postgres://ochacom:ochacom_pass@192.168.1.50:5432/ochacom-dev
 *
 * Và schema của tenant đang test:
 *   TEST_DB_SCHEMA=t_tenant1
 *
 * Đặt trong `.env` của web-tenant-tests là được (runner đã nạp sẵn .env).
 *
 * Lưu ý phía server: Postgres phải cho kết nối từ ngoài — `listen_addresses`
 * mở, `pg_hba.conf` cho dải IP của máy test, và cổng 5432 không bị firewall
 * chặn. Nếu DB chạy trong Docker thì phải publish cổng ra host.
 *
 * Mặc định (không đặt gì) khớp docker-compose.infra.yml:
 * ochacom/ochacom_pass@localhost:5432/ochacom-dev + schema t_tenant1.
 */
import { gzipSync } from 'node:zlib'

import { Client } from 'pg'

const DB_HOST = process.env.TEST_DB_HOST
const DB_PORT = process.env.TEST_DB_PORT ?? '5432'
const DB_NAME = process.env.TEST_DB_NAME ?? 'ochacom-dev'
const DB_USER = process.env.TEST_DB_USER ?? 'ochacom'
const DB_PASSWORD = process.env.TEST_DB_PASSWORD ?? 'ochacom_pass'

/** Schema của tenant đang test — search_path được set cho mỗi kết nối. */
export const DB_SCHEMA = process.env.TEST_DB_SCHEMA ?? 't_tenant1'

/**
 * Các testcase can thiệp DB chỉ chạy khi cờ này bật. Production KHÔNG đặt biến
 * nào → false → skip.
 */
export const dbEnabled =
    process.env.TEST_DB === '1' || Boolean(process.env.TEST_DB_URL) || Boolean(DB_HOST)

/**
 * URL cuối cùng: TEST_DB_URL nguyên khối nếu có, không thì ghép từ các mảnh.
 * Mật khẩu được encode để ký tự đặc biệt (@ : / ?) không phá cú pháp URL.
 */
const CONNECTION_URL =
    process.env.TEST_DB_URL ??
    `postgres://${encodeURIComponent(DB_USER)}:${encodeURIComponent(DB_PASSWORD)}` +
        `@${DB_HOST ?? 'localhost'}:${DB_PORT}/${DB_NAME}`

/** Mô tả đích đến, KHÔNG lộ mật khẩu — dùng trong thông báo lỗi. */
function describeTarget(): string {
    try {
        const u = new URL(CONNECTION_URL)
        return `${u.hostname}:${u.port || '5432'}${u.pathname}`
    } catch {
        return '(TEST_DB_URL không parse được)'
    }
}

/**
 * Mở một kết nối ngắn, set `search_path` về schema tenant, chạy `fn` rồi đóng.
 * Không dùng pool: các testcase DB thưa và chạy tuần tự, một client/thao tác là
 * đủ và tránh treo pool khi test kết thúc.
 *
 * Lỗi kết nối được bọc lại kèm hướng dẫn: `ECONNREFUSED` trần không nói được là
 * phải đặt biến nào, mà đây là chỗ vấp thường xuyên nhất khi test chạy khác máy
 * với DB.
 */
export async function withDb<T>(fn: (client: Client) => Promise<T>): Promise<T> {
    const client = new Client({ connectionString: CONNECTION_URL })
    try {
        await client.connect()
    } catch (err) {
        throw new Error(
            `Không kết nối được Postgres tại ${describeTarget()}.\n` +
                'Test đang chạy khác máy với DB? Đặt TEST_DB_HOST=<ip-server> ' +
                '(hoặc TEST_DB_URL đầy đủ) trong .env của web-tenant-tests.\n' +
                'Phía server nhớ mở listen_addresses + pg_hba.conf + firewall cổng 5432.\n' +
                `Nguyên nhân gốc: ${(err as Error).message}`,
            { cause: err },
        )
    }
    try {
        await client.query(`SET search_path TO "${DB_SCHEMA}", public;`)
        return await fn(client)
    } finally {
        await client.end()
    }
}

// ─── mst_trt (処置マスタ) — seed tạm cho testcase cần một mã KHÔNG có trong bản
//     master đang áp dụng ─────────────────────────────────────────────────────
//
// Vì sao cần: master 処置 chia theo BẢN (mst_trt_ver: MST_TRT264 hết hiệu lực
// 2026-05-31, MST_TRT266 hiệu lực từ 2026-06-01). 改定 令和8年6月 đã BỎ 医情
// (108-14/16) khỏi bản 266, nên ở tháng hiện hành không nhập được mã đó qua UI —
// mà đúng cái mã đó mới kiểm được cận trên 2026/5/31 của khối 医情
// (Check.cs:10980). Seed tạm một dòng vào bản đang áp dụng là cách duy nhất dựng
// được trạng thái đó từ e2e.
//
// Cách seed: CLONE một dòng có thật trong CÙNG BẢN rồi ghi đè trt_cd/trt_sb/tên.
// mst_trt có ~80 cột NOT NULL không default; liệt kê tay là chắc chắn vỡ khi
// schema đổi, nên danh sách cột được đọc từ information_schema tại runtime.
//
// LUÔN dọn bằng deleteMstTrtRows() trong afterAll — id được trả về từ INSERT nên
// chỉ xoá đúng dòng mình tạo, không đụng master thật.
//
// Nếu một lần chạy bị kill giữa chừng (Ctrl+C) thì dòng seed còn lại; KHÔNG viết
// hàm tự dọn theo (trt_cd, trt_sb) vì tenant khác có thể có mã đó thật. Dọn tay:
//   SELECT id, trt_cd, trt_sb, trt_nm, created_at FROM t_tenant1.mst_trt
//    WHERE trt_cd = 108 AND trt_sb IN (14, 16) ORDER BY created_at DESC;
//   -- đối chiếu created_at với lúc chạy test rồi DELETE theo id.

/** Cột không được chép khi clone (khoá + audit tự sinh). */
const MST_TRT_SKIP_COLS = ['id', 'created_at', 'updated_at']

export interface SeedMstTrtInput {
    /** Mã cần tạo. */
    trtCd: number
    trtSb: number
    /** Tên hiển thị (dsp_trt trên lưới + trong message W00100). */
    trtNm: string
    /** Dòng nguồn để clone — phải TỒN TẠI trong bản master đang áp dụng. */
    fromTrtCd: number
    fromTrtSb: number
}

/**
 * Seed các dòng 処置マスタ vào bản master đang áp dụng cho `onDate` (yyyy-mm-dd).
 * Trả về id các dòng đã tạo; rỗng khi không tìm được bản master hoặc dòng nguồn.
 */
export async function seedMstTrtRows(
    onDate: string,
    rows: readonly SeedMstTrtInput[],
): Promise<string[]> {
    return withDb(async (c) => {
        const ver = await c.query<{ version_id: string; version_code: string }>(
            `SELECT version_id, version_code
               FROM mst_trt_ver
              WHERE table_name LIKE 'MST_TRT%'
                AND start_date <= $1::timestamptz
                AND end_date   >= $1::timestamptz
              ORDER BY start_date DESC
              LIMIT 1`,
            [`${onDate}T00:00:00+09:00`],
        )
        const versionId = ver.rows[0]?.version_id
        if (!versionId) return []

        const cols = await c.query<{ column_name: string }>(
            `SELECT column_name
               FROM information_schema.columns
              WHERE table_schema = $1 AND table_name = 'mst_trt'
              ORDER BY ordinal_position`,
            [DB_SCHEMA],
        )
        const names = cols.rows
            .map((r) => r.column_name)
            .filter((n) => !MST_TRT_SKIP_COLS.includes(n))
        if (names.length === 0) return []

        const ids: string[] = []
        for (const r of rows) {
            // Ghi đè 4 cột nhận dạng, các cột còn lại chép nguyên từ dòng nguồn.
            const select = names
                .map((n) => {
                    if (n === 'trt_cd') return '$2::int AS trt_cd'
                    if (n === 'trt_sb') return '$3::int AS trt_sb'
                    if (n === 'trt_nm') return '$4::text AS trt_nm'
                    if (n === 'cct_nm') return '$4::text AS cct_nm'
                    return `"${n}"`
                })
                .join(', ')
            const res = await c.query<{ id: string }>(
                `INSERT INTO mst_trt (${names.map((n) => `"${n}"`).join(', ')})
                 SELECT ${select}
                   FROM mst_trt
                  WHERE version_id = $1 AND trt_cd = $5 AND trt_sb = $6
                  LIMIT 1
                 RETURNING id`,
                [versionId, r.trtCd, r.trtSb, r.trtNm, r.fromTrtCd, r.fromTrtSb],
            )
            if (res.rows[0]) ids.push(res.rows[0].id)
        }
        return ids
    })
}

/** Xoá HẲN các dòng mst_trt đã seed (theo id trả về từ seedMstTrtRows). */
export async function deleteMstTrtRows(ids: readonly string[]): Promise<number> {
    if (ids.length === 0) return 0
    return withDb(async (c) => {
        const r = await c.query('DELETE FROM mst_trt WHERE id = ANY($1::uuid[])', [ids])
        // DELETE chỉ chuyển dòng sang `mst_trt_deleted` (trigger archive) — dọn nốt theo id.
        await c.query('DELETE FROM mst_trt_deleted WHERE id = ANY($1::uuid[])', [ids])
        return r.rowCount ?? 0
    })
}

export interface SeedMstMedInput {
    /** 処置コード / 枝番 mà dòng 用法 này gắn vào. */
    trtCd: number
    trtSb: number
    /** 用法 (MST_MED.USAGE → mst_med.usage_nm). */
    usageNm: string
    /** 用法グループ (CODMST cd_type 45). 1 = 内服 trong master dev. */
    grp?: number
}

/**
 * Seed dòng 用法マスタ (`mst_med`) — bảng clinic tự đăng ký qua frm503006 薬剤用法登録.
 *
 * KHÔNG có cột kỳ áp dụng (MST_MED gốc cũng không), khoá là (trt_cd, trt_sb) nên
 * seed xong PHẢI dọn bằng `deleteMstMedRows()` với id trả về ở đây — cùng lý do
 * và cùng cách với `seedMstTrtRows` (xem chú thích của nó): xoá theo
 * (trt_cd, trt_sb) là rủi ro vì tenant khác có thể có mã đó thật.
 *
 * Dọn tay nếu một lần chạy bị Ctrl+C giữa chừng:
 *   SELECT id, trt_cd, trt_sb, usage_nm, created_at FROM t_tenant1.mst_med
 *    WHERE trt_cd BETWEEN 600 AND 699 ORDER BY created_at DESC;
 */
export async function seedMstMedRows(rows: readonly SeedMstMedInput[]): Promise<string[]> {
    if (rows.length === 0) return []
    return withDb(async (c) => {
        const ids: string[] = []
        for (const r of rows) {
            const res = await c.query<{ id: string }>(
                `INSERT INTO mst_med (trt_cd, trt_sb, grp, usage_nm)
                 VALUES ($1::int, $2::int, $3::int, $4::text)
                 RETURNING id`,
                [r.trtCd, r.trtSb, r.grp ?? 1, r.usageNm],
            )
            if (res.rows[0]) ids.push(res.rows[0].id)
        }
        return ids
    })
}

/** Xoá HẲN các dòng mst_med đã seed (theo id trả về từ seedMstMedRows). */
export async function deleteMstMedRows(ids: readonly string[]): Promise<number> {
    if (ids.length === 0) return 0
    return withDb(async (c) => {
        const r = await c.query('DELETE FROM mst_med WHERE id = ANY($1::uuid[])', [ids])
        await c.query('DELETE FROM mst_med_deleted WHERE id = ANY($1::uuid[])', [ids])
        return r.rowCount ?? 0
    })
}

/** Số record 義歯管理 (chưa soft-delete) của một bệnh nhân. */
export async function countGisiKanri(patNo: number): Promise<number> {
    return withDb(async (c) => {
        const r = await c.query<{ n: number }>(
            'SELECT count(*)::int AS n FROM gisi_kanri WHERE pat_no = $1',
            [patNo],
        )
        return r.rows[0]?.n ?? 0
    })
}

/**
 * Xoá HẲN mọi record 義歯管理 của một bệnh nhân (dọn dữ liệu test). Hard delete
 * là cố ý: đây là dữ liệu do test tạo, không cần giữ lịch sử soft-delete. Trả về
 * số dòng đã xoá.
 */
export async function deleteGisiKanri(patNo: number): Promise<number> {
    return withDb(async (c) => {
        const r = await c.query('DELETE FROM gisi_kanri WHERE pat_no = $1', [patNo])
        return r.rowCount ?? 0
    })
}

// ─── chiryo_kanri_r2 (歯科疾患管理 frm203021) ────────────────────────────────────
//
// Cùng mô hình với gisi_kanri ở trên: bảng có audit + soft-delete (deleted_at),
// đọc qua view_chiryo_kanri_r2_active. Khoá tự nhiên là (pat_no, print_dt) nên
// F8 登録 là upsert — chạy lại test chỉ đè lên chính dòng đó.

/** Một dòng 歯科疾患管理 ở mức cột mà test quan tâm. */
export interface ChiryoKanriR2Row {
    print_dt: string
    no: string | null
    tooth_cnt: number
    doc_type: number
    etc: string | null
    special_note: string | null
    /** se_1..se_32 — 永久歯, đã encode (present + 4 歯面) thành 1 số. */
    se: number[]
    /** sn_1..sn_20 — 乳歯. */
    sn: number[]
}

/** Số record 歯科疾患管理 (chưa soft-delete) của một bệnh nhân. */
export async function countChiryoKanriR2(patNo: number): Promise<number> {
    return withDb(async (c) => {
        const r = await c.query<{ n: number }>(
            'SELECT count(*)::int AS n FROM chiryo_kanri_r2 WHERE pat_no = $1',
            [patNo],
        )
        return r.rows[0]?.n ?? 0
    })
}

/**
 * Đọc record 歯科疾患管理 mới nhất (theo print_dt) của một bệnh nhân — dùng để
 * kiểm chính cái F8 vừa ghi, ở tầng DB chứ không qua UI.
 */
export async function latestChiryoKanriR2(patNo: number): Promise<ChiryoKanriR2Row | null> {
    const seCols = Array.from({ length: 32 }, (_, i) => `se_${i + 1}`).join(', ')
    const snCols = Array.from({ length: 20 }, (_, i) => `sn_${i + 1}`).join(', ')
    return withDb(async (c) => {
        const r = await c.query<Record<string, unknown>>(
            `SELECT print_dt, no, tooth_cnt, doc_type, etc, special_note, ${seCols}, ${snCols}
             FROM chiryo_kanri_r2
             WHERE pat_no = $1
             ORDER BY print_dt DESC
             LIMIT 1`,
            [patNo],
        )
        const row = r.rows[0]
        if (!row) return null
        const printDt = row['print_dt']
        return {
            // pg trả DATE thành Date của JS — quy về ISO yyyy-MM-dd cho dễ so.
            print_dt:
                printDt instanceof Date
                    ? `${printDt.getFullYear()}-${String(printDt.getMonth() + 1).padStart(2, '0')}-${String(printDt.getDate()).padStart(2, '0')}`
                    : String(printDt),
            no: (row['no'] as string | null) ?? null,
            tooth_cnt: Number(row['tooth_cnt'] ?? 0),
            doc_type: Number(row['doc_type'] ?? 0),
            etc: (row['etc'] as string | null) ?? null,
            special_note: (row['special_note'] as string | null) ?? null,
            se: Array.from({ length: 32 }, (_, i) => Number(row[`se_${i + 1}`] ?? 0)),
            sn: Array.from({ length: 20 }, (_, i) => Number(row[`sn_${i + 1}`] ?? 0)),
        }
    })
}

/**
 * Xoá HẲN mọi record 歯科疾患管理 của một bệnh nhân (dọn dữ liệu test). Hard
 * delete là cố ý — dữ liệu do test tạo, không cần giữ lịch sử soft-delete.
 * frm203021 không có nút xoá nên UI không tự dọn được. Trả về số dòng đã xoá.
 */
export async function deleteChiryoKanriR2(patNo: number): Promise<number> {
    return withDb(async (c) => {
        const r = await c.query('DELETE FROM chiryo_kanri_r2 WHERE pat_no = $1', [patNo])
        return r.rowCount ?? 0
    })
}

// ─── trn_trn 処置行 seed (cho các test cần lưới CÓ 処置 vào NGÀY xác định) ────────
//
// Một số test (vd 深夜(&S)) phải thao tác trên 処置行 CỦA NGÀY con trỏ. Trước đây
// chúng dựa vào việc bệnh nhân "tình cờ" có 処置 vào TEST_TRT_DT — dữ liệu thật
// không đảm bảo điều đó (bệnh nhân 11 chỉ có tới 2009-05), nên test đỏ oan.
//
// Giải pháp: test TỰ seed vài 処置行 vào một ngày mình sở hữu rồi dọn sau. Không
// tạo cả bệnh nhân (person/insurance) — chỉ dựa vào một bệnh nhân tham chiếu có
// sẵn (giống các helper gisi_kanri ở trên) và chèn 処置行 cho ngày đó.
//
// disp_no >= SEED_DISP_BASE là "vùng" của test: seed/cleanup chỉ đụng vùng này,
// không bao giờ chạm dữ liệu thật (disp_no thật nhỏ hơn nhiều).

/** Mốc disp_no dành riêng cho dữ liệu test — dọn theo mốc này để không đụng data thật. */
export const SEED_DISP_BASE = 9000

// ─── Bệnh nhân do test TỰ DỰNG ───────────────────────────────────────────────
//
// Mượn bệnh nhân có sẵn là nguồn cơn của test đỏ giả: nhiều spec cùng dùng
// 10 / 12138, mà `deleteTreatmentRows` xoá cả vùng `disp_no >= SEED_DISP_BASE`
// của (bệnh nhân, ngày) — spec này seed tiền đề, spec kia chạy sau xoá mất, và
// cái đỏ lại là spec chẳng liên quan. Dựng hẳn một bệnh nhân riêng cắt đứt
// chuyện đó: không spec nào khác biết tới số này.
//
// Dữ liệu thật của dev DB đang ở `pat_no` cỡ 5 chữ số (max ~18000), nên dải
// 990000+ chắc chắn trống.

/** Mốc pat_no dành riêng cho bệnh nhân do test tự dựng. */
export const SEED_PAT_NO_BASE = 990000

export interface SeedPatientInput {
    /** Phải >= SEED_PAT_NO_BASE — chặn cứng để không bao giờ ghi đè bệnh nhân thật. */
    patNo: number
    /** 生年月日 ISO. Mặc định 1980-01-01: người lớn, tránh mọi 加算 theo tuổi. */
    birthDt?: string
    /** 性別 1=男 2=女. */
    sex?: number
    patNm?: string
    patKn?: string
    /**
     * 保険 (`insurance.rec_cd`). Mặc định 3112 = 社保本人 — loại phổ biến nhất
     * trong dev DB, và là loại KHÔNG kèm 公費 nên `getTensu` chạy nhánh thẳng.
     */
    recCd?: number
    /**
     * `insurance.acc_rate` (負担割合). Mặc định để NULL như trước.
     *
     * ⚠️ Chỉ cần khi spec đo TIỀN: `careInsRateFor` fallback về
     * `acc_rate == 0 ? 0 : 10` (CareInsurance.cs) và `Number(null)` = 0, nên một
     * bệnh nhân seed để trống sẽ ra rate 0% — khác hẳn bệnh nhân thật trong dev DB
     * (toàn 10/20/30 ⇒ rate 10%). Truyền một giá trị KHÁC 0 để đi đúng nhánh đó.
     */
    accRate?: number
}

/** Chặn mọi thao tác ghi/xoá bệnh nhân ra ngoài dải test. */
function assertSeedPatNo(patNo: number, fn: string): void {
    if (!Number.isInteger(patNo) || patNo < SEED_PAT_NO_BASE) {
        throw new Error(
            `${fn}: pat_no ${patNo} nằm ngoài dải test (>= ${SEED_PAT_NO_BASE}). ` +
                'Helper này XOÁ HẲN person/insurance/siga/kon nên tuyệt đối không ' +
                'được trỏ vào bệnh nhân thật.',
        )
    }
}

/**
 * Dựng một bệnh nhân test từ số 0 — `person` + `insurance` + `siga` + `kon` + `person_exp`.
 *
 * Idempotent: xoá sạch bệnh nhân đó (kể cả 処置行 sót lại của lần chạy trước bị
 * ngắt) rồi dựng lại, nên chạy bao nhiêu lần cũng ra đúng một trạng thái.
 *
 * `siga` / `kon` để toàn 0 = 32 răng vĩnh viễn còn nguyên, chưa xử lý — trạng
 * thái trung tính nhất để `ToothConditionChecker.ChkSiga` không loại dòng nào và
 * `CalcCntService` đếm đúng số răng của 部位.
 *
 * Thời hạn bảo hiểm để rộng (từ 1900, không có ngày kết thúc) để spec chọn
 * 診療日 nào cũng hợp lệ — `pickActivePatientRecord` coi `med_ed_dt` NULL là +∞.
 *
 * ⚠️ `med_ed_dt` (最終診療日) phải NULL, KHÔNG được 9999-12-31: ô 和暦 trên màn
 * 患者登録 đổi nó ra 令和7981年, quá 2 chữ số ⇒ ô báo invalid và F9 dừng ở
 * 「日付が間違っています。」 dù không ai sửa ô đó (từ 8b7ebf39c, 2026-10-22).
 * Dữ liệu thật cũng không bao giờ có 9999: legacy chỉ ghi max(trt_dt) vào cột này,
 * bệnh nhân chưa khám thì để NULL.
 */
export async function seedTestPatient(input: SeedPatientInput): Promise<void> {
    const { patNo } = input
    assertSeedPatNo(patNo, 'seedTestPatient')
    const birthDt = input.birthDt ?? '1980-01-01'
    const sex = input.sex ?? 1
    const patNm = input.patNm ?? 'E2Eテスト患者'
    const patKn = input.patKn ?? 'いーつーいーてすとかんじゃ'
    const recCd = input.recCd ?? 3112
    const accRate = input.accRate ?? null

    await deleteTestPatient(patNo)
    await withDb(async (c) => {
        await c.query(
            `INSERT INTO person (pat_no, pat_sex, pat_birth_dt, pat_typ_1, pat_typ_2, fs_visi_dt)
             VALUES ($1, $2, $3::date, -1, -1, $3::date)`,
            [patNo, sex, birthDt],
        )
        await c.query(
            `INSERT INTO insurance (
                 pat_no, pat_br, medinsinf_no, pubexpinf_no,
                 pat_nm, pat_kn, birthdate, sex_1,
                 br_dt, med_st_dt, med_ed_dt, rec_cd,
                 old_flg, dis_flg, ins_kbn, combi_kbn, acc_rate
             )
             VALUES ($1, 1, 0, 0, $2, $3, $4::date, $5,
                     $4::date, DATE '1900-01-01', NULL, $6,
                     0, 0, 1, 1, $7)`,
            [patNo, patNm, patKn, birthDt, sex, recCd, accRate],
        )
        await c.query('INSERT INTO siga (pat_no) VALUES ($1)', [patNo])
        await c.query('INSERT INTO kon (pat_no) VALUES ($1)', [patNo])
        // person_exp — BẮT BUỘC, không phải cho đủ bộ.
        //
        // `SeisanQueries.GetSeisanInfoAsync` nối `INNER JOIN view_person_exp_active`,
        // nên bệnh nhân thiếu dòng này thì API 精算情報 trả RỖNG. Trên màn 診療入力
        // hậu quả rất kín: `seisanInfo` undefined ⇒ `insureAccRate = 0` ⇒ fallback
        // 利用者負担割合 `acc_rate == 0 ? 0 : 10` ra 0% ⇒ dòng
        // 【介護保険一部負担金】 in ra 0 円 dù `insurance.acc_rate` đã seed khác 0.
        // Đo được ở kaigo-hutan-row.spec.ts TC-3 (2026-09-18): kỳ vọng 879 円, lưới
        // hiện 0 円, và nguyên nhân KHÔNG nằm ở phần port 介護 nào cả.
        //
        // Đây là trạng thái bệnh nhân THẬT không bao giờ có: đo trên dev DB, 16331/16331
        // dòng `person` đều có `person_exp`. Mọi cột khác đều có default nên chỉ cần pat_no.
        // (`counter-payment-audit-log` và `accounting-cache-invalidation` từng phải tự chèn
        // tay dòng này; cả hai đều DELETE trước khi INSERT nên không đụng unique index.)
        await c.query('INSERT INTO person_exp (pat_no) VALUES ($1)', [patNo])
    })
}

/** Xoá HẲN bệnh nhân test và mọi thứ bám theo nó. Chỉ nhận pat_no trong dải test. */
export async function deleteTestPatient(patNo: number): Promise<void> {
    assertSeedPatNo(patNo, 'deleteTestPatient')
    await withDb(async (c) => {
        // trn_trn trước: dọn cả dòng ngoài vùng seed, vì bệnh nhân này do test tạo
        // ra nên KHÔNG có dòng nào là dữ liệu thật.
        await c.query('DELETE FROM trn_trn WHERE pat_no = $1', [patNo])
        await c.query('DELETE FROM siga WHERE pat_no = $1', [patNo])
        await c.query('DELETE FROM kon WHERE pat_no = $1', [patNo])
        // Xoá CỨNG: `ux_person_exp_active` là unique trên dòng chưa xoá mềm, bỏ lại
        // thì lần chạy sau `seedTestPatient` vỡ ngay ở INSERT.
        await c.query('DELETE FROM person_exp WHERE pat_no = $1', [patNo])
        await c.query('DELETE FROM insurance WHERE pat_no = $1', [patNo])
        await c.query('DELETE FROM person WHERE pat_no = $1', [patNo])
        // DELETE chỉ chuyển dòng sang `<bảng>_deleted` (trigger archive) chứ không làm
        // nó biến mất — bệnh nhân test phải sạch cả ở đó.
        for (const t of ['trn_trn', 'siga', 'kon', 'person_exp', 'insurance', 'person']) {
            await c.query(`DELETE FROM ${t}_deleted WHERE pat_no = $1`, [patNo])
        }
    })
}

export interface SeedTrtRow {
    /** 処置コード (>0 để lưới coi là 処置行 / isTreatment). */
    trtCd: number
    trtSb?: number
    trtCnt?: number
    trtPt?: number
    /**
     * 自費フラグ — 0=保険 (mặc định), 1/2=自費, 3=介護.
     *
     * WinForm ModSave.SetKaigoFlg (modSave.cs:684-737) tự đóng dấu 3 cho mọi dòng
     * trt_cd 599 / trt_sb 0,1,>=10 NGAY TRƯỚC khi ghi, nên dữ liệu thật luôn mang
     * sẵn cờ này. Seed jihiFlg: 3 = dựng đúng trạng thái "dữ liệu đã lưu của một
     * ngày có 介護" mà màn hình phải đọc lại được (modSave.cs:2661/2723-2790).
     */
    jihiFlg?: number
    /**
     * 表示名 (cột `dsp_trt`) — CHÍNH là chuỗi lưới in ra ở cột 療法・処置
     * (treatment-table-mapper.ts:142/216 đọc thẳng `row.dspTrt`). Không truyền thì
     * cột NULL và dòng seed hiện ra KHÔNG CÓ TÊN → không locate được bằng text.
     */
    dspTrt?: string
    /**
     * 部位 32 ô (`bui_1..bui_32`) — mặc định toàn 0 (dòng không có 部位).
     *
     * Cần cho mọi testcase đụng 自歯状況変更: `ToothStatusChangeCalculator` phân
     * loại từng ô sau khi bóc tối đa hai mốc 100 — `1..9` = 永久歯 → `se_{i+1}`,
     * `11..19` = 乳歯 → `sn_{i-2}` (i<16) / `sn_{i-8}` (16≤i<29). Ô để 0 thì save
     * KHÔNG đụng gì tới `siga` và testcase im lặng pass sai.
     *
     * Bố cục 32 ô (tooth-bui.ts:25-34): 0-7 右上(8→1), 8-15 左上(1→8),
     * 16-23 右下(8→1), 24-31 左下(1→8). Truyền mảng ngắn thì phần thiếu = 0.
     */
    bui?: readonly number[]
    /**
     * Chuỗi 部位 hiển thị (`dsp_bui`) — lưới in thẳng cột 部位 từ cột này. Dữ liệu
     * thật chứa gaiji PUA (`formatBuiToDspBui`); seed để text thường là đủ để nhìn
     * và để locate, KHÔNG dùng nó vào bất kỳ assert parity nào.
     */
    dspBui?: string
    /**
     * `freewd` (WinForm cột lưới 72, modSave.cs:321) — cột nháp đa nghĩa.
     *
     * Cần cho ngữ cảnh cùng ngày của `getTensu`: với bệnh nhân `dis_flg = 3`, dòng
     * 歯科診療特別対応加算 (105/{0,1,2,3,6,7} hoặc 508/{0,1,6}) mang `freewd == "1"` thì
     * phân giải thành 歯科診療困難者加算1, khác 「1」 thì thành 加算2
     * (CommonChk.cs:109). KHÔNG truyền thì cột để '' — nghĩa là 加算2, đúng nhánh
     * người dùng bấm いいえ ở modSave.cs:3452.
     */
    freewd?: string
    /**
     * 病名コード 10 ô (`dis_cd_1..dis_cd_10`) — mặc định toàn 0 (dòng không có 病名).
     *
     * Cần cho mọi testcase đụng 病検 / Ｐ変更: lưới chỉ coi một dòng là 部位病名行 khi
     * nó có 部位 KHÁC 0, và `aggregatePGTeeth` (byoken-change.ts) còn đòi
     * `diseases[0].disCd` đúng bằng Ｐ=103 / Ｇ=104 thì nút Ｐ変更 mới gom được gì.
     * Ô để 0 thì Ｐ変更 chỉ bung 「当月にＰ／Ｇの病名がありません。」.
     */
    disCd?: readonly number[]
    /**
     * 病名サブコード 10 ô (`dis_sb_1..dis_sb_10`). Dữ liệu thật lưu Ｐ kèm 枝番
     * (Ｐ₁ = 103/1), và `aggregatePGTeeth` CỐ Ý không lọc theo 枝番 — truyền hay
     * không đều gom được, đây chỉ để dựng dữ liệu cho giống thật.
     */
    disSb?: readonly number[]
    /**
     * Chuỗi 病名 hiển thị (`dsp_dis`) — lưới in thẳng cột 病名 từ cột này, và
     * `decodeDiseases` (treatment-grid-rows.ts:127-143) tách nó theo khoảng trắng
     * toàn角 để lấy TÊN cho từng `dis_cd`. Không truyền thì 病名 hiện ra rỗng.
     */
    dspDis?: string
}

// trn_trn có nhiều cột NOT NULL không default (bui_1..32, dis_cd_1..10, dis_sb_1..10)
// nên INSERT phải liệt kê đủ — sinh danh sách tự động cho gọn.
// bui_* / dis_cd_* / dis_sb_* TÁCH RIÊNG vì nay nhận giá trị từ tham số.
const BUI_COLS = Array.from({ length: 32 }, (_, i) => `bui_${i + 1}`)
const DIS_CD_COLS = Array.from({ length: 10 }, (_, i) => `dis_cd_${i + 1}`)
const DIS_SB_COLS = Array.from({ length: 10 }, (_, i) => `dis_sb_${i + 1}`)

/**
 * (pat_br, insu_cd) mặc định cho bệnh nhân CHƯA có dòng 処置 thật nào.
 *
 * Bệnh nhân do test tự dựng (`seedTestPatient`) không có dòng `disp_no <
 * SEED_DISP_BASE` để kế thừa, nên phải có giá trị nền. 1 là 枝番 đầu của
 * `insurance`, còn 3112 (社保本人) là `insu_cd` phổ biến nhất trong dev DB —
 * hai cột này chỉ để dòng seed hợp lệ khi hiển thị, không testcase nào assert.
 */
const SEED_FALLBACK_PAT_BR = 1
const SEED_FALLBACK_INSU_CD = 3112

/**
 * Seed các 処置行 test cho (patNo, trtDt) trong vùng disp_no >= SEED_DISP_BASE.
 * Idempotent: xoá vùng test của ngày đó trước khi chèn. (pat_br, insu_cd) được kế
 * thừa từ một dòng THẬT của bệnh nhân để hợp lệ hiển thị/khoá ngoại; bệnh nhân
 * chưa có dòng thật nào thì rơi về SEED_FALLBACK_* (xem `seedTestPatient`).
 */
export async function seedTreatmentRows(
    patNo: number,
    trtDt: string,
    rows: SeedTrtRow[],
): Promise<void> {
    const disList = [...DIS_CD_COLS, ...DIS_SB_COLS].join(', ')
    const buiList = BUI_COLS.join(', ')
    // bui_1..bui_32 chiếm $10..$41 (9 tham số đầu đã dùng cho khoá + cột 処置),
    // rồi dsp_bui $42, freewd $43, dsp_dis $44, và dis_cd_*/dis_sb_* từ $45.
    const buiVals = BUI_COLS.map((_, k) => `$${10 + k}::int`).join(', ')
    const DIS_PARAM_BASE = 45
    const disVals = [...DIS_CD_COLS, ...DIS_SB_COLS]
        .map((_, k) => `$${DIS_PARAM_BASE + k}::int`)
        .join(', ')
    await withDb(async (c) => {
        await c.query(
            `DELETE FROM trn_trn WHERE pat_no = $1 AND trt_dt = $2 AND disp_no >= ${SEED_DISP_BASE}`,
            [patNo, trtDt],
        )
        // Khoá bảo hiểm của bệnh nhân, đọc MỘT LẦN. Trước đây INSERT…SELECT lấy
        // thẳng từ dòng thật, nên bệnh nhân chưa có dòng nào (do test tự dựng) thì
        // SELECT rỗng và INSERT chèn 0 dòng — seed im lặng không làm gì.
        const src = await c.query<{ pat_br: number; insu_cd: number }>(
            `SELECT pat_br, insu_cd FROM trn_trn
              WHERE pat_no = $1 AND disp_no < ${SEED_DISP_BASE}
              ORDER BY trt_dt DESC
              LIMIT 1`,
            [patNo],
        )
        const patBr = src.rows[0]?.pat_br ?? SEED_FALLBACK_PAT_BR
        const insuCd = src.rows[0]?.insu_cd ?? SEED_FALLBACK_INSU_CD
        for (let i = 0; i < rows.length; i++) {
            const r = rows[i]!
            const bui = Array.from({ length: 32 }, (_, k) => r.bui?.[k] ?? 0)
            const disCd = Array.from({ length: 10 }, (_, k) => r.disCd?.[k] ?? 0)
            const disSb = Array.from({ length: 10 }, (_, k) => r.disSb?.[k] ?? 0)
            await c.query(
                `INSERT INTO trn_trn (
                     pat_no, pat_br, insu_cd, trt_dt, disp_no, ${disList}, ${buiList},
                     trt_cd, trt_sb, trt_cnt, trt_pt, isl, price, jihi_flg, dr_no, syosin_flg,
                     dsp_trt, dsp_bui, freewd, dsp_dis
                 )
                 VALUES ($1, $65, $66, $2::date, $3, ${disVals}, ${buiVals},
                         $4, $5, $6, $7, 0, $7, $8, 1, 3,
                         $9::text, $42::text, $43::text, $44::text)`,
                [
                    patNo,
                    trtDt,
                    SEED_DISP_BASE + 1 + i,
                    r.trtCd,
                    r.trtSb ?? 0,
                    r.trtCnt ?? 1,
                    r.trtPt ?? 40,
                    r.jihiFlg ?? 0,
                    r.dspTrt ?? null,
                    ...bui,
                    // dsp_bui là NOT NULL DEFAULT '' — truyền null sẽ vỡ INSERT.
                    r.dspBui ?? '',
                    // freewd cũng NOT NULL DEFAULT '' (TrnTrnConfiguration.cs).
                    r.freewd ?? '',
                    r.dspDis ?? '',
                    ...disCd,
                    ...disSb,
                    patBr,
                    insuCd,
                ],
            )
        }
    })
}

/** Một 処置行 ĐÃ LƯU, ở mức cột cần để chẩn đoán "payload có mang 部位 không". */
export interface SavedTrtRow {
    trtCd: number
    trtSb: number
    dspTrt: string | null
    dspBui: string | null
    /** bui_1..bui_32 (index 0 = bui_1). */
    bui: number[]
}

/**
 * Các 処置行 CÒN SỐNG của (patNo, trtDt, trtCd) — đọc lại CHÍNH thứ F9 vừa ghi.
 *
 * Vì sao cần: một dòng nhập qua UI KHÔNG tự có 部位 — nó THỪA KẾ từ 部位病名行 đứng
 * trên nó trong cùng ngày (`buildSaveRowsIndexed`, treatment-grid-rows.ts:502).
 * Nếu việc thừa kế đó hỏng thì payload đi lên với `bui` toàn 0 và BE đúng ra không
 * được đụng `siga` — lúc ấy testcase phải báo "harness hỏng", KHÔNG được báo "BE
 * thiếu chức năng". Hàm này cho testcase phân biệt được hai chuyện đó.
 */
export async function findTreatmentRows(
    patNo: number,
    trtDt: string,
    trtCd: number,
): Promise<SavedTrtRow[]> {
    const buiCols = Array.from({ length: 32 }, (_, i) => `bui_${i + 1}`)
    return withDb(async (c) => {
        const r = await c.query<Record<string, unknown>>(
            `SELECT trt_cd, trt_sb, dsp_trt, dsp_bui, ${buiCols.join(', ')}
               FROM trn_trn
              WHERE pat_no = $1 AND trt_dt = $2 AND trt_cd = $3
              ORDER BY disp_no`,
            [patNo, trtDt, trtCd],
        )
        return r.rows.map((row) => ({
            trtCd: Number(row['trt_cd'] ?? 0),
            trtSb: Number(row['trt_sb'] ?? 0),
            dspTrt: (row['dsp_trt'] as string | null) ?? null,
            dspBui: (row['dsp_bui'] as string | null) ?? null,
            bui: buiCols.map((k) => Number(row[k] ?? 0)),
        }))
    })
}

/** Số 処置行 THẬT (ngoài vùng seed) của một tháng — `trtDt` là ngày bất kỳ trong tháng. */
export async function countRealTreatmentRowsInMonth(
    patNo: number,
    trtDt: string,
): Promise<number> {
    return withDb(async (c) => {
        const r = await c.query<{ n: number }>(
            `SELECT count(*)::int AS n
               FROM trn_trn
              WHERE pat_no = $1
                AND date_trunc('month', trt_dt) = date_trunc('month', $2::date)
                AND disp_no < ${SEED_DISP_BASE}`,
            [patNo, trtDt],
        )
        return r.rows[0]?.n ?? 0
    })
}

// ─── siga (歯式 / 口腔内情報) ────────────────────────────────────────────────
//
// Bảng 1 dòng / bệnh nhân (`ux_siga_active` trên pat_no, lọc deleted_at IS NULL),
// đọc qua `view_siga_active`. Đây là nơi DUY NHẤT lưu 自歯状況, và đường ghi duy
// nhất của app là F9 登録 → `SaveTreatmentsHandler` → `ToothStatusChangeCalculator`
// (Revert các dòng bị xoá rồi Apply các dòng hiện tại). Không có endpoint ghi
// siga nào khác ⇒ muốn dựng/khôi phục trạng thái răng thì phải đi thẳng DB.
//
// MIỀN GIÁ TRỊ (ToothConditionChecker.cs:20-23 — khớp CommonChk.chkSiga:497-580):
//   se_1..se_32  永久歯 : 0=生活歯, 1/2/3=失活歯(2=半歯欠損), 4=欠損歯   (DEFAULT 0)
//   sn_1..sn_20  乳歯   : 5=生活歯, 6/7/8=失活歯(7=半歯欠損), 9=欠損歯   (DEFAULT 5)
// Lưu ý 生活歯 của 乳歯 là **5**, KHÔNG phải 0 — đây chính là chỗ bug đang bị soi.

/** Một dòng `siga`, tách sẵn thành 2 mảng theo thứ tự cột. */
export interface SigaSnapshot {
    /** se_1..se_32 (index 0 = se_1). */
    se: number[]
    /** sn_1..sn_20 (index 0 = sn_1). */
    sn: number[]
}

const SE_COLS = Array.from({ length: 32 }, (_, i) => `se_${i + 1}`)
const SN_COLS = Array.from({ length: 20 }, (_, i) => `sn_${i + 1}`)

/** Đọc 歯式 hiện tại; `null` khi bệnh nhân chưa có dòng siga nào. */
export async function readSiga(patNo: number): Promise<SigaSnapshot | null> {
    return withDb(async (c) => {
        const r = await c.query<Record<string, unknown>>(
            `SELECT ${SE_COLS.join(', ')}, ${SN_COLS.join(', ')}
               FROM siga
              WHERE pat_no = $1
              LIMIT 1`,
            [patNo],
        )
        const row = r.rows[0]
        if (!row) return null
        return {
            se: SE_COLS.map((k) => Number(row[k] ?? 0)),
            sn: SN_COLS.map((k) => Number(row[k] ?? 0)),
        }
    })
}

/**
 * Bảo đảm bệnh nhân CÓ dòng siga (app tạo dòng này lúc 患者登録 —
 * `RegisterPatientHandler.cs:204` — nên dữ liệu cũ có thể thiếu).
 * Trả về `true` khi vừa TẠO mới ⇒ testcase nhớ xoá lại ở afterAll.
 */
export async function ensureSigaRow(patNo: number): Promise<boolean> {
    return withDb(async (c) => {
        const r = await c.query(
            `INSERT INTO siga (pat_no)
             SELECT $1
              WHERE NOT EXISTS (
                    SELECT 1 FROM siga WHERE pat_no = $1)`,
            [patNo],
        )
        return (r.rowCount ?? 0) > 0
    })
}

/** Xoá HẲN dòng siga của bệnh nhân — chỉ dùng để dọn dòng do test tự tạo. */
export async function deleteSigaRow(patNo: number): Promise<number> {
    return withDb(async (c) => {
        const r = await c.query('DELETE FROM siga WHERE pat_no = $1', [patNo])
        return r.rowCount ?? 0
    })
}

/**
 * Ghi đè MỘT SỐ răng. Key là số cột 1-based (`{ se: { 11: 0 }, sn: { 4: 5 } }`
 * ⇒ `se_11 = 0, sn_4 = 5`). Chỉ nhận số nguyên để không ghép chuỗi vào SQL.
 */
export async function writeSigaTeeth(
    patNo: number,
    patch: { se?: Record<number, number>; sn?: Record<number, number> },
): Promise<void> {
    const sets: string[] = []
    const values: number[] = []
    for (const [prefix, cols, max] of [
        ['se', patch.se, 32],
        ['sn', patch.sn, 20],
    ] as const) {
        for (const [col, val] of Object.entries(cols ?? {})) {
            const n = Number(col)
            if (!Number.isInteger(n) || n < 1 || n > max) {
                throw new Error(`writeSigaTeeth: cột ${prefix}_${col} ngoài phạm vi 1..${max}`)
            }
            if (!Number.isInteger(val)) {
                throw new Error(`writeSigaTeeth: giá trị ${prefix}_${n} phải là số nguyên`)
            }
            values.push(val)
            sets.push(`${prefix}_${n} = $${values.length + 1}`)
        }
    }
    if (sets.length === 0) return
    await withDb(async (c) => {
        await c.query(
            `UPDATE siga SET ${sets.join(', ')} WHERE pat_no = $1`,
            [patNo, ...values],
        )
    })
}

/** Ghi lại TOÀN BỘ 52 cột từ một snapshot — dùng ở afterAll để trả nguyên trạng. */
export async function restoreSiga(patNo: number, snap: SigaSnapshot): Promise<void> {
    const sets = [
        ...SE_COLS.map((k, i) => `${k} = $${i + 2}`),
        ...SN_COLS.map((k, i) => `${k} = $${i + 34}`),
    ]
    await withDb(async (c) => {
        await c.query(
            `UPDATE siga SET ${sets.join(', ')} WHERE pat_no = $1`,
            [patNo, ...snap.se, ...snap.sn],
        )
    })
}

/**
 * Dọn 処置行 test theo `dsp_trt` — CẦN cho mọi spec có bấm F9 登録.
 *
 * `deleteTreatmentRows` dọn theo vùng `disp_no >= SEED_DISP_BASE`, nhưng ngay khi
 * spec bấm F9 một lần thì `bulk-save` xoá mềm dòng seed rồi CHÈN LẠI với `disp_no`
 * đánh số từ 1 (`SaveTreatmentsHandler.cs:175-196`) ⇒ bản mới rơi ra ngoài vùng
 * test và cleanup theo disp_no hụt, để lại dòng rác mang dáng dữ liệu thật.
 *
 * Vì thế dọn thêm theo (pat_no, trt_dt, trt_cd, dsp_trt) — hẹp đúng bằng chữ ký
 * dòng mà spec tự dựng. Xoá HẲN, kể cả bản đã soft-delete.
 */
export async function deleteTreatmentRowsByDspTrt(
    patNo: number,
    trtDt: string,
    trtCd: number,
    dspTrts: readonly string[],
): Promise<number> {
    if (dspTrts.length === 0) return 0
    return withDb(async (c) => {
        const r = await c.query(
            `DELETE FROM trn_trn
              WHERE pat_no = $1 AND trt_dt = $2 AND trt_cd = $3 AND dsp_trt = ANY($4::text[])`,
            [patNo, trtDt, trtCd, dspTrts],
        )
        return r.rowCount ?? 0
    })
}

/**
 * Dọn mọi dòng của (patNo, trtDt) mang ĐÚNG một ô 部位 — bắt cả những dòng do
 * CHÍNH APP đẻ ra quanh dòng seed.
 *
 * BẪY ĐÃ VẤP: xoá dòng 処置 rồi F9 vẫn còn sót lại **部位病名行** (`trt_cd = 0`,
 * `dsp_trt = ''`, `trt_pt = 0`) — mapper thăng dòng có 部位 lên làm header nhóm và
 * bản port LƯU nó xuống `trn_trn` (WinForm thì không: modSave.cs:237 chỉ ghi
 * `linekbn == "2"`). Dọn theo `dsp_trt` không tóm được nó vì tên rỗng.
 *
 * `buiCol` là số cột 1-based (`bui_11` ⇒ 11). Chỉ nhận số nguyên trong 1..32 để
 * không ghép chuỗi tuỳ ý vào SQL. Xoá HẲN, kể cả bản đã soft-delete.
 */
export async function deleteTreatmentRowsByBui(
    patNo: number,
    trtDt: string,
    buiCol: number,
    buiVal: number,
): Promise<number> {
    if (!Number.isInteger(buiCol) || buiCol < 1 || buiCol > 32) {
        throw new Error(`deleteTreatmentRowsByBui: bui_${buiCol} ngoài phạm vi 1..32`)
    }
    return withDb(async (c) => {
        const r = await c.query(
            `DELETE FROM trn_trn
              WHERE pat_no = $1 AND trt_dt = $2 AND bui_${buiCol} = $3`,
            [patNo, trtDt, buiVal],
        )
        return r.rowCount ?? 0
    })
}

/**
 * Dọn MỌI dòng của (patNo, trtDt) mang một 処置コード — kể cả bản đã soft-delete.
 *
 * Cần cho spec NHẬP 処置 QUA UI: dòng do app tạo mang `dsp_trt` của master (vd
 * 「ＷＺ(歯冠大)」) chứ không phải tên spec tự đặt, nên `deleteTreatmentRowsByDspTrt`
 * không tóm được; và nếu việc thừa kế 部位 hỏng thì `deleteTreatmentRowsByBui`
 * cũng trượt (bui toàn 0). Đây là lưới cuối để không bỏ sót rác.
 *
 * ⚠️ Xoá theo MÃ nên nó cũng cuốn theo dòng THẬT cùng mã trong ĐÚNG ngày đó. Chỉ
 * dùng với mã mà spec đang dựng, và chỉ ở ngày test — `countRealTreatmentRowsInMonth`
 * ở beforeAll đã cảnh báo trước nếu tháng đó có dữ liệu thật.
 */
export async function deleteTreatmentRowsByTrtCd(
    patNo: number,
    trtDt: string,
    trtCd: number,
): Promise<number> {
    return withDb(async (c) => {
        const r = await c.query(
            'DELETE FROM trn_trn WHERE pat_no = $1 AND trt_dt = $2 AND trt_cd = $3',
            [patNo, trtDt, trtCd],
        )
        return r.rowCount ?? 0
    })
}

/** Dọn các 処置行 test đã seed cho (patNo, trtDt). Trả về số dòng đã xoá. */
export async function deleteTreatmentRows(patNo: number, trtDt: string): Promise<number> {
    return withDb(async (c) => {
        const r = await c.query(
            `DELETE FROM trn_trn WHERE pat_no = $1 AND trt_dt = $2 AND disp_no >= ${SEED_DISP_BASE}`,
            [patNo, trtDt],
        )
        return r.rowCount ?? 0
    })
}

// ─── care_insurance (介護保険) — dựng lại CareIns.getCareInsRate ở tầng DB ──────
//
// Dùng cho spec 介護保険一部負担金行: số tiền dòng xám 【介護保険一部負担金 n円】 =
// careScore × 10 × careRate / 100, mà careRate lấy từ
// COMMON/DBAccess/CareInsurance.cs:227 getCareInsRate. Test phải tự tính kỳ vọng
// ở tầng DB — không thể hỏi app, vì đó chính là thứ đang thiếu.

/** Kết quả dò 利用者負担割合: `rate` = null nghĩa là KHÔNG kết luận được. */
export interface CareInsRate {
    /** % (10/20/30…), 0 hợp lệ, null = không xác định được → test bỏ qua assert số tiền. */
    rate: number | null
    /** Nguồn đã dùng — in ra log để người đọc biết con số kỳ vọng ở đâu ra. */
    source: string
}

/** So sánh ngày theo yyyy-mm-dd (WinForm so bằng chuỗi — CareInsurance.cs:236). */
function isoDay(v: unknown): string {
    if (v instanceof Date) {
        return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`
    }
    return v == null ? '' : String(v).slice(0, 10)
}

/**
 * 利用者負担割合 áp dụng cho (patNo, onDate) — port của `CareIns.getCareInsRate`
 * (CareInsurance.cs:227-266) + `calcCareInsData` (:197-217):
 *
 *  1. Lấy bản 認定 CUỐI CÙNG có `care_st_dt <= onDate` (dừng ở bản đầu tiên trễ hơn).
 *  2. Bản đó có 公費 (`pubexp_def_no` khác rỗng) → dò `acc_rate_1/2` theo cửa sổ
 *     `acc_rate_st_dt_i … acc_rate_ed_dt_i`.
 *  3. Không ra → dò ngược từ bản mới nhất, `bur_rate_1/2` theo cửa sổ của nó.
 *  4. Vẫn không ra → fallback của MỌI call-site WinForm: `INSURE.acc_rate == 0 ? 0 : 10`.
 *     Ở đây không dựng lại `GetValidSubCode2` (chọn 枝番 hợp lệ theo ngày) nên chỉ
 *     kết luận khi TẤT CẢ 枝番 của bệnh nhân cùng phía: toàn 0 → 0, toàn khác 0 → 10.
 *     Lẫn lộn → trả null (không đoán).
 *
 * Lưu ý `care_ed_dt` KHÔNG được xét — đúng như bản gốc (認定 hết hạn vẫn ra rate).
 */
export async function careInsRateFor(patNo: number, onDate: string): Promise<CareInsRate> {
    return withDb(async (c) => {
        const d = onDate.slice(0, 10)
        const care = await c.query<Record<string, unknown>>(
            `SELECT care_no, care_st_dt, pubexp_def_no,
                    bur_rate_1, bur_rate_st_dt_1, bur_rate_ed_dt_1,
                    bur_rate_2, bur_rate_st_dt_2, bur_rate_ed_dt_2,
                    acc_rate_1, acc_rate_st_dt_1, acc_rate_ed_dt_1,
                    acc_rate_2, acc_rate_st_dt_2, acc_rate_ed_dt_2
               FROM care_insurance
              WHERE pat_no = $1
              ORDER BY care_no`,
            [patNo],
        )

        // (1) bản 認定 hiệu lực — dừng ở bản đầu tiên có care_st_dt > onDate.
        let effective: Record<string, unknown> | null = null
        for (const row of care.rows) {
            const st = isoDay(row['care_st_dt'])
            if (st === '') continue
            if (st > d) break
            effective = row
        }

        const inWindow = (row: Record<string, unknown>, kind: 'bur' | 'acc', i: 1 | 2) => {
            const v = row[`${kind}_rate_${i}`]
            if (v == null || String(v).trim() === '') return null
            const st = isoDay(row[`${kind}_rate_st_dt_${i}`])
            const ed = isoDay(row[`${kind}_rate_ed_dt_${i}`])
            if (st === '' || ed === '') return null
            return st <= d && d <= ed ? Number(v) : null
        }

        // (2) 公費 → acc_rate.
        if (effective && String(effective['pubexp_def_no'] ?? '').trim() !== '') {
            for (const i of [1, 2] as const) {
                const r = inWindow(effective, 'acc', i)
                if (r != null) {
                    return { rate: r, source: `care_insurance.acc_rate_${i} (公費, care_no=${String(effective['care_no'])})` }
                }
            }
        }

        // (3) bur_rate, dò ngược từ bản mới nhất.
        for (let k = care.rows.length - 1; k >= 0; k--) {
            const row = care.rows[k]!
            for (const i of [1, 2] as const) {
                const r = inWindow(row, 'bur', i)
                if (r != null) {
                    return { rate: r, source: `care_insurance.bur_rate_${i} (care_no=${String(row['care_no'])})` }
                }
            }
        }

        // (4) fallback INSURE.acc_rate.
        const ins = await c.query<{ acc_rate: number }>(
            'SELECT DISTINCT acc_rate FROM insurance WHERE pat_no = $1',
            [patNo],
        )
        const rates = ins.rows.map((r) => Number(r.acc_rate))
        if (rates.length === 0) return { rate: null, source: 'không có dòng insurance nào' }
        if (rates.every((r) => r === 0)) return { rate: 0, source: 'fallback INSURE.acc_rate = 0' }
        if (rates.every((r) => r !== 0)) {
            return { rate: 10, source: `fallback INSURE.acc_rate != 0 → 10% (acc_rate: ${rates.join('/')})` }
        }
        return {
            rate: null,
            source: `INSURE.acc_rate lẫn 0 và khác 0 (${rates.join('/')}) — cần GetValidSubCode2 mới chốt được`,
        }
    })
}

/**
 * Tổng 点数 (Σ trt_pt × trt_cnt) đã LƯU của một ngày, lọc theo `jihi_flg`.
 *
 * `{ eq: 3 }` = phần 介護 — thứ PHẢI nằm NGOÀI 日計 và chỉ hiện ở dòng
 * 【介護保険一部負担金】; `{ not: 3 }` = phần còn lại, thứ 日計 được phép cộng
 * (modAcc.DispDayPoint chỉ cộng insPayDatas — modAcc.cs:132-212).
 */
export async function dayScoreByJihiFlg(
    patNo: number,
    trtDt: string,
    filter: { eq: number } | { not: number },
): Promise<number> {
    const [cond, value] = 'eq' in filter ? ['jihi_flg = $3', filter.eq] : ['jihi_flg <> $3', filter.not]
    return withDb(async (c) => {
        const r = await c.query<{ n: string | null }>(
            `SELECT COALESCE(SUM(trt_pt * trt_cnt), 0)::text AS n
               FROM trn_trn
              WHERE pat_no = $1 AND trt_dt = $2 AND ${cond}`,
            [patNo, trtDt, value],
        )
        return Number(r.rows[0]?.n ?? 0)
    })
}

// ─── rx_sharing_view_history (電子カルテ情報共有サービス frm201045) ──────────────
//
// Bảng legacy (SIM2025), KHÔNG có audit/soft-delete kiểu ITenantAudited: xoá mềm
// chính là cột `delete_date`. Khoá chính là `id` (uuidv7). "Chưa xoá" = `delete_date`
// NULL (f6303c7fe, 2026-10-21 — trước đó web dùng sentinel 1900-01-01 của WinForm;
// ETL legacy-import đổi 1900 → NULL).
//
// Bảng thường RỖNG ở môi trường dev (chỉ có dữ liệu khi đã gọi OQS thật), nên
// mọi testcase soi lưới/削除/PDF đều phải TỰ seed rồi tự dọn.
//
// `pat_no` là VARCHAR(20) (không phải int như hầu hết bảng khác) — truyền chuỗi.

export interface RxSharingSeedRow {
    /** OQS_IF_ID: '21' 薬剤情報 / '23' 特定健診 / '31' 臨床情報 (khác = không thuộc tab nào). */
    ifId: string
    reqDt: Date
    /** 取得期間 開始 — WinForm InsertRecord ép về NGÀY ĐẦU THÁNG. */
    startDate: string
    endDate: string
    /** null = chưa xoá (ghi sentinel 1900-01-01). */
    deleteDate?: Date | null
    /** Nội dung PDF; rỗng = đã bị xoá (WinForm set PDF = NULL, cột PG là NOT NULL). */
    pdf?: Buffer
}

export interface RxSharingRow {
    if_id: string
    req_dt: Date
    start_date: Date
    end_date: Date
    delete_date: Date | null
    pdf_len: number
}

/** PDF tối thiểu để iframe preview có cái mà tải — nội dung KHÔNG được assert. */
export const MINIMAL_PDF = Buffer.from(
    '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n' +
        '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n' +
        '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]>>endobj\n' +
        'trailer<</Root 1 0 R>>\n%%EOF\n',
    'latin1',
)

/**
 * Seed các dòng 閲覧履歴 cho một bệnh nhân. Idempotent theo (pat_no, if_id,
 * req_dt): xoá mọi biến thể delete_date của đúng các khoá sắp chèn rồi mới chèn,
 * nên chạy lại test sau khi F8 削除 đã đổi delete_date vẫn sạch.
 */
export async function seedRxSharingViewHistory(
    patNo: string,
    rows: RxSharingSeedRow[],
): Promise<void> {
    await withDb(async (c) => {
        for (const r of rows) {
            await c.query(
                'DELETE FROM rx_sharing_view_history WHERE pat_no = $1 AND if_id = $2 AND req_dt = $3',
                [patNo, r.ifId, r.reqDt],
            )
            await c.query(
                `INSERT INTO rx_sharing_view_history
                     (pat_no, if_id, req_dt, delete_date, start_date, end_date, pdf)
                 VALUES ($1, $2, $3, $4, $5, $6, $7)`,
                [
                    patNo,
                    r.ifId,
                    r.reqDt,
                    r.deleteDate ?? null,
                    r.startDate,
                    r.endDate,
                    // The column holds the GZip of the PDF (PDFHelper.ConvertPdfToBlob); an empty one is a deleted row's.
                    gzipPdf(r.pdf ?? MINIMAL_PDF),
                ],
            )
        }
    })
}

function gzipPdf(pdf: Buffer): Buffer {
    return pdf.length === 0 ? pdf : gzipSync(pdf)
}

/** Mọi dòng 閲覧履歴 của bệnh nhân, req_dt giảm dần (đúng thứ tự GetRecords). */
export async function listRxSharingViewHistory(patNo: string): Promise<RxSharingRow[]> {
    return withDb(async (c) => {
        const r = await c.query<RxSharingRow>(
            `SELECT if_id, req_dt, start_date, end_date, delete_date,
                    length(pdf)::int AS pdf_len
             FROM rx_sharing_view_history
             WHERE pat_no = $1
             ORDER BY req_dt DESC`,
            [patNo],
        )
        return r.rows
    })
}

/**
 * Dọn các dòng test theo ĐÚNG danh sách req_dt đã seed (mọi delete_date của
 * chúng). Không xoá theo pat_no để tránh chạm dữ liệu OQS thật nếu có.
 */
export async function deleteRxSharingViewHistory(
    patNo: string,
    reqDts: Date[],
): Promise<number> {
    if (reqDts.length === 0) return 0
    return withDb(async (c) => {
        const r = await c.query(
            'DELETE FROM rx_sharing_view_history WHERE pat_no = $1 AND req_dt = ANY($2::timestamptz[])',
            [patNo, reqDts],
        )
        return r.rowCount ?? 0
    })
}

// ─── kon (根数) ───────────────────────────────────────────────────────────────
//
// Anh em song sinh của `siga`: 1 dòng / bệnh nhân (`ux_kon_active` trên pat_no,
// lọc deleted_at IS NULL), `ekon_1..ekon_32` (永久歯) + `nkon_1..nkon_20` (乳歯),
// TẤT CẢ đều nullable smallint (schema.sql:3576 — KHÁC `siga` vốn NOT NULL có
// DEFAULT). "Chưa đặt" = NULL, và đó là lý do `readKon` giữ nguyên `null` thay vì
// quy về 0: 0 root ≠ chưa biết số root.
//
// Ai ghi cột này (WinForm):
//   · frm203016.cs:1144-1163 `SigaChg` case 122/3 — ＥＭＲ(４根) ⇒ `EKon{i+1} = 4`
//     ngay lúc CHỐT 処置 (input-time);
//   · modSave.cs:770-808 `SigaChg_Save` case 122/3 — ghi LẠI đúng thế ở F9;
//   · modSave.cs:906-972 case 179/5 分割抜歯 — `EKon{i+1} = 残根数` (hFG1[74]);
//   · modSave.cs:4714-4743 `Restore_Kon` — trả toàn bộ 52 cột về snapshot khi
//     người dùng chọn 「いいえ」 ở dirty gate.
// Bản port mới chỉ có nhánh 179/5 (`ToothStatusChangeCalculator.ApplyKon`).

/** Một dòng `kon`. `null` = cột đang NULL (chưa đặt), KHÁC hẳn 0. */
export interface KonSnapshot {
    /** ekon_1..ekon_32 (index 0 = ekon_1). */
    ekon: (number | null)[]
    /** nkon_1..nkon_20 (index 0 = nkon_1). */
    nkon: (number | null)[]
}

const EKON_COLS = Array.from({ length: 32 }, (_, i) => `ekon_${i + 1}`)
const NKON_COLS = Array.from({ length: 20 }, (_, i) => `nkon_${i + 1}`)

/** Đọc 根数 hiện tại; `null` khi bệnh nhân chưa có dòng kon nào. */
export async function readKon(patNo: number): Promise<KonSnapshot | null> {
    return withDb(async (c) => {
        const r = await c.query<Record<string, unknown>>(
            `SELECT ${EKON_COLS.join(', ')}, ${NKON_COLS.join(', ')}
               FROM kon
              WHERE pat_no = $1
              LIMIT 1`,
            [patNo],
        )
        const row = r.rows[0]
        if (!row) return null
        const pick = (k: string) => (row[k] == null ? null : Number(row[k]))
        return { ekon: EKON_COLS.map(pick), nkon: NKON_COLS.map(pick) }
    })
}

/**
 * Bảo đảm bệnh nhân CÓ dòng kon. Trả `true` khi vừa TẠO mới ⇒ afterAll nhớ xoá.
 *
 * Lưu ý: KHÁC `siga`, `RegisterPatientHandler` KHÔNG tạo dòng `kon` lúc 患者登録
 * (grep `Kons.Add` = 0 hit) — nên với đa số bệnh nhân hàm này sẽ trả `true`.
 */
export async function ensureKonRow(patNo: number): Promise<boolean> {
    return withDb(async (c) => {
        const r = await c.query(
            `INSERT INTO kon (pat_no)
             SELECT $1
              WHERE NOT EXISTS (
                    SELECT 1 FROM kon WHERE pat_no = $1)`,
            [patNo],
        )
        return (r.rowCount ?? 0) > 0
    })
}

/** Xoá HẲN dòng kon của bệnh nhân — chỉ dùng để dọn dòng do test tự tạo. */
export async function deleteKonRow(patNo: number): Promise<number> {
    return withDb(async (c) => {
        const r = await c.query('DELETE FROM kon WHERE pat_no = $1', [patNo])
        return r.rowCount ?? 0
    })
}

/**
 * Ghi đè MỘT SỐ cột 根数. Key là số cột 1-based
 * (`{ ekon: { 11: null } }` ⇒ `ekon_11 = NULL`). `null` là giá trị HỢP LỆ và
 * chính là cách dựng trạng thái xuất phát "chưa đặt 根数".
 */
export async function writeKonTeeth(
    patNo: number,
    patch: { ekon?: Record<number, number | null>; nkon?: Record<number, number | null> },
): Promise<void> {
    const sets: string[] = []
    const values: (number | null)[] = []
    for (const [prefix, cols, max] of [
        ['ekon', patch.ekon, 32],
        ['nkon', patch.nkon, 20],
    ] as const) {
        for (const [col, val] of Object.entries(cols ?? {})) {
            const n = Number(col)
            if (!Number.isInteger(n) || n < 1 || n > max) {
                throw new Error(`writeKonTeeth: cột ${prefix}_${col} ngoài phạm vi 1..${max}`)
            }
            if (val !== null && !Number.isInteger(val)) {
                throw new Error(`writeKonTeeth: giá trị ${prefix}_${n} phải là số nguyên hoặc null`)
            }
            values.push(val)
            sets.push(`${prefix}_${n} = $${values.length + 1}::smallint`)
        }
    }
    if (sets.length === 0) return
    await withDb(async (c) => {
        await c.query(
            `UPDATE kon SET ${sets.join(', ')} WHERE pat_no = $1`,
            [patNo, ...values],
        )
    })
}

/** Ghi lại TOÀN BỘ 52 cột từ một snapshot — dùng ở afterAll để trả nguyên trạng. */
export async function restoreKon(patNo: number, snap: KonSnapshot): Promise<void> {
    const sets = [
        ...EKON_COLS.map((k, i) => `${k} = $${i + 2}::smallint`),
        ...NKON_COLS.map((k, i) => `${k} = $${i + 34}::smallint`),
    ]
    await withDb(async (c) => {
        await c.query(
            `UPDATE kon SET ${sets.join(', ')} WHERE pat_no = $1`,
            [patNo, ...snap.ekon, ...snap.nkon],
        )
    })
}

// ─── trt_state (tiến trình STEP của bệnh nhân) ───────────────────────────────
//
// Bảng CHUẨN HOÁ: mỗi ô một dòng `(pat_no, bui_idx, pos_idx, value)`, ô = 0 thì
// KHÔNG có dòng (SaveGridAsync bỏ qua ô 0, GetAsync mặc định ô thiếu là 0). Vì
// vậy đọc phải dựng lại vector 32 ô chứ không `SELECT *` rồi đếm.

/** MouthConstants.AdultBuiCount — số 部位 của một 種別. */
export const TRT_STATE_POS_COUNT = 32

/** Vector 32 ô của một 種別 (bui_idx 1..15); ô không có dòng = 0. */
export async function readTrtStateRow(patNo: number, buiIdx: number): Promise<number[]> {
    return withDb(async (c) => {
        const r = await c.query<{ pos_idx: number; value: number }>(
            `SELECT pos_idx, value
               FROM trt_state
              WHERE pat_no = $1 AND bui_idx = $2`,
            [patNo, buiIdx],
        )
        const row = Array<number>(TRT_STATE_POS_COUNT).fill(0)
        for (const x of r.rows) {
            const i = Number(x.pos_idx) - 1
            if (i >= 0 && i < TRT_STATE_POS_COUNT) row[i] = Number(x.value)
        }
        return row
    })
}

/**
 * Ghi giá trị cho MỘT SỐ ô của một 種別 — dùng ở `afterAll` để trả lại nguyên
 * trạng những ô mà spec đã sửa qua UI.
 *
 * Bắt chước `TrtStateCommands.SaveGridAsync`: ô đã có dòng thì UPDATE (kể cả về
 * 0 — BE cũng để lại dòng value=0 chứ không xoá), ô chưa có dòng và giá trị khác
 * 0 thì INSERT. KHÔNG xoá dòng nào, nên không làm mất `id`/`created_at` của dữ
 * liệu có sẵn.
 */
export async function writeTrtStateCells(
    patNo: number,
    buiIdx: number,
    cells: ReadonlyArray<{ posIdx: number; value: number }>,
): Promise<number> {
    if (cells.length === 0) return 0
    return withDb(async (c) => {
        let n = 0
        for (const cell of cells) {
            const upd = await c.query(
                `UPDATE trt_state SET value = $4, updated_at = now()
                  WHERE pat_no = $1 AND bui_idx = $2 AND pos_idx = $3`,
                [patNo, buiIdx, cell.posIdx, cell.value],
            )
            if ((upd.rowCount ?? 0) > 0) {
                n += upd.rowCount ?? 0
                continue
            }
            if (cell.value === 0) continue
            const ins = await c.query(
                `INSERT INTO trt_state (pat_no, bui_idx, pos_idx, value) VALUES ($1, $2, $3, $4)`,
                [patNo, buiIdx, cell.posIdx, cell.value],
            )
            n += ins.rowCount ?? 0
        }
        return n
    })
}

// ─── ガイド STEP (pac_nam + pag_trt + pac_tbl) — seed tạm ─────────────────────
//
// Vì sao cần: mắt xích 「số gõ trong Ｓｔｅｐ編集 → danh sách Shift+F4」 chỉ quan
// sát được từ ngoài khi có ÍT NHẤT HAI ガイド STEP hiện được, với `pac_step` khác
// nhau. Master thật của tenant chỉ có một dòng trong dải STEP, lại thêm nhánh
// fallback (`GuidQueries.ListStepAsync` :139-160, port modGuid1.cs:134-138 — lọc
// ra rỗng thì BỎ lọc và trả cả dải) nên MỌI giá trị đều cho cùng một danh sách:
// không kết luận được gì. Seed hai ガイド là cách duy nhất dựng được trạng thái
// phân biệt được.
//
// Một ガイド STEP 「hiện được」 phải đủ BA bảng (ListStepAsync):
//   pac_nam   guid_cd ∈ [1000,1999] + pac_step_01 = mã bước dẫn TỚI nó
//   pag_trt   ≥ 1 dòng            → thoả `EXISTS view_pag_trt_active`
//   pac_tbl   1 dòng dis_cd       → thoả điều kiện phạm vi 病名
//
// dis_cd của pac_tbl để 9999 (`PacGuideCodeRange.UniversalDisCdWildcard`):
// `BuildDisPredicate` luôn nối 9999 vào danh sách 病名 nên ガイド seed hiện với
// MỌI 病名 — spec khỏi phụ thuộc hồ sơ test có đúng 病名 nào.
//
// LUÔN dọn bằng `deleteStepGuides()` ở afterAll. Nếu một lần chạy bị kill giữa
// chừng thì dòng seed còn lại; dọn tay:
//   DELETE FROM t_tenant1.pac_nam WHERE guid_cd BETWEEN 1900 AND 1999;
//   DELETE FROM t_tenant1.pag_trt WHERE guid_cd BETWEEN 1900 AND 1999;
//   DELETE FROM t_tenant1.pac_tbl WHERE guid_cd BETWEEN 1900 AND 1999;

/** Dải guid_cd dành riêng cho ガイド seed — nằm cuối dải STEP để né master thật. */
export const SEED_STEP_GUID_MIN = 1900
export const SEED_STEP_GUID_MAX = 1999

export interface SeedStepGuideInput {
    /** Phải nằm trong [SEED_STEP_GUID_MIN, SEED_STEP_GUID_MAX]. */
    guidCd: number
    /** 名称 hiện ở cột 名称 của tab ガイド (pac_nam.guid_nm, varchar 50). */
    guidNm: string
    /** Giá trị trt_state sẽ trỏ tới ガイド này — ghi vào `pac_step_01`. */
    stepFrom: number
}

/**
 * Seed các ガイド STEP tạm. Ném lỗi nếu guid_cd nằm ngoài dải seed, hoặc dải đó
 * đang bị master THẬT chiếm (tránh xoá nhầm dữ liệu của tenant).
 * Trả về số ガイド đã tạo.
 */
export async function seedStepGuides(rows: readonly SeedStepGuideInput[]): Promise<number> {
    if (rows.length === 0) return 0
    for (const r of rows) {
        if (r.guidCd < SEED_STEP_GUID_MIN || r.guidCd > SEED_STEP_GUID_MAX) {
            throw new Error(
                `seedStepGuides: guid_cd ${r.guidCd} ngoài dải seed ` +
                    `[${SEED_STEP_GUID_MIN}, ${SEED_STEP_GUID_MAX}] — từ chối để không đụng master thật.`,
            )
        }
    }
    return withDb(async (c) => {
        // Dòng pag_trt nguồn: chỉ cần TỒN TẠI để thoả EXISTS. Chép trt_cd/trt_sb
        // của một dòng có thật thay vì bịa số, để nếu ai đó mở thử
        // ガイド処置選択 thì nó vẫn tra được master chứ không nổ.
        const src = await c.query<{ trt_cd: number; trt_sb: number }>(
            `SELECT trt_cd, trt_sb FROM pag_trt
              WHERE trt_cd IS NOT NULL AND trt_sb IS NOT NULL
              ORDER BY pag_id LIMIT 1`,
        )
        const srcRow = src.rows[0]
        if (!srcRow) return 0

        let n = 0
        for (const r of rows) {
            const clash = await c.query<{ guid_nm: string | null }>(
                'SELECT guid_nm FROM pac_nam WHERE guid_cd = $1 LIMIT 1',
                [r.guidCd],
            )
            const existing = clash.rows[0]
            if (existing && (existing.guid_nm ?? '') !== r.guidNm) {
                throw new Error(
                    `seedStepGuides: guid_cd ${r.guidCd} đã có trong pac_nam với tên ` +
                        `「${existing.guid_nm}」 — dải seed đang bị master thật chiếm. ` +
                        'Đổi TEST_STEP_GUID_BASE sang dải trống rồi chạy lại.',
                )
            }

            // Dọn tàn dư của lần chạy trước (bị kill giữa chừng) rồi tạo mới.
            await c.query('DELETE FROM pac_nam WHERE guid_cd = $1', [r.guidCd])
            await c.query('DELETE FROM pag_trt WHERE guid_cd = $1', [r.guidCd])
            await c.query('DELETE FROM pac_tbl WHERE guid_cd = $1', [r.guidCd])

            await c.query(
                'INSERT INTO pac_nam (guid_cd, guid_nm, pac_step_01) VALUES ($1, $2, $3)',
                [r.guidCd, r.guidNm, r.stepFrom],
            )
            await c.query(
                'INSERT INTO pag_trt (guid_cd, trt_cd, trt_sb, flg1) VALUES ($1, $2, $3, 1)',
                [r.guidCd, srcRow.trt_cd, srcRow.trt_sb],
            )
            await c.query('INSERT INTO pac_tbl (dis_cd, dis_sb, guid_cd) VALUES (9999, 0, $1)', [
                r.guidCd,
            ])
            n++
        }
        return n
    })
}

/** Xoá HẲN các ガイド đã seed khỏi cả ba bảng. Bỏ qua guid_cd ngoài dải seed. */
export async function deleteStepGuides(guidCds: readonly number[]): Promise<number> {
    const safe = guidCds.filter((cd) => cd >= SEED_STEP_GUID_MIN && cd <= SEED_STEP_GUID_MAX)
    if (safe.length === 0) return 0
    return withDb(async (c) => {
        let n = 0
        for (const table of ['pac_nam', 'pag_trt', 'pac_tbl']) {
            const r = await c.query(`DELETE FROM ${table} WHERE guid_cd = ANY($1::int[])`, [safe])
            n += r.rowCount ?? 0
        }
        return n
    })
}

// ─── mst_trt lookup (đọc, KHÔNG seed) ────────────────────────────────────────
//
// Master 処置 chia theo BẢN hiệu lực theo ngày (`view_mst_trt_ver_active`), và
// 改定 có thể BỎ hẳn một mã. Spec nào bám vào một mã cụ thể (185 歯根嚢胞摘出手術,
// 122/3 ＥＭＲ(４根)…) phải TỰ hỏi master trước rồi mới kết luận — nếu không, mã bị
// gỡ khỏi bản đang áp dụng sẽ làm test đỏ với thông báo sai hoàn toàn ("app thiếu
// chức năng" trong khi thật ra "tháng này không có mã đó").

export interface MstTrtRow {
    trtCd: number
    trtSb: number
    /** 処置名称 (cột `trt_nm`) — chuỗi hiện ở lưới 処置選択. */
    trtNm: string
    /** レセ名称 (cột `cct_nm`) — chuỗi ghi xuống `dsp_trt` khi chốt. */
    cctNm: string
    /** 点数 一般 (cột `score1`). */
    score1: number
}

/**
 * Tra các 枝番 của một 処置コード trong bản master hiệu lực cho `onDate`
 * (yyyy-mm-dd). Mảng rỗng = mã đó KHÔNG tồn tại ở tháng đó.
 */
export async function findMstTrt(onDate: string, trtCd: number): Promise<MstTrtRow[]> {
    return withDb(async (c) => {
        const ver = await c.query<{ version_id: string }>(
            `SELECT version_id
               FROM mst_trt_ver
              WHERE table_name LIKE 'MST_TRT%'
                AND start_date <= $1::timestamptz
                AND end_date   >= $1::timestamptz
              ORDER BY start_date DESC
              LIMIT 1`,
            [`${onDate}T00:00:00+09:00`],
        )
        const versionId = ver.rows[0]?.version_id
        if (!versionId) return []

        const r = await c.query<Record<string, unknown>>(
            `SELECT trt_cd, trt_sb, trt_nm, cct_nm, score1
               FROM mst_trt
              WHERE version_id = $1 AND trt_cd = $2
              ORDER BY trt_sb`,
            [versionId, trtCd],
        )
        return r.rows.map((row) => ({
            trtCd: Number(row['trt_cd'] ?? 0),
            trtSb: Number(row['trt_sb'] ?? 0),
            trtNm: String(row['trt_nm'] ?? '').trim(),
            cctNm: String(row['cct_nm'] ?? '').trim(),
            score1: Number(row['score1'] ?? 0),
        }))
    })
}

// ─── pac_mst (処置パック) — パック nào chứa một mã 処置 ở slot nào ──────────────
//
// Vì sao cần: spec parity của パック処置選択 phải mở ĐÚNG パック có chứa mã đang đo
// (vd 116-7 歯管). Cột 「No.」 trên tab パック là SỐ THỨ TỰ hiển thị chứ không phải
// `pac_cd` (frm203002.cs:2033), nên không suy được từ DOM là パック nào chứa gì —
// phải tra pac_mst. Trả về cả `pacNm` để spec click dòng THEO TÊN (ổn định hơn
// theo chỉ số) và cả `pacCd` để đối chiếu với cụm 「パック番号」 của dialog.

/** Số slot `dis_cd_NN` của một dòng pac_mst (frm203014 duyệt đủ 20). */
const PAC_SLOT_COUNT = 20

export interface PacWithSlot {
    pacCd: number
    pacNm: string
    /** Vị trí slot (1..20) khớp (trtCd, trtSb) — thứ tự này cũng là thứ tự dialog in ra. */
    slotIdx: number
}

/**
 * Các パック đang hiệu lực có slot đúng bằng (`trtCd`, `trtSb`), sắp theo `pac_cd`.
 * Mảng rỗng = tenant không có パック nào chứa mã đó ⇒ spec phải skip có lý do.
 */
export async function findPacsWithTrtSlot(
    trtCd: number,
    trtSb: number,
): Promise<PacWithSlot[]> {
    // Tên cột sinh từ chỉ số vòng lặp (không phải input người dùng) nên nội suy an toàn.
    const slots = Array.from(
        { length: PAC_SLOT_COUNT },
        (_, i) => {
            const nn = String(i + 1).padStart(2, '0')
            return `(${i + 1}, p.dis_cd_${nn}, p.dis_sb_${nn})`
        },
    ).join(', ')
    return withDb(async (c) => {
        const r = await c.query<Record<string, unknown>>(
            `SELECT p.pac_cd, p.pac_nm, s.idx
               FROM pac_mst p
               CROSS JOIN LATERAL (VALUES ${slots}) AS s(idx, dis_cd, dis_sb)
              WHERE s.dis_cd = $1 AND s.dis_sb = $2
              ORDER BY p.pac_cd, s.idx`,
            [trtCd, trtSb],
        )
        return r.rows.map((row) => ({
            pacCd: Number(row['pac_cd'] ?? 0),
            pacNm: String(row['pac_nm'] ?? '').trim(),
            slotIdx: Number(row['idx'] ?? 0),
        }))
    })
}

// ─── insurance (患者保険情報) — 枝番 có hiệu lực tại một 診療日 ────────────────
//
// WinForm `modPat.GetValidSubCode2` (modPat.cs:205-222) duyệt danh sách 枝番 theo
// `pat_br` TĂNG DẦN rồi dừng ở 枝番 đầu tiên có 資格取得年月日 (`br_dt`) LỚN HƠN 基準日
// ⇒ 枝番 có hiệu lực = cái MỚI NHẤT đã lấy tư cách vào hoặc trước ngày đó. KHÔNG phải
// `MAX(pat_br)`, và cũng KHÔNG phải cửa sổ 保険適用期間 (`med_st_dt`/`med_ed_dt`).
//
// Spec cần đọc chính bảng này để TỰ TÍNH kỳ vọng: hardcode dis_flg vào test sẽ xanh
// giả ở tenant khác, còn tính từ dữ liệu thật thì assert vẫn là assert (Rule 15).

export interface InsuranceBranch {
    patBr: number
    /** 資格取得年月日 — null = 「取得日不明」, luôn coi là đã có hiệu lực. */
    brDt: string | null
    /** 保険適用期間 — CHỈ để chứng minh nó KHÔNG tham gia việc chọn 枝番. */
    medStDt: string | null
    medEdDt: string | null
    /** 身障者フラグ — >= 1 mở dòng 105 特１/特２ (modSave.cs:3097 / :3167). */
    disFlg: number
    /** 老人フラグ — == 1 chuyển cột điểm sang score3 (modSave.cs:3389). */
    oldFlg: number
}

/** Mọi 枝番 còn sống của một bệnh nhân, theo `pat_br` tăng dần. */
export async function insuranceBranches(patNo: number): Promise<InsuranceBranch[]> {
    return withDb(async (c) => {
        const r = await c.query<Record<string, unknown>>(
            `SELECT pat_br, br_dt, med_st_dt, med_ed_dt, dis_flg, old_flg
               FROM insurance
              WHERE pat_no = $1
              ORDER BY pat_br`,
            [patNo],
        )
        return r.rows.map((row) => ({
            patBr: Number(row['pat_br'] ?? 0),
            brDt: row['br_dt'] === null || row['br_dt'] === undefined ? null : isoDay(row['br_dt']),
            medStDt:
                row['med_st_dt'] === null || row['med_st_dt'] === undefined
                    ? null
                    : isoDay(row['med_st_dt']),
            medEdDt:
                row['med_ed_dt'] === null || row['med_ed_dt'] === undefined
                    ? null
                    : isoDay(row['med_ed_dt']),
            disFlg: Number(row['dis_flg'] ?? 0),
            oldFlg: Number(row['old_flg'] ?? 0),
        }))
    })
}

/**
 * 枝番 có hiệu lực tại `onDate` theo đúng luật của `GetValidSubCode2`.
 * `null` = bệnh nhân không có 枝番 nào lấy tư cách vào/trước ngày đó.
 */
export function branchInForceOn(
    branches: readonly InsuranceBranch[],
    onDate: string,
): InsuranceBranch | null {
    const valid = branches.filter((b) => b.brDt === null || b.brDt <= onDate)
    if (valid.length === 0) return null
    // Mới nhất theo br_dt; trùng ngày thì 枝番 lớn hơn thắng (WinForm duyệt tăng dần
    // và giữ cái cuối cùng khớp). br_dt null xếp thấp nhất — 枝番 có ngày luôn hơn.
    return valid.reduce((best, b) =>
        (b.brDt ?? '') > (best.brDt ?? '') || ((b.brDt ?? '') === (best.brDt ?? '') && b.patBr > best.patBr)
            ? b
            : best,
    )
}

// ─── person (患者マスタ) — 担当医 / 衛生士 dùng làm fallback của 患者確定 ──────
//
// `frm203001.defData` lấy `person.dr` / `person.staff` khi combo Dr./衛生士 để
// trống. Spec cần biết TRƯỚC giá trị thật của bệnh nhân mới assert được URL
// `drNo=` — hardcode một số sẽ xanh giả ở dataset khác.
//
// BE map 0 → null khi trả ra API (PatInfoDataMapper.cs:42), nên ở đây 0 và null
// đều được coi là "chưa gán" và trả về `null`.

export interface PersonAttending {
    /** `person.att_dr` — 0 / null đều thành null. */
    attDr: number | null
    /** `person.att_st` — 0 / null đều thành null. Lưu ý 100 là 無所属「－」, KHÔNG phải chưa gán. */
    attSt: number | null
}

/** Đọc 担当医 / 衛生士 của một bệnh nhân. `null` = không có dòng person. */
export async function personAttending(patNo: number): Promise<PersonAttending | null> {
    return withDb(async (c) => {
        const r = await c.query<{ att_dr: number | null; att_st: number | null }>(
            `SELECT att_dr, att_st FROM person WHERE pat_no = $1 LIMIT 1`,
            [patNo],
        )
        const row = r.rows[0]
        if (!row) return null
        const norm = (v: number | null) => (v === null || Number(v) === 0 ? null : Number(v))
        return { attDr: norm(row.att_dr), attSt: norm(row.att_st) }
    })
}

/** Một 患者番号 CÓ 担当医 và một 患者番号 KHÔNG có — hai nhánh của E00027「ドクター」. */
export async function findPatientsByAttDr(): Promise<{ withDr: number | null; withoutDr: number | null }> {
    return withDb(async (c) => {
        const withDr = await c.query<{ pat_no: number }>(
            `SELECT pat_no FROM person WHERE COALESCE(att_dr, 0) > 0 ORDER BY pat_no LIMIT 1`,
        )
        const withoutDr = await c.query<{ pat_no: number }>(
            `SELECT pat_no FROM person WHERE COALESCE(att_dr, 0) = 0 ORDER BY pat_no LIMIT 1`,
        )
        return {
            withDr: withDr.rows[0] ? Number(withDr.rows[0].pat_no) : null,
            withoutDr: withoutDr.rows[0] ? Number(withoutDr.rows[0].pat_no) : null,
        }
    })
}

/**
 * Một bệnh nhân CÓ 担当医 và CHƯA có dòng 受付 nào còn sống — chỗ duy nhất seed
 * được một dòng mang `user_no = 0`.
 *
 * `ux_wait_active` là unique theo `pat_no` trên các dòng chưa xoá, nên bệnh nhân
 * đã được tiếp nhận (thật, hoặc do testcase khác seed) thì `ensureWaitRow` sẽ
 * DÙNG LẠI dòng có sẵn và trả về `user_no` của nó — không còn là 0 nữa. Vì thế
 * phải loại sẵn ở đây thay vì thử rồi hỏng.
 *
 * `exclude` là bệnh nhân đã dùng cho nhánh 「user_no hợp lệ」, phải khác.
 *
 * Vì sao cần: WinForm ở nhánh `selRow` kiểm SỰ TỒN TẠI CỦA CỘT `user_no` chứ
 * không kiểm giá trị (`dt.Columns.Contains("user_no")`, frm203001.cs:698), nên
 * dòng mang 0 làm nó chặn E00027; bản web thì `waitRowUserNo || patientAttDr`
 * nên rơi về 担当医 và mở được màn. Đó là một điểm lệch, và đây là dữ liệu dựng nó.
 */
export async function findPatientForZeroWaitRow(
    exclude: number,
): Promise<{ patNo: number; attDr: number } | null> {
    return withDb(async (c) => {
        const r = await c.query<{ pat_no: number; att_dr: number }>(
            `SELECT p.pat_no, p.att_dr
               FROM person p
              WHERE COALESCE(p.att_dr, 0) > 0
                AND p.pat_no <> $1
                AND NOT EXISTS (
                      SELECT 1 FROM wait w
                       WHERE w.pat_no = p.pat_no
                    )
              ORDER BY p.pat_no
              LIMIT 1`,
            [exclude],
        )
        const row = r.rows[0]
        return row ? { patNo: Number(row.pat_no), attDr: Number(row.att_dr) } : null
    })
}

// ─── wait (受付一覧) — seed một dòng tiếp nhận để kiểm nhánh `user_no` của dòng ─
//
// Nhánh này của `frm203001.defData` (:697-701) chỉ chạy khi mở bệnh nhân TỪ
// 受付患者一覧, mà bảng `wait` ở máy dev thường rỗng. Seed một dòng của chính
// test rồi xoá CỨNG trong afterAll — dòng do test tạo nên không đụng dữ liệu
// thật, và xoá cứng (không phải soft-delete) để 受付一覧 sạch đúng như trước.
//
// `rdate` để NOW(): cột này vừa là thứ tự sắp xếp vừa là gốc tính 待ち時間.

export interface EnsuredWaitRow {
    /** id của dòng 受付 đang đứng trên lưới. */
    id: string
    /** `user_no` THẬT của dòng đó — có thể khác giá trị xin seed (xem `created`). */
    userNo: number | null
    /** true = dòng do lần chạy này tạo ⇒ afterAll được phép xoá. */
    created: boolean
}

/**
 * Bảo đảm có một dòng 受付 cho bệnh nhân, KHÔNG đụng dòng của người khác.
 *
 * `ux_wait_active` là unique theo `pat_no` trên các dòng còn sống, nên INSERT
 * thẳng sẽ vỡ khi bệnh nhân đó đã được tiếp nhận thật, hoặc khi hai worker chạy
 * song song (`--repeat-each` mặc định 3 worker) cùng seed một bệnh nhân. Vì thế:
 * có sẵn thì DÙNG LẠI và trả về `user_no` thật của nó, chưa có thì INSERT.
 *
 * `created` quyết định quyền xoá: chỉ dòng do chính lần chạy này tạo mới được
 * `deleteWaitRows`, dòng có sẵn phải giữ nguyên.
 */
export async function ensureWaitRow(patNo: number, userNo: number | null): Promise<EnsuredWaitRow> {
    return withDb(async (c) => {
        const existing = async () =>
            (
                await c.query<{ id: string; user_no: number | null }>(
                    `SELECT id, user_no FROM wait WHERE pat_no = $1 LIMIT 1`,
                    [patNo],
                )
            ).rows[0]

        const before = await existing()
        if (before) {
            return { id: String(before.id), userNo: before.user_no === null ? null : Number(before.user_no), created: false }
        }
        try {
            const r = await c.query<{ id: string }>(
                `INSERT INTO wait (pat_no, user_no, rdate) VALUES ($1, $2, NOW()) RETURNING id`,
                [patNo, userNo],
            )
            return { id: String(r.rows[0]!.id), userNo, created: true }
        } catch {
            // Worker khác chèn xen vào giữa SELECT và INSERT — đọc lại dòng của họ.
            const after = await existing()
            if (!after) throw new Error(`không tạo được dòng 受付 cho bệnh nhân ${patNo}`)
            return { id: String(after.id), userNo: after.user_no === null ? null : Number(after.user_no), created: false }
        }
    })
}

/** Xoá cứng các dòng 受付 do test tạo. Trả về số dòng đã xoá. */
export async function deleteWaitRows(ids: readonly string[]): Promise<number> {
    if (ids.length === 0) return 0
    return withDb(async (c) => {
        const r = await c.query(`DELETE FROM wait WHERE id = ANY($1::uuid[])`, [ids])
        return r.rowCount ?? 0
    })
}

/**
 * Một 患者番号 CÓ 担当医 nhưng KHÔNG có 衛生士 — nhánh E00027「衛生士」.
 *
 * Phải có 担当医 thì mới tới được bước kiểm 衛生士: `resolveStaffAssignment`
 * chặn ở 担当医 trước. `null` = dataset không có bệnh nhân nào như vậy.
 * Lưu ý 100 là 無所属「－」 chứ KHÔNG phải chưa gán, nên chỉ 0/null mới tính.
 */
export async function findPatientWithoutAttSt(): Promise<number | null> {
    return withDb(async (c) => {
        const r = await c.query<{ pat_no: number }>(
            `SELECT pat_no
               FROM person
              WHERE COALESCE(att_dr, 0) > 0 AND COALESCE(att_st, 0) = 0
              ORDER BY pat_no
              LIMIT 1`,
        )
        return r.rows[0] ? Number(r.rows[0].pat_no) : null
    })
}

/** Danh sách Ｄｒ．(user_kbn=0) đúng như dropdown 担当医 nạp, theo user_no tăng dần. */
export async function listDoctors(): Promise<{ userNo: number; userNm: string }[]> {
    return withDb(async (c) => {
        const r = await c.query<{ user_no: number; user_nm: string }>(
            `SELECT user_no, user_nm
               FROM clinic_user
              WHERE user_kbn = 0
              ORDER BY user_no`,
        )
        return r.rows.map((x) => ({ userNo: Number(x.user_no), userNm: String(x.user_nm ?? '').trim() }))
    })
}

// ─── trn_trn — bệnh nhân CÓ 処置 trong THÁNG đang mở ──────────────────────────
//
// Cần cho nhánh "seed Ｄｒ．từ TRN cũ": bug chỉ lộ ra khi màn 処置入力 mở đúng
// vào tháng mà bệnh nhân đã có dòng mang `dr_no > 0`. Màn chi tiết lấy tháng từ
// `trtDt` trên URL, mà 患者選択 mặc định là HÔM NAY, nên tháng cần dò là tháng
// hiện tại.

export interface PatientWithTrnThisMonth {
    patNo: number
    /** Các `dr_no > 0` xuất hiện trong tháng — giá trị mà bản CŨ có thể seed nhầm. */
    trnDrNos: number[]
    /** `person.att_dr` (0/null → null). */
    attDr: number | null
}

/**
 * Bệnh nhân đầu tiên có 処置 mang `dr_no > 0` trong tháng hiện tại.
 * `null` = dataset không có ⇒ testcase tự skip vì không dựng được trạng thái.
 */
export async function findPatientWithTrnThisMonth(): Promise<PatientWithTrnThisMonth | null> {
    return withDb(async (c) => {
        const r = await c.query<{ pat_no: number; dr_nos: number[]; att_dr: number | null }>(
            `SELECT t.pat_no,
                    ARRAY_AGG(DISTINCT t.dr_no) FILTER (WHERE t.dr_no > 0) AS dr_nos,
                    MAX(p.att_dr)                                          AS att_dr
               FROM trn_trn t
               JOIN person p ON p.pat_no = t.pat_no
              WHERE t.trt_dt >= date_trunc('month', CURRENT_DATE)
                AND t.trt_dt <  date_trunc('month', CURRENT_DATE) + interval '1 month'
              GROUP BY t.pat_no
             HAVING COUNT(*) FILTER (WHERE t.dr_no > 0) > 0
              ORDER BY t.pat_no
              LIMIT 1`,
        )
        const row = r.rows[0]
        if (!row) return null
        return {
            patNo: Number(row.pat_no),
            trnDrNos: (row.dr_nos ?? []).map(Number),
            attDr: row.att_dr === null || Number(row.att_dr) === 0 ? null : Number(row.att_dr),
        }
    })
}

// ── レセプト識別 (来患一覧 frm204008) ────────────────────────────────────────

/**
 * Các input mà `buiPrice.getReceiptType` (buiPrice.cs:1502-1602) đọc để dựng
 * レセプト識別. Đủ để spec tự tính lại giá trị KỲ VỌNG theo luật WinForm rồi
 * đối chiếu với cái API trả về — tức là kiểm parity, không phải chép lại port.
 */
export interface ReceiptTypeInputs {
    patNo: number
    patBr: number
    insKbn: number | null
    combiKbn: number | null
    oldFlg: number | null
    burRate: number | null
    /** yyyy-mm-dd. Cột NOT NULL trên dataset demo, nhưng vẫn để null-able cho chắc. */
    birthdate: string | null
    /** `med_ins_inf.fm_type` — nhánh 本外/家外 cuối cùng (buiPrice.cs:1596). */
    fmType: number | null
    /** Số 枝番 đang hoạt động của bệnh nhân. > 1 ⇒ không biết API dùng 枝番 nào. */
    branchCount: number
}

/**
 * Đọc input レセプト識別 của từng bệnh nhân trong danh sách.
 *
 * `branchCount` có mặt vì response của `/tenant/settlement/visit-list` KHÔNG trả
 * 枝番 (frm204008 `_viewItem` cũng không có cột đó) — bệnh nhân nhiều 枝番 thì
 * không suy ra được API đã dùng bản bảo hiểm nào, spec sẽ tự bỏ qua bệnh nhân đó.
 */
export async function receiptTypeInputsFor(
    patNos: readonly number[],
): Promise<Map<number, ReceiptTypeInputs>> {
    if (patNos.length === 0) return new Map()
    return withDb(async (c) => {
        const r = await c.query<Record<string, unknown>>(
            `SELECT i.pat_no, i.pat_br, i.ins_kbn, i.combi_kbn, i.old_flg, i.bur_rate,
                    i.birthdate, m.fm_type,
                    COUNT(*) OVER (PARTITION BY i.pat_no) AS branch_count
               FROM insurance i
               LEFT JOIN med_ins_inf m
                      ON m.pat_no = i.pat_no
                     AND m.medinsinf_no = i.medinsinf_no
              WHERE i.pat_no = ANY($1::int[])`,
            [[...patNos]],
        )
        const out = new Map<number, ReceiptTypeInputs>()
        for (const row of r.rows) {
            const patNo = Number(row.pat_no)
            // Nhiều 枝番 → giữ bản đầu tiên; branchCount đã báo cho spec biết là
            // không dùng được, nên bản nào cũng vậy.
            if (out.has(patNo)) continue
            out.set(patNo, {
                patNo,
                patBr: Number(row.pat_br),
                insKbn: row.ins_kbn === null ? null : Number(row.ins_kbn),
                combiKbn: row.combi_kbn === null ? null : Number(row.combi_kbn),
                oldFlg: row.old_flg === null ? null : Number(row.old_flg),
                burRate: row.bur_rate === null ? null : Number(row.bur_rate),
                birthdate: row.birthdate == null ? null : isoDay(row.birthdate),
                fmType: row.fm_type === null ? null : Number(row.fm_type),
                branchCount: Number(row.branch_count),
            })
        }
        return out
    })
}

// ─── ガイド (pag_trt) — slot 薬剤 và nguyên liệu dựng ô 療法・処置 ────────────────
//
// Dùng cho spec parity 「ガイド確定 phải dựng ô 薬剤 nhiều dòng」. WinForm chốt một
// dòng ガイド 薬剤 qua frm203016.frm203016_Hide_Let_Trt_Data → ModSave.getDrugName →
// EditControl.editDrugName (COMMON/Lib/EditControl.cs:1031-1150), tức ô 療法・処置
// KHÔNG phải `mst_trt.trt_nm` mà là combineDrugNms:
//
//     dòng 1..n  : <dg_nm đã 全角→半角> + đệm + <cnt_n> + <đơn vị viết tắt>
//     dòng cuối  : <usage_nm> + ' ' + <usage_suppl_inf>          (khi có 用法)
//                  + ' ' + <回数> + '日分' (med_kbn 21) / '回分' (med_kbn 22)
//
// Hàm này trả ĐỦ nguyên liệu để spec TỰ TÍNH kỳ vọng đó. KHÔNG hardcode chuỗi
// 「疼痛時　服用　2回分」 vào spec: master của tenant khác mang 用法 khác, hardcode
// sẽ xanh giả ở chỗ này và đỏ oan ở chỗ kia (Rule 18).

/** Một slot 薬剤 (600–699) của một ガイド, kèm dữ liệu 用法 của nó. */
export interface GuideDrugSlot {
    trtCd: number
    trtSb: number
    /**
     * `pag_trt.flg4` — chế độ 既定回数 của slot (frm203017.cs getViewData, cổng
     * FLG4): 0/1 → 1 lần, 2 → lấy `flg6`, 9 → 0.
     */
    flg4: number
    /** `pag_trt.flg6` — 回数 dùng khi `flg4 = 2`. */
    flg6: number
    /**
     * `mst_trt.trt_nm` — chuỗi TRẦN mà lưới in ra khi bước dựng combineDrugNms bị
     * bỏ qua. Spec dùng nó để nói rõ trong thông báo lỗi là web đang dừng ở đâu.
     */
    trtNm: string
    /** `mst_drug_rx.med_kbn` — '21' → 日分, '22' → 回分, khác → không có 用量. */
    medKbn: string
    /** `mst_drug_rx.usage_nm` — dòng 用法. Rỗng = 薬剤 này vốn KHÔNG có 用法. */
    usageNm: string
    /** `mst_drug_rx.usage_suppl_inf` — phần bổ sung ghép ngay sau `usage_nm`. */
    usageSupplInf: string
    /** `mst_drug.dg_nm` của thành phần đầu — gốc của dòng 薬剤名. */
    dgNm: string
}

/**
 * Các slot 薬剤 của ガイド `guidCd`, đọc theo bản master hiệu lực cho `onDate`
 * (yyyy-mm-dd). Mảng rỗng = ガイド đó không có slot 薬剤 nào ⇒ spec phải skip
 * chứ không được pass im lặng.
 */
export async function findGuideDrugSlots(
    onDate: string,
    guidCd: number,
): Promise<GuideDrugSlot[]> {
    return withDb(async (c) => {
        const ver = await c.query<{ version_id: string }>(
            `SELECT version_id
               FROM mst_trt_ver
              WHERE table_name LIKE 'MST_TRT%'
                AND start_date <= $1::timestamptz
                AND end_date   >= $1::timestamptz
              ORDER BY start_date DESC
              LIMIT 1`,
            [`${onDate}T00:00:00+09:00`],
        )
        const versionId = ver.rows[0]?.version_id
        if (!versionId) return []

        const r = await c.query<Record<string, unknown>>(
            `SELECT pt.trt_cd, pt.trt_sb,
                    coalesce(pt.flg4, 0) AS flg4,
                    coalesce(pt.flg6, 0) AS flg6,
                    mt.trt_nm,
                    coalesce(rx.med_kbn, '')         AS med_kbn,
                    coalesce(rx.usage_nm, '')        AS usage_nm,
                    coalesce(rx.usage_suppl_inf, '') AS usage_suppl_inf,
                    coalesce(dg.dg_nm, '')           AS dg_nm
               FROM pag_trt pt
               JOIN mst_trt mt
                 ON  mt.trt_cd = pt.trt_cd AND mt.trt_sb = pt.trt_sb
                 AND mt.version_id = $1 AND mt.active_flg = 1
               LEFT JOIN mst_drug_rx rx
                 ON  rx.trt_cd = pt.trt_cd AND rx.trt_sb = pt.trt_sb
                 AND $2::date BETWEEN rx.app_st_dt AND rx.app_ed_dt
               LEFT JOIN mst_drug dg
                 ON  dg.dg_cd = rx.dg_cd1
                 AND $2::date BETWEEN dg.app_st_dt AND dg.app_ed_dt
              WHERE pt.guid_cd = $3
                AND pt.trt_cd BETWEEN 600 AND 699
              ORDER BY pt.trt_cd, pt.trt_sb`,
            [versionId, onDate, guidCd],
        )
        return r.rows.map((row) => ({
            trtCd: Number(row['trt_cd'] ?? 0),
            trtSb: Number(row['trt_sb'] ?? 0),
            flg4: Number(row['flg4'] ?? 0),
            flg6: Number(row['flg6'] ?? 0),
            trtNm: String(row['trt_nm'] ?? '').trim(),
            medKbn: String(row['med_kbn'] ?? '').trim(),
            usageNm: String(row['usage_nm'] ?? '').trim(),
            usageSupplInf: String(row['usage_suppl_inf'] ?? '').trim(),
            dgNm: String(row['dg_nm'] ?? '').trim(),
        }))
    })
}

export interface DrugRxRow {
    /** `mst_trt.trt_nm` của chính mã đó (bản master hiệu lực cho `onDate`). */
    trtNm: string
    /** `mst_trt.g_cnt` — 回数 mà 薬剤選択 nạp sẵn vào giỏ khi thêm dòng (moveData). */
    gCnt: number
    /** `mst_trt.grp` — quyết định mã nằm ở tab nào (1 内服 / 2 屯服 / 3 外用). */
    grp: number
    /** `mst_drug_rx.med_kbn` — '21' → 日分, '22' → 回分, khác → không có 用量. */
    medKbn: string
    /** `mst_drug_rx.usage_nm` — dòng 用法 của path A. Rỗng = mã này không có 用法. */
    usageNm: string
    /** `mst_drug.dg_nm` của thành phần đầu — gốc dòng 薬剤名 của path A. */
    dgNm: string
    /**
     * `mst_drug_rx.cnt1` — 使用量 mặc định của thành phần đầu. Dòng trn_trn có
     * `freewd` khác giá trị này thì ô dựng lại phải đổi theo freewd
     * (EditControl.cs:1050-1055).
     */
    cnt1: string
    /** true = mã CÓ dòng 処置変換テーブル ⇒ đi path A của editDrugName. */
    hasDrugRx: boolean
}

/**
 * Đọc master của MỘT mã 薬剤 (600–699) theo bản hiệu lực cho `onDate` — dùng khi
 * spec cần TỰ TÍNH kỳ vọng thay vì hardcode chuỗi của tenant dev.
 *
 * `hasDrugRx = false` nghĩa là mã đó rơi vào path B của `editDrugName`
 * (EditControl.cs:1136) — lúc đó `medKbn`/`usageNm`/`dgNm` đều rỗng.
 * Trả null khi không có dòng `mst_trt` nào (mã không tra được).
 */
export async function findDrugRx(
    trtCd: number,
    trtSb: number,
    onDate: string,
): Promise<DrugRxRow | null> {
    return withDb(async (c) => {
        const ver = await c.query<{ version_id: string }>(
            `SELECT version_id
               FROM mst_trt_ver
              WHERE table_name LIKE 'MST_TRT%'
                AND start_date <= $1::timestamptz
                AND end_date   >= $1::timestamptz
              ORDER BY start_date DESC
              LIMIT 1`,
            [`${onDate}T00:00:00+09:00`],
        )
        const versionId = ver.rows[0]?.version_id
        if (!versionId) return null

        const r = await c.query<Record<string, unknown>>(
            `SELECT mt.trt_nm,
                    coalesce(mt.g_cnt, 0)            AS g_cnt,
                    coalesce(mt.grp, 0)              AS grp,
                    coalesce(rx.med_kbn, '')         AS med_kbn,
                    coalesce(rx.usage_nm, '')        AS usage_nm,
                    coalesce(dg.dg_nm, '')           AS dg_nm,
                    coalesce(rx.cnt1, '')            AS cnt1,
                    (rx.trt_cd IS NOT NULL)          AS has_drug_rx
               FROM mst_trt mt
               LEFT JOIN mst_drug_rx rx
                 ON  rx.trt_cd = mt.trt_cd AND rx.trt_sb = mt.trt_sb
                 AND $2::date BETWEEN rx.app_st_dt AND rx.app_ed_dt
               LEFT JOIN mst_drug dg
                 ON  dg.dg_cd = rx.dg_cd1
                 AND $2::date BETWEEN dg.app_st_dt AND dg.app_ed_dt
              WHERE mt.version_id = $1
                AND mt.trt_cd = $3 AND mt.trt_sb = $4
                AND mt.active_flg = 1
                AND right(mt.trt_nm, 1) <> '!'
              LIMIT 1`,
            [versionId, onDate, trtCd, trtSb],
        )
        const row = r.rows[0]
        if (!row) return null
        return {
            trtNm: String(row['trt_nm'] ?? '').trim(),
            gCnt: Number(row['g_cnt'] ?? 0),
            grp: Number(row['grp'] ?? 0),
            medKbn: String(row['med_kbn'] ?? '').trim(),
            usageNm: String(row['usage_nm'] ?? '').trim(),
            dgNm: String(row['dg_nm'] ?? '').trim(),
            cnt1: String(row['cnt1'] ?? '').trim(),
            hasDrugRx: Boolean(row['has_drug_rx']),
        }
    })
}

// ─── 自動算定 (chk_auto) + コメント自動入力 (cmt_auto) — bảng đi kèm một 処置 ────────
//
// Hai bảng này trả lời câu 「chốt 処置 này thì kéo theo dòng nào」 và là nguồn kỳ vọng
// của spec `auto-santei/chk-auto-after-commit.spec.ts`. Đọc thẳng master để spec TỰ
// TÍNH kỳ vọng — hardcode 「310/2」「7321/1」 sẽ xanh giả ở tenant có master khác.

/** Một slot đi kèm của `chk_auto` (tối đa 5, theo đúng thứ tự cd_1..cd_5). */
export interface ChkAutoSlot {
    trtCd: number
    trtSb: number
}

/**
 * Các 処置 mà `chk_auto` bắt thêm vào sau khi chốt (trtCd, trtSb).
 * Mảng rỗng = mã này không có dòng chk_auto ⇒ spec phải skip chứ đừng pass im lặng.
 */
export async function findChkAutoSlots(trtCd: number, trtSb: number): Promise<ChkAutoSlot[]> {
    return withDb(async (c) => {
        const r = await c.query<Record<string, unknown>>(
            `SELECT cd_1, sb_1, cd_2, sb_2, cd_3, sb_3, cd_4, sb_4, cd_5, sb_5
               FROM chk_auto
              WHERE trt_cd = $1 AND trt_sb = $2
              LIMIT 1`,
            [trtCd, trtSb],
        )
        const row = r.rows[0]
        if (!row) return []
        const out: ChkAutoSlot[] = []
        for (let i = 1; i <= 5; i++) {
            const cd = Number(row[`cd_${i}`] ?? 0)
            if (cd === 0) continue
            out.push({ trtCd: cd, trtSb: Number(row[`sb_${i}`] ?? 0) })
        }
        return out
    })
}

/** Một dòng `cmt_auto` — カルテコメント tự chèn quanh 処置. */
export interface CmtAutoRow {
    cmtCd: number
    cmtSb: number
    /** Tên hiển thị — `mst_cmt2.cmt_nm` (KHÔNG phải `cmt_auto.cmt_nm`, xem dưới). */
    cmtNm: string
    /**
     * `disp_no` quyết định CHỖ chèn (frm203002.cs:10085-10111):
     * `< 0` → dòng TRÊN 処置, `= 0` → nối vào cuối ô 療法 của chính 処置,
     * `> 0` → dòng DƯỚI.
     */
    dispNo: number
    /**
     * `no_chk` — 0 nghĩa là dòng này cần người chọn. Một batch chỉ bung
     * カルテ記載選択 khi có ≥ 2 dòng VÀ có ít nhất một dòng `no_chk = 0`
     * (frm203012.cs:536); ngược lại app tự áp dụng.
     */
    noChk: number
}

/**
 * Các カルテコメント `cmt_auto` gắn với (trtCd, trtSb), theo thứ tự `disp_no`.
 *
 * ⚠️ Tên hiển thị lấy từ `mst_cmt2.cmt_nm`, KHÔNG phải `cmt_auto.cmt_nm`. WinForm
 * `CmtAuto.getCmtAuto` (COMMON/DBAccess/CmtAuto.cs:42) INNER JOIN `mst_cmt2` rồi in
 * cột của master; `cmt_auto.cmt_nm` chỉ là bản chép mồi và ĐÃ trôi khỏi master trên
 * DB dev — 179/2 có `cmt_auto.cmt_nm` = 「…ｵｸﾀﾌﾟﾚｼﾝCt1.8ml」 trong khi lưới in
 * 「…ｵｰﾗ注Ct1.8ml」. Lấy nhầm cột là spec đỏ oan trong khi app đúng.
 *
 * INNER JOIN cũng loại luôn dòng có master đã bị gỡ, đúng như legacy.
 */
export async function findCmtAutos(trtCd: number, trtSb: number): Promise<CmtAutoRow[]> {
    return withDb(async (c) => {
        const r = await c.query<Record<string, unknown>>(
            `SELECT a.cmt_cd, a.cmt_sb, b.cmt_nm, a.disp_no, a.no_chk
               FROM cmt_auto a
               JOIN mst_cmt2 b
                 ON b.cmt_cd = a.cmt_cd AND b.cmt_sb = a.cmt_sb
              WHERE a.trt_cd = $1 AND a.trt_sb = $2
              ORDER BY a.disp_no`,
            [trtCd, trtSb],
        )
        return r.rows.map((row) => ({
            cmtCd: Number(row['cmt_cd'] ?? 0),
            cmtSb: Number(row['cmt_sb'] ?? 0),
            cmtNm: String(row['cmt_nm'] ?? '').trim(),
            dispNo: Number(row['disp_no'] ?? 0),
            noChk: Number(row['no_chk'] ?? 0),
        }))
    })
}

/**
 * Xoá các dòng mà 自動算定 / コメント自動入力 kéo theo `trtCd` — dọn dẹp cho MỌI spec
 * nhập 処置 rồi bấm F9 登録.
 *
 * Trước 2026-09-08 web không chèn các dòng này nên không spec nào phải dọn. Sau khi
 * `Chk_ChkAuto` + nhánh tự-áp-dụng của `Chk_CmtAuto` được port, một cú 抜歯 để lại
 * thêm 麻酔 (chk_auto) và カルテコメント (cmt_auto) — hai dòng đó KHÔNG mang `dsp_trt`
 * của 処置 gốc nên các đường dọn theo tên đều trượt.
 */
export async function deleteChkAutoCompanionRows(
    patNo: number,
    trtDt: string,
    trtCd: number,
    trtSb: number,
): Promise<number> {
    const [slots, cmts] = await Promise.all([
        findChkAutoSlots(trtCd, trtSb),
        findCmtAutos(trtCd, trtSb),
    ])
    const codes = [...slots.map((s) => s.trtCd), ...cmts.map((c) => c.cmtCd)]
    if (codes.length === 0) return 0
    return withDb(async (c) => {
        const r = await c.query(
            `DELETE FROM trn_trn
              WHERE pat_no = $1 AND trt_dt = $2 AND trt_cd = ANY($3::int[])`,
            [patNo, trtDt, [...new Set(codes)]],
        )
        return r.rowCount ?? 0
    })
}

/**
 * `inp_config.tre_inp_flg` của tenant — WinForm `ModCommon.pCultTrt`.
 *
 * `1` = 「カルテ処置を入力する」: mọi chỗ hiển thị tên 処置 dùng `mst_trt.cct_nm`
 * (tên カルテ, dài) THAY VÌ `mst_trt.trt_nm` (tên ngắn). Spec nào dựng kỳ vọng từ
 * `mst_trt` đều phải hỏi cờ này trước, nếu không sẽ đỏ oan: ví dụ 310/2 có
 * `trt_nm` = 「OA+ｵｰﾗ注歯科用Ct 1.8mL」 nhưng `cct_nm` = 「OA+ｵｰﾗ注歯科用ｶｰﾄﾘｯｼﾞ 料1.8mL」,
 * và lưới in cái thứ hai.
 *
 * BE đọc cùng giá trị đó qua `MstTrtLookupResultExtensions.NameFor`.
 */
export async function findTreInpFlg(): Promise<number> {
    return withDb(async (c) => {
        const r = await c.query<{ flg: string | null }>(
            `SELECT value->>'treInpFlg' AS flg
               FROM tenant_config
              WHERE value ? 'treInpFlg'
              LIMIT 1`,
        )
        return Number(r.rows[0]?.flg ?? 0)
    })
}
