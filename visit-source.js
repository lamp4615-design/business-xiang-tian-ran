/* 來源紀錄（2026-12-19，修正歷程 D-063）：全站每一頁共用這一份。index.html、nianhuo/、draw/ 直接引用；
   商品、文章、耳掛、總覽頁由 build-seo.js 的 shell() 帶入。後台「流量」分頁的「來源（含 IG／YT 連結）」就是統計這裡回報的紀錄。
   - 來源：網址的 ?src=／?utm_source= ＞ 豆袋 QR 貼紙（?p=）＞ 從哪個網站連進來。直接進站、站內換頁都不回報。
   - xn_src：這台裝置「第一次」的來源，加入會員時一併送出（index.html 的 getSource()）。
   - 第一個看到的頁面（2026-12-31，D-066）：帶著來源進站的那一頁網址路徑（例如 /business-xiang-tian-ran/articles/cup52taste/），
     後台「連結來源」旁邊會列出各頁帶進來幾次，用來看哪幾篇文章真的有把人帶進網站。不含網址後面的參數。
   - xn_cid：隨機產生的匿名代號，只用來讓後端判斷「同一個瀏覽器 30 分鐘內只算一次」，不含個資。 */
(function(){
  var API="https://script.google.com/macros/s/AKfycbyZqvkluw1OoigP2Bw_KmkqyKPzlklCWHu57MGLOULH5EVI0ctTmnw5d4WZgZU7wy-iuQ/exec";
  function calc(){
    var q=new URLSearchParams(location.search),s=(q.get("src")||q.get("utm_source")||"").trim(),h="";
    if(!s&&q.get("p"))s="QR貼紙";
    if(!s&&document.referrer){
      try{h=new URL(document.referrer).hostname.replace(/^www\./,"");}catch(e){}
      if(h&&h!==location.hostname)s=/line\./.test(h)?"LINE":/facebook|fb\./.test(h)?"Facebook":/instagram/.test(h)?"Instagram":/threads/.test(h)?"Threads":/youtube|youtu\.be/.test(h)?"YouTube":/google\./.test(h)?"Google搜尋":h;
    }
    return s.slice(0,30);
  }
  try{
    var s=calc();
    if(!localStorage.getItem("xn_src"))localStorage.setItem("xn_src",s||"直接進站");
    if(!s||sessionStorage.getItem("xn_visit"))return;   // 同一個分頁只回報一次
    sessionStorage.setItem("xn_visit","1");
    var cid=localStorage.getItem("xn_cid");
    if(!cid){cid=Math.random().toString(36).slice(2,12);localStorage.setItem("xn_cid",cid);}
    fetch(API,{method:"POST",keepalive:true,headers:{"Content-Type":"text/plain;charset=utf-8"},body:JSON.stringify({action:"visit_src",source:s,client_id:cid,page:location.pathname.slice(0,120)})}).catch(function(){});
  }catch(e){}
})();
