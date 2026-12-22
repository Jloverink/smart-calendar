// ==UserScript==
// @name         AKS Smart Scheduler: Takeflite refresh
// @namespace    aks-smart-scheduler
// @version      1.1
// @description  Read only. Every hour (5am to 10pm Alaska), and whenever the Smart Scheduler's Refresh button is clicked, reads the next 40 days of flights, crews and dispatch notes, plus this and last month's flown legs, from the Takeflite Hub tab you are signed into, and saves them for the Smart Scheduler. Your Takeflite login never leaves this tab and nothing is written to Takeflite.
// @match        https://hub.tflite.com/*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      yulbmiwgdfozgrenfgfk.supabase.co
// @connect      tf-internal-graphql-tm.tflite.com
// @downloadURL  https://jloverink.github.io/smart-calendar/tools/aks-smart-scheduler-takeflite.user.js
// @updateURL    https://jloverink.github.io/smart-calendar/tools/aks-smart-scheduler-takeflite.user.js
// ==/UserScript==

(function(){
  'use strict';
  const W = (typeof unsafeWindow !== 'undefined') ? unsafeWindow : window;
  const exp = (f, o) => (typeof exportFunction === 'function' ? exportFunction(f, o) : f);
  const GQL = 'https://tf-internal-graphql-tm.tflite.com/graphql/';
  const SB = 'https://yulbmiwgdfozgrenfgfk.supabase.co';
  const SB_KEY = 'sb_publishable_INKx7NzWubyz2FDgz7xY_Q_EB3r6Kkb';   // publishable key, RPC only
  const CHECK_MS = 60000, PART = 150000;

  /* Keep the Hub's own latest login header in memory only, for reads to Takeflite's own data server. */
  let auth = null;
  const XP = W.XMLHttpRequest && W.XMLHttpRequest.prototype;
  if(XP && !XP.__aksSched){
    const orig = XP.setRequestHeader;
    XP.setRequestHeader = exp(function(k, v){ if(/^authorization$/i.test(k) && v) auth = String(v); return orig.apply(this, arguments); }, XP);
    XP.__aksSched = true;
  }
  const of = W.fetch;
  if(of && !of.__aksSched){
    W.fetch = exp(function(input, init){
      try{
        const h = init && init.headers;
        const v = h && (typeof h.get === 'function' ? h.get('authorization') : (h.authorization || h.Authorization));
        if(v) auth = String(v);
      }catch(e){}
      return of.apply(this, arguments);
    }, W);
    W.fetch.__aksSched = true;
  }

  /* Same browser key as the wx board bridge, so one approval covers both. */
  function pushKey(){
    let k = W.localStorage.getItem('aksWxBridgeKey');
    if(!k){
      const b = new Uint8Array(32); crypto.getRandomValues(b);
      k = Array.from(b, x=>x.toString(16).padStart(2, '0')).join('');
      W.localStorage.setItem('aksWxBridgeKey', k);
    }
    return k;
  }
  const client = () => 'sched ' + (/Android/i.test(navigator.userAgent) ? 'Android' : (navigator.platform || ''));
  const sleep = ms => new Promise(r=>setTimeout(r, ms));

  function rpc(fn, args){
    return new Promise((res, rej)=>GM_xmlhttpRequest({
      method:'POST', url: SB + '/rest/v1/rpc/' + fn,
      headers:{'content-type':'application/json', apikey:SB_KEY}, data: JSON.stringify(args),
      onload: x => { if(x.status >= 200 && x.status < 300){ try{ res(JSON.parse(x.responseText)); }catch(e){ res(x.responseText); } } else rej(new Error('save failed ' + x.status + ' ' + String(x.responseText).slice(0, 100))); },
      onerror: () => rej(new Error('Supabase unreachable'))
    }));
  }

  let expired = false;
  function gqlOnce(body){
    return new Promise((res, rej)=>GM_xmlhttpRequest({
      method:'POST', url: GQL, headers:{'content-type':'application/json', authorization:auth}, data: body,
      onload: x => { if(x.status === 401 || x.status === 403){ expired = true; return rej(new Error('401')); }
        if(x.status < 200 || x.status >= 300) return rej(new Error('Takeflite ' + x.status));
        try{ res(JSON.parse(x.responseText)); }catch(e){ rej(new Error('Takeflite answer not readable')); } },
      onerror: () => rej(new Error('Takeflite unreachable'))
    }));
  }
  async function gql(query, s, e){
    for(let t = 0; t < 3 && !expired; t++){
      try{
        const j = await gqlOnce(JSON.stringify({query, variables:{s: s + 'T00:00:00-09:00', e: e + 'T23:59:59-09:00'}}));
        if(!j.errors && j.data && j.data.overview) return j;
        if(t === 2) return {errors: j.errors || [{message:'empty'}]};
      }catch(err){ if(expired) break; }
      await sleep(1200);
    }
    return {errors:[{message: expired ? '401' : 'network'}]};
  }

  /* The same read-only pull as the Smart Scheduler's tools/aks-smart-scheduler-pull2 script, v3 format. */
  async function pull(){
    expired = false;
    const today = new Intl.DateTimeFormat('en-CA', {timeZone:'America/Anchorage'}).format(new Date());
    const add = (d, n) => { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
    const clean = s => String(s == null ? '' : s).replace(/[\r\n\t]+/g, ' ').replace(/&/g, ' and ').replace(/%/g, ' pct').replace(/=/g, '-').replace(/\?/g, '').replace(/[~^;|"\\]/g, ' ').trim();
    const hm = s => s ? s.slice(11, 16).replace(':', '') : '';
    const errs = [];
    const pool = async (items, fn) => { let i = 0; const w = async () => { while(i < items.length){ const k = i++; await fn(items[k], k); } }; await Promise.all([w(), w(), w()]); };
    const days = []; for(let d = today; d <= add(today, 40); d = add(d, 1)) days.push(d);
    const from = add(today.slice(0, 7) + '-01', -1).slice(0, 7) + '-01';
    const spans = []; for(let s = from; s <= today; s = add(s, 10)) spans.push([s, add(s, 9) < today ? add(s, 9) : today]);

    const qR = 'query A($s: String!, $e: String!) { overview(startDate: $s, endDate: $e) { flightNumber departTime arrivalTime type status reason description companyName origin{code} destination{code} aircraft { registrationNumber modelType crew { name position } } passengers { status } } }';
    const raDays = [];
    await pool(days, async (d, idx) => {
      const j = await gql(qR, d, d);
      if(j.errors){ errs.push('R' + d + ' ' + clean(j.errors[0].message)); raDays[idx] = []; return; }
      const lines = ['D ' + d], T = {}, B = [];
      j.data.overview.forEach(f => {
        const blk = /Blocked|Maint/.test(f.type);
        (f.aircraft || []).forEach(a => {
          const tail = a.registrationNumber; if(!tail) return;
          if(blk){
            const s = f.departTime.slice(0, 10) < d ? '0000' : hm(f.departTime), e = f.arrivalTime.slice(0, 10) > d ? '2359' : hm(f.arrivalTime);
            B.push(['B ' + tail, s, e, f.type === 'Maintenance' ? 'M' : 'B', clean(f.reason), clean(f.description)].join('^')); return;
          }
          if(f.departTime.slice(0, 10) !== d) return;
          const t = T[tail] = T[tail] || {m: clean(a.modelType), c: clean(f.companyName), crew: new Set(), legs: []};
          (a.crew || []).forEach(c => { if(c.name) t.crew.add(clean(c.name)); });
          t.legs.push([hm(f.departTime), hm(f.arrivalTime), (f.origin && f.origin.code) || '', (f.destination && f.destination.code) || '', clean(f.flightNumber).replace(/,/g, ' '), (f.type || '?')[0], f.status === 'Cancelled' ? 'X' : '',
            (a.crew || []).filter(c => c.name).map(c => clean(c.name).replace(/[,\/]/g, ' ') + (/first|co-?pilot|sic/i.test(c.position || '') ? '*' : '')).join('/'),
            (f.passengers || []).filter(p => !/cancel|void|inactive|delete|refund/i.test(p.status || '')).length].join(','));
        });
      });
      Object.entries(T).forEach(([tail, t]) => lines.push('T ' + [tail, t.m, t.c, [...t.crew].join('/'), t.legs.join(';')].join('~')));
      B.forEach(b => lines.push(b));
      raDays[idx] = lines;
    });
    if(expired) return {expired: true};

    const qA = 'query A($s: String!, $e: String!) { overview(startDate: $s, endDate: $e) { id flightNumber departTime arrivalTime type status companyName origin{code} destination{code} aircraft { registrationNumber crew { name position } flightFollowing { flightStatus blocksOff blocksOn takeOff land oooiBlocksOff oooiBlocksOn oooiTakeOff oooiLand } } } }';
    const TT = s => new Date(s.replace('Z', '')).getTime();
    const ok = (a, b) => a && b && !/T00:00:00/.test(a) && TT(b) > TT(a) && TT(b) - TT(a) < 8 * 3600e3;
    const legs = [], live = [], seen = new Set();
    await pool(spans, async ([s, e]) => {
      const j = await gql(qA, s, e);
      if(j.errors){ errs.push('A' + s + ' ' + clean(j.errors[0].message)); return; }
      j.data.overview.forEach(f => {
        if(/Blocked|Maint|Quote/.test(f.type)) return;
        (f.aircraft || []).forEach(a => {
          const F = a.flightFollowing || {}, key = (f.id || f.flightNumber + f.departTime) + '|' + a.registrationNumber;
          if(seen.has(key)) return;
          const day = f.departTime.slice(0, 10); if(day < s || day > e) return;
          seen.add(key);
          const crew = (a.crew || []).filter(x => x.name);
          let o = null, c = null, k = '';
          if(ok(F.blocksOff, F.blocksOn)){ o = F.blocksOff; c = F.blocksOn; k = 'b'; }
          else if(ok(F.oooiBlocksOff, F.oooiBlocksOn)){ o = F.oooiBlocksOff; c = F.oooiBlocksOn; k = 'o'; }
          else if(ok(F.oooiTakeOff || F.takeOff, F.oooiLand || F.land)){ o = F.oooiTakeOff || F.takeOff; c = F.oooiLand || F.land; k = 'a'; }
          const crewS = crew.map(x => clean(x.name) + (/first/i.test(x.position || '') ? '*' : '')).join('/');
          if(day === today) live.push([a.registrationNumber, clean(f.flightNumber).replace(/,/g, ' '), (f.origin && f.origin.code) || '', (f.destination && f.destination.code) || '', hm(f.departTime), hm(f.arrivalTime),
            hm(F.blocksOff && !/T00:00:00/.test(F.blocksOff) ? F.blocksOff : F.oooiBlocksOff), hm(F.blocksOn || F.oooiBlocksOn), clean(F.flightStatus || f.status), crewS, f.status === 'Cancelled' ? 'X' : ''].join('~'));
          if(f.status === 'Cancelled' || !crew.length) return;
          if(!o){ if(day < today && ok(f.departTime, f.arrivalTime)){ o = f.departTime; c = f.arrivalTime; k = 's'; } else return; }
          legs.push([o.slice(0, 10), a.registrationNumber, clean(f.flightNumber), (f.origin && f.origin.code) || '', (f.destination && f.destination.code) || '', hm(o), hm(c), k, (f.type || '?')[0], clean(f.companyName), crewS].join('~'));
        });
      });
    });
    if(expired) return {expired: true};

    const L0 = legs.filter(l => l.split('~')[9] !== 'Island Air Express');
    live.sort((x, y) => { const a = x.split('~')[4], b = y.split('~')[4]; return a < b ? -1 : a > b ? 1 : 0; });
    const names = [], ni = {}, cos = [], ci = {}, tails = [], ti = {};
    const id = (arr, map, v) => { if(!(v in map)){ map[v] = arr.length; arr.push(v); } return map[v]; };
    const byDay = {};
    L0.forEach(l => {
      const x = l.split('~');
      const cr = x[10] ? x[10].split('/').map(n => { const fo = n.endsWith('*'); return id(names, ni, fo ? n.slice(0, -1) : n) + (fo ? '*' : ''); }).join('.') : '';
      (byDay[x[0]] = byDay[x[0]] || []).push([id(tails, ti, x[1]), x[2], x[3], x[4], x[5], x[6], x[7] + x[8], id(cos, ci, x[9]), cr].join('~'));
    });
    const LL = []; Object.keys(byDay).sort().forEach(d => { LL.push('D' + d); byDay[d].forEach(x => LL.push(x)); });
    return {v:3, at: new Date().toISOString(), today, from, full:false, names, cos, tails, legs: LL.join('|'), ra: [].concat(...raDays).join('\n'), live, errs};
  }

  /* ---------- badge (click it to refresh now) ---------- */
  let badge = null;
  function show(txt, ok){
    if(!document.body) return;
    if(!badge){
      badge = document.createElement('div');
      badge.title = 'Click to refresh the Smart Scheduler from Takeflite now';
      badge.style.cssText = 'position:fixed;right:8px;bottom:34px;z-index:2147483647;font:11px/1.3 system-ui,sans-serif;padding:4px 8px;border-radius:5px;background:#0e141b;color:#e9f0f6;border:1px solid #263649;opacity:.85;cursor:pointer';
      badge.addEventListener('click', () => run(true));
      document.body.appendChild(badge);
    }
    badge.style.borderColor = ok ? '#3fbf9f' : '#f2a93b';
    badge.textContent = 'Smart Scheduler: ' + txt;
  }
  const clock = () => new Date().toLocaleTimeString([], {hour:'numeric', minute:'2-digit'});

  let busy = false, lastFail = 0;
  async function run(force){
    if(busy) return;
    if(!auth){ show('waiting for the Hub to load data', false); return; }
    busy = true;
    try{
      if(!force){
        const c = await rpc('sched_feed_check', {p_key: pushKey(), p_client: client()});
        if(!c || !c.approved){ show('this browser is not approved yet', false); return; }
        if(c.enabled === false){ show('switched off', false); return; }
        if(!c.due){ if(c.at && c.state === 'ok') show('updated ' + new Date(c.at).toLocaleTimeString([], {hour:'numeric', minute:'2-digit'}) + ', next one hourly', true); return; }
        if(!c.requested && Date.now() - lastFail < 10 * 60000) return;   // after a failed hourly pull, wait 10 minutes
      }
      show('reading Takeflite...', true);
      let f = await pull();
      if(f.expired){ await sleep(20000); f = await pull(); }   // the Hub renews its login on its own; try once more
      if(f.expired) throw new Error('Takeflite sign-in expired in this tab. Reload it or sign in again.');
      if(!f.live.length && f.errs.length > 20) throw new Error('Takeflite did not answer');
      const txt = JSON.stringify(f), parts = [];
      for(let i = 0; i < txt.length; i += PART) parts.push(txt.slice(i, i + PART));
      const msg = f.errs.length ? f.errs.length + ' date blocks did not load' : '';
      for(let i = 0; i < parts.length; i++){
        const r = await rpc('sched_push_feed', {p_key: pushKey(), p_at: f.at, p_part: i, p_parts: parts.length, p_body: parts[i], p_msg: msg, p_client: client()});
        if(r === -1) throw new Error('this browser is not approved yet');
        if(r === -2){ show('switched off', false); return; }
      }
      lastFail = 0;
      show('updated ' + clock() + (msg ? ' (' + msg + ')' : ''), true);
    }catch(e){
      lastFail = Date.now();
      const m = String(e.message || e).slice(0, 160);
      show(m.slice(0, 70), false);
      try{ await rpc('sched_push_feed', {p_key: pushKey(), p_at: new Date().toISOString(), p_part: 0, p_parts: 0, p_body: '', p_msg: m, p_client: client()}); }catch(e2){}
    }finally{ busy = false; }
  }
  setTimeout(() => run(false), 20000);
  setInterval(() => run(false), CHECK_MS);
})();
