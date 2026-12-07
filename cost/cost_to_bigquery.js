#!/usr/bin/env node
/**
 * 원가·물류(택배비) → BigQuery `mart.mart_cost_daily` 적재
 * cloop-collab/RF_D2C · cost 폴더
 *
 * 통합리포트 자동입력의 마지막 EGNIS 의존(원가엔진)을 BQ 테이블로 대체.
 * 옵션 파싱 엔진 = cloop-dashboard-vercel/api/report.js 이식(옵션명 파싱·맛/개입/별칭·택배단가).
 *   ⚠ 옵션 파서(ov·sp 함수들)는 대시보드와 동기화 유지. 단 원가 소스는 여기(BQ)만 찐원가(유효기간 원장)로 전환됨
 *     (2026-07-30, Stage2). 대시보드/report.js는 아직 weekly 사용 → 과거일자 cogs가 다를 수 있음(대시보드도 원장 전환 시 정합).
 *
 * 입력:
 *   (1) 일별·옵션별 판매 = cafe24.rf_cafe24_order_items_current
 *       (대시보드 bq_order_items 라우트와 동일 SQL: status_code NOT LIKE 'C%' 제외 = 취소/환불 반영,
 *        SUM(quantity)=순판매박스, 옵션명=raw_json.option_value)
 *   (2) 시점별(유효기간) 원가 = BQ `mart.rf_cost_ledger` (effective_from=적용시작일, item_name=품목명, cost=단가)
 *       판매일 as-of 조회(적용시작일<=판매일 중 최신). 판매일이 원장 최초일(2026-05-04)보다 이르면 최초 단가 폴백(floor).
 *       item_name 포맷은 구 weekly D열과 동일 → 옵션 파서(parseCost/ovBoxCost) 그대로 재사용.
 * 출력: mart.mart_cost_daily(report_date, mall, cogs, ship) — 기간만 원자적 재적재(트랜잭션 DELETE+INSERT)
 *
 * 모드:
 *   node cost/cost_to_bigquery.js                 # 일상: 최근 LOOKBACK_DAYS(기본3)일 재적재(어제까지)
 *   node cost/cost_to_bigquery.js --backfill 40   # 과거 N일 백필(어제까지)
 */
"use strict";
const { BigQuery } = require("@google-cloud/bigquery");

// ===== 설정 =====
const GCP_PROJECT = process.env.BQ_PROJECT || "rf-ads-db-500505";
const BQ_LOCATION = process.env.BQ_LOCATION || "asia-northeast3";
const DEST_DATASET = "mart";
const DEST_TABLE = "mart_cost_daily";
const SRC_TABLE = "cafe24.rf_cafe24_order_items_current";
const LOOKBACK_DAYS = parseInt(process.env.LOOKBACK_DAYS || "3", 10);
const MALLS = ["cloop", "sprint"];

// ===== 원가 상수 (api/report.js와 동일) =====
const LEDGER_TABLE = "mart.rf_cost_ledger"; // 찐원가 유효기간 원장(effective_from·item_name·cost)
const COST_UPDATE_TABLE = "ops_input.cost_update"; // 안효진 님 원가 파일(구매관리 앱) — 261129부터 우선 원천, 원장은 여기 없는 품목의 폴백
const OV_SHIP = { 6: 2563, 12: 3237, 15: 3233, 20: 2905, 24: 3562 };
const OV_ALIAS = { "사과": "오리지널", "헛개마카": "마카헛개", "샤인머스켓": "샤인머스캣", "샤머": "샤인머스캣", "화이트": "화이트발사믹" };
// OV_OVERRIDE(맛별 고정 단가 4종)는 제거했다 — 4종 모두 원장에 실단가가 있고 고정값이 원가표 갱신을 덮었다(261002).
const OV_LABELS = /(추천구성|실속구성|실속세트|최대할인|무료배송|맛보기팩|입문팩|비밀특가|비밀최저가|최저가|베스트|구성|세트|할인|배송|맛보기|입문|추천|실속|최대|비밀|특가|단독|최초|시크릿|벌크업|구매자한정|한정|선택|개당|행사|사은품|증정|best|new)/gi;
const SP_ALIAS_E = { "애플": "애플블라스트", "레몬": "레몬부스트", "오렌지": "오렌지임팩트", "자몽": "시트러스버스트", "사우어베리": "사우어베리", "시트러스": "시트러스버스트" };
// 261017: 「스프린트 이온 머스캣리치48」 토큰은 「이온머스캣리치」로 읽혀 별칭이 없어 단가 0 → 08-08 스프린트몰 원가 미매칭.
const SP_ALIAS_P = { "자몽": "자몽", "이온자몽": "자몽", "머스캣리치": "머스캣리치", "머스캣": "머스캣리치", "이온머스캣": "머스캣리치", "이온머스캣리치": "머스캣리치", "리치": "머스캣리치", "이온리치": "머스캣리치" };
const SP_GIFT = 33378;

let OV_GROUPS = [];
let SP_COST = {};

function shipRateForCans(cans, mixed, pn) {
  if (/1\.5\s*l|1\.5\s*리터/i.test(pn || "") && cans === 6) return 2843;
  if (mixed && cans === 24) return 4047;
  if (OV_SHIP[cans] != null) return OV_SHIP[cans];
  let n = +cans || 0, t = 0; if (n <= 0) return 0;
  const n24 = Math.floor(n / 24); t += n24 * OV_SHIP[24]; n -= n24 * 24;
  const n12 = Math.floor(n / 12); t += n12 * OV_SHIP[12]; n -= n12 * 12;
  if (n > 0) t += Math.ceil(n / 6) * OV_SHIP[6];
  return t;
}
function ovSizeOf(s) { const m = String(s).match(/(\d+)\s*ml/i); if (m) return +m[1]; const l = String(s).match(/(\d+(?:\.\d+)?)\s*l\b/i) || String(s).match(/(\d+(?:\.\d+)?)\s*리터/); if (l) return Math.round(parseFloat(l[1]) * 1000); return null; }
function parseCost(values) {
  const OV_COST = ((values || [])).filter(r => r && r.length >= 7 && typeof r[6] === "number" && +r[6] > 0 && r[3] && !/쉬링크|신유통XO/.test(String(r[3]))).map(r => {
    const pet = /페트/.test(String(r[3]));
    let t = String(r[3]).replace(/^\[[^\]]*\]/, "").replace(/^클룹_/, "").replace(/^페트\s*,?\s*/, "").trim();
    const segs = t.split(",").map(x => x.trim());
    return { price: +r[6], pet, grp: segs[0].replace(/\(.*?\)/g, "").replace(/\s/g, ""), ml: ovSizeOf(t), flav: (segs[1] || "").replace(/\(.*?\)/g, "").replace(/제로/g, "").replace(/\s/g, "").trim() };
  });
  buildSpCost(values || []);
  return OV_COST;
}
function buildSpCost(vals) {
  SP_COST = {}; (vals || []).forEach(r => {
    if (!(r && r.length >= 7 && typeof r[6] === "number" && +r[6] > 0 && r[3])) return; const raw = String(r[3]);
    if (!/스프린트|에반게리온|퍼포먼스이온|진격/.test(raw)) return; if (/신유통XO|쉬링크/.test(raw)) return;
    let t = raw.replace(/^\[[^\]]*\]/, "").replace(/^클룹_/, "").trim(); const segs = t.split(",").map(x => x.trim());
    const ml = (t.match(/(\d+)\s*ml/i) || [])[1]; const size = ml ? +ml : 500;
    let colab; if (segs[0] === "스프린트에너지") colab = "에너지"; else { const c = segs[1] || ""; colab = /퍼포먼스이온/.test(c) ? "퍼포먼스이온" : /진격/.test(c) ? "진격거" : /에반/.test(c) ? "에반게리온" : c; }
    const flav = (segs[segs.length - 2] || "").replace(/제로/g, "").replace(/\s/g, "").trim();
    SP_COST[colab] = SP_COST[colab] || {}; SP_COST[colab][flav] = SP_COST[colab][flav] || {}; SP_COST[colab][flav][size] = +r[6];
  });
}
function spFlavorCost(pn, fl, ctx) {
  const szc = String(ctx || pn); const size = /250/.test(szc) ? 250 : 500;
  const perf = /퍼포먼스이온|퍼포먼스|이온/.test(String(pn)) || /이온/.test(String(fl));
  if (perf) { const f = SP_ALIAS_P[fl] || fl; const m = SP_COST["퍼포먼스이온"] || {}; return (m[f] && (m[f][500] || m[f][250])) || 0; }
  const f = SP_ALIAS_E[fl] || fl; if (size === 250) { const m = SP_COST["에너지"] || {}; return (m[f] && m[f][250]) || 0; }
  const j = SP_COST["진격거"] || {}, e = SP_COST["에너지"] || {}; return (j[f] && j[f][500]) || (e[f] && e[f][500]) || 0;
}
function spBoxCost(pn, on) {
  const ctx = String(pn) + " " + String(on);
  if (/기프트박스/.test(ctx)) return { boxCost: SP_GIFT, cans: 1, pieces: 1 };
  // 맛+수량 토큰 직접 추출 — order_items 옵션 형식 다양(개입수=.., 구성 선택=애플48+레몬24 / 맛 선택 ④=자몽 (24개입) / 이온 머스캣6).
  //   키구조 파싱(ovPieces) '개입수=' 오염·괄호수량 미인식으로 스프린트 원가 붕괴(4.4%)하던 문제 해소. 대시보드 배포본(index.html) 이식.
  { const toks = []; const reF = /(이온\s*)?(애플블라스트|애플|레몬부스트|레몬|오렌지임팩트|오렌지|자몽|사우어베리|시트러스버스트|시트러스|머스캣리치|머스캣|리치)\s*\(?\s*(\d+)/g; let mm;
    while ((mm = reF.exec(String(on)))) { toks.push({ fl: (mm[1] ? "이온" : "") + mm[2], cnt: +mm[3] }); }
    if (toks.length) { let bc = 0, cans = 0; toks.forEach(t => { bc += t.cnt * (spFlavorCost(pn, t.fl, ctx) || 0); cans += t.cnt; }); return { boxCost: bc, cans, pieces: toks.length }; }
  }
  const par = ctx.match(/\(([^)]*[가-힣][^)]*)\)/);
  if (par && !/개입|원|%/.test(par[1])) {
    const flavs = par[1].split("/").map(s => s.trim()).filter(Boolean);
    const m = ctx.match(/(\d+)\s*개입/); const ip = m ? +m[1] : 6;
    let sum = 0, n = 0; flavs.forEach(fl => { const c = spFlavorCost(pn, fl, ctx); if (c) { sum += c; n++; } });
    return { boxCost: ip * (n ? sum / n : 0), cans: ip, pieces: flavs.length };
  }
  const ps = ovPieces(pn, on); if (!ps.length) return null;
  let bc = 0, cans = 0; ps.forEach(p => { bc += (p.cnt || 0) * (spFlavorCost(pn, p.fl, ctx) || 0); cans += (p.cnt || 0); });
  return { boxCost: bc, cans, pieces: ps.length };
}
function ovPre(on) { return String(on).replace(/\[[^\]]*\]/g, " ").replace(/\(\s*개당[^)]*\)/g, " ").replace(/\(\s*[+~][^)]*\)/g, " ").replace(/\(\s*[^)]*(?:원|%|off)[^)]*\)/gi, " ").replace(/\d[\d,]*\s*원\s*[대!~]?/g, " ").replace(/~?\s*\d+\s*%\s*off/gi, " ").replace(/맛\s*선택\s*[①②③④⑤⑥⑦⑧⑨0-9]*\s*[:：]?/g, "/").replace(/개입\s*수\s*[:：]/g, " ").replace(/[⭐️🔥✨]/g, " "); }
function ovCleanFl(p) { let f = String(p).replace(/\([^)]*\)/g, " ").replace(/[\[\]()*]/g, " ").replace(/[①②③④⑤⑥⑦⑧⑨]/g, " ").replace(OV_LABELS, " ").replace(/\d+\s*개입/g, " ").replace(/개입/g, " ").replace(/\d+\.\d+\s*(ml|l)?/gi, " ").replace(/\d+\s*(ml|l|종)\b/gi, " ").replace(/제로/g, "").replace(/[:：,·\-!?\/]/g, " ").replace(/\d+/g, " ").trim().replace(/\s+/g, ""); OV_GROUPS.forEach(g => { f = f.split(g).join(""); }); return f; }
function ovIpName(pn) { const m = String(pn).match(/(\d+)\s*개입/); return m ? +m[1] : null; }
function ovGrpOf(pn) { const pns = String(pn).replace(/\s/g, ""); return OV_GROUPS.find(g => pns.includes(g)) || null; }
function ovGroups(cost) { OV_GROUPS = [...new Set(cost.map(c => c.grp))].filter(Boolean).sort((a, b) => b.length - a.length); return OV_GROUPS; }
// 261021 단계형 옵션(슈퍼포커스 굿즈 세트 「① 세트 선택=음료 + 굿즈 3종 세트, ② 음료 수량 선택=24개입 (1박스),
//   ③ 맛 선택=오리지널 12개입 + 울트라바이올렛 12개입」): 숫자를 전부 더하면 24+12+12(+굿즈 「3종」)로 병수가 2배가 된다.
//   10-20 해당 141건 4,824병이 10,126병으로 잡혀 물류비 +159만·원가 약 +175만 과다. 병수는 「수량 선택=N개입」 하나만 믿는다.
//   맛 구성이 합계 N과 맞으면 맛별 단가를 쓰고, 없거나 안 맞으면 [](그룹 평균 × 첫 「N개입」 = 수량 선택)으로 보낸다.
//   세트 선택(굿즈)은 원가표에 없어 병수·원가에 넣지 않는다.
function ovPieces(pn, on) {
  // 261207 사이버펑크 2기 「② 수량 선택=슈퍼포커스 24개입 + 데스크 장패드, ③ 맛 선택=오리지널 12 + …」: 「=」 뒤에 상품명이 와서
  //   이 분기를 놓치고 일반 분해로 떨어져 「12/28부터 순차 발송」의 12·28·수량 24·맛 24를 다 더해 24캔을 89캔(음료 단독 60캔)으로
  //   셌다(12/7 90줄 원가 +173만·물류 +127만, 스프린트 원가 47.6%→35.3%). 숫자 앞 상품명(쉼표·숫자·= 제외)을 허용한다. P-MKT msg_b4cc9b1bc352.
  const qm = String(on).match(/수량\s*선택\s*[=:：]\s*[^,\d=]*?(\d+)\s*개입/);
  if (qm) {
    const total = +qm[1], fm = String(on).match(/맛\s*선택\s*[=:：]\s*(.*)$/);
    const fp = fm ? ovPieces(pn, fm[1]) : [];
    return fp.length && fp.reduce((a, p) => a + (p.cnt || 0), 0) === total ? fp : [];
  }
  // 261118 「개입 수=[체험팩] 24개입, 맛 구성=스윗피치 6 + 라임 6 + 자몽 6 + 피치릴렉서 6」·1+1 「개입 수=[베스트] 30개입 (24+6),
  //   본품 구성 *6개입 별도 선택=스윗피치 12 + 라임 12」: 반각 「+」로 쪼개면 총 개입 수와 맛별 수량이 더해져 병수가 24→42로
  //   부풀었다(11-17 오프아워 「300만 캔」 페이지 개명 — 전각 「＋」가 반각으로 바뀜, 원가율 31%→34%·물류 21%→24%).
  //   마지막 「=」 뒤 구성 합계가 총 개입 수 또는 「(본품+증정)」의 본품과 맞으면 구성만 믿는다. 1+1 증정 6입은 같은 주문의
  //   100원 상품 줄로 따로 들어온다(11-17 오프아워 100원 줄 193건 전부 1+1 주문 안) — 여기서 더하면 이중 집계다.
  const tm = String(on).match(/개입\s*수\s*[=:：]\s*(?:\[[^\]]*\]\s*)?(\d+)\s*개입(?:\s*\(\s*(\d+)\s*\+\s*\d+\s*\))?/);
  const eq = String(on).lastIndexOf("=");
  if (tm && eq > tm.index + tm[0].search(/[=:：]/)) {
    const fp = ovPieces(pn, String(on).slice(eq + 1).replace(/＋/g, "+"));
    const sum = fp.reduce((a, p) => a + (p.cnt || 0), 0);
    if (fp.length && (sum === +tm[1] || (tm[2] && sum === +tm[2]))) return fp;
  }
  on = ovPre(on); const parts = on.split(/[\/+]/).map(x => x.trim()).filter(Boolean), res = [];
  parts.forEach(p => { const cm = p.match(/\((\d+)\s*개입\)/) || p.match(/(\d+)\s*개입/) || p.match(/(\d+)\s*$/) || p.match(/\((\d+)\)/) || p.match(/(\d+)/); let cnt = cm ? +cm[1] : null; const fl = ovCleanFl(p); if (!fl) return; res.push({ fl, cnt }); });
  if (!res.length) return [];
  if (res.length === 1 && res[0].cnt == null) res[0].cnt = ovIpName(pn) || 1;
  res.forEach(r => { if (r.cnt == null) r.cnt = 1; });
  return res;
}
// 용량이 있는 상품(캔·병)의 단가 후보에서 용량 없는 비캔 품목(보틀·굿즈)을 뺀다 — 에반게리온 보틀 12,580원이
//   스프린트 그룹 평균에 섞여 슈퍼포커스 355mL가 캔당 1,498원(실제 ~330원)으로 잡혔다(261002). 보틀 상품 자체는 용량이 없어 그대로다.
function ovSized(cand, psz) { if (!psz) return cand; const s = cand.filter(c => c.ml != null); return s.length ? s : cand; }
// 캔 상품의 그룹 평균에서 페트(단가 110~126원)를 뺀다 — 옵션에 맛이 없는 애사비 주문(「개입 수=48개입#1」)이
//   그룹 평균으로 가는데 페트 6종이 섞여 캔당 224원(실제 ~292원)이 됐다(261002). 상품명에 페트가 있으면 그대로.
function ovNoPet(cand, pn) { if (/페트/.test(String(pn))) return cand; const s = cand.filter(c => !c.pet); return s.length ? s : cand; }
// 상품명에 용량이 없으면 그 그룹의 주력 규격(품목 수 최다 용량)을 기본으로 본다 — 250mL·1.5L까지 섞인 평균이나
//   맛 일치 첫 품목(250mL)으로 새지 않게(261002). 애사비소다=500, 스프린트에너지=250. 최다 용량이 동률이면 기본값 없음.
function ovDefaultSize(cand, psz) {
  if (psz) return psz;
  const n = {}; cand.forEach(c => { if (c.ml != null) n[c.ml] = (n[c.ml] || 0) + 1; });
  const top = Object.entries(n).sort((a, b) => b[1] - a[1]);
  return top.length && (top.length === 1 || top[0][1] > top[1][1]) ? +top[0][0] : null;
}
function ovFlavorCost(pn, fl, cost, sp) {
  const grp = ovGrpOf(pn); if (!grp) return null;
  if (sp) return spFlavorCost(pn, fl);
  const f = OV_ALIAS[fl] || fl;
  let psz = ovSizeOf(pn); let cand = ovNoPet(ovSized(cost.filter(c => c.grp === grp), psz), pn); psz = ovDefaultSize(cand, psz); if (psz) { const z = cand.filter(c => c.ml === psz); if (z.length) cand = z; }
  if (!cand.length) return 0;
  const hits = cand.filter(c => c.flav && f && (f.includes(c.flav) || c.flav.includes(f)));
  if (hits.length) { const np = hits.filter(c => !c.pet); return (np[0] || hits[0]).price; }
  return Math.round(cand.reduce((a, b) => a + b.price, 0) / cand.length);
}
// 261006: 주문명에 용량이 없으면 같은 상품의 과거 용량 표기명(catalogName)으로 원가 단가를 고른다(딜·브랜드 분류엔 미사용).
function sizedName(pn, catalogName) {
  if (ovSizeOf(pn) || !catalogName) return pn;
  const z = ovSizeOf(String(catalogName));
  return z ? `${pn} ${z}ml` : pn;
}
function ovBoxCost(pn, on, cost, sp) {
  if (!ovGrpOf(pn)) return null;
  if (sp) return spBoxCost(pn, on);
  const ps = ovPieces(pn, on);
  if (!ps.length) {
    const grp = ovGrpOf(pn); const psz0 = ovSizeOf(pn); let cand = ovNoPet(ovSized(cost.filter(c => c.grp === grp), psz0), pn); const psz = ovDefaultSize(cand, psz0);
    if (psz) { const z = cand.filter(c => c.ml === psz); if (z.length) cand = z; else if (psz >= 1000) return null; }
    const ipm = String(on).match(/(\d+)\s*개입/) || String(pn).match(/(\d+)\s*개입/) || String(on).match(/(\d+)\s*$/); const ip = ipm ? +ipm[1] : null;
    if (!cand.length || !ip) return null;
    const per = Math.round(cand.reduce((a, b) => a + b.price, 0) / cand.length);
    return { boxCost: per * ip, cans: ip, pieces: 1 };
  }
  let boxCost = 0, cans = 0; const comp = [];
  ps.forEach(p => { const c = (p.cnt || 0) * (ovFlavorCost(pn, p.fl, cost, sp) || 0); boxCost += c; cans += (p.cnt || 0); comp.push({ text: p.fl, cogs: c, cans: p.cnt || 0 }); });
  return { boxCost, cans, pieces: ps.length, comp };
}

// 261016 다브랜드 골라담기(클룹 593 「[한정판매] 베스트 제품 내맘대로 골라담기」): 상품명에 브랜드 그룹이 없고
//   실제 구성은 추가옵션 「맛 선택=애사비소다 사이다*12 / 오프아워 자몽피즈*12 …」에만 있다. ovBoxCost는 상품명 그룹이
//   없으면 null이라 이 딜 줄이 통째로 원가 미매칭 → 10-13·15 원가 연결률 94~95%로 신뢰선 미달 → 화면이 마감률 폴백.
//   조각마다 「그룹+맛*수량」을 읽어 조각 자체를 상품명처럼 그룹·용량·맛 단가를 고른다. 조각 하나라도 그룹·수량을 못 읽으면 null.
function ovMixedBoxCost(addOption, cost) {
  const body = String(addOption || "").replace(/^[^=]*=/, "");
  const parts = body.split(/\s*\/\s*/).map(x => x.trim()).filter(Boolean);
  if (!parts.length) return null;
  let boxCost = 0, cans = 0; const comp = [];   // 261115 comp = 조각별 원가·캔(브랜드 분할용, 합계 계산에는 안 쓴다)
  for (const part of parts) {
    const m = part.match(/^(.*?)\s*[*xX×]\s*(\d+)\s*$/);
    if (!m) return null;
    const text = m[1], cnt = +m[2];
    // 261119 그룹 없는 맛 조각(「딸기*12」 — 애사비소다 딸기 출시 뒤 593 옵션이 맛 이름만 적는다)은 OV_SHORT 정확 일치로 그룹을 붙인다.
    const named = ovGrpOf(text) ? text : OV_SHORT[ovCleanFl(text)];
    if (!named || !(cnt > 0)) return null;
    const unit = ovFlavorCost(named, ovCleanFl(named), cost, false);
    if (!(unit > 0)) return null;
    boxCost += unit * cnt; cans += cnt; comp.push({ text: named, cogs: unit * cnt, cans: cnt });
  }
  return { boxCost, cans, pieces: parts.length, comp };
}

// 261017 공구 짧은 맛 이름(유주얌 6차 「[유주얌 6차 마켓] 클룹 베스트셀러 특가」 옵션 「[BEST/48개입] 사과12 + 감귤12 + 콜라12 + 자두12」):
//   상품명·조각 어디에도 브랜드 그룹이 없어 08-25~29 클룹 원가 연결률 87~95%(화면 마감률 폴백). 구성은 공구 스킴
//   (groupbuy_margin.tsv 「애사비소다 12종, 오프아워」)대로 애사비소다 500mL 캔·오프아워 350mL다. 조각의 맛 이름이 아래 표에
//   **정확히** 있을 때만 그룹을 붙이고(부분 일치 금지 — 레몬·복숭아는 제로소다·원더팝에도 있다), 조각 하나라도 없으면 null.
const OV_SHORT = {
  "사과": "애사비소다 오리지널", "매실": "애사비소다 매실", "감귤": "애사비소다 제주감귤", "패션": "애사비소다 패션후르츠",
  "패션후르츠": "애사비소다 패션후르츠", "콜라": "애사비소다 콜라", "자두": "애사비소다 자두", "레몬": "애사비소다 레몬비니거",
  "복숭아": "애사비소다 신비복숭아", "체리": "애사비소다 타트체리", "리치": "애사비소다 리치", "망고": "애사비소다 망고",
  "피치릴렉서": "오프아워 피치릴렉서", "라임브리즈": "오프아워 라임브리즈",
  // 261119 원가표에 딸기 행이 아직 없어 애사비소다 500mL 캔 평균 단가로 간다(구매팀 업로드 시 자동 반영).
  "딸기": "애사비소다 딸기",
  // 261119 클룹 179 「바이탈레몬/자몽 스파클링 (페트/캔)」 옵션 「[맛보기팩/24개입] 바이탈레몬(페트) 24」 — 상품명이 「바이탈레몬/자몽」이라
  //   그룹(바이탈레몬스파클링)을 못 찾아 24·48·96입이 통째로 미매칭이었다. 캔 옵션은 아래에서 막는다(페트 단가로 새지 않게).
  "바이탈레몬": "바이탈레몬스파클링 페트 500ml",
};
function ovShortBoxCost(pn, on, cost) {
  if (ovGrpOf(pn)) return null;
  const body = String(on || "").replace(/^[^=]*=/, "");
  const ps = ovPieces(pn, body); if (!ps.length) return null;   // 「유주얌 전용 특가=」 키 제거
  if (/캔/.test(body) && ps.some(p => /바이탈/.test(OV_SHORT[p.fl] || ""))) return null;
  let boxCost = 0, cans = 0; const comp = [];
  for (const p of ps) {
    const text = OV_SHORT[p.fl]; if (!text || !(p.cnt > 0)) return null;
    const unit = ovFlavorCost(text, ovCleanFl(text), cost, false);
    if (!(unit > 0)) return null;
    boxCost += unit * p.cnt; cans += p.cnt; comp.push({ text, cogs: unit * p.cnt, cans: p.cnt });
  }
  return { boxCost, cans, pieces: ps.length, comp };
}

// 261119 라벨형 구성 옵션(클룹 「[골라담기] 3종 맛보기 럭키박스」 「애사비소다 ①=콜라 (12개입), 원더팝=레몬트위스트 (12개입), …」):
//   상품명에 그룹이 없고 조각이 쉼표로 이어져 ovPieces·ovShortBoxCost 모두 못 읽었다(11-06~18 주문 전부 미매칭).
//   조각마다 「그룹 [번호]=맛 (N개입)」을 「그룹 맛*N」으로 바꿔 ovMixedBoxCost에 넘긴다. 한 조각이라도 형식이 다르면 null.
function ovLabeledBoxCost(pn, on, cost) {
  if (ovGrpOf(pn)) return null;
  const parts = String(on || "").split(/\s*,\s*/).filter(Boolean);
  if (parts.length < 2) return null;
  const mixed = [];
  for (const part of parts) {
    const m = part.match(/^(.+?)\s*[①②③④⑤⑥⑦⑧⑨]?\s*[=:：]\s*(.+?)\s*\(\s*(\d+)\s*개입\s*\)\s*$/);
    if (!m || !ovGrpOf(m[1])) return null;
    mixed.push(`${m[1].trim()} ${m[2].trim()}*${m[3]}`);
  }
  return ovMixedBoxCost(`구성=${mixed.join(" / ")}`, cost);
}

// ===== 날짜 (KST) =====
function kstDateStr(d) {
  const k = new Date(d.getTime() + 9 * 3600 * 1000);
  return k.toISOString().slice(0, 10);
}
function addDaysStr(str, n) {
  const d = new Date(str + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10);
}

// ===== 데이터 소스 =====
// 찐원가 원장 로드 → item_name별 시점 단가 인덱스(오름차순 정렬 [{ef, cost}])
async function readCostLedger(bq) {
  // 261129 오너 기준 「안효진 님 원가 파일(ops_input.cost_update)이 원장」 — 우선순위를 뒤집었다.
  //   cost_update에 있는 품목은 cost_update 단가만 쓴다. rf_cost_ledger(8/31 1회 스냅샷)는 cost_update에 **없는 품목**의
  //   과거 폴백으로만 남는다(애사비소다 페트·원더팝 페트·민차·스프린트 일부 등 60품목 — 등록·단종 확인 전까지).
  //   업로드 달 1일 클램프는 유지한다 — 원장에 있던 품목의 갱신분이 마감월을 소급해 바꾸지 않게(부문대표 261002 「9월 개시분은 9월에」).
  //   단 8/31 기준 업로드(적용 06-01~08-28, 원장과 같은 시점의 기준표)는 클램프하지 않는다 — 원장을 대체하는 과거 단가다.
  const sql = "(SELECT CAST(IF(EXISTS(SELECT 1 FROM `" + GCP_PROJECT + "." + LEDGER_TABLE + "` k WHERE k.item_name = u.item_name) " +
    "AND DATE(u.uploaded_at, 'Asia/Seoul') > DATE '2026-08-31', " +
    "GREATEST(u.effective_from, DATE_TRUNC(DATE(u.uploaded_at, 'Asia/Seoul'), MONTH)), u.effective_from) AS STRING) AS ef, " +
    "u.item_name, CAST(u.unit_cost AS FLOAT64) AS cost " +
    "FROM `" + GCP_PROJECT + "." + COST_UPDATE_TABLE + "` u " +
    "WHERE u.item_name IS NOT NULL AND u.unit_cost > 0 " +
    "QUALIFY ROW_NUMBER() OVER (PARTITION BY u.item_name, u.effective_from ORDER BY u.uploaded_at DESC) = 1) " +
    "UNION ALL " +
    "(SELECT CAST(l.effective_from AS STRING), l.item_name, l.cost " +
    "FROM `" + GCP_PROJECT + "." + LEDGER_TABLE + "` l " +
    "WHERE l.item_name IS NOT NULL AND l.cost IS NOT NULL AND l.cost > 0 AND NOT EXISTS " +
    "(SELECT 1 FROM `" + GCP_PROJECT + "." + COST_UPDATE_TABLE + "` c WHERE c.item_name = l.item_name AND c.unit_cost > 0))";
  const [rows] = await bq.query({ query: sql, location: BQ_LOCATION });
  const idx = new Map();
  rows.forEach(r => { const k = String(r.item_name); if (!idx.has(k)) idx.set(k, []); idx.get(k).push({ ef: String(r.ef), cost: +r.cost }); });
  for (const arr of idx.values()) arr.sort((a, b) => a.ef < b.ef ? -1 : (a.ef > b.ef ? 1 : 0));
  return idx;
}
// 판매일(dateStr) 시점 원가를 weekly 시트와 동일한 값배열 형태로 반환(parseCost 재사용).
//   dateStr=null → 최신 스냅샷(전 품목, 제품군 목록 구축용). 판매일이 원장 최초일보다 이르면 floor(최초 단가).
function sheetForDate(idx, dateStr) {
  const out = [];
  for (const [name, arr] of idx) {
    if (!arr.length) continue;
    let c = null;
    if (dateStr == null) { c = arr[arr.length - 1].cost; }
    else { for (const e of arr) { if (e.ef <= dateStr) c = e.cost; else break; } if (c == null) c = arr[0].cost; }
    if (c != null && c > 0) out.push([null, null, null, name, null, null, c]);
  }
  return out;
}
async function optionRows(bq, start, end) {
  // 261006: v3와 같은 용량 보충 — 같은 몰·상품번호의 과거 주문명 중 용량이 적힌 최근 이름(catalogName).
  const sql =
    "WITH catalog AS (SELECT mall, CAST(product_no AS STRING) product_no, product_name catalog_name FROM `" + SRC_TABLE + "` " +
    "WHERE mall IN ('cloop','sprint') AND REGEXP_CONTAINS(product_name, r'(?i)[0-9]+(\\.[0-9]+)?\\s*(ml|l)\\b') " +
    "QUALIFY ROW_NUMBER() OVER (PARTITION BY mall, CAST(product_no AS STRING) ORDER BY report_date DESC) = 1) " +
    "SELECT i.report_date AS date, i.mall AS mallId, i.product_name AS productName, ANY_VALUE(c.catalog_name) AS catalogName, " +
    "JSON_VALUE(i.raw_json,'$.option_value') AS optionName, " +
    "SUM(i.quantity) AS saleCount " +
    "FROM `" + SRC_TABLE + "` i LEFT JOIN catalog c ON c.mall = i.mall AND c.product_no = CAST(i.product_no AS STRING) " +
    "WHERE i.mall IN ('cloop','sprint') AND i.report_date BETWEEN '" + start + "' AND '" + end + "' " +
    "AND IFNULL(JSON_VALUE(i.raw_json,'$.status_code'),'') NOT LIKE 'C%' " +
    "GROUP BY date, mallId, productName, optionName";
  // 날짜는 자체 계산 YYYY-MM-DD(주입위험 없음). 명명 DATE 파라미터가 Node 클라이언트에서 0행 매칭되던 이슈 회피용 인라인.
  const [rows] = await bq.query({ query: sql, location: BQ_LOCATION });
  return rows;
}

// ===== 원가엔진 실행 → 일별·몰별 cogs/ship =====
function computeDaily(orows, idx) {
  // 판매일별로 그룹핑 → 각 날짜의 시점 원가(as-of)로 계산(찐원가 유효기간 반영)
  const byDate = new Map();
  (orows || []).forEach(r => {
    const d = (r.date && r.date.value) ? String(r.date.value).slice(0, 10) : String(r.date || "").slice(0, 10);
    if (!byDate.has(d)) byDate.set(d, []); byDate.get(d).push(r);
  });
  const acc = {}; // key = date|mall → {cogs, ship}
  for (const [d, drows] of byDate) {
    const cost = parseCost(sheetForDate(idx, d)); // 이 날짜 시점 OV_COST 반환 + 전역 SP_COST 설정
    drows.forEach(r => {
      const pn = String(r.productName || ""), on = String(r.optionName || "");
      const box = +r.saleCount || 0; if (box === 0) return; // 음수(취소/환불)도 포함해 차감(현재는 C% 제외라 양수)
      const mall = String(r.mallId || "");
      const sp = mall === "sprint";
      const bc = ovBoxCost(sizedName(pn, r.catalogName), on, cost, sp); if (bc == null) return; // 제품군 미인식 → 원가 미산입(정상 1~2%)
      const rate = shipRateForCans(bc.cans, bc.pieces > 1, pn);
      const k = d + "|" + mall; const b = acc[k] || (acc[k] = { date: d, mall, cogs: 0, ship: 0 });
      b.cogs += box * bc.boxCost; b.ship += box * rate;
    });
  }
  return Object.values(acc).map(b => ({ report_date: b.date, mall: b.mall, cogs: Math.round(b.cogs), ship: Math.round(b.ship) }));
}

// ===== 적재 (기간만 원자적 재적재) =====
// 같은 테이블을 동시에 쓰는 다른 잡(체이닝·cron·수동 실행이 겹칠 때)이 있으면 BQ가
// "Transaction is aborted due to concurrent update" 로 한쪽을 중단시킨다. 데이터 문제가
// 아니라 순서 문제이므로 잠시 뒤 다시 쓰면 통과한다 — 260912 실측(동시 dispatch 2건 중 1건 실패).
// 워크플로 concurrency 가드가 1차 방어이고, 이 재시도는 그 밖의 writer(예: 예약쿼리)와
// 겹쳤을 때의 2차 방어다.
const TX_CONFLICT_RETRIES = 3;
const TX_CONFLICT_BASE_MS = 15000;

function isTransactionConflict(err) {
  const msg = String((err && err.message) || err || "");
  return /Transaction is aborted due to concurrent update/i.test(msg)
      || /could not serialize access due to concurrent update/i.test(msg);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function loadRange(bq, start, end, rows) {
  const target = "`" + GCP_PROJECT + "." + DEST_DATASET + "." + DEST_TABLE + "`";
  let stmts = "BEGIN TRANSACTION;\n";
  stmts += "DELETE FROM " + target + " WHERE report_date BETWEEN '" + start + "' AND '" + end + "';\n";
  if (rows.length) {
    const vals = rows.map(r => "('" + r.report_date + "','" + r.mall + "'," + r.cogs + "," + r.ship + ")").join(",");
    stmts += "INSERT INTO " + target + " (report_date, mall, cogs, ship) VALUES " + vals + ";\n";
  }
  stmts += "COMMIT TRANSACTION;";

  for (let attempt = 0; ; attempt++) {
    try {
      await bq.query({ query: stmts, location: BQ_LOCATION });
      if (attempt) console.log("[cost] 트랜잭션 충돌 재시도 " + attempt + "회 만에 적재 성공");
      return;
    } catch (e) {
      // 충돌이 아니거나 재시도를 다 썼으면 그대로 실패시킨다 — 조용히 넘기지 않는다(fail-open 금지).
      if (!isTransactionConflict(e) || attempt >= TX_CONFLICT_RETRIES) throw e;
      const waitMs = TX_CONFLICT_BASE_MS * Math.pow(2, attempt);
      console.warn("[cost] 트랜잭션 충돌 — " + Math.round(waitMs / 1000) + "초 후 재시도 ("
        + (attempt + 1) + "/" + TX_CONFLICT_RETRIES + ")");
      await sleep(waitMs);
    }
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const bi = argv.indexOf("--backfill");
  const bq = new BigQuery({ projectId: GCP_PROJECT, location: BQ_LOCATION });

  const todayStr = kstDateStr(new Date());
  const yesterday = addDaysStr(todayStr, -1);
  const span = bi >= 0 ? parseInt(argv[bi + 1] || "0", 10) : LOOKBACK_DAYS;
  const start = addDaysStr(yesterday, -(span - 1)); // [start, 어제]
  const end = yesterday;
  console.log(`[cost] 범위 ${start} ~ ${end} (${span}일, ${bi >= 0 ? "backfill" : "daily"})`);

  const idx = await readCostLedger(bq);
  ovGroups(parseCost(sheetForDate(idx, null))); // 전 품목에서 제품군 목록 구축
  const efs = new Set(); for (const arr of idx.values()) for (const e of arr) efs.add(e.ef);
  const efl = [...efs].sort();
  console.log(`[cost] 찐원가 원장 품목 ${idx.size}종, 제품군 ${OV_GROUPS.length}종, 유효일 ${efs.size}개 (${efl[0]}~${efl[efl.length - 1]})`);

  const orows = await optionRows(bq, start, end);
  console.log(`[cost] order_items 옵션행 ${orows.length}`);

  const rows = computeDaily(orows, idx);
  const byMall = {}; rows.forEach(r => { byMall[r.mall] = (byMall[r.mall] || 0) + 1; });
  const totC = rows.reduce((a, r) => a + r.cogs, 0), totS = rows.reduce((a, r) => a + r.ship, 0);
  console.log(`[cost] 산출 ${rows.length}행 (${JSON.stringify(byMall)}) · cogs합 ${totC.toLocaleString()} · ship합 ${totS.toLocaleString()}`);

  await loadRange(bq, start, end, rows);
  console.log(`[cost] mart.mart_cost_daily ${start}~${end} 재적재 완료 (${rows.length}행)`);
}

if (require.main === module) {
  main().catch(e => { console.error("[cost] 실패:", e && e.stack || e); process.exit(1); });
}

// v2 주문단위 계산기가 검증된 동일 파서를 재사용한다. legacy 적재 동작은 그대로 유지한다.
module.exports = {
  ovSizeOf,
  ovGrpOf,        // 261207 order_cost_daily_v2 추가옵션 맛 구성 단가(ovAddOptionBoxCost)용 — 동작 변경 없음
  ovFlavorCost,
  ovCleanFl,
  sizedName,
  parseCost,
  ovGroups,
  ovBoxCost,
  ovMixedBoxCost,
  ovShortBoxCost,
  ovLabeledBoxCost,
  sheetForDate,
  readCostLedger,
  kstDateStr,
  addDaysStr,
};
