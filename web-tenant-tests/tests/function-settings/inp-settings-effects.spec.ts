/**
 * 診療入力設定 (F11) — các cờ trước đây LƯU được mà màn 診療入力 không đọc.
 *
 * Mỗi cờ phải làm đúng việc WinForm làm với pInpOpt[n] tương ứng:
 *   · oldDataSingleDsp [41]  ON ⇒ tháng cũ nằm trong lưới chính (GetTrnRsOld); OFF ⇒ chỉ tháng đang nhập
 *   · firstDispMode    [5]   ON ⇒ vào màn là panel 履歴 mở sẵn (Hfg2_Show すべて)
 *   · codPriority      [3]   ON ⇒ vào màn ở chế độ nhập コード (KeyFunc F10)
 *   · personalInfomation [15] OFF ⇒ ẩn nút 「I」
 *   · showPersonalInfo [18]  OFF ⇒ ẩn panel 患者情報 (picInfo)
 *   · personalInfoMoney      OFF ⇒ 患者情報 không có 未収金 (pInpOptCustom[0])
 *
 * Không phủ: afterBui [9] (cần luồng 病名), pkensa [42] (cần 処置選択 ≥2 ứng viên cho 124/121/340),
 * pdsp [43] (cần mở 歯周情報 → F2) — chưa có spec.
 *
 * Bệnh nhân TỰ DỰNG 990141 (dòng tháng trước + dòng tháng này), xoá ở afterAll. Cần TEST_DB=1.
 * Cờ ép qua `routeInpDeviceSettings` (chỉ vá response GET, không ghi DB).
 */

import { type Page, type Route } from '@playwright/test'
import { dbEnabled, deleteTestPatient, seedTestPatient, seedTreatmentRows } from '../_shared/db'
import { TODAY_ISO, trtDt } from '../_shared/env'
import { openTreatmentEntry, ryoCells } from '../_shared/entry'
import { routeInpDeviceSettings, INP_FLAG, type InpDeviceSettingsRoute } from '../_shared/inp-device-settings'
import { expect, releaseSharedPage, test } from '../_shared/session'

test.skip(!dbEnabled, 'Cần TEST_DB=1 để seed bệnh nhân test')

const PAT_NO = '990141'
const TRT_DT = trtDt(TODAY_ISO)
/** Ngày 1 của tháng trước 診療日 — luôn nằm ngoài tháng đang nhập. */
const OLD_DT = (() => {
  const d = new Date(`${TRT_DT}T00:00:00Z`)
  d.setUTCMonth(d.getUTCMonth() - 1, 1)
  return d.toISOString().slice(0, 10)
})()
const OLD_TAG = 'ZZSETOLD'
const CUR_TAG = 'ZZSETCUR'
/** Cờ nền: tất cả OFF — mỗi test bật đúng cờ nó đo. */
const ALL_OFF: Record<string, number> = {
  oldDataSingleDsp: INP_FLAG.Off,
  firstDispMode: INP_FLAG.Off,
  codPriority: INP_FLAG.Off,
  personalInfomation: INP_FLAG.Off,
  showPersonalInfo: INP_FLAG.Off,
  personalInfoMoney: INP_FLAG.Off,
  dcond: INP_FLAG.Off,
  pCond: INP_FLAG.Off,
}
const INS_DUE = 1234

test.describe.configure({ timeout: 180_000 })

test.describe('診療入力設定: các cờ phải có tác dụng trên màn 診療入力', () => {
  let page: Page
  let settings: InpDeviceSettingsRoute
  let seisanHandler: (route: Route) => Promise<void>

  const open = async (flags: Record<string, number>) => {
    settings.set({ ...ALL_OFF, ...flags })
    await openTreatmentEntry(page, PAT_NO, TRT_DT)
  }
  const grid = () => ryoCells(page)
  const pinfo = () => page.locator('[data-focus-region="pinfo"]')

  test.beforeAll(async ({ authedPage }) => {
    await seedTestPatient({ patNo: Number(PAT_NO) })
    await seedTreatmentRows(Number(PAT_NO), OLD_DT, [{ trtCd: 301, trtSb: 0, dspTrt: OLD_TAG }])
    await seedTreatmentRows(Number(PAT_NO), TRT_DT, [{ trtCd: 302, trtSb: 0, dspTrt: CUR_TAG }])

    page = authedPage
    page.on('pageerror', (e) => console.log(`pageerror: ${e.message}`))
    settings = await routeInpDeviceSettings(page, ALL_OFF)
    // 未収金: bệnh nhân seed không có công nợ ⇒ vá response để có 保険未.
    seisanHandler = async (route) => {
      if (route.request().method() !== 'GET') return route.fallback()
      const res = await route.fetch()
      const json = (await res.json()) as { data?: { personExp?: Record<string, unknown> } }
      if (json.data?.personExp) json.data.personExp.insDueBal = INS_DUE
      await route.fulfill({ response: res, json })
    }
    await page.route(/\/tenant\/settlement\/unpaid\/\d+\/seisan-info/, seisanHandler)
  })

  test.afterAll(async () => {
    await page.unroute(/\/tenant\/settlement\/unpaid\/\d+\/seisan-info/, seisanHandler)
    await settings?.dispose()
    await releaseSharedPage(page)
    await deleteTestPatient(Number(PAT_NO))
  })

  test('過去データ1画面表示 OFF: lưới chỉ có tháng đang nhập', async () => {
    await open({ oldDataSingleDsp: INP_FLAG.Off })
    await expect(grid().filter({ hasText: CUR_TAG })).toHaveCount(1)
    await expect(grid().filter({ hasText: OLD_TAG })).toHaveCount(0)
  })

  test('過去データ1画面表示 ON: tháng cũ nằm trong lưới chính', async () => {
    await open({ oldDataSingleDsp: INP_FLAG.On })
    await expect(grid().filter({ hasText: CUR_TAG })).toHaveCount(1)
    await expect(grid().filter({ hasText: OLD_TAG })).toHaveCount(1)
  })

  test('過去データを表示する: OFF không có panel 履歴, ON mở sẵn', async () => {
    const hide = () => page.getByRole('button', { name: '履歴を隠す' })
    await open({ firstDispMode: INP_FLAG.Off })
    await expect(hide()).toHaveCount(0)
    await open({ firstDispMode: INP_FLAG.On })
    await expect(hide()).toBeVisible()
  })

  test('コード優先: OFF vào ở 点数, ON vào ở コード', async () => {
    await open({ codPriority: INP_FLAG.Off })
    const modeButton = () => page.locator('button[title^="点数/コード"]')
    await expect(modeButton()).toHaveText('点数')
    await open({ codPriority: INP_FLAG.On })
    await expect(modeButton()).toHaveText('コード')
  })

  test('個人情報表示機能を使用する: nút 「I」 chỉ hiện khi ON', async () => {
    const iButton = () => page.getByRole('button', { name: 'I', exact: true })
    await open({ personalInfomation: INP_FLAG.Off })
    await expect(iButton()).toHaveCount(0)
    await open({ personalInfomation: INP_FLAG.On })
    await expect(iButton()).toBeVisible()
  })

  test('個人情報表示機能を常に表示する: panel 患者情報 chỉ hiện khi ON', async () => {
    await open({ showPersonalInfo: INP_FLAG.Off })
    await expect(pinfo()).toHaveCount(0)
    await open({ showPersonalInfo: INP_FLAG.On })
    await expect(pinfo()).toBeVisible()
  })

  test('個人情報表示機能の未収金等: 保険未 chỉ hiện khi ON', async () => {
    await open({ showPersonalInfo: INP_FLAG.On, personalInfoMoney: INP_FLAG.Off })
    await expect(pinfo()).toBeVisible()
    await expect(pinfo()).not.toContainText('保険未')
    await open({ showPersonalInfo: INP_FLAG.On, personalInfoMoney: INP_FLAG.On })
    await expect(pinfo()).toContainText(`保険未：${INS_DUE.toLocaleString()}`)
  })
})
