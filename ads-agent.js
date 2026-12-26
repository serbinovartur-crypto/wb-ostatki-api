"use strict";
// Основа рекламного агента: сбор статуса, баланса и метрик всех рекламных
// кампаний по своим карточкам + журнал изменений (что и когда поменялось).
// Подключается одной строкой в конце server.js:
//   require("./ads-agent")({ app, wbFetch, requireApiKey, loadJson, saveJson, WB_API_TOKEN });
//
// Данные хранятся в app_state (через loadJson/saveJson):
//   ads_overview_latest — последний снимок (кампании + баланс + метрики)
//   ads_snapshots       — компактная история снимков (последние 300)
//   ads_journal         — журнал изменений (последние 3000 событий)

module.exports = function initAdsAgent(deps) {
  const { app, wbFetch, requireApiKey, loadJson, saveJson, WB_API_TOKEN } = deps;

  const ADV = "https://advert-api.wildberries.ru";
  const COUNT_URL = ADV + "/adv/v1/promotion/count";
  const ADVERTS_URL = ADV + "/api/advert/v3/adverts";
  const BALANCE_URL = ADV + "/adv/v1/balance";
  const BUDGET_URL = ADV + "/api/advert/v2/budget";
  const FULLSTATS_URL = ADV + "/adv/v3/fullstats";
  const FUNNEL_URL = "https://seller-analytics-api.wildberries.ru/api/analytics/v3/sales-funnel/products";

  const STATUS_NAMES = { 4: "готова к запуску", 7: "завершена", 8: "отменена", 9: "активна", 11: "на паузе" };
  const WATCH_STATUSES = [4, 9, 11]; // завершённые (7) не берём — их сотни
  const sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  const headers = function () { return { Authorization: WB_API_TOKEN }; };

  let running = false;
  let lastStatsAt = 0;

  function mskDate(offsetDays) {
    return new Date(Date.now() + 3 * 3600 * 1000 - (offsetDays || 0) * 86400000).toISOString().slice(0, 10);
  }

  async function getJson(url, opts) {
    const r = await wbFetch(url, opts || { headers: headers() });
    const t = await r.text();
    let j = null;
    try { j = JSON.parse(t); } catch (e) { /* не JSON */ }
    return { ok: r.ok, status: r.status, json: j, text: t.slice(0, 400) };
  }

  function num(v) { return typeof v === "number" && isFinite(v) ? v : null; }

  // ---- сбор ---------------------------------------------------------------
  async function collect() {
    if (!WB_API_TOKEN) throw new Error("WB_API_TOKEN не задан");
    const errors = [];

    const cards = await loadJson("wb_cards_cache", { cards: [] });
    const own = {};
    (cards.cards || []).forEach(function (c) { own[Number(c.nmID)] = c.vendorCode || null; });

    // 1) какие кампании есть и в каких статусах
    const count = await getJson(COUNT_URL);
    if (!count.ok) throw new Error("promotion/count " + count.status + ": " + count.text);
    const ids = [];
    (count.json.adverts || []).forEach(function (g) {
      if (WATCH_STATUSES.indexOf(g.status) !== -1) (g.advert_list || []).forEach(function (a) { ids.push(a.advertId); });
    });

    // 2) настройки кампаний, оставляем те, что касаются своих карточек
    const campaigns = [];
    for (let i = 0; i < ids.length; i += 50) {
      const r = await getJson(ADVERTS_URL + "?advertIds=" + ids.slice(i, i + 50).join(","));
      if (!r.ok) { errors.push("adverts " + r.status + ": " + r.text); continue; }
      (r.json.adverts || []).map(fromAdvertV3).forEach(function (a) {
        const bids = [];
        (a.nm_settings || []).forEach(function (ns) {
          const nm = Number(ns.nm_id);
          if (!(nm in own)) return;
          const bk = ns.bids_kopecks || {};
          bids.push({
            nmID: nm,
            vendorCode: own[nm],
            rec: num(bk.recommendations) !== null ? bk.recommendations / 100 : null,
            search: num(bk.search) !== null ? bk.search / 100 : null,
          });
        });
        if (!bids.length) return;
        const pl = (a.settings && a.settings.placements) || {};
        const ts = a.timestamps || {};
        campaigns.push({
          id: a.id,
          name: (a.settings && a.settings.name) || null,
          status: a.status,
          statusName: STATUS_NAMES[a.status] || ("статус " + a.status),
          paymentType: (a.settings && a.settings.payment_type) || null,
          bidType: a.bid_type || null,
          recommendations: !!pl.recommendations,
          search: !!pl.search,
          createdAt: ts.created || null,
          startedAt: ts.started || null,
          updatedAt: ts.updated || null,
          bids: bids,
          budget: null,
          stats: null,
        });
      });
      await sleep(250);
    }

    if (!campaigns.length && ids.length) throw Error("No mapped campaigns, keeping previous snapshot");
    // Приоритет: активные кампании, затем недавно менявшиеся (за 30 дней).
    // Остальные старые кампании на паузе остаются в снимке, но без бюджета/метрик.
    const monthAgo = Date.now() - 30 * 86400000;
    const isRelevant = function (c) {
      return c.status === 9 || (c.updatedAt && Date.parse(c.updatedAt) >= monthAgo);
    };
    campaigns.sort(function (a, b) {
      if ((a.status === 9) !== (b.status === 9)) return a.status === 9 ? -1 : 1;
      return String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
    });

    // 3) общий баланс кабинета
    let balance = null;
    try {
      const b = await getJson(BALANCE_URL);
      if (b.ok) balance = { balance: num(b.json.balance), net: num(b.json.net), bonus: num(b.json.bonus) };
      else errors.push("balance " + b.status + ": " + b.text);
    } catch (e) { errors.push("balance: " + e.message); }

    await budgets(campaigns.filter(isRelevant),errors);

    // 5) статистика за последние 3 дня (у WB лимит 1 запрос в минуту)
    let statsRaw = null;
    const statsTargets = campaigns.filter(isRelevant).slice(0, 50);
    if (statsTargets.length && Date.now() - lastStatsAt > 65 * 1000) {
      lastStatsAt = Date.now();
      try {
        const s = await getJson(FULLSTATS_URL + "?ids=" + statsTargets.map(function (c) { return c.id; }).join(",") +
          "&beginDate=" + mskDate(2) + "&endDate=" + mskDate(0));
        if (s.ok && Array.isArray(s.json)) {
          statsRaw = s.json;
          s.json.forEach(function (st) {
            const c = campaigns.find(function (x) { return x.id === st.advertId; });
            if (!c) return;
            const days = (st.days || []).map(function (d) {
              return {
                date: String(d.date || "").slice(0, 10),
                views: d.views || 0, clicks: d.clicks || 0, spend: d.sum || 0,
                atbs: d.atbs || 0, orders: d.orders || 0, shks: d.shks || 0, revenue: d.sum_price || 0,
              };
            });
            c.stats = {
              periodFrom: mskDate(2), periodTo: mskDate(0),
              views: st.views || 0, clicks: st.clicks || 0, ctr: num(st.ctr), cpc: num(st.cpc),
              spend: st.sum || 0, atbs: st.atbs || 0, orders: st.orders || 0, shks: st.shks || 0,
              revenue: st.sum_price || 0, days: days,
            };
          });
        } else {
          errors.push("fullstats " + s.status + ": " + s.text);
        }
      } catch (e) { errors.push("fullstats: " + e.message); }
    } else if (campaigns.length) {
      errors.push("fullstats пропущен (лимит 1 запрос/мин)");
    }

    // 6) воронка по карточкам (переходы → корзина → заказ → выкуп) за 7 дней и за вчера.
    // Лимит WB — 3 запроса в минуту, поэтому всего два запроса за сбор.
    const funnel = {};
    try {
      const nmIds = [];
      campaigns.forEach(function (c) { c.bids.forEach(function (b) { if (nmIds.indexOf(b.nmID) === -1) nmIds.push(b.nmID); }); });
      if (nmIds.length) {
        const periods = [["d7", mskDate(7), mskDate(1)], ["d1", mskDate(1), mskDate(1)]];
        for (const pr of periods) {
          const f = await getJson(FUNNEL_URL, {
            method: "POST",
            headers: { Authorization: WB_API_TOKEN, "Content-Type": "application/json" },
            body: JSON.stringify({
              selectedPeriod: { start: pr[1], end: pr[2] }, nmIds: nmIds.slice(0, 100), skipDeletedNm: true,
              orderBy: { field: "openCard", mode: "desc" }, limit: 100, offset: 0,
            }),
          });
          if (!f.ok || !f.json || !f.json.data) { errors.push("funnel " + pr[0] + " " + f.status + ": " + f.text); continue; }
          (f.json.data.products || []).forEach(function (p) {
            const nm = p.product && p.product.nmId;
            const s = p.statistic && p.statistic.selected;
            if (!nm || !s) return;
            if (!funnel[nm]) funnel[nm] = { vendorCode: p.product.vendorCode || null };
            const cv = s.conversions || {};
            funnel[nm][pr[0]] = {
              from: pr[1], to: pr[2],
              open: s.openCount || 0, cart: s.cartCount || 0, orders: s.orderCount || 0, orderSum: s.orderSum || 0,
              buyout: s.buyoutCount || 0, cancel: s.cancelCount || 0,
              addToCartPct: num(cv.addToCartPercent), cartToOrderPct: num(cv.cartToOrderPercent), buyoutPct: num(cv.buyoutPercent),
            };
          });
          await sleep(21000); // 3 запроса/мин
        }
      }
    } catch (e) { errors.push("funnel: " + e.message); }

    // метрики не пришли — берём из прошлого снимка, чтобы не терять
    const prev = await loadJson("ads_overview_latest", null);
    if (prev && Array.isArray(prev.campaigns)) {
      campaigns.forEach(function (c) {
        if (c.stats) return;
        const p = prev.campaigns.find(function (x) { return x.id === c.id; });
        if (p && p.stats) { c.stats = Object.assign({}, p.stats, { stale: true }); }
      });
    }

    const snapshot = { takenAt: new Date().toISOString(), balance: balance, campaigns: campaigns, funnel: funnel, errors: errors };
    if (statsRaw && statsRaw[0]) snapshot.statsKeysSample = Object.keys(statsRaw[0]);

    // 6) журнал изменений
    const events = diff(prev, snapshot);
    if (events.length) {
      const journal = await loadJson("ads_journal", []);
      events.forEach(function (e) { journal.push(e); });
      await saveJson("ads_journal", journal.slice(-3000));
    }

    await saveJson("ads_overview_latest", snapshot);
    const hist = await loadJson("ads_snapshots", []);
    hist.push({
      takenAt: snapshot.takenAt,
      balance: balance,
      funnel7: Object.keys(funnel).map(function (nm) {
        const d = funnel[nm].d7 || {};
        return [Number(nm), d.open, d.cart, d.orders, d.orderSum];
      }),
      campaigns: campaigns.map(function (c) {
        return {
          id: c.id, status: c.status, paymentType: c.paymentType,
          bids: c.bids.map(function (b) { return [b.nmID, b.rec, b.search]; }),
          budget: c.budget && c.budget.total,
          views: c.stats && c.stats.views, clicks: c.stats && c.stats.clicks,
          spend: c.stats && c.stats.spend, atbs: c.stats && c.stats.atbs, orders: c.stats && c.stats.orders,
        };
      }),
    });
    await saveJson("ads_snapshots", hist.slice(-300));

    // дневной журнал: по каждой кампании и дню — расход и выручка с рекламы (ДРР считается из него).
    // WB отдаёт данные только за последние дни, поэтому копим сами; день перезаписывается свежим значением.
    try {
      const daily = await loadJson("ads_daily", {});
      campaigns.forEach(function (c) {
        if (!c.stats || c.stats.stale || !c.stats.days) return;
        c.stats.days.forEach(function (d) {
          daily[d.date + "|" + c.id] = {
            date: d.date, id: c.id, pt: c.paymentType,
            nm: c.bids.map(function (b) { return b.nmID; }),
            card: c.bids.map(function (b) { return b.vendorCode; }),
            spend: d.spend, revenue: d.revenue, orders: d.orders, clicks: d.clicks, views: d.views, atbs: d.atbs,
            updated: snapshot.takenAt,
          };
        });
      });
      const keys = Object.keys(daily).sort();
      if (keys.length > 6000) keys.slice(0, keys.length - 6000).forEach(function (k) { delete daily[k]; });
      await saveJson("ads_daily", daily);
    } catch (e) { console.error("ads_daily error:", e.message); }

    // почасовой ряд: накопленные за СЕГОДНЯ (МСК) показатели каждой кампании.
    // WB отдаёт статистику только по дням, поэтому часовую картину получаем разностью соседних снимков.
    try {
      const today = mskDate(0);
      const rows = [];
      campaigns.forEach(function (c) {
        if (!c.stats || c.stats.stale) return;
        const d = (c.stats.days || []).find(function (x) { return x.date === today; }) || { views: 0, clicks: 0, spend: 0, atbs: 0, orders: 0 };
        rows.push([c.id, d.views, d.clicks, d.spend, d.atbs, d.orders, c.budget ? c.budget.total : null, c.status,
          (c.bids[0] ? c.bids[0].rec : null), (c.bids[0] ? c.bids[0].search : null)]);
      });
      if (rows.length) {
        const series = await loadJson("ads_hourly", []);
        series.push({ t: snapshot.takenAt, date: today, rows: rows });
        await saveJson("ads_hourly", series.slice(-3000)); // ~60 суток при сборе раз в 30 мин
      }
    } catch (e) { errors.push("hourly: " + e.message); }

    // ключевые фразы внутри кампаний (WB normquery): копим по дням, чтобы оценивать ключи по всей воронке.
    try { await collectKeywords(campaigns.filter(isRelevant), errors); } catch (e) { errors.push("keywords: " + e.message); }
    try { await refreshReports(campaigns.filter(isRelevant),errors,false); } catch(e){errors.push("placements: "+e.message);}
    try {
      const health={errors,keywords:await loadJson("ads_keywords_health",{}),placements:await loadJson("ads_placements_health",{})};
      const {report,hypotheses}=analyseAds({today:mskDate(0),at:snapshot.takenAt,campaigns,health,
        daily:await loadJson("ads_daily",{}),journal:await loadJson("ads_journal",[]),
        keywords:await loadJson("ads_keywords",{}),placements:await loadJson("ads_placements",{}),
        prior:await loadJson("ads_hypotheses",{}),costs:JSON.parse(process.env.ADS_UNIT_ECONOMICS||"{}"),
        limits:JSON.parse(process.env.ADS_SIMULATION_LIMITS||"{}")});
      await saveJson("ads_hypotheses",hypotheses);
      await saveJson("ads_analysis_latest",report);
      const archive=await loadJson("ads_analysis_days",{});
      archive[report.through]={at:report.at,total:report.total,complete:report.complete,
        cards:report.cards.map(c=>({nm:c.nm,week:c.current,day:c.yesterday,flags:c.flags}))};
      for(const day of Object.keys(archive).sort().slice(0,-90))delete archive[day];
      await saveJson("ads_analysis_days",archive);
      await saveJson("ads_analysis_health",{at:report.at,cards:report.cards.length,observations:Object.keys(hypotheses).length,mode:report.mode});
    } catch(e) {errors.push("analysis failed");console.error("ads analysis failed",e.name);}
    await saveJson("ads_overview_latest",snapshot);

    return { takenAt: snapshot.takenAt, campaigns: campaigns.length, newEvents: events.length, errors: errors };
  }

  // Read-only WB reporting calls. Persist progress after each batch, including rate limits.
  function postReport(url, payload) {
    return getJson(url, {method:"POST", headers:{...headers(),"Content-Type":"application/json"}, body:JSON.stringify(payload)});
  }
  async function budgets(campaigns, errors) {
    for(let i=0;i<campaigns.length;i+=50){
      if(i) await sleep(6100);
      const batch=campaigns.slice(i,i+50);
      try {
        const r=await postReport(BUDGET_URL,{advertIds:batch.map(c=>c.id)});
        if(!r.ok || !Array.isArray(r.json?.adverts)){errors.push("budget "+r.status); continue;}
        for(const c of batch){
          const b=r.json.adverts.find(x=>Number(x.advertId)===c.id);
          if(num(b?.total)===null){errors.push("budget missing "+c.id); continue;}
          c.budget={currency:b.currency,total:b.total};
        }
      } catch(e){errors.push("budget: "+e.message);}
    }
  }

  let kwBusy=false;
  async function collectKeywords(campaigns, errors, force){
    if(kwBusy) return;
    kwBusy=true;
    try { await refreshReports(campaigns,errors,true,force); }
    finally {kwBusy=false;}
  }
  async function refreshReports(campaigns,errors,kw,force=false){
    const key=kw?"ads_keywords":"ads_placements";
    const healthKey=key+"_health";
    const prev=await loadJson(healthKey,{});
    const now=Date.now();
    if(!force && now-Date.parse(prev.success)<(kw?3:1)*3600000 && !prev.pending)return;
    const health={...prev,attempt:new Date().toISOString(),error:null};
    const store=await loadJson(key,{});
    const to=mskDate(0), from=mskDate(!prev.success || prev.pending ? 14 : 3);
    const targets=campaigns.filter(c=>[9,11,7].includes(c.status));
    const items=kw?targets.flatMap(c=>c.bids.map(b=>({advertId:c.id,nmId:b.nmID}))):targets.map(c=>c.id);
    const size=kw?100:50;
    let count=0;
    try {
      if(!items.length) throw Error("no targets");
      const batches=[];
      for(let i=0;i<items.length;i+=size)batches.push(items.slice(i,i+size));
      for(let i=0;i<batches.length;i++){
        if(i) await sleep(kw?6200:20500);
        const batch=batches[i];
        const r=kw?await postReport(ADV+"/adv/v1/normquery/stats",{from,to,items:batch}):
          await getJson(ADV+"/api/advert/v4/fullstats?advertIds="+batch.join(",")+"&beginDate="+from+"&endDate="+to);
        const data=r.json?.[kw?"items":"rows"];
        if(!r.ok || !Array.isArray(data))throw Error("HTTP "+r.status+" batch "+(i+1));
        const add=(a,date,k)=>{
          const id=Number(a.advertId),nm=Number(a.nmId);
          if(!id||!nm||!date||!k||(kw&&!k.normQuery))throw Error("unexpected report shape");
          const row={date,id,nm,v:k.views||0,c:k.clicks||0,sp:(kw?k.spend:k.sum)||0,a:k.atbs||0,o:k.orders||0,pos:k.avgPos??null};
          if(kw)Object.assign(row,{q:k.normQuery,cpm:k.cpm});
          else Object.assign(row,{zone:k.placement,type:k.conversionType,revenue:k.sumPrice||0,units:k.shks||0,canceled:k.canceled||0,currency:k.currency});
          store[[date,id,nm,kw?k.normQuery:k.placement+"|"+k.conversionType].join("|")]=row;
          count++;
        };
        for(const a of data){
          if(kw){for(const d of a.dailyStats||[])add(a,d.date,d.stat);}
          else add(a,a.date,a);
        }
        const keys=Object.keys(store).sort();
        for(const k of keys.slice(0,Math.max(0,keys.length-40000)))delete store[k];
        await saveJson(key,store);
      }
      Object.assign(health,{success:health.attempt,from,to,pending:false});
    }catch(e){health.error=e.message;health.pending=true;errors.push(key+" "+e.message);}
    await saveJson(healthKey,{...health,count,targets:items.length,stored:Object.keys(store).length});
  }


  // ---- сравнение двух снимков → события журнала ---------------------------
  function diff(prev, next) {
    const at = next.takenAt;
    const ev = [];
    const label = function (c) { return c.name || String(c.id); };
    if (!prev || !Array.isArray(prev.campaigns)) {
      ev.push({ at: at, type: "baseline", text: "Первый снимок: кампаний по своим карточкам — " + next.campaigns.length });
      return ev;
    }
    const prevById = {};
    prev.campaigns.forEach(function (c) { prevById[c.id] = c; });
    const nextById = {};
    next.campaigns.forEach(function (c) { nextById[c.id] = c; });

    next.campaigns.forEach(function (c) {
      const p = prevById[c.id];
      if (!p) {
        ev.push({ at: at, type: "campaign_new", campaignId: c.id, name: c.name, text: "Новая кампания " + label(c) + " (" + c.statusName + ", " + c.paymentType + ")" });
        return;
      }
      if (p.status !== c.status) {
        const e = {
          at: at, type: "status", campaignId: c.id, name: c.name, old: p.statusName, new: c.statusName,
          wbUpdatedAt: c.updatedAt,
          text: label(c) + ": статус «" + p.statusName + "» → «" + c.statusName + "»",
        };
        if (c.status === 11 && c.budget && c.budget.total !== null && c.budget.total <= 0) {
          e.note = "бюджет кампании на нуле — вероятная причина паузы (предположение)";
        }
        ev.push(e);
      }
      if (p.paymentType !== c.paymentType) {
        ev.push({ at: at, type: "payment_type", campaignId: c.id, name: c.name, old: p.paymentType, new: c.paymentType, text: label(c) + ": тип оплаты " + p.paymentType + " → " + c.paymentType });
      }
      if (p.recommendations !== c.recommendations || p.search !== c.search) {
        ev.push({ at: at, type: "placements", campaignId: c.id, name: c.name, text: label(c) + ": размещение изменилось (рекомендации " + p.recommendations + "→" + c.recommendations + ", поиск " + p.search + "→" + c.search + ")" });
      }
      c.bids.forEach(function (b) {
        const pb = (p.bids || []).find(function (x) { return x.nmID === b.nmID; });
        if (!pb) {
          ev.push({ at: at, type: "bid_new", campaignId: c.id, nmID: b.nmID, text: label(c) + ": добавлена карточка " + (b.vendorCode || b.nmID) + " со ставкой " + b.rec + "/" + b.search });
          return;
        }
        if ((p.recommendations && c.recommendations && pb.rec !== b.rec) || (p.search && c.search && pb.search !== b.search)) {
          ev.push({
            at: at, type: "bid", campaignId: c.id, name: c.name, nmID: b.nmID, vendorCode: b.vendorCode,
            old: pb.rec + "/" + pb.search, new: b.rec + "/" + b.search,
            text: label(c) + " (" + (b.vendorCode || b.nmID) + "): ставка рек/поиск " + pb.rec + "/" + pb.search + " → " + b.rec + "/" + b.search,
          });
        }
      });
      const pt = p.budget && p.budget.total;
      const ct = c.budget && c.budget.total;
      if (typeof pt === "number" && typeof ct === "number") {
        if (pt > 0 && ct <= 0) {
          ev.push({ at: at, type: "budget_zero", campaignId: c.id, name: c.name, old: pt, new: ct, text: label(c) + ": бюджет закончился (было " + pt + " ₽)" });
        } else if (ct - pt >= 1 && ct > pt) {
          ev.push({ at: at, type: "budget_topup", campaignId: c.id, name: c.name, old: pt, new: ct, text: label(c) + ": рост остатка бюджета (возможное пополнение) " + pt + " → " + ct + " ₽" });
        }
      }
    });
    prev.campaigns.forEach(function (p) {
      if (!nextById[p.id]) {
        ev.push({ at: at, type: "campaign_gone", campaignId: p.id, name: p.name, text: "Кампания " + (p.name || p.id) + " больше не в списке наблюдения (была: " + p.statusName + ")" });
      }
    });
    return ev;
  }

  // One-time reclassification. Preserve the original events for audit.
  async function classifyV3Transition(){
    const at="2026-12-26T10:00:01.584Z";
    const migration="ads_v3_transition";
    if(await loadJson(migration,null))return;
    const journal=await loadJson("ads_journal",[]);
    const changed=journal.filter(e=>e.at===at&&["bid","schema_change"].includes(e.type));
    if(changed.length!==13)return;
    for(const e of changed){
      if(e.type==="schema_change")continue;
      e.original={type:e.type,text:e.text};
      e.type="schema_change";
      e.text="WB API v3: отключённая зона без ставки, настройка не менялась";
    }
    await saveJson("ads_journal",journal);
    const history=await loadJson("ads_hypotheses",{});
    const excluded=Object.values(history).filter(h=>h.at===at);
    for(const h of excluded)h.state="excluded_schema_change";
    await saveJson("ads_hypotheses",history);
    await saveJson(migration,{at,reclassified:changed.length,excluded:excluded.length});
  }
  classifyV3Transition().catch(()=>console.error("ads v3 transition classification failed"));

  // ---- запуск с защитой от параллельных вызовов ---------------------------
  async function safeCollect() {
    if (running) return { skipped: "уже выполняется" };
    running = true;
    try { return await collect(); }
    finally { running = false; }
  }

  // ---- эндпоинты ----------------------------------------------------------
  app.post("/api/ads/collect", requireApiKey, async (req, res) => {
    try { res.json({ ok: true, result: await safeCollect() }); }
    catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  app.get("/api/ads/overview", requireApiKey, async (req, res) => {
    try { res.json(await loadJson("ads_overview_latest", null)); }
    catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.get("/api/ads/journal", requireApiKey, async (req, res) => {
    try {
      const limit = Math.min(Number(req.query.limit) || 100, 1000);
      const since = req.query.since ? String(req.query.since) : null;
      let j = await loadJson("ads_journal", []);
      if (since) j = j.filter(function (e) { return e.at >= since; });
      res.json({ count: j.length, events: j.slice(-limit) });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // Проверка, какие данные реально отдаёт токен (баланс, бюджет, воронка).
  // Эффективность по часам суток (МСК): разность соседних снимков внутри одного дня.
  // ?id=кампания (необязательно) &days=сколько суток назад (по умолчанию 14)
  app.get("/api/ads/hourly", requireApiKey, async (req, res) => {
    try {
      const days = Math.min(Number(req.query.days) || 14, 60);
      const onlyId = req.query.id ? Number(req.query.id) : null;
      const since = Date.now() - days * 86400000;
      const series = (await loadJson("ads_hourly", [])).filter(function (s) { return Date.parse(s.t) >= since; });
      const out = {}; // id -> hour -> {spend, clicks, views, atbs, orders, bidSum, n}
      for (let i = 1; i < series.length; i++) {
        const a = series[i - 1], b = series[i];
        if (a.date !== b.date) continue; // через полночь счётчик сбрасывается
        const hour = new Date(Date.parse(b.t) + 3 * 3600 * 1000).getUTCHours(); // час МСК конца интервала
        const prevRows = {};
        a.rows.forEach(function (r) { prevRows[r[0]] = r; });
        b.rows.forEach(function (r) {
          const p = prevRows[r[0]];
          if (!p || (onlyId && r[0] !== onlyId)) return;
          const dv = r[1] - p[1], dc = r[2] - p[2], ds = r[3] - p[3], da = r[4] - p[4], dord = r[5] - p[5];
          if (dv < 0 || ds < 0) return;
          const o = out[r[0]] = out[r[0]] || {};
          const h = o[hour] = o[hour] || { views: 0, clicks: 0, spend: 0, atbs: 0, orders: 0, intervals: 0, activeIntervals: 0 };
          h.views += dv; h.clicks += dc; h.spend += ds; h.atbs += da; h.orders += dord; h.intervals++;
          if (r[7] === 9) h.activeIntervals++;
        });
      }
      Object.keys(out).forEach(function (id) {
        Object.keys(out[id]).forEach(function (hr) {
          const h = out[id][hr];
          h.spend = Math.round(h.spend * 100) / 100;
          h.ctr = h.views ? Math.round(h.clicks / h.views * 10000) / 100 : null;
          h.cpc = h.clicks ? Math.round(h.spend / h.clicks * 100) / 100 : null;
          h.costPerOrder = h.orders ? Math.round(h.spend / h.orders) : null;
        });
      });
      res.json({ snapshots: series.length, from: series[0] && series[0].t, to: series.length && series[series.length - 1].t, byCampaignHourMsk: out });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.get("/api/ads/diag", requireApiKey, async (req, res) => {
    const out = {};
    try {
      const b = await getJson(BALANCE_URL);
      out.balance = { status: b.status, body: b.json || b.text };
      const id = Number(req.query.id) || 41084042;
      const bu = await postReport(BUDGET_URL,{advertIds:[id]});
      out.budget = { status: bu.status, body: bu.json || bu.text };
      const nm = Number(req.query.nm) || 1852030916;
      const f = await getJson(FUNNEL_URL, {
        method: "POST",
        headers: { Authorization: WB_API_TOKEN, "Content-Type": "application/json" },
        body: JSON.stringify({
          selectedPeriod: { start: mskDate(7), end: mskDate(1) },
          nmIds: [nm], skipDeletedNm: true,
          orderBy: { field: "openCard", mode: "desc" }, limit: 10, offset: 0,
        }),
      });
      out.funnel = { status: f.status, body: f.json || f.text };
      res.json(out);
    } catch (e) { out.error = e.message; res.status(500).json(out); }
  });

  // Дневная воронка карточек (просмотры, корзины, заказы, выкупы) за период — для разбора «почему карточка выросла».
  // GET /api/ads/funnel-history?nm=1998109943,1852087714&start=2026-11-01&end=2026-11-18  (сырой ответ WB, ничего не пишет)
  app.get("/api/ads/funnel-history", requireApiKey, async (req, res) => {
    try {
      const nmIds = String(req.query.nm || "").split(",").map(Number).filter(Boolean);
      if (!nmIds.length) return res.status(400).json({ error: "nm обязателен" });
      const start = String(req.query.start || mskDate(7));
      const end = String(req.query.end || mskDate(1));
      const r = await getJson(FUNNEL_URL + "/history", {
        method: "POST",
        headers: { Authorization: WB_API_TOKEN, "Content-Type": "application/json" },
        body: JSON.stringify({ selectedPeriod: { start: start, end: end }, nmIds: nmIds, skipDeletedNm: true, aggregationLevel: "day" }),
      });
      res.status(r.ok ? 200 : 502).json({ status: r.status, body: r.json || r.text });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // Заказы по дням с самого запуска карточек (API статистики хранит заказы около 90 дней; лимит WB — 1 запрос в минуту).
  // GET /api/ads/orders-daily?nm=1998109943,1852087714&from=2026-09-01  (ничего не пишет)
  app.get("/api/ads/orders-daily", requireApiKey, async (req, res) => {
    try {
      const nmSet = {};
      String(req.query.nm || "").split(",").map(Number).filter(Boolean).forEach(function (n) { nmSet[n] = true; });
      if (!Object.keys(nmSet).length) return res.status(400).json({ error: "nm обязателен" });
      const from = String(req.query.from || mskDate(60));
      const r = await getJson("https://statistics-api.wildberries.ru/api/v1/supplier/orders?flag=0&dateFrom=" + from + "T00:00:00", { headers: headers() });
      if (!r.ok) return res.status(502).json({ status: r.status, body: r.json || r.text });
      const rows = Array.isArray(r.json) ? r.json : [];
      const byNm = {};
      rows.forEach(function (o) {
        const nm = Number(o.nmId);
        if (!nmSet[nm]) return;
        const day = String(o.date || "").slice(0, 10);
        const d = (byNm[nm] = byNm[nm] || {})[day] || (byNm[nm][day] = { orders: 0, cancels: 0, sum: 0, minPrice: null, maxPrice: null });
        d.orders++;
        d.sppSum = (d.sppSum || 0) + Number(o.spp || 0);
        d.finSum = (d.finSum || 0) + Number(o.finishedPrice || 0);
        if (o.isCancel) d.cancels++;
        const p = Number(o.priceWithDisc || o.finishedPrice || 0);
        d.sum += p;
        if (p) { d.minPrice = d.minPrice === null ? p : Math.min(d.minPrice, p); d.maxPrice = d.maxPrice === null ? p : Math.max(d.maxPrice, p); }
      });
      Object.keys(byNm).forEach(function (n) {
        Object.keys(byNm[n]).forEach(function (day) {
          const d = byNm[n][day];
          d.avgSpp = d.orders ? Math.round(d.sppSum / d.orders * 10) / 10 : null;      // средняя СПП, %
          d.avgBuyerPrice = d.orders ? Math.round(d.finSum / d.orders) : null;       // средняя цена для покупателя, ₽
          delete d.sppSum; delete d.finSum;
        });
      });
      res.json({ totalRows: rows.length, from: from, byNm: byNm });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // Что умеет токен WB (без показа самого токена): срок действия и набор прав из его содержимого.
  // Расшифровываем только публичную часть JWT (без проверки подписи). Это справочная информация:
  // «только чтение» определяем по биту 30 (по документации WB; на практике не проверено записью).
  // Проба отчёта по поиску (аналитика WB): GET /api/ads/search-report?nm=1998109943&start=2026-11-13&end=2026-11-19
  app.get("/api/ads/search-report", requireApiKey, async function (req, res) {
    try {
      const nm = Number(req.query.nm);
      const start = String(req.query.start), end = String(req.query.end);
      const url = "https://seller-analytics-api.wildberries.ru/api/v2/search-report/product/search-texts";
      const body = {
        currentPeriod: { start: start, end: end },
        nmIds: [nm],
        topOrderBy: "openToCart",
        includeSubstitutedSKUs: true,
        includeSearchTexts: true,
        orderBy: { field: "openCard", mode: "desc" },
        limit: Math.min(Number(req.query.limit) || 30, 100)
      };
      const r = await wbFetch(url, { method: "POST", headers: Object.assign({ "Content-Type": "application/json" }, headers()), body: JSON.stringify(body) });
      const t = await r.text();
      if (req.query.compact) {
        // Компактный разбор: по каждому запросу частота, позиция, открытия, корзины, заказы и конверсии (за период).
        let j = null; try { j = JSON.parse(t); } catch (e) {}
        const items = (j && j.data && j.data.items) || null;
        if (!items) return res.json({ status: r.status, body: t.slice(0, 2000) });
        const g = function (o) { return o && o.current != null ? o.current : null; };
        return res.json({ status: r.status, count: items.length, items: items.map(function (x) {
          return { q: x.text, freq: g(x.frequency), avgPos: g(x.avgPosition), open: g(x.openCard), cart: g(x.addToCart), orders: g(x.orders),
            openToCart: g(x.openToCart), cartToOrder: g(x.cartToOrder), visibility: g(x.visibility) };
        }) });
      }
      res.json({ status: r.status, body: t.slice(0, 6000) });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // Принудительный сбор ключей прямо сейчас (для первой загрузки).
  app.post("/api/ads/keywords-collect", requireApiKey, async function (req, res) {
    try {
      const ov = await loadJson("ads_overview_latest", null);
      const errors = [];
      await collectKeywords((ov && ov.campaigns) || [], errors, true);
      res.json({ ok: true, errors: errors });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // Оценка ключей по всей воронке за период: GET /api/ads/keywords?nm=1870044934&days=7&maxCpo=217
  // maxCpo — предельная цена заказа (₽), при которой маржа ещё не ниже целевой (задаётся явно).
  // Вердикты: «мало данных» (меньше 30 кликов и меньше половины maxCpo расхода), «убрать» (0 заказов при расходе ≥1,5×maxCpo
  // или ≥30 кликов без корзин), «дорого» (цена заказа выше maxCpo), «хороший» (цена заказа ≤ 70% maxCpo, заказов ≥2),
  // «норма» (остальное). Вердикты — подсказки, а не приказ: смысл фразы (релевантность) проверяйте глазами.
  app.get("/api/ads/keywords", requireApiKey, async function (req, res) {
    try {
      const nm = Number(req.query.nm) || null;
      const days = Math.max(1, Math.min(60, Number(req.query.days) || 7));
      const maxCpo = Number(req.query.maxCpo)>0 ? Number(req.query.maxCpo) : null;
      const since = mskDate(days - 1);
      const store = await loadJson("ads_keywords", {});
      const agg = Object.create(null);
      Object.keys(store).forEach(function (k) {
        const r = store[k];
        if (r.date < since || (nm && r.nm !== nm)) return;
        const a = agg[r.q] || (agg[r.q] = { q: r.q, v: 0, c: 0, sp: 0, a: 0, o: 0, posW: 0, camps: {}, dates: {} });
        a.v += r.v; a.c += r.c; a.sp += r.sp; a.a += r.a; a.o += r.o; a.posW += (r.pos || 0) * r.v; a.camps[r.id] = true; a.dates[r.date] = true;
      });
      const r2 = function (x) { return Math.round(x * 100) / 100; };
      const totalSp = Object.keys(agg).reduce(function (s, q) { return s + agg[q].sp; }, 0);
      const rows = Object.keys(agg).map(function (q) {
        const a = agg[q];
        const cpo = a.o ? a.sp / a.o : null;
        let verdict = "норма";
        if (maxCpo === null) verdict = "нет целевой цены заказа";
        else if (a.c < 30 && a.sp < maxCpo * 0.5) verdict = "мало данных";
        else if ((a.o === 0 && a.sp >= maxCpo * 1.5) || (a.c >= 30 && a.a === 0)) verdict = "убрать";
        else if (cpo !== null && cpo > maxCpo) verdict = "дорого";
        else if (cpo !== null && cpo <= maxCpo * 0.7 && a.o >= 2) verdict = "хороший";
        return { q: q, views: a.v, clicks: a.c, ctrPct: a.v ? r2(a.c / a.v * 100) : null, spend: r2(a.sp), cpc: a.c ? r2(a.sp / a.c) : null,
          carts: a.a, cartPerClickPct: a.c ? r2(a.a / a.c * 100) : null, orders: a.o, orderPerClickPct: a.c ? r2(a.o / a.c * 100) : null,
          costPerOrder: cpo !== null ? r2(cpo) : null, avgPos: a.v ? r2(a.posW / a.v) : null, spendSharePct: totalSp ? r2(a.sp / totalSp * 100) : null,
          days: Object.keys(a.dates).length, campaigns: Object.keys(a.camps).map(Number), verdict: verdict };
      }).sort(function (x, y) { return y.spend - x.spend; });
      res.json({ nm: nm, days: days, from: since, maxCpo: maxCpo, totalSpend: r2(totalSp), count: rows.length, rows: rows });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // Проба статистики по ключевым фразам внутри рекламной кампании (WB: normquery). Ничего не пишет.
  // GET /api/ads/keywords-probe?id=41172979&nm=1870044934&from=2026-11-27&to=2026-11-27
  app.get("/api/ads/keywords-probe", requireApiKey, async function (req, res) {
    try {
      const body = { from: String(req.query.from), to: String(req.query.to), items: [{ advertId: Number(req.query.id), nmId: Number(req.query.nm) }] };
      const r = await wbFetch(ADV + "/adv/v1/normquery/stats", { method: "POST", headers: Object.assign({ "Content-Type": "application/json" }, headers()), body: JSON.stringify(body) });
      const t = await r.text();
      let j = null; try { j = JSON.parse(t); } catch (e) {}
      if (j && Array.isArray(j.items)) {
        const rows = [];
        j.items.forEach(function (s) { (s.dailyStats || []).forEach(function (d) { const k=d.stat; rows.push({ date:d.date, q: k.normQuery, views: k.views, clicks: k.clicks, ctr: k.ctr, cpc: k.cpc, cpm: k.cpm, spend: k.spend, atbs: k.atbs, orders: k.orders, pos: k.avgPos }); }); });
        return res.json({ status: r.status, count: rows.length, rows: rows });
      }
      res.json({ status: r.status, body: t.slice(0, 4000) });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.get("/api/ads/token-info", requireApiKey, function (req, res) {
    try {
      const parts = String(WB_API_TOKEN || "").split(".");
      if (parts.length < 2) return res.json({ ok: false, error: "токен не похож на JWT" });
      const payload = JSON.parse(Buffer.from(parts[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
      const s = Number(payload.s);
      const bits = [];
      for (let i = 0; i < 31; i++) { if (Math.floor(s / Math.pow(2, i)) % 2 === 1) bits.push(i); }
      res.json({
        ok: true,
        expires: payload.exp ? new Date(payload.exp * 1000).toISOString() : null,
        scopeBits: bits,
        readOnlyBit30: bits.indexOf(30) !== -1,
        test: payload.t === true,
        payloadKeys: Object.keys(payload),
      });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // ---- расписание: раз в 30 минут, чтобы журнал ловил изменения между сканами
  setTimeout(function () {
    safeCollect().catch(function (e) { console.error("ads-agent collect error:", e.message); });
    setInterval(function () {
      safeCollect().catch(function (e) { console.error("ads-agent collect error:", e.message); });
    }, 30 * 60 * 1000);
  }, 2 * 60 * 1000);

  app.get("/api/ads/analysis", requireApiKey, async (req,res)=>{
    try { res.json(await loadJson("ads_analysis_latest",null)); } catch(e){res.status(500).json({error:"analysis unavailable"});}
  });
  // таблица позиций «свои карточки × конкуренты» для сайта (отдельный файл)
  try { require("./competitors-table")({ app: app, loadJson: loadJson, saveJson: saveJson, requireApiKey: requireApiKey }); }
  catch (e) { console.error("competitors-table init failed:", e.message); }

  console.log("ads-agent initialised");
};

// Server-side analysis, pure functions. No WB write operations.
function analyseAds({today,daily,placements,keywords,journal,campaigns,costs={},limits={},prior={},at,health={}}){
  const shift=(day,n)=>new Date(Date.parse(day)+n*86400000).toISOString().slice(0,10);
  const local=t=>new Date(Date.parse(t)+10800000).toISOString().slice(0,10);
  const round=x=>Math.round(x*100)/100;
  const ratio=(n,d,m=1)=>d>0?round(n*m/d):null;
  const base=()=>({spend:0,orders:0,revenue:0,views:0,clicks:0,atbs:0});
  function add(t,r){
    for(const k of Object.keys(base()))t[k]+=Number(r[k])||0;
    return t;
  }
  function metrics(t){
    const {spend:s,orders:o,revenue:r,views:v,clicks:c,atbs:a}=t;
    return {...t,spend:round(s),revenue:round(r),ctr:ratio(c,v,100),cpc:ratio(s,c),cartPct:ratio(a,c,100),
      orderPct:ratio(o,c,100),cpo:ratio(s,o),drr:ratio(s,r,100)};
  }
  const rows=Object.values(daily);
  const active=new Set(campaigns.filter(x=>x.status===9).flatMap(x=>x.bids.map(b=>String(b.nmID))));
  const sum=(list)=>metrics(list.reduce(add,base()));
  const inRange=(r,start,end)=>r.date>=start&&r.date<end;
  const week=shift(today,-7),prev=shift(today,-14),yesterday=shift(today,-1);
  const cards={},shared=[];
  for(const nm of active)cards[nm]=[];
  for(const r of rows.filter(r=>inRange(r,prev,shift(today,1)))){
    if(r.nm?.length!==1){shared.push(r);continue;}
    (cards[r.nm[0]]??=[]).push(r);
  }
  const perDay=Array.from({length:14},(_,i)=>{
    const date=shift(prev,i),list=rows.filter(r=>r.date===date);
    return {date,records:list.length,...sum(list)};
  });
  const complete=perDay.every(x=>x.records>0);
  const transactions=journal.filter(e=>e.at&&local(e.at)>=prev);
  const zones=Object.values(placements).filter(r=>inRange(r,week,today));
  const terms=Object.values(keywords).filter(r=>inRange(r,week,today));
  const summaries=[],actions=[],observations={...prior};
  const window=(list,start,end)=>sum(list.filter(r=>inRange(r,start,end)));
  const total=window(rows,week,today);
  const portfolioToday=window(rows,today,shift(today,1));
  for(const [nm,list] of Object.entries(cards)){
    const current=window(list,week,today),previous=window(list,prev,week);
    const yesterdayStats=window(list,yesterday,today),now=window(list,today,shift(today,1));
    const related=campaigns.filter(c=>c.bids.some(b=>String(b.nmID)===nm));
    const byCampaign=related.map(c=>({id:c.id,status:c.status,model:c.paymentType,
      bid:c.bids.find(b=>String(b.nmID)===nm),search:c.search,recommendations:c.recommendations,
      budget:c.budget?.total??null,currency:c.budget?.currency??null,
      week:window(list.filter(r=>r.id===c.id),week,today),today:window(list.filter(r=>r.id===c.id),today,shift(today,1))}));
    const config=costs[nm];
    // Inputs in RUB per order, P(buyout) in [0,1]. Exclude advertising from margin.
    let economics=null;
    if(config&&[config.margin,config.buyout,config.returnLoss,config.target].every(Number.isFinite)
       &&config.buyout>=0&&config.buyout<=1&&config.returnLoss>=0&&config.target>=0){
      const net=config.margin*config.buyout-config.returnLoss*(1-config.buyout);
      economics={breakEvenCpo:round(net),maxCpo:round(net-config.target),estimatedContribution:round(net*current.orders-current.spend)};
    }
    const group={},qMap=new Map();
    for(const r of zones)if(String(r.nm)===nm){
      const key=r.zone+"/"+r.type;
      add(group[key]??=base(),{spend:r.sp,orders:r.o,revenue:r.revenue,views:r.v,clicks:r.c,atbs:r.a});
    }
    const direct=sum(Object.entries(group).filter(([k])=>k.endsWith("/direct")).map(([,v])=>v));
    const directAligned=current.spend>0&&Math.abs(direct.spend-current.spend)<0.1&&health.placements?.pending===false;
    if(economics){
      economics.estimatedContribution=directAligned?round(economics.breakEvenCpo*direct.orders-direct.spend):null;
      economics.basis="direct_orders_only";
    }
    for(const r of terms)if(String(r.nm)===nm){
      const key=r.id+"|"+r.q;
      if(!qMap.has(key))qMap.set(key,{...base(),campaign:r.id,query:r.q,weight:0,positions:0});
      const q=qMap.get(key);
      add(q,{spend:r.sp,orders:r.o,views:r.v,clicks:r.c,atbs:r.a});
      if(r.pos>0){q.weight+=r.v;q.positions+=r.pos*r.v;}
    }
    const clusters=[...qMap.values()].map(q=>{
      const {weight,positions,revenue,drr,...m}=metrics(q);
      const flag=q.orders===0&&q.clicks>=30&&q.spend>0?"review_zero_orders":
        q.orders>=5&&economics?(m.cpo>economics.maxCpo?"above_target":"within_target"):"observe";
      return {...m,position:ratio(positions,weight),flag};
    }).sort((a,b)=>b.spend-a.spend);
    const flags=[];
    if(!list.length)flags.push("no_single_sku_data");
    if(list.some(x=>x.date>=week&&x.orders&&!x.spend))flags.push("orders_without_same_day_spend");
    if(current.spend&&current.orders===0)flags.push("spend_without_orders");
    if(previous.views>=1000&&current.views>=1000&&current.ctr<previous.ctr*0.8)flags.push("ctr_down_20pct");
    if(current.orders>=10&&current.drr>total.drr*1.5&&total.drr>0)flags.push("high_relative_drr");
    if(economics&&directAligned&&(!direct.orders||direct.cpo>economics.maxCpo))flags.push("above_cpo_target");
    if(!economics)flags.push("missing_unit_economics");
    const sku={nm,card:list.at(-1)?.card?.[0]||byCampaign[0]?.bid.vendorCode,previous,current,yesterday:yesterdayStats,today:now,
      campaigns:byCampaign,direct,directAligned,economics,flags,placements:Object.fromEntries(Object.entries(group).map(([k,v])=>[k,metrics(v)])),
      clusterCount:clusters.length,topClusters:clusters.slice(0,10),reviewClusters:clusters.filter(x=>x.flag==="review_zero_orders").slice(0,10)};
    summaries.push(sku);
    for(const c of byCampaign.filter(c=>c.status===9||c.status===11)){
      const reasons=[];
      const cap=limits.campaigns?.[c.id];
      if(!economics||!directAligned||!direct.orders||direct.cpo>economics.maxCpo)reasons.push("economics");
      if(!complete||flags.includes("orders_without_same_day_spend")||!c.week.orders||c.week.orders<10||c.week.cpo>economics?.maxCpo)reasons.push("evidence");
      if(c.budget==null||c.currency!=="RUB")reasons.push("budget_unknown");
      if(![cap,limits.daily,limits.step].every(n=>Number.isFinite(n)&&n>0))reasons.push("no_limits");
      if(c.status!==9)reasons.push("paused");
      if(related.find(x=>x.id===c.id).bids.length!==1)reasons.push("shared");
      if(health.errors?.length||!list.some(r=>r.id===c.id&&r.date===today))reasons.push("data_quality");
      const amount=reasons.length?0:Math.max(0,Math.floor(Math.min(limits.step,cap-c.today.spend-c.budget,
          limits.daily-portfolioToday.spend-actions.reduce((s,a)=>s+a.amount,0)-campaigns.reduce((s,a)=>s+(a.budget?.total||0),0))));
      actions.push({campaign:c.id,nm,mode:"simulation",amount:c.budget===0?amount:0,reasons});
    }
    // Daily, falsifiable forecasts. Evaluation uses the next two complete days.
    if(current.views>=1000&&current.spend>0&&complete){
      const metric=flags.includes("ctr_down_20pct")?"ctr":current.orders>=10?"cpo":null;
      if(metric){
        const id=today+"|forecast|"+nm;
        const baseline=current[metric];
        observations[id]??={nm,day:today,kind:"forecast",metric,baseline,
          prediction:"within_20pct",state:"pending",previous:previous[metric]};
      }
    }
    for(const [id,h] of Object.entries(observations)){
      if(h.kind!=="forecast"||h.nm!==nm||h.state!=="pending"||shift(h.day,2)>today)continue;
      const end=shift(h.day,2),actual=window(list,h.day,end);
      const changed=transactions.some(x=>["status","placements","bid"].includes(x.type)&&
        related.some(c=>c.id===x.campaignId)&&local(x.at)>=h.day&&local(x.at)<end);
      const value=actual[h.metric];
      const enough=[h.day,shift(h.day,1)].every(day=>list.some(r=>r.date===day))&&
        (h.metric==="ctr"?actual.views>=500:actual.orders>=5);
      observations[id]={...h,value,state:!enough?"insufficient":changed?"confounded":
        Math.abs(value-h.baseline)<=h.baseline*0.2?"supported":"missed"};
    }
    // A detected bid change is an observation, never evidence of causality.
    for(const e of transactions.filter(e=>e.type==="bid"&&String(e.nmID)===nm&&local(e.at)>=week)){
      const id=e.at+"|"+e.campaignId+"|"+nm;
      const day=local(e.at),start=shift(day,-2),end=shift(day,3);
      const events=transactions.filter(x=>x!==e&&related.some(c=>c.id===x.campaignId)&&
        ["bid","status","placements","payment_type"].includes(x.type)&&inRange({date:local(x.at)},start,end));
      const data=list.filter(r=>r.id===e.campaignId);
      const before=window(data,start,day),after=window(data,shift(day,1),end);
      const days=[-2,-1,1,2].every(n=>data.some(r=>r.date===shift(day,n)));
      const state=today<end?"pending":events.length?"confounded":!days||!before.orders||!after.orders?"insufficient":"observed";
      observations[id]={nm,campaign:e.campaignId,at:e.at,old:e.old,new:e.new,before,after,state,otherChanges:events.length,
        deltaCpo:state==="observed"?round(after.cpo-before.cpo):null};
    }
  }
  const hypotheses=Object.fromEntries(Object.entries(observations).sort(([a],[b])=>a.localeCompare(b)).slice(-1000));
  return {hypotheses,report:{at,mode:"simulation",from:week,through:yesterday,health,complete,perDay,total,
    previous:window(rows,prev,week),today:portfolioToday,sharedWeek:window(shared,week,today),
    cards:summaries.sort((a,b)=>b.current.spend-a.current.spend),actions}};
}

// Preserve the existing site and scan snapshot schema while reading WB v3.
function fromAdvertV3(a){
  const pl=a.settings?.placements||[];
  const combined=pl.includes("combined");
  const nms=a.nms.map(n=>{
    const values=Object.fromEntries((n.bids||[]).map(b=>[b.type,b.value]));
    return {nm_id:n.nmId,subject:n.subject,bids_kopecks:{
      recommendations:values.recommendations??values.combined??0,
      search:values.search??values.combined??0}};
  });
  return {...a,id:a.advertId,bid_type:combined?"unified":"manual",nm_settings:nms,
    settings:{...a.settings,payment_type:a.settings.paymentType,
      placements:{search:combined||pl.includes("search"),recommendations:combined||pl.includes("recommendations")}}};
}
module.exports.fromAdvertV3=fromAdvertV3;
module.exports.analyseAds=analyseAds;
