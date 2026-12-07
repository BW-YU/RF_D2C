#!/usr/bin/env python3
"""TikTok Marketing API → BigQuery (tiktok_ads) 적재기 — 261207 오너 결정 「맥에서 직접 적재」.

왜 맥인가: 토큰이 맥북·맥미니 공용 볼트(iCloud _secrets/tiktok_access_token)에만 있다. 다른 적재기(GitHub Actions)와 달리
launchd가 로컬 런타임 사본(~/Library/Application Support/Egnis_RF/tiktok-loader)에서 돈다 — iCloud 경로 실행 금지(토큰 파일 읽기만 iCloud).
표준 라이브러리만 쓴다(맥에 google-cloud-bigquery가 없다). BQ는 ADC 토큰으로 REST 호출.

모드
  daily    : 최근 N일(기본 7, 오늘 제외) 확정 재적재 — 캠페인·광고그룹·광고 3회 호출.
             광고그룹 합이 캠페인 합보다 작으면(삭제 그룹 등) 캠페인별 보정 행(is_residual) → 합계 = 광고주 합.
  snapshot : 오늘 누적 — **광고주 1회 호출**(광고그룹 단위, 이름 포함). d0에 append, 오늘 파티션 갱신.
공통: mart.ad_unified_daily의 media='tiktok' 행 전체를 원자적으로 다시 채운다(--no-unified로 끔, push_unified 주석).
     ad_unified 행 단위 = 광고그룹(campaign_id=adgroup_id, campaign_name='캠페인 / 광고그룹') — 브랜드는 캠페인명,
     세부(CHAMOMILE=오프아워티)는 광고그룹명으로 대시보드 cbrand 규칙이 가른다. 카페24 ad=tiktok의 utm_campaign = 광고그룹명.

비밀값(토큰)은 출력·로그에 남기지 않는다.
"""
import argparse
import datetime as dt
import json
import pathlib
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from zoneinfo import ZoneInfo

KST = ZoneInfo("Asia/Seoul")
PROJECT, LOCATION, DATASET = "rf-ads-db-500505", "asia-northeast3", "tiktok_ads"
ADVERTISER = "7114931321486524417"          # 클룹_오피셜 (KRW, Asia/Seoul)
MALL = "cloop"
# 261207 오너: 토큰 정본 = 맥북·맥미니 공용 볼트(iCloud _secrets). 원본을 먼저 읽는다.
# ⚠️ launchd 프로세스는 macOS 개인정보 보호(TCC)로 iCloud 폴더 읽기가 막힌다(261207 실측 「Operation not permitted」 —
#    심볼릭 링크도 대상 파일 기준으로 막힌다). 그때만 로컬 사본(~/.config/egnis_rf, 600)을 쓴다.
#    원본을 읽을 수 있는 회차(대화형 실행·설치)는 사본을 원본으로 갱신한다 → 토큰을 바꾸면 install_launchd.sh 한 번이면 된다.
TOKEN_PATH = pathlib.Path.home() / "Library/Mobile Documents/com~apple~CloudDocs/_secrets/tiktok_access_token"
TOKEN_COPY = pathlib.Path.home() / ".config/egnis_rf/tiktok_access_token"


def read_token():
    try:
        tok = TOKEN_PATH.read_text().strip()
    except OSError:
        tok = ""
    if tok:
        try:
            if not TOKEN_COPY.exists() or TOKEN_COPY.read_text().strip() != tok:
                TOKEN_COPY.parent.mkdir(parents=True, exist_ok=True)
                TOKEN_COPY.write_text(tok)
                TOKEN_COPY.chmod(0o600)
        except OSError:
            pass
        return tok
    try:
        return TOKEN_COPY.read_text().strip()
    except OSError:
        raise SystemExit("토큰 읽기 실패: iCloud 원본은 launchd에서 차단, 로컬 사본도 없음 — install_launchd.sh를 대화형으로 실행")
API = "https://business-api.tiktok.com/open_api/v1.3/report/integrated/get/"
BASE_METRICS = ["spend", "impressions", "clicks", "conversion", "complete_payment", "total_complete_payment_rate", "currency"]


def log(msg):
    print(f"{dt.datetime.now(KST):%Y-%m-%d %H:%M:%S} {msg}", flush=True)


# ── TikTok ──────────────────────────────────────────────────────────────
def tt_report(level, dim, start, end, extra_metrics):
    tok = read_token()
    rows, page = [], 1
    while True:
        params = {"advertiser_id": ADVERTISER, "report_type": "BASIC", "data_level": level,
                  "dimensions": json.dumps([dim, "stat_time_day"]), "start_date": start, "end_date": end,
                  "metrics": json.dumps(extra_metrics + BASE_METRICS), "page": page, "page_size": 1000}
        req = urllib.request.Request(API + "?" + urllib.parse.urlencode(params), headers={"Access-Token": tok})
        for attempt in range(3):
            try:
                with urllib.request.urlopen(req, timeout=60) as r:
                    body = json.load(r)
                break
            except (urllib.error.URLError, TimeoutError) as e:
                if attempt == 2:
                    raise SystemExit(f"TikTok API 연결 실패({level}): {type(e).__name__}")
                time.sleep(5 * (attempt + 1))
        if body.get("code") != 0:
            raise SystemExit(f"TikTok API 오류({level}): code={body.get('code')} {body.get('message')}")
        data = body.get("data") or {}
        rows += data.get("list") or []
        pi = data.get("page_info") or {}
        if page >= int(pi.get("total_page") or 1):
            return rows
        page += 1


def num(m, k, f=float):
    v = m.get(k)
    try:
        return f(float(v)) if v not in (None, "", "-") else f(0)
    except ValueError:
        return f(0)


def metrics_row(m):
    return {"spend": num(m, "spend"), "impressions": num(m, "impressions", int), "clicks": num(m, "clicks", int),
            "conversion": num(m, "conversion", int), "complete_payment": num(m, "complete_payment", int),
            # total_complete_payment_rate = 구매 가치(KRW). complete_payment_roas × spend와 일치(261207 확인)
            "purchase_value": num(m, "total_complete_payment_rate"), "currency": m.get("currency") or "KRW"}


# ── BigQuery (REST + ADC) ───────────────────────────────────────────────
def bq(sql):
    tok = subprocess.run(["gcloud", "auth", "application-default", "print-access-token"],
                         capture_output=True, text=True).stdout.strip()
    if not tok:
        raise SystemExit("BQ 인증 실패: ADC 재로그인 필요(gcloud auth application-default login)")
    def post(path, body):
        req = urllib.request.Request(f"https://bigquery.googleapis.com/bigquery/v2/projects/{PROJECT}{path}",
                                     data=json.dumps(body).encode(), method="POST",
                                     headers={"Authorization": f"Bearer {tok}", "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=130) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            try:
                msg = json.load(e).get("error", {}).get("message", "")
            except Exception:
                msg = str(e)
            raise SystemExit(f"BQ 오류 {e.code}: {msg[:600]}")
    job = post("/queries", {"query": sql, "useLegacySql": False, "location": LOCATION, "timeoutMs": 120000})
    jid = job.get("jobReference", {}).get("jobId")
    while not job.get("jobComplete"):
        time.sleep(2)
        req = urllib.request.Request(
            f"https://bigquery.googleapis.com/bigquery/v2/projects/{PROJECT}/queries/{jid}?location={LOCATION}&timeoutMs=60000",
            headers={"Authorization": f"Bearer {tok}"})
        with urllib.request.urlopen(req, timeout=90) as r:
            job = json.load(r)
    if job.get("errors"):
        raise SystemExit(f"BQ 작업 오류: {job['errors'][:2]}")
    return job


def lit(v):
    if v is None:
        return "NULL"
    if isinstance(v, bool):
        return "TRUE" if v else "FALSE"
    if isinstance(v, (int, float)):
        return repr(v)
    return "'" + str(v).replace("\\", "\\\\").replace("'", "\\'").replace("\n", " ") + "'"


def values(rows, cols):
    return ",\n".join("(" + ", ".join(lit(r[c]) for c in cols) + ")" for r in rows)


AG_COLS = ["report_date", "advertiser_id", "campaign_id", "campaign_name", "adgroup_id", "adgroup_name", "is_residual",
           "spend", "impressions", "clicks", "conversion", "complete_payment", "purchase_value", "currency"]
AD_COLS = ["report_date", "advertiser_id", "campaign_id", "campaign_name", "adgroup_id", "adgroup_name", "ad_id", "ad_name",
           "spend", "impressions", "clicks", "conversion", "complete_payment", "purchase_value", "currency"]
D0_COLS = ["report_date", "advertiser_id", "campaign_id", "campaign_name", "adgroup_id", "adgroup_name",
           "spend", "impressions", "clicks", "conversion", "complete_payment", "purchase_value"]


def replace_partitions(table, cols, rows, start, end, ts_col="ingested_at"):
    """[start,end] 구간을 지우고 rows로 채운다(한 트랜잭션). rows가 비어도 구간은 비운다(취소 반영)."""
    ins = ""
    if rows:
        ins = (f"INSERT INTO `{PROJECT}.{DATASET}.{table}` ({', '.join(cols)}, {ts_col})\n"
               f"SELECT *, CURRENT_TIMESTAMP() FROM UNNEST([STRUCT<{', '.join(f'{c} {TYPES[c]}' for c in cols)}>\n"
               f"{values(rows, cols)}]);\n")
    bq(f"BEGIN TRANSACTION;\nDELETE FROM `{PROJECT}.{DATASET}.{table}` WHERE report_date BETWEEN '{start}' AND '{end}';\n"
       f"{ins}COMMIT TRANSACTION;")


TYPES = {"report_date": "DATE", "advertiser_id": "STRING", "campaign_id": "STRING", "campaign_name": "STRING",
         "adgroup_id": "STRING", "adgroup_name": "STRING", "ad_id": "STRING", "ad_name": "STRING", "is_residual": "BOOL",
         "spend": "FLOAT64", "impressions": "INT64", "clicks": "INT64", "conversion": "INT64",
         "complete_payment": "INT64", "purchase_value": "FLOAT64", "currency": "STRING"}


def push_unified():
    """mart.ad_unified_daily의 media='tiktok' 행 **전체**를 adgroup_daily로 원자 교체(틱톡 행은 수십 행이라 싸다).
    왜 전체인가: ad_unified_daily는 하루 여러 번 ad_unified_src 뷰에서 통째로 재생성되고(marts 04:30·07:10, bq_daily_all 06:00),
    그 뷰 정의를 덮어쓰는 주체가 여럿이다(저장소 SQL·bq_view_fix_watch 내장본·정체 불명 배치 — 261207 10:26 실측).
    한 곳이라도 틱톡이 빠진 뷰로 재생성하면 틱톡 이력이 통째로 사라지므로, 매 회차(30분) 전 구간을 다시 채운다.
    ⚠️ 형식은 marts/sql/10_ad_unified_src_view.sql의 tiktok CTE와 같아야 한다."""
    bq(f"""BEGIN TRANSACTION;
DELETE FROM `{PROJECT}.mart.ad_unified_daily` WHERE media = 'tiktok';
INSERT INTO `{PROJECT}.mart.ad_unified_daily`
  (report_date, mall, media, campaign_id, campaign_name, landing, impressions, clicks, cost, conversions, conversion_value, sales_channel)
SELECT report_date, '{MALL}', 'tiktok', adgroup_id, CONCAT(campaign_name, ' / ', adgroup_name), CAST(NULL AS STRING),
       impressions, clicks, spend, CAST(complete_payment AS FLOAT64), purchase_value, '{MALL}'
FROM `{PROJECT}.{DATASET}.rf_tiktok_adgroup_daily`;
COMMIT TRANSACTION;""")


def run_daily(days, unified):
    today = dt.datetime.now(KST).date()
    start, end = (today - dt.timedelta(days=days)).isoformat(), (today - dt.timedelta(days=1)).isoformat()
    camp = tt_report("AUCTION_CAMPAIGN", "campaign_id", start, end, ["campaign_name"])
    ag = tt_report("AUCTION_ADGROUP", "adgroup_id", start, end, ["campaign_id", "campaign_name", "adgroup_name"])
    ads = tt_report("AUCTION_AD", "ad_id", start, end, ["campaign_id", "campaign_name", "adgroup_id", "adgroup_name", "ad_name"])
    ag_rows, ag_sum = [], {}
    for x in ag:
        m, d = x["metrics"], x["dimensions"]
        r = {"report_date": d["stat_time_day"][:10], "advertiser_id": ADVERTISER, "campaign_id": m.get("campaign_id"),
             "campaign_name": m.get("campaign_name"), "adgroup_id": d["adgroup_id"], "adgroup_name": m.get("adgroup_name"),
             "is_residual": False, **metrics_row(m)}
        if not (r["spend"] or r["impressions"] or r["clicks"] or r["complete_payment"]):
            continue
        ag_rows.append(r)
        k = (r["report_date"], r["campaign_id"])
        s = ag_sum.setdefault(k, {"spend": 0.0, "impressions": 0, "clicks": 0, "conversion": 0, "complete_payment": 0, "purchase_value": 0.0})
        for f in s:
            s[f] += r[f]
    resid = 0.0
    for x in camp:
        m, d = x["metrics"], x["dimensions"]
        cm = metrics_row(m)
        k = (d["stat_time_day"][:10], d["campaign_id"])
        s = ag_sum.get(k, {f: 0 for f in ("spend", "impressions", "clicks", "conversion", "complete_payment", "purchase_value")})
        diff = {f: cm[f] - s[f] for f in s}
        if abs(diff["spend"]) >= 1 or diff["impressions"] or diff["clicks"] or diff["complete_payment"]:
            ag_rows.append({"report_date": k[0], "advertiser_id": ADVERTISER, "campaign_id": k[1],
                            "campaign_name": m.get("campaign_name"), "adgroup_id": f"{k[1]}_residual",
                            "adgroup_name": "(광고그룹 외)", "is_residual": True, **diff, "currency": cm["currency"]})
            resid += diff["spend"]
    ad_rows = []
    for x in ads:
        m, d = x["metrics"], x["dimensions"]
        r = {"report_date": d["stat_time_day"][:10], "advertiser_id": ADVERTISER, "campaign_id": m.get("campaign_id"),
             "campaign_name": m.get("campaign_name"), "adgroup_id": m.get("adgroup_id"), "adgroup_name": m.get("adgroup_name"),
             "ad_id": d["ad_id"], "ad_name": m.get("ad_name"), **metrics_row(m)}
        if r["spend"] or r["impressions"] or r["clicks"] or r["complete_payment"]:
            ad_rows.append(r)
    replace_partitions("rf_tiktok_adgroup_daily", AG_COLS, ag_rows, start, end)
    replace_partitions("rf_tiktok_ads", AD_COLS, ad_rows, start, end)
    if unified:
        push_unified()
    byday = {}
    for r in ag_rows:
        byday[r["report_date"]] = byday.get(r["report_date"], 0) + r["spend"]
    log(f"daily {start}~{end} · 광고그룹 {len(ag_rows)}행(보정 {resid:,.0f}원) · 광고 {len(ad_rows)}행 · "
        + " · ".join(f"{k[5:]} ₩{v:,.0f}" for k, v in sorted(byday.items()) if v) + (" · ad_unified 반영" if unified else ""))


def run_snapshot(unified):
    now = dt.datetime.now(KST)
    today = now.date().isoformat()
    ag = tt_report("AUCTION_ADGROUP", "adgroup_id", today, today, ["campaign_id", "campaign_name", "adgroup_name"])
    rows = []
    for x in ag:
        m, d = x["metrics"], x["dimensions"]
        r = {"report_date": today, "advertiser_id": ADVERTISER, "campaign_id": m.get("campaign_id"),
             "campaign_name": m.get("campaign_name"), "adgroup_id": d["adgroup_id"], "adgroup_name": m.get("adgroup_name"),
             "is_residual": False, **metrics_row(m)}
        if r["spend"] or r["impressions"] or r["clicks"] or r["complete_payment"]:
            rows.append(r)
    if rows:
        bq(f"INSERT INTO `{PROJECT}.{DATASET}.rf_tiktok_adgroup_d0` (snap_at, {', '.join(D0_COLS)})\n"
           f"SELECT CURRENT_TIMESTAMP(), * FROM UNNEST([STRUCT<{', '.join(f'{c} {TYPES[c]}' for c in D0_COLS)}>\n"
           f"{values(rows, D0_COLS)}]);")
    # 오늘 파티션도 누적값으로 교체 — 매일 재생성(ad_unified_src 뷰)과 인트라데이가 오늘 행을 본다. 내일 daily가 확정값으로 덮는다.
    replace_partitions("rf_tiktok_adgroup_daily", AG_COLS, rows, today, today)
    if unified:
        push_unified()
    log(f"snapshot {today} {now:%H:%M} · 광고그룹 {len(rows)}행 · ₩{sum(r['spend'] for r in rows):,.0f}"
        + (" · ad_unified 반영" if unified else ""))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("mode", choices=["daily", "snapshot"])
    ap.add_argument("--days", type=int, default=7, help="daily: 최근 N일(오늘 제외) 재적재")
    ap.add_argument("--no-unified", action="store_true", help="mart.ad_unified_daily 반영 끄기")
    a = ap.parse_args()
    try:
        if a.mode == "daily":
            run_daily(a.days, not a.no_unified)
        else:
            run_snapshot(not a.no_unified)
    except SystemExit as e:
        log(f"FAIL {e}")
        sys.exit(1)


if __name__ == "__main__":
    main()
