/* PC request prep: read a customer / reseller / VAD email, find the parts,
 * price each one from the PC list with the uplift rules, and build the SFDC
 * justification text and import CSV.
 *
 * Same rules as Cyrus's "zebra-pc-request-prep" skill (2026-12-03/04):
 * - Anchor on the last approved PC for the same end customer + part, then the
 *   same part for another customer in the same region, then a similar part
 *   number in the same region (inferred, to confirm). Apply the app's uplift
 *   rules (PcEngine.assess) to hardware and accessories.
 * - Services / software subscriptions are never uplifted: keep the last PC price.
 * - NEW unless every part was already on a PC for this end customer (REPEAT,
 *   quoting those PC numbers).
 * - Defaults: Front-end PC, End-user invoice Yes, Distributor 5%, Reseller 15%,
 *   Other Comments Nil, Attachment Nil. Competitor never Nil.
 * - Import CSV: ProductName,Min Qty,Quantity,NetPrice, CRLF, blank last line.
 *
 * Works in the browser (window.PCPREP) and in Node (module.exports).
 */
(function (root) {
  'use strict';

  var VADS = [
    { re: /chinetek/i, name: 'Chinetek', region: 'Hong Kong' },
    { re: /vstecs/i, name: 'VSTECS', region: 'Hong Kong' },
    { re: /chyun\s*huei|群暉|群輝/i, name: 'Chyun Huei', region: 'Taiwan' },
    { re: /unitech\s*electronics|精聯/i, name: 'Unitech', region: 'Taiwan' },
    { re: /xander|建達/i, name: 'Xander 建達國際', region: 'Taiwan' }
  ];
  var COMP_BRANDS = /\b(Honeywell|Datalogic|TSC|Chainway|Urovo|Evolis|Bluebird|Sato|Godex|Citizen|Toshiba|Point\s*Mobile|Newland|Cipherlab|Unitech|M3\s*Mobile|Keyence|Cognex|Brother|Epson)\b/i;
  var MODEL_RE = /\b(TC|MC|ZD|ZQ|ZT|ZC|ZE|DS|LI|ET|EC|WT|WS|RFD|FX|ATR|ZXP|CC|PS|HC|L10|ZR|QLN)\d{2,4}[A-Z]{0,2}\b/g;

  function str(v) { return v == null ? '' : String(v).trim(); }
  function r2(n) { return Math.round(n * 100) / 100; }
  function uniq(a) { return a.filter(function (x, i) { return x && a.indexOf(x) === i; }); }

  // ------------------------------------------------------------ price list
  /* rows: [pn, list, friendlyName, shortDesc, discountGroup, status P/E/X, eolDate, itemType] */
  var STATUS = { P: 'Production', E: 'End of Sale', X: 'Pending End of Sale' };
  function priceIndex(rows) {
    var m = {};
    (rows || []).forEach(function (r) {
      var pn = str(r[0]).toUpperCase();
      if (!pn || m[pn]) return;
      m[pn] = { pn: pn, list: r[1] == null ? null : +r[1], name: str(r[2]), desc: str(r[3]), dg: str(r[4]),
        status: STATUS[r[5]] || str(r[5]), eol: str(r[6]), type: str(r[7]) };
    });
    return m;
  }

  /* Parse the APAC price list export (an HTML table saved as .xls) without a DOM:
   * the file is too big (40+ MB) to hand to DOMParser comfortably. */
  function parsePriceListHtml(text) {
    var start = text.indexOf('<tbody>'), head = text.slice(0, start > 0 ? start : 4000);
    var hs = (head.match(/<td>([\s\S]*?)<\/td>/g) || []).map(function (c) { return c.replace(/<[^>]+>/g, '').trim(); });
    var col = function (n) { return hs.indexOf(n); };
    var need = ['Part Number', 'List Price', 'Discount Group', 'Status'];
    if (start < 0 || need.some(function (n) { return col(n) < 0; })) return null;
    var N = hs.length, iPn = col('Part Number'), iL = col('List Price'), iN = col('Product Friendly Name'), iD = col('Short Marketing Description'),
      iG = col('Discount Group'), iS = col('Status'), iE = col('Upcoming EOL date'), iT = col('Product Type');
    var S = { 'Production': 'P', 'End of Sale': 'E', 'Pending End of Sale': 'X' };
    var dec = function (s) { return s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim(); };
    var re = /<td>([\s\S]*?)<\/td>/g, m, cells = [], out = [], seen = {};
    re.lastIndex = start;
    while ((m = re.exec(text))) {
      cells.push(m[1]);
      if (cells.length === N) {
        var pn = dec(cells[iPn]).toUpperCase();
        if (pn && !seen[pn]) {
          seen[pn] = 1;
          var lp = parseFloat(cells[iL]);
          out.push([pn, isNaN(lp) ? null : r2(lp), iN < 0 ? '' : dec(cells[iN]).slice(0, 60), iD < 0 ? '' : dec(cells[iD]).slice(0, 80),
            dec(cells[iG]), S[dec(cells[iS])] || dec(cells[iS]), iE < 0 ? '' : dec(cells[iE]), iT < 0 ? '' : dec(cells[iT])]);
        }
        cells = [];
      }
    }
    return out;
  }

  // ------------------------------------------------------------ email parsing
  var NAME_STOP = /\b(LIMITED|LTD|CO|COMPANY|CORP|CORPORATION|INC|GROUP|HOLDINGS?|THE|HK|HONG KONG|TAIWAN|ASIA PACIFIC|ASIA|INTERNATIONAL|INTL)\b/g;
  function core(name) {
    return str(name).toUpperCase().replace(/\(.*?\)/g, ' ').replace(/[^A-Z0-9一-鿿 ]+/g, ' ').replace(NAME_STOP, ' ').replace(/\s+/g, ' ').trim();
  }
  function textCore(t) { return ' ' + str(t).toUpperCase().replace(/[^A-Z0-9一-鿿 ]+/g, ' ').replace(/\s+/g, ' ') + ' '; }

  function qtyOf(line) {
    var m = line.match(/(?:q['’]?ty|quantity|數量|qty\.?)\s*[:：=]?\s*(\d[\d,]*)/i) ||
      line.match(/(\d[\d,]*)\s*(?:pcs?|pieces?|units?|sets?|nos?\.?|ea|台|部|個|件|套|支|隻|卷|盒)(?![A-Za-z])/i) ||
      line.match(/[x×*]\s*(\d[\d,]*)\b/i) || line.match(/\b(\d[\d,]*)\s*[x×]\s/i);
    return m ? +m[1].replace(/,/g, '') : null;
  }
  function priceOf(line) {
    var m = line.match(/(?:target|budget|price|目標價|價錢|@)\s*[:：]?\s*(?:USD|US\$|HKD|HK\$|\$)?\s*([\d,]+(?:\.\d+)?)/i) ||
      line.match(/(?:USD|US\$)\s*([\d,]+(?:\.\d+)?)/i);
    if (!m) return null;
    var cur = /HKD|HK\$/i.test(line) ? 'HKD' : 'USD';
    return { value: +m[1].replace(/,/g, ''), cur: cur };
  }
  // A number left on the line once the part number and prices are taken out.
  function looseQty(line) {
    var t = line.replace(/(?:USD|US\$|HKD|HK\$|\$)\s*[\d,]+(?:\.\d+)?/gi, ' ').replace(/[\d,]+\.\d+/g, ' ').replace(/\d+\s*%/g, ' ');
    var nums = (t.match(/(?:^|[\s\t|,:：])(\d{1,6})(?=$|[\s\t|,])/g) || []).map(function (x) { return +x.replace(/\D/g, ''); }).filter(function (n) { return n > 0; });
    return nums.length === 1 ? nums[0] : null;
  }

  /* ctx: { idx: PcEngine index over every region, pl: priceIndex } */
  function parseEmail(text, ctx) {
    var raw = str(text), lines = raw.split(/\r?\n/), known = function (p) { return (ctx.pl && ctx.pl[p]) || (ctx.idx && ctx.idx.info[p]); };
    var out = { lines: [], models: [], unknown: [], acct: [], reseller: '', vad: '', region: '', competitor: '', notes: [] };
    var seen = {};
    lines.forEach(function (ln, i) {
      var toks = ln.toUpperCase().match(/[A-Z0-9][A-Z0-9\-\.\/]{4,}[A-Z0-9]/g) || [];
      toks.forEach(function (tk) {
        var cands = [tk, tk.replace(/\.$/, '')];
        var p = cands.filter(known)[0];
        if (!p) {
          if (/-/.test(tk) && /\d/.test(tk) && /[A-Z]/.test(tk) && tk.length >= 8 && !/^(HTTP|WWW|\d{4}-\d{2})/.test(tk) && out.unknown.indexOf(tk) < 0) out.unknown.push(tk);
          return;
        }
        if (seen[p]) return;
        seen[p] = 1;
        var rest = ln.replace(new RegExp(tk.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&'), 'i'), ' ');
        var q = qtyOf(rest), price = priceOf(rest);
        if (q == null) q = looseQty(rest);
        // Pasted tables often put each cell on its own line.
        for (var k = 1; q == null && k <= 3 && i + k < lines.length; k++) {
          var nx = lines[i + k].trim();
          if (/^[A-Z0-9][A-Z0-9\-]{5,}$/i.test(nx) && known(nx.toUpperCase())) break;
          q = qtyOf(nx);
          if (q == null && /^\d{1,6}$/.test(nx)) q = +nx;
        }
        out.lines.push({ part: p, qty: q, target: price, src: ln.trim().slice(0, 160) });
      });
    });
    out.unknown = out.unknown.filter(function (u) { return !seen[u]; });
    var partsText = Object.keys(seen).join(' ');
    // Model names on lines without a part number (a line with its P/N is fine).
    var noPn = lines.filter(function (ln) { return !Object.keys(seen).some(function (p) { return ln.toUpperCase().indexOf(p) >= 0; }); }).join('\n');
    out.models = uniq((noPn.toUpperCase().match(MODEL_RE) || []).filter(function (m) { return partsText.indexOf(m) < 0; }));

    // VAD and region
    VADS.forEach(function (v) { if (!out.vad && v.re.test(raw)) { out.vad = v.name; out.region = v.region; } });
    if (!out.region) {
      if (/taiwan|台灣|臺灣|\bTW\b|NT\$|TWD/i.test(raw)) out.region = 'Taiwan';
      else if (/hong\s*kong|香港|\bHK\b|HKD|HK\$/i.test(raw)) out.region = 'Hong Kong';
    }

    // Labelled fields first
    var label = function (re) { var m = raw.match(re); return m ? m[1].replace(/\s+/g, ' ').trim() : ''; };
    var euLabel = label(/(?:end[\s-]*user|end[\s-]*customer|customer\s*name|customer|用戶|客戶)\s*[:：]\s*([^\n]{3,80})/i);
    var rsLabel = label(/(?:reseller|SI|partner|經銷商|代理)\s*[:：]\s*([^\n]{3,80})/i);
    out.competitor = label(/(?:competitor|對手|競爭對手)\s*(?:&\s*model)?\s*[:：]\s*([^\n]{2,80})/i);
    if (!out.competitor) { var cm = raw.match(new RegExp(COMP_BRANDS.source + '\\s+([A-Z0-9][A-Z0-9\\- ]{1,14})', 'i')); if (cm) out.competitor = (cm[1] + ' ' + cm[2]).replace(/\s+/g, ' ').trim(); }

    // End customer: names from the PC list that appear in the email.
    if (ctx.idx) {
      var tc = textCore(raw), euc = euLabel ? textCore(euLabel) : '';
      var scored = [];
      ctx.idx.accounts.forEach(function (a) {
        var best = 0;
        a.alias.forEach(function (n) {
          var c = core(n);
          if (c.length < 4) return;
          var hit = tc.indexOf(' ' + c + ' ') >= 0 ? 1 : 0;
          if (euc && euc.indexOf(' ' + c + ' ') >= 0) hit = 3;
          else if (euc && c.indexOf(core(euLabel)) === 0 && core(euLabel).length >= 4) hit = 2;
          if (hit) best = Math.max(best, hit * 100 + c.length);
        });
        if (best) scored.push({ key: a.key, name: a.name, region: '', score: best, last: a.last });
      });
      // A reseller or VAD name is not the end customer.
      var rsl = {};
      ctx.idx.rows.forEach(function (r) { if (r.reseller) rsl[core(r.reseller)] = r.reseller; if (r.distributor) rsl[core(r.distributor)] = r.distributor; });
      scored = scored.filter(function (s) { return !rsl[core(s.name)] || s.score >= 300; });
      scored.sort(function (a, b) { return b.score - a.score || (+b.last || 0) - (+a.last || 0); });
      out.acct = scored.slice(0, 8);
      if (!out.acct.length && euLabel) out.notes.push('euLabel:' + euLabel);
      // Reseller: labelled, or a reseller name from the PC list in the text.
      if (rsLabel) out.reseller = rsLabel;
      else {
        var bestR = '', bl = 0;
        Object.keys(rsl).forEach(function (c) {
          if (c.length >= 4 && c.length > bl && tc.indexOf(' ' + c + ' ') >= 0 && !VADS.some(function (v) { return v.re.test(rsl[c]); })) { bestR = rsl[c]; bl = c.length; }
        });
        out.reseller = bestR;
      }
      out.euLabel = euLabel;
    }
    return out;
  }

  // ------------------------------------------------------------ pricing
  function isService(part, pl, info) {
    var t = pl ? pl.type : '';
    if (/^(Service|Subscription|Software)$/i.test(t)) return true;
    if (info && (info.cat === 'svc' || /svcs|services|software/i.test(info.line + ' ' + info.subLine))) return true;
    return /^Z1[A-Z0-9]{2}-/.test(part);
  }
  function granted(r, rules) { return r.statusGroup === 'approved' || (rules.includePending && r.statusGroup === 'pending'); }

  // Newest granted row per part in the region, for the similar-part search.
  function regionParts(idx, region, rules) {
    var key = '_rp_' + region + (rules.includePending ? 'p' : '');
    if (idx[key]) return idx[key];
    var m = {};
    idx.rows.forEach(function (r) { if ((!region || r.region === region) && granted(r, rules) && !m[r.part]) m[r.part] = r; });
    return (idx[key] = m);
  }
  function lcp(a, b) { var i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++; return i; }

  /* One line → anchor + recommended price.
   * ctx: { E: PcEngine, idx (every region), pl, rules, acctKey, region }
   * kind: same (this customer), other (another customer, same part), similar
   * (another part number with the same stem, inferred), none.
   */
  function priceLine(line, ctx) {
    var E = ctx.E, idx = ctx.idx, rules = ctx.rules, part = line.part;
    var pl = ctx.pl ? ctx.pl[part] : null, info = idx.info[part] || null;
    var latest = idx.latestList[part] || null;
    var o = { part: part, qty: line.qty, target: line.target, pl: pl, info: info, svc: isService(part, pl, info),
      list: pl && pl.list != null ? pl.list : latest ? latest.list : null, listSrc: pl && pl.list != null ? 'pl' : latest ? 'pc' : '',
      status: pl ? pl.status : '', flags: [] };
    var inRegion = function (r) { return !ctx.region || r.region === ctx.region; };
    var acctRows = ctx.acctKey ? (idx.byAcct[ctx.acctKey] || []) : [];
    var mine = acctRows.filter(function (r) { return r.part === part; });
    var mineGranted = mine.filter(function (r) { return granted(r, rules); });
    o.repeat = mineGranted.length ? mineGranted[0] : null;

    var res = null, kind = 'none', anchorRow = null;
    if (mineGranted.length) { kind = 'same'; res = E.assess(idx, mine, rules, part); anchorRow = res.last; }
    else {
      var other = (idx.byPart[part] || []).filter(function (r) { return r.acctKey !== ctx.acctKey && granted(r, rules) && inRegion(r); })[0];
      if (other) {
        kind = 'other';
        res = E.assess(idx, (idx.byAcct[other.acctKey] || []).filter(function (r) { return r.part === part; }), rules, part);
        anchorRow = res.last;
      } else if (!o.svc) {
        var rp = regionParts(idx, ctx.region, rules), stem = part.split('-')[0], best = null, bl = 0;
        var ptype = pl ? pl.type : '';
        Object.keys(rp).forEach(function (p) {
          if (p === part || p.split('-')[0] !== stem) return;
          var opl = ctx.pl ? ctx.pl[p] : null;
          if (ptype && opl && opl.type && opl.type !== ptype) return;
          if (isService(p, opl, idx.info[p])) return;
          var l = lcp(p, part);
          if (l < Math.max(stem.length + 2, 6)) return;
          if (l > bl || (l === bl && rp[p].created > best.created)) { best = rp[p]; bl = l; }
        });
        if (best) {
          kind = 'similar';
          res = E.assess(idx, (idx.byAcct[best.acctKey] || []).filter(function (r) { return r.part === best.part; }), rules, best.part);
          anchorRow = res.last;
          o.flags.push('similar');
        }
      }
    }
    o.kind = kind;
    o.res = res;
    o.anchor = anchorRow;
    if (anchorRow) {
      if (o.svc) { o.price = anchorRow.unit; o.rate = 0; o.rule = 'svc'; }
      else if (res.rate != null) { o.price = res.suggested; o.rate = res.rate; o.rule = res.rateSource; }
      else { o.price = anchorRow.unit; o.rate = 0; o.rule = 'hold'; }
      if (res.aboveStd && !o.svc) o.flags.push('aboveStd');
    } else { o.price = null; o.rate = null; o.rule = null; }
    if (line.override != null && line.override !== '' && !isNaN(+line.override)) { o.auto = o.price; o.price = r2(+line.override); o.rule = 'manual'; }
    o.disc = o.price != null && o.list ? 1 - o.price / o.list : null;
    if (/End of Sale/i.test(o.status)) o.flags.push(/Pending/i.test(o.status) ? 'pendingEol' : 'eol');
    if (!pl) o.flags.push('noPl');
    if (o.list == null) o.flags.push('noList');
    if (line.dnp != null && line.dnp !== '' && o.price != null && o.price < +line.dnp) o.flags.push('belowDnp');
    if (line.qty == null || line.qty === '') o.flags.push('noQty');
    if (o.price == null) o.flags.push('noPrice');
    o.dnp = line.dnp;
    return o;
  }

  // ------------------------------------------------------------ text
  function pad(n) { var s = n + '.'; return s + (s.length < 3 ? '    ' : '  '); }
  function yn(v) { return v ? 'Yes' : 'No'; }
  function pctTxt(v) { var s = str(v); return s === '' || /%$/.test(s) ? s : s + '%'; }

  /* f: { mode new|repeat, previousPc, contact, demand, product, competitor,
   *      bundle, distMargin, resellerMargin, otherComments, attachment } */
  function justification(f) {
    var items = [];
    if (f.mode === 'repeat') items.push('Previous Repeat PC#: ' + str(f.previousPc));
    items.push('Front-end PC', 'PC+Rebate: No', 'Sideway Selling: No', 'Has Free units Request: No', 'EMC Market Share Acceleration: No',
      'End-user Invoice Providing: Yes',
      ['Margin Information：', '    a.  Distributor Margin：' + pctTxt(f.distMargin || '5'), '    b.  Reseller Margin：' + pctTxt(f.resellerMargin || '15')],
      ['Bundle Service: ' + yn(f.bundle), 'Customer Contact Information：' + (str(f.contact) || '[TBC]')],
      'Annual Agreement: No',
      'Customer Demand：' + (str(f.demand) || '[TBC]'),
      'Zebra Product & Solution：' + (str(f.product) || '[TBC]'),
      'Competitor & Model：' + (str(f.competitor) || '[TBC]'),
      'Other Comments & Update: ' + (str(f.otherComments) || 'Nil'),
      'Attachment: ' + (str(f.attachment) || 'Nil'));
    var out = [];
    items.forEach(function (it, i) {
      var ls = Array.isArray(it) ? it : [it];
      out.push(pad(i + 1) + ls[0]);
      for (var j = 1; j < ls.length; j++) out.push(ls[j]);
    });
    return out.join('\n');
  }

  function csv(priced) {
    var rows = ['ProductName,Min Qty,Quantity,NetPrice'];
    priced.forEach(function (o) {
      rows.push([o.part, 1, o.qty == null ? '' : o.qty, o.price == null ? '' : o.price.toFixed(2)].join(','));
    });
    return rows.join('\r\n') + '\r\n\r\n';
  }

  // Short model name for a line: PC list family, else the price list name.
  function modelName(o) {
    if (o.info && o.info.family && !/-ACC$|^SPS\b|accessor|service|contract|supplies/i.test(o.info.family)) return o.info.family;
    if (o.pl && o.pl.name) return o.pl.name.replace(/\b(Premium|Mobile|Desktop|Industrial|Printer|Computer|Scanner|\d+-inch|Wide|Series)\b/gi, ' ').replace(/\s+/g, ' ').trim();
    if (o.pl && o.pl.desc) return o.pl.desc.replace(/^KIT\s+ACC\s+/i, '').replace(/\s+/g, ' ').trim().slice(0, 48);
    return o.part;
  }
  function productText(priced) {
    return priced.map(function (o) { return modelName(o) + ' (' + o.part + ')'; }).join(', ');
  }

  /* Competitor per hardware family from the app's model table (PCJ), Honeywell first. */
  function competitor(priced, PCJ, live) {
    var found = [], miss = [];
    priced.forEach(function (o) {
      if (o.svc || !PCJ) return;
      var cands = [o.part, o.info && o.info.family, o.pl && o.pl.name].concat(((o.pl ? o.pl.desc : '') .toUpperCase().match(MODEL_RE) || []));
      var cat = null, z = '';
      for (var i = 0; i < cands.length && !cat; i++) if (cands[i] && PCJ.category(cands[i])) { cat = PCJ.category(cands[i]); z = cands[i]; }
      if (!cat) { miss.push(o.part); return; }
      var brands = ['Honeywell'].concat(PCJ.BRANDS.filter(function (b) { return b !== 'Honeywell'; })), pick = null;
      for (var b = 0; b < brands.length && !pick; b++) {
        var s = PCJ.suggest(z, brands[b], live)[0];
        if (s && s.options.length) pick = brands[b] + ' ' + s.options[0].model;
      }
      if (!pick) { miss.push(o.part); return; }
      var isAcc = o.pl && /Accessor|Repair/i.test(o.pl.type);
      var vs = modelName(o);
      if (!found.some(function (f) { return f.pick === pick; })) found.push({ pick: pick, vs: vs, acc: isAcc });
      else if (!isAcc) found.forEach(function (f) { if (f.pick === pick && f.acc) { f.vs = vs; f.acc = false; } });
    });
    var text = found.length === 1 ? found[0].pick : found.map(function (f) { return f.pick + ' (vs ' + f.vs + ')'; }).join('; ');
    return { text: text, missing: miss };
  }

  var api = { VADS: VADS, priceIndex: priceIndex, parsePriceListHtml: parsePriceListHtml, parseEmail: parseEmail, priceLine: priceLine,
    justification: justification, csv: csv, productText: productText, modelName: modelName, competitor: competitor, isService: isService, core: core };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.PCPREP = api;
})(this);
