# TikTok Marketing API → BigQuery (`tiktok_ads`)

261207 오너 결정: 틱톡 광고비를 **맥에서 직접** 적재한다(토큰이 맥 로컬에만 있음). 다른 적재기와 달리 GitHub Actions가 아니라 launchd.

| 항목 | 내용 |
|---|---|
| 수집기 | `tiktok/tiktok_to_bigquery.py` (표준 라이브러리만, BQ는 ADC REST) |
| 광고주 | 7114931321486524417 (클룹_오피셜, KRW, Asia/Seoul) — 몰 = cloop |
| 토큰 | 정본 iCloud `_secrets/tiktok_access_token`(맥북·맥미니 공용 볼트). launchd는 macOS 개인정보 보호로 iCloud를 못 읽어 `~/.config/egnis_rf/` 사본(600)을 쓴다 — 원본을 읽을 수 있는 실행·설치 때 자동 갱신, **토큰 교체 후 `install_launchd.sh` 재실행**. 출력·로그·커밋 금지 |
| 설치 | `bash tiktok/install_launchd.sh` → 런타임 사본 `~/Library/Application Support/Egnis_RF/tiktok-loader` + plist 2개 |
| 일정 | `kr.egnis.tiktok-daily` 04:45·06:20 최근 7일 확정 재적재 · `kr.egnis.tiktok-snapshot` 30분 오늘 누적(광고주 1회 호출) |

## 테이블
- `rf_tiktok_adgroup_daily` — 광고그룹×일. `is_residual` = 캠페인 합 − Σ광고그룹(삭제 그룹 등) 보정 행 → 합계 = 광고주 합(12/6 ₩904,522 일치).
- `rf_tiktok_ads` — 광고×일(Smart+ 자동 광고명, 삭제 광고는 빠질 수 있음).
- `rf_tiktok_adgroup_d0` — 당일 30분 스냅샷(append).

## 통합 광고 테이블
`marts/sql/10_ad_unified_src_view.sql`의 `tiktok` CTE(행 = 광고그룹, `campaign_name = '캠페인 / 광고그룹'`).
카페24 `ad=tiktok`의 `utm_campaign` = 광고그룹명이라 직결 매출은 광고그룹으로 조인한다.
`mart.ad_unified_daily`는 하루 여러 번 뷰에서 재생성되고 뷰 정의를 덮어쓰는 주체가 여럿이라(BQ 예약 쿼리 `bq_view_fix_watch` 내장본에도 같은 CTE를 넣었다),
수집기가 매 회차 `media='tiktok'` 행 전체를 다시 채운다(`push_unified`).

⚠️ 수정 시 `push_unified()`와 뷰 CTE, `bq_view_fix_watch` 내장본 세 곳의 형식을 함께 맞출 것.
