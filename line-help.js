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
