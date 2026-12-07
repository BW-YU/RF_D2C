#!/usr/bin/env node
/**
 * 주문 구성 기반 일별 원가·물류 추정 v2.
 *
 * 계산 grain: shipped_date × mall × order_id × order_item_code
 * 저장 grain: shipped_date × mall. 주문월→출고월 이월을 별도 보존한다.
 * Cafe24 delivered_date는 역사 구간 결손이 커 회계 인식일로 직접 쓰지 않는다.
 * 회계 실청구가 아니며, 미매칭을 버리지 않고 품질 컬럼으로 함께 저장한다.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const { BigQuery } = require("@google-cloud/bigquery");
const {
  ovSizeOf, sizedName, parseCost, ovGroups, ovBoxCost, ovMixedBoxCost, ovShortBoxCost, ovLabeledBoxCost, sheetForDate, readCostLedger,
  kstDateStr, addDaysStr, ovGrpOf, ovFlavorCost, ovCleanFl,
} = require("./cost_to_bigquery");

const PROJECT = process.env.BQ_PROJECT || "rf-ads-db-500505";
const LOCATION = process.env.BQ_LOCATION || "asia-northeast3";
const SOURCE = "cafe24.rf_cafe24_order_items_current";
const TARGET = "mart.dtc_order_cost_daily_v2";
const ORDER_TARGET = "mart.dtc_order_cost_daily_v3";
const LOOKBACK_DAYS = Number(process.env.LOOKBACK_DAYS || 3);
const ENGINE_VERSION = "order-cost-v2.6.1";   // 261207 혼합 판정·유형 혼합 물류(아래 optMixed·shipFor 주석)
const ORDER_ENGINE_VERSION = "order-cost-v3.6.3";   // 261207 v3.6.3 「수량 선택=상품명 N개입」 캔 수 과다 수정(사이버펑크 2기)
// const ORDER_ENGINE_VERSION_PREV_362 = "order-cost-v3.6.2";   // 261207 v3.6.2 오프아워 30입 1박스 12/6부터(정가표 effective_date)   // 261207 v3.6.1 캔·페트 24입 박스 분할(rateAsOf)   // 261207 v3.6.0 중복 적재 제거·쿠폰 차감 매출·파싱 3종(ovExtraBoxCost)
// const ORDER_ENGINE_VERSION_PREV = "order-cost-v3.5.1";   // 261207 v3.5.0 혼합 유형 → v3.5.1 주 유형 자기 요율 + 나머지 단품, 「[라벨/NN개입]」 오판 제거
const COST_MIN_COVERAGE = Number(process.env.COST_MIN_COVERAGE || 0.95);
const SHIP_MIN_COVERAGE = Number(process.env.SHIP_MIN_COVERAGE || 0.95);

function csvCells(line) {
  const out = []; let cur = "", quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
    else if (ch === '"') quoted = !quoted;
    else if (ch === "," && !quoted) { out.push(cur); cur = ""; }
    else cur += ch;
  }
  out.push(cur); return out;
}

function dateValue(v) {
  if (!v) return "";
  return String(v && v.value != null ? v.value : v).slice(0, 10);
}

function loadRatecard(file = path.join(__dirname, "ship_ratecard.csv")) {
  const lines = fs.readFileSync(file, "utf8").trim().split(/\r?\n/);
  const head = csvCells(lines.shift());
  return lines.map(line => Object.fromEntries(head.map((h, i) => [h, csvCells(line)[i]])))
    .map(r => ({ effectiveDate: r.effective_date, productType: r.product_type,
      units: Number(r.unit_count), packType: r.pack_type, cost: Number(String(r.cost).replace(/,/g, "")) }))
    .filter(r => r.effectiveDate && r.productType && r.units > 0 && r.cost > 0);
}

function brandOf(name, option) {
  const s = `${name || ""} ${option || ""}`;
  if (/오프아워|피치릴렉서|라임브리즈|자몽피즈/.test(s)) return "오프아워";
  if (/원더팝|더팝/.test(s)) return "원더팝";
  if (/소요일|한끼|두유/.test(s)) return "소요일";
  if (/푸룬|프룬|화이바/.test(s)) return "화이바";
  if (/사사비|애사비(?:소다)?\s*사이다/.test(s)) return "사사비";
  if (/애사비(?:소다)?\s*딥|애사비딥/.test(s)) return "애사비딥";
  if (/자두/.test(s)) return "자사비";
  if (/콜라/.test(s)) return "콜사비";
  if (/스프린트|에너지/.test(s)) return "스프린트";
  if (/애사비/.test(s)) return "애사비즈";
  return "기타";
}

// 261115 줄 브랜드 분할: brandOf(상품명+옵션)는 첫 정규식 일치 하나로 줄 전체를 붙여, 조합팩·혼합 상자(593 골라담기
//   「애사비소다 콜라*24 / 오프아워 자몽피즈*24」)가 통째로 오프아워로 갔다 — 브랜드별 원가율이 7월 오프아워 44%·스프린트 12%처럼
//   튀어 대시보드가 브랜드 손익에 쓰지 못했다. 파서가 조각(comp)을 주면 조각마다 브랜드를 정하고 원가는 조각 원가, 캔·순매출은
//   캔 수 비율로 나눈다. 조각 글자에 브랜드가 없으면(맛 이름만: 「오리지널」) 상품명만으로 본 브랜드, 그것도 기타면 기존 브랜드.
//   딜 판정(dealFor)은 기존 brandOf 그대로 — 딜 축은 바꾸지 않는다. 합계 원가·물류는 변하지 않는다.
function lineBrandSplit(parsed, productName, fallback) {
  const comp = parsed && Array.isArray(parsed.comp) ? parsed.comp.filter(c => c.cans > 0) : [];
  if (!comp.length) return [{ brand: fallback, cogsShare: 1, unitShare: 1 }];
  const nameBrand = brandOf(productName, "");
  const by = new Map();
  for (const c of comp) {
    const own = brandOf(c.text, "");
    const b = own !== "기타" ? own : (nameBrand !== "기타" ? nameBrand : fallback);
    const z = by.get(b) || { cogs: 0, cans: 0 }; z.cogs += c.cogs || 0; z.cans += c.cans; by.set(b, z);
  }
  const tc = [...by.values()].reduce((a, z) => a + z.cogs, 0), tu = [...by.values()].reduce((a, z) => a + z.cans, 0);
  return [...by.entries()].map(([brand, z]) => ({ brand, cogsShare: tc > 0 ? z.cogs / tc : z.cans / tu, unitShare: z.cans / tu }));
}

function priceBrand(brand) {
  if (["애사비즈", "자사비", "콜사비", "사사비", "애사비딥"].includes(brand)) return "애사비";
  if (brand === "푸룬화이바") return "화이바";
  return brand;
}

function dealFor(name, option, mall, date, units, grossPerSet, priceLog) {
  const brand = brandOf(name, option), pb = priceBrand(brand);
  const candidates = priceLog.filter(r => r.mall === mall && r.brand === pb && r.packCount === units
    && r.effectiveFrom <= date && (!r.effectiveTo || date <= r.effectiveTo));
  if (!candidates.length) return { deal: "오가닉", brand, exact: false, priceGap: null };
  const best = candidates.reduce((a, r) => Math.abs(r.salePrice - grossPerSet) < Math.abs(a.salePrice - grossPerSet) ? r : a);
  const gap = Math.abs(best.salePrice - grossPerSet);
  return { deal: best.deal, brand, exact: gap <= Math.max(1000, best.salePrice * 0.05), priceGap: gap };
}

function productType(productName) {
  const s = String(productName || "");
  if (/1\.5\s*l|1\.5\s*리터/i.test(s)) return "1.5L";
  if (/파우치|애사비즈|사사비|리사비|패사비|화이바/.test(s)) return /화이바/.test(s) ? "화이바" : "파우치";
  if (/페트|PET/i.test(s)) return "페트";
  return "캔";
}

// 261207 오너(P-MKT 경유) 「12/6 주문당 물류 12,448원 과대」 진단: 옵션 「개입 수=[맛보기팩/20개입] 화이바 20」·
//   「[BEST/48개입] 딸기 48」처럼 **한 맛 팩의 라벨 괄호 안 「/」**를 혼합 표시로 읽어 단품 주문이 혼합 요율로 갔다
//   (화이바 혼합 요율표는 46·66·86입만 있어 20입이 46입 박스 ₩12,589로 올림 — 단품 20입은 ₩4,954).
//   「[…NN개입]」 라벨 괄호만 지우고 판정한다. 골라담기·「+」·「혼합」과 괄호 밖 「/」는 그대로 혼합이다.
function optMixed(optionName) {
  return /\+|\/|혼합|골라/i.test(String(optionName || "").replace(/\[[^\]]*\d+\s*개입[^\]]*\]/g, ""));
}

// ── 261207 v3.6.0 파싱 보강 (P-MKT 12/6 독립 재계산 cogs_verify_1206 — 상품 495·614·629·230·627 차이) ──────────────
// 맛 단가: 상품명 그룹에 그 맛이 있으면 그 그룹, 없으면 이름이 겹치는 이웃 그룹(오프아워티 ↔ 오프아워)에서 찾는다.
//   629 「클룹 오프아워 티 캐모마일 350mL 골라담기」는 그룹이 「오프아워티」(캐모마일만)라 스윗피치·라임 등도 캐모마일 단가(406원)로 갔다.
//   어느 그룹에도 맛이 없으면 null — 호출부가 기존 경로(그룹 평균)로 돌아간다.
function addFlavorUnit(pn, text, costs) {
  const grp = ovGrpOf(pn); if (!grp) return null;
  const fl = ovCleanFl(text); if (!fl) return null;
  const hit = g => costs.some(c => c.grp === g && c.flav && (fl.includes(c.flav) || c.flav.includes(fl)));
  if (hit(grp)) return ovFlavorCost(pn, fl, costs, false);
  const size = ovSizeOf(pn);
  const near = [...new Set(costs.map(c => c.grp))].filter(g => g && g !== grp && (grp.startsWith(g) || g.startsWith(grp)) && hit(g));
  return near.length ? ovFlavorCost(`${near[0]}${size ? ` ${size}ml` : ""}`, fl, costs, false) : null;
}
// 세 경우만 다룬다. 해당 없으면 null → 기존 파서 체인.
//   ① 추가옵션 맛 구성 「맛 선택=딸기*24 / 제주감귤*24 …」(230·627·471·629): 기존은 옵션 「24개입」만 읽어 그룹 평균 단가(289원).
//      조각이 전부 「맛*수」이고 합이 옵션 병수와 같을 때만 맛별 단가로 바꾼다(병수는 바꾸지 않는다).
//   ② 무한담기 「6개입 6900원=레몬비니거 (6개입), 6개입 5900원=신비복숭아 (6개입) …」(495): 첫 「6개입」만 읽어 42캔을 6캔으로 셌다.
//   ③ 증정팩 「① 개입 수=[체험팩] 바이탈레몬 12+12개입, ② 100원 증정팩=[추가 혜택] 바이탈레몬 6개입」(614): ② 6캔 누락.
//      이 상품은 증정분이 별도 100원 줄로 오지 않는다(11/20~12/6 614 주문 전수 확인) — 오프아워 1+1(ovPieces 주석)과 다르다.
function ovExtraBoxCost(pn, on, add, costs) {
  on = String(on || ""); add = String(add || "");
  const gm = on.match(/②\s*[^=]*증정팩\s*[=:：]\s*(?:\[[^\]]*\]\s*)?(.+?)\s*(\d+)\s*개입\s*$/);
  if (gm) {
    const main = ovBoxCost(pn, on, costs, false), gift = ovBoxCost(pn, `${gm[1]} ${gm[2]}개입`, costs, false);
    if (main && gift && main.cans > 0 && gift.cans > 0)
      return { boxCost: main.boxCost + gift.boxCost, cans: main.cans + gift.cans, pieces: (main.pieces || 1) + (gift.pieces || 1),
        comp: [...(main.comp || [{ text: pn, cogs: main.boxCost, cans: main.cans }]), ...(gift.comp || [{ text: gm[1], cogs: gift.boxCost, cans: gift.cans }])] };
  }
  const segs = [...on.matchAll(/=\s*([^,=]+?)\s*\((\d+)\s*개입\)/g)];
  if (segs.length >= 2) {
    const p = ovBoxCost(pn, segs.map(m => `${m[1].trim()} ${m[2]}`).join(" + "), costs, false);
    if (p && p.cans === segs.reduce((a, m) => a + +m[2], 0)) return p;
  }
  const am = add.match(/^[^=]*=\s*(.+)$/);
  if (am) {
    const parts = am[1].split(/\s*\/\s*/).map(x => x.trim()).filter(Boolean).map(x => x.match(/^(.*?)\s*[*xX×]\s*(\d+)\s*$/));
    const base = ovBoxCost(pn, on, costs, false);
    if (parts.length && parts.every(Boolean) && base) {
      let boxCost = 0, cans = 0; const comp = [];
      for (const m of parts) {
        const unit = addFlavorUnit(pn, m[1], costs); if (!(unit > 0)) return null;
        boxCost += unit * +m[2]; cans += +m[2]; comp.push({ text: m[1], cogs: unit * +m[2], cans: +m[2] });
      }
      if (cans === base.cans) return { boxCost, cans, pieces: parts.length, comp };
    }
  }
  return null;
}

function latestRows(card, date, type, pack) {
  const latestByUnits = new Map();
  for (const r of card) {
    if (!(r.effectiveDate <= date && r.productType === type && r.packType === pack)) continue;
    const prev = latestByUnits.get(r.units);
    if (!prev || r.effectiveDate > prev.effectiveDate) latestByUnits.set(r.units, r);
  }
  return [...latestByUnits.values()].sort((a, b) => a.units - b.units);
}

// 261207 오너 정정(P-MKT msg_4222ccea418f): 한 박스(합배)로 나가는 건 **오프아워 30입(캔 30입)뿐**이고 나머지는 24입 단위로 박스를 나눈다
//   (36 = 24+12, 42 = 24+18, 132 = 24×5+12). 캔·페트는 정가표에 정확한 행이 없으면 「24입 박스 × n + 나머지 박스」로 계산한다.
//   나머지 박스 요율: ① 같은 단품/혼합 표의 그 입수 행 ② 없으면 반대 표(단품↔혼합)의 그 입수 행(예: 단품 18 → 혼합 18 3,674)
//   ③ 그래도 없으면 같은 표에서 나머지 이상인 가장 작은 박스. 30입 행은 정확히 30일 때만 쓴다(분할에 끼지 않는다).
//   그 밖의 유형(화이바 20·파우치 15·1.5L)은 기존 「큰 규격부터 분할」 그대로.
//   ⚠️ 이 엔진의 「캔」에는 애사비소다 500mL(실제 페트)도 들어 있다(productType 주석). 12/1~6 캔 30입 1,543건 중
//   무한담기·1+1·100원 애사비소다가 섞여 있어, **30입 행은 그 유형 줄이 전부 오프아워일 때만**(opts.offhour) 쓴다.
//   오프아워 30입 5,439원 행은 2026-12-06부터(종료일 없음, 오너 12/7 정정) — 그 전은 정가표 원래 행(혼합 8,120 · 단품 24+6).
//   그 밖의 30입은 24+6으로 나눈다.
const BOX24_TYPES = new Set(["캔", "페트"]);

function rateAsOf(card, date, type, units, mixed, opts = {}) {
  const pack = mixed ? "혼합" : "단품";
  const rows = latestRows(card, date, type, pack).filter(r => !(r.units === 30 && type === "캔" && !opts.offhour));
  const exact = rows.find(r => r.units === units);
  if (exact) return { cost: exact.cost, exact: true };
  if (BOX24_TYPES.has(type)) {
    const box = rows.find(r => r.units === 24);
    if (box) {
      const n = Math.floor(units / 24), rem = units - n * 24;
      let cost = n * box.cost;
      if (rem > 0) {
        const other = latestRows(card, date, type, mixed ? "단품" : "혼합").filter(r => r.units !== 30);
        const r = rows.find(x => x.units === rem) || other.find(x => x.units === rem) || rows.find(x => x.units >= rem);
        if (!r) return null;
        cost += r.cost;
      }
      return cost > 0 ? { cost, exact: false } : null;
    }
  }
  // 정가표에 정확한 박스가 없으면 큰 규격부터 결정론적으로 분할한다.
  let remain = units, cost = 0;
  for (const r of [...rows].sort((a, b) => b.units - a.units)) {
    const n = Math.floor(remain / r.units); cost += n * r.cost; remain -= n * r.units;
  }
  if (remain > 0 && rows.length) { const fit = rows.find(r => r.units >= remain) || rows[rows.length - 1]; cost += fit.cost; remain = 0; }
  return cost > 0 && remain === 0 ? { cost, exact: false } : null;
}

// 261006: 용량 보충 sizedName은 cost_to_bigquery.js 공용(레거시·v3 같은 규칙). 근거는 그 주석 참고.
function computeDaily(rawRows, ledger, ratecard, priceLog = []) {
  const byDate = new Map();
  for (const r of rawRows) {
    const d = r.date && r.date.value ? String(r.date.value) : String(r.date || "").slice(0, 10);
    if (!byDate.has(d)) byDate.set(d, []); byDate.get(d).push(r);
  }
  const output = [];
  for (const [date, rows] of byDate) {
    const costs = parseCost(sheetForDate(ledger, date));
    const orders = new Map();
    for (const r of rows) {
      const key = `${r.mallId}|${r.orderId}`;
      if (!orders.has(key)) orders.set(key, { mall: String(r.mallId), id: String(r.orderId), lines: [] });
      orders.get(key).lines.push(r);
    }
    const acc = new Map();
    for (const order of orders.values()) {
      const a = acc.get(order.mall) || { report_date: date, mall: order.mall, net_revenue: 0, cogs: 0, logistics: 0,
        order_count: 0, item_line_count: 0, item_quantity: 0, cogs_matched_lines: 0,
        logistics_matched_orders: 0, exact_rate_orders: 0, unmatched_cogs_lines: 0,
        unmatched_logistics_orders: 0, deal_mapped_lines: 0, prior_order_month_orders: 0,
        prior_order_month_net_revenue: 0, same_order_month_net_revenue: 0,
        order_to_ship_lag_days_sum: 0, order_to_ship_lag_orders: 0,
        delivered_date_orders: 0, deals: new Map() };
      a.order_count++;
      const orderDate = dateValue(order.lines[0].orderDate);
      const orderNet = order.lines.reduce((s, x) => s + Number(x.allocatedNet || 0), 0);
      if (orderDate) {
        const lag = Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${orderDate}T00:00:00Z`)) / 86400000);
        if (Number.isFinite(lag)) { a.order_to_ship_lag_days_sum += lag; a.order_to_ship_lag_orders++; }
        if (orderDate.slice(0, 7) < date.slice(0, 7)) {
          a.prior_order_month_orders++; a.prior_order_month_net_revenue += orderNet;
        } else {
          a.same_order_month_net_revenue += orderNet;
        }
      }
      if (order.lines.some(x => dateValue(x.deliveredDate))) a.delivered_date_orders++;
      let units = 0, orderCogs = 0, orderCostOk = true;
      const parsedLines = [];
      const types = new Set(), components = new Set(), unitsByType = new Map(), compsByType = new Map(), optByType = new Map(), nonOffhour = new Set();
      for (const r of order.lines) {
        const qty = Number(r.quantity || 0); a.item_line_count++; a.item_quantity += Math.max(qty, 0);
        const pn = String(r.productName || ""), on = String(r.optionName || "");
        a.net_revenue += Number(r.allocatedNet || 0);
        // 261016: 상품명에 그룹이 없는 다브랜드 골라담기는 추가옵션 구성으로 원가를 낸다(ovMixedBoxCost 주석).
        const parsed = (order.mall !== "sprint" ? ovExtraBoxCost(sizedName(pn, r.catalogName), on, r.addOption, costs) : null)   // 261207 v3.6.0
          || ovBoxCost(sizedName(pn, r.catalogName), on, costs, order.mall === "sprint")
          || (order.mall !== "sprint" && r.addOption ? ovMixedBoxCost(r.addOption, costs) : null)
          || (order.mall !== "sprint" ? ovShortBoxCost(pn, on, costs) : null)    // 261017 공구 짧은 맛 이름(ovShortBoxCost 주석)
          || (order.mall !== "sprint" ? ovLabeledBoxCost(pn, on, costs) : null);  // 261119 럭키박스 라벨형 구성(ovLabeledBoxCost 주석)
        const dm = parsed ? dealFor(pn, on, order.mall, date, parsed.cans,
          Number(r.allocatedNet || 0) * 1.1 / Math.max(qty, 1), priceLog)
          : { deal: "오가닉", brand: brandOf(pn, on), exact: false };
        if (dm.exact) a.deal_mapped_lines++;
        const lineNet = Number(r.allocatedNet || 0);
        if (!parsed || !(parsed.boxCost > 0) || !(parsed.cans > 0) || !(qty > 0)) {
          a.unmatched_cogs_lines++; orderCostOk = false;
          parsedLines.push({ ...dm, cogs: 0, units: 0, net: lineNet, line: 1 }); continue;
        }
        a.cogs_matched_lines++; orderCogs += qty * parsed.boxCost; units += qty * parsed.cans;
        const split = lineBrandSplit(parsed, pn, dm.brand);
        split.forEach((x, i) => parsedLines.push({ ...dm, brand: x.brand, cogs: qty * parsed.boxCost * x.cogsShare,
          units: qty * parsed.cans * x.unitShare, net: lineNet * x.unitShare, line: i === 0 ? 1 : 0 }));
        const pt = productType(pn);
        types.add(pt); components.add(`${pn}|${on}`);
        unitsByType.set(pt, (unitsByType.get(pt) || 0) + qty * parsed.cans);
        if (!compsByType.has(pt)) compsByType.set(pt, new Set());
        compsByType.get(pt).add(`${pn}|${on}`);
        if (optMixed(on)) optByType.set(pt, true);
        if (!/오프아워/.test(pn)) nonOffhour.add(pt);   // 261207 30입 합배는 오프아워(캔)만
      }
      a.cogs += orderCogs;
      // 261207 오너(P-MKT 경유): 한 주문에 유형이 2종 이상(캔+화이바 등 — 12/6 감사제 화이바 동봉 377건)이면 전에는 type=null로
      //   물류 미매칭 → 그날 is_trusted=false → 대시보드 CM1이 마감 비율 대용으로 떨어졌다.
      //   v3.5.0은 「주 유형 혼합 요율 × 전체 캔 수」였는데 12/6 혼합 주문 건당 ₩21,660(평소 주문의 2배)로 과대 → v3.5.1:
      //   **주 유형(캔 수 최다) = 그 유형만의 구성으로 단품/혼합 판정한 자기 요율, 나머지 유형 = 단품 요율(없으면 혼합) 합.**
      //   근거: 화이바 20입은 자체 케이스(단품 ₩4,954)로 나가고 정가표가 박스 단위라, 동봉분을 별도 케이스로 더하는 쪽이
      //   「없던 혼합 박스로 올림」보다 출고에 가깝다. 12/6 380건 비교는 PR 본문. 「캔」/「페트」 분류 차는 정가표 금액이
      //   사실상 같아(24입 단품 둘 다 ₩4,954) 영향이 없다 — 500mL 페트가 「캔」으로 분류되는 것은 정가표 대사(260913 9월 마감)
      //   기준이라 이번에 바꾸지 않는다.
      const mixed = components.size > 1 || order.lines.some(r => optMixed(r.optionName));
      let ship = null;
      if (types.size === 1 && units > 0) {
        ship = rateAsOf(ratecard, date, [...types][0], units, mixed, { offhour: !nonOffhour.has([...types][0]) });
      } else if (types.size > 1) {
        const ranked = [...unitsByType.entries()].sort((x, y) => y[1] - x[1]);
        let cost = 0, ok = true;
        ranked.forEach(([t, u], i) => {
          const own = compsByType.get(t).size > 1 || !!optByType.get(t);
          const oh = { offhour: !nonOffhour.has(t) };
          const s = i === 0 ? rateAsOf(ratecard, date, t, u, own, oh)
            : (rateAsOf(ratecard, date, t, u, false, oh) || rateAsOf(ratecard, date, t, u, true, oh));
          if (s) cost += s.cost; else ok = false;
        });
        ship = ok && cost > 0 ? { cost, exact: false } : null;
      }
      if (ship) { a.logistics += ship.cost; a.logistics_matched_orders++; if (ship.exact) a.exact_rate_orders++; }
      else a.unmatched_logistics_orders++;
      for (const line of parsedLines) {
        const key = `${line.brand}|${line.deal}`;
        const d = a.deals.get(key) || { brand: line.brand, deal: line.deal, cogs: 0, logistics: 0, net: 0, item_lines: 0, order_ids: new Set() };
        d.cogs += line.cogs; d.logistics += ship && units ? ship.cost * line.units / units : 0; d.net += line.net;
        d.item_lines += line.line; d.order_ids.add(order.id); a.deals.set(key, d);
      }
      if (!orderCostOk) { /* 품질 컬럼이 이 주문의 부분 원가를 명시적으로 드러낸다. */ }
      acc.set(order.mall, a);
    }
    for (const a of acc.values()) {
      a.cost_coverage = a.item_line_count ? a.cogs_matched_lines / a.item_line_count : 0;
      a.shipping_coverage = a.order_count ? a.logistics_matched_orders / a.order_count : 0;
      a.deal_map_coverage = a.item_line_count ? a.deal_mapped_lines / a.item_line_count : 0;
      a.delivery_date_coverage = a.order_count ? a.delivered_date_orders / a.order_count : 0;
      a.avg_order_to_ship_days = a.order_to_ship_lag_orders ? a.order_to_ship_lag_days_sum / a.order_to_ship_lag_orders : null;
      a.is_trusted = a.cost_coverage >= COST_MIN_COVERAGE && a.shipping_coverage >= SHIP_MIN_COVERAGE;
      a.deal_breakdown_json = JSON.stringify([...a.deals.values()].map(d => ({ brand: d.brand, deal: d.deal,
        cogs: Math.round(d.cogs), logistics: Math.round(d.logistics), net: Math.round(d.net), item_lines: d.item_lines,
        orders: d.order_ids.size })).sort((x, y) => y.cogs + y.logistics - x.cogs - x.logistics));
      delete a.deals;
      output.push(a);
    }
  }
  return output;
}

async function sourceRows(bq, start, end, basis = "shipped") {
  const orderBasis = basis === "order";
  const sql = `WITH items AS (
    SELECT *, DATE(TIMESTAMP(JSON_VALUE(raw_json,'$.shipped_date')),'Asia/Seoul') ship_date,
      GREATEST((IFNULL(SAFE_CAST(JSON_VALUE(raw_json,'$.product_price') AS FLOAT64),product_price)
        + IFNULL(SAFE_CAST(JSON_VALUE(raw_json,'$.option_price') AS FLOAT64),0)
        - IFNULL(SAFE_CAST(JSON_VALUE(raw_json,'$.additional_discount_price') AS FLOAT64),0))*quantity,1) line_weight
    FROM \`${PROJECT}.${SOURCE}\`
    WHERE mall IN ('cloop','sprint')
      ${orderBasis ? "" : `AND DATE(TIMESTAMP(JSON_VALUE(raw_json,'$.shipped_date')),'Asia/Seoul') BETWEEN '${start}' AND '${end}'`}
      AND IFNULL(JSON_VALUE(raw_json,'$.status_code'),'') NOT LIKE 'C%'
    -- 261207 v3.6.0: _current에 같은 품목코드가 이중 적재된 날이 있다(12/6 품목 6개 × 4행, 12/7 02:43 재적재 → 원가 +27.9만).
    QUALIFY ROW_NUMBER() OVER (PARTITION BY mall, order_id, JSON_VALUE(raw_json,'$.order_item_code') ORDER BY ingested_at DESC) = 1
  ), catalog AS (
    -- 같은 몰·같은 상품번호로 과거에 팔린 이름 중 용량이 적힌 가장 최근 이름. 상품명이 바뀌며 용량이 빠진 경우
    -- (클룹 462 「[썸머블프 특가] 스프린트 에너지 500mL 4종」→「[시크릿 특가] 스프린트 에너지드링크 4종 …골라담기」)를 잇는다.
    -- 현재 카탈로그명은 이미 용량이 빠져 있을 수 있어 쓰지 않는다(몰이 다르면 같은 번호가 다른 상품이다).
    SELECT mall, CAST(product_no AS STRING) product_no, product_name catalog_name
    FROM \`${PROJECT}.${SOURCE}\`
    WHERE mall IN ('cloop','sprint') AND REGEXP_CONTAINS(product_name, r'(?i)[0-9]+(\\.[0-9]+)?\\s*(ml|l)\\b')
    QUALIFY ROW_NUMBER() OVER (PARTITION BY mall, CAST(product_no AS STRING) ORDER BY report_date DESC) = 1
  ), orders AS (
    SELECT mall,order_id, DATE(ordered_at,'Asia/Seoul') order_date,
      -- 261207 v3.6.0: 쿠폰 할인을 뺀다(전: order_price_amount만 → 12/6 쿠폰 340만 미차감, 원가율 −0.70%p 과소).
      (SAFE_CAST(JSON_VALUE(raw_json,'$.actual_order_amount.order_price_amount') AS FLOAT64)
        - IFNULL(SAFE_CAST(JSON_VALUE(raw_json,'$.actual_order_amount.coupon_discount_price') AS FLOAT64),0))/1.1 order_net
    FROM \`${PROJECT}.cafe24.rf_cafe24_orders_current\`
    WHERE mall IN ('cloop','sprint') AND IFNULL(JSON_VALUE(raw_json,'$.canceled'),'F') NOT IN ('T','M')
      ${orderBasis ? `AND DATE(ordered_at,'Asia/Seoul') BETWEEN '${start}' AND '${end}'` : ""}
    QUALIFY ROW_NUMBER() OVER (PARTITION BY mall, order_id ORDER BY ingested_at DESC) = 1
  )
  SELECT ${orderBasis ? "o.order_date" : "ship_date"} AS date, o.order_date AS orderDate,
    DATE(TIMESTAMP(JSON_VALUE(i.raw_json,'$.delivered_date')),'Asia/Seoul') AS deliveredDate,
    i.mall AS mallId, i.order_id AS orderId,
    JSON_VALUE(raw_json,'$.order_item_code') AS orderItemCode,
    product_name AS productName, c.catalog_name AS catalogName,
    COALESCE(JSON_VALUE(raw_json,'$.option_value'), JSON_VALUE(raw_json,'$.option_value_default')) AS optionName,
    JSON_VALUE(raw_json,'$.additional_option_value') AS addOption,
    quantity, o.order_net*SAFE_DIVIDE(line_weight,SUM(line_weight) OVER(PARTITION BY i.mall,i.order_id)) AS allocatedNet
    FROM items i JOIN orders o USING(mall,order_id)
    LEFT JOIN catalog c ON c.mall = i.mall AND c.product_no = CAST(i.product_no AS STRING)`;
  const [rows] = await bq.query({ query: sql, location: LOCATION }); return rows;
}

async function readPriceLog(bq) {
  const sql = `SELECT CAST(effective_from AS STRING) effectiveFrom,
    CAST(effective_to AS STRING) effectiveTo, mall, brand, deal, pack_count packCount,
    sale_price salePrice
    FROM \`${PROJECT}.ops_input.price_log\`
    WHERE sale_price > 0 AND pack_count > 0`;
  const [rows] = await bq.query({ query: sql, location: LOCATION });
  return rows.map(r => ({ ...r, packCount: Number(r.packCount), salePrice: Number(r.salePrice) }));
}

async function ensureAndLoad(bq, start, end, rows, basis = "shipped") {
  const orderBasis = basis === "order";
  const targetName = orderBasis ? ORDER_TARGET : TARGET;
  const target = `\`${PROJECT}.${targetName}\``;
  const ddl = `CREATE TABLE IF NOT EXISTS ${target} (
    report_date DATE NOT NULL, mall STRING NOT NULL, recognized_net_revenue INT64,
    estimated_cogs INT64, estimated_logistics INT64,
    order_count INT64, item_line_count INT64, item_quantity INT64, cogs_matched_lines INT64,
    logistics_matched_orders INT64, exact_rate_orders INT64, unmatched_cogs_lines INT64,
    unmatched_logistics_orders INT64, cost_coverage FLOAT64, shipping_coverage FLOAT64,
    deal_mapped_lines INT64, deal_map_coverage FLOAT64, deal_breakdown_json STRING,
    prior_order_month_orders INT64, prior_order_month_net_revenue INT64,
    same_order_month_net_revenue INT64, avg_order_to_ship_days FLOAT64,
    delivered_date_orders INT64, delivery_date_coverage FLOAT64,
    is_trusted BOOL, value_type STRING, recognition_basis STRING, is_accounting_actual BOOL,
    engine_version STRING, calculated_at TIMESTAMP
  ) PARTITION BY report_date CLUSTER BY mall
  OPTIONS(description='주문상품 구성과 유효일 원가·물류 요율로 계산한 일별 추정. 회계 실청구 아님; 품질 컬럼 필수 사용.');`;
  await bq.query({ query: ddl, location: LOCATION });
  await bq.query({ query: `ALTER TABLE ${target}
    ADD COLUMN IF NOT EXISTS prior_order_month_orders INT64,
    ADD COLUMN IF NOT EXISTS prior_order_month_net_revenue INT64,
    ADD COLUMN IF NOT EXISTS same_order_month_net_revenue INT64,
    ADD COLUMN IF NOT EXISTS avg_order_to_ship_days FLOAT64,
    ADD COLUMN IF NOT EXISTS delivered_date_orders INT64,
    ADD COLUMN IF NOT EXISTS delivery_date_coverage FLOAT64`, location: LOCATION });
  const q = s => `'${String(s).replace(/'/g, "''")}'`;
  const recognitionBasis = orderBasis ? "order_date" : "shipped_date_proxy";
  const engineVersion = orderBasis ? ORDER_ENGINE_VERSION : ENGINE_VERSION;
  const values = rows.map(r => `('${r.report_date}','${r.mall}',${Math.round(r.net_revenue)},${Math.round(r.cogs)},${Math.round(r.logistics)},${r.order_count},${r.item_line_count},${r.item_quantity},${r.cogs_matched_lines},${r.logistics_matched_orders},${r.exact_rate_orders},${r.unmatched_cogs_lines},${r.unmatched_logistics_orders},${r.cost_coverage},${r.shipping_coverage},${r.deal_mapped_lines},${r.deal_map_coverage},${q(r.deal_breakdown_json)},${r.prior_order_month_orders},${Math.round(r.prior_order_month_net_revenue)},${Math.round(r.same_order_month_net_revenue)},${r.avg_order_to_ship_days == null ? 'NULL' : r.avg_order_to_ship_days},${r.delivered_date_orders},${r.delivery_date_coverage},${r.is_trusted},'order_composition_estimate','${recognitionBasis}',FALSE,'${engineVersion}',CURRENT_TIMESTAMP())`).join(",\n");
  const dml = `BEGIN TRANSACTION;
    DELETE FROM ${target} WHERE report_date BETWEEN '${start}' AND '${end}';
    ${values ? `INSERT INTO ${target} (report_date,mall,recognized_net_revenue,estimated_cogs,estimated_logistics,order_count,item_line_count,item_quantity,cogs_matched_lines,logistics_matched_orders,exact_rate_orders,unmatched_cogs_lines,unmatched_logistics_orders,cost_coverage,shipping_coverage,deal_mapped_lines,deal_map_coverage,deal_breakdown_json,prior_order_month_orders,prior_order_month_net_revenue,same_order_month_net_revenue,avg_order_to_ship_days,delivered_date_orders,delivery_date_coverage,is_trusted,value_type,recognition_basis,is_accounting_actual,engine_version,calculated_at) VALUES ${values};` : ""}
    COMMIT TRANSACTION;`;
  await bq.query({ query: dml, location: LOCATION });
}

async function main() {
  const args = process.argv.slice(2), bi = args.indexOf("--backfill");
  const basis = args.includes("--order-date") ? "order" : "shipped";
  const span = bi >= 0 ? Number(args[bi + 1]) : LOOKBACK_DAYS;
  if (!Number.isInteger(span) || span < 1 || span > 400) throw new Error("backfill_days must be 1..400");
  const end = addDaysStr(kstDateStr(new Date()), -1), start = addDaysStr(end, -(span - 1));
  const bq = new BigQuery({ projectId: PROJECT, location: LOCATION });
  const ledger = await readCostLedger(bq); ovGroups(parseCost(sheetForDate(ledger, null)));
  const rows = computeDaily(await sourceRows(bq, start, end, basis), ledger, loadRatecard(), await readPriceLog(bq));
  if (!rows.length) {
    // 260927: 출고 0건은 정상일 수 있다 — 2026 추석(09-24~26) 물류 휴무에 출고일 기준 창이 통째로 비어
    //   여기서 throw → 같은 job의 v3(주문일 기준) 적재까지 건너뛰어 클룹 09-26 원가가 비었다.
    //   출고일 기준만 빈 창을 허용한다. 주문일 기준 0건은 원천 결손이므로 그대로 실패시킨다.
    if (basis !== "shipped") throw new Error(`no rows for ${start}..${end}`);
    console.warn(`[cost-v2] ${start}..${end} 출고 0건 — 물류 휴무로 보고 빈 창으로 적재한다`);
  }
  for (const r of rows) console.log(`[cost-v2] ${r.report_date} ${r.mall} net=${Math.round(r.net_revenue)} cogs=${Math.round(r.cogs)} logistics=${Math.round(r.logistics)} cost_coverage=${r.cost_coverage.toFixed(4)} shipping_coverage=${r.shipping_coverage.toFixed(4)} deal_coverage=${r.deal_map_coverage.toFixed(4)} trusted=${r.is_trusted}`);
  if (args.includes("--dry-run")) return;
  await ensureAndLoad(bq, start, end, rows, basis);
  console.log(`[cost-v2] ${basis === "order" ? ORDER_TARGET : TARGET} ${start}~${end} ${rows.length}행 적재 · trusted ${rows.filter(r => r.is_trusted).length}/${rows.length}`);
}

if (require.main === module) main().catch(e => { console.error("[cost-v2] 실패:", e && e.stack || e); process.exit(1); });
module.exports = { sizedName, csvCells, dateValue, loadRatecard, brandOf, lineBrandSplit, priceBrand, dealFor, productType, optMixed, ovExtraBoxCost, rateAsOf, computeDaily, sourceRows, readPriceLog };
