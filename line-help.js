/* LINE 專人詢問（2026-12-19，修正歷程 D-064）：每一頁右下角的「LINE 問我們」，點開先說明怎麼買才安心，再開 LINE 官方帳號。
   index.html、nianhuo/、draw/ 直接引用；商品、文章、耳掛、總覽頁由 build-seo.js 帶入。LINE 網址和 index.html 的 LINE_URL 要一致。
   這裡寫的付款流程要和「購物須知」（index.html #guide）一致：目前網頁不收款，下單後由店家聯繫。 */
(function(){
  var LINE="https://lin.ee/7Vr3OPf";
  var css=document.createElement("style");
  css.textContent=
    ".lh-btn{position:fixed;right:16px;bottom:16px;z-index:45;display:flex;align-items:center;gap:8px;border:0;border-radius:99px;padding:11px 18px;background:#294636;color:#fff;font:700 15px/1.2 'Noto Sans TC','PingFang TC','Microsoft JhengHei',sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.28);cursor:pointer;transition:bottom .25s}"+
    ".lh-btn svg{width:22px;height:22px;flex:none}.lh-btn:focus-visible,.lh-box a:focus-visible,.lh-x:focus-visible{outline:3px solid #E4892B;outline-offset:2px}"+
    ".lh-box{position:fixed;right:16px;bottom:72px;z-index:46;width:min(340px,calc(100vw - 32px));max-height:calc(100vh - 100px);overflow:auto;box-sizing:border-box;padding:20px;border-radius:18px;background:#fff;color:#241C15;box-shadow:0 18px 50px rgba(0,0,0,.3);font:15px/1.7 'Noto Sans TC','PingFang TC','Microsoft JhengHei',sans-serif;text-align:left}"+
    ".lh-box[hidden]{display:none}.lh-box strong.t{display:block;font-size:18px;color:#294636;margin:0 34px 4px 0}.lh-box p{margin:0 0 10px}.lh-box ul{margin:0 0 14px;padding:0;list-style:none}.lh-box li{position:relative;padding:5px 0 5px 24px}.lh-box li:before{content:'✓';position:absolute;left:2px;color:#A85A12;font-weight:700}"+
    ".lh-box a.go{display:block;text-align:center;background:#E4892B;color:#241C15;font-weight:700;text-decoration:none;padding:12px;border-radius:99px}.lh-box small{display:block;margin-top:10px;color:rgba(36,28,21,.72);font-size:13px;line-height:1.6}"+
    ".lh-x{position:absolute;top:10px;right:10px;width:36px;height:36px;border:0;border-radius:50%;background:transparent;color:#241C15;font-size:22px;line-height:1;cursor:pointer}"+
    ".lh-ord{display:flex;flex-direction:column;gap:10px;max-width:320px;margin:18px auto 0;font:15px/1.6 'Noto Sans TC','PingFang TC','Microsoft JhengHei',sans-serif}.lh-ord a.go,.lh-ord button{display:block;box-sizing:border-box;width:100%;min-height:46px;padding:11px 14px;border-radius:99px;font:inherit;font-weight:700;text-align:center;text-decoration:none;cursor:pointer}.lh-ord a.go{background:#E4892B;color:#241C15;border:0}.lh-ord button{background:#fff;color:#294636;border:1px solid #294636}.lh-ord p{margin:0;font-size:13.5px;color:rgba(36,28,21,.72)}.lh-ord :focus-visible{outline:3px solid #294636;outline-offset:2px}"+
    "@media print{.lh-btn,.lh-box{display:none}}";
  document.head.appendChild(css);
  var btn=document.createElement("button");
  btn.type="button";btn.className="lh-btn";btn.setAttribute("aria-expanded","false");btn.setAttribute("aria-controls","lhBox");
  btn.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#fff" d="M12 3C6.5 3 2 6.6 2 11c0 4 3.6 7.3 8.4 7.9.3.1.8.2.9.5.1.3 0 .7 0 1l-.1.9c0 .3-.2 1 .9.5s5.7-3.4 7.8-5.8C21.3 14.4 22 12.8 22 11c0-4.4-4.5-8-10-8z"/><g fill="#294636"><circle cx="7.8" cy="11" r="1.3"/><circle cx="12" cy="11" r="1.3"/><circle cx="16.2" cy="11" r="1.3"/></g></svg><span>LINE 問我們</span>';
  var box=document.createElement("div");
  box.className="lh-box";box.id="lhBox";box.hidden=true;box.setAttribute("role","dialog");box.setAttribute("aria-label","LINE 專人服務");
  box.innerHTML='<button type="button" class="lh-x" aria-label="關閉">×</button><strong class="t">有問題，專人為您服務</strong><p>第一次來，想先問清楚再買，完全沒問題。</p>'+
    '<ul><li>網頁上不收款，不會要您填信用卡或銀行帳號</li><li>下單後由我們先聯繫，確認金額和付款方式</li><li>挑豆子、訂單進度、退換貨，都可以在 LINE 問</li></ul>'+
    '<a class="go" href="'+LINE+'" target="_blank" rel="noopener">開啟 LINE 官方帳號</a>'+
    '<small>收到自稱翔天然、但您不確定的付款訊息？先從這裡問我們，確認了再付款。</small>';
  /* 下單成功畫面的「複製訂單編號」「用 LINE 傳給我們」（D-065）。手機用 LINE 官方的 oaMessage 網址開聊天室並帶好文字，
     客人自己按傳送；電腦開不了聊天室，改成先複製訊息、再開加好友頁。LINE_ID 是官方帳號的公開 ID（LINE 那個網址轉址後看得到）。 */
  var LINE_ID="@841wzago";
  function copy(text){
    function old(){var t=document.createElement("textarea");t.value=text;t.setAttribute("readonly","");t.style.cssText="position:fixed;top:0;left:0;opacity:0";document.body.appendChild(t);t.select();t.setSelectionRange(0,text.length);var ok=false;try{ok=document.execCommand("copy");}catch(e){}t.remove();return ok;}
    if(navigator.clipboard&&window.isSecureContext)return navigator.clipboard.writeText(text).then(function(){return true;},old);
    return Promise.resolve(old());
  }
  window.lineOrderActions=function(el,o){
    if(!el)return;
    var mobile=/Android|iPhone|iPad|iPod/i.test(navigator.userAgent)||(navigator.maxTouchPoints>1&&/Macintosh/.test(navigator.userAgent));
    var text="您好，我剛在翔天然官網"+(o.kind?"訂了"+o.kind:"下單")+"\n"+(o.id?"訂單編號："+o.id+"\n":"")+"內容："+o.items+"\n合計："+o.total;
    var w=document.createElement("div"),a=document.createElement("a"),n=document.createElement("p");w.className="lh-ord";
    a.className="go";a.target="_blank";a.rel="noopener";a.textContent="用 LINE 傳給我們";
    a.href=mobile?"https://line.me/R/oaMessage/"+encodeURIComponent(LINE_ID)+"/?"+encodeURIComponent(text):LINE;
    n.setAttribute("role","status");
    n.textContent=mobile?"LINE 會先幫您打好訂單內容，按傳送就可以。":"訂單內容會先幫您複製，到 LINE 貼上傳送就可以。";
    if(!mobile)a.addEventListener("click",function(){copy(text).then(function(ok){n.textContent=ok?"已複製訂單內容，到 LINE 貼上傳送就可以。":"請把上面的訂單編號傳給我們。";});});
    w.appendChild(a);
    if(o.id){var b=document.createElement("button");b.type="button";b.textContent="複製訂單編號";
      b.onclick=function(){copy(o.id).then(function(ok){b.textContent=ok?"已複製 "+o.id:"請長按編號複製";});};w.appendChild(b);}
    w.appendChild(n);el.appendChild(w);
  };
  function toggle(open){box.hidden=!open;btn.setAttribute("aria-expanded",String(open));place();if(open)box.querySelector("a.go").focus({preventScroll:true});}
  // 購物袋列、耳掛列、年菜列出現時往上讓開，不蓋到結帳按鈕
  function place(){
    var up=0;
    ["cartbar","dbar","bar"].forEach(function(id){
      var el=document.getElementById(id);if(!el)return;
      var r=el.getBoundingClientRect(),shown=(id==="bar"?getComputedStyle(el).display!=="none":el.classList.contains("show"));
      if(shown&&r.height)up=Math.max(up,r.height);
    });
    btn.style.bottom=(16+up)+"px";box.style.bottom=(72+up)+"px";box.style.maxHeight="calc(100vh - "+(100+up)+"px)";
  }
  btn.onclick=function(){toggle(box.hidden);};
  box.querySelector(".lh-x").onclick=function(){toggle(false);btn.focus();};
  document.addEventListener("keydown",function(e){if(e.key==="Escape"&&!box.hidden){toggle(false);btn.focus();}});
  document.addEventListener("click",function(e){if(!box.hidden&&!box.contains(e.target)&&!btn.contains(e.target))toggle(false);setTimeout(place,60);});
  window.addEventListener("resize",place);window.addEventListener("pageshow",place);
  function start(){document.body.appendChild(btn);document.body.appendChild(box);place();setTimeout(place,1200);}
  if(document.body)start();else document.addEventListener("DOMContentLoaded",start);
})();
