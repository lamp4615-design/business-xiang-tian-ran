/*************************************************************************
 * 翔天然 — 後台 API（Google Apps Script + Google 試算表）
 *
 *   GET  ?action=products            → 商品清單（公開；GitHub Actions 依賴，格式不可改）
 *   GET  ?action=reviews／posts      → 公開評分／文章（同上，不含手機等個資）
 *   POST {action:"member_login"}     → 用手機比對會員（登入；只回是否為會員，不回姓名）
 *   POST {action:"join"}             → 寫入會員
 *   POST {action:"order"}            → 寫入訂單（後端依價格表重算金額、產生訂單編號），並自動寄 Email 通知你
 *                                      lines 裡 kind:"drip" 的是耳掛（一組 10 包，見下方「耳掛包」）
 *   POST {action:"member_stats"／"member_orders"／"member_reviews"／"member_profile"} → 會員本人資料，需憑證
 *   POST {action:"admin_login"} → 後台用密碼換短效憑證；其餘 admin_xxx 帶憑證
 *   （2026-10-17 資安更新：GET login／mystats／myreviews 只留給舊網頁，回傳內容已縮減）
 *************************************************************************/

// ── 貼上你的試算表 ID ─────────────────────────────────────────────
const SHEET_ID = "13eKgaxdYNDzOiy8GHpje7Ze2wvPrZRXK_zgmvh2idOc";

// ── 訂單通知會寄到這個信箱（要改就改這裡）─────────────────────────
const NOTIFY_EMAIL = "lamp4615@gmail.com";

// ── 你的網站網址（新品通知信裡會附上這個連結）─────────────────────
const SITE_URL = "https://lamp4615-design.github.io/business-xiang-tian-ran";

const PRODUCTS_TAB  = "products";
const MEMBERS_TAB   = "members";
const ORDERS_TAB    = "orders";
const REVIEWS_TAB   = "reviews";
const POINTS_TAB    = "points";
const POINT_EXPIRE_MONTHS = 3;   // 點數效期：最後一次消費起算幾個月

/* ========================= 點數折抵＋後台調整金額（2026-11-18，修正歷程 D-047） =========================
 * 點數折抵：會員結帳時自己選「用 10 點折 100 元」（可選多份，但折抵不能超過訂單金額）。
 *   ・下單當下就扣點（同一批點數不能連下兩張單重複用）；訂單改成「已取消」自動退回，從已取消改回來會再扣一次。
 *   ・折抵的訂單照常集點（半磅一包 1 點、耳掛一組 1 點，跟原本一樣）。
 * 調整金額：後台每張訂單可填 ±金額（同事價填負數、補運費填正數），一定要填原因，會記進 admin_log。
 * orders 的「金額」＝實收＝商品金額 − 點數折抵 ＋ 調整金額；營收報表都用「金額」，所以會自動反映折抵與調整。
 * 「商品金額／使用點數／已扣點」是系統記帳用，請勿手動輸入；要調整金額請在後台改（直接改試算表不會重算「金額」）。 */
const REDEEM_POINTS = 10;    // 幾點折一次
const REDEEM_VALUE  = 100;   // 一次折幾元
const ORDER_GROSS_COL      = "商品金額";   // 依價格表算的原價
const ORDER_REDEEM_COL     = "點數折抵";   // 折了幾元
const ORDER_REDEEM_PTS_COL = "使用點數";   // 用了幾點
const ORDER_REDEEM_DONE_COL= "已扣點";     // 目前實際扣著的點數（取消時歸零＝已退回）
const ORDER_ADJ_COL        = "調整金額";   // 後台手動 ±
const ORDER_ADJ_NOTE_COL   = "調整原因";
const COSTS_TAB     = "costs";
const DASHBOARD_TAB = "總覽";

/* ========================= 耳掛包（2026-10-27） =========================
 * 一組 10 包同口味、每包 12 克，每包 35 元＝一組 350 元。口味＝products 分頁 drip 欄是 TRUE 的半磅品項
 * （第一次請在 Apps Script 執行一次 setupDrip()：補欄位，除了阿里山都先設成 TRUE；之後在後台「商品」分頁勾選）。
 * 庫存跟著半磅走：半磅 stock_status=sold_out → 同口味耳掛也不能下單；last_call → 前台一樣標「即將完售」。
 * 集點：一組 1 點；同一張訂單耳掛滿 5 組再送 5 點（訂單改成「已完成」才加，跟半磅一樣）。
 * 訂單的訂購內容寫成「耳掛 品名 x3組」，組數記在 orders「耳掛組數」欄；「包數」欄仍然只算半磅。 */
const DRIP_COL          = "drip";       // products 分頁：這個品項有沒有做耳掛
const DRIP_ORDER_COL    = "耳掛組數";    // orders 分頁
const DRIP_NAME_PREFIX  = "耳掛 ";
const DRIP_SET_BAGS     = 10;           // 一組幾包
const DRIP_BAG_GRAMS    = 12;           // 每包幾克（給備貨估算用豆量）
const DRIP_BAG_PRICE    = 35;
const DRIP_SET_PRICE    = DRIP_SET_BAGS * DRIP_BAG_PRICE;
const DRIP_BONUS_SETS   = 5;            // 同一張訂單滿幾組…
const DRIP_BONUS_POINTS = 5;            // …多送幾點
function dripPoints_(sets){
  sets = Math.max(0, Math.floor(Number(sets) || 0));
  return sets + (sets >= DRIP_BONUS_SETS ? DRIP_BONUS_POINTS : 0);
}


/* ========================= 讀取 ========================= */
function doGet(e){
  const p = (e && e.parameter) || {};
  const action = p.action || "products";
  if (action === "products") return json(getProducts());
  if (action === "login")    return json(findMember(p.phone));
  if (action === "reviews")  return json(getReviews());
  // 2026-10-17：個人資料查詢改走 POST＋憑證（member_stats／member_reviews）。
  // 這兩個舊 GET 只留給還沒更新的舊網頁：mystats 只回點數（不含評過哪些豆子），myreviews 一律要求驗證。
  if (action === "mystats")  return json(memberStats({ phone:p.phone }));
  if (action === "myreviews"){ const r = memberReviews({ phone:p.phone }); return json(r.ok ? r.reviews : []); }
  if (action === "posts")    return json(getPosts(p.site));
  if (action === "nianhuo_menu") return json(nianhuoMenu_());   // 年菜品項、價格、截止（D-053）
  if (action === "draws")    return json(publicDraws());   // 公開抽獎：規則、名單（遮罩）、指紋碼、結果
  if (action === "unsub")    return unsubscribe_(p);
  return json({ ok:false, error:"unknown action" });
}

function getProducts(){
  const sh = SpreadsheetApp.openById(SHEET_ID).getSheetByName(PRODUCTS_TAB);
  if (!sh) return [];
  const rows = sh.getDataRange().getValues();
  if (rows.length < 2) return [];
  const head = rows.shift().map(h => String(h).trim());
  const at = name => head.indexOf(name);
  const out = [];
  rows.forEach(r => {
    const id = r[at("id")];
    if (!id) return;
    const active = r[at("active")];
    if (active === false || String(active).toLowerCase() === "false" || String(active).toLowerCase() === "no") return;
    const spec = (l, v) => ({ label: String(r[at(l)] || ""), value: String(r[at(v)] || "") });
    const specs = [ spec("spec1_label","spec1_value"), spec("spec2_label","spec2_value"), spec("spec3_label","spec3_value") ]
                  .filter(s => s.label && s.value);
    const p = {
      id: String(id), category: String(r[at("category")] || "其他"), name: String(r[at("name")] || ""),
      subtitle: String(r[at("subtitle")] || ""), price: Number(r[at("price")]) || 0, unit: String(r[at("unit")] || ""),
      image: toImageUrl(r[at("image")]), hue: String(r[at("hue")] || "green"), badge: String(r[at("badge")] || ""),
      tags: String(r[at("tags")] || "").split(",").map(s => s.trim()).filter(Boolean), specs: specs,
      soldOut: String(r[at("stock_status")] || "").trim().toLowerCase() === "sold_out",   // 已售完，待補貨（仍顯示、不能下單）
      lastCall: isTrue_(r[at("last_call")]),   // 即將完售（原「最後預購」）：只在網站上標示，不寄信（2026-10-24 起）
      drip: isTrue_(r[at(DRIP_COL)])           // 也有耳掛包
    };
    if (p.drip) p.dripPrice = DRIP_SET_PRICE;  // 一組的價格（前台顯示用；下單時後端一樣會重算）
    out.push(p);
  });
  return out;
}

/* 圖片欄位：貼 Google 雲端硬碟分享連結會自動轉成可顯示的網址；
   一般圖片網址或相對路徑（如 images/a.jpg）則原樣使用。 */
function toImageUrl(s){
  s = String(s || "").trim();
  if (!s) return "";
  var m = s.match(/drive\.google\.com\/file\/d\/([^\/]+)/) || s.match(/[?&]id=([^&]+)/);
  if (m) return "https://drive.google.com/thumbnail?id=" + m[1] + "&sz=w1000";
  return s;
}

/* ========================= 個資保護 / 防洗版 ========================= */
const normPhone_ = s => String(s || "").replace(/\D/g, "").replace(/^0+/, "");

/* 姓名遮罩：保留頭尾，中間用 ○（王小明 → 王○明、王明 → 王○） */
function maskName_(n){
  const a = Array.from(String(n || "").trim());
  if (a.length <= 1) return a.join("");
  if (a.length === 2) return a[0] + "○";
  return a[0] + "○".repeat(a.length - 2) + a[a.length - 1];
}

/* 寫進試算表的文字：限制長度，並避免開頭是 = + - @ 被試算表當成公式執行 */
function safeText_(s, max){
  s = String(s == null ? "" : s).trim().slice(0, max || 200);
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}

/* 同一個 key 在 seconds 秒內只放行一次（用 CacheService，免費）。
   刻意不用 LockService：這只是防洗版計數，極端同時請求多放行一次無妨；搶全站鎖反而會讓一般請求互相卡住。 */
function rateLimit_(key, seconds){
  const cache = CacheService.getScriptCache();
  if (cache.get(key)) return false;
  cache.put(key, "1", seconds);
  return true;
}
/* 全站總量上限：seconds 秒內最多 max 次，避免有人灌爆你的信箱與試算表（同上，不搶鎖，數字是近似值） */
function globalCap_(key, max, seconds){
  const cache = CacheService.getScriptCache();
  const n = Number(cache.get(key) || 0);
  if (n >= max) return false;
  cache.put(key, String(n + 1), seconds);
  return true;
}

/* ========================= 會員資料欄位升級：會員編號／行銷同意／來源／狀態 =========================
 * 參考會員資料庫的常見做法：
 *   ① 會員編號（M0001…）：系統產生、永遠不變。手機、Email 會換，不適合當唯一識別；訂單、客服紀錄都記會員編號。
 *   ② 行銷同意：只有「同意收新品／預購通知」的會員才會被寄行銷信；同意與取消都記錄（時間、誰操作）。
 *   ③ 來源：會員是從哪裡來的（QR 貼紙、LINE、Facebook…），用來比較各管道帶來的客人品質。
 *   ④ 狀態：正常／已刪除（依個資法刪除或匿名化後保留編號供對帳）。
 * 這些欄位第一次用到時會自動補上，並把既有會員一次補齊（見 migrateMembers_）。 */
const MEMBER_FIELDS = ["會員編號", "行銷同意", "同意時間", "來源", "狀態"];
const WEBAPP_URL = "https://script.google.com/macros/s/AKfycbyZqvkluw1OoigP2Bw_KmkqyKPzlklCWHu57MGLOULH5EVI0ctTmnw5d4WZgZU7wy-iuQ/exec";

/* 欄位名稱 → 欄號（1 起算），沒有這欄回 0 */
function memberCols_(sh){
  const head = sh.getRange(1, 1, 1, Math.max(sh.getLastColumn(), 1)).getValues()[0].map(h => String(h).trim());
  const m = {};
  MEMBER_FIELDS.concat(["更新時間"]).forEach(n => { const i = head.indexOf(n); m[n] = i > -1 ? i + 1 : 0; });
  return m;
}
function hasHeader_(sh, name){
  return sh.getRange(1, 1, 1, Math.max(sh.getLastColumn(), 1)).getValues()[0].some(h => String(h).trim() === name);
}
function nextMemberId_(sh, idCol){
  let max = 0;
  const n = sh.getLastRow() - 1;
  if (n > 0) sh.getRange(2, idCol, n, 1).getValues().forEach(r => { const m = /^M(\d+)$/.exec(String(r[0]).trim()); if (m) max = Math.max(max, Number(m[1])); });
  return "M" + ("000" + (max + 1)).slice(-Math.max(4, String(max + 1).length));
}

/* members 前 5 欄是固定的核心欄位；標題若是空白（例如 Email 欄沒寫標題）就補上，才不會被誤認成空欄 */
const MEMBER_CORE_HEADERS = ["建立時間", "姓名", "手機", "所在地區", "Email"];
function ensureCoreHeaders_(sh){
  const head = sh.getRange(1, 1, 1, Math.max(sh.getLastColumn(), MEMBER_CORE_HEADERS.length)).getValues()[0].map(h => String(h).trim());
  MEMBER_CORE_HEADERS.forEach((h, i) => { if (!head[i]) sh.getRange(1, i + 1).setValue(h); });
}

/* 修復：舊版把「會員編號」欄放到第 5 欄（Email 欄）的情形。
   ① 第 5 欄標題還原成 Email；② 編號搬到獨立的新欄（原本就是 M 開頭編號的沿用，其餘依序補）；
   ③ 第 5 欄裡的編號清掉，Email 原樣保留；④ 訂單／客服紀錄上被蓋成 Email 的會員編號，依手機／Email 換成新編號。整段都是整欄一次寫入。 */
function repairMemberIdColumn_(ss){
  const sh = ss.getSheetByName(MEMBERS_TAB);
  const lastCol = sh.getLastColumn(), n = sh.getLastRow() - 1;
  const rows = n > 0 ? sh.getRange(2, 1, n, lastCol).getValues() : [];
  const pad = k => "M" + ("000" + k).slice(-Math.max(4, String(k).length));
  let maxN = 0;
  rows.forEach(r => { const m = /^M(\d+)$/.exec(String(r[4]).trim()); if (m) maxN = Math.max(maxN, Number(m[1])); });
  const emailCol = [], idCol = [], emailToId = {}, phoneToId = {};
  rows.forEach(r => {
    const v = String(r[4] == null ? "" : r[4]).trim(), isId = /^M\d+$/.test(v), has = r[0] || r[1] || r[2];
    let id = "";
    if (isId) id = v;
    else if (has){ maxN++; id = pad(maxN); if (v) emailToId[v.toLowerCase()] = id; }
    emailCol.push([isId ? "" : (r[4] == null ? "" : r[4])]);
    idCol.push([id]);
    const k = normPhone_(r[2]);
    if (k && id) phoneToId[k] = id;
  });
  const newCol = lastCol + 1;
  sh.getRange(1, 5).setValue("Email");
  sh.getRange(1, newCol).setValue("會員編號");
  if (n > 0){
    sh.getRange(2, 5, n, 1).setValues(emailCol);
    sh.getRange(2, newCol, n, 1).setValues(idCol);
  }
  // 訂單：會員編號不是 M 開頭的（被蓋成 Email 或空白），依手機重蓋
  const osh = ss.getSheetByName(ORDERS_TAB);
  if (osh && osh.getLastRow() > 1){
    const orows = osh.getDataRange().getValues();
    const oh = orows[0].map(h => String(h).trim());
    const pI = oh.indexOf("手機"), iI = oh.indexOf("會員編號");
    if (pI > -1 && iI > -1){
      let changed = false;
      const col = orows.slice(1).map(r => {
        const cur = String(r[iI] || "").trim();
        if (/^M\d+$/.test(cur)) return [cur];
        const id = phoneToId[normPhone_(r[pI])] || "";
        if (id !== cur) changed = true;
        return [id];
      });
      if (changed) osh.getRange(2, iI + 1, col.length, 1).setValues(col);
    }
  }
  // 客服紀錄：會員編號欄若記成了 Email，換成新編號
  const nsh = ss.getSheetByName(NOTES_TAB);
  if (nsh && nsh.getLastRow() > 1){
    const nrows = nsh.getRange(2, 2, nsh.getLastRow() - 1, 1).getValues();
    let changed = false;
    const col = nrows.map(r => { const v = String(r[0] || "").trim(); const id = emailToId[v.toLowerCase()]; if (id){ changed = true; return [id]; } return [r[0]]; });
    if (changed) nsh.getRange(2, 2, col.length, 1).setValues(col);
  }
  logChange_(ss, "", "會員編號欄位修復", "", "已把會員編號從 Email 欄移到獨立欄位，Email 原樣保留", "系統", "舊版欄位位置有誤");
}

/* 確保欄位齊全；缺的就補、既有會員一次補齊。locked=true 表示呼叫端已經在鎖裡（Apps Script 的鎖不能巢狀）。
   回傳欄位對照表。 */
function ensureMemberSchema_(ss, locked){
  const sh = ss.getSheetByName(MEMBERS_TAB);
  if (!sh) return null;
  const orders = ss.getSheetByName(ORDERS_TAB);
  let cols = memberCols_(sh);
  const coreOk = sh.getRange(1, 1, 1, Math.max(sh.getLastColumn(), 5)).getValues()[0].slice(0, 5).every(h => String(h).trim());
  const misplaced = cols["會員編號"] === 5;   // 舊版錯誤：編號欄被放到 Email 欄
  if (coreOk && !misplaced && MEMBER_FIELDS.every(n => cols[n]) && (!orders || hasHeader_(orders, "會員編號"))) return cols;
  const lock = locked ? null : LockService.getScriptLock();
  if (lock) lock.waitLock(20000);
  try{
    if (misplaced) repairMemberIdColumn_(ss);
    ensureCoreHeaders_(sh);
    MEMBER_FIELDS.forEach(n => ensureCol_(sh, n));
    if (orders) ensureCol_(orders, "會員編號");
    cols = memberCols_(sh);
    migrateMembers_(ss, sh, cols);
    if (orders) stampOrderIds_(ss);
  } finally { if (lock) lock.releaseLock(); }
  return memberCols_(sh);
}

/* 既有會員補齊：編號、狀態；行銷同意——加入表單當初就寫明「填 Email＝想收新品上架通知」，所以有有效 Email 的視為已同意。
   整欄一次寫入（setValues），不逐格呼叫：資料再多也只要幾次試算表操作，不會長時間佔著鎖。 */
function migrateMembers_(ss, sh, cols){
  if (sh.getLastRow() < 2) return;
  const n = sh.getLastRow() - 1;
  const rows = sh.getRange(2, 1, n, sh.getLastColumn()).getValues();
  const idI = cols["會員編號"] - 1, stI = cols["狀態"] - 1, cI = cols["行銷同意"] - 1, tI = cols["同意時間"] - 1;
  let nextN = 0;
  rows.forEach(r => { const m = /^M(\d+)$/.exec(String(r[idI] || "").trim()); if (m) nextN = Math.max(nextN, Number(m[1])); });
  let granted = 0;
  rows.forEach(r => {
    if (!r[0] && !r[1] && !r[2]) return;   // 空列
    if (!String(r[idI] || "").trim()){ nextN++; r[idI] = "M" + ("000" + nextN).slice(-Math.max(4, String(nextN).length)); }
    if (!String(r[stI] || "").trim()) r[stI] = "正常";
    if (r[cI] === "" || r[cI] == null){
      const ok = EMAIL_RE.test(String(r[4] || "").trim());
      r[cI] = ok;
      if (ok){ r[tI] = r[0] || new Date(); granted++; }
    }
  });
  [idI, stI, cI, tI].forEach(ci => sh.getRange(2, ci + 1, n, 1).setValues(rows.map(r => [r[ci]])));
  if (granted) logChange_(ss, "", "行銷同意", "", "既有 " + granted + " 位會員自動補登為同意", "系統", "加入表單註明填 Email 即同意收新品通知；會員可隨時取消");
}

/* 把訂單補上會員編號（依手機對應）；之後新訂單會自己帶。整欄一次寫入。 */
function stampOrderIds_(ss){
  const msh = ss.getSheetByName(MEMBERS_TAB), osh = ss.getSheetByName(ORDERS_TAB);
  if (!msh || !osh || osh.getLastRow() < 2) return;
  const cols = memberCols_(msh);
  const idByKey = {};
  msh.getDataRange().getValues().slice(1).forEach(r => { const k = normPhone_(r[2]); const id = String(r[cols["會員編號"] - 1] || ""); if (k && id) idByKey[k] = id; });
  const rows = osh.getDataRange().getValues();
  const head = rows[0].map(h => String(h).trim());
  const pI = head.indexOf("手機"), idI = head.indexOf("會員編號");
  if (pI < 0 || idI < 0) return;
  let changed = false;
  const col = [];
  for (let i = 1; i < rows.length; i++){
    const cur = String(rows[i][idI] || "").trim();
    const id = cur || idByKey[normPhone_(rows[i][pI])] || "";
    if (id && !cur) changed = true;
    col.push([id || rows[i][idI] || ""]);
  }
  if (changed) osh.getRange(2, idI + 1, col.length, 1).setValues(col);
}

/* 資料健檢（只讀不寫）：找出重複的手機、格式不對的手機、沒有手機的會員。
   手機是登入帳號，重複會讓兩個人互相看到對方的資料，格式不對則查不到購買紀錄。 */
function memberWarnings_(ss){
  const sh = ss.getSheetByName(MEMBERS_TAB);
  if (!sh || sh.getLastRow() < 2) return [];
  const rows = sh.getDataRange().getValues();
  const head = rows[0].map(h => String(h).trim());
  const ix = n => head.indexOf(n);
  const out = [], seen = {};
  for (let i = 1; i < rows.length; i++){
    const r = rows[i];
    if (!r[0] && !r[1] && !r[2]) continue;
    if (ix("狀態") > -1 && String(r[ix("狀態")]).trim() === "已刪除") continue;
    const idv = ix("會員編號") > -1 ? String(r[ix("會員編號")] || "") : "";
    const label = String(r[1] || "(沒有姓名)") + (/^M\d+$/.test(idv) ? "（" + idv + "）" : "");
    const key = normPhone_(r[2]);
    if (!key){ out.push({ type:"no_phone", text: label + " 沒有手機號碼" }); continue; }
    if (key.length < 8 || key.length > 12) out.push({ type:"bad_phone", text: label + " 的手機「" + r[2] + "」格式不正確（需 8～12 碼，不含開頭的 0）" });
    (seen[key] = seen[key] || []).push(label);
  }
  Object.keys(seen).forEach(k => { if (seen[k].length > 1) out.push({ type:"dup_phone", text: "手機重複：" + seen[k].join("、") + " 用了同一個號碼（請改成不同的手機）" }); });
  return out;
}

/* 結構健檢（只讀不寫），回傳文字清單；給 repairMembers 與除錯用 */
function diagnoseMembers_(ss){
  const out = [];
  const sh = ss.getSheetByName(MEMBERS_TAB);
  if (!sh){ out.push("找不到 members 分頁"); return out; }
  const head = sh.getRange(1, 1, 1, Math.max(sh.getLastColumn(), 1)).getValues()[0].map(h => String(h).trim());
  out.push("members 標題列：" + head.join(" | "));
  if (head[4] === "會員編號") out.push("⚠ 第 5 欄（原本放 Email）的標題是「會員編號」：舊版把編號寫進了 Email 欄，需要修復");
  const idI = head.indexOf("會員編號");
  if (idI > -1 && sh.getLastRow() > 1){
    const vals = sh.getRange(2, idI + 1, sh.getLastRow() - 1, 1).getValues().map(r => String(r[0] || "").trim()).filter(Boolean);
    const bad = vals.filter(v => !/^M\d+$/.test(v)).length;
    out.push("會員編號欄共 " + vals.length + " 筆，其中 " + bad + " 筆不是 M 開頭的編號" + (bad ? "（多半是 Email 被蓋掉）" : ""));
  }
  const osh = ss.getSheetByName(ORDERS_TAB);
  if (osh && osh.getLastRow() > 1){
    const oh = osh.getRange(1, 1, 1, Math.max(osh.getLastColumn(), 1)).getValues()[0].map(h => String(h).trim());
    const oi = oh.indexOf("會員編號");
    if (oi < 0) out.push("orders 還沒有會員編號欄");
    else {
      const bad = osh.getRange(2, oi + 1, osh.getLastRow() - 1, 1).getValues().map(r => String(r[0] || "").trim()).filter(v => v && !/^M\d+$/.test(v)).length;
      out.push("orders 會員編號欄：" + bad + " 筆不是 M 開頭的編號" + (bad ? "（需要修復）" : "，正常"));
    }
  }
  memberWarnings_(ss).forEach(w => out.push("⚠ " + w.text));
  return out;
}

/* 手動執行（Apps Script 編輯器上方選 repairMembers → 按「執行」）：檢查並修復會員欄位，
   結果寫在下方「執行記錄」。可重複執行，已經正常的資料不會被動到。 */
function repairMembers(){
  const ss = SpreadsheetApp.openById(SHEET_ID);
  const before = diagnoseMembers_(ss);
  Logger.log("===== 修復前 =====\n" + before.join("\n"));
  ensureMemberSchema_(ss, false);
  const after = diagnoseMembers_(ss);
  Logger.log("===== 修復後 =====\n" + after.join("\n"));
  return after.join("\n");
}

/* 手動執行一次也可以（Apps Script 選 setupMemberFields → 執行）：補齊欄位、編號、同意紀錄 */
function setupMemberFields(){ ensureMemberSchema_(SpreadsheetApp.openById(SHEET_ID), false); }

/* ----- 取消訂閱（信件裡的連結）----- */
function unsubUrl_(key){ return WEBAPP_URL + "?action=unsub&k=" + key + "&s=" + hmac_("unsub." + key); }
function htmlPage_(title, msg){
  return HtmlService.createHtmlOutput(
    '<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + title + '</title></head>' +
    '<body style="font-family:sans-serif;max-width:460px;margin:12vh auto;padding:0 20px;color:#233a2e;line-height:1.8"><h2>' + title + '</h2><p>' + msg + '</p>' +
    '<p style="color:#777;font-size:14px">— 翔天然，翔自在</p></body></html>');
}
function unsubscribe_(p){
  const key = String(p.k || "");
  if (!/^\d{8,12}$/.test(key) || !safeEq_(hmac_("unsub." + key), String(p.s || ""))) return htmlPage_("連結無效", "這個取消訂閱連結已失效，請到網站「會員中心」自行修改，或用 LINE 聯絡我們。");
  const ss = SpreadsheetApp.openById(SHEET_ID);
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try{
    const cols = ensureMemberSchema_(ss, true);
    const sh = ss.getSheetByName(MEMBERS_TAB);
    const row = findMemberRow_(sh, key);
    if (!row) return htmlPage_("已完成", "我們不會再寄行銷通知給這個帳號。");
    if (isTrue_(sh.getRange(row, cols["行銷同意"]).getValue())){
      sh.getRange(row, cols["行銷同意"]).setValue(false);
      sh.getRange(row, cols["同意時間"]).setValue("");
      logChange_(ss, String(sh.getRange(row, 3).getValue()), "行銷同意", "同意", "不同意", "會員本人", "信件內的取消訂閱連結");
    }
  } finally { lock.releaseLock(); }
  return htmlPage_("已取消訂閱", "之後不會再寄新品上架、預購這類行銷通知給你。訂單與驗證碼等必要通知不受影響。<br>若是誤按，可到網站「會員中心」重新開啟。");
}

/* 內部用：用手機找會員，回傳完整資料（不會直接給前台）。已刪除的會員視為不存在。 */
function lookupMember_(ss, phone){
  const sh = ss.getSheetByName(MEMBERS_TAB);
  const key = normPhone_(phone);
  if (!sh || !key) return null;
  const rows = sh.getDataRange().getValues();
  if (rows.length < 2) return null;
  const head = rows[0].map(h => String(h).trim());
  const idI = head.indexOf("會員編號"), cI = head.indexOf("行銷同意"), sI = head.indexOf("狀態");
  for (let i = 1; i < rows.length; i++){
    if (normPhone_(rows[i][2]) !== key) continue;
    if (sI > -1 && String(rows[i][sI]).trim() === "已刪除") return null;
    return { name:String(rows[i][1] || ""), city:String(rows[i][3] || ""), email:String(rows[i][4] || ""),
             id: idI > -1 ? String(rows[i][idI] || "") : "", consent: cI > -1 && isTrue_(rows[i][cI]) };
  }
  return null;
}

/* 登入：只回傳「是不是會員」。2026-10-17 起不再回傳遮罩姓名（例如「王○明」也會洩漏姓氏），
   姓名要等會員用驗證碼驗證後，由 member_profile 回給本人。不回傳地址、Email，也不回傳資料庫裡存的手機。
   限速：同一支手機 10 分鐘最多 6 次、全站 10 分鐘最多 150 次，避免被拿來大量比對誰是會員。 */
function findMember(phone){
  const key = normPhone_(phone);
  if (key.length < 8 || key.length > 12) return { found:false };
  if (!globalCap_("lgp_" + key, 6, 600)) return { found:false, error:"rate_limited" };
  if (!globalCap_("lg_all", 150, 600)) return { found:false, error:"busy" };
  const m = lookupMember_(SpreadsheetApp.openById(SHEET_ID), phone);
  if (!m) return { found:false };
  return { found:true, phone:String(phone || "").slice(0, 20), city:"", email:"" };
}


/* ========================= 寫入 ========================= */
function doPost(e){
  try{
    const d = JSON.parse(e.postData.contents);
    if (d.action === "member_login"){ const r = findMember(d.phone); r.ok = !r.error; return json(r); }   // 登入改走 POST，手機不放網址
    if (d.action === "join")  return json(addMember(d));
    if (d.action === "order") return json(addOrder(d));
    if (d.action === "nianhuo_order") return json(addNianhuoOrder(d));   // 年菜訂購（D-052）
    if (d.action === "review") return json(addReview(d));
    if (d.action === "review_claim") return json(claimReviews(d));
    if (d.action === "restock_interest") return json(addRestockInterest(d));
    if (d.action === "visit_src") return json(addVisitSrc_(d));
    if (d.action === "member_code_request") return json(requestCode(d));
    if (d.action === "member_code_verify")  return json(verifyCode(d));
    if (d.action === "member_orders")       return json(memberOrders(d));
    if (d.action === "member_stats")        return json(memberStats(d));
    if (d.action === "member_reviews")      return json(memberReviews(d));
    if (d.action === "member_profile")      return json(memberProfile(d));
    if (d.action === "member_update")       return json(memberUpdate(d));
    if (String(d.action || "").indexOf("admin_") === 0) return json(adminHandle(d));
    return json({ ok:false, error:"unknown action" });
  }catch(err){
    return json({ ok:false, error:String(err) });
  }
}

function addMember(d){
  const key = normPhone_(d.phone);
  const name = safeText_(d.name, 40);
  if (key.length < 8 || key.length > 12 || !name) return { ok:false, error:"bad input" };
  if (!rateLimit_("join_" + key, 60)) return { ok:false, error:"rate_limited" };
  if (!globalCap_("join_all", 30, 600)) return { ok:false, error:"busy" };
  const ss = SpreadsheetApp.openById(SHEET_ID);
  const email = safeText_(d.email, 80);
  const consent = isTrue_(d.consent) && EMAIL_RE.test(email);   // 行銷同意：要有有效 Email 才有意義
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try{
    if (lookupMember_(ss, d.phone)) return { ok:true, existed:true };   // 已是會員：不重複新增，也不讓別人覆蓋他的資料
    const cols = ensureMemberSchema_(ss, true);
    const sh = ss.getSheetByName(MEMBERS_TAB);
    sh.appendRow([ new Date(), name, "", safeText_(d.city, 60), email ]);
    const row = sh.getLastRow();
    setTextCell(sh, row, 3, String(d.phone).slice(0, 20));
    sh.getRange(row, cols["會員編號"]).setValue(nextMemberId_(sh, cols["會員編號"]));
    sh.getRange(row, cols["行銷同意"]).setValue(consent);
    if (consent) sh.getRange(row, cols["同意時間"]).setValue(new Date());
    sh.getRange(row, cols["來源"]).setValue(safeText_(d.source, 30));
    sh.getRange(row, cols["狀態"]).setValue("正常");
    if (consent) logChange_(ss, String(d.phone).slice(0, 20), "行銷同意", "", "同意", "會員本人", "加入會員時勾選");
  } finally { lock.releaseLock(); }
  return { ok:true, token:signToken_(key) };   // 帳號是他剛建立的，直接給憑證，加入後馬上能看自己的資料
}

/* ----- 訂單編號（2026-10-17）：O + 下單日期 + 當天流水號，例如 O20261017-001 -----
   寫在 orders 分頁最右邊的「訂單編號」欄（第一次用到會自動補標題，不動既有欄位與資料）。
   既有訂單請在 Apps Script 執行一次 backfillOrderIds() 補編號。 */
const ORDER_ID_COL = "訂單編號";
function orderIdPrefix_(date){ return "O" + Utilities.formatDate(date || new Date(), "Asia/Taipei", "yyyyMMdd") + "-"; }
function nextOrderId_(sh, idCol, date){
  const prefix = orderIdPrefix_(date);
  let max = 0;
  const n = sh.getLastRow() - 1;
  if (n > 0) sh.getRange(2, idCol, n, 1).getValues().forEach(r => {
    const v = String(r[0] || "");
    if (v.indexOf(prefix) === 0){ const k = Number(v.slice(prefix.length)); if (k > max) max = k; }
  });
  return prefix + ("00" + (max + 1)).slice(-Math.max(3, String(max + 1).length));
}
/* 依訂單編號找列號（找不到回 0） */
function findOrderRow_(sh, orderId){
  orderId = String(orderId || "").trim();
  if (!orderId || sh.getLastRow() < 2) return 0;
  const head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(h => String(h).trim());
  const c = head.indexOf(ORDER_ID_COL);
  if (c < 0) return 0;
  const vals = sh.getRange(2, c + 1, sh.getLastRow() - 1, 1).getValues();
  for (let i = 0; i < vals.length; i++) if (String(vals[i][0]).trim() === orderId) return i + 2;
  return 0;
}

/* 商品價格表（只算上架中的商品）：{ byId:{id:{name,price,drip}}, byName:{name:{id,price}} } */
function priceTable_(){
  const byId = {}, byName = {};
  getProducts().forEach(p => { if (p.soldOut) return; byId[p.id] = { name:p.name, price:p.price, drip:p.drip }; byName[p.name] = { id:p.id, price:p.price }; });   // 已售完（stock_status=sold_out）不能下單（耳掛也一樣）
  return { byId:byId, byName:byName };
}
/* 依 products 分頁的單價重算訂單：
   新版前台送 lines:[{id, qty}]；舊版前台只送文字「名稱 x數量、…」，就照名稱對。
   耳掛是 {id, qty, kind:"drip"}，qty＝組數，一組固定 DRIP_SET_PRICE 元；該品項沒勾 drip 就拒收。
   任何一項對不到上架中的商品（已下架、改名、亂填）就整張拒收，避免被改價或下到不存在的商品。
   回傳 { ok, items（後端重組的訂購內容）, total, bags（半磅包數）, dripSets（耳掛組數） } 或 { ok:false, error } */
function priceOrder_(d){
  const t = priceTable_();
  const lines = [];
  if (Array.isArray(d.lines) && d.lines.length){
    for (let i = 0; i < d.lines.length && i < 50; i++){
      const l = d.lines[i] || {}, p = t.byId[String(l.id || "")];
      const qty = Math.floor(Number(l.qty));
      const drip = l.kind === "drip";
      if (!p || (drip && !p.drip)) return { ok:false, error:"product_unavailable" };
      if (!(qty >= 1 && qty <= 100)) return { ok:false, error:"bad order" };
      lines.push(drip ? { name:DRIP_NAME_PREFIX + p.name, price:DRIP_SET_PRICE, qty:qty, drip:true } : { name:p.name, price:p.price, qty:qty });
    }
  } else {
    const parsed = parseItems_(d.items);
    const names = Object.keys(parsed);
    if (!names.length) return { ok:false, error:"bad order" };
    for (let i = 0; i < names.length; i++){
      const p = t.byName[names[i]], qty = parsed[names[i]];
      if (!p) return { ok:false, error:"product_unavailable" };
      if (!(qty >= 1 && qty <= 100)) return { ok:false, error:"bad order" };
      lines.push({ name:names[i], price:p.price, qty:qty });
    }
  }
  // 同一商品出現兩次就合併（半磅與耳掛名稱不同，不會合在一起）
  const merged = {}, order = [];
  lines.forEach(l => { if (!merged[l.name]){ merged[l.name] = { name:l.name, price:l.price, qty:0, drip:!!l.drip }; order.push(l.name); } merged[l.name].qty += l.qty; });
  const list = order.map(n => merged[n]);
  const total = list.reduce((s, l) => s + l.price * l.qty, 0);
  const bags = list.reduce((s, l) => s + (l.drip ? 0 : l.qty), 0);
  const dripSets = list.reduce((s, l) => s + (l.drip ? l.qty : 0), 0);
  if (!(total > 0) || total > 1000000) return { ok:false, error:"bad order" };
  return { ok:true, items:safeText_(list.map(l => l.name + " x" + l.qty + (l.drip ? "組" : "")).join("、"), 500), total:total,
           bags:Math.min(1000, bags), dripSets:Math.min(1000, dripSets) };
}

function addOrder(d){
  const key = normPhone_(d.phone);
  if (key.length < 8 || key.length > 12) return { ok:false, error:"bad phone" };
  const clientTotal = Number(d.total) || 0;
  if (!rateLimit_("ord_" + key, 60)) return { ok:false, error:"rate_limited" };   // 同一支手機一分鐘只能下一張
  if (!globalCap_("ord_all", 20, 600)) return { ok:false, error:"busy" };          // 全站 10 分鐘最多 20 張
  const priced = priceOrder_(d);   // 金額一律由後端依 products 單價重算，前端送的 total 只拿來比對
  if (!priced.ok) return priced;
  // 點數折抵（D-047）：前端送 redeemPoints（10 的倍數），後端自己核對點數夠不夠、折抵有沒有超過訂單金額
  const redeemUnits = Math.max(0, Math.min(1000, Math.floor((Number(d.redeemPoints) || 0) / REDEEM_POINTS)));
  const usedPts = redeemUnits * REDEEM_POINTS;
  const discount = redeemUnits * REDEEM_VALUE;
  // 點數相關被擋下來的不算「下過一張單」，客人重新選好折抵可以馬上再送（不用等一分鐘）
  const redeemReject_ = r => { try{ CacheService.getScriptCache().remove("ord_" + key); }catch(e){} return r; };
  if (discount > priced.total) return redeemReject_({ ok:false, error:"redeem_too_much" });
  const finalTotal = priced.total - discount;

  const ss = SpreadsheetApp.openById(SHEET_ID);
  ensureMemberSchema_(ss, false);   // 自己會視需要上鎖，所以放在下面的鎖之外
  // 會員的姓名／地區以試算表為準（前台不持有完整個資）；查不到才用前台送來的
  const m = lookupMember_(ss, d.phone);
  const name = m ? m.name : safeText_(d.name, 40);
  const city = m ? m.city : safeText_(d.city, 60);
  const phoneText = String(d.phone).slice(0, 20);
  const now = new Date();
  let orderId = "";
  const lock = LockService.getScriptLock();
  try{ lock.waitLock(15000); }catch(err){ return { ok:false, error:"busy" }; }
  try{
    // 整列一次寫入（不再 appendRow 之後才用 getLastRow 回填，兩張單同時進來也不會填錯列）
    const sh = ss.getSheetByName(ORDERS_TAB);
    const idCol = ensureCol_(sh, ORDER_ID_COL).col;
    const memCol = ensureCol_(sh, "會員編號").col;
    const dripCol = ensureCol_(sh, DRIP_ORDER_COL).col;
    const grossCol = ensureCol_(sh, ORDER_GROSS_COL).col;
    const redeemCol = ensureCol_(sh, ORDER_REDEEM_COL).col;
    const redeemPtsCol = ensureCol_(sh, ORDER_REDEEM_PTS_COL).col;
    const redeemDoneCol = ensureCol_(sh, ORDER_REDEEM_DONE_COL).col;
    // 點數要在鎖裡面核對＋扣除，兩張單同時進來才不會用掉同一批點數
    if (usedPts){
      const have = readPoints(phoneText).points;
      if (have < usedPts) return redeemReject_({ ok:false, error:"points_insufficient", points:have });
    }
    orderId = nextOrderId_(sh, idCol, now);
    const width = sh.getLastColumn();
    const row = new Array(width).fill("");
    // 欄位：建立時間/姓名/手機/所在地區/訂購內容/金額/狀態/包數/已加點（＋最右邊的會員編號、訂單編號、耳掛組數、商品金額、點數折抵…）
    // 點數不在下單時加；你把「狀態」改成「已完成」時才會自動加（見 onEdit）。折抵用的點數則是下單當下就扣（D-047）
    [now, name, phoneText, city, priced.items, finalTotal, "待處理", priced.bags, 0].forEach((v, i) => { row[i] = v; });
    row[memCol - 1] = m && m.id ? m.id : "";   // 訂單記會員編號，換手機也對得上
    row[idCol - 1] = orderId;
    row[dripCol - 1] = priced.dripSets;
    row[grossCol - 1] = priced.total;
    row[redeemCol - 1] = discount;
    row[redeemPtsCol - 1] = usedPts;
    row[redeemDoneCol - 1] = usedPts;
    const r = sh.getLastRow() + 1;
    sh.getRange(r, 3).setNumberFormat("@");   // 手機存成文字，開頭的 0 才不會被吃掉
    sh.getRange(r, 1, 1, width).setValues([row]);
    if (usedPts) pointsAdjust(ss, phoneText, -usedPts, { reason:"結帳折抵 NT$ " + discount, orderId:orderId, by:"會員本人" });
  } finally { lock.releaseLock(); }
  const diff = clientTotal && clientTotal !== finalTotal;
  if (diff) adminLog_(ss, "訂單金額差異", "前端 " + clientTotal + "／後端依價格表 " + finalTotal + "（以後端為準）", orderId);
  notifyOrder({ orderId:orderId, name:name, phone:phoneText, city:city, items:priced.items, total:finalTotal, gross:priced.total, discount:discount, usedPts:usedPts, dripSets:priced.dripSets,
                note: diff ? "網頁送來的金額是 NT$ " + clientTotal + "，已依商品價格表改為 NT$ " + finalTotal + "（可能是客人的網頁價格還沒更新）" : "" });   // 寄 Email 通知
  return { ok:true, orderId:orderId, total:finalTotal, gross:priced.total, discount:discount, usedPoints:usedPts, items:priced.items };
}

/* 手動執行一次（Apps Script 選 backfillOrderIds → 執行）：幫還沒有訂單編號的既有訂單補上編號。
   依「建立時間」的日期編號，接在當天已有的流水號後面；已有編號的不會動。可重複執行。 */
function backfillOrderIds(){
  const ss = SpreadsheetApp.openById(SHEET_ID);
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  let n = 0;
  try{
    const sh = ss.getSheetByName(ORDERS_TAB);
    if (!sh || sh.getLastRow() < 2){ Logger.log("orders 沒有資料"); return 0; }
    const idCol = ensureCol_(sh, ORDER_ID_COL).col;
    const rows = sh.getDataRange().getValues();
    const head = rows[0].map(h => String(h).trim());
    const tI = head.indexOf("建立時間"), iI = head.indexOf("訂購內容"), aI = head.indexOf("金額");
    const max = {};
    rows.slice(1).forEach(r => {
      const v = String(r[idCol - 1] || "");
      const m = /^(O\d{8}-)(\d+)$/.exec(v);
      if (m) max[m[1]] = Math.max(max[m[1]] || 0, Number(m[2]));
    });
    const col = rows.slice(1).map(r => {
      const cur = String(r[idCol - 1] || "").trim();
      if (cur) return [cur];
      if (!r[iI] && !r[aI]) return [""];   // 空列
      const dt = r[tI] ? new Date(r[tI]) : new Date();
      const prefix = orderIdPrefix_(isNaN(dt) ? new Date() : dt);
      const k = (max[prefix] || 0) + 1;
      max[prefix] = k;
      n++;
      return [prefix + ("00" + k).slice(-Math.max(3, String(k).length))];
    });
    if (n) sh.getRange(2, idCol, col.length, 1).setValues(col);
  } finally { lock.releaseLock(); }
  adminLog_(ss, "補訂單編號", "補了 " + n + " 筆", "");
  Logger.log("已補 " + n + " 筆訂單編號");
  return n;
}

/* ========================= 會員驗證 / 個人資料（會員中心） =========================
 * 為什麼要驗證：登入只靠手機號碼，任何人知道別人的手機就能「登入」。
 * 所以「看購買紀錄、改資料」這類個資功能，要多過一關：
 *   ① Email 驗證碼：寄 6 碼到會員登記的 Email（10 分鐘內有效）；
 *   ② 店家發碼：沒有 Email 或收不到時，由你在管理後台「會員」按「產生驗證碼」，用 LINE／電話給會員（6 小時內有效）。
 * 驗證通過後發一張「簽章憑證」（30 天），之後查看／修改資料都要帶這張憑證。 */
const SESSION_DAYS = 30;
const MEMBER_LOG_TAB = "member_log";
const EMAIL_RE = /^[A-Za-z0-9][A-Za-z0-9._%+\-]*@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}$/;

function secret_(){
  const props = PropertiesService.getScriptProperties();
  let s = props.getProperty("SESSION_SECRET");
  if (!s){ s = Utilities.getUuid() + Utilities.getUuid(); props.setProperty("SESSION_SECRET", s); }
  return s;
}
function hmac_(text){ return Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(text, secret_())); }
function safeEq_(a, b){
  a = String(a); b = String(b);
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
function signToken_(key){
  const payload = key + "." + (Math.floor(Date.now() / 1000) + SESSION_DAYS * 86400);
  return payload + "." + hmac_(payload);
}
/* 憑證有效就回傳手機（去 0 後的比對用 key），否則 null */
function verifyToken_(token){
  const p = String(token || "").split(".");
  if (p.length !== 3 || !/^\d+$/.test(p[0]) || !/^\d+$/.test(p[1])) return null;
  if (!safeEq_(hmac_(p[0] + "." + p[1]), p[2])) return null;
  if (Number(p[1]) < Date.now() / 1000) return null;
  return p[0];
}

function newCode_(){ return ("00000" + (parseInt(Utilities.getUuid().replace(/-/g, "").slice(0, 8), 16) % 1000000)).slice(-6); }
function otpHash_(key, code){
  return Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, code + ":" + key + ":" + secret_()));
}
function storeCode_(key, code, ttl){
  const c = CacheService.getScriptCache();
  c.put("otp_" + key, otpHash_(key, code), ttl);
  c.remove("otpn_" + key);
}

function findMemberRow_(sh, key){
  if (!sh || !key) return 0;
  const rows = sh.getDataRange().getValues();
  for (let i = 1; i < rows.length; i++) if (normPhone_(rows[i][2]) === key) return i + 1;
  return 0;
}

/* 寄驗證碼：一律回成功，不透露這支手機是不是會員、有沒有 Email */
function requestCode(d){
  const key = normPhone_(d.phone);
  if (key.length < 8 || key.length > 12) return { ok:false, error:"bad phone" };
  if (!rateLimit_("otpreq_" + key, 60)) return { ok:false, error:"rate_limited" };
  if (!globalCap_("otph_" + key, 5, 3600)) return { ok:false, error:"rate_limited" };   // 同一支手機每小時最多 5 次
  if (!globalCap_("otp_all", 40, 600)) return { ok:false, error:"busy" };               // 全站 10 分鐘最多 40 封
  const m = lookupMember_(SpreadsheetApp.openById(SHEET_ID), d.phone);
  if (m && EMAIL_RE.test(m.email)){
    const code = newCode_();
    storeCode_(key, code, 600);
    try{
      sendBrandMail_({ to:m.email, subject:"【翔天然】您的會員驗證碼 " + code, name:m.name,
        intro:["謝謝您使用翔天然會員中心。這是您這次的驗證碼："],
        box:{ title:"會員驗證碼", big:code },
        after:["驗證碼 10 分鐘內有效，輸入後就能查看購買紀錄、修改會員資料。",
               "如果這不是您本人的操作，請直接忽略這封信，您的資料不會有任何變動。為了您的帳號安全，請不要把驗證碼告訴任何人，翔天然也不會主動向您索取。"],
        note:"這是會員驗證的系統通知，依您的操作自動寄出。" });
    }catch(err){ /* 寄信失敗：會員會收不到，可改走店家發碼 */ }
  }
  return { ok:true };
}

function verifyCode(d){
  const key = normPhone_(d.phone);
  const code = String(d.code || "").replace(/\D/g, "");
  if (key.length < 8 || key.length > 12 || code.length !== 6) return { ok:false, error:"bad_code" };
  const lock = LockService.getScriptLock();
  try{ lock.waitLock(5000); }catch(err){ return { ok:false, error:"busy" }; }
  try{
    const c = CacheService.getScriptCache();
    const n = Number(c.get("otpn_" + key) || 0);
    if (n >= 5){ c.remove("otp_" + key); return { ok:false, error:"too_many" }; }
    const h = c.get("otp_" + key);
    if (!h || !safeEq_(h, otpHash_(key, code))){ c.put("otpn_" + key, String(n + 1), 600); return { ok:false, error:"bad_code" }; }
    c.remove("otp_" + key); c.remove("otpn_" + key);
  } finally { lock.releaseLock(); }
  if (!lookupMember_(SpreadsheetApp.openById(SHEET_ID), d.phone)) return { ok:false, error:"bad_code" };
  return { ok:true, token:signToken_(key) };
}

/* 讀全部訂單（姓名／手機／內容／金額／狀態…），依手機 key 比對用 */
function readOrders_(ss){
  const sh = ss.getSheetByName(ORDERS_TAB);
  if (!sh || sh.getLastRow() < 2) return [];
  const rows = sh.getDataRange().getValues();
  const head = rows[0].map(h => String(h).trim());
  const at = n => head.indexOf(n);
  const out = [];
  for (let i = 1; i < rows.length; i++){
    const r = rows[i];
    if (!r[at("訂購內容")] && !r[at("金額")]) continue;
    out.push({
      orderId: at(ORDER_ID_COL) > -1 ? String(r[at(ORDER_ID_COL)] || "") : "",
      key: normPhone_(r[at("手機")]),
      time: r[at("建立時間")] ? new Date(r[at("建立時間")]) : null,
      items: String(r[at("訂購內容")] || ""),
      total: Number(r[at("金額")]) || 0,
      status: String(r[at("狀態")] || "待處理"),
      bags: Number(r[at("包數")]) || 0,
      dripSets: orderDripSets_(r[at(DRIP_ORDER_COL)], r[at("訂購內容")]),
      discount: at(ORDER_REDEEM_COL) > -1 ? Number(r[at(ORDER_REDEEM_COL)]) || 0 : 0,
      usedPoints: at(ORDER_REDEEM_PTS_COL) > -1 ? Number(r[at(ORDER_REDEEM_PTS_COL)]) || 0 : 0
    });
  }
  return out;
}
// 會員看得到點數折抵（自己用的），看不到後台的調整原因
const orderView_ = o => ({ orderId: o.orderId || "", time: o.time ? o.time.toISOString() : "", items: o.items, total: o.total, status: o.status, bags: o.bags, dripSets: o.dripSets, discount: o.discount || 0, usedPoints: o.usedPoints || 0 });

/* 查看用的手機 key（CR-20261018-02，董事會決定恢復原本設計）：看自己的購買紀錄、點數、評分「不用驗證」，只憑手機登入；
   有帶有效憑證就以憑證裡的手機為準。只有「修改會員資料」（member_update）和「更新已評過的評分」才需要憑證。
   已知取捨：知道別人手機的人可以看到他的訂購品項、金額、點數、評分（不含姓名、地址、Email）；已加全站與單號限速。 */
function viewerKey_(d){
  const k = verifyToken_(d.token);
  if (k) return k;
  const p = normPhone_(d.phone);
  return (p.length >= 8 && p.length <= 12) ? p : null;
}

/* （2026-10-17 舊說明，已被 CR-20261018-02 取代）看自己的購買紀錄：曾經需要憑證（Email 驗證碼／店家發碼驗證後取得）。
   以前只要知道手機就能看別人的購買紀錄，現在沒有有效憑證一律回 auth_required，不透露任何訂單內容。
   手機以憑證裡的為準，前端送來的 phone 不採用。只回傳訂單內容，不含姓名／地址／Email。 */
function memberOrders(d){
  const key = viewerKey_(d);
  if (!key) return { ok:false, error:"bad phone" };
  if (!rateLimit_("mo_" + key, 3)) return { ok:false, error:"rate_limited" };
  if (!globalCap_("mo_all", 120, 600)) return { ok:false, error:"busy" };
  const ss = SpreadsheetApp.openById(SHEET_ID);
  if (!lookupMember_(ss, key)) return { ok:true, orders:[] };
  const orders = readOrders_(ss).filter(o => o.key === key).sort((a, b) => (b.time || 0) - (a.time || 0)).slice(0, 100).map(orderView_);
  return { ok:true, orders:orders };
}

/* 點數／抽獎券：
   有有效憑證 → 完整資料（點數、效期、抽獎券、評過哪些豆子）；
   沒有憑證   → 只回點數與效期（最少資訊），並標 needAuth:true，前端據此提示「驗證後可看完整紀錄」。 */
function memberStats(d){
  const key = viewerKey_(d);
  if (!key) return { ok:false, error:"bad phone" };
  if (!rateLimit_("ms_" + key, 2)) return { ok:false, error:"rate_limited" };
  if (!globalCap_("ms_all", 150, 600)) return { ok:false, error:"busy" };
  if (!lookupMember_(SpreadsheetApp.openById(SHEET_ID), key)) return { ok:true, found:false };
  const st = getMyStats(key);
  return { ok:true, found:true, tickets:st.tickets, products:st.products, points:st.points, pointsExpiry:st.pointsExpiry, draw:st.draw, nextDraw:st.nextDraw,
           pointLog: readPointLog_(SpreadsheetApp.openById(SHEET_ID), key, 30),   // 點數明細（最近 30 筆，D-049）
           redeem:{ points:REDEEM_POINTS, value:REDEEM_VALUE } };   // 有這個欄位，前台才會顯示「用點數折抵」（舊後端沒有＝不顯示，避免折了卻沒算到）
}
/* 未驗證時的最少資訊：只有點數與效期；加限速，避免被拿來批次比對手機 */
function memberStatsLimited_(phone){
  const key = normPhone_(phone);
  if (key.length < 8 || key.length > 12) return { ok:false, error:"bad phone" };
  if (!rateLimit_("msl_" + key, 3)) return { ok:false, error:"rate_limited" };
  if (!globalCap_("msl_all", 120, 600)) return { ok:false, error:"busy" };
  if (!lookupMember_(SpreadsheetApp.openById(SHEET_ID), key)) return { ok:true, found:false, needAuth:true };
  const pts = readPoints(key);
  return { ok:true, found:true, needAuth:true, error:"auth_required", points:pts.points, pointsExpiry:pts.expiry,
           redeem:{ points:REDEEM_POINTS, value:REDEEM_VALUE } };
}

/* 自己評過的豆子（五軸＋喜歡程度）：需要憑證 */
function memberReviews(d){
  const key = viewerKey_(d);
  if (!key) return { ok:false, error:"bad phone" };
  if (!rateLimit_("mr_" + key, 2)) return { ok:false, error:"rate_limited" };
  if (!globalCap_("mr_all", 150, 600)) return { ok:false, error:"busy" };
  return { ok:true, reviews:getMyReviews(key) };
}

/* 會員本人：取得完整資料＋購買紀錄＋點數 */
function memberProfile(d){
  const key = verifyToken_(d.token);
  if (!key) return { ok:false, error:"auth" };
  const ss = SpreadsheetApp.openById(SHEET_ID);
  const sh = ss.getSheetByName(MEMBERS_TAB);
  const row = findMemberRow_(sh, key);
  if (!row) return { ok:false, error:"auth" };
  const cols = ensureMemberSchema_(ss, false);
  const v = sh.getRange(row, 1, 1, Math.max(sh.getLastColumn(), 5)).getValues()[0];
  const orders = readOrders_(ss).filter(o => o.key === key).sort((a, b) => (b.time || 0) - (a.time || 0)).slice(0, 100).map(orderView_);
  const st = getMyStats(String(v[2]));
  return { ok:true, name:String(v[1] || ""), phone:String(v[2] || ""), city:String(v[3] || ""), email:String(v[4] || ""),
           joined: v[0] ? new Date(v[0]).toISOString() : "", id:String(v[cols["會員編號"] - 1] || ""), consent:isTrue_(v[cols["行銷同意"] - 1]), orders:orders, points:st.points || 0, pointsExpiry:st.pointsExpiry || "", tickets:st.tickets || 0 };
}

/* 把異動記進 member_log（誰、什麼時候、改了什麼，方便對帳／追查） */
function logChange_(ss, phone, field, oldV, newV, by, note){
  let sh = ss.getSheetByName(MEMBER_LOG_TAB);
  if (!sh){ sh = ss.insertSheet(MEMBER_LOG_TAB); sh.appendRow(["時間","手機","欄位","舊值","新值","操作者","備註"]); }
  sh.appendRow([ new Date(), "", safeText_(field, 30), safeText_(oldV, 120), safeText_(newV, 120), by, safeText_(note || "", 120) ]);
  setTextCell(sh, sh.getLastRow(), 2, phone);
}

/* 某支手機（去 0 後的 key）在 orders／points／reviews 是否已有紀錄 */
function phoneHasHistory_(ss, key){
  const spots = [[ORDERS_TAB, "手機"], [POINTS_TAB, 0], [REVIEWS_TAB, 1]];
  for (let i = 0; i < spots.length; i++){
    const sh = ss.getSheetByName(spots[i][0]);
    if (!sh || sh.getLastRow() < 2) continue;
    const rows = sh.getDataRange().getValues();
    const col = typeof spots[i][1] === "number" ? spots[i][1] : rows[0].map(h => String(h).trim()).indexOf(spots[i][1]);
    if (col < 0) continue;
    for (let r = 1; r < rows.length; r++) if (normPhone_(rows[r][col]) === key) return true;
  }
  return false;
}
/* 把這支手機名下所有紀錄改成新號碼（訂單、點數、評分、異動紀錄），歷史才不會斷掉 */
function movePhone_(ss, oldKey, newPhone){
  const spots = [[ORDERS_TAB, "手機"], [POINTS_TAB, 0], [REVIEWS_TAB, 1], [MEMBER_LOG_TAB, 1]];
  spots.forEach(sp => {
    const sh = ss.getSheetByName(sp[0]);
    if (!sh || sh.getLastRow() < 2) return;
    const rows = sh.getDataRange().getValues();
    const col = typeof sp[1] === "number" ? sp[1] : rows[0].map(h => String(h).trim()).indexOf(sp[1]);
    if (col < 0) return;
    for (let r = 1; r < rows.length; r++){
      if (normPhone_(rows[r][col]) === oldKey) setTextCell(sh, r + 1, col + 1, newPhone);
    }
  });
}

/* 套用資料變更（姓名／地區／Email／手機），回傳實際有變動的欄位數；本人與管理者共用。
   手機是帳號：換號碼時，名下的訂單、點數、評分會一併轉移；新號碼若已是別人的會員就擋下。 */
function applyMemberEdit_(ss, key, d, by){
  const cols = ensureMemberSchema_(ss, true);
  const sh = ss.getSheetByName(MEMBERS_TAB);
  const row = findMemberRow_(sh, key);
  if (!row) return { ok:false, error:"not found" };
  const name = safeText_(d.name, 40), city = safeText_(d.city, 60), email = String(d.email == null ? "" : d.email).trim().slice(0, 80);
  if (!name) return { ok:false, error:"bad_name" };
  if (email && !EMAIL_RE.test(email)) return { ok:false, error:"bad_email" };
  const old = sh.getRange(row, 1, 1, 5).getValues()[0];
  let phone = String(old[2]);
  // 先把所有檢查做完，再開始寫入（避免做一半失敗）
  let newPhone = "";
  if (d.phone != null && String(d.phone).trim() !== ""){
    const digits = String(d.phone).replace(/\D/g, "");
    const nk = normPhone_(digits);
    if (nk !== key){
      if (nk.length < 8 || nk.length > 12) return { ok:false, error:"bad_phone" };
      if (findMemberRow_(sh, nk)) return { ok:false, error:"phone_taken" };
      if (by !== "管理者" && phoneHasHistory_(ss, nk)) return { ok:false, error:"phone_has_history" };   // 新號碼已有別人的紀錄：請店家協助
      newPhone = digits;
    }
  }
  // 行銷同意：勾選要有有效 Email；Email 被清空時一併取消（沒有 Email 沒辦法寄）
  const curConsent = isTrue_(sh.getRange(row, cols["行銷同意"]).getValue());
  let wantConsent = (d.consent === undefined || d.consent === null) ? curConsent : isTrue_(d.consent);
  if (wantConsent && !EMAIL_RE.test(email)) { if (d.consent !== undefined && d.consent !== null && isTrue_(d.consent)) return { ok:false, error:"consent_needs_email" }; wantConsent = false; }
  const changes = [["姓名", String(old[1] || ""), name, 2], ["所在地區", String(old[3] || ""), city, 4], ["Email", String(old[4] || ""), email, 5]];
  let n = 0;
  if (newPhone){
    movePhone_(ss, key, newPhone);
    setTextCell(sh, row, 3, newPhone);
    logChange_(ss, newPhone, "手機", phone, newPhone, by);
    phone = newPhone;
    n++;
  }
  changes.forEach(c => {
    if (c[1] === c[2]) return;
    sh.getRange(row, c[3]).setNumberFormat("@").setValue(c[2]);
    logChange_(ss, phone, c[0], c[1], c[2], by);
    n++;
  });
  if (wantConsent !== curConsent){
    sh.getRange(row, cols["行銷同意"]).setValue(wantConsent);
    sh.getRange(row, cols["同意時間"]).setValue(wantConsent ? new Date() : "");
    logChange_(ss, phone, "行銷同意", curConsent ? "同意" : "不同意", wantConsent ? "同意" : "不同意", by);
    n++;
  }
  if (n) sh.getRange(row, ensureCol_(sh, "更新時間").col).setValue(new Date());
  return newPhone ? { ok:true, changed:n, phone:newPhone } : { ok:true, changed:n };
}

/* 會員本人修改：姓名／所在地區／Email（手機是帳號，不能自己改） */
function memberUpdate(d){
  const key = verifyToken_(d.token);
  if (!key) return { ok:false, error:"auth" };
  if (!rateLimit_("mu_" + key, 3)) return { ok:false, error:"rate_limited" };
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try{
    const r = applyMemberEdit_(SpreadsheetApp.openById(SHEET_ID), key, d, "會員本人");
    if (r.ok && r.phone) r.token = signToken_(normPhone_(r.phone));   // 換了號碼，憑證要跟著換
    return r;
  }
  finally { lock.releaseLock(); }
}

/* 新訂單 Email 通知 */
function notifyOrder(d){
  try{
    var subject = "【翔天然】新訂單 " + (d.orderId || "") + " — " + (d.name || "");
    var lines = [
      "你有一筆新訂單：", "",
      "訂單編號：" + (d.orderId || "（無）"),
      "姓名：" + (d.name || ""),
      "手機：" + (d.phone || ""),
      "地區：" + (d.city || ""),
      "內容：" + (d.items || ""),
      d.dripSets ? "耳掛備貨：" + d.dripSets + " 組＝" + d.dripSets * DRIP_SET_BAGS + " 包，約需 " + d.dripSets * DRIP_SET_BAGS * DRIP_BAG_GRAMS + " 克咖啡粉（每包 " + DRIP_BAG_GRAMS + " 克）" : null,
      d.discount ? "商品金額：NT$ " + (Number(d.gross) || 0) : null,
      d.discount ? "點數折抵：−NT$ " + d.discount + "（用了 " + d.usedPts + " 點，已從會員點數扣除）" : null,
      (d.discount ? "應收金額：NT$ " : "金額：NT$ ") + (Number(d.total) || 0),
      "時間：" + new Date().toLocaleString("zh-TW"), "",
      "— 訂單也已存入試算表 orders 分頁。"
    ].filter(s => s !== null);
    if (d.note) lines.splice(lines.length - 1, 0, "⚠ " + d.note, "");
    MailApp.sendEmail(NOTIFY_EMAIL, subject, lines.join("\n"));
  }catch(err){ /* 寄信失敗不影響訂單寫入 */ }
}


/* ========================= 寄給客人的信：共用品牌版型（2026-11-19，修正歷程 D-050） =========================
 * 所有寄給會員的信（驗證碼、出貨通知、點數到期提醒、中獎通知、新品／下架通知）都用同一個版型：
 *   上方翔天然標誌與「翔天然，翔自在」、米白底白卡片、松綠色重點框與按鈕、一致的問候與署名。
 *   同時附純文字版（收信軟體不顯示圖片／HTML 時看這個）。寄給店主自己的通知信不套用。
 * 語氣：用「您」、先道謝再說事情、不催促、有問題請 LINE 找我們；署名「翔天然 敬上」。
 * mail 參數：{ to, subject, name（收件人姓名，可空）, intro:[段落], box:{ title, rows:[[標籤, 值]], big（大字，例如驗證碼） },
 *             list:[項目], after:[段落], button:{ text, url }, note（灰色小字）, unsubKey（行銷信才給，信尾附一鍵取消） } */
const MAIL_LOGO = SITE_URL + "/%E7%BF%94%E8%87%AA%E5%9C%A8.png";
const MAIL_C = { pine:"#294636", pineMid:"#4E6B52", dawn:"#E4892B", paper:"#F5F3EB", ink:"#241C15", ink70:"#5B524A", ink45:"#8C847C", line:"#DCD8CC" };
function mailEsc_(s){ return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
function brandMailParts_(m){
  const C = MAIL_C, F = "'PingFang TC','Noto Sans TC','Microsoft JhengHei',sans-serif";
  const hello = (m.name ? m.name + " " : "") + "您好：";
  const p = s => '<p style="margin:0 0 14px;font-size:15px;line-height:1.85;color:' + C.ink + '">' + mailEsc_(s) + '</p>';
  let h = '<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>' +
    '<body style="margin:0;padding:0;background:' + C.paper + '"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:' + C.paper + ';font-family:' + F + '"><tr><td align="center" style="padding:28px 14px">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px">' +
    '<tr><td align="center" style="padding:0 0 18px"><img src="' + MAIL_LOGO + '" width="56" alt="翔天然" style="display:block;width:56px;height:auto;border:0">' +
    '<div style="margin-top:8px;font-size:18px;letter-spacing:4px;color:' + C.pine + ';font-weight:600">翔天然</div>' +
    '<div style="margin-top:2px;font-size:12px;letter-spacing:3px;color:' + C.ink45 + '">翔天然，翔自在</div></td></tr>' +
    '<tr><td style="background:#ffffff;border-radius:14px;border:1px solid ' + C.line + ';padding:30px 28px">' + p(hello);
  (m.intro || []).forEach(s => { h += p(s); });
  if (m.box){
    h += '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:6px 0 18px;background:' + C.paper + ';border-left:4px solid ' + C.pine + ';border-radius:8px"><tr><td style="padding:16px 18px">';
    if (m.box.title) h += '<div style="font-size:13px;letter-spacing:1px;color:' + C.pineMid + ';margin-bottom:6px">' + mailEsc_(m.box.title) + '</div>';
    if (m.box.big) h += '<div style="font-size:32px;letter-spacing:8px;font-weight:700;color:' + C.pine + ';font-family:Menlo,Consolas,monospace">' + mailEsc_(m.box.big) + '</div>';
    (m.box.rows || []).forEach(r => {
      h += '<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="padding:4px 0;font-size:14px;color:' + C.ink70 + ';width:88px;vertical-align:top">' + mailEsc_(r[0]) +
           '</td><td style="padding:4px 0;font-size:15px;color:' + C.ink + ';font-weight:600">' + mailEsc_(r[1]) + '</td></tr></table>';
    });
    h += '</td></tr></table>';
  }
  if (m.list && m.list.length){
    h += '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 18px">';
    m.list.forEach(s => { h += '<tr><td style="padding:8px 0;border-bottom:1px solid ' + C.line + ';font-size:15px;color:' + C.ink + '"><span style="color:' + C.dawn + '">●</span>&nbsp; ' + mailEsc_(s) + '</td></tr>'; });
    h += '</table>';
  }
  (m.after || []).forEach(s => { h += p(s); });
  if (m.button) h += '<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 20px"><tr><td style="background:' + C.pine + ';border-radius:999px">' +
    '<a href="' + mailEsc_(m.button.url) + '" style="display:inline-block;padding:12px 28px;font-size:15px;color:#ffffff;text-decoration:none;letter-spacing:1px">' + mailEsc_(m.button.text) + '</a></td></tr></table>';
  h += '<p style="margin:22px 0 0;font-size:15px;line-height:1.85;color:' + C.ink + '">敬祝 順心自在<br><span style="color:' + C.pine + ';font-weight:600">翔天然 敬上</span></p></td></tr>' +
    '<tr><td style="padding:18px 8px 0;font-size:12px;line-height:1.8;color:' + C.ink45 + ';text-align:center">' +
    (m.note ? mailEsc_(m.note) + '<br>' : '') +
    '有任何問題，歡迎透過 <a href="' + LINE_CONTACT_URL + '" style="color:' + C.pineMid + '">LINE</a> 與我們聯繫。<br>' +
    '<a href="' + SITE_URL + '/" style="color:' + C.pineMid + '">翔天然官網</a>・自家烘焙精品咖啡豆，逐批手挑瑕疵豆' +
    (m.unsubKey ? '<br>不想再收到這類通知？<a href="' + unsubUrl_(m.unsubKey) + '" style="color:' + C.ink45 + '">一鍵取消</a>，也可以到網站「會員中心」修改。' : '') +
    '</td></tr></table></td></tr></table></body></html>';
  // 純文字版
  const t = [hello, ""];
  (m.intro || []).forEach(s => t.push(s, ""));
  if (m.box){
    if (m.box.title) t.push("【" + m.box.title + "】");
    if (m.box.big) t.push(m.box.big);
    (m.box.rows || []).forEach(r => t.push(r[0] + "：" + r[1]));
    t.push("");
  }
  if (m.list && m.list.length){ m.list.forEach(s => t.push("・" + s)); t.push(""); }
  (m.after || []).forEach(s => t.push(s, ""));
  if (m.button) t.push(m.button.text + "：" + m.button.url, "");
  t.push("敬祝 順心自在", "翔天然 敬上", "", "——");
  if (m.note) t.push(m.note);
  t.push("有任何問題，歡迎透過 LINE 與我們聯繫：" + LINE_CONTACT_URL, "翔天然官網：" + SITE_URL + "/");
  if (m.unsubKey) t.push("不想再收到這類通知？一鍵取消：" + unsubUrl_(m.unsubKey) + "（也可以到網站「會員中心」修改）");
  return { html:h, text:t.join("\n") };
}
/* 寄出（失敗會丟錯，由呼叫端決定怎麼處理） */
function sendBrandMail_(m){
  const parts = brandMailParts_(m);
  MailApp.sendEmail(m.to, m.subject, parts.text, { htmlBody:parts.html, name:"翔天然" });
}
const twDate_ = (d, withYear) => Utilities.formatDate(new Date(d), "Asia/Taipei", withYear === false ? "M/d" : "yyyy 年 M 月 d 日");

/* ========================= 新品上架通知 ========================= */
/* 用法：在 products 分頁新增/上架商品後，執行這個函式（或設定時間觸發器自動跑），
   就會把「尚未通知過」的上架商品，寄信給所有「有填 Email」的會員。
   寄過的商品會在 products 分頁自動標記 notified=TRUE，不會重複通知。 */
function notifyNewProducts(){
  const ss = SpreadsheetApp.openById(SHEET_ID);
  const psh = ss.getSheetByName(PRODUCTS_TAB);
  if (!psh) return;
  const rows = psh.getDataRange().getValues();
  if (rows.length < 2) return;
  const head = rows.shift().map(h => String(h).trim());
  const at = name => head.indexOf(name);
  const notifiedCol = at("notified");

  const newOnes = []; // { rowIndex(試算表實際列號), name, subtitle, price, unit }
  rows.forEach((r, i) => {
    const id = r[at("id")];
    if (!id) return;
    const active = r[at("active")];
    const isActive = !(active === false || String(active).toLowerCase() === "false" || String(active).toLowerCase() === "no");
    const notified = notifiedCol > -1 ? r[notifiedCol] : "";
    const alreadyNotified = notified === true || String(notified).toLowerCase() === "true";
    if (isActive && !alreadyNotified){
      newOnes.push({
        sheetRow: i + 2, // +1 表頭 +1 從0起算
        name: String(r[at("name")] || ""),
        subtitle: String(r[at("subtitle")] || ""),
        price: Number(r[at("price")]) || 0,
        unit: String(r[at("unit")] || "")
      });
    }
  });
  if (!newOnes.length) return; // 沒有新上架商品，不用寄信

  // 只寄給「同意收行銷通知」的會員
  const emails = memberEmails_(ss);
  if (emails.length){
    sendToMembers_(emails, { subject:"【翔天然】新豆子上架了，想先和您分享",
      intro:["謝謝您一直以來對翔天然的支持。這次有新的豆子烘好上架了，想第一時間和您分享："],
      list:newOnes.map(productLine_),
      after:["每一支都是我們親自挑選、自家烘焙，並逐批手挑瑕疵豆；產地、處理法與風味都寫在網站上，歡迎您慢慢挑選。"],
      button:{ text:"看看新上架的豆子", url:SITE_URL + "/?src=mail#products" },
      note:"您收到這封信，是因為您加入翔天然會員時同意接收新品通知。" });
  }

  // 標記這些商品為「已通知」，避免下次重複寄信
  if (notifiedCol > -1){
    newOnes.forEach(p => psh.getRange(p.sheetRow, notifiedCol + 1).setValue(true));
  }
}

/* ========================= 最後預購 / 下架通知 =========================
   【最後預購】2026-10-24 起不再寄信：在 products 分頁（或後台「商品」分頁）把某商品的 last_call 勾選／填 TRUE，
              商品仍上架，前台商品卡片與商品頁會直接標示「即將完售」（意思是生豆快用完，不代表停賣）。notifyLastCall() 已停用（保留空函式，避免舊的觸發器報錯）。
   【下架通知】商品曾經上架通知過（notified=TRUE），之後把 active 改成 FALSE，
              就會寄「已下架」通知，寄過自動標記 off_notified=TRUE。
   這兩欄（last_call、last_call_notified、off_notified）程式會自動在 products 分頁最右邊補上，不用自己加。
   時間觸發器請改設 notifyProductChanges（一次處理：新品／最後預購／下架）。 */
function isTrue_(v){ return v === true || /^(true|yes|y|是)$/i.test(String(v).trim()); }
function isOff_(v){ return v === false || /^(false|no)$/i.test(String(v).trim()); }

/* 取得欄位位置（1 起算）；沒有這欄就自動在表頭最右邊補上。回傳 { col, created } */
function ensureCol_(sh, name){
  const lastCol = Math.max(sh.getLastColumn(), 1);
  const head = sh.getRange(1, 1, 1, lastCol).getValues()[0].map(h => String(h).trim());
  const i = head.indexOf(name);
  if (i > -1) return { col: i + 1, created: false };
  const col = sh.getLastColumn() + 1;   // 永遠接在最後一個有內容的欄右邊，不會蓋到既有資料
  sh.getRange(1, col).setValue(name);
  return { col: col, created: true };
}

/* 行銷信的收件人：行銷同意＝是、有有效 Email、狀態正常。回傳 [{email, key}]（信箱重複只留一筆） */
function memberEmails_(ss){
  const cols = ensureMemberSchema_(ss, false);
  const msh = ss.getSheetByName(MEMBERS_TAB);
  const out = [], seen = {};
  if (!msh || !cols) return out;
  msh.getDataRange().getValues().slice(1).forEach(r => {
    const email = String(r[4] || "").trim();
    if (!email || !EMAIL_RE.test(email) || seen[email.toLowerCase()]) return;
    if (!isTrue_(r[cols["行銷同意"] - 1])) return;
    if (String(r[cols["狀態"] - 1]).trim() === "已刪除") return;
    seen[email.toLowerCase()] = 1;
    out.push({ email:email, key:normPhone_(r[2]), name:String(r[1] || "").trim() });
  });
  return out;
}

/* 每位收件人各寄一封（品牌版型），信尾附「一鍵取消訂閱」（個資法：拒絕行銷後須停止利用）。
   mail＝sendBrandMail_ 的內容（不含 to／name／unsubKey，這三個每人不同） */
function sendToMembers_(recipients, mail){
  recipients.forEach(r => {
    try{ sendBrandMail_(Object.assign({}, mail, { to:r.email, name:r.name, unsubKey:r.key })); }catch(err){ /* 單一信箱失敗不影響其他人 */ }
  });
}

function productLine_(p){
  return p.name + (p.subtitle ? "（" + p.subtitle + "）" : "") + (p.price ? " — NT$ " + p.price + (p.unit ? "/" + p.unit : "") : "");
}

/* 最後預購通知：已停用（改成只在網站上標示，見 getProducts 的 lastCall）。保留空函式是為了舊觸發器不報錯。 */
function notifyLastCall(){
  return;
  const ss = SpreadsheetApp.openById(SHEET_ID);
  const psh = ss.getSheetByName(PRODUCTS_TAB);
  if (!psh) return;
  const lc = ensureCol_(psh, "last_call").col;
  const lcn = ensureCol_(psh, "last_call_notified").col;
  const rows = psh.getDataRange().getValues();
  if (rows.length < 2) return;
  const head = rows.shift().map(h => String(h).trim());
  const at = name => head.indexOf(name);
  const list = [];
  rows.forEach((r, i) => {
    if (!r[at("id")]) return;
    if (isOff_(r[at("active")])) return;                 // 已下架的不寄最後預購
    if (!isTrue_(r[lc - 1]) || isTrue_(r[lcn - 1])) return;
    list.push({ sheetRow: i + 2, name: String(r[at("name")] || ""), subtitle: String(r[at("subtitle")] || ""),
                price: Number(r[at("price")]) || 0, unit: String(r[at("unit")] || "") });
  });
  if (!list.length) return;
  const emails = memberEmails_(ss);
  if (emails.length){
    sendToMembers_(emails, { subject:"【翔天然】這幾支豆子即將完售",
      intro:["想和您說一聲，以下這幾支豆子的生豆快用完了："],
      list:list.map(productLine_),
      after:["如果您喜歡它們，可以趁還有的時候帶一包回家。"],
      button:{ text:"前往選豆", url:SITE_URL + "/?src=mail#products" },
      note:"您收到這封信，是因為您加入翔天然會員時同意接收新品通知。" });
  }
  list.forEach(p => psh.getRange(p.sheetRow, lcn).setValue(true));
}

/* 下架通知 */
function notifyDiscontinued(){
  const ss = SpreadsheetApp.openById(SHEET_ID);
  const psh = ss.getSheetByName(PRODUCTS_TAB);
  if (!psh) return;
  const off = ensureCol_(psh, "off_notified");
  const rows = psh.getDataRange().getValues();
  if (rows.length < 2) return;
  const head = rows.shift().map(h => String(h).trim());
  const at = name => head.indexOf(name);
  // 第一次啟用：先把「目前已經下架」的商品全部標記為已處理，不補寄舊商品的下架信
  if (off.created){
    rows.forEach((r, i) => { if (r[at("id")] && isOff_(r[at("active")])) psh.getRange(i + 2, off.col).setValue(true); });
    return;
  }
  const list = [];
  rows.forEach((r, i) => {
    if (!r[at("id")]) return;
    if (!isOff_(r[at("active")])) return;                // 還上架中
    if (!isTrue_(r[at("notified")])) return;             // 從沒公開過（草稿），不通知
    if (isTrue_(r[off.col - 1])) return;                 // 已通知過
    list.push({ sheetRow: i + 2, name: String(r[at("name")] || ""), subtitle: String(r[at("subtitle")] || ""),
                price: 0, unit: "" });
  });
  if (!list.length) return;
  const emails = memberEmails_(ss);
  if (emails.length){
    sendToMembers_(emails, { subject:"【翔天然】謝謝您陪這幾支豆子走過這一季",
      intro:["謝謝您一路以來的支持。以下這幾支豆子，這一季已經告一段落："],
      list:list.map(productLine_),
      after:["生豆有它的季節，我們會繼續用同一把尺，尋找值得推薦給您的好豆子。目前還有哪些豆子，歡迎到網站看看。"],
      button:{ text:"看看目前的豆子", url:SITE_URL + "/?src=mail#products" },
      note:"您收到這封信，是因為您加入翔天然會員時同意接收新品通知。" });
  }
  list.forEach(p => psh.getRange(p.sheetRow, off.col).setValue(true));
}

/* 時間觸發器請設這一個：每次依序處理 新品上架／最後預購／下架 */
function notifyProductChanges(){
  notifyNewProducts();
  notifyLastCall();
  notifyDiscontinued();
}

/* ========================= 風味評分（五軸） ========================= */
const FLAVOR_AXES = ["aroma","acidity","sweetness","body","bitterness"];
// 對應 reviews 分頁欄位順序：建立時間/手機/品項/香氣/酸質/甜感/醇厚度/苦味/喜歡程度
// 「喜歡程度」(liked, 1~5星)：只有登入會員評分時才會填，訪客評分這欄是 0。
// 跟五軸不一樣——五軸是客觀描述豆子的風味，liked 是這位會員自己喜不喜歡，用來算「你可能會喜歡」推薦。

/* 眾數（跟前台 index.html 的 mode()、build-seo.js 的 modeOf 算法一致）：
   出現次數最多的分數；並列時取那幾個的平均，才會有一個明確的代表值。 */
function modeOf_(nums){
  if (!nums.length) return 0;
  const f = {};
  nums.forEach(n => { f[n] = (f[n] || 0) + 1; });
  const max = Math.max.apply(null, Object.keys(f).map(k => f[k]));
  const top = Object.keys(f).filter(k => f[k] === max).map(Number);
  return top.reduce((s, n) => s + n, 0) / top.length;
}

/* 後台用：每一支豆子的風味評分總覽——五軸眾數、評分次數、喜歡程度分布。
   給店家一眼看出「大家覺得這支豆子怎麼樣」，不用一筆一筆會員資料去拼。 */
function adminFlavorSummary(ss){
  const sh = ss.getSheetByName(REVIEWS_TAB);
  const rows = (sh && sh.getLastRow() >= 2) ? sh.getDataRange().getValues().slice(1) : [];
  const byProduct = {};
  rows.forEach(r => {
    const product = String(r[2] || "").trim();
    if (!product) return;
    const o = byProduct[product] || (byProduct[product] = { count:0, axes:{ aroma:[], acidity:[], sweetness:[], body:[], bitterness:[] }, likedVals:[] });
    o.count++;
    FLAVOR_AXES.forEach((axis, i) => { const v = Number(r[3 + i]) || 0; if (v > 0) o.axes[axis].push(v); });
    const liked = Number(r[8]) || 0;
    if (liked > 0) o.likedVals.push(liked);
  });
  const restock = restockCounts_(ss);
  Object.keys(restock).forEach(n => { if (!byProduct[n]) byProduct[n] = { count:0, axes:{ aroma:[], acidity:[], sweetness:[], body:[], bitterness:[] }, likedVals:[] }; });
  return Object.keys(byProduct).map(name => {
    const o = byProduct[name];
    const axes = {};
    FLAVOR_AXES.forEach(axis => { axes[axis] = modeOf_(o.axes[axis]); });
    const likedN = o.likedVals.length;
    const likedAvg = likedN ? o.likedVals.reduce((s, n) => s + n, 0) / likedN : 0;
    const likedHigh = o.likedVals.filter(n => n >= 4).length;
    return {
      product:name, count:o.count, axes:axes, restock:restock[name] || 0,
      likedCount:likedN, likedAvg:Math.round(likedAvg * 10) / 10,
      likedHighPct: likedN ? Math.round(likedHigh / likedN * 100) : 0
    };
  }).sort((a, b) => b.count - a.count);
}

/* ========================= 售完商品「想再喝到」心意 =========================
   商品在 products 分頁的 stock_status 欄填 sold_out＝「已售完，待補貨」：商品與風味輪都保留，只是不能下單。
   訪客可按「想再喝到這支」，這裡只記一筆（時間、商品代號、商品名），不收任何個資；
   後台「風味評分」分頁會顯示每支豆子被按了幾次，當作你要不要補生豆的參考。
   stock_status 欄要自己在 products 分頁最右邊加（標題填 stock_status），沒有這欄就一切照舊。 */
const RESTOCK_TAB = "restock_interest";
function addRestockInterest(d){
  const pid = safeText_(d.product_id, 60);
  const cid = safeText_(d.client_id, 40) || "anon";
  if (!pid) return { ok:false, error:"bad input" };
  if (!rateLimit_("ri_" + cid + "_" + pid, 21600)) return { ok:true, dup:true };   // 同一個瀏覽器同一支豆子 6 小時只算一次
  if (!globalCap_("ri_all", 120, 600)) return { ok:false, error:"busy" };
  const ss = SpreadsheetApp.openById(SHEET_ID);
  const psh = ss.getSheetByName(PRODUCTS_TAB);
  if (!psh) return { ok:false, error:"bad input" };
  const rows = psh.getDataRange().getValues();
  const head = rows.shift().map(h => String(h).trim());
  const row = rows.find(r => String(r[head.indexOf("id")]) === pid);
  if (!row || String(row[head.indexOf("stock_status")] || "").trim().toLowerCase() !== "sold_out") return { ok:false, error:"bad input" };   // 只收售完商品
  const name = String(row[head.indexOf("name")] || "");
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try{
    let sh = ss.getSheetByName(RESTOCK_TAB);
    if (!sh){ sh = ss.insertSheet(RESTOCK_TAB); sh.appendRow(["時間","商品代號","商品名稱"]); }
    sh.appendRow([new Date(), pid, name]);
  } finally { lock.releaseLock(); }
  return { ok:true };
}
function restockCounts_(ss){
  const sh = ss.getSheetByName(RESTOCK_TAB);
  const out = {};
  if (!sh || sh.getLastRow() < 2) return out;
  sh.getRange(2, 3, sh.getLastRow() - 1, 1).getValues().forEach(r => { const n = String(r[0] || "").trim(); if (n) out[n] = (out[n] || 0) + 1; });
  return out;
}

/* ========================= 後台「商品」分頁：狀態切換＋需求一覽 =========================
   狀態三種：正常販售／已售完待補貨（stock_status=sold_out）／已下架（active=FALSE）。
   需求＝「想再喝到」按鈕次數（restock_interest 分頁）、近 90 天已完成訂單賣出包數、風味評分數與喜歡程度。 */
function adminProducts(ss){
  const psh = ss.getSheetByName(PRODUCTS_TAB);
  if (!psh || psh.getLastRow() < 2) return [];
  const rows = psh.getDataRange().getValues();
  const head = rows.shift().map(h => String(h).trim());
  const at = n => head.indexOf(n);
  const get = (r, n) => at(n) > -1 ? r[at(n)] : "";

  const want = {};
  const rsh = ss.getSheetByName(RESTOCK_TAB);
  const since30 = Date.now() - 30 * 86400000;
  if (rsh && rsh.getLastRow() > 1){
    rsh.getRange(2, 1, rsh.getLastRow() - 1, 2).getValues().forEach(x => {
      const pid = String(x[1] || ""); if (!pid) return;
      const o = want[pid] || (want[pid] = { total:0, d30:0, last:0 });
      const t = x[0] ? new Date(x[0]).getTime() : 0;
      o.total++; if (t >= since30) o.d30++; if (t > o.last) o.last = t;
    });
  }

  const sold = {};
  const osh = ss.getSheetByName(ORDERS_TAB);
  if (osh && osh.getLastRow() > 1){
    const orows = osh.getDataRange().getValues();
    const oh = orows.shift().map(h => String(h).trim());
    const iT = oh.indexOf("建立時間"), iI = oh.indexOf("訂購內容"), iS = oh.indexOf("狀態");
    const since90 = Date.now() - 90 * 86400000;
    orows.forEach(r => {
      if (String(r[iS]).trim() !== "已完成") return;
      const t = r[iT] ? new Date(r[iT]).getTime() : 0;
      if (t < since90) return;
      const it = parseItems_(r[iI]);
      Object.keys(it).forEach(n => { sold[n] = (sold[n] || 0) + it[n]; });
    });
  }

  const rev = {};
  adminFlavorSummary(ss).forEach(x => { rev[x.product] = x; });

  const out = [];
  rows.forEach(r => {
    const id = String(get(r, "id") || ""); if (!id) return;
    const name = String(get(r, "name") || "");
    const off = isOff_(get(r, "active"));
    const so = String(get(r, "stock_status") || "").trim().toLowerCase() === "sold_out";
    const w = want[id] || { total:0, d30:0, last:0 };
    const v = rev[name] || {};
    out.push({
      id:id, name:name, subtitle:String(get(r, "subtitle") || ""), price:Number(get(r, "price")) || 0, unit:String(get(r, "unit") || ""),
      status: off ? "off" : (so ? "sold_out" : "normal"),
      lastCall: isTrue_(get(r, "last_call")),
      drip: isTrue_(get(r, DRIP_COL)),
      want:w.total, want30:w.d30, wantLast: w.last ? new Date(w.last).toISOString() : "",
      sold90: sold[name] || 0,
      dripSold90: sold[DRIP_NAME_PREFIX + name] || 0,   // 近 90 天賣出的耳掛組數
      reviews: v.count || 0, likedAvg: v.likedAvg || 0, likedCount: v.likedCount || 0
    });
  });
  return out;
}

function adminProductStatus(ss, d){
  const id = String(d.id || ""), status = String(d.status || "");
  if (!id || ["normal","sold_out","off"].indexOf(status) < 0) return { ok:false, error:"bad input" };
  const psh = ss.getSheetByName(PRODUCTS_TAB);
  if (!psh) return { ok:false, error:"找不到商品分頁" };
  const rows = psh.getDataRange().getValues();
  const head = rows[0].map(h => String(h).trim());
  const idI = head.indexOf("id"), actI = head.indexOf("active");
  if (idI < 0 || actI < 0) return { ok:false, error:"商品分頁缺少 id 或 active 欄" };
  let row = -1;
  for (let i = 1; i < rows.length; i++){ if (String(rows[i][idI]) === id){ row = i + 1; break; } }
  if (row < 0) return { ok:false, error:"找不到這個商品" };
  const ssCol = ensureCol_(psh, "stock_status").col;
  psh.getRange(row, actI + 1).setValue(status !== "off");
  psh.getRange(row, ssCol).setValue(status === "sold_out" ? "sold_out" : "");
  if (d.lastCall !== undefined){
    const lcCol = ensureCol_(psh, "last_call").col;
    psh.getRange(row, lcCol).setValue(!!d.lastCall);
  }
  if (d.drip !== undefined){   // 耳掛：有沒有做這支豆子的耳掛包
    psh.getRange(row, ensureCol_(psh, DRIP_COL).col).setValue(!!d.drip);
  }
  adminLog_(ss, "商品狀態", status + (d.lastCall ? "＋最後預購" : "") + (d.drip === undefined ? "" : d.drip ? "＋做耳掛" : "＋不做耳掛"), id);
  return { ok:true };
}

/* 來源造訪紀錄：網站有人帶著來源（?src=ig、?src=yt、從某網站連進來）進站就記一筆，後台「流量」分頁統計。
   Cloudflare 看不到網址後面的 ?src=，所以自己記。直接進站不記。
   第 3 欄「第一個看到的頁面」（2026-12-31，D-066）：帶著來源進站的那一頁路徑；舊紀錄沒有這一欄，統計時略過。 */
const VISIT_TAB = "visits_src";
function addVisitSrc_(d){
  const src = safeText_(d.source, 30);
  const cid = safeText_(d.client_id, 40) || "anon";
  if (!src) return { ok:false, error:"bad input" };
  let page = String(d.page == null ? "" : d.page).trim().slice(0, 120);
  if (!/^\/[\w\-\/.%]*$/.test(page)) page = "";   // 只收網址路徑，其他一律不存
  if (!rateLimit_("vs_" + cid, 1800)) return { ok:true, dup:true };   // 同一個瀏覽器 30 分鐘只算一次
  if (!globalCap_("vs_all", 200, 600)) return { ok:false, error:"busy" };
  const ss = SpreadsheetApp.openById(SHEET_ID);
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try{
    let sh = ss.getSheetByName(VISIT_TAB);
    if (!sh){ sh = ss.insertSheet(VISIT_TAB); sh.appendRow(["時間","來源","第一個看到的頁面"]); }
    else if (sh.getLastColumn() < 3) sh.getRange(1, 3).setValue("第一個看到的頁面");
    sh.appendRow([new Date(), src, page]);
  } finally { lock.releaseLock(); }
  return { ok:true };
}
function visitSrcRows_(ss, t0, t1){
  const sh = ss.getSheetByName(VISIT_TAB);
  if (!sh || sh.getLastRow() < 2) return [];
  const cols = Math.min(3, Math.max(2, sh.getLastColumn()));
  return sh.getRange(2, 1, sh.getLastRow() - 1, cols).getValues().filter(r => {
    const t = new Date(r[0]).getTime();
    return t >= t0 && t <= t1 + 1;
  });
}
function visitSrcStats_(ss, t0, t1, rows){
  const m = {};
  (rows || visitSrcRows_(ss, t0, t1)).forEach(r => { const k = String(r[1] || "").replace(/^'/, ""); m[k] = (m[k] || 0) + 1; });
  return Object.keys(m).map(k => ({ t:k, n:m[k] })).sort((a, b) => b.n - a.n);
}
// 帶著來源進站時，第一個看到哪一頁：每頁幾次，以及各來源幾次（舊紀錄沒有頁面，略過）
function visitLandStats_(rows){
  const m = {};
  rows.forEach(r => {
    const p = String(r[2] || "").trim(); if (!p) return;
    const s = String(r[1] || "").replace(/^'/, "");
    const o = m[p] || (m[p] = { k:p, n:0, src:{} });
    o.n++; o.src[s] = (o.src[s] || 0) + 1;
  });
  return Object.keys(m).map(k => m[k]).sort((a, b) => b.n - a.n);
}

/* ========================= 後台「流量」分頁：讀 Cloudflare Web Analytics =========================
   金鑰只放在 Apps Script →「專案設定」→「指令碼屬性」：CLOUDFLARE_API_TOKEN（權限只有 Account Analytics: Read）。
   帳號 ID 與站台識別碼（site tag）不是密碼，直接寫在下面。結果快取 5 分鐘，避免一直打 Cloudflare。
   沒設定金鑰時回傳 cloudflare_not_configured，後台會顯示設定提示。 */
const CF_ACCOUNT  = "5d8572dcc7e53e26cf3d11327f246ead";
const CF_SITE_TAG = "edaa2a49b7584d1880eedf4948f97af5";
function adminTraffic_(d, ss){
  const token = String(PropertiesService.getScriptProperties().getProperty("CLOUDFLARE_API_TOKEN") || "").trim();
  if (!token) return { ok:false, error:"cloudflare_not_configured" };
  const days = [1, 7, 30, 90].indexOf(Number(d.days)) > -1 ? Number(d.days) : 7;
  const cache = CacheService.getScriptCache(), ck = "cf_traffic3_" + days;
  let out; const hit = cache.get(ck);
  if (hit) out = JSON.parse(hit);
  else {
    const end = new Date(), start = new Date(end.getTime() - days * 86400000), pStart = new Date(start.getTime() - days * 86400000);
    const f = "filter:{siteTag:$t,datetime_geq:$s,datetime_leq:$e}";
    /* level（2026-10-30）：2＝每一組都多拿「人次」(sum.visits)＋抽樣比例、1＝只多拿人次、0＝原本只有瀏覽次數。
       Cloudflare 不認得新欄位時，自動退一級重查，最差就是跟原本一樣，流量分頁不會因此壞掉。 */
    const build = (level) => {
      const grp = (dim, limit, order) => "rumPageloadEventsAdaptiveGroups(limit:" + limit + "," + f + (order ? ",orderBy:[" + order + "]" : "") + "){count" + (level ? " sum{visits}" : "") + " dimensions{" + dim + "}}";
      return "query($a:string!,$s:Time!,$e:Time!,$ps:Time!,$t:string!){viewer{accounts(filter:{accountTag:$a}){" +
        "total:rumPageloadEventsAdaptiveGroups(limit:1," + f + "){count sum{visits}" + (level > 1 ? " avg{sampleInterval}" : "") + "} " +
        "prev:rumPageloadEventsAdaptiveGroups(limit:1,filter:{siteTag:$t,datetime_geq:$ps,datetime_lt:$s}){count sum{visits}} " +
        "hourly:" + grp("datetimeHour", 2300, "datetimeHour_ASC") + " pages:" + grp("requestPath", 120, "count_DESC") +
        " refs:" + grp("refererHost", 20, "count_DESC") + " devs:" + grp("deviceType", 5, "count_DESC") +
        " countries:" + grp("countryName", 12, "count_DESC") + " browsers:" + grp("userAgentBrowser", 8, "count_DESC") + " oses:" + grp("userAgentOS", 8, "count_DESC") +
        " vitals:rumWebVitalsEventsAdaptiveGroups(limit:1," + f + "){count quantiles{largestContentfulPaintP75 cumulativeLayoutShiftP75 interactionToNextPaintP75} sum{lcpGood lcpNeedsImprovement lcpPoor}} " +
        "perf:rumPerformanceEventsAdaptiveGroups(limit:1," + f + "){count quantiles{pageLoadTimeP50 firstContentfulPaintP75}}" +
        "}}}";
    };
    const vars = { a:CF_ACCOUNT, t:CF_SITE_TAG, s:start.toISOString(), e:end.toISOString(), ps:pStart.toISOString() };
    const ask = (query) => {
      let r = null;
      for (let tries = 0; tries < 2 && !r; tries++){   // Cloudflare 偶爾暫時擋下連續查詢：等 2 秒再試一次
        if (tries) Utilities.sleep(2000);
        try{
          const res = UrlFetchApp.fetch("https://api.cloudflare.com/client/v4/graphql", {
            method:"post", contentType:"application/json", muteHttpExceptions:true, headers:{ Authorization:"Bearer " + token }, payload:JSON.stringify({ query:query, variables:vars }) });
          r = JSON.parse(res.getContentText());
        }catch(err){ r = null; }
      }
      return r;
    };
    let j = null, level = 2;
    for (; level >= 0; level--){
      j = ask(build(level));
      if (!j) return { ok:false, error:"Cloudflare 暫時沒有回應，請稍後再按「重新整理」" };
      if (!(j.errors && j.errors.length)) break;
      if (level === 0) return { ok:false, error:"Cloudflare：" + String(j.errors[0].message || "查詢失敗").slice(0, 120) };
    }
    const acc = (((j.data || {}).viewer || {}).accounts || [])[0] || {};
    const one = (acc.total || [])[0] || {}, pv = (acc.prev || [])[0] || {};
    const list = (arr, key) => (arr || []).map(x => {
      const o = { k:x.dimensions[key], n:x.count };
      if (level) o.v = (x.sum || {}).visits || 0;   // 人次：從外面進站的那一次瀏覽才算（站內換頁不算）
      return o;
    });
    const vt = (acc.vitals || [])[0] || {}, pf = (acc.perf || [])[0] || {};
    out = { ok:true, days:days, start:start.toISOString(), end:end.toISOString(), fetchedAt:new Date().toISOString(), level:level,
      sample: level > 1 ? Number((one.avg || {}).sampleInterval) || 1 : null,   // 1＝逐筆計算；大於 1＝Cloudflare 抽樣估算（約每 N 筆算 1 筆）
      views:one.count || 0, visits:(one.sum || {}).visits || 0, prevViews:pv.count || 0, prevVisits:(pv.sum || {}).visits || 0,
      hourly:list(acc.hourly, "datetimeHour"), pages:list(acc.pages, "requestPath"), refs:list(acc.refs, "refererHost"),
      devs:list(acc.devs, "deviceType"), countries:list(acc.countries, "countryName"),
      browsers:list(acc.browsers, "userAgentBrowser"), oses:list(acc.oses, "userAgentOS"),
      vitals:{ n:vt.count || 0, lcp:((vt.quantiles || {}).largestContentfulPaintP75 || 0) / 1000, cls:(vt.quantiles || {}).cumulativeLayoutShiftP75 || 0,
               inp:((vt.quantiles || {}).interactionToNextPaintP75 || 0) / 1000,
               lcpGood:(vt.sum || {}).lcpGood || 0, lcpOk:(vt.sum || {}).lcpNeedsImprovement || 0, lcpPoor:(vt.sum || {}).lcpPoor || 0,
               fcp:((pf.quantiles || {}).firstContentfulPaintP75 || 0) / 1000, load:((pf.quantiles || {}).pageLoadTimeP50 || 0) / 1000 } };
    cache.put(ck, JSON.stringify(out), 300);
  }
  // 訂單（不快取，永遠是最新）：同一期間的訂單數與營收，用來算「瀏覽 → 下單」轉換率
  try{
    const t0 = new Date(out.start).getTime(), t1 = new Date(out.end).getTime(), span = t1 - t0;
    const orders = adminListOrders(ss).filter(o => o.status !== "已取消" && o.time);
    const inR = (o, a, b) => { const t = new Date(o.time).getTime(); return t >= a && t < b; };
    const cur = orders.filter(o => inR(o, t0, t1 + 1)), prv = orders.filter(o => inR(o, t0 - span, t0));
    const vRows = visitSrcRows_(ss, t0, t1);
    out.visitSrc = visitSrcStats_(ss, t0, t1, vRows);
    out.visitLand = visitLandStats_(vRows);
    out.orders = cur.length; out.prevOrders = prv.length;
    out.revenue = cur.filter(o => o.status === "已完成").reduce((s2, o) => s2 + o.total, 0);
    out.prevRevenue = prv.filter(o => o.status === "已完成").reduce((s2, o) => s2 + o.total, 0);
    out.doneOrders = cur.filter(o => o.status === "已完成").length;
    // 這段期間訂了什麼（跟訂單數同一批：不含取消）；耳掛的品名開頭是「耳掛 」、數量是組數
    const sold = {};
    cur.forEach(o => { const it = parseItems_(o.items); Object.keys(it).forEach(n => { sold[n] = (sold[n] || 0) + it[n]; }); });
    out.sold = Object.keys(sold).map(n => ({ name:n, qty:sold[n], drip:n.indexOf(DRIP_NAME_PREFIX) === 0 })).sort((a, b) => b.qty - a.qty);
  }catch(err){ out.orders = null; }
  return out;
}

/* 第一次使用「流量」分頁前，在 Apps Script 編輯器選這個函式 → 執行一次，跳出授權視窗按「允許」即可
   （Google 要求第一次連外部網站要本人同意）。同意後記得「部署 → 管理部署作業 → 編輯 → 新版本」。 */
function 授權外部連線(){
  const r = adminTraffic_({ days:7 }, SpreadsheetApp.openById(SHEET_ID));
  Logger.log(r.ok ? "成功：近 7 天瀏覽 " + r.views + " 次" : "尚未成功：" + r.error);
}

function getReviews(){
  const sh = SpreadsheetApp.openById(SHEET_ID).getSheetByName(REVIEWS_TAB);
  if (!sh) return [];
  const rows = sh.getDataRange().getValues();
  const out = [];
  for (let i = 1; i < rows.length; i++){
    if (!rows[i][2]) continue; // 沒品項的空列略過
    out.push({
      time:      rows[i][0] ? new Date(rows[i][0]).toISOString() : "",
      product:   String(rows[i][2]),
      aroma:     Number(rows[i][3]) || 0,
      acidity:   Number(rows[i][4]) || 0,
      sweetness: Number(rows[i][5]) || 0,
      body:      Number(rows[i][6]) || 0,
      bitterness:Number(rows[i][7]) || 0
      // 手機、喜歡程度都不回傳給前端的公開清單，只用來後台防重複評分／算個人推薦，保護隱私
    });
  }
  return out;
}

/* 送出評分（2026-10-17 改版）：
   ① 加鎖，整列一次寫入（不再 appendRow 後用 getLastRow 回填手機，同時送出也不會填錯列）；
   ② 同一支手機、同一支豆子只保留一筆：再評一次就覆蓋那一列（時間也更新），不新增，避免灌票；
   ③ 覆蓋別人的評分要先證明是本人：已經評過的豆子要「更新」時必須帶有效憑證（驗證碼驗證過），
      否則回 auth_required。第一次評分維持不用驗證（跟以前一樣）。訪客（沒有手機）的評分照舊新增一列。
   公開的 action=reviews／reviews.json 仍然只有時間、品項、五軸分數，不含手機與喜歡程度。
   2026-10-31：多兩欄 ——「首次評分」（再評一次會更新時間，但抽獎看第一次評的時間，舊資料沒有這欄就用評分時間）、
   「認領碼」（訪客評分才有，回傳給那台裝置；之後加入／登入會員可用 review_claim 把這筆改記到會員名下）。 */
const REVIEW_FIRST_COL = 10, REVIEW_CLAIM_COL = 11;
function ensureReviewCols_(sh){
  const h = sh.getRange(1, REVIEW_FIRST_COL, 1, 2).getValues()[0];
  if (!String(h[0]).trim()) sh.getRange(1, REVIEW_FIRST_COL).setValue("首次評分");
  if (!String(h[1]).trim()) sh.getRange(1, REVIEW_CLAIM_COL).setValue("認領碼");
}
function addReview(d){
  const tokenKey = d.token ? verifyToken_(d.token) : null;
  const key = tokenKey || normPhone_(d.phone);
  const product = safeText_(d.product, 60);
  if (!product) return { ok:false, error:"bad input" };
  if (!rateLimit_("rv_" + (key || "anon") + "_" + product, 5)) return { ok:false, error:"rate_limited" };
  if (!globalCap_("rv_all", 120, 600)) return { ok:false, error:"busy" };
  const v = n => Math.min(5, Math.max(0, Number(n) || 0));   // 評分限 0～5
  const liked = key ? Math.min(5, Math.max(0, Math.round(Number(d.liked) || 0))) : 0;   // 只有登入會員才記「喜歡程度」
  const lock = LockService.getScriptLock();
  try{ lock.waitLock(10000); }catch(err){ return { ok:false, error:"busy" }; }
  try{
    const sh = SpreadsheetApp.openById(SHEET_ID).getSheetByName(REVIEWS_TAB);
    if (!sh) return { ok:false, error:"no_sheet" };
    ensureReviewCols_(sh);
    let row = 0, phoneCell = "", first = null;
    if (key){
      const rows = sh.getDataRange().getValues();
      for (let i = rows.length - 1; i >= 1; i--){   // 從最新的往回找
        if (normPhone_(rows[i][1]) === key && String(rows[i][2]).trim() === product){ row = i + 1; phoneCell = String(rows[i][1]); first = rows[i][REVIEW_FIRST_COL - 1] || rows[i][0] || null; break; }
      }
      if (row && !tokenKey) return { ok:false, error:"auth_required", needAuth:true, existed:true };
      if (!phoneCell){
        const raw = String(d.phone || "").replace(/[^\d+\-\s]/g, "").slice(0, 20);
        phoneCell = normPhone_(raw) === key ? raw : "0" + key;   // 手機存完整（文字），只在後台看得到
      }
    }
    const now = new Date();
    const claimKey = key ? "" : Utilities.getUuid().replace(/-/g, "");
    const vals = [ now, phoneCell, product, v(d.aroma), v(d.acidity), v(d.sweetness), v(d.body), v(d.bitterness), liked, first ? new Date(first) : now, claimKey ];
    const target = row || sh.getLastRow() + 1;
    sh.getRange(target, 2).setNumberFormat("@");
    sh.getRange(target, 1, 1, vals.length).setValues([vals]);
    const out = { ok:true, updated:!!row };
    if (claimKey) out.claimKey = claimKey;
    return out;
  } finally { lock.releaseLock(); }
}

/* 訪客評分後才加入／登入會員：把剛剛那幾筆訪客評分改記到會員名下（拿到抽獎券、也算進個人推薦）。
   認領碼只存在評分的那台裝置；評分後 48 小時內有效；會員已經評過同一支豆子就不認領（維持一人一支一筆）。 */
const CLAIM_HOURS = 48;
function claimReviews(d){
  const key = viewerKey_(d);
  if (!key) return { ok:false, error:"bad phone" };
  if (!rateLimit_("rc_" + key, 3)) return { ok:false, error:"rate_limited" };
  const codes = (Array.isArray(d.codes) ? d.codes : []).map(c => String(c || "").replace(/[^0-9a-f]/gi, "")).filter(c => c.length >= 16).slice(0, 10);
  if (!codes.length) return { ok:true, claimed:[], already:[] };
  const ss = SpreadsheetApp.openById(SHEET_ID);
  if (!lookupMember_(ss, key)) return { ok:false, error:"not_member" };
  const lock = LockService.getScriptLock();
  try{ lock.waitLock(10000); }catch(err){ return { ok:false, error:"busy" }; }
  try{
    const sh = ss.getSheetByName(REVIEWS_TAB);
    if (!sh) return { ok:true, claimed:[], already:[] };
    const rows = sh.getDataRange().getValues();
    const mine = {};
    for (let i = 1; i < rows.length; i++) if (normPhone_(rows[i][1]) === key) mine[String(rows[i][2]).trim()] = 1;
    const claimed = [], already = [];
    codes.forEach(code => {
      for (let i = rows.length - 1; i >= 1; i--){
        if (String(rows[i][REVIEW_CLAIM_COL - 1] || "") !== code) continue;
        const product = String(rows[i][2]).trim();
        const fresh = rows[i][0] && Date.now() - new Date(rows[i][0]).getTime() <= CLAIM_HOURS * 3600e3;
        if (String(rows[i][1] || "").trim() || !fresh || !product) break;
        if (mine[product]){ already.push(product); break; }
        setTextCell(sh, i + 1, 2, "0" + key);
        sh.getRange(i + 1, REVIEW_CLAIM_COL).setValue("");
        mine[product] = 1; claimed.push(product);
        break;
      }
    });
    return { ok:true, claimed:claimed, already:already };
  } finally { lock.releaseLock(); }
}

/* 這位會員自己評過的豆子（五軸＋喜歡程度），給「你可能會喜歡」推薦用。
   只比對手機，回傳給本人，不公開。 */
function getMyReviews(phone){
  const sh = SpreadsheetApp.openById(SHEET_ID).getSheetByName(REVIEWS_TAB);
  const norm = s => String(s || "").replace(/\D/g, "").replace(/^0+/, "");
  const key = norm(phone);
  if (!sh || !key) return [];
  const rows = sh.getDataRange().getValues();
  const out = [];
  for (let i = 1; i < rows.length; i++){
    if (norm(rows[i][1]) !== key) continue;
    if (!rows[i][2]) continue;
    out.push({
      product:   String(rows[i][2]),
      aroma:     Number(rows[i][3]) || 0,
      acidity:   Number(rows[i][4]) || 0,
      sweetness: Number(rows[i][5]) || 0,
      body:      Number(rows[i][6]) || 0,
      bitterness:Number(rows[i][7]) || 0,
      liked:     Number(rows[i][8]) || 0
    });
  }
  return out;
}

/* ========================= 抽獎券 / 抽獎 ========================= */
/* 會員的抽獎券 = 他評過的「不同品項」數量（鼓勵嘗試更多豆子） */
function getMyStats(phone){
  const sh = SpreadsheetApp.openById(SHEET_ID).getSheetByName(REVIEWS_TAB);
  const norm = s => String(s || "").replace(/\D/g, "").replace(/^0+/, "");
  const key = norm(phone);
  if (!sh || !key) return { found:false, tickets:0, products:[] };
  const rows = sh.getDataRange().getValues(); // 建立時間/手機/品項/...
  const first = {};   // 品項 → 第一次評這支的時間
  for (let i = 1; i < rows.length; i++){
    if (norm(rows[i][1]) === key){
      const product = String(rows[i][2] || "").trim();
      if (!product) continue;
      const t = reviewFirstTime_(rows[i]);
      if (first[product] === undefined || t < first[product]) first[product] = t;
    }
  }
  const products = Object.keys(first);
  const pts = readPoints(phone);
  // 這一期公開抽獎：期間內第一次評的豆子才算這一期的券
  const cur = currentDraw_(SpreadsheetApp.openById(SHEET_ID));
  const draw = cur ? { id:cur.id, name:cur.name, end:cur.end, prize:cur.prize, winners:cur.winners,
    tickets:products.filter(p => drawHas_(cur, first[p])).length } : null;
  // 下一期還沒開始（或兩期之間的空檔）：給前台顯示「幾月幾號開始」，不要退回顯示累計張數讓人誤會
  const next = draw ? null : readDraws_(SpreadsheetApp.openById(SHEET_ID)).filter(x => x.status === DRAW_ST.open && x.start && new Date(x.start).getTime() > Date.now())
    .sort((a, b) => new Date(a.start) - new Date(b.start))[0];
  return { found:true, tickets:products.length, products:products, points:pts.points, pointsExpiry:pts.expiry, draw:draw,
    nextDraw: next ? { name:next.name, start:next.start, prize:next.prize, winners:next.winners } : null };
}

/* 讀取某會員目前有效的點數（過期則回傳 0） */
function readPoints(phone){
  const sh = SpreadsheetApp.openById(SHEET_ID).getSheetByName(POINTS_TAB);
  const norm = s => String(s || "").replace(/\D/g, "").replace(/^0+/, "");
  const key = norm(phone);
  if (!sh || !key) return { points:0, expiry:"" };
  const rows = sh.getDataRange().getValues(); // 手機/點數/到期日/最後消費日
  for (let i = 1; i < rows.length; i++){
    if (norm(rows[i][0]) === key){
      const bal = Number(rows[i][1]) || 0;
      const exp = rows[i][2] ? new Date(rows[i][2]) : null;
      if (exp && new Date() > exp) return { points:0, expiry:"" };   // 已過期
      return { points:bal, expiry: exp ? exp.toISOString() : "" };
    }
  }
  return { points:0, expiry:"" };
}

/* 調整某會員的點數。delta>0 加點（過期舊點數先歸零，效期從今天起算 POINT_EXPIRE_MONTHS 個月）；
   delta<0 扣點（最低扣到 0，不動效期）。
   why＝{ reason, orderId, by }：每一筆實際加扣都記進 point_log（D-049 點數明細）；過期歸零也會補記一筆。 */
function pointsAdjust(ss, phone, delta, why){
  delta = Number(delta) || 0;
  if (delta === 0) return;
  why = why || {};
  const norm = s => String(s || "").replace(/\D/g, "").replace(/^0+/, "");
  const key = norm(phone);
  if (!key) return;
  let sh = ss.getSheetByName(POINTS_TAB);
  if (!sh){ sh = ss.insertSheet(POINTS_TAB); sh.appendRow(["手機","點數","到期日","最後消費日"]); }
  pointLogSheet_(ss);   // 第一次用時建立明細分頁，並把大家目前的餘額記成「期初餘額」（要在改餘額之前）
  const now = new Date();
  const expiry = new Date(now.getFullYear(), now.getMonth() + POINT_EXPIRE_MONTHS, now.getDate());
  const rows = sh.getDataRange().getValues();
  for (let i = 1; i < rows.length; i++){
    if (norm(rows[i][0]) === key){
      const oldExp = rows[i][2] ? new Date(rows[i][2]) : null;
      const raw = Number(rows[i][1]) || 0;
      const expired = oldExp && now > oldExp;
      if (expired && raw > 0) pointLog_(ss, phone, -raw, 0, "點數過期歸零", "", "系統");
      const cur = expired ? 0 : raw;
      const next = Math.max(0, cur + delta);
      sh.getRange(i+1, 2).setValue(next);
      if (delta > 0){
        sh.getRange(i+1, 3).setValue(expiry);
        sh.getRange(i+1, 4).setValue(now);
      }
      if (next !== cur) pointLog_(ss, phone, next - cur, next, why.reason, why.orderId, why.by);
      return;
    }
  }
  if (delta < 0) return;   // 沒有紀錄的人不用扣
  sh.appendRow(["", delta, expiry, now]);
  setTextCell(sh, sh.getLastRow(), 1, phone);
  pointLog_(ss, phone, delta, delta, why.reason, why.orderId, why.by);
}
function pointsAdd(ss, phone, pts, why){ pointsAdjust(ss, phone, Math.max(0, Number(pts) || 0), why); }

/* ========================= 點數明細＋到期提醒（2026-11-19，修正歷程 D-049） =========================
 * 點數明細：point_log 分頁，每一筆加扣一列（時間／手機／異動／異動後餘額／原因／訂單編號／操作者）。
 *   ・第一次有點數異動時自動建立，並把當下每位會員的餘額記一筆「期初餘額」，之後的加扣都接著記。
 *   ・會員中心（已驗證）看得到自己的最近 30 筆；後台會員詳細資料看得到全部。
 *   ・這是系統記帳用的分頁，請勿手動修改；要補點／扣點請用後台「調整點數」（會自動記一筆）。
 * 到期提醒：每天跑一次 pointsDaily()（執行一次 setupPointsTrigger() 建立觸發器）
 *   ・點數到期前 POINT_REMIND_DAYS 天內、還有點數的會員，寄一封提醒信；同一個到期日只寄一次
 *     （points 分頁的「到期提醒」欄記下已提醒的到期日；之後消費、效期延長，下次到期前會再提醒）。
 *   ・POINT_REMIND_CONSENT_ONLY = true：只寄給「行銷同意＝是」的會員（信尾附一鍵取消）；改成 false 就是所有有 Email 的會員。
 *   ・已過期的點數順便歸零並記進明細（「點數過期歸零」），帳才對得起來。 */
const POINT_LOG_TAB = "point_log";
const POINT_REMIND_DAYS = 14;              // 到期前幾天提醒
const POINT_REMIND_CONSENT_ONLY = true;    // true＝只寄給同意收通知的會員
const POINT_REMIND_COL = "到期提醒";       // points 分頁：已提醒過的到期日（yyyy-MM-dd）

function pointLogSheet_(ss){
  let sh = ss.getSheetByName(POINT_LOG_TAB);
  if (sh) return sh;
  sh = ss.insertSheet(POINT_LOG_TAB);
  sh.appendRow(["時間","手機","異動","異動後餘額","原因","訂單編號","操作者"]);
  sh.getRange("B:B").setNumberFormat("@");   // 手機存成文字，開頭的 0 才不會被吃掉
  sh.setFrozenRows(1);
  const psh = ss.getSheetByName(POINTS_TAB);
  if (psh && psh.getLastRow() > 1){
    const now = new Date();
    const seed = psh.getDataRange().getValues().slice(1).filter(r => {
      const exp = r[2] ? new Date(r[2]) : null;
      return normPhone_(r[0]) && (Number(r[1]) || 0) > 0 && !(exp && now > exp);
    }).map(r => [now, String(r[0]), Number(r[1]), Number(r[1]), "期初餘額（開始記明細前累積的點數）", "", "系統"]);
    if (seed.length) sh.getRange(2, 1, seed.length, 7).setValues(seed);
  }
  return sh;
}
function pointLog_(ss, phone, delta, balance, reason, orderId, by){
  const sh = pointLogSheet_(ss);
  sh.appendRow([ new Date(), "", delta, balance, safeText_(reason || (delta > 0 ? "加點" : "扣點"), 60), safeText_(orderId || "", 30), safeText_(by || "系統", 20) ]);
  setTextCell(sh, sh.getLastRow(), 2, phone);
}
/* 某會員的點數明細（新到舊）。limit 省略＝全部 */
function readPointLog_(ss, phone, limit){
  const sh = ss.getSheetByName(POINT_LOG_TAB);
  const key = normPhone_(phone);
  if (!sh || !key || sh.getLastRow() < 2) return [];
  const out = [];
  sh.getDataRange().getValues().slice(1).forEach(r => {
    if (normPhone_(r[1]) !== key) return;
    out.push({ time: r[0] ? new Date(r[0]).toISOString() : "", delta:Number(r[2]) || 0, balance:Number(r[3]) || 0,
               reason:String(r[4] || ""), orderId:String(r[5] || ""), by:String(r[6] || "") });
  });
  out.reverse();   // 分頁是依時間往下追加，反過來就是新到舊
  return limit ? out.slice(0, limit) : out;
}

/* 每天跑一次（時間觸發器）：過期點數歸零＋到期前提醒信。回傳統計方便手動執行時看結果 */
function pointsDaily(){
  const ss = SpreadsheetApp.openById(SHEET_ID);
  const lock = LockService.getScriptLock();
  try{ lock.waitLock(30000); }catch(err){ return "忙碌中，稍後再跑"; }
  const stat = { expired:0, sent:0, skipped:0, failed:0, quota:false };
  try{
    const sh = ss.getSheetByName(POINTS_TAB);
    if (!sh || sh.getLastRow() < 2) return stat;
    pointLogSheet_(ss);
    const rc = ensureCol_(sh, POINT_REMIND_COL).col;
    const rows = sh.getRange(1, 1, sh.getLastRow(), Math.max(sh.getLastColumn(), rc)).getValues();
    const now = new Date();
    const cols = ensureMemberSchema_(ss, false);
    const msh = ss.getSheetByName(MEMBERS_TAB);
    const members = {};
    if (msh && cols) msh.getDataRange().getValues().slice(1).forEach(r => {
      const k = normPhone_(r[2]);
      if (!k || String(r[cols["狀態"] - 1]).trim() === "已刪除") return;
      members[k] = { name:String(r[1] || "").trim(), email:String(r[4] || "").trim(), consent:isTrue_(r[cols["行銷同意"] - 1]) };
    });
    for (let i = 1; i < rows.length; i++){
      const r = rows[i], key = normPhone_(r[0]);
      const bal = Number(r[1]) || 0;
      const exp = r[2] ? new Date(r[2]) : null;
      if (!key || bal <= 0 || !exp || isNaN(exp)) continue;
      if (now > exp){   // 已過期：歸零並記明細
        sh.getRange(i + 1, 2).setValue(0);
        pointLog_(ss, String(r[0]), -bal, 0, "點數過期歸零", "", "系統");
        stat.expired++;
        continue;
      }
      if (exp - now > POINT_REMIND_DAYS * 86400000) continue;
      const expDay = twDay_(exp);
      if (String(r[rc - 1] instanceof Date ? twDay_(r[rc - 1]) : r[rc - 1]).trim() === expDay) continue;   // 這個到期日已經提醒過
      const m = members[key];
      if (!m || !EMAIL_RE.test(m.email) || (POINT_REMIND_CONSENT_ONLY && !m.consent)){ stat.skipped++; continue; }
      let quota = 0;
      try{ quota = MailApp.getRemainingDailyQuota(); }catch(err){ quota = 0; }
      if (quota < 1){ stat.quota = true; break; }   // 沒寄的明天會再試（還沒標記已提醒）
      try{
        sendBrandMail_(pointRemindMail_(m, key, bal, exp));
        sh.getRange(i + 1, rc).setNumberFormat("@").setValue(expDay);
        stat.sent++;
      }catch(err){ stat.failed++; }
    }
    if (stat.sent || stat.expired || stat.failed || stat.quota)
      adminLog_(ss, "點數到期提醒", "寄出 " + stat.sent + " 封、失敗 " + stat.failed + "、過期歸零 " + stat.expired + " 人" + (stat.quota ? "；寄信額度用完，其餘明天補寄" : ""), "");
  } finally { lock.releaseLock(); }
  Logger.log(JSON.stringify(stat));
  return stat;
}

/* 點數到期提醒信的內容（品牌版型）。不到 10 點時改成「再累積幾點就能折抵」 */
function pointRemindMail_(m, key, bal, exp){
  const units = Math.floor(bal / REDEEM_POINTS);
  const rows = [["目前點數", bal + " 點"]];
  if (units) rows.push(["可以折抵", "NT$ " + (units * REDEEM_VALUE)]);
  rows.push(["到期日", twDate_(exp)]);
  return {
    to:m.email, name:m.name, unsubKey: POINT_REMIND_CONSENT_ONLY ? key : "",
    subject:"【翔天然】提醒您，" + bal + " 點會員點數將於 " + twDate_(exp, false) + " 到期",
    intro:["謝謝您一直以來選擇翔天然。", "這些點數是您每一次訂購累積下來的心意，我們不希望它悄悄過期，所以寫信提醒您："],
    box:{ title:"您的會員點數", rows:rows },
    after:[
      units ? "下次訂購時，在購物袋選「用點數折抵」，就能直接折抵（每 " + REDEEM_POINTS + " 點折 " + REDEEM_VALUE + " 元）。"
            : "再累積 " + (REDEEM_POINTS - bal) + " 點，就能折抵 NT$ " + REDEEM_VALUE + "（每 " + REDEEM_POINTS + " 點折 " + REDEEM_VALUE + " 元）。",
      "到期前只要再完成一筆訂單，所有點數的效期都會重新延長 " + POINT_EXPIRE_MONTHS + " 個月。",
      "如果最近還不需要補豆，也完全沒關係，這封信只是一個小小的提醒。"
    ],
    button:{ text:"前往選豆", url:SITE_URL + "/?src=mail#products" },
    note:"您收到這封信，是因為您是翔天然會員並同意接收通知；點數規則可在官網「會員」頁查看。"
  };
}

/* 手動執行一次：建立每天早上 10 點跑 pointsDaily 的觸發器；重複執行不會重複建立 */
function setupPointsTrigger(){
  const exists = ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === "pointsDaily");
  if (exists){ Logger.log("點數提醒觸發器已經存在，不用再建立"); return "已存在"; }
  ScriptApp.newTrigger("pointsDaily").timeBased().everyDays(1).atHour(10).inTimezone("Asia/Taipei").create();
  Logger.log("已建立點數提醒觸發器（每天上午 10～11 點）");
  return "已建立";
}

/* 從訂購內容文字（如「阿里山 x2、緬甸精品 x1」）粗估總包數，作為沒有「包數」欄位時的備援。
   「耳掛 …」開頭的品項不算（耳掛另外記組數，見 parseDripSets_） */
function parseBags(text){
  let sum = 0;
  String(text || "").split("、").forEach(seg => {
    if (seg.trim().indexOf(DRIP_NAME_PREFIX.trim()) === 0) return;
    const re = /x\s*(\d+)/gi;
    let m;
    while ((m = re.exec(seg)) !== null) sum += Number(m[1]) || 0;
  });
  return sum;
}
/* 從訂購內容推算耳掛組數（「耳掛 琉璃光 x3組」→ 3） */
function parseDripSets_(text){
  let sum = 0;
  String(text || "").split("、").forEach(seg => {
    seg = seg.trim();
    if (seg.indexOf(DRIP_NAME_PREFIX.trim()) !== 0) return;
    const m = seg.match(/[x×]\s*(\d+)\s*組?$/i);
    if (m) sum += Number(m[1]) || 0;
  });
  return sum;
}
/* 一張訂單的耳掛組數：「耳掛組數」欄有填就照填的（填 0 也算數）；空白（舊訂單、直接在試算表手動加的單）才從訂購內容推算 */
function orderDripSets_(cell, itemsText){
  if (cell === "" || cell == null) return parseDripSets_(itemsText);
  return Math.max(0, Math.floor(Number(cell) || 0));
}
/* 出貨信用的數量文字：「2 包」／「耳掛 3 組（30 包）」／「半磅 2 包、耳掛 3 組（30 包）」 */
function qtyText_(bags, dripSets){
  const parts = [];
  if (bags) parts.push((dripSets ? "半磅 " : "") + bags + " 包");
  if (dripSets) parts.push("耳掛 " + dripSets + " 組（" + dripSets * DRIP_SET_BAGS + " 包）");
  return parts.join("、") || "0 包";
}

/* ========================= 公開透明抽獎（2026-10-31，取代原本只寄給店主的 drawWinner）=========================
   每一期：期間內會員「第一次評某一支豆子」＝ 1 張券。後台「抽獎」分頁的流程：
   ① 建立一期（期間、名額、獎品、用哪一期大樂透開獎）→ 網站 draw/ 頁公開規則與目前張數
   ② 截止後「鎖定名單」：把券凍結進 draw_tickets，整份名單算出 SHA-256「指紋碼」，名單（遮罩）與指紋碼公開
   ③ 「開獎」：輸入事先公告那一期大樂透號碼，用「指紋碼＋開獎號碼」算中獎券號，同一人最多中一次
   任何人都能在 draw/ 頁用同樣算法自己驗算。名單鎖定後不能改，開獎後不能重抽（防呆：名單被動過就拒絕開獎）。
   公開的只有遮罩名稱（王○明）、手機末三碼、持有人編號、豆子、評分日期；完整手機、Email 只在後台。
   ⚠️ 下面 drawListText_、hexMod_、pickWinners_ 的算法要跟 draw/index.html 的驗算程式一模一樣，改一邊就要改另一邊。 */
const DRAWS_TAB = "draws", DRAW_TICKETS_TAB = "draw_tickets";
const DRAW_HEAD = ["期別編號", "名稱", "開始", "截止", "名額", "獎品", "開獎依據", "狀態", "鎖定時間", "名單指紋", "開獎期別", "開獎號碼", "中獎券號", "開獎時間", "通知時間", "建立時間", "指定開獎日", "預計期別"];
const DRAW_TICKET_HEAD = ["期別編號", "券號", "持有人編號", "手機", "公開名稱", "手機末三碼", "豆子", "評分時間"];
const DRAW_ST = { open:"進行中", locked:"已鎖定", drawn:"已開獎" };
const DRAW_CLAIM_DAYS = 14;   // 中獎通知信寫的回覆期限

function drawSheet_(ss, name, head){
  let sh = ss.getSheetByName(name);
  if (!sh){ sh = ss.insertSheet(name); sh.appendRow(head); }
  return sh;
}
const isoOr_ = v => v ? new Date(v).toISOString() : "";
function readDraws_(ss){
  const sh = ss.getSheetByName(DRAWS_TAB);
  if (!sh || sh.getLastRow() < 2) return [];
  const rows = sh.getDataRange().getValues();
  const head = rows.shift().map(h => String(h).trim());
  const at = n => head.indexOf(n);
  return rows.map((r, i) => ({
    row:i + 2, id:String(r[at("期別編號")] || "").trim(), name:String(r[at("名稱")] || ""),
    start:isoOr_(r[at("開始")]), end:isoOr_(r[at("截止")]), winners:Number(r[at("名額")]) || 0,
    prize:String(r[at("獎品")] || ""), basis:String(r[at("開獎依據")] || ""), status:String(r[at("狀態")] || DRAW_ST.open).trim(),
    lockedAt:isoOr_(r[at("鎖定時間")]), hash:String(r[at("名單指紋")] || ""), lottoIssue:String(r[at("開獎期別")] || ""),
    lotto:String(r[at("開獎號碼")] || ""), winnerNos:String(r[at("中獎券號")] || "").split(",").map(Number).filter(n => n > 0),
    drawnAt:isoOr_(r[at("開獎時間")]), notifiedAt:isoOr_(r[at("通知時間")]), created:isoOr_(r[at("建立時間")]),
    lottoDate:at("指定開獎日") < 0 ? "" : (r[at("指定開獎日")] instanceof Date ? twDay_(r[at("指定開獎日")]) : String(r[at("指定開獎日")] || "").trim()),
    lottoPeriod:at("預計期別") < 0 ? "" : String(r[at("預計期別")] || "").trim()
  })).filter(x => x.id);
}
function findDraw_(ss, id){ return readDraws_(ss).filter(x => x.id === String(id || "").trim())[0] || null; }
const DRAW_TEXT_COLS = { "名單指紋":1, "開獎期別":1, "開獎號碼":1, "中獎券號":1, "指定開獎日":1, "預計期別":1 };   // 存成文字：不然「3,7,12」、指紋碼可能被試算表當成數字
function setDrawCells_(ss, dr, obj){
  const sh = ss.getSheetByName(DRAWS_TAB);
  const head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(h => String(h).trim());
  Object.keys(obj).forEach(k => {
    let c = head.indexOf(k);
    if (c < 0 && DRAW_HEAD.indexOf(k) > -1){ head.push(k); c = head.length - 1; sh.getRange(1, c + 1).setValue(k); }   // 舊的 draws 分頁沒有新欄位：補在最右邊
    if (c < 0) return;
    const cell = sh.getRange(dr.row, c + 1);
    if (DRAW_TEXT_COLS[k]) cell.setNumberFormat("@");
    cell.setValue(obj[k]);
  });
}
function readDrawTickets_(ss){   // 期別編號 → 券（依券號排）
  const sh = ss.getSheetByName(DRAW_TICKETS_TAB), out = {};
  if (!sh || sh.getLastRow() < 2) return out;
  sh.getDataRange().getValues().slice(1).forEach(r => {
    const id = String(r[0] || "").trim(); if (!id) return;
    (out[id] = out[id] || []).push({ no:Number(r[1]) || 0, holder:Number(r[2]) || 0, phone:String(r[3] || ""), name:String(r[4] || ""),
      tail:String(r[5] || ""), product:String(r[6] || ""), date:r[7] ? twDay_(r[7]) : "" });
  });
  Object.keys(out).forEach(id => out[id].sort((a, b) => a.no - b.no));
  return out;
}
function twDay_(v){ return Utilities.formatDate(new Date(v), "Asia/Taipei", "yyyy-MM-dd"); }
function reviewFirstTime_(r){ const v = r[REVIEW_FIRST_COL - 1] || r[0]; return v ? new Date(v).getTime() : 0; }
function drawHas_(dr, t){ return !!t && (!dr.start || t >= new Date(dr.start).getTime()) && t <= new Date(dr.end).getTime(); }
/* 現在正在收券的那一期（期間包含現在、狀態「進行中」） */
function currentDraw_(ss){
  const now = Date.now();
  return readDraws_(ss).filter(x => x.status === DRAW_ST.open && drawHas_(x, now))[0] || null;
}
/* 會員對照表：手機 key → 姓名、手機、Email（已刪除的會員不算） */
function memberMap_(ss){
  const sh = ss.getSheetByName(MEMBERS_TAB), out = {};
  if (!sh || sh.getLastRow() < 2) return out;
  const rows = sh.getDataRange().getValues();
  const sI = rows[0].map(h => String(h).trim()).indexOf("狀態");
  for (let i = 1; i < rows.length; i++){
    if (sI > -1 && String(rows[i][sI]).trim() === "已刪除") continue;
    const key = normPhone_(rows[i][2]);
    if (key && !out[key]) out[key] = { name:String(rows[i][1] || ""), phone:String(rows[i][2] || ""), email:String(rows[i][4] || "") };
  }
  return out;
}
/* 這一期的券：會員、期間內第一次評的豆子；依評分時間排（同時間再依手機、豆子），排序就是券號 */
function drawCandidates_(ss, dr){
  const sh = ss.getSheetByName(REVIEWS_TAB);
  if (!sh) return [];
  const rows = sh.getDataRange().getValues(), first = {};
  for (let i = 1; i < rows.length; i++){
    const key = normPhone_(rows[i][1]), product = String(rows[i][2] || "").trim();
    if (!key || !product) continue;
    const t = reviewFirstTime_(rows[i]), k = key + "|" + product;
    if (!first[k] || t < first[k].t) first[k] = { key:key, product:product, t:t };
  }
  const members = memberMap_(ss);
  return Object.keys(first).map(k => first[k]).filter(x => members[x.key] && drawHas_(dr, x.t))
    .sort((a, b) => a.t - b.t || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) || (a.product < b.product ? -1 : a.product > b.product ? 1 : 0))
    .map(x => { x.member = members[x.key]; return x; });
}
const pipeless_ = s => String(s || "").replace(/[|\r\n]+/g, " ").trim();
/* 公開名單的固定文字格式（算指紋碼用）——要跟 draw/index.html 的 listText() 完全一樣 */
function drawListText_(dr, tickets){
  const lines = ["翔天然評分抽獎", "期別：" + dr.id, "名稱：" + dr.name,
    "期間：" + (dr.start ? twDay_(dr.start) : "（不限）") + " ～ " + twDay_(dr.end), "名額：" + dr.winners,
    "券號|持有人|名稱|手機末三碼|豆子|評分日期"];
  tickets.forEach(t => lines.push([t.no, t.holder, t.name, t.tail, t.product, t.date].join("|")));
  return lines.join("\n");
}
function sha256Hex_(text){
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, text, Utilities.Charset.UTF_8)
    .map(b => ("0" + ((b + 256) % 256).toString(16)).slice(-2)).join("");
}
/* 16 進位大數字除以 n 的餘數（一位一位算，不用大數運算） */
function hexMod_(hex, n){ let r = 0; for (let i = 0; i < hex.length; i++) r = (r * 16 + parseInt(hex.charAt(i), 16)) % n; return r; }
/* 第 k 次：SHA-256(指紋碼|開獎號碼|k) 除以總券數的餘數 → 第幾張券；這個人已經中過就跳過，再算 k+1 */
function pickWinners_(hash, lotto, tickets, count){
  const won = {}, out = [];
  const holders = {}; tickets.forEach(t => { holders[t.holder] = 1; });
  const need = Math.min(count, Object.keys(holders).length);
  for (let k = 1; out.length < need && k <= 5000; k++){
    const t = tickets[hexMod_(sha256Hex_(hash + "|" + lotto + "|" + k), tickets.length)];
    if (won[t.holder]) continue;
    won[t.holder] = 1;
    out.push({ k:k, no:t.no, holder:t.holder });
  }
  return out;
}
/* 大樂透號碼整理成固定格式：6 個號碼由小到大＋特別號，例「05,12,18,23,33,41+07」 */
function normLotto_(numbers, special){
  const a = (String(numbers || "").match(/\d+/g) || []).map(Number);
  const s = Number((String(special || "").match(/\d+/) || [])[0]);
  if (a.length !== 6 || new Set(a).size !== 6 || a.some(n => n < 1 || n > 49) || !(s >= 1 && s <= 49) || a.indexOf(s) > -1) return "";
  const p = n => ("0" + n).slice(-2);
  return a.sort((x, y) => x - y).map(p).join(",") + "+" + p(s);
}
const drawPub_ = dr => ({ id:dr.id, name:dr.name, start:dr.start, end:dr.end, winners:dr.winners, prize:dr.prize, basis:dr.basis,
  status:dr.status, lockedAt:dr.lockedAt, hash:dr.hash, lottoIssue:dr.lottoIssue, lotto:dr.lotto, drawnAt:dr.drawnAt,
  lottoDate:dr.lottoDate, lottoPeriod:dr.lottoPeriod });
const pubTicket_ = t => ({ no:t.no, holder:t.holder, name:t.name, tail:t.tail, product:t.product, date:t.date });

/* 公開：網站 draw/ 頁與 GitHub Actions 的 draws.json 用（新的在前）。快取 2 分鐘，後台改動時清掉 */
function publicDraws(){
  const cache = CacheService.getScriptCache(), hit = cache.get("draws_pub");
  if (hit) return JSON.parse(hit);
  const ss = SpreadsheetApp.openById(SHEET_ID), tk = readDrawTickets_(ss);
  const out = readDraws_(ss).reverse().map(dr => {
    const o = drawPub_(dr);
    if (dr.status === DRAW_ST.open){
      const c = drawCandidates_(ss, dr);
      o.count = c.length; o.holders = Object.keys(c.reduce((m, x) => { m[x.key] = 1; return m; }, {})).length;
      o.lockAt = new Date(drawAutoLockAt_(dr)).toISOString();   // 預定鎖定名單的時間（D-058）
    }else{
      const list = (tk[dr.id] || []).map(pubTicket_);
      o.tickets = list; o.count = list.length; o.holders = Object.keys(list.reduce((m, t) => { m[t.holder] = 1; return m; }, {})).length;
      if (dr.status === DRAW_ST.drawn) o.winnerNos = dr.winnerNos;
    }
    return o;
  });
  try{ cache.put("draws_pub", JSON.stringify(out), 120); }catch(err){ /* 名單太大放不進快取，就每次重算 */ }
  return out;
}
function clearDrawCache_(){ try{ CacheService.getScriptCache().remove("draws_pub"); }catch(err){} }

/* ---- 後台 ---- */
function adminDraws(ss){
  const tk = readDrawTickets_(ss);
  return { ok:true, now:new Date().toISOString(), autoLock:drawTriggerOn_(), draws:readDraws_(ss).reverse().map(dr => {
    const o = drawPub_(dr); o.notifiedAt = dr.notifiedAt;
    if (dr.status === DRAW_ST.open) o.autoLockAt = new Date(drawAutoLockAt_(dr)).toISOString();
    if (dr.status === DRAW_ST.open){
      const c = drawCandidates_(ss, dr), per = {};
      c.forEach(x => { (per[x.key] = per[x.key] || { name:maskName_(x.member.name), tail:x.member.phone.replace(/\D/g, "").slice(-3), n:0 }).n++; });
      o.count = c.length; o.holders = Object.keys(per).length;
      o.top = Object.keys(per).map(k => per[k]).sort((a, b) => b.n - a.n).slice(0, 20);
    }else{
      const list = tk[dr.id] || [];
      o.count = list.length; o.holders = Object.keys(list.reduce((m, t) => { m[t.holder] = 1; return m; }, {})).length;
      if (dr.status === DRAW_ST.drawn) o.winnerList = dr.winnerNos.map(no => drawWinnerView_(ss, list[no - 1]));
    }
    return o;
  }) };
}
function drawWinnerView_(ss, t){
  if (!t) return null;
  const m = lookupMember_(ss, t.phone) || {};
  return { no:t.no, holder:t.holder, name:t.name, tail:t.tail, product:t.product, realName:m.name || "（會員已刪除）", phone:t.phone, email:m.email || "" };
}
function drawDay_(s, endOfDay){
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ""))) return null;
  const t = new Date(s + (endOfDay ? "T23:59:59+08:00" : "T00:00:00+08:00"));
  return isNaN(t) ? null : t;
}
function adminDrawSave(ss, d){
  const name = safeText_(d.name, 40), prize = safeText_(d.prize, 60), basis = safeText_(d.basis, 80);
  const winners = Math.floor(Number(d.winners) || 0);
  const start = d.start ? drawDay_(d.start, false) : null, end = drawDay_(d.end, true);
  if (!name || !prize || !basis) return { ok:false, error:"名稱、獎品、開獎依據都要填" };
  if (!end || (d.start && !start)) return { ok:false, error:"日期格式不對" };
  if (start && start >= end) return { ok:false, error:"截止日要在開始日之後" };
  if (winners < 1 || winners > 50) return { ok:false, error:"名額要在 1～50 之間" };
  const sh = drawSheet_(ss, DRAWS_TAB, DRAW_HEAD);
  const all = readDraws_(ss), id = String(d.drawId || "").trim();
  // 期間不能重疊：同一張券只能算在一期（沒填開始＝從最早開始）
  const sMs = start ? start.getTime() : -Infinity, eMs = end.getTime();
  const clash = all.filter(x => x.id !== id && (x.start ? new Date(x.start).getTime() : -Infinity) <= eMs && sMs <= new Date(x.end).getTime())[0];
  if (clash) return { ok:false, error:"期間和「" + clash.name + "」重疊，同一張券不能算兩期" };
  if (id){
    const dr = all.filter(x => x.id === id)[0];
    if (!dr) return { ok:false, error:"找不到這一期" };
    if (dr.status !== DRAW_ST.open) return { ok:false, error:"名單鎖定後就不能再改這一期" };
    setDrawCells_(ss, dr, { "名稱":name, "開始":start || "", "截止":end, "名額":winners, "獎品":prize, "開獎依據":basis });
    clearDrawCache_();
    return { ok:true, drawId:id };
  }
  let max = 0; all.forEach(x => { const m = /^D(\d+)$/.exec(x.id); if (m) max = Math.max(max, Number(m[1])); });
  const newId = "D" + ("00" + (max + 1)).slice(-3);
  sh.appendRow([newId, name, start || "", end, winners, prize, basis, DRAW_ST.open, "", "", "", "", "", "", "", new Date()]);
  clearDrawCache_();
  return { ok:true, drawId:newId };
}
function adminDrawDelete(ss, d){
  const dr = findDraw_(ss, d.drawId);
  if (!dr) return { ok:false, error:"找不到這一期" };
  if (dr.status !== DRAW_ST.open) return { ok:false, error:"名單鎖定後就不能刪除（要保留公開紀錄）" };
  ss.getSheetByName(DRAWS_TAB).deleteRow(dr.row);
  clearDrawCache_();
  return { ok:true };
}
function adminDrawLock(ss, d){
  const dr = findDraw_(ss, d.drawId);
  if (!dr) return { ok:false, error:"找不到這一期" };
  if (dr.status !== DRAW_ST.open) return { ok:false, error:"這一期已經鎖定過了" };
  if (Date.now() <= new Date(dr.end).getTime()) return { ok:false, error:"還沒到截止時間（" + twDay_(dr.end) + " 23:59），截止後才能鎖定名單" };
  const c = drawCandidates_(ss, dr);
  if (!c.length) return { ok:false, error:"這一期沒有任何抽獎券，不用鎖定（可以直接刪掉這一期）" };
  const hno = {}; let h = 0;
  const tickets = c.map((x, i) => {
    if (!hno[x.key]) hno[x.key] = ++h;
    return { no:i + 1, holder:hno[x.key], phone:x.member.phone, name:pipeless_(maskName_(x.member.name)) || "○",
      tail:x.member.phone.replace(/\D/g, "").slice(-3), product:pipeless_(x.product), time:new Date(x.t), date:twDay_(x.t) };
  });
  const hash = sha256Hex_(drawListText_(dr, tickets));
  const sh = drawSheet_(ss, DRAW_TICKETS_TAB, DRAW_TICKET_HEAD);
  const r0 = sh.getLastRow() + 1;
  sh.getRange(r0, 4, tickets.length, 4).setNumberFormat("@");   // 手機、名稱、末三碼、豆子都存文字（「078」不能變成 78，不然指紋碼對不上）
  sh.getRange(r0, 1, tickets.length, DRAW_TICKET_HEAD.length).setValues(tickets.map(t => [dr.id, t.no, t.holder, t.phone, t.name, t.tail, t.product, t.time]));
  // 同時寫死「用哪一天開獎的大樂透」（D-059）：鎖定之後的第一個開獎日；預計期別查不到就留空，以開獎日為準
  const lockedAt = new Date(), lottoDate = drawLottoDate_(lockedAt.getTime());
  let lottoPeriod = "";
  try{ lottoPeriod = drawExpectedPeriod_(lottoDate); }catch(err){ /* 台灣彩券網站連不上就算了 */ }
  setDrawCells_(ss, dr, { "狀態":DRAW_ST.locked, "鎖定時間":lockedAt, "名單指紋":hash, "指定開獎日":lottoDate, "預計期別":lottoPeriod });
  clearDrawCache_();
  return { ok:true, hash:hash, count:tickets.length, holders:h, lottoDate:lottoDate, lottoPeriod:lottoPeriod };
}
function adminDrawResult(ss, d){
  const dr = findDraw_(ss, d.drawId);
  if (!dr) return { ok:false, error:"找不到這一期" };
  if (dr.status === DRAW_ST.drawn) return { ok:false, error:"這一期已經開過獎了，不能重抽" };
  if (dr.status !== DRAW_ST.locked) return { ok:false, error:"要先鎖定名單才能開獎" };
  const lotto = normLotto_(d.numbers, d.special);
  if (!lotto) return { ok:false, error:"開獎號碼格式不對：要 6 個 1～49、不重複的號碼，再加 1 個特別號" };
  const issue = safeText_(d.issue, 40);
  if (!issue) return { ok:false, error:"請填大樂透的期別或開獎日期" };
  const list = readDrawTickets_(ss)[dr.id] || [];
  if (!list.length || sha256Hex_(drawListText_(dr, list)) !== dr.hash)
    return { ok:false, error:"名單和鎖定時的指紋碼對不上（draw_tickets 分頁可能被改過），請先還原再開獎" };
  const picks = pickWinners_(dr.hash, lotto, list, dr.winners);
  const winners = picks.map(p => Object.assign(drawWinnerView_(ss, list[p.no - 1]), { k:p.k }));
  if (!d.confirm) return { ok:true, preview:true, lotto:lotto, issue:issue, winners:winners };
  setDrawCells_(ss, dr, { "開獎期別":issue, "開獎號碼":lotto, "中獎券號":picks.map(p => p.no).join(","), "開獎時間":new Date(), "狀態":DRAW_ST.drawn });
  clearDrawCache_();
  return { ok:true, lotto:lotto, issue:issue, winners:winners };
}
function adminDrawNotify(ss, d){
  const dr = findDraw_(ss, d.drawId);
  if (!dr || dr.status !== DRAW_ST.drawn) return { ok:false, error:"開獎之後才能寄通知" };
  if (dr.notifiedAt && !d.again) return { ok:false, error:"already_sent", notifiedAt:dr.notifiedAt };
  const list = readDrawTickets_(ss)[dr.id] || [];
  let sent = 0; const noEmail = [];
  dr.winnerNos.forEach(no => {
    const w = drawWinnerView_(ss, list[no - 1]);
    if (!w) return;
    if (!EMAIL_RE.test(w.email)){ noEmail.push({ name:w.realName, phone:w.phone, no:w.no }); return; }
    try{
      sendBrandMail_({ to:w.email, name: w.realName && w.realName !== "（會員已刪除）" ? w.realName : "",
        subject:"【翔天然】恭喜您中獎了！" + dr.name,
        intro:["謝謝您在「" + dr.name + "」期間為咖啡留下評分，您的每一則回饋，我們都有認真看。", "很開心通知您，您在這一期的評分抽獎中獎了："],
        box:{ title:"中獎資訊", rows:[["獎品", dr.prize], ["中獎券號", "#" + w.no], ["評分的豆子", w.product]] },
        after:["請在 " + DRAW_CLAIM_DAYS + " 天內回覆這封信，或透過 LINE 告訴我們方便的寄送方式（宅配地址，或和下一張訂單一起寄）。",
               "抽獎的過程與完整名單都公開在網站上，任何人都可以自己驗算：" + SITE_URL + "/draw/"],
        button:{ text:"用 LINE 告訴我們寄送方式", url:LINE_CONTACT_URL },
        note:"這是翔天然評分抽獎的中獎通知。" });
      sent++;
    }
    catch(err){ noEmail.push({ name:w.realName, phone:w.phone, no:w.no }); }
  });
  setDrawCells_(ss, dr, { "通知時間":new Date() });
  return { ok:true, sent:sent, noEmail:noEmail };
}

/* ---- 自動鎖定名單（2026-12-18，修正歷程 D-058）----
   每小時的觸發器 drawHourly：「進行中」而且已經到了「截止隔天上午 DRAW_AUTOLOCK_HOUR 點」的期別，自動鎖定名單，
   並寄信給店主（附可直接貼的公告文字、當天晚上要做的事）。後台手動「鎖定名單」照常可用，誰先誰算，不會鎖兩次。
   為什麼等到隔天上午：截止前最後一天才評分的訪客，有一個晚上可以加入會員把評分算進去；又一定比晚上的大樂透開獎早。
   第一次上線：部署新版本後，在 Apps Script 執行一次 setupDrawTrigger（建立每小時的觸發器）。 */
const DRAW_AUTOLOCK_HOUR = 10;
/* 這一期會在什麼時候自動鎖定（台北時間：截止日的隔天 DRAW_AUTOLOCK_HOUR 點） */
function drawAutoLockAt_(dr){
  if (!dr || !dr.end) return 0;
  const next = Utilities.formatDate(new Date(new Date(dr.end).getTime() + 60000), "Asia/Taipei", "yyyy-MM-dd");
  return new Date(next + "T" + ("0" + DRAW_AUTOLOCK_HOUR).slice(-2) + ":00:00+08:00").getTime();
}
function drawAutoLockDue_(dr, now){
  return !!dr && dr.status === DRAW_ST.open && now > new Date(dr.end).getTime() && now >= drawAutoLockAt_(dr);
}
function drawTriggerOn_(){
  try{ return ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === "drawHourly"); }catch(err){ return null; }
}
/* 名單鎖定公告（跟後台 admin.html 的 lockAnnounce 同一段文字） */
function drawLockAnnounce_(dr, count, holders){
  return "【翔天然評分抽獎｜" + dr.name + "】名單已鎖定\n共 " + count + " 張券、" + holders + " 位會員參加。\n名單指紋碼（SHA-256）：\n" + dr.hash
    + "\n開獎依據：" + (dr.lottoDate ? drawLottoText_(dr) : dr.basis) + "\n完整名單與驗算方式：" + SITE_URL + "/draw/";
}
function drawOwnerMail_(subject, lines){
  try{ if (MailApp.getRemainingDailyQuota() > 0) MailApp.sendEmail(NOTIFY_EMAIL, subject, lines.join("\n")); }catch(err){ /* 寄不出去也不影響鎖定 */ }
}
function drawHourly(){
  const ss = SpreadsheetApp.openById(SHEET_ID), now = Date.now(), props = PropertiesService.getScriptProperties();
  const draws = readDraws_(ss);
  const due = draws.filter(dr => drawAutoLockDue_(dr, now));
  const fetchDue = draws.filter(dr => drawLottoFetchDue_(dr, now) && !props.getProperty("DRAW_LOTTO_MAIL_" + dr.id));
  if (!due.length && !fetchDue.length) return "沒有要處理的期別";
  const lock = LockService.getScriptLock();
  try{ lock.waitLock(30000); }catch(err){ return "忙碌中，下一個小時再試"; }
  const out = [];
  try{
    fetchDue.forEach(dr => out.push(drawAutoFetch_(ss, dr, props, now)));
    due.forEach(d0 => {
      const r = adminDrawLock(ss, { drawId:d0.id });   // 裡面會再檢查一次狀態（後台可能剛好手動鎖了）
      if (r.ok){
        SpreadsheetApp.flush();
        const dr = findDraw_(ss, d0.id);
        adminLog_(ss, "抽獎自動鎖定", "成功：" + r.count + " 張券、" + r.holders + " 位會員", "抽獎 " + d0.id);
        drawOwnerMail_("【抽獎】" + dr.name + " 名單已自動鎖定，請在開獎前貼公告", [
          "「" + dr.name + "」已經自動鎖定名單：共 " + r.count + " 張券、" + r.holders + " 位會員。",
          "指定開獎：" + drawLottoText_(dr) + "。開獎當晚 " + DRAW_LOTTO_FETCH_HOUR + " 點後，系統會自動去台灣彩券抓號碼、試算，再寄信給你。", "",
          "接下來要做的事：",
          "1. 大樂透開獎前（投注 20:00 截止、20:30 開獎），把下面這段公告貼到 LINE 官方帳號、IG 或 FB，留下「名單在開獎前就公開」的時間證明。",
          "2. 開獎後到後台「抽獎」分頁按「抓官方號碼」（或等系統寄來的試算信）→「試算」→ 確認無誤再按「確認公布」（不能重抽）。",
          "3. 按「寄中獎通知信」，沒有 Email 的得獎者請用電話或 LINE 通知。", "",
          "──── 公告文字（整段複製）────", drawLockAnnounce_(dr, r.count, r.holders), "────────────", "",
          "開獎依據：" + dr.basis, "抽獎頁：" + SITE_URL + "/draw/"
        ]);
        out.push(d0.id + " 已鎖定");
      }else{
        const key = "DRAW_AUTOLOCK_FAIL_" + d0.id;
        if (!props.getProperty(key)){   // 同一期失敗只通知一次，不要每小時寄
          props.setProperty(key, new Date().toISOString());
          adminLog_(ss, "抽獎自動鎖定", "失敗：" + String(r.error || ""), "抽獎 " + d0.id);
          drawOwnerMail_("【抽獎】" + d0.name + " 自動鎖定沒有成功", [
            "「" + d0.name + "」到了自動鎖定時間，但沒有鎖定成功：", String(r.error || ""), "",
            "請到後台「抽獎」分頁看一下；沒有任何抽獎券的話，可以直接刪掉這一期。"
          ]);
        }
        out.push(d0.id + " 失敗：" + r.error);
      }
    });
  } finally { lock.releaseLock(); }
  Logger.log(out.join("\n"));
  return out.join("\n");
}
/* 手動執行一次：建立每小時跑 drawHourly 的觸發器；重複執行不會重複建立 */
function setupDrawTrigger(){
  if (drawTriggerOn_()){ Logger.log("抽獎自動鎖定的觸發器已經存在，不用再建立"); return "已存在"; }
  ScriptApp.newTrigger("drawHourly").timeBased().everyHours(1).create();
  Logger.log("已建立抽獎觸發器（每小時檢查一次：截止隔天上午 " + DRAW_AUTOLOCK_HOUR + " 點後自動鎖定名單；開獎日 21 點後自動抓大樂透號碼試算）");
  return "已建立";
}

/* ---- 大樂透期別鎖定與自動抓號碼（2026-12-18，修正歷程 D-059）----
   鎖定名單時，同時寫死「指定開獎日」＝鎖定之後的第一個大樂透開獎日（每週二、五；鎖定時間在開獎日 DRAW_LOTTO_CUTOFF_HOUR 點以後就算下一期），
   和「預計期別」（照台灣彩券最近一期往後推，只是參考；當天停開就用之後的第一期，以開獎日為準）。
   開獎日 DRAW_LOTTO_FETCH_HOUR 點以後，drawHourly 自動到台灣彩券的公開資料抓號碼、試算，寄信給店主；「確認公布」還是店主在後台按。
   台灣彩券網站擋掉 Google 的連線時，後台「抓官方號碼」按鈕是從你的瀏覽器直接抓，一樣能用。
   ⚠️ drawLottoDate_ 的規則要跟 admin.html、draw/index.html 的 lottoDateAfter 一樣。 */
const DRAW_LOTTO_API = "https://api.taiwanlottery.com/TLCAPIWeB/Lottery/Lotto649Result";
const DRAW_LOTTO_CUTOFF_HOUR = 18;   // 大樂透 20:00 停止投注、20:30 開獎；留兩個小時貼公告
const DRAW_LOTTO_FETCH_HOUR = 21;
const WEEK_TW_ = ["日", "一", "二", "三", "四", "五", "六"];
const isLottoDay_ = d => d.getUTCDay() === 2 || d.getUTCDay() === 5;   // d：用 UTC 欄位表示的台北日期
/* 時間 t（毫秒）之後要用的大樂透開獎日（台北日期 yyyy-MM-dd） */
function drawLottoDate_(t){
  const tw = new Date(t + 8 * 3600e3);
  let day = new Date(Date.UTC(tw.getUTCFullYear(), tw.getUTCMonth(), tw.getUTCDate()));
  if (!(isLottoDay_(day) && tw.getUTCHours() < DRAW_LOTTO_CUTOFF_HOUR)){
    do { day = new Date(day.getTime() + 864e5); } while (!isLottoDay_(day));
  }
  return day.toISOString().slice(0, 10);
}
/* 「2027/01/01（五）晚上開獎的台灣彩券大樂透（預計第 116000001 期；當天停開就用之後的第一期）」 */
function drawLottoText_(dr){
  if (!dr.lottoDate) return dr.basis;
  const d = new Date(dr.lottoDate + "T00:00:00Z");
  return dr.lottoDate.replace(/-/g, "/") + "（" + WEEK_TW_[d.getUTCDay()] + "）晚上開獎的台灣彩券大樂透（"
    + (dr.lottoPeriod ? "預計第 " + dr.lottoPeriod + " 期；" : "") + "當天停開就用之後的第一期）";
}
/* 台灣彩券公開的大樂透開獎資料；q 例：「month=2027-01」「period=116000001」 */
function drawLottoFetch_(q){
  const res = UrlFetchApp.fetch(DRAW_LOTTO_API + "?" + q + "&pageNum=1&pageSize=50", { muteHttpExceptions:true, headers:{ Accept:"application/json" } });
  if (res.getResponseCode() !== 200) throw new Error("台灣彩券網站回應 " + res.getResponseCode());
  const j = JSON.parse(res.getContentText());
  return ((j && j.content && j.content.lotto649Res) || []).map(x => ({ period:String(x.period), date:String(x.lotteryDate || "").slice(0, 10),
    size:x.drawNumberSize || [], appear:x.drawNumberAppear || [] })).filter(x => x.size.length === 7);
}
const shiftMonth_ = (ym, n) => { const d = new Date(ym + "-01T00:00:00Z"); d.setUTCMonth(d.getUTCMonth() + n); return d.toISOString().slice(0, 7); };
/* 指定開獎日（或之後第一期，處理停開）的開獎結果；還沒開就回 null */
function drawLottoResultFor_(day){
  let all = drawLottoFetch_("month=" + day.slice(0, 7));
  if (!all.some(x => x.date >= day)) all = all.concat(drawLottoFetch_("month=" + shiftMonth_(day.slice(0, 7), 1)));
  return all.filter(x => x.date >= day).sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0)[0] || null;
}
/* 從 from（不含）到 to（含）之間有幾個週二、五 */
function lottoDaysBetween_(from, to){
  let n = 0;
  for (let t = new Date(from + "T00:00:00Z").getTime() + 864e5, end = new Date(to + "T00:00:00Z").getTime(); t <= end; t += 864e5) if (isLottoDay_(new Date(t))) n++;
  return n;
}
/* 預計期別：最近一期往後數每週二、五；跨年就從新年度第 1 期數起（期別＝民國年 3 碼＋序號 6 碼）。只是參考，以開獎日為準 */
function drawExpectedPeriod_(day){
  const ym = day.slice(0, 7);
  const prev = drawLottoFetch_("month=" + ym).concat(drawLottoFetch_("month=" + shiftMonth_(ym, -1)))
    .filter(x => x.date < day && /^\d{9}$/.test(x.period)).sort((a, b) => a.date < b.date ? 1 : -1);
  if (!prev.length) return "";
  const last = prev[0], roc = Number(day.slice(0, 4)) - 1911;
  if (roc > Number(last.period.slice(0, 3))){
    const dec31 = (Number(day.slice(0, 4)) - 1) + "-12-31";
    return String(roc) + ("00000" + lottoDaysBetween_(dec31, day)).slice(-6);
  }
  return String(Number(last.period) + lottoDaysBetween_(last.date, day));
}
function drawLottoFetchDue_(dr, now){
  return !!dr && dr.status === DRAW_ST.locked && /^\d{4}-\d{2}-\d{2}$/.test(dr.lottoDate || "")
    && now >= new Date(dr.lottoDate + "T" + ("0" + DRAW_LOTTO_FETCH_HOUR).slice(-2) + ":00:00+08:00").getTime();
}
const drawIssueText_ = res => res.period + " 期（" + res.date.replace(/-/g, "/") + "）";
/* 自動抓號碼＋試算（不公布），寄信給店主；同一期只寄一次 */
function drawAutoFetch_(ss, dr, props, now){
  let res = null, err = "";
  try{ res = drawLottoResultFor_(dr.lottoDate); }catch(e){ err = String((e && e.message) || e); }
  if (!res){
    const giveUp = new Date(dr.lottoDate + "T12:00:00+08:00").getTime() + 864e5;   // 開獎隔天中午還抓不到才通知
    if (now >= giveUp && !props.getProperty("DRAW_LOTTO_FAIL_" + dr.id)){
      props.setProperty("DRAW_LOTTO_FAIL_" + dr.id, new Date().toISOString());
      adminLog_(ss, "抽獎自動抓號碼", "失敗：" + (err || "台灣彩券還沒有這一期的資料"), "抽獎 " + dr.id);
      drawOwnerMail_("【抽獎】" + dr.name + " 自動抓大樂透號碼沒有成功", [
        "指定開獎：" + drawLottoText_(dr), "系統抓不到開獎號碼" + (err ? "（" + err + "）" : "") + "。",
        "請到後台「抽獎」分頁按「抓官方號碼」（從你的瀏覽器抓），或到台灣彩券官網抄號碼自己輸入。"]);
    }
    return dr.id + " 還抓不到號碼" + (err ? "：" + err : "");
  }
  const r = adminDrawResult(ss, { drawId:dr.id, numbers:res.size.slice(0, 6).join(" "), special:res.size[6], issue:drawIssueText_(res) });
  props.setProperty("DRAW_LOTTO_MAIL_" + dr.id, new Date().toISOString());
  adminLog_(ss, "抽獎自動抓號碼", r.ok ? "已試算：" + r.lotto : "失敗：" + r.error, "抽獎 " + dr.id);
  const notes = [];
  if (res.date !== dr.lottoDate) notes.push("※ " + dr.lottoDate + " 沒有開獎，照規則改用之後的第一期（" + res.date + "）。");
  if (dr.lottoPeriod && dr.lottoPeriod !== res.period) notes.push("※ 預計期別是 " + dr.lottoPeriod + "，實際是 " + res.period + "（規則以開獎日為準，照實際這期）。");
  drawOwnerMail_("【抽獎】" + dr.name + " 大樂透號碼已抓到，請到後台確認公布", r.ok ? [
    "大樂透 " + r.issue + "：" + r.lotto].concat(notes, ["", "試算出來的得獎者（還沒公布）：",
    r.winners.map(w => "#" + w.no + "　" + w.name + "（末三碼 " + w.tail + "）　本名：" + w.realName + "　" + (w.email || "沒有 Email")).join("\n"), "",
    "請到後台「抽獎」分頁：按「抓官方號碼」→「試算」→ 對一次號碼 →「確認公布」→「寄中獎通知信」。",
    "台灣彩券開獎結果：https://www.taiwanlottery.com/lotto/result/lotto649/"]) : [
    "抓到大樂透 " + drawIssueText_(res) + "，但試算失敗：" + r.error, "請到後台「抽獎」分頁看一下。"]);
  return dr.id + (r.ok ? " 已試算 " + r.lotto : " 試算失敗：" + r.error);
}

/* ========================= 訂單處理 → 自動加點 =========================
 * 管理者網頁（或你直接在試算表）操作：
 *   1. 狀態選「已完成」          → 依「包數」幫會員加點（耳掛依「耳掛組數」：一組 1 點，滿 5 組再送 5 點），「已加點」欄自動記下已加的點數
 *   2. 之後改「包數」或「耳掛組數」→ 自動補差額（例如 4 改 3，會扣回 1 點）
 *   3. 狀態改回「待處理／已取消」 → 已加的點數自動扣回，「已加點」歸零
 * 「已加點」欄是系統記帳用，請勿手動輸入。 */

/* 依該列目前的「狀態」「包數」「耳掛組數」對帳並調整點數（onEdit 與管理者網頁共用） */
function syncOrderPoints(ss, sh, row){
  const headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(x => String(x).trim());
  const statusCol  = headers.indexOf("狀態") + 1;
  const phoneCol   = headers.indexOf("手機") + 1;
  const bagsCol    = headers.indexOf("包數") + 1;
  const itemsCol   = headers.indexOf("訂購內容") + 1;
  const awardedCol = headers.indexOf("已加點") + 1;
  const dripCol    = headers.indexOf(DRIP_ORDER_COL) + 1;
  if (!statusCol || !phoneCol || !awardedCol) return;

  const status = String(sh.getRange(row, statusCol).getValue()).trim();
  const phone  = String(sh.getRange(row, phoneCol).getValue());
  const items  = itemsCol ? sh.getRange(row, itemsCol).getValue() : "";
  let bags = bagsCol ? Number(sh.getRange(row, bagsCol).getValue()) : 0;
  if (!bags || bags < 0){
    bags = parseBags(items);
  }
  const dripSets = orderDripSets_(dripCol ? sh.getRange(row, dripCol).getValue() : "", items);
  const rawAwarded = sh.getRange(row, awardedCol).getValue();
  // 舊資料的 TRUE 視為「已照包數加過」（那時還沒有耳掛）；其餘當成數字
  const awarded = (rawAwarded === true || String(rawAwarded).toLowerCase() === "true") ? bags : (Number(rawAwarded) || 0);

  const target = (status === "已完成") ? bags + dripPoints_(dripSets) : 0;
  const delta = target - awarded;

  // 點數折抵（D-047）：訂單沒取消 → 折抵用的點數要扣著；改成「已取消」→ 退回；從已取消改回來 → 再扣一次（點數不夠就扣到 0，並記 admin_log）
  const usedCol = headers.indexOf(ORDER_REDEEM_PTS_COL) + 1;
  const doneCol = headers.indexOf(ORDER_REDEEM_DONE_COL) + 1;
  const used = usedCol ? Math.max(0, Number(sh.getRange(row, usedCol).getValue()) || 0) : 0;
  const done = doneCol ? Math.max(0, Number(sh.getRange(row, doneCol).getValue()) || 0) : 0;
  const redeemDelta = (doneCol && phone) ? ((status === "已取消" ? 0 : used) - done) : 0;   // >0 要再扣、<0 要退回

  // 先做「加回」的（退回折抵點數、補加集點），再做「扣掉」的，避免點數先被扣到 0 再加回而少算
  const idCol = headers.indexOf(ORDER_ID_COL) + 1;
  const oid = idCol ? String(sh.getRange(row, idCol).getValue() || "") : "";
  const by = "系統（訂單狀態：" + (status || "空白") + "）";
  if (redeemDelta < 0) pointsAdjust(ss, phone, -redeemDelta, { reason:"訂單取消，退回折抵點數", orderId:oid, by:by });
  if (delta > 0 && phone) pointsAdjust(ss, phone, delta, { reason: awarded ? "訂單數量增加，補加集點" : "訂單完成集點", orderId:oid, by:by });
  if (delta < 0 && phone) pointsAdjust(ss, phone, delta, { reason: target ? "訂單數量減少，扣回集點" : (status === "已取消" ? "訂單取消，扣回集點" : "訂單改回未完成，扣回集點"), orderId:oid, by:by });
  let newDone = done + Math.min(0, redeemDelta);
  if (redeemDelta > 0){
    SpreadsheetApp.flush();
    const have = readPoints(phone).points;
    const take = Math.min(have, redeemDelta);
    if (take > 0) pointsAdjust(ss, phone, -take, { reason:"訂單恢復，重新扣折抵點數", orderId:oid, by:by });
    newDone = done + take;
    if (take < redeemDelta){
      adminLog_(ss, "點數折抵", "訂單恢復時會員點數不足，少扣 " + (redeemDelta - take) + " 點（請自行斟酌補收）", oid || "第 " + row + " 列");
    }
  }
  if (redeemDelta !== 0) sh.getRange(row, doneCol).setValue(newDone);
  sh.getRange(row, awardedCol).setValue(phone ? target : awarded);
}

/* ========================= 出貨通知信（2026-10-17） =========================
 * 訂單狀態從「其他」改成「已完成」時，若會員有登記 Email，就自動寄一封「出貨通知」交易信（訂單編號、品項、包數、LINE 聯絡方式）。
 *   ・兩種改法都會寄：後台介面改狀態（adminUpdateOrder）、直接在試算表改「狀態」欄（需執行一次 setupShipNoticeTrigger()）。
 *     ※ 試算表內建的 onEdit 屬於「簡易觸發器」，Google 不允許它寄信，所以另外建一個「可安裝的編輯觸發器」專門寄信。
 *   ・每單只寄一次：寄出後在 orders 最右邊「出貨通知時間」欄記下時間，有值就不再寄。
 *     這欄第一次建立時，既有「已完成」的舊訂單會標「啟用前已完成（不寄）」，不會補寄舊單。
 *   ・這是交易通知，不看行銷同意；信裡不放任何行銷內容（不放新品、優惠、網站推廣連結）。
 *   ・寄信前檢查每日寄信額度；寄信失敗不影響加點與狀態更新，失敗原因寫進 admin_log。 */
const SHIP_NOTICE_COL = "出貨通知時間";
const SHIP_SKIP_MARK = "啟用前已完成（不寄）";
// LINE 聯絡連結（沿用網站 index.html 的 LINE_URL）；要換成官方帳號連結改這裡就好
const LINE_CONTACT_URL = "https://lin.ee/7Vr3OPf";

/* 取得「出貨通知時間」欄；第一次建立時把既有已完成訂單標成不寄（exceptRow＝正在處理的那列除外） */
function ensureShipCol_(sh, exceptRow){
  const c = ensureCol_(sh, SHIP_NOTICE_COL);
  if (c.created && sh.getLastRow() > 1){
    const head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(h => String(h).trim());
    const stI = head.indexOf("狀態");
    if (stI > -1){
      const n = sh.getLastRow() - 1;
      const st = sh.getRange(2, stI + 1, n, 1).getValues();
      sh.getRange(2, c.col, n, 1).setValues(st.map((r, i) => [String(r[0]).trim() === "已完成" && i + 2 !== exceptRow ? SHIP_SKIP_MARK : ""]));
    }
  }
  return c.col;
}

/* 寄出貨通知（呼叫端要已經在鎖裡）。回傳 sent／already／not_done／no_email／quota／failed */
function sendShipNotice_(ss, sh, row){
  const nCol = ensureShipCol_(sh, row);
  const head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(h => String(h).trim());
  const v = sh.getRange(row, 1, 1, head.length).getValues()[0];
  const at = n => head.indexOf(n);
  if (String(v[at("狀態")]).trim() !== "已完成") return "not_done";
  if (String(v[nCol - 1] == null ? "" : v[nCol - 1]).trim()) return "already";
  const orderId = at(ORDER_ID_COL) > -1 ? String(v[at(ORDER_ID_COL)] || "") : "";
  const target = orderId || ("orders 第 " + row + " 列");
  const m = lookupMember_(ss, v[at("手機")]);
  if (!m || !EMAIL_RE.test(String(m.email || "").trim())) return "no_email";
  let quota = 0;
  try{ quota = MailApp.getRemainingDailyQuota(); }catch(err){ quota = 0; }
  if (quota < 1){ adminLog_(ss, "出貨通知信", "未寄：今天的寄信額度已用完（明天把狀態改回待處理、再改成已完成即可補寄）", target); return "quota"; }
  const bags = Number(v[at("包數")]) || parseBags(v[at("訂購內容")]);
  const dripSets = orderDripSets_(at(DRIP_ORDER_COL) > -1 ? v[at(DRIP_ORDER_COL)] : "", v[at("訂購內容")]);
  const earned = at("已加點") > -1 ? Number(v[at("已加點")]) || 0 : 0;
  const rows = [];
  if (orderId) rows.push(["訂單編號", orderId]);
  rows.push(["品項", String(v[at("訂購內容")] || "")]);
  rows.push([dripSets ? "數量" : "包數", qtyText_(bags, dripSets)]);
  if (earned > 0) rows.push(["本次集點", earned + " 點（已存入您的會員帳戶）"]);
  try{
    sendBrandMail_({ to:String(m.email).trim(), name:m.name,
      subject:"【翔天然】您的咖啡豆已經出發了" + (orderId ? "（" + orderId + "）" : ""),
      intro:["謝謝您的訂購。您的咖啡豆已經包裝完成、寄出了。"],
      box:{ title:"訂單資訊", rows:rows },
      after:["每一批豆子都經過我們逐批手挑、用心烘焙，希望它能陪您度過許多自在的時刻。",
             "收到後如果有任何問題，或想聊聊怎麼沖比較好喝，都歡迎透過 LINE 告訴我們，我們會盡快回覆您。"],
      button:{ text:"用 LINE 聯繫我們", url:LINE_CONTACT_URL },
      note:"這是訂單出貨的交易通知，依您的訂單自動寄出。" });
  }catch(err){
    adminLog_(ss, "出貨通知信", "失敗：" + String(err).slice(0, 100), target);
    return "failed";
  }
  sh.getRange(row, nCol).setValue(new Date());
  adminLog_(ss, "出貨通知信", "已寄出", target);
  return "sent";
}

/* 可安裝的編輯觸發器（由 setupShipNoticeTrigger 建立）：在試算表把「狀態」改成「已完成」時寄出貨通知。
   加點仍由下面的 onEdit（簡易觸發器）負責，兩者互不影響。 */
function onOrderStatusEdit(e){
  try{
    if (!e || !e.range) return;
    const sh = e.range.getSheet();
    if (sh.getName() !== ORDERS_TAB) return;
    if (e.range.getNumRows() !== 1 || e.range.getNumColumns() !== 1) return;
    const row = e.range.getRow();
    if (row === 1) return;
    const headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(x => String(x).trim());
    if (e.range.getColumn() !== headers.indexOf("狀態") + 1) return;
    const now = String(e.value !== undefined ? e.value : e.range.getValue()).trim();
    if (now !== "已完成" || String(e.oldValue || "").trim() === "已完成") return;   // 只在「改成已完成」那一刻寄
    const lock = LockService.getScriptLock();
    lock.waitLock(20000);
    try{ sendShipNotice_(e.source || SpreadsheetApp.openById(SHEET_ID), sh, row); } finally { lock.releaseLock(); }
  }catch(err){
    try{ adminLog_(SpreadsheetApp.openById(SHEET_ID), "出貨通知信", "失敗：" + String(err).slice(0, 100), ""); }catch(e2){}
  }
}

/* 手動執行一次：建立「試算表改狀態 → 寄出貨通知」的觸發器；重複執行不會重複建立 */
function setupShipNoticeTrigger(){
  const exists = ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === "onOrderStatusEdit");
  if (exists){ Logger.log("出貨通知觸發器已經存在，不用再建立"); return "已存在"; }
  ScriptApp.newTrigger("onOrderStatusEdit").forSpreadsheet(SHEET_ID).onEdit().create();
  Logger.log("已建立出貨通知觸發器");
  return "已建立";
}

function onEdit(e){
  try{
    if (!e || !e.range) return;
    const sh = e.range.getSheet();
    if (sh.getName() !== ORDERS_TAB) return;
    if (e.range.getNumRows() !== 1 || e.range.getNumColumns() !== 1) return;   // 只處理單一儲存格編輯
    const row = e.range.getRow();
    if (row === 1) return;
    const headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(x => String(x).trim());
    const col = e.range.getColumn();
    if (col !== headers.indexOf("狀態") + 1 && col !== headers.indexOf("包數") + 1 && col !== headers.indexOf(DRIP_ORDER_COL) + 1) return;

    const lock = LockService.getScriptLock();
    lock.waitLock(20000);
    try{ syncOrderPoints(e.source, sh, row); } finally { lock.releaseLock(); }
  }catch(err){ /* 靜默失敗，不影響手動編輯 */ }
}


/* ========================= 管理者 API（管理者網頁 admin.html 使用） =========================
 * 密碼不寫在程式碼裡：Apps Script →「專案設定」→「指令碼屬性」新增  ADMIN_KEY = 你的密碼。
 * 全部走 POST：先 {action:"admin_login", key:"密碼"} 換短效憑證，之後 {action:"admin_xxx", token:"憑證", ...}
 * （過渡期仍接受舊版 {action:"admin_xxx", key:"密碼"}，見 ADMIN_LEGACY_KEY_OK） */
/* 成本分類（參考咖啡業常見損益表：銷貨成本 → 毛利 → 銷售費用／管理費用 → 淨利）
   舊資料用過的「生豆／濾紙／包裝袋／運費／其他」仍保留，會自動歸到對應的群組。 */
const COST_GROUPS = {
  "銷貨成本": ["生豆","烘焙代工／損耗","包裝袋","濾紙／掛耳包材","貼標／紙箱","樣品／試飲"],
  "銷售費用": ["運費","金流手續費","廣告行銷","平台／網站費用"],
  "管理費用": ["租金","水電瓦斯","人事薪資","設備／折舊","稅務會計","雜項"]
};
const COST_LEGACY = { "濾紙":"銷貨成本", "其他":"管理費用" };   // 舊分類名稱 → 群組（生豆／包裝袋／運費本來就在新清單裡）
const COST_CATEGORIES = [].concat(COST_GROUPS["銷貨成本"], COST_GROUPS["銷售費用"], COST_GROUPS["管理費用"], ["濾紙","其他"]);
const ORDER_STATUSES  = ["待處理","已完成","已取消"];
const WRITE_ACTIONS   = { admin_update_order:1, admin_add_cost:1, admin_delete_cost:1, admin_save_post:1, admin_delete_post:1, admin_upload_image:1, admin_member_update:1, admin_member_code:1, admin_points_adjust:1, admin_note_add:1, admin_note_status:1, admin_member_delete:1, admin_product_status:1,
  admin_draw_save:1, admin_draw_delete:1, admin_draw_lock:1, admin_draw_result:1, admin_draw_notify:1, admin_nianhuo_update:1, admin_nianhuo_config:1 };

/* ----- 後台認證（2026-10-17 強化）-----
 * ① 登入：admin.html 用密碼呼叫一次 admin_login，換一張「短效憑證」（ADMIN_SESSION_HOURS 小時），之後每個請求只帶憑證，
 *    瀏覽器不再保存密碼。憑證用既有的 SESSION_SECRET 做 HMAC 簽章，並綁定目前密碼的指紋：**一改 ADMIN_KEY，所有後台憑證立即失效**。
 * ② 密碼比對失敗：全站 10 分鐘內最多 ADMIN_MAX_FAILS 次，超過就暫停密碼登入（已登入、帶憑證的人不受影響）；每次失敗延遲 1.5 秒。
 * ③ admin_log 分頁：記錄時間、動作、結果、對象（只記會員編號或訂單編號），**不記密碼、不記手機或姓名**。 */
const ADMIN_SESSION_HOURS = 4;
const ADMIN_MAX_FAILS = 10;          // 全站 10 分鐘內密碼錯誤上限
const ADMIN_FAIL_WINDOW = 600;       // 秒
const ADMIN_LEGACY_KEY_OK = true;    // 過渡期：仍接受「每次帶密碼」的舊版後台頁；確認新版後台頁正常後可改成 false
const ADMIN_LOG_TAB = "admin_log";

function adminKeyPrint_(real){
  return Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, "admkey:" + real + ":" + secret_())).slice(0, 16);
}
function signAdminToken_(real){
  const exp = Math.floor(Date.now() / 1000) + ADMIN_SESSION_HOURS * 3600;
  return "adm." + exp + "." + hmac_("adm." + exp + "." + adminKeyPrint_(real));
}
function verifyAdminToken_(token){
  const p = String(token || "").split(".");
  if (p.length !== 3 || p[0] !== "adm" || !/^\d+$/.test(p[1])) return false;
  const real = PropertiesService.getScriptProperties().getProperty("ADMIN_KEY");
  if (!real) return false;
  if (Number(p[1]) < Date.now() / 1000) return false;
  return safeEq_(hmac_("adm." + p[1] + "." + adminKeyPrint_(real)), p[2]);
}

/* 密碼比對（含全站失敗限速與延遲）。回傳 { ok } 或 { ok:false, error:"unauthorized"|"locked" } */
function adminPassword_(key){
  const cache = CacheService.getScriptCache();
  const fails = Number(cache.get("adm_fail") || 0);
  if (fails >= ADMIN_MAX_FAILS) return { ok:false, error:"locked" };   // 暫停期間不比對密碼，猜對也沒用
  const real = PropertiesService.getScriptProperties().getProperty("ADMIN_KEY");
  if (real && safeEq_(String(key || ""), real)) return { ok:true, real:real };
  cache.put("adm_fail", String(fails + 1), ADMIN_FAIL_WINDOW);
  Utilities.sleep(1500);   // 拖慢暴力猜測
  try{
    const ss = SpreadsheetApp.openById(SHEET_ID);
    adminLog_(ss, "後台登入", fails + 1 >= ADMIN_MAX_FAILS ? "失敗（已達上限，暫停密碼登入 10 分鐘）" : "失敗（密碼錯誤）", "");
    if (fails + 1 === ADMIN_MAX_FAILS) MailApp.sendEmail(NOTIFY_EMAIL, "【翔天然】後台密碼錯誤次數過多", "10 分鐘內後台密碼錯了 " + ADMIN_MAX_FAILS + " 次，系統已暫停密碼登入 10 分鐘。\n如果不是你本人，建議到 Apps Script「指令碼屬性」更換 ADMIN_KEY。\n詳情請看試算表 admin_log 分頁。");
  }catch(err){ /* 記錄失敗不影響回應 */ }
  return { ok:false, error:"unauthorized" };
}

/* 後台操作紀錄：時間／動作／結果／對象（只放會員編號或訂單編號） */
function adminLogSheet_(ss){
  let sh = ss.getSheetByName(ADMIN_LOG_TAB);
  if (!sh){ sh = ss.insertSheet(ADMIN_LOG_TAB); sh.appendRow(["時間", "動作", "結果", "對象"]); }
  return sh;
}
function adminLog_(ss, action, result, target){
  try{ adminLogSheet_(ss).appendRow([ new Date(), safeText_(action, 40), safeText_(result, 120), safeText_(target || "", 40) ]); }
  catch(err){ /* 紀錄寫不進去不影響主要動作 */ }
}
/* 要記進 admin_log 的動作（讀取清單類太頻繁不記；看單一會員詳情會記，方便事後查誰看過誰的資料） */
const ADMIN_LOG_LABEL = {
  admin_update_order:"改訂單", admin_add_cost:"新增成本", admin_delete_cost:"刪除成本", admin_save_post:"儲存文章", admin_delete_post:"刪除文章",
  admin_upload_image:"上傳圖片（雲端硬碟）", admin_member_update:"修改會員資料", admin_member_code:"產生會員驗證碼", admin_points_adjust:"調整點數",
  admin_note_add:"新增客服紀錄", admin_note_status:"客服紀錄標記已處理", admin_member_delete:"刪除會員（匿名化）", admin_member_detail:"查看會員詳情",
  admin_cloudinary_sign:"取得圖片上傳簽章", admin_product_status:"改商品狀態",
  admin_nianhuo_update:"改年菜訂單", admin_nianhuo_config:"改年菜設定", admin_draw_save:"儲存抽獎期別", admin_draw_delete:"刪除抽獎期別", admin_draw_lock:"鎖定抽獎名單", admin_draw_result:"抽獎開獎", admin_draw_notify:"寄中獎通知"
};
/* 對象摘要：訂單 → 訂單編號（沒有編號才記列號）；會員 → 會員編號。絕不記手機、姓名 */
function adminTarget_(ss, d){
  if (d.orderId) return String(d.orderId).slice(0, 30);
  if (d.action === "admin_update_order" && d.row) return "orders 第 " + Number(d.row) + " 列";
  if (d.phone){ const m = lookupMember_(ss, d.phone); return m && m.id ? m.id : "（查無會員）"; }
  if (d.action === "admin_delete_cost" && d.row) return "costs 第 " + Number(d.row) + " 列";
  if (d.drawId) return "抽獎 " + String(d.drawId).slice(0, 8) + (d.action === "admin_draw_result" && !d.confirm ? "（試算）" : "");
  if (d.id) return "文章 " + String(d.id).slice(0, 12);
  return "";
}

function adminHandle(d){
  const ss = SpreadsheetApp.openById(SHEET_ID);
  let viaToken = verifyAdminToken_(d.token);
  if (!viaToken){
    if (d.token && !d.key) return { ok:false, error:"session_expired" };   // 憑證過期／密碼已更換：請重新登入
    if (!d.key) return { ok:false, error:"unauthorized" };
    if (d.action !== "admin_login" && !ADMIN_LEGACY_KEY_OK) return { ok:false, error:"unauthorized" };
    const pw = adminPassword_(d.key);
    if (!pw.ok) return pw;
    if (d.action === "admin_login"){
      adminLog_(ss, "後台登入", "成功", "");
      return { ok:true, token:signAdminToken_(pw.real), hours:ADMIN_SESSION_HOURS, categories:COST_CATEGORIES, groups:COST_GROUPS, legacy:COST_LEGACY, statuses:ORDER_STATUSES, noteCategories:NOTE_CATEGORIES };
    }
  }
  const label = ADMIN_LOG_LABEL[d.action];
  const target = label ? adminTarget_(ss, d) : "";   // 先算好對象（刪除會員之後就查不到編號了）
  const r = adminDispatch_(ss, d);
  if (label) adminLog_(ss, label + (viaToken ? "" : "（舊版密碼方式）"), r && r.ok ? "成功" : "失敗：" + String(r && r.error || ""), (r && r.orderId) || target);
  return r;
}

function adminDispatch_(ss, d){
  // 只有「寫入」才需要排隊上鎖；讀取不鎖，才不會被別的請求卡住
  const lock = WRITE_ACTIONS[d.action] ? LockService.getScriptLock() : null;
  if (lock) lock.waitLock(20000);
  try{
    if (d.action === "admin_ping" || d.action === "admin_login") return { ok:true, categories:COST_CATEGORIES, groups:COST_GROUPS, legacy:COST_LEGACY, statuses:ORDER_STATUSES, noteCategories:NOTE_CATEGORIES };
    // 一次回傳後台需要的全部資料（原本要連線 3 次，現在 1 次）
    if (d.action === "admin_all") return { ok:true, orders:adminListOrders(ss), costs:adminListCosts(ss), posts:listPosts(ss, "", false) };
    if (d.action === "admin_orders") return { ok:true, orders:adminListOrders(ss) };
    if (d.action === "admin_members") { ensureMemberSchema_(ss, false); return { ok:true, members:adminMembers(ss), warnings:memberWarnings_(ss) }; }
    if (d.action === "admin_member_detail") { ensureMemberSchema_(ss, false); return adminMemberDetail(ss, d); }
    if (d.action === "admin_flavor_summary") return { ok:true, items:adminFlavorSummary(ss) };
    if (d.action === "admin_products") return { ok:true, items:adminProducts(ss) };
    if (d.action === "admin_traffic") return adminTraffic_(d, ss);
    if (d.action === "admin_product_status") return adminProductStatus(ss, d);
    if (d.action === "admin_member_update") return adminMemberUpdate(ss, d);
    if (d.action === "admin_note_add") return adminNoteAdd(ss, d);
    if (d.action === "admin_note_status") return adminNoteStatus(ss, d);
    if (d.action === "admin_member_delete") return adminMemberDelete(ss, d);
    if (d.action === "admin_member_code") return adminMemberCode(ss, d);
    if (d.action === "admin_points_adjust") return adminPointsAdjust(ss, d);
    if (d.action === "admin_update_order") return adminUpdateOrder(ss, d);
    if (d.action === "admin_costs") return { ok:true, costs:adminListCosts(ss) };
    if (d.action === "admin_add_cost") return adminAddCost(ss, d);
    if (d.action === "admin_delete_cost") return adminDeleteCost(ss, d);
    if (d.action === "admin_posts") return { ok:true, posts:listPosts(ss, String(d.site || ""), false) };
    if (d.action === "admin_save_post") return adminSavePost(ss, d);
    if (d.action === "admin_delete_post") return adminDeletePost(ss, d);
    if (d.action === "admin_upload_image") return adminUploadImage(d);
    if (d.action === "admin_cloudinary_sign") return adminCloudinarySign_();
    if (d.action === "admin_nianhuo") return adminNianhuo(ss);
    if (d.action === "admin_nianhuo_update") return adminNianhuoUpdate(ss, d);
    if (d.action === "admin_nianhuo_config") return adminNianhuoConfig(d);
    if (d.action === "admin_draws") return adminDraws(ss);
    if (d.action === "admin_draw_save") return adminDrawSave(ss, d);
    if (d.action === "admin_draw_delete") return adminDrawDelete(ss, d);
    if (d.action === "admin_draw_lock") return adminDrawLock(ss, d);
    if (d.action === "admin_draw_result") return adminDrawResult(ss, d);
    if (d.action === "admin_draw_notify") return adminDrawNotify(ss, d);
    return { ok:false, error:"unknown admin action" };
  } finally { if (lock) lock.releaseLock(); }
}

/* ========================= 後台：會員管理 =========================
 * admin_members        → 全部會員＋購買統計（訂單數、累計消費、購買頻率、最近下單、點數、資料異動）
 * admin_member_detail  → 單一會員的訂單明細與資料異動紀錄
 * admin_member_update  → 管理者修改會員資料（姓名／地區／Email），會記進 member_log
 * admin_member_code    → 產生一次性驗證碼（6 小時有效），給沒有 Email 的會員自己查看資料用
 * admin_points_adjust  → 手動加／扣點數（要填原因，會記進 member_log） */
/* ----- 客服／備註紀錄（member_notes）：用「分類」整理問題，內容簡短，避免把大量敏感內容寫進自由文字 ----- */
const NOTES_TAB = "member_notes";
const NOTE_CATEGORIES = ["物流配送", "商品品質", "使用方式", "退款退貨", "訂單問題", "其他", "一般備註"];
function notesSheet_(ss){
  let sh = ss.getSheetByName(NOTES_TAB);
  if (!sh){ sh = ss.insertSheet(NOTES_TAB); sh.appendRow(["時間", "會員編號", "分類", "內容", "狀態", "需追蹤", "處理時間"]); }
  return sh;
}
function parseItems_(text){   // 「Snow Bloom x2、耳掛 琉璃光 x3組」→ {"Snow Bloom":2, "耳掛 琉璃光":3}
  const out = {};
  String(text || "").split("、").forEach(seg => {
    const m = seg.trim().match(/^(.+?)\s*[x×]\s*(\d+)\s*組?$/i);
    if (m) out[m[1].trim()] = (out[m[1].trim()] || 0) + Number(m[2]);
  });
  return out;
}

/* 跟前端 index.html 的 describePref() 算法一致：用「喜歡(4~5星)的豆子」五軸平均，
   找出明顯偏高／偏低的面向，讓店家在後台一眼看出這位會員大概喜歡什麼風味。 */
const AXIS_LABEL_ = { aroma:"香氣", acidity:"酸質", sweetness:"甜感", body:"醇厚度", bitterness:"苦味" };
function describePref_(sums, n){
  if (!n) return "";
  const rows = FLAVOR_AXES.map(k => ({ label: AXIS_LABEL_[k], dev: (sums[k] / n) - 3 }));
  rows.sort((a, b) => b.dev - a.dev);
  const high = rows.filter(r => r.dev >= 0.4).slice(0, 2).map(r => r.label);
  const low = rows.filter(r => r.dev <= -0.4).slice(-2).map(r => r.label);
  const parts = [];
  if (high.length) parts.push("偏" + high.join("、"));
  if (low.length) parts.push("低" + low.join("、"));
  return parts.length ? parts.join("、") : "口味均衡";
}

function adminMembers(ss){
  const msh = ss.getSheetByName(MEMBERS_TAB);
  if (!msh || msh.getLastRow() < 2) return [];
  const rows = msh.getDataRange().getValues();
  const head = rows[0].map(h => String(h).trim());
  const ix = n => head.indexOf(n);

  const byKey = {};
  readOrders_(ss).forEach(o => { if (o.key) (byKey[o.key] = byKey[o.key] || []).push(o); });

  const pts = {};
  const psh = ss.getSheetByName(POINTS_TAB);
  if (psh && psh.getLastRow() > 1){
    const prow = psh.getDataRange().getValues();
    const remI = prow[0].map(h => String(h).trim()).indexOf(POINT_REMIND_COL);   // 到期提醒寄過的到期日（D-049）
    prow.slice(1).forEach(r => {
      const k = normPhone_(r[0]); if (!k) return;
      const rem = remI > -1 ? r[remI] : "";
      pts[k] = { points:Number(r[1]) || 0, expiry:r[2] ? new Date(r[2]) : null, reminded: rem instanceof Date ? twDay_(rem) : String(rem || "").trim() };
    });
  }
  const rv = {};   // {手機: {count, likedCount, likedSums:{五軸}}}，給「評分次數」與「風味偏好」用
  const rsh = ss.getSheetByName(REVIEWS_TAB);
  if (rsh && rsh.getLastRow() > 1) rsh.getDataRange().getValues().slice(1).forEach(r => {
    const k = normPhone_(r[1]); if (!k) return;
    const o = rv[k] || (rv[k] = { count:0, likedCount:0, likedSums:{ aroma:0, acidity:0, sweetness:0, body:0, bitterness:0 } });
    o.count++;
    const liked = Number(r[8]) || 0;
    if (liked >= 4){
      o.likedCount++;
      FLAVOR_AXES.forEach((axis, i) => { o.likedSums[axis] += Number(r[3 + i]) || 0; });
    }
  });
  const lg = {};
  const lsh = ss.getSheetByName(MEMBER_LOG_TAB);
  if (lsh && lsh.getLastRow() > 1) lsh.getDataRange().getValues().slice(1).forEach(r => {
    const k = normPhone_(r[1]); if (!k) return;
    const t = r[0] ? new Date(r[0]) : null;
    const o = lg[k] || (lg[k] = { n:0, last:null });
    o.n++; if (t && (!o.last || t > o.last)) o.last = t;
  });
  const openNotes = {};
  const nsh = ss.getSheetByName(NOTES_TAB);
  if (nsh && nsh.getLastRow() > 1) nsh.getDataRange().getValues().slice(1).forEach(r => {
    if (String(r[4]) === "待處理") openNotes[String(r[1])] = (openNotes[String(r[1])] || 0) + 1;
  });

  const now = new Date(), seen = {}, out = [];
  for (let i = 1; i < rows.length; i++){
    const r = rows[i], key = normPhone_(r[2]);
    if (!key || seen[key]) continue;           // 同一支手機重複列只算一次（已刪除的會員手機是空的，也會被略過）
    if (ix("狀態") > -1 && String(r[ix("狀態")]).trim() === "已刪除") continue;
    seen[key] = 1;
    const mine = byKey[key] || [];
    const all = mine.filter(o => o.status !== "已取消");
    const done = all.filter(o => o.status === "已完成" && o.time).sort((a, b) => a.time - b.time);
    const spent = done.reduce((s, o) => s + o.total, 0);
    const gap = done.length >= 2 ? Math.round((done[done.length - 1].time - done[0].time) / 86400000 / (done.length - 1)) : 0;
    const timed = all.filter(o => o.time);
    const last = timed.reduce((m, o) => (!m || o.time > m) ? o.time : m, null);
    const first = timed.reduce((m, o) => (!m || o.time < m) ? o.time : m, null);
    const items = {};
    done.forEach(o => { const it = parseItems_(o.items); Object.keys(it).forEach(k => items[k] = (items[k] || 0) + it[k]); });
    const top = Object.keys(items).sort((a, b) => items[b] - items[a]).slice(0, 2).map(k => k + "×" + items[k]).join("、");
    const p = pts[key] || { points:0, expiry:null };
    const expired = p.expiry && now > p.expiry;
    const id = ix("會員編號") > -1 ? String(r[ix("會員編號")] || "") : "";
    out.push({
      id: id, joined: r[0] ? new Date(r[0]).toISOString() : "",
      name: String(r[1] || ""), phone: String(r[2] || ""), city: String(r[3] || ""), email: String(r[4] || ""),
      source: ix("來源") > -1 ? String(r[ix("來源")] || "") : "",
      consent: ix("行銷同意") > -1 && isTrue_(r[ix("行銷同意")]),
      consentAt: ix("同意時間") > -1 && r[ix("同意時間")] ? new Date(r[ix("同意時間")]).toISOString() : "",
      updated: ix("更新時間") > -1 && r[ix("更新時間")] ? new Date(r[ix("更新時間")]).toISOString() : "",
      orders: all.length, done: done.length, cancelled: mine.length - all.length,
      spent: spent, avg: done.length ? Math.round(spent / done.length) : 0,
      bags: done.reduce((s, o) => s + o.bags, 0), topItems: top,
      gapDays: gap,                                                             // 平均每隔幾天買一次（至少 2 次已完成訂單才算）
      orders90: done.filter(o => now - o.time <= 90 * 86400000).length,       // 近 90 天已完成訂單數
      firstOrder: first ? first.toISOString() : "", lastOrder: last ? last.toISOString() : "",
      points: expired ? 0 : p.points, pointsExpiry: p.expiry ? p.expiry.toISOString() : "",
      pointsReminded: !expired && p.reminded && p.expiry && p.reminded === twDay_(p.expiry) ? p.reminded : "",   // 這次到期日的提醒信已寄出
      reviews: rv[key] ? rv[key].count : 0, likedReviews: rv[key] ? rv[key].likedCount : 0,
      flavorPref: rv[key] ? describePref_(rv[key].likedSums, rv[key].likedCount) : "",
      openNotes: openNotes[id] || 0,
      changes: lg[key] ? lg[key].n : 0, lastChange: lg[key] && lg[key].last ? lg[key].last.toISOString() : ""
    });
  }
  return out;
}

function adminMemberDetail(ss, d){
  const key = normPhone_(d.phone);
  const m = lookupMember_(ss, d.phone);
  if (!key || !m) return { ok:false, error:"not found" };
  const orders = readOrders_(ss).filter(o => o.key === key).sort((a, b) => (b.time || 0) - (a.time || 0)).slice(0, 200).map(orderView_);
  const log = [];
  const lsh = ss.getSheetByName(MEMBER_LOG_TAB);
  if (lsh && lsh.getLastRow() > 1) lsh.getDataRange().getValues().slice(1).forEach(r => {
    if (normPhone_(r[1]) !== key) return;
    log.push({ time: r[0] ? new Date(r[0]).toISOString() : "", field:String(r[2] || ""), oldV:String(r[3] || ""), newV:String(r[4] || ""), by:String(r[5] || ""), note:String(r[6] || "") });
  });
  log.sort((a, b) => b.time.localeCompare(a.time));
  const notes = [];
  const nsh = ss.getSheetByName(NOTES_TAB);
  if (nsh && nsh.getLastRow() > 1 && m.id) nsh.getDataRange().getValues().slice(1).forEach((r, i) => {
    if (String(r[1]) !== m.id) return;
    notes.push({ row: i + 2, time: r[0] ? new Date(r[0]).toISOString() : "", category:String(r[2] || ""), text:String(r[3] || ""), status:String(r[4] || ""), follow:String(r[5]) === "是", doneAt: r[6] ? new Date(r[6]).toISOString() : "" });
  });
  notes.sort((a, b) => b.time.localeCompare(a.time));
  // 會員基本資料（含同意狀態），給後台顯示與「匯出此會員全部資料」（個資法的查詢請求）用
  const sh = ss.getSheetByName(MEMBERS_TAB), row = findMemberRow_(sh, key);
  const cols = memberCols_(sh);
  const v = sh.getRange(row, 1, 1, Math.max(sh.getLastColumn(), 5)).getValues()[0];
  const profile = { id:m.id, name:m.name, phone:String(v[2]), city:m.city, email:m.email, joined: v[0] ? new Date(v[0]).toISOString() : "",
    consent:m.consent, consentAt: cols["同意時間"] && v[cols["同意時間"] - 1] ? new Date(v[cols["同意時間"] - 1]).toISOString() : "",
    source: cols["來源"] ? String(v[cols["來源"] - 1] || "") : "", status: cols["狀態"] ? String(v[cols["狀態"] - 1] || "正常") : "正常" };
  return { ok:true, profile:profile, orders:orders, log:log.slice(0, 100), notes:notes, reviews:getMyReviews(d.phone), pointLog:readPointLog_(ss, d.phone) };
}

function adminNoteAdd(ss, d){
  const m = lookupMember_(ss, d.phone);
  const text = safeText_(d.text, 120);
  if (!m || !m.id) return { ok:false, error:"not found" };
  if (NOTE_CATEGORIES.indexOf(d.category) < 0) return { ok:false, error:"bad category" };
  if (!text) return { ok:false, error:"text required" };
  const follow = isTrue_(d.follow) && d.category !== "一般備註";
  notesSheet_(ss).appendRow([ new Date(), m.id, d.category, text, follow ? "待處理" : "已記錄", follow ? "是" : "否", "" ]);
  return { ok:true };
}
function adminNoteStatus(ss, d){
  const sh = notesSheet_(ss), row = Number(d.row), m = lookupMember_(ss, d.phone);
  if (!m || !row || row < 2 || row > sh.getLastRow()) return { ok:false, error:"bad row" };
  if (String(sh.getRange(row, 2).getValue()) !== m.id) return { ok:false, error:"資料已變動，請重新整理" };
  sh.getRange(row, 5).setValue("已處理");
  sh.getRange(row, 7).setValue(new Date());
  return { ok:true };
}

/* 依個資法刪除（匿名化）：清除姓名、手機、Email、地區等可識別資料，保留會員編號、訂單金額／品項（帳務需要）、去識別的評分。
   必須輸入該會員的編號確認。刪除後同一支手機可以重新註冊成新會員。 */
function adminMemberDelete(ss, d){
  const key = normPhone_(d.phone);
  const m = lookupMember_(ss, d.phone);
  if (!key || !m || !m.id) return { ok:false, error:"not found" };
  if (String(d.confirm || "").trim() !== m.id) return { ok:false, error:"confirm mismatch" };
  const cols = ensureMemberSchema_(ss, true);
  const msh = ss.getSheetByName(MEMBERS_TAB), row = findMemberRow_(msh, key);
  const DEL = "(已刪除)";
  // 會員資料
  msh.getRange(row, 2).setValue(DEL);
  setTextCell(msh, row, 3, "");
  msh.getRange(row, 4).setValue("");
  msh.getRange(row, 5).setValue("");
  msh.getRange(row, cols["行銷同意"]).setValue(false);
  msh.getRange(row, cols["同意時間"]).setValue("");
  msh.getRange(row, cols["狀態"]).setValue("已刪除");
  msh.getRange(row, ensureCol_(msh, "更新時間").col).setValue(new Date());
  // 訂單：保留金額與品項（報稅對帳），拿掉姓名、手機、地區
  const osh = ss.getSheetByName(ORDERS_TAB);
  if (osh && osh.getLastRow() > 1){
    const rows = osh.getDataRange().getValues();
    const head = rows[0].map(h => String(h).trim());
    const pI = head.indexOf("手機"), nI = head.indexOf("姓名"), aI = head.indexOf("寄送地址") > -1 ? head.indexOf("寄送地址") : head.indexOf("所在地區");
    for (let r = 1; r < rows.length; r++){
      if (normPhone_(rows[r][pI]) !== key) continue;
      if (nI > -1) osh.getRange(r + 1, nI + 1).setValue(DEL);
      if (aI > -1) osh.getRange(r + 1, aI + 1).setValue("");
      setTextCell(osh, r + 1, pI + 1, "");
    }
  }
  // 點數：刪除（由下往上刪，列號才不會跑掉）
  const psh = ss.getSheetByName(POINTS_TAB);
  if (psh && psh.getLastRow() > 1){
    const rows = psh.getDataRange().getValues();
    for (let r = rows.length - 1; r >= 1; r--) if (normPhone_(rows[r][0]) === key) psh.deleteRow(r + 1);
  }
  // 點數明細：保留加扣紀錄（對帳用），去掉手機
  const plsh = ss.getSheetByName(POINT_LOG_TAB);
  if (plsh && plsh.getLastRow() > 1){
    const rows = plsh.getDataRange().getValues();
    for (let r = 1; r < rows.length; r++) if (normPhone_(rows[r][1]) === key) setTextCell(plsh, r + 1, 2, "");
  }
  // 評分：保留分數（統計用），去掉手機
  const rsh = ss.getSheetByName(REVIEWS_TAB);
  if (rsh && rsh.getLastRow() > 1){
    const rows = rsh.getDataRange().getValues();
    for (let r = 1; r < rows.length; r++) if (normPhone_(rows[r][1]) === key) setTextCell(rsh, r + 1, 2, "");
  }
  // 異動紀錄：拿掉手機，並把姓名／手機／Email／地區的新舊值遮掉
  const lsh = ss.getSheetByName(MEMBER_LOG_TAB);
  if (lsh && lsh.getLastRow() > 1){
    const rows = lsh.getDataRange().getValues();
    for (let r = 1; r < rows.length; r++){
      if (normPhone_(rows[r][1]) !== key) continue;
      setTextCell(lsh, r + 1, 2, "");
      if (["姓名", "手機", "Email", "所在地區"].indexOf(String(rows[r][2])) > -1){ lsh.getRange(r + 1, 4).setValue(DEL); lsh.getRange(r + 1, 5).setValue(DEL); }
    }
  }
  // 客服紀錄：整筆刪除（內容可能含個人資訊）
  const nsh = ss.getSheetByName(NOTES_TAB);
  if (nsh && nsh.getLastRow() > 1){
    const rows = nsh.getDataRange().getValues();
    for (let r = rows.length - 1; r >= 1; r--) if (String(rows[r][1]) === m.id) nsh.deleteRow(r + 1);
  }
  logChange_(ss, "", "刪除會員資料", "", "已匿名化（保留編號 " + m.id + "）", "管理者", safeText_(d.reason || "依當事人要求", 60));
  return { ok:true, id:m.id };
}

function adminMemberUpdate(ss, d){
  const key = normPhone_(d.phone);
  if (!key) return { ok:false, error:"bad phone" };
  // d.phone 是「要找的會員」；要改成的新號碼用 d.newPhone
  return applyMemberEdit_(ss, key, Object.assign({}, d, { phone: d.newPhone }), "管理者");
}

function adminMemberCode(ss, d){
  const key = normPhone_(d.phone);
  const m = lookupMember_(ss, d.phone);
  if (!key || !m) return { ok:false, error:"not found" };
  const code = newCode_();
  storeCode_(key, code, 21600);   // CacheService 上限 6 小時
  logChange_(ss, String(d.phone), "驗證碼", "", "店家已發出", "管理者", "供會員自行查看／補登資料（驗證碼本身不記錄）");
  return { ok:true, code:code, hours:6 };
}

function adminPointsAdjust(ss, d){
  const key = normPhone_(d.phone);
  const delta = Math.trunc(Number(d.delta));
  const reason = safeText_(d.reason, 60);
  if (!key || !lookupMember_(ss, d.phone)) return { ok:false, error:"not found" };
  if (!delta || Math.abs(delta) > 1000) return { ok:false, error:"bad delta" };
  if (!reason) return { ok:false, error:"reason required" };
  const before = readPoints(d.phone).points;
  pointsAdjust(ss, d.phone, delta, { reason:"店家調整：" + reason, by:"管理者" });
  const after = readPoints(d.phone).points;
  logChange_(ss, String(d.phone), "點數", String(before), String(after), "管理者", reason);
  return { ok:true, points:after };
}

function adminListOrders(ss){
  const sh = ss.getSheetByName(ORDERS_TAB);
  if (!sh || sh.getLastRow() < 2) return [];
  const rows = sh.getDataRange().getValues();
  const head = rows[0].map(h => String(h).trim());
  const at = n => head.indexOf(n);
  const out = [];
  for (let i = 1; i < rows.length; i++){
    const r = rows[i];
    if (!r[at("訂購內容")] && !r[at("金額")]) continue;
    out.push(Object.assign({
      row: i + 1,
      orderId: at(ORDER_ID_COL) > -1 ? String(r[at(ORDER_ID_COL)] || "") : "",
      time: r[at("建立時間")] ? new Date(r[at("建立時間")]).toISOString() : "",
      name: String(r[at("姓名")] || ""),
      phone: String(r[at("手機")] || ""),
      city: String(r[at(head.indexOf("寄送地址") > -1 ? "寄送地址" : "所在地區")] || ""),
      items: String(r[at("訂購內容")] || ""),
      total: Number(r[at("金額")]) || 0,
      status: String(r[at("狀態")] || "待處理"),
      bags: Number(r[at("包數")]) || 0,
      dripSets: orderDripSets_(r[at(DRIP_ORDER_COL)], r[at("訂購內容")]),
      awarded: Number(r[at("已加點")]) || 0
    }, orderMoney_(r, at)));
  }
  return out.reverse();   // 新的在前
}
/* 訂單的金額明細（D-047）：原價、點數折抵、使用點數、調整金額與原因。舊訂單沒有「商品金額」時，用 實收 + 折抵 − 調整 推回原價 */
function orderMoney_(r, at){
  const num = n => at(n) > -1 ? Number(r[at(n)]) || 0 : 0;
  const total = num("金額"), discount = num(ORDER_REDEEM_COL), adjust = num(ORDER_ADJ_COL);
  const gross = num(ORDER_GROSS_COL) || (total + discount - adjust);
  return { gross:gross, discount:discount, usedPoints:num(ORDER_REDEEM_PTS_COL), adjust:adjust,
           adjustNote: at(ORDER_ADJ_NOTE_COL) > -1 ? String(r[at(ORDER_ADJ_NOTE_COL)] || "") : "" };
}

/* 後台調整訂單金額（D-047）：金額 = 商品金額 − 點數折抵 + 調整金額（最低 0）。調整不是 0 時一定要有原因。沒變就不寫。 */
function applyOrderAdjust_(ss, sh, row, adj, note, orderId){
  const grossC = ensureCol_(sh, ORDER_GROSS_COL).col;
  const adjC = ensureCol_(sh, ORDER_ADJ_COL).col;
  const noteC = ensureCol_(sh, ORDER_ADJ_NOTE_COL).col;
  const headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(x => String(x).trim());
  const totalC = headers.indexOf("金額") + 1, redeemC = headers.indexOf(ORDER_REDEEM_COL) + 1;
  if (!totalC) return;
  const total = Number(sh.getRange(row, totalC).getValue()) || 0;
  const oldAdj = Number(sh.getRange(row, adjC).getValue()) || 0;
  const oldNote = String(sh.getRange(row, noteC).getValue() || "");
  const discount = redeemC ? Number(sh.getRange(row, redeemC).getValue()) || 0 : 0;
  let gross = Number(sh.getRange(row, grossC).getValue()) || 0;
  if (!(gross > 0)){ gross = total + discount - oldAdj; sh.getRange(row, grossC).setValue(gross); }   // 舊訂單第一次調整：先把原價記下來
  if (!adj) note = "";
  if (adj === oldAdj && note === oldNote) return;
  const newTotal = Math.max(0, gross - discount + adj);
  sh.getRange(row, adjC).setValue(adj || "");
  sh.getRange(row, noteC).setValue(note);
  sh.getRange(row, totalC).setValue(newTotal);
  const sign = n => (n > 0 ? "+" : n < 0 ? "−" : "") + Math.abs(n);
  adminLog_(ss, "調整訂單金額", "NT$ " + total + " → " + newTotal + "（調整 " + sign(oldAdj) + " → " + sign(adj) + (note ? "，" + note : "") + "）", orderId || ("第 " + row + " 列"));
}

/* 後台改單（2026-10-17）：以「訂單編號」定位，不再只靠列號（試算表排序或刪列後列號會變，可能改錯單、加錯點）。
   寫入前再核對一次那一列的編號；對不上就拒絕，請店主重新整理。
   還沒補編號的舊訂單（沒跑 backfillOrderIds 前）才退回用列號，並核對訂購內容一致。 */
const ORDER_STALE = "資料已變動，請重新整理後再改";
function adminUpdateOrder(ss, d){
  const sh = ss.getSheetByName(ORDERS_TAB);
  if (!sh) return { ok:false, error:"bad row" };
  const headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(x => String(x).trim());
  const idI = headers.indexOf(ORDER_ID_COL);
  let row;
  if (d.orderId){
    row = findOrderRow_(sh, d.orderId);
    if (!row) return { ok:false, error:ORDER_STALE };
    if (String(sh.getRange(row, idI + 1).getValue()).trim() !== String(d.orderId).trim()) return { ok:false, error:ORDER_STALE };   // 寫入前核對
  } else {
    row = Number(d.row);
    if (!row || row < 2 || row > sh.getLastRow()) return { ok:false, error:"bad row" };
    // 這列已經有編號，代表後台畫面是舊的（或是舊版後台頁）：請重新整理，改用編號定位
    if (idI > -1 && String(sh.getRange(row, idI + 1).getValue()).trim()) return { ok:false, error:ORDER_STALE };
    const iI = headers.indexOf("訂購內容");
    if (d.items !== undefined && iI > -1 && String(sh.getRange(row, iI + 1).getValue()) !== String(d.items)) return { ok:false, error:ORDER_STALE };
  }
  const prevStatus = String(sh.getRange(row, headers.indexOf("狀態") + 1).getValue()).trim();
  if (d.status !== undefined){
    if (ORDER_STATUSES.indexOf(d.status) < 0) return { ok:false, error:"bad status" };
  }
  let b, ds;
  if (d.bags !== undefined){
    b = Math.floor(Number(d.bags));
    if (!(b >= 0)) return { ok:false, error:"bad bags" };
  }
  if (d.dripSets !== undefined && d.dripSets !== null && d.dripSets !== ""){
    ds = Math.floor(Number(d.dripSets));
    if (!(ds >= 0)) return { ok:false, error:"bad dripSets" };
  }
  let adj, adjNote = "";
  if (d.adjust !== undefined && d.adjust !== null && d.adjust !== ""){
    adj = Math.trunc(Number(d.adjust));
    if (!isFinite(adj) || Math.abs(adj) > 100000) return { ok:false, error:"bad adjust" };
    adjNote = safeText_(d.adjustNote, 60);
    if (adj !== 0 && !adjNote) return { ok:false, error:"請填調整原因" };
  }
  // 檢查都過了才寫入
  if (d.status !== undefined) sh.getRange(row, headers.indexOf("狀態") + 1).setValue(d.status);
  if (d.bags !== undefined) sh.getRange(row, headers.indexOf("包數") + 1).setValue(b);
  if (ds !== undefined) sh.getRange(row, ensureCol_(sh, DRIP_ORDER_COL).col).setValue(ds);
  if (adj !== undefined) applyOrderAdjust_(ss, sh, row, adj, adjNote, d.orderId ? String(d.orderId) : "");
  syncOrderPoints(ss, sh, row);   // 程式改儲存格不會觸發 onEdit，所以這裡主動對帳
  // 出貨通知：只在「改成已完成」那一刻寄；寄信任何問題都不影響上面已完成的狀態與加點
  let shipNotice = "";
  if (d.status === "已完成" && prevStatus !== "已完成"){
    try{ shipNotice = sendShipNotice_(ss, sh, row); }
    catch(err){ shipNotice = "failed"; adminLog_(ss, "出貨通知信", "失敗：" + String(err).slice(0, 100), d.orderId || ""); }
  }
  return { ok:true, orderId: d.orderId ? String(d.orderId) : "", shipNotice:shipNotice };
}

function costsSheet(ss){
  let c = ss.getSheetByName(COSTS_TAB) || ss.insertSheet(COSTS_TAB);
  if (c.getLastRow() === 0) c.appendRow(["日期","項目","分類","金額","備註"]);
  return c;
}

function adminListCosts(ss){
  const sh = costsSheet(ss);
  if (sh.getLastRow() < 2) return [];
  const rows = sh.getRange(2, 1, sh.getLastRow() - 1, 5).getValues();
  const out = [];
  rows.forEach((r, i) => {
    if (!r[1] && !r[3]) return;
    const dt = r[0] instanceof Date ? r[0] : new Date(r[0]);
    out.push({
      row: i + 2,
      date: isNaN(dt) ? "" : Utilities.formatDate(dt, "Asia/Taipei", "yyyy-MM-dd"),
      item: String(r[1] || ""), category: String(r[2] || "其他"),
      amount: Number(r[3]) || 0, note: String(r[4] || "")
    });
  });
  return out.reverse();
}

function adminAddCost(ss, d){
  const amount = Number(d.amount);
  if (!(amount > 0) || !d.item) return { ok:false, error:"item/amount required" };
  const cat = COST_CATEGORIES.indexOf(d.category) > -1 ? d.category : "其他";
  if (amount > 100000000) return { ok:false, error:"amount too large" };
  const m = String(d.date || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const dt = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date();
  costsSheet(ss).appendRow([ dt, String(d.item), cat, amount, String(d.note || "") ]);
  return { ok:true };
}

function adminDeleteCost(ss, d){
  const sh = costsSheet(ss);
  const row = Number(d.row);
  if (!row || row < 2 || row > sh.getLastRow()) return { ok:false, error:"bad row" };
  // 用列號刪除前，先核對那一列的項目名稱，避免另一個視窗資料過期時刪到別筆
  if (d.item !== undefined && String(sh.getRange(row, 2).getValue()) !== String(d.item)) return { ok:false, error:"資料已變動，請重新整理後再刪" };
  sh.deleteRow(row);
  return { ok:true };
}


/* ========================= 行銷推廣站：文章 / 圖片 / 影音 =========================
 * 多個獨立站共用同一個「posts」分頁，用「站台代號 site」區分（例如 xiang、class）。
 * 公開讀取：GET ?action=posts&site=xxx（只回傳狀態＝發佈的文章）
 * 管理：admin.html「內容」分頁（需 ADMIN_KEY）。圖片上傳到你的 Google 雲端硬碟「行銷站圖片」資料夾。 */
const POSTS_TAB = "posts";
const POST_HEAD = ["id","site","時間","標題","分類","摘要","內文","封面圖","影音","狀態"];
const IMAGE_FOLDER = "行銷站圖片";

function postsSheet(ss){
  let s = ss.getSheetByName(POSTS_TAB) || ss.insertSheet(POSTS_TAB);
  if (s.getLastRow() === 0) s.appendRow(POST_HEAD);
  return s;
}
function postRowToObj(r, row){
  return {
    row: row, id:String(r[0]), site:String(r[1]),
    time: r[2] ? new Date(r[2]).toISOString() : "",
    title:String(r[3]||""), category:String(r[4]||""), summary:String(r[5]||""),
    body:String(r[6]||""), cover:String(r[7]||""), media:String(r[8]||""),
    status:String(r[9]||"草稿")
  };
}
function listPosts(ss, site, onlyPublished){
  const sh = postsSheet(ss);
  if (sh.getLastRow() < 2) return [];
  const rows = sh.getRange(2, 1, sh.getLastRow() - 1, POST_HEAD.length).getValues();
  const out = [];
  rows.forEach((r, i) => {
    if (!r[0]) return;
    if (site && String(r[1]) !== site) return;
    if (onlyPublished && String(r[9]) !== "發佈") return;
    const o = postRowToObj(r, i + 2);
    if (onlyPublished) delete o.row;
    out.push(o);
  });
  out.sort((a, b) => b.time.localeCompare(a.time));
  return out;
}
function getPosts(site){
  return listPosts(SpreadsheetApp.openById(SHEET_ID), String(site || ""), true);
}

function adminSavePost(ss, d){
  const site = String(d.site || "").trim().replace(/[^\w-]/g, "");
  const title = String(d.title || "").trim();
  if (!site || !title) return { ok:false, error:"site/title required" };
  const status = d.status === "發佈" ? "發佈" : "草稿";
  const sh = postsSheet(ss);
  const vals = [ site, d.time ? new Date(d.time) : new Date(), title, String(d.category || "").trim(),
                 String(d.summary || ""), String(d.body || ""), String(d.cover || "").trim(), String(d.media || "").trim(), status ];
  if (d.id){
    const rows = sh.getRange(2, 1, Math.max(sh.getLastRow() - 1, 1), 1).getValues();
    for (let i = 0; i < rows.length; i++){
      if (String(rows[i][0]) === String(d.id)){
        sh.getRange(i + 2, 2, 1, vals.length).setValues([vals]);
        return { ok:true, id:String(d.id) };
      }
    }
  }
  const id = Utilities.getUuid().slice(0, 8);
  sh.appendRow([ id ].concat(vals));
  return { ok:true, id:id };
}
function adminDeletePost(ss, d){
  const sh = postsSheet(ss);
  if (sh.getLastRow() < 2) return { ok:false, error:"not found" };
  const ids = sh.getRange(2, 1, sh.getLastRow() - 1, 1).getValues();
  for (let i = 0; i < ids.length; i++){
    if (String(ids[i][0]) === String(d.id)){ sh.deleteRow(i + 2); return { ok:true }; }
  }
  return { ok:false, error:"not found" };
}

/* 圖片上傳：前端先縮圖成 JPEG 再以 base64 傳來；存進雲端硬碟並設成「知道連結的人可檢視」 */
function adminUploadImage(d){
  const data = String(d.data || "");
  if (!data || data.length > 8 * 1024 * 1024) return { ok:false, error:"image too large" };
  const type = /^image\/(jpeg|png|webp|gif)$/.test(d.mime) ? d.mime : "image/jpeg";
  const it = DriveApp.getFoldersByName(IMAGE_FOLDER);
  const folder = it.hasNext() ? it.next() : DriveApp.createFolder(IMAGE_FOLDER);
  const ext = type.split("/")[1];
  const file = folder.createFile(Utilities.newBlob(Utilities.base64Decode(data), type, "img-" + Date.now() + "." + ext));
  file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  return { ok:true, url:"https://drive.google.com/thumbnail?id=" + file.getId() + "&sz=w1600" };
}

/* ========================= Cloudinary 簽章上傳（2026-10-17） =========================
 * 以前後台用「免簽章（unsigned）」上傳，任何人看到網頁原始碼都能往你的 Cloudinary 帳號丟檔案。
 * 改成：後台（需登入憑證）先向這裡要一組簽章（timestamp＋signature），再帶著簽章上傳；API Secret 只放在 Apps Script，
 * **絕不回傳給網頁**。設定方式：Apps Script →「專案設定」→「指令碼屬性」新增
 *   CLOUDINARY_API_KEY、CLOUDINARY_API_SECRET（Cloudinary 後台 Settings → API Keys 可以看到）
 * 然後到 Cloudinary 把 upload preset「xtr-products」改成 Signed。
 * 還沒設定時回傳 cloudinary_not_configured，後台頁會暫時退回原本的 unsigned 方式並提示。 */
const CLOUDINARY_CLOUD = "jzk5pjym";
const CLOUDINARY_PRESET = "xtr-products";
function adminCloudinarySign_(){
  const props = PropertiesService.getScriptProperties();
  const apiKey = String(props.getProperty("CLOUDINARY_API_KEY") || "").trim();
  const secret = String(props.getProperty("CLOUDINARY_API_SECRET") || "").trim();
  if (!apiKey || !secret) return { ok:false, error:"cloudinary_not_configured" };
  const timestamp = Math.floor(Date.now() / 1000);
  // Cloudinary 規則：要簽的參數依名稱排序、用 & 串起來，接上 API Secret 後取 SHA-1（十六進位）
  const toSign = "timestamp=" + timestamp + "&upload_preset=" + CLOUDINARY_PRESET;
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_1, toSign + secret, Utilities.Charset.UTF_8);
  const signature = bytes.map(b => ("0" + ((b + 256) % 256).toString(16)).slice(-2)).join("");
  return { ok:true, cloudName:CLOUDINARY_CLOUD, apiKey:apiKey, timestamp:timestamp, uploadPreset:CLOUDINARY_PRESET, signature:signature };
}

/* ========================= 每日備份（2026-10-17） =========================
 * dailyBackup()：把整份試算表複製一份到你雲端硬碟的私人資料夾「翔天然備份」（沒有就自動建立），
 *   檔名含日期時間，只保留最新 BACKUP_KEEP 份，更舊的移到垃圾桶（30 天內還能從垃圾桶救回）。
 *   資料夾與備份檔都不會設定分享，只有你看得到；**不要把這個資料夾分享出去，也不要把備份放進 GitHub**。
 * setupBackupTrigger()：手動執行一次，建立「每天凌晨 3～4 點自動備份」的觸發器；重複執行不會重複建立。
 * 還原：打開「翔天然備份」裡想要的那份 → 複製需要的分頁或資料貼回正式試算表（或請協助的人處理）。 */
const BACKUP_FOLDER_NAME = "翔天然備份";
const BACKUP_PREFIX = "翔天然備份_";
const BACKUP_KEEP = 30;

function backupFolder_(){
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty("BACKUP_FOLDER_ID");
  if (id){
    try{ const f = DriveApp.getFolderById(id); if (!f.isTrashed()) return f; }catch(err){ /* 資料夾被刪了：重新建立 */ }
  }
  const f = DriveApp.createFolder(BACKUP_FOLDER_NAME);   // 建在你的「我的雲端硬碟」，預設只有你能看
  props.setProperty("BACKUP_FOLDER_ID", f.getId());
  return f;
}

function dailyBackup(){
  const ss = SpreadsheetApp.openById(SHEET_ID);
  try{
    const folder = backupFolder_();
    const name = BACKUP_PREFIX + Utilities.formatDate(new Date(), "Asia/Taipei", "yyyy-MM-dd_HHmm");
    DriveApp.getFileById(SHEET_ID).makeCopy(name, folder);
    // 只保留最新 BACKUP_KEEP 份
    const files = [];
    const it = folder.getFiles();
    while (it.hasNext()){ const f = it.next(); if (f.getName().indexOf(BACKUP_PREFIX) === 0) files.push(f); }
    files.sort((a, b) => b.getDateCreated() - a.getDateCreated());
    files.slice(BACKUP_KEEP).forEach(f => f.setTrashed(true));
    // 提醒：資料夾若被改成公開分享，寫進紀錄
    let shared = false;
    try{ shared = folder.getSharingAccess() !== DriveApp.Access.PRIVATE; }catch(err){}
    adminLog_(ss, "每日備份", "成功：" + name + (shared ? "（⚠ 備份資料夾不是私人狀態，請改回只有自己能看）" : ""), "");
    return name;
  }catch(err){
    adminLog_(ss, "每日備份", "失敗：" + String(err).slice(0, 100), "");
    try{ if (MailApp.getRemainingDailyQuota() > 0) MailApp.sendEmail(NOTIFY_EMAIL, "【翔天然】每日備份失敗", "今天的自動備份沒有成功：\n" + String(err) + "\n\n請到 Apps Script 手動執行 dailyBackup() 試試看，或查看 admin_log 分頁。"); }catch(e2){}
    return "";
  }
}

function setupBackupTrigger(){
  const exists = ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === "dailyBackup");
  if (exists){ Logger.log("每日備份觸發器已經存在，不用再建立"); return "已存在"; }
  ScriptApp.newTrigger("dailyBackup").timeBased().everyDays(1).atHour(3).inTimezone("Asia/Taipei").create();
  Logger.log("已建立每日備份觸發器（每天凌晨 3～4 點）");
  return "已建立";
}

/* ========================= 共用 ========================= */
function setTextCell(sh, row, col, value){
  sh.getRange(row, col).setNumberFormat("@").setValue(String(value || ""));
}
function json(obj){
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/* 選用：第一次先跑這個，自動建立所有分頁與標題列（含「總覽」試算） */
function setupSheets(){
  const ss = SpreadsheetApp.openById(SHEET_ID);

  let p = ss.getSheetByName(PRODUCTS_TAB) || ss.insertSheet(PRODUCTS_TAB);
  if (p.getLastRow() === 0){
    p.appendRow(["id","category","name","subtitle","price","unit","tags",
      "spec1_label","spec1_value","spec2_label","spec2_value","spec3_label","spec3_value",
      "image","hue","badge","active","notified"]);
    p.appendRow(["alishan","咖啡豆","阿里山","Alishan, Taiwan",620,"半磅","柑橘,蜂蜜,滑順回甘",
      "處理法","水洗","烘焙度","中焙","規格","半磅 · 227g","","green","招牌",true,true]);
  }

  let m = ss.getSheetByName(MEMBERS_TAB) || ss.insertSheet(MEMBERS_TAB);
  if (m.getLastRow() === 0) m.appendRow(["建立時間","姓名","手機","所在地區","Email"]);

  let o = ss.getSheetByName(ORDERS_TAB) || ss.insertSheet(ORDERS_TAB);
  if (o.getLastRow() === 0){
    o.appendRow(["建立時間","姓名","手機","所在地區","訂購內容","金額","狀態","包數","已加點"]);
  } else {
    // 既有的 orders 分頁：把缺少的「包數」「已加點」欄補到最後面
    const oh = o.getRange(1, 1, 1, o.getLastColumn()).getValues()[0].map(x => String(x).trim());
    if (oh.indexOf("包數") < 0)   o.getRange(1, o.getLastColumn() + 1).setValue("包數");
    if (oh.indexOf("已加點") < 0) o.getRange(1, o.getLastColumn() + 1).setValue("已加點");
  }
  // 2026-10-17：訂單編號（補在最右邊，不動既有欄位；既有訂單請再執行 backfillOrderIds()）
  ensureCol_(o, ORDER_ID_COL);
  // 2026-10-27：耳掛組數（耳掛另外記組數；「包數」只算半磅）
  ensureCol_(o, DRIP_ORDER_COL);
  // 出貨通知時間（第一次建立時，既有已完成的舊訂單會標「啟用前已完成（不寄）」，不會補寄）
  ensureShipCol_(o, 0);

  let rv = ss.getSheetByName(REVIEWS_TAB) || ss.insertSheet(REVIEWS_TAB);
  if (rv.getLastRow() === 0) {
    rv.appendRow(["建立時間","手機","品項","香氣","酸質","甜感","醇厚度","苦味","喜歡程度"]);
  } else {
    // 既有的 reviews 分頁（2026-10 以前建立）：補上「喜歡程度」欄位標題，不動既有資料
    const rh = rv.getRange(1, 1, 1, rv.getLastColumn()).getValues()[0].map(x => String(x).trim());
    if (rh.indexOf("喜歡程度") < 0) rv.getRange(1, rv.getLastColumn() + 1).setValue("喜歡程度");
  }

  // 後台操作紀錄（2026-10-17）：時間／動作／結果／對象，不記密碼與個資
  adminLogSheet_(ss);

  // 集點：每位會員的點數餘額（訂單「已完成」時自動累積）
  let pt = ss.getSheetByName(POINTS_TAB) || ss.insertSheet(POINTS_TAB);
  if (pt.getLastRow() === 0) pt.appendRow(["手機","點數","到期日","最後消費日"]);

  // 花費成本：直接手動在這個分頁輸入，一列一筆支出
  let c = ss.getSheetByName(COSTS_TAB) || ss.insertSheet(COSTS_TAB);
  if (c.getLastRow() === 0){
    c.appendRow(["日期","項目","分類","金額","備註"]);
    c.appendRow([new Date(), "範例：生豆採購", "生豆", 3000, "示範用，可刪除這一列"]);
  }

  // 總覽：粗略試算「營業額 - 成本」，公式會自動抓 orders 和 costs 的加總
  let d = ss.getSheetByName(DASHBOARD_TAB) || ss.insertSheet(DASHBOARD_TAB);
  if (d.getLastRow() === 0){
    d.appendRow(["翔天然　營運總覽（粗略試算，僅供參考）"]);
    d.appendRow([""]);
    d.appendRow(["總營業額（orders「已完成」訂單金額加總）", "=SUMIF(orders!G:G,\"已完成\",orders!F:F)"]);
    d.appendRow(["總成本（costs 全部支出金額加總）",     "=SUM(costs!D:D)"]);
    d.appendRow(["粗估淨利（營業額－成本）",             "=B3-B4"]);
    d.appendRow([""]);
    d.appendRow(["＊ 營業額只計「已完成」訂單，與管理後台報表一致；只是粗估，正式對帳仍需人工確認。"]);
    d.setColumnWidth(1, 340);
    d.setColumnWidth(2, 160);
  }
}

/* 耳掛開賣前手動執行一次（Apps Script 上方選 setupDrip → 執行）：
   ① products 分頁補 drip 欄：第一次建立時，除了名稱有「阿里山」的品項，其他先全部設成 TRUE（做耳掛）；
      之後要調整，到後台「商品」分頁勾選「耳掛」即可。已經有 drip 欄就不會動到你設定好的值。
   ② orders 分頁補「耳掛組數」欄。可重複執行。 */
function setupDrip(){
  const ss = SpreadsheetApp.openById(SHEET_ID);
  const psh = ss.getSheetByName(PRODUCTS_TAB);
  let n = 0, created = false;
  if (psh){
    const c = ensureCol_(psh, DRIP_COL);
    created = c.created;
    if (c.created && psh.getLastRow() > 1){
      const rows = psh.getRange(1, 1, psh.getLastRow(), psh.getLastColumn()).getValues();
      const head = rows.shift().map(h => String(h).trim());
      const idI = head.indexOf("id"), nameI = head.indexOf("name");
      const col = rows.map(r => {
        const on = !!r[idI] && String(r[nameI] || "").indexOf("阿里山") < 0;
        if (on) n++;
        return [r[idI] ? on : ""];
      });
      psh.getRange(2, c.col, col.length, 1).setValues(col);
    }
  }
  const osh = ss.getSheetByName(ORDERS_TAB);
  if (osh) ensureCol_(osh, DRIP_ORDER_COL);
  const msg = created ? "已建立 drip 欄，" + n + " 個品項設為做耳掛（阿里山除外）" : "drip 欄已經存在，沒有變動";
  adminLog_(ss, "耳掛設定", msg, "");
  Logger.log(msg + "。請到後台「商品」分頁確認哪些品項做耳掛。");
}

/* 選用：測試 Email 是否能正常寄出（會寄一封測試信到 NOTIFY_EMAIL） */
function testEmail(){
  MailApp.sendEmail(NOTIFY_EMAIL, "【翔天然】測試通知", "這是一封測試信，代表訂單通知設定成功。");
}

/* 執行一次：把 orders「狀態」欄做成下拉選單（待處理／已完成／已取消），
   並整理舊資料：狀態不是「已完成」的列，「已加點」一律歸零，避免之後少加點。 */
function setupOrderDropdown(){
  const sh = SpreadsheetApp.openById(SHEET_ID).getSheetByName(ORDERS_TAB);
  const headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(x => String(x).trim());
  const statusCol  = headers.indexOf("狀態") + 1;
  const awardedCol = headers.indexOf("已加點") + 1;
  if (!statusCol) return;
  const rule = SpreadsheetApp.newDataValidation()
    .requireValueInList(["待處理","已完成","已取消"], true).setAllowInvalid(false).build();
  sh.getRange(2, statusCol, Math.max(sh.getMaxRows() - 1, 1), 1).setDataValidation(rule);
  if (awardedCol && sh.getLastRow() > 1){
    const n = sh.getLastRow() - 1;
    const st = sh.getRange(2, statusCol, n, 1).getValues();
    const aw = sh.getRange(2, awardedCol, n, 1).getValues();
    for (let i = 0; i < n; i++){
      if (String(st[i][0]).trim() !== "已完成") aw[i][0] = 0;
    }
    sh.getRange(2, awardedCol, n, 1).setValues(aw);
  }
}

/* ========================= 年菜訂購（2026-12-14，修正歷程 D-052、D-053） =========================
 * 前台 nianhuo/index.html 送 action:"nianhuo_order"。和咖啡訂單完全分開：不登入、不集點、不進 orders，
 * 寫進試算表「年菜訂單」分頁（第一次下單時自動建立）並寄 Email 通知店主。
 * 交貨：店主親自送到客人手上，送達時間另外和客人約，所以表單收「送達地址」和「方便聯絡的時段」。
 * 系統同步（D-053）：品項、價格、售完、截止日只有一份——下面的 NH_MENU／NH_DEADLINE 是預設值，
 *   後台「年菜」分頁改的設定存在指令碼屬性 NH_CONFIG，nhConfig_() 合併兩者。
 *   前台用 GET action=nianhuo_menu 讀同一份設定顯示價格；下單時後端也用同一份重算金額，三邊不會對不上。 */
const NH_TAB = "年菜訂單";
const NH_DEADLINE = "2026-12-25";   // 預購截止（含當天，台灣時間）；後台可改
const NH_MAX_QTY = 20;              // 單一品項最多幾份
const NH_MENU = [                   // 海報價 +10%（700→770、400→440）；後台可改價、標售完
  { id:"shark-fin-soup", name:"海鮮魚翅羹",       price:770 },
  { id:"pork-knuckle",   name:"筍乾封肉（腿庫）", price:770 },
  { id:"pork-belly",     name:"筍乾封肉（三層）", price:770 },
  { id:"buddha-jumps",   name:"一品佛跳牆",       price:770 },
  { id:"egg-yolk-rice",  name:"蛋黃米糕",         price:440 },
  { id:"chicken-soup",   name:"何首烏雞湯",       price:770 },
  { id:"mutton-soup",    name:"藥膳羊肉湯",       price:770 },
  { id:"scallop-balls",  name:"干貝丸（炸）",     price:440 }
];
const NH_HEAD = ["建立時間", "訂單編號", "姓名", "手機", "送達地址", "方便聯絡時段", "訂購內容", "份數", "金額", "狀態", "備註", "約定送達", "店家備註", "品項明細"];
const NH_STATUSES = ["待處理", "已聯絡", "已送達", "已取消"];

/* 目前生效的設定：預設值 ＋ 後台改過的（指令碼屬性 NH_CONFIG） */
function nhConfig_(){
  let saved = {};
  try{ saved = JSON.parse(PropertiesService.getScriptProperties().getProperty("NH_CONFIG") || "{}") || {}; }catch(e){ saved = {}; }
  const prices = saved.prices || {}, soldOut = saved.soldOut || {};
  const deadline = /^\d{4}-\d{2}-\d{2}$/.test(saved.deadline || "") ? saved.deadline : NH_DEADLINE;
  const menu = NH_MENU.map(m => ({ id:m.id, name:m.name, price:Number(prices[m.id]) > 0 ? Math.round(Number(prices[m.id])) : m.price, soldOut:!!soldOut[m.id] }));
  const end = new Date(deadline + "T23:59:59+08:00");
  const paused = !!saved.paused;
  return { menu:menu, deadline:deadline, paused:paused, open:!paused && new Date() <= end, maxQty:NH_MAX_QTY };
}
function nianhuoMenu_(){ const c = nhConfig_(); return { ok:true, menu:c.menu, deadline:c.deadline, open:c.open, paused:c.paused, maxQty:c.maxQty }; }

function nhSheet_(ss){
  let sh = ss.getSheetByName(NH_TAB);
  if (!sh){ sh = ss.insertSheet(NH_TAB); sh.getRange(1, 1, 1, NH_HEAD.length).setValues([NH_HEAD]).setFontWeight("bold"); sh.setFrozenRows(1); }
  NH_HEAD.forEach(h => ensureCol_(sh, h));   // 舊分頁缺欄位就補在最右邊
  return sh;
}
function nhCols_(sh){
  const head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(h => String(h).trim());
  const c = {}; NH_HEAD.forEach(h => { c[h] = head.indexOf(h) + 1; }); return c;
}

function addNianhuoOrder(d){
  const cfg = nhConfig_();
  if (!cfg.open) return { ok:false, error:"closed" };
  const key = normPhone_(d.phone);
  if (key.length < 8 || key.length > 12) return { ok:false, error:"bad phone" };
  const name = safeText_(d.name, 40), address = safeText_(d.address, 120);
  if (!name) return { ok:false, error:"bad name" };
  if (address.length < 5) return { ok:false, error:"bad address" };
  // 品項：{ id: 份數 }，只認設定裡的代號，份數取整數 0～NH_MAX_QTY；售完的品項不收
  const want = d.items && typeof d.items === "object" ? d.items : {};
  const lines = [], detail = {}; let total = 0, count = 0;
  for (const m of cfg.menu){
    const q = Math.floor(Number(want[m.id]) || 0);
    if (q <= 0) continue;
    if (q > NH_MAX_QTY) return { ok:false, error:"too_many" };
    if (m.soldOut) return { ok:false, error:"sold_out", item:m.name };
    lines.push(m.name + " x" + q); detail[m.id] = q;
    total += m.price * q; count += q;
  }
  if (!count) return { ok:false, error:"empty" };
  if (!rateLimit_("nh_" + key, 60)) return { ok:false, error:"rate_limited" };
  if (!globalCap_("nh_all", 20, 600)) return { ok:false, error:"busy" };
  const when = safeText_(d.when, 80), note = safeText_(d.note, 200);
  const phoneText = String(d.phone).slice(0, 20);
  const ss = SpreadsheetApp.openById(SHEET_ID);
  const now = new Date();
  let orderId = "";
  const lock = LockService.getScriptLock();
  try{ lock.waitLock(15000); }catch(err){ return { ok:false, error:"busy" }; }
  try{
    const sh = nhSheet_(ss), c = nhCols_(sh);
    const day = Utilities.formatDate(now, "Asia/Taipei", "yyyyMMdd");
    const ids = sh.getLastRow() > 1 ? sh.getRange(2, c["訂單編號"], sh.getLastRow() - 1, 1).getValues().map(r => String(r[0])) : [];
    const seq = ids.filter(v => v.indexOf("N" + day + "-") === 0).map(v => Number(v.split("-")[1]) || 0).reduce((a, b) => Math.max(a, b), 0) + 1;
    orderId = "N" + day + "-" + String(seq).padStart(2, "0");
    const row = new Array(sh.getLastColumn()).fill("");
    const put = (h, v) => { row[c[h] - 1] = v; };
    put("建立時間", now); put("訂單編號", orderId); put("姓名", name); put("手機", phoneText); put("送達地址", address);
    put("方便聯絡時段", when); put("訂購內容", lines.join("、")); put("份數", count); put("金額", total); put("狀態", "待處理");
    put("備註", note); put("品項明細", JSON.stringify(detail));
    const r = sh.getLastRow() + 1;
    sh.getRange(r, c["手機"]).setNumberFormat("@");   // 手機存成文字，開頭的 0 才不會被吃掉
    sh.getRange(r, 1, 1, row.length).setValues([row]);
  } finally { lock.releaseLock(); }
  const clientTotal = Number(d.total) || 0;
  try{
    MailApp.sendEmail(NOTIFY_EMAIL, "【年菜】新訂單 " + orderId + " — " + name, [
      "你有一筆年菜訂單：", "",
      "訂單編號：" + orderId, "姓名：" + name, "手機：" + phoneText, "送達地址：" + address,
      "方便聯絡時段：" + (when || "（未填）"), "內容：" + lines.join("、"), "份數：" + count, "金額：NT$ " + total,
      note ? "備註：" + note : null,
      clientTotal && clientTotal !== total ? "⚠ 網頁送來的金額是 NT$ " + clientTotal + "，已依目前價格改為 NT$ " + total + "（可能是客人的網頁還沒更新）" : null,
      "", "— 訂單已存入試算表「" + NH_TAB + "」分頁，也可以在管理後台「年菜」分頁處理。記得和客人約送達時間。"
    ].filter(s => s !== null).join("\n"));
  }catch(err){ /* 寄信失敗不影響訂單寫入 */ }
  return { ok:true, orderId:orderId, total:total, items:lines.join("、") };
}

/* ----- 後台（admin.html「年菜」分頁）----- */
function adminNianhuo(ss){
  const cfg = nhConfig_();
  const sh = ss.getSheetByName(NH_TAB);
  const orders = [];
  if (sh && sh.getLastRow() > 1){
    const c = nhCols_(sh);
    const rows = sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues();
    const g = (r, h) => c[h] ? r[c[h] - 1] : "";
    rows.forEach((r, i) => {
      if (!g(r, "訂單編號") && !g(r, "姓名")) return;
      let detail = {}; try{ detail = JSON.parse(g(r, "品項明細") || "{}") || {}; }catch(e){}
      const t = g(r, "建立時間");
      orders.push({ row:i + 2, time:t instanceof Date ? t.toISOString() : String(t), orderId:String(g(r, "訂單編號")), name:String(g(r, "姓名")), phone:String(g(r, "手機")),
        address:String(g(r, "送達地址")), when:String(g(r, "方便聯絡時段")), items:String(g(r, "訂購內容")), count:Number(g(r, "份數")) || 0, total:Number(g(r, "金額")) || 0,
        status:String(g(r, "狀態") || "待處理"), note:String(g(r, "備註")), deliverAt:String(g(r, "約定送達")), staffNote:String(g(r, "店家備註")), detail:detail });
    });
    orders.reverse();   // 新的在上面
  }
  return { ok:true, orders:orders, config:cfg, statuses:NH_STATUSES };
}
function adminNianhuoUpdate(ss, d){
  const sh = ss.getSheetByName(NH_TAB);
  const row = Math.floor(Number(d.row));
  if (!sh || row < 2 || row > sh.getLastRow()) return { ok:false, error:"bad row" };
  const c = nhCols_(nhSheet_(ss));
  if (d.orderId && String(sh.getRange(row, c["訂單編號"]).getValue()) !== String(d.orderId)) return { ok:false, error:"row_moved" };   // 列被動過就不寫，請重新整理
  if (d.status != null){ if (NH_STATUSES.indexOf(String(d.status)) < 0) return { ok:false, error:"bad status" }; sh.getRange(row, c["狀態"]).setValue(String(d.status)); }
  if (d.deliverAt != null) sh.getRange(row, c["約定送達"]).setValue(safeText_(d.deliverAt, 60));
  if (d.staffNote != null) sh.getRange(row, c["店家備註"]).setValue(safeText_(d.staffNote, 200));
  return { ok:true, orderId:String(sh.getRange(row, c["訂單編號"]).getValue()) };
}
function adminNianhuoConfig(d){
  const ids = NH_MENU.map(m => m.id), prices = {}, soldOut = {};
  ids.forEach(id => {
    const p = Math.round(Number(d.prices && d.prices[id]));
    if (p > 0 && p < 100000) prices[id] = p;
    if (d.soldOut && d.soldOut[id]) soldOut[id] = true;
  });
  const deadline = /^\d{4}-\d{2}-\d{2}$/.test(d.deadline || "") ? d.deadline : NH_DEADLINE;
  PropertiesService.getScriptProperties().setProperty("NH_CONFIG", JSON.stringify({ prices:prices, soldOut:soldOut, deadline:deadline, paused:!!d.paused }));
  return { ok:true, config:nhConfig_() };
}
