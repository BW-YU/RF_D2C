"use strict";
const assert = require("assert");
const { loadRatecard, dateValue, dealFor, productType, rateAsOf, computeDaily } = require("./order_cost_daily_v2");

const card = loadRatecard();
// 261115 파서는 조각 구성(comp)도 돌려준다 — 기존 계약(원가·캔·조각 수)만 비교할 때 쓴다.
const core = x => x && ({ boxCost: x.boxCost, cans: x.cans, pieces: x.pieces });
assert.equal(productType("클룹 애사비즈 30개입"), "파우치");
assert.equal(productType("스프린트 에너지 24개입"), "캔");
assert.deepEqual(rateAsOf(card, "2026-09-14", "캔", 24, false), { cost: 4954, exact: true });
assert.deepEqual(rateAsOf(card, "2026-09-14", "캔", 48, true), { cost: 10878, exact: true });
// 261207 오너: 30입은 1박스·송장 1개 → 단품·혼합 모두 5,439원(24입 혼합 박스와 같음, 06-23 소급). 전엔 단품 24+6 분할 7,635원.
// 261207 오너 정정: 오프아워 30입 1박스 5,439원은 **12/6부터**(종료일 없음). 12/5까지는 #88 이전(혼합 8,120 행 · 단품 24+6).
assert.deepEqual(rateAsOf(card, "2026-12-06", "캔", 30, false, { offhour: true }), { cost: 5439, exact: true });
assert.deepEqual(rateAsOf(card, "2027-03-01", "캔", 30, false, { offhour: true }), { cost: 5439, exact: true });
assert.deepEqual(rateAsOf(card, "2026-12-05", "캔", 30, false, { offhour: true }), { cost: 4954 + 2681, exact: false });
assert.deepEqual(rateAsOf(card, "2026-12-06", "캔", 30, true, { offhour: true }), { cost: 5439, exact: true });
assert.deepEqual(rateAsOf(card, "2026-12-05", "캔", 30, true, { offhour: true }), { cost: 8120, exact: true });
// 오프아워가 아닌 「캔」(애사비소다 500mL 등) 30입은 합배가 아니다 → 24+6(단품 4,954+2,681 · 혼합 5,439+단품 6 2,681).
assert.deepEqual(rateAsOf(card, "2026-09-14", "캔", 30, false), { cost: 4954 + 2681, exact: false });
assert.deepEqual(rateAsOf(card, "2026-09-14", "캔", 30, true), { cost: 5439 + 2681, exact: false });
// 261207 오너 정정: 합배(1박스)는 오프아워 캔 30입만. 페트 30은 #88 이전 값(혼합 8,120 행 · 단품 24+6 = 4,954+2,681).
assert.deepEqual(rateAsOf(card, "2026-09-14", "페트", 30, false), { cost: 4954 + 2681, exact: false });
assert.deepEqual(rateAsOf(card, "2026-09-14", "페트", 30, true), { cost: 8120, exact: true });
// 나머지는 24입 박스 + 나머지 박스(30입 박스는 분할에 끼지 않는다). 36 = 24+12, 42 = 24+18(단품 18 행이 없어 혼합 18 3,674), 132 = 24×5+12.
assert.deepEqual(rateAsOf(card, "2026-09-14", "캔", 36, false), { cost: 4954 + 3557, exact: false });
assert.deepEqual(rateAsOf(card, "2026-09-14", "캔", 42, false), { cost: 4954 + 3674, exact: false });
assert.deepEqual(rateAsOf(card, "2026-09-14", "캔", 132, true), { cost: 5439 * 5 + 3557, exact: false });
assert.deepEqual(rateAsOf(card, "2026-09-14", "캔", 36, true), { cost: 8996, exact: true });      // 정가표 정확한 행은 그대로
assert.deepEqual(rateAsOf(card, "2026-09-14", "캔", 60, false), { cost: 4954 * 2 + 3557, exact: false });
const prices = [{ mall: "cloop", brand: "애사비", deal: "기본딜", packCount: 48,
  salePrice: 46900, effectiveFrom: "2026-07-30", effectiveTo: null }];
assert.equal(dealFor("애사비소다", "48개입", "cloop", "2026-09-14", 48, 46900, prices).deal, "기본딜");
assert.equal(dealFor("애사비소다", "24개입", "cloop", "2026-09-14", 24, 25900, prices).deal, "오가닉");
assert.equal(dateValue({ value: "2026-08-01" }), "2026-08-01");
const ledger = new Map([["애사비즈, 파인애플", [{ ef: "2026-01-01", cost: 100 }]]]);
const daily = computeDaily([{ date: "2026-08-01", orderDate: "2026-07-31", deliveredDate: "2026-08-03",
  mallId: "cloop", orderId: "o1", productName: "애사비즈 24개입", optionName: "파인애플 24개입",
  quantity: 1, allocatedNet: 10000 }], ledger, card, []);
assert.equal(daily[0].prior_order_month_orders, 1);
assert.equal(daily[0].prior_order_month_net_revenue, 10000);
assert.equal(daily[0].same_order_month_net_revenue, 0);
assert.equal(daily[0].avg_order_to_ship_days, 1);
assert.equal(daily[0].delivery_date_coverage, 1);
// 261002: 그룹 평균 폴백은 용량 없는 비캔 품목(보틀)을 빼고 캔만 평균한다.
const { parseCost, ovGroups, ovBoxCost } = require("./cost_to_bigquery");
const sp = parseCost([[0, 0, 0, "[상온]클룹_스프린트,진격거,500ml*1입", 0, 0, 400],
  [0, 0, 0, "[상온]클룹_스프린트,에반게리온,보틀", 0, 0, 12580]]);
ovGroups(sp);
assert.deepEqual(core(ovBoxCost("스프린트 신상 에너지 355mL", "개입 수=24개입_1", sp, false)), { boxCost: 9600, cans: 24, pieces: 1 });
// 261207 사이버펑크 2기: 「수량 선택=슈퍼포커스 24개입 + 굿즈」 — 상품명이 앞에 와도 수량 선택 24캔 + 맛 구성(합 24)만 센다.
const sf = parseCost([[0, 0, 0, "[상온]클룹_스프린트,오리지널,355ml*1입", 0, 0, 308], [0, 0, 0, "[상온]클룹_스프린트,울트라바이올렛,355ml*1입", 0, 0, 308],
  [0, 0, 0, "[상온]클룹_스프린트,네온트위스트,355ml*1입", 0, 0, 308]]);
ovGroups(sf);
const cyberPn = "스프린트 슈퍼포커스 에너지 355mL 3종 | 사이버펑크 2기";
assert.deepEqual(core(ovBoxCost(cyberPn, "① 세트 선택 - 굿즈 포함 시 12/28부터 순차 발송=[내 마음대로] 음료 + 원하는 굿즈 1종, ② 수량 선택=슈퍼포커스 24개입 + 데스크 장패드, ③ 맛 선택=[베스트] 오리지널 12 + 울트라바이올렛 6 + 네온트위스트 6", sf, false)),
  { boxCost: 308 * 24, cans: 24, pieces: 3 });
assert.equal(ovBoxCost(cyberPn, "① 세트 선택 - 굿즈 포함 시 12/28부터 순차 발송=[A세트] 입체 아크릴 + 장패드 + 포스터, ② 수량 선택=슈퍼포커스 24개입 (1박스), ③ 맛 선택=[베스트] 오리지널 12 + 울트라바이올렛 6 + 네온트위스트 6", sf, false).cans, 24);
assert.equal(ovBoxCost(cyberPn, "① 세트 선택 - 굿즈 포함 시 12/28부터 순차 발송=[음료 단독] 원하는 맛으로 구성, ② 수량 선택=슈퍼포커스 24개입 (1박스), ③ 맛 선택=울트라바이올렛 24", sf, false).cans, 24);
ovGroups(sp);
// 261002: 상품명에 용량이 없으면 그룹 주력 규격(여기선 500mL) 단가를 쓴다(맛 일치 첫 품목 250mL로 새지 않게).
const as = parseCost([[0, 0, 0, "클룹_애사비소다,오리지널,250ml", 0, 0, 237],
  [0, 0, 0, "클룹_애사비소다,오리지널,500ml", 0, 0, 292],
  [0, 0, 0, "클룹_애사비소다,청사과,500ml", 0, 0, 300]]);
ovGroups(as);
assert.equal(ovBoxCost("[시크릿 특가] 애사비소다 최저가", "맛 선택=오리지널*24", as, false).boxCost, 292 * 24);
assert.equal(ovBoxCost("클룹 애사비소다 250mL", "맛 선택=오리지널*24", as, false).boxCost, 237 * 24);
// 261002: 맛 없는 옵션의 그룹 평균에서 페트를 뺀다.
const ap = parseCost([[0, 0, 0, "클룹_애사비소다,오리지널,500ml", 0, 0, 292],
  [0, 0, 0, "[상온]클룹_페트,애사비소다,오리지널,500ml", 0, 0, 126]]);
ovGroups(ap);
assert.equal(ovBoxCost("클룹 애사비소다 500mL", "개입 수=48개입#1", ap, false).boxCost, 292 * 48);
// 261002: 주력 규격이 250mL인 그룹은 250mL가 기본이다.
const se = parseCost([[0, 0, 0, "클룹_스프린트에너지,사우어베리,250ml", 0, 0, 248],
  [0, 0, 0, "클룹_스프린트에너지,애플블라스트,250ml", 0, 0, 245],
  [0, 0, 0, "클룹_스프린트에너지,레몬,500ml", 0, 0, 420]]);
ovGroups(se);
assert.equal(ovBoxCost("[시크릿 특가] 스프린트 에너지드링크 4종 골라담기", "개입 수=48개입#1", se, false).boxCost, Math.round((248 + 245) / 2) * 48);
// 261002: 맛별 고정 단가(라임브리즈 328 등)를 없앴다 — 원장 단가를 쓴다.
const oh = parseCost([[0, 0, 0, "[상온]클룹_오프아워,라임브리즈,350ml*1입", 0, 0, 351],
  [0, 0, 0, "[상온]클룹_오프아워,피치릴렉서,350ml*1입", 0, 0, 352]]);
ovGroups(oh);
assert.equal(ovBoxCost("클룹 오프아워 350mL", "맛 선택=라임브리즈*24", oh, false).boxCost, 351 * 24);
// 261006: 주문명에 용량이 없으면 카탈로그명 용량으로 원가 단가를 고른다(딜·브랜드는 주문명 그대로).
const { sizedName } = require("./order_cost_daily_v2");
assert.equal(sizedName("[시크릿 특가] 스프린트 에너지드링크 4종 최저가로 골라담기", "[썸머블프 특가] 스프린트 에너지 500mL 4종 | 진격의거인"),
  "[시크릿 특가] 스프린트 에너지드링크 4종 최저가로 골라담기 500ml");
assert.equal(sizedName("클룹 애사비소다 500mL", "클룹 애사비소다 250mL"), "클룹 애사비소다 500mL");
assert.equal(sizedName("[골라담기] 3종 맛보기 럭키박스", "[골라담기] 3종 맛보기 럭키박스"), "[골라담기] 3종 맛보기 럭키박스");
const se5 = parseCost([[0, 0, 0, "클룹_스프린트에너지,사우어베리,250ml", 0, 0, 248], [0, 0, 0, "클룹_스프린트에너지,애플블라스트,250ml", 0, 0, 245],
  [0, 0, 0, "클룹_스프린트에너지,레몬,500ml", 0, 0, 420], [0, 0, 0, "클룹_스프린트에너지,자몽,500ml", 0, 0, 430]]);
ovGroups(se5);
assert.equal(ovBoxCost(sizedName("[시크릿 특가] 스프린트 에너지드링크 4종 최저가로 골라담기", "스프린트 에너지 500mL 4종"), "개입 수=48개입#1", se5, false).boxCost, 425 * 48);
console.log("order_cost_daily_v2 tests: ok");
// 261016: 다브랜드 골라담기(클룹 593) — 상품명에 그룹이 없고 구성은 추가옵션에만 있다. 조각별 그룹·맛 단가로 원가를 낸다.
const { ovMixedBoxCost } = require("./cost_to_bigquery");
const mix = parseCost([[0, 0, 0, "[상온]클룹_애사비소다,사이다,250ml*1입", 0, 0, 290],
  [0, 0, 0, "[상온]클룹_애사비소다,콜라,250ml*1입", 0, 0, 295],
  [0, 0, 0, "[상온]클룹_오프아워,자몽피즈,355ml*1입", 0, 0, 360]]);
ovGroups(mix);
assert.deepEqual(core(ovMixedBoxCost("맛 선택=애사비소다 사이다*12 / 오프아워 자몽피즈*36", mix)), { boxCost: 290 * 12 + 360 * 36, cans: 48, pieces: 2 });
assert.equal(ovMixedBoxCost("맛 선택=애사비소다 사이다*12 / 알수없는음료*12", mix), null);   // 한 조각이라도 못 읽으면 미매칭으로 남긴다
assert.equal(ovMixedBoxCost("맛 선택=애사비소다 사이다", mix), null);                           // 수량 없는 조각
assert.equal(ovBoxCost("[한정판매] 베스트 제품 내맘대로 골라담기", "구성=48개입#1", mix, false), null);
const d593 = computeDaily([{ date: "2026-10-15", orderDate: "2026-10-15", mallId: "cloop", orderId: "o593",
  productName: "[한정판매] 베스트 제품 내맘대로 골라담기", optionName: "구성=48개입#1",
  addOption: "맛 선택=애사비소다 콜라*24 / 오프아워 자몽피즈*24", quantity: 1, allocatedNet: 30000 }],
  new Map([["[상온]클룹_애사비소다,콜라,250ml*1입", [{ ef: "2026-01-01", cost: 295 }]],
           ["[상온]클룹_오프아워,자몽피즈,355ml*1입", [{ ef: "2026-01-01", cost: 360 }]]]), card, []);
assert.equal(d593[0].cost_coverage, 1);
assert.equal(d593[0].cogs, 295 * 24 + 360 * 24);
console.log("order_cost_daily_v2 tests OK");
// 261017: 유주얌 6차 공구 — 상품명·조각에 그룹이 없는 짧은 맛 이름(사과12 + 감귤12 …). 정확히 아는 맛만 그룹을 붙인다.
const { ovShortBoxCost } = require("./cost_to_bigquery");
const yjm = parseCost([[0, 0, 0, "[상온]클룹_애사비소다,오리지널,500ml*1입", 0, 0, 290], [0, 0, 0, "[상온]클룹_애사비소다,오리지널,500ml*1입 페트", 0, 0, 126],
  [0, 0, 0, "[상온]클룹_애사비소다,콜라,500ml*1입", 0, 0, 296], [0, 0, 0, "[상온]클룹_오프아워,피치릴렉서,350ml*1입", 0, 0, 340],
  [0, 0, 0, "[상온]클룹_제로소다,레몬,250ml*1입", 0, 0, 227]]);
ovGroups(yjm);
const YP = "[유주얌 6차 마켓] 클룹 베스트셀러 특가";
assert.deepEqual(core(ovShortBoxCost(YP, "유주얌 전용 특가=[BEST/48개입] 사과24 + 콜라24", yjm)), { boxCost: 290 * 24 + 296 * 24, cans: 48, pieces: 2 });  // 캔 단가(페트 제외)
assert.deepEqual(core(ovShortBoxCost(YP, "유주얌 전용 특가=[혼합/24개입] 피치릴렉서24", yjm)), { boxCost: 340 * 24, cans: 24, pieces: 1 });
assert.equal(ovShortBoxCost(YP, "유주얌 전용 특가=[48개입] 사과24 + 바나나24", yjm), null);   // 모르는 맛 하나라도 있으면 미매칭
assert.equal(ovShortBoxCost("애사비소다 사과 500ml", "사과12", yjm), null);                     // 상품명에 그룹이 있으면 기존 경로
console.log("order_cost_daily_v2 short-flavor tests OK");
// 261119: 원가 미매칭 3종 — 593 맛 이름만 조각(딸기*12)·179 바이탈레몬 페트 옵션·럭키박스 라벨형 구성.
const { ovLabeledBoxCost } = require("./cost_to_bigquery");
const u19 = parseCost([[0, 0, 0, "[상온]클룹_애사비소다,오리지널,500ml*1입", 0, 0, 290], [0, 0, 0, "[상온]클룹_애사비소다,콜라,500ml*1입", 0, 0, 296],
  [0, 0, 0, "[상온]클룹_원더팝,레몬트위스트,350ml*1입", 0, 0, 300], [0, 0, 0, "[상온]클룹_오프아워,피치릴렉서,350ml*1입", 0, 0, 340],
  [0, 0, 0, "[상온]클룹_바이탈레몬스파클링,500ml*1입 페트", 0, 0, 363]]);
ovGroups(u19);
assert.deepEqual(core(ovMixedBoxCost("맛 선택=딸기*12 / 애사비소다 콜라*12", u19)), { boxCost: 293 * 12 + 296 * 12, cans: 24, pieces: 2 });  // 딸기 행 없음 → 애사비소다 캔 평균
const VP = "클룹 바이탈레몬/자몽 스파클링 500mL (페트/캔)";
assert.deepEqual(core(ovShortBoxCost(VP, "맛 선택=[맛보기팩/24개입] 바이탈레몬(페트) 24", u19)), { boxCost: 363 * 24, cans: 24, pieces: 1 });
assert.deepEqual(core(ovShortBoxCost(VP, "맛 선택=[최대할인/96개입] 바이탈레몬(페트) 96", u19)), { boxCost: 363 * 96, cans: 96, pieces: 1 });
assert.equal(ovShortBoxCost(VP, "맛 선택=[24개입] 바이탈레몬(캔) 24", u19), null);   // 캔은 페트 단가로 새지 않게 미매칭 유지
const LB = "[골라담기] 3종 맛보기 럭키박스";
assert.deepEqual(core(ovLabeledBoxCost(LB, "애사비소다 ①=콜라 (12개입), 애사비소다 ②=사과 (12개입), 원더팝=레몬트위스트 (12개입), 오프아워=피치릴렉서 (12개입)", u19)),
  { boxCost: (296 + 290 + 300 + 340) * 12, cans: 48, pieces: 4 });
assert.equal(ovLabeledBoxCost(LB, "애사비소다 ①=콜라 (12개입), 알수없음=무엇 (12개입)", u19), null);
assert.equal(ovLabeledBoxCost("클룹 애사비소다 500ml", "애사비소다 ①=콜라 (12개입), 애사비소다 ②=사과 (12개입)", u19), null);   // 상품명에 그룹이 있으면 기존 경로
console.log("order_cost_daily_v2 unmatched-option tests OK");
// 261021: 슈퍼포커스 굿즈 세트 단계형 옵션 — 병수는 「수량 선택=N개입」만. 맛 숫자·굿즈 「3종」을 더하지 않는다.
const spf = parseCost([[0, 0, 0, "[상온]클룹_스프린트,슈퍼포커스 오리지널,355ml*1입", 0, 0, 330], [0, 0, 0, "[상온]클룹_스프린트,슈퍼포커스 울트라바이올렛,355ml*1입", 0, 0, 340]]);
ovGroups(spf);
const SPN = "스프린트 슈퍼포커스 에너지 355mL 3종 | 사이버펑크";
const sf1 = ovBoxCost(SPN, "① 세트 선택=음료 + 장패드 세트, ② 음료 수량 선택=24개입 (1박스), ③ 맛 선택=[베스트] 오리지널 12개입 + 울트라바이올렛 12개입", spf, false);
assert.deepEqual(core(sf1), { boxCost: 330 * 12 + 340 * 12, cans: 24, pieces: 2 });
const sf2 = ovBoxCost(SPN, "① 세트 선택=[한정판매] 음료 + 굿즈 3종 세트 (아크릴스탠드 + 장패드 + 메탈키링 1종), ② 음료 수량 선택=72개입", spf, false);
assert.equal(sf2.cans, 72);
const sf3 = ovBoxCost(SPN, "① 세트 선택=[베스트] 음료 단독 세트, ② 음료 수량 선택=48개입 (2박스), ③ 맛 선택=오리지널 12개입", spf, false);
assert.equal(sf3.cans, 48);   // 맛 합계가 수량과 안 맞으면 수량을 믿는다
assert.equal(ovBoxCost(SPN, "개입 수=24개입_1", spf, false).cans, 24);   // 기존 형식 그대로
console.log("order_cost_daily_v2 set-option tests OK");
// 261115: 줄 브랜드 분할 — 혼합 상자는 조각 브랜드로 원가·캔·순매출을 나누고, 합계 원가는 그대로다. 딜 축에 순매출(net)을 싣는다.
const { lineBrandSplit } = require("./order_cost_daily_v2");
ovGroups(mix);
const dm2 = computeDaily([{ date: "2026-11-02", orderDate: "2026-11-02", mallId: "cloop", orderId: "m1",
  productName: "[한정판매] 베스트 제품 내맘대로 골라담기", optionName: "구성=48개입#1",
  addOption: "맛 선택=애사비소다 콜라*24 / 오프아워 자몽피즈*24", quantity: 1, allocatedNet: 30000 },
  { date: "2026-11-02", orderDate: "2026-11-02", mallId: "cloop", orderId: "m2",
  productName: "클룹 애사비소다 250mL", optionName: "맛 선택=사이다*24", quantity: 1, allocatedNet: 12000 }],
  new Map([["[상온]클룹_애사비소다,콜라,250ml*1입", [{ ef: "2026-01-01", cost: 295 }]],
           ["[상온]클룹_애사비소다,사이다,250ml*1입", [{ ef: "2026-01-01", cost: 290 }]],
           ["[상온]클룹_오프아워,자몽피즈,355ml*1입", [{ ef: "2026-01-01", cost: 360 }]]]), card, []);
const deals2 = JSON.parse(dm2[0].deal_breakdown_json), by2 = b => deals2.filter(x => x.brand === b);
assert.equal(dm2[0].cogs, 295 * 24 + 360 * 24 + 290 * 24);                                   // 합계 불변
assert.equal(deals2.reduce((s, x) => s + x.cogs, 0), dm2[0].cogs);
assert.equal(deals2.reduce((s, x) => s + x.net, 0), 42000);                                   // 순매출 = 줄 배분액 합
assert.equal(by2("오프아워")[0].cogs, 360 * 24);                                                // 예전엔 콜라 몫까지 오프아워
assert.equal(by2("오프아워")[0].net, 15000);                                                    // 캔 수 비율
assert.equal(by2("콜사비")[0].cogs, 295 * 24);
assert.equal(by2("애사비즈")[0].net, 12000);                                                    // 맛 글자에 브랜드가 없으면 상품명 브랜드(기존과 같음)
assert.equal(deals2.reduce((s, x) => s + x.item_lines, 0), dm2[0].item_line_count);           // 줄 수는 한 번만
assert.deepEqual(lineBrandSplit(null, "아무거나", "기타"), [{ brand: "기타", cogsShare: 1, unitShare: 1 }]);
assert.deepEqual(lineBrandSplit({ comp: [{ text: "오리지널", cogs: 100, cans: 2 }] }, "클룹 애사비소다", "콜사비"),
  [{ brand: "애사비즈", cogsShare: 1, unitShare: 1 }]);
console.log("order_cost_daily_v2 brand-split tests OK");

// 261118 「개입 수=N개입」 + 반각 「+」 맛 구성: 총 개입 수와 맛별 수량을 더하지 않는다(11-17 오프아워 24입이 42캔으로 집계).
const ohp = parseCost([[0, 0, 0, "[상온]클룹_오프아워,라임브리즈,350ml*1입", 0, 0, 351],
  [0, 0, 0, "[상온]클룹_오프아워,피치릴렉서,350ml*1입", 0, 0, 352],
  [0, 0, 0, "[상온]클룹_오프아워,자몽피즈,350ml*1입", 0, 0, 353]]);
ovGroups(ohp);
const ohPn = "[시크릿 특가] 300만 캔 돌파 기념! 클룹 오프아워 최저가";
assert.equal(ovBoxCost(ohPn, "① 개입 수=[체험팩] 24개입, ② 맛 구성=[베스트] 라임 12 + 자몽 6 + 피치릴렉서 6", ohp, false).cans, 24);
assert.equal(ovBoxCost(ohPn, "① 개입 수=[체험팩] 24개입, ② 맛 구성=[베스트] 라임 12 + 자몽 6 + 피치릴렉서 6", ohp, false).boxCost, 351 * 12 + 353 * 6 + 352 * 6);
assert.equal(ovBoxCost(ohPn, "① 개입 수=[베스트] 48개입, ② 맛 구성=[베스트] 라임브리즈 24 ＋ 자몽피즈 12 ＋ 피치릴렉서 12", ohp, false).cans, 48);
// 1+1 「(본품+증정)」: 증정 6입은 같은 주문의 100원 줄로 따로 온다 — 본품 구성만 센다.
const ohOne = "[출시특가] 오프아워 시크릿 1+1 & 100원 특가!";
assert.equal(ovBoxCost(ohOne, "개입 수=[베스트] 30개입 (24+6), 본품 구성 *6개입 별도 선택=[NEW] 라임 12 + 자몽 12", ohp, false).cans, 24);
assert.equal(ovBoxCost(ohOne, "① 총 개입 수=[체험팩] 18개입 (12+6), ② 본품 구성 *6개입 별도 선택=[베스트] 라임브리즈 6 ＋ 피치릴렉서 6", ohp, false).cans, 12);
console.log("order_cost_daily_v2 pack-total tests OK");

// 261207 v3.5.1: 한 맛 팩 라벨 괄호 「[맛보기팩/20개입]」의 「/」는 혼합이 아니다. 괄호 밖 「/」·「+」·골라담기는 그대로 혼합.
const { optMixed } = require("./order_cost_daily_v2");
assert.equal(optMixed("개입 수=[맛보기팩/20개입] 화이바 20"), false);
assert.equal(optMixed("애사비소다 500mL=[BEST/48개입] 딸기 48"), false);
assert.equal(optMixed("맛 선택=애사비소다 콜라*24 / 오프아워 자몽피즈*24"), true);
assert.equal(optMixed("① 개입 수=[체험팩] 24개입, ② 맛 구성=[베스트] 라임 12 + 자몽 6 + 피치릴렉서 6"), true);
assert.equal(optMixed("[한정판매] 골라담기 48개입"), true);
assert.equal(optMixed("파인애플 24개입"), false);
// 화이바 단품 20입 = 단품 요율(혼합 요율표엔 20입이 없어 46입으로 올림되던 값과 대비).
assert.equal(rateAsOf(card, "2026-12-06", "화이바", 20, false).cost, 4954);
assert.equal(rateAsOf(card, "2026-12-06", "화이바", 20, true).cost, 12589);
console.log("order_cost_daily_v2 mixed-flag tests OK");

// 261207 v3.6.0 파싱 보강 3종(ovExtraBoxCost).
const { ovExtraBoxCost } = require("./order_cost_daily_v2");
const xc = parseCost([[0, 0, 0, "[상온]클룹_애사비소다,레몬비니거,500ml*1입", 0, 0, 290], [0, 0, 0, "[상온]클룹_애사비소다,오리지널,500ml*1입", 0, 0, 280],
  [0, 0, 0, "[상온]클룹_오프아워,스윗피치,350ml*1입", 0, 0, 330], [0, 0, 0, "[상온]클룹_오프아워,라임브리즈,350ml*1입", 0, 0, 320],
  [0, 0, 0, "[상온]클룹_오프아워티,캐모마일,350ml*1입", 0, 0, 406]]);
ovGroups(xc);
// ② 무한담기: 「(6개입)」 조각을 모두 센다(전: 첫 6캔만).
const xs = ovExtraBoxCost("[시크릿 한정] 애사비소다 6개입 무한담기 초특가 500ml", "6개입 6900원=레몬비니거 (6개입), 6개입 5900원=사과 (6개입), 6개입 4900원=레몬비니거 (6개입)", "", xc);
assert.equal(xs.cans, 18); assert.equal(xs.boxCost, 290 * 12 + 280 * 6);
// ① 추가옵션 맛 구성 + 이웃 그룹: 오프아워티(캐모마일만) 상품의 스윗피치는 오프아워 단가.
const xa = ovExtraBoxCost("[온라인 최저가] 클룹 오프아워 티 캐모마일 350mL 골라담기", "개입 수=12개입_1", "맛 선택=스윗피치*6 / 캐모마일*6", xc);
assert.equal(xa.cans, 12); assert.equal(xa.boxCost, 330 * 6 + 406 * 6);
// 추가옵션 합이 옵션 병수와 다르면 손대지 않는다.
assert.equal(ovExtraBoxCost("클룹 애사비소다 500ml", "애사비소다 500mL=[24개입] 레몬비니거 24", "맛 선택=레몬비니거*12", xc), null);
// 어느 그룹에도 없는 맛이면 null(기존 그룹 평균 경로).
assert.equal(ovExtraBoxCost("클룹 애사비소다 500ml", "애사비소다 500mL=[12개입] 레몬비니거 12", "맛 선택=없는맛*12", xc), null);
// ③ 증정팩: ② 6캔을 더한다.
const xg = ovExtraBoxCost("[시크릿 할인] 애사비소다 1+1 & 100원 500ml", "① 개입 수=[체험팩] 레몬비니거 12+12개입, ② 100원 증정팩=[추가 혜택] 레몬비니거 6개입", "", xc);
assert.equal(xg.cans, 30); assert.equal(xg.boxCost, 290 * 30);
console.log("order_cost_daily_v2 extra-parse tests OK");
