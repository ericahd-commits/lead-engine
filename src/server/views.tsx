import { html } from "hono/html";
import type { Child, FC } from "hono/jsx";
import type { ApprovalListItem } from "../approvals.js";
import type { Session } from "../auth.js";
import { can, localPath, type Ctx } from "./http.js";

// The Referrizer design system: colours, type and radii come from its tokens. Red Hat Text is the
// product typeface and Overpass the display one.
const FONTS =
  "https://fonts.googleapis.com/css2?family=Overpass:wght@700&family=Red+Hat+Text:wght@400;500;600;700&display=swap";

const CSS = `
:root{--primary:#4C70F0;--primary-100:#E8EBFF;--primary-600:#3F62DE;--primary-700:#3E4C7D;--bg:#EFF0F7;--soft:#F7F8FC;
--card:#fff;--line:#DDE1EC;--line-strong:#C8CFDF;--hair:rgba(35,40,60,.06);--ink:#23283C;--muted:#6D7287;--softink:#8A91A8;
--ok:#1E7A5E;--okbg:#E6F7F1;--warn:#8A5200;--warnbg:#FFF4E5;--bad:#B4232C;--badbg:#FDE8EA;--info:#16707C;--infobg:#E3F6F9;
--chip:#EEF0F6;--chipink:#4A5068;--font:"Red Hat Text","Segoe UI",Roboto,Arial,sans-serif;
--display:"Overpass","Red Hat Text","Segoe UI",Roboto,Arial,sans-serif;--mono:"JetBrains Mono",ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
--shadow-sm:0 1px 2px rgba(16,23,39,.06);--shadow-md:0 12px 30px rgba(16,23,39,.08);--shadow-primary:0 12px 30px rgba(76,112,240,.22)}
*{box-sizing:border-box}
[hidden]{display:none!important}
html,body{margin:0;min-height:100%}
body{background:var(--bg);color:var(--ink);font:14px/22px var(--font);-webkit-font-smoothing:antialiased}
a{color:var(--primary);text-decoration:none}a:hover{color:var(--primary-600)}
input,select,button,textarea{font-family:inherit}
@keyframes rzFade{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}

.app{display:flex;min-height:100vh}
.side{width:244px;flex:0 0 244px;background:linear-gradient(180deg,#23283C 0%,#2E344B 100%);color:#B3BBD2;padding:20px 16px;
display:flex;flex-direction:column;gap:6px;position:sticky;top:0;height:100vh;overflow-y:auto}
.brand{display:flex;align-items:center;gap:12px;padding:0 4px 18px;color:#fff}
.brand img{width:36px;height:36px;border-radius:10px;object-fit:cover;background:var(--primary)}
.brand span{display:grid;line-height:18px}
.brand b{font-family:var(--display);font-weight:700;font-size:15px;color:#fff}
.brand small{font-size:11px;color:rgba(255,255,255,.55)}
.side .group{padding:16px 10px 6px;font-size:10px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:rgba(255,255,255,.5)}
.side a.item{display:flex;align-items:center;gap:12px;padding:8px 10px;border-radius:10px;font-size:13px;font-weight:500;color:#B3BBD2;transition:all 160ms ease}
.side a.item:hover{color:#fff}
.side a.item.on{color:#fff;background:rgba(76,112,240,.22);box-shadow:inset 0 0 0 1px rgba(110,140,255,.18)}
.side .tile{width:26px;height:26px;flex:0 0 26px;border-radius:8px;display:grid;place-items:center;font-size:11px;font-weight:700;color:#fff;background:rgba(255,255,255,.08)}
.side a.item.on .tile{background:linear-gradient(135deg,#6E8CFF,#4C70F0)}
.side .label{flex:1;display:grid;line-height:16px}
.side .label small{font-size:11px;color:rgba(255,255,255,.45)}
.side .badge{min-width:22px;padding:0 7px;height:20px;border-radius:999px;background:rgba(255,255,255,.12);color:#fff;font-size:11px;font-weight:700;display:grid;place-items:center}
.side .grow{flex:1}
.side .writes{padding:12px 14px;border-radius:14px;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.06);display:grid;gap:4px}
.side .writes strong{color:#fff;font-size:12px}
.side .writes span{font-size:11px;line-height:16px;color:rgba(255,255,255,.6)}
.main{flex:1;display:flex;flex-direction:column;min-width:0}
.bar{min-height:64px;background:#fff;border-bottom:1px solid var(--line);display:flex;align-items:center;justify-content:space-between;gap:16px;padding:10px 28px;flex-wrap:wrap}
.crumb{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--muted)}
.crumb i{color:var(--line-strong);font-style:normal}.crumb b{color:var(--ink);font-weight:600}
.bar .right{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.bar .search{width:300px;max-width:32vw;height:36px;background:var(--soft)}
.me{display:flex;align-items:center;gap:10px;color:var(--ink)}
.avatar{width:34px;height:34px;flex:0 0 34px;border-radius:999px;background:var(--primary-100);color:var(--primary-700);display:grid;place-items:center;font-weight:700;font-size:12px}
.avatar.sm{width:32px;height:32px;flex-basis:32px;font-size:11px}
.me span.n{display:grid;line-height:16px;font-size:13px;font-weight:600}
.me small{font-size:11px;color:var(--muted);font-weight:400;text-transform:capitalize}
.wrap{max-width:1200px;width:100%;margin:0 auto;padding:28px 32px 96px;display:grid;gap:24px;align-content:start}
.wrap>*{min-width:0;margin:0}

.head{display:flex;justify-content:space-between;align-items:flex-end;gap:16px;flex-wrap:wrap}
.head>div{display:grid;gap:4px}
.eyebrow{font-size:11px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:var(--primary)}
.eyebrow.soft{color:var(--softink)}
h1{margin:0;font-family:var(--display);font-size:26px;line-height:32px;font-weight:700;letter-spacing:-.01em}
h2{margin:0 0 12px;font-size:16px;line-height:24px;font-weight:700}
.sub{margin:0;color:var(--muted);max-width:720px;text-wrap:pretty}
p{margin:0 0 12px}p:last-child{margin-bottom:0}
.muted{color:var(--muted)}.small{font-size:13px}.tiny{font-size:12px;line-height:18px}
.mono{font-family:var(--mono);font-size:12px}
.stack{display:grid;gap:24px}.stack.tight{gap:12px}

.card{background:var(--card);border:1px solid var(--line);border-radius:16px;box-shadow:var(--shadow-sm);padding:24px}
.card.flush{padding:0;overflow:hidden}
.card.flush>.pad,.card.flush>.fold-body>.pad{padding:20px 24px}
.card-h{padding:20px 24px 12px;display:flex;justify-content:space-between;align-items:baseline;gap:12px;flex-wrap:wrap}
.card-h h2{margin:0}
.card-f{padding:14px 24px;border-top:1px solid var(--line);background:var(--soft);display:flex;gap:12px;align-items:center;justify-content:flex-end;flex-wrap:wrap}
.card-f .fill{flex:1;min-width:180px}
.fold-h{align-items:center;justify-content:flex-start}
.fold-h .fold-sum{margin-left:auto}
button.fold-toggle{height:auto;padding:0;border:none;background:none;font:inherit;color:inherit;gap:10px;white-space:normal;text-align:left}
.fold-toggle .chev-box{display:none;width:28px;height:28px;flex:0 0 28px;border:1px solid var(--line);border-radius:8px;place-items:center;transition:all 160ms ease}
.fold-toggle:hover .chev-box{border-color:var(--primary)}
.fold-toggle .chev{width:7px;height:7px;border-right:2px solid currentColor;border-bottom:2px solid currentColor;transform:translate(-1px,0) rotate(-45deg);transition:transform 160ms ease}
.fold.open .fold-toggle .chev{transform:translate(0,-1px) rotate(45deg)}
.le-js .fold-toggle .chev-box{display:grid}
.le-js .fold:not(.open)>.fold-body{display:none}
.le-js .fold:not(.open)>.fold-h{padding-bottom:20px}
.modal-back{position:fixed;inset:0;z-index:15;background:rgba(20,24,40,.5);display:flex;padding:24px;overflow:auto}
.modal{width:100%;max-width:760px;margin:auto;box-shadow:var(--shadow-md);animation:rzFade 180ms ease}
.modal .tiles{margin:0}
table.tight td{padding-top:8px;padding-bottom:8px}
table.tight th{white-space:normal}
table.tight th,table.tight td{padding-left:8px;padding-right:8px}
table.tight td:first-child{min-width:200px}
table.tight .acts{display:flex;gap:2px 10px;justify-content:flex-end;font-size:13px}
table.tight .acts.many{flex-wrap:wrap;max-width:230px;margin-left:auto}
table.tight .acts>*{white-space:nowrap}
.cap-foot{display:none;border-top:1px solid var(--hair)}
.le-js .cap-foot{display:flex}
.le-js table.capped:not(.all) tr.more{display:none}
.empty{padding:32px 24px;color:var(--muted);text-align:center}
.grid{display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(170px,1fr))}
a.stat,.stat{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:18px 20px;display:grid;gap:2px;color:var(--ink);transition:border-color 160ms ease;align-content:start}
a.stat:hover{border-color:var(--primary);color:var(--ink)}
.stat b{font-family:var(--display);font-size:28px;line-height:36px;font-weight:700}
.stat strong{font-weight:600}
.stat span{font-size:12px;line-height:18px;color:var(--muted)}

.note{position:relative;border-radius:12px;padding:12px 16px 12px 36px;font-size:13px;background:var(--chip);color:var(--chipink)}
.note::before{content:"";position:absolute;left:16px;top:19px;width:8px;height:8px;border-radius:999px;background:var(--line-strong)}
.note a{font-weight:600;color:inherit;text-decoration:underline}
.note.ok{background:var(--okbg);color:var(--ok)}.note.ok::before{background:#38BB94}
.note.err{background:var(--badbg);color:var(--bad)}.note.err::before{background:#F13C47}
.note.warn{background:var(--warnbg);color:var(--warn)}.note.warn::before{background:#FFA030}
.toast{position:fixed;left:50%;bottom:28px;transform:translateX(-50%);z-index:20;width:max-content;max-width:min(640px,calc(100vw - 32px));padding:12px 18px;border-radius:12px;background:#23283C;color:#fff;
font-size:13px;box-shadow:var(--shadow-md);display:flex;gap:10px;align-items:flex-start;animation:rzFade 180ms ease}
.toast i{width:8px;height:8px;flex:0 0 8px;border-radius:999px;margin-top:7px;background:#38BB94}
.toast.err i{background:#F13C47}
.toast span{flex:1;overflow-wrap:anywhere}
.toast a{color:rgba(255,255,255,.7);font-weight:600;white-space:nowrap}.toast a:hover{color:#fff}

.scroll{overflow-x:auto}
table{border-collapse:collapse;width:100%;font-size:13px}
th,td{text-align:left;padding:12px;border-bottom:1px solid var(--hair);vertical-align:top}
th{font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--softink);background:var(--soft);
border-bottom:1px solid var(--line);white-space:nowrap;padding-top:10px;padding-bottom:10px}
tbody tr:last-child td{border-bottom:none}
td.num,th.num{text-align:right}
.card.flush table th{border-top:1px solid var(--line)}
.card.flush th:first-child,.card.flush td:first-child{padding-left:24px}
.card.flush th:last-child,.card.flush td:last-child{padding-right:24px}

.chip{display:inline-block;padding:2px 10px;border-radius:999px;font-size:12px;line-height:18px;font-weight:600;background:var(--chip);color:var(--chipink);white-space:nowrap}
.chip.ok{background:var(--okbg);color:var(--ok)}
.chip.warn{background:var(--warnbg);color:var(--warn)}
.chip.bad{background:var(--badbg);color:var(--bad)}
.chip.info{background:var(--infobg);color:var(--info)}
.chip.primary{background:var(--primary-100);color:var(--primary-700)}
a.chip:hover{filter:brightness(.97)}

label{display:grid;gap:4px;font-size:12px;font-weight:600;color:var(--muted)}
label.check{display:flex;gap:8px;align-items:center;font-size:13px;font-weight:400;color:var(--ink)}
input[type=text],input[type=number],input[type=email],input[type=password],input[type=search],select,textarea{width:100%;height:38px;padding:0 12px;border:1px solid var(--line);
border-radius:8px;font-size:13px;color:var(--ink);background:#fff;outline:none}
textarea{height:auto;min-height:120px;padding:10px 12px;line-height:20px}
input:focus,select:focus,textarea:focus{border-color:var(--primary);box-shadow:0 0 0 3px rgba(76,112,240,.18)}
input[type=file]{font-size:13px;color:var(--muted);max-width:100%}
input[type=checkbox]{width:16px;height:16px;accent-color:var(--primary);margin:0}
button,.btn{height:38px;padding:0 14px;border-radius:10px;border:1px solid var(--line);background:#fff;color:var(--ink);font-weight:600;font-size:14px;
cursor:pointer;white-space:nowrap;transition:all 160ms ease;display:inline-flex;align-items:center;justify-content:center}
button:hover,.btn:hover{border-color:var(--primary);color:var(--primary)}
button.primary,.btn.primary,button.good{background:var(--primary);border-color:var(--primary);color:#fff}
button.primary:hover,.btn.primary:hover,button.good:hover{background:var(--primary-600);border-color:var(--primary-600);color:#fff;transform:translateY(-1px)}
button.lift,.btn.lift{box-shadow:var(--shadow-primary)}
button.danger{border-color:#F5C2C6;color:var(--bad)}button.danger:hover{background:var(--badbg);border-color:#F5C2C6;color:var(--bad)}
button.sm,.btn.sm{height:34px;font-size:13px}
button.link{height:auto;padding:0;border:none;background:none;font-size:12px;font-weight:600;color:var(--muted)}
button.link:hover{color:var(--bad)}
button:disabled{opacity:.5;cursor:not-allowed;transform:none}
.row{display:flex;gap:12px;flex-wrap:wrap;align-items:flex-end}.row>div,.row>label{flex:1;min-width:170px}.row>.fit{flex:0 0 auto;min-width:0}
dl.kv{display:grid;grid-template-columns:minmax(120px,200px) 1fr;gap:8px 16px;margin:0;font-size:13px}
dl.kv dt{color:var(--muted)}dl.kv dd{margin:0;overflow-wrap:anywhere}
.pager{display:flex;gap:12px;align-items:center;justify-content:space-between;padding:12px 16px;font-size:12px;color:var(--muted);flex-wrap:wrap}
.pager a{font-weight:600}
form.inline{display:inline}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px}
.tiles>div{padding:12px 14px;border-radius:12px;background:var(--soft);display:grid;gap:2px}
.tiles span{font-size:12px;color:var(--muted)}.tiles strong{font-size:14px;overflow-wrap:anywhere}
.tiles>div.warn{background:var(--warnbg)}.tiles>div.warn strong{color:var(--warn)}
.lines>*{display:grid;gap:16px;align-items:center;padding:12px 24px;border-top:1px solid var(--hair);font-size:13px}
.dot{width:8px;height:8px;flex:0 0 8px;border-radius:999px;display:inline-block;background:var(--line-strong)}
.dot.ok{background:#38BB94}.dot.warn{background:#FFA030}.dot.bad{background:#F13C47}.dot.primary{background:var(--primary)}
.clip{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.need{display:flex;gap:14px;align-items:center;padding:14px 24px;border-top:1px solid var(--hair);font-size:13px}
.need .dot{margin-top:0}.need .t{flex:1;display:grid;gap:2px;min-width:0}
.onb{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px}
.onb>div{padding:16px;border-radius:12px;background:var(--soft);display:grid;gap:4px;align-content:start}
.runline{grid-template-columns:48px minmax(0,1fr) 100px 150px 150px}
.tabs{display:flex;gap:4px;flex-wrap:wrap;border-bottom:1px solid var(--line)}
.tabs a{display:flex;gap:8px;align-items:center;padding:10px 14px;font-size:13px;font-weight:600;color:var(--muted);border-bottom:2px solid transparent;margin-bottom:-1px}
.tabs a:hover{color:var(--ink)}
.tabs a.on{color:var(--primary);border-bottom-color:var(--primary)}
.tabs a span{padding:0 8px;border-radius:999px;background:var(--chip);color:var(--chipink);font-size:11px;line-height:18px;font-weight:700}
.tabs a.on span{background:var(--primary-100);color:var(--primary-700)}
.split{display:grid;grid-template-columns:minmax(0,1fr) 400px;gap:16px;align-items:start}
.split>.panel{position:sticky;top:16px;max-height:calc(100vh - 32px);overflow-y:auto;border-radius:16px}
.bulk{display:none;gap:8px;align-items:center;flex-wrap:wrap;padding:10px 16px;background:var(--primary-100);color:var(--primary-700);font-size:13px}
.lhead,.lrow{display:grid;grid-template-columns:40px minmax(0,1fr);align-items:center}
.lhead{background:var(--soft);border-bottom:1px solid var(--line);font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--softink)}
.lhead>span:first-child,.lrow>span:first-child{padding-left:16px;display:flex;align-items:center}
.lcols{display:grid;grid-template-columns:minmax(0,1fr) 130px 124px;gap:12px;align-items:center;padding:10px 16px 10px 0;min-width:0}
.lrow{border-bottom:1px solid var(--hair);font-size:13px}
.lrow a.lcols{color:var(--ink)}
.lrow:hover{background:var(--soft)}
.lrow.on{background:var(--primary-100);box-shadow:inset 3px 0 0 var(--primary)}
.sec{padding:14px 24px;border-top:1px solid var(--hair);display:grid;gap:8px}
.sec.soft{background:var(--soft);gap:10px}
.checkrow{display:grid;grid-template-columns:8px 78px minmax(0,1fr);gap:10px;align-items:baseline;font-size:13px}
.frow{display:grid;grid-template-columns:84px minmax(0,1fr);gap:12px;font-size:13px}
details.raw{border-top:1px solid var(--hair)}
details.raw>summary{list-style:none;cursor:pointer;padding:14px 24px;display:flex;justify-content:space-between;font-size:13px;font-weight:600}
details.raw>summary::-webkit-details-marker{display:none}
.filerow{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:2px 12px;align-items:center;padding:10px 12px;border-radius:10px;background:var(--soft);font-size:13px}
.upload{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.2fr);gap:24px}
.drop{border:1.5px dashed var(--line-strong);border-radius:12px;background:var(--soft);padding:24px;display:grid;gap:6px;justify-items:center;align-content:center;
text-align:center;cursor:pointer;min-height:180px;font-weight:400;color:var(--ink);font-size:13px;transition:border-color 160ms ease}
.drop{position:relative}
.drop input[type=file]{position:absolute;inset:0;width:100%;height:100%;opacity:0;cursor:pointer}
.drop:hover,.drop:focus-within{border-color:var(--primary)}
.drop .ic{width:44px;height:44px;border-radius:12px;background:var(--primary-100);color:var(--primary-700);display:grid;place-items:center;font-size:11px;font-weight:700}
button.pick{height:26px;padding:0 10px;border-radius:999px;font-size:12px;background:var(--chip);border-color:transparent;color:var(--chipink)}
.mapgrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px 16px;padding:4px 24px 20px}
.steps{display:flex;gap:8px;align-items:center;flex-wrap:wrap;font-size:12px;font-weight:600;color:var(--softink)}
.steps span{display:flex;gap:6px;align-items:center}
.steps span::before{content:"";width:8px;height:8px;border-radius:999px;background:var(--line-strong)}
.steps span.done{color:var(--ok)}.steps span.done::before{background:#38BB94}
.steps span.now{color:var(--primary-700)}.steps span.now::before{background:var(--primary)}
.steps i{width:24px;height:1px;background:var(--line-strong)}
.arow{display:grid;grid-template-columns:150px 140px minmax(0,1fr);gap:16px;padding:12px 24px;border-top:1px solid var(--hair);font-size:13px}
.arow .mono{color:var(--softink);overflow-wrap:anywhere}
.login{max-width:400px;margin:9vh auto;padding:0 16px;display:grid;gap:20px}
.login .brand{padding:0;color:var(--ink);justify-content:center}.login .brand b{color:var(--ink);font-size:18px}.login .brand small{color:var(--muted)}
.login form{display:grid;gap:14px}
.utool{display:flex;gap:12px 16px;align-items:center;flex-wrap:wrap;padding:16px 24px}
.utool form{display:flex;gap:8px;flex:0 1 400px;min-width:240px}
.utool input[type=search]{height:34px}
.fchips{display:flex;gap:8px;flex-wrap:wrap}
.fchips a{display:inline-flex;gap:6px;align-items:center;padding:4px 12px;border-radius:999px;border:1px solid var(--line);background:var(--soft);color:var(--ink);font-size:13px;font-weight:600}
.fchips a b{font-weight:700;color:var(--softink)}
.fchips a.on{background:var(--primary-100);border-color:#BAC6FF;color:var(--primary-700)}.fchips a.on b{color:var(--primary-700)}
table.users td{vertical-align:middle;padding-top:14px;padding-bottom:14px}
.member{display:grid;grid-template-columns:40px minmax(0,1fr);gap:12px;align-items:center}
.member .avatar{width:40px;height:40px;flex-basis:40px;border-radius:11px;color:#fff;font-size:13px}
.avatar.t0{background:#F0A35E}.avatar.t1{background:#8B74E8}.avatar.t2{background:#E77DAA}.avatar.t3{background:#54B996}.avatar.t4{background:#D9A441}.avatar.t5{background:#6E86EA}
.member .em{font-family:var(--mono);font-size:12px;color:var(--muted)}
.rb{display:inline-flex;padding:2px 8px;border-radius:5px;font-size:11px;line-height:18px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;border:1px solid var(--line);background:var(--chip);color:var(--softink)}
.rb.admin{background:#EEF2FF;border-color:#BAC6FF;color:#2F4FB9}
.rb.reviewer{background:#EAF8F3;border-color:#9CE0CC;color:#08785C}
.rb.pending{background:#FFF2DF;border-color:#FFD39A;color:#945500}
details.rowmenu{position:relative;display:inline-block;text-align:left}
details.rowmenu>summary{list-style:none;cursor:pointer;width:32px;height:32px;border-radius:8px;display:grid;place-items:center;font-size:11px;letter-spacing:1px;color:var(--muted)}
details.rowmenu>summary::-webkit-details-marker{display:none}
details.rowmenu>summary:hover,details.rowmenu[open]>summary{background:var(--chip);color:var(--ink)}
.rowmenu .menu{position:absolute;right:0;top:36px;z-index:10;min-width:220px;padding:6px;display:grid;background:#fff;border:1px solid var(--line);border-radius:10px;box-shadow:var(--shadow-md)}
.rowmenu .menu button{height:auto;width:100%;justify-content:flex-start;border:0;border-radius:7px;padding:9px 10px;font-size:13px;font-weight:600;background:transparent}
.rowmenu .menu button:hover{background:var(--soft);color:var(--ink);transform:none}
.rowmenu .menu button.bad,.rowmenu .menu button.bad:hover{color:var(--bad)}
.ufoot{display:flex;justify-content:space-between;gap:8px 16px;flex-wrap:wrap;padding:14px 24px;border-top:1px solid var(--line);font-size:12px;color:var(--muted)}
.backdrop{position:fixed;inset:0;z-index:30;display:flex;align-items:center;justify-content:center;background:rgba(35,40,60,.48);padding:16px}
.modal{width:min(540px,100%);max-height:calc(100vh - 32px);overflow-y:auto;background:#fff;border:1px solid var(--line);border-radius:16px;box-shadow:0 24px 80px rgba(23,31,56,.24)}
.modal header{padding:22px 24px 18px;border-bottom:1px solid var(--line);display:grid;gap:4px}
.modal header h2{margin:0;font-size:20px;line-height:28px}
.modal .body{padding:20px 24px;display:grid;gap:14px}
.modal footer{padding:14px 24px;border-top:1px solid var(--line);background:var(--soft);display:flex;justify-content:flex-end;gap:10px}
.rolegrid{display:grid;gap:10px;grid-template-columns:repeat(auto-fit,minmax(150px,1fr))}
.rolecard{border:1px solid var(--line);border-radius:10px;padding:12px;display:grid;gap:4px;align-content:start;cursor:pointer;font-weight:400;color:var(--ink);font-size:13px}
.rolecard .t{display:flex;gap:8px;align-items:center;font-weight:700}
.rolecard:has(input:checked){background:var(--primary-100);border-color:var(--primary)}
.linknote{background:#F4F6FE;border-color:#D4DBFF;display:grid;gap:8px}
.copyrow{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:10px;align-items:center}
.copylink{font-family:var(--mono);font-size:12px;line-height:18px;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:#fff;overflow-wrap:anywhere;user-select:all}
@media(max-width:900px){table.users .wide{display:none}.utool{padding:14px 16px}}
@media(max-width:900px){.app{display:block}.side{position:static;width:auto;height:auto}.side .grow{display:none}
.wrap{padding:20px 16px 96px}.bar{padding:10px 16px}.bar .search{max-width:none;width:100%}
dl.kv{grid-template-columns:1fr}dl.kv dt{margin-top:6px}
.split,.upload{grid-template-columns:1fr}.split>.panel{position:static;max-height:none}
.lcols{grid-template-columns:minmax(0,1fr) 110px}.lcols>span:nth-child(2){display:none}
.runline{grid-template-columns:40px minmax(0,1fr) auto}.runline>*:nth-child(3),.runline>*:nth-child(5){display:none}
.arow{grid-template-columns:1fr;gap:2px}.need{flex-wrap:wrap}}
`;

type NavItem = { href: string; label: string; key: string; tag: string; hint?: string; badge?: number; admin?: boolean };

export const Csrf: FC<{ session: Session }> = ({ session }) => <input type="hidden" name="_csrf" value={session.csrfToken} />;

export const Shell: FC<{ title: string; children?: Child }> = ({ title, children }) => (
  <html lang="en">
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <meta name="robots" content="noindex" />
      <title>{title} · Lead Engine</title>
      <link rel="icon" href="/assets/logo.png" />
      <link rel="preconnect" href="https://fonts.googleapis.com" />
      <link rel="stylesheet" href={FONTS} />
      <style dangerouslySetInnerHTML={{ __html: CSS }} />
    </head>
    <body>{children}</body>
  </html>
);

export const Brand: FC = () => (
  <a class="brand" href="/">
    <img src="/assets/logo.png" alt="Referrizer" />
    <span>
      <b>Lead Engine</b>
      <small>Scraped leads to approved exports</small>
    </span>
  </a>
);

// The message a redirect carried. It stays until the person closes it: an error is not something
// to fade away on its own.
export const Flash: FC<{ c: Ctx; inline?: boolean }> = ({ c, inline }) => {
  const okText = c.req.query("ok");
  const errText = c.req.query("err");
  const text = errText || okText;
  if (!text) return null;
  if (inline) return <div class={`note ${errText ? "err" : "ok"}`}>{text}</div>;
  const url = new URL(c.req.url);
  url.searchParams.delete("ok");
  url.searchParams.delete("err");
  return (
    <div class={`toast ${errText ? "err" : "ok"}`} role="status">
      <i></i>
      <span>{text}</span>
      <a href={`${url.pathname}${url.search}`}>Close</a>
    </div>
  );
};

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const text = parts.length > 1 ? `${parts[0]![0]}${parts[1]![0]}` : (parts[0] ?? "?").slice(0, 2);
  return text.toUpperCase();
}

export const Avatar: FC<{ name: string; small?: boolean }> = ({ name, small }) => (
  <span class={`avatar${small ? " sm" : ""}`}>{initials(name)}</span>
);

export const Page: FC<{
  c: Ctx;
  title: string;
  active: string;
  sub?: string;
  step?: string;
  crumb?: string;
  aside?: Child;
  children?: Child;
}> = ({ c, title, active, sub, step, crumb, aside, children }) => {
  const session = c.get("session");
  const nav = c.get("nav");
  const top: NavItem[] = [
    { href: "/", label: "Overview", key: "home", tag: "Ov" },
  ];
  const steps: NavItem[] = [
    { href: "/scrape", label: "Scrape", key: "scrape", tag: "1", hint: "Octoparse tasks" },
    { href: "/imports", label: "Import", key: "imports", tag: "2", hint: "Upload and match columns", badge: nav.unmapped },
    { href: "/checks", label: "Checks", key: "checks", tag: "3", hint: "DNC, VICIdial, reviews" },
    { href: "/enrich", label: "Enrich", key: "enrich", tag: "4", hint: "Reviews, emails, owner" },
    { href: "/exports", label: "Export", key: "exports", tag: "5", hint: "Batches and downloads" },
  ];
  const more: NavItem[] = [
    // Review is no longer a step (8 Dec 2026): a finished run is approved on the Enrich page. The
    // page stays for looking a lead up and for the rejected ones.
    { href: "/leads", label: "Leads", key: "review", tag: "Le" },
    { href: "/not-eligible", label: "Not eligible", key: "noteligible", tag: "Ne" },
    // Which brands and words keep a lead from being worked (16 Dec 2026).
    { href: "/filters", label: "Lead filters", key: "filters", tag: "Fi" },
    // No longer a stop on the way (22 Dec 2026): a request is confirmed in a popup on the page it
    // was made on. This lists what still waits (a request by someone who cannot approve it, or a
    // batch the app prepared by itself) and what was decided.
    { href: "/approvals", label: "Approvals", key: "approvals", tag: "Ap", badge: nav.pending },
    { href: "/audit-log", label: "Audit log", key: "audit", tag: "Lg" },
    // Sending a list's details again, or loading a list into another one. Rarely needed.
    { href: "/vici-repair", label: "VICIdial repair", key: "vicirepair", tag: "Vr", admin: true },
    { href: "/users", label: "Users", key: "users", tag: "Us", admin: true },
    { href: "/settings", label: "Settings", key: "settings", tag: "St", admin: true },
  ];
  const item = (entry: NavItem) => (
    <a href={entry.href} class={`item${entry.key === active ? " on" : ""}`}>
      <span class="tile">{entry.tag}</span>
      <span class="label">
        {entry.label}
        {entry.hint ? <small>{entry.hint}</small> : null}
      </span>
      {entry.badge ? <span class="badge">{count(entry.badge)}</span> : null}
    </a>
  );
  return (
    <Shell title={title}>
      <div class="app">
        <aside class="side">
          <Brand />
          {top.map(item)}
          <div class="group">Pipeline</div>
          {steps.map(item)}
          <div class="group">More</div>
          {more.filter((entry) => !entry.admin || can(session, "admin")).map(item)}
          <div class="grow"></div>
          <div class="writes">
            <strong>External writes are {nav.externalWrites ? "on" : "off"}</strong>
            <span>
              This build writes to nothing outside. Octoparse is only read. VICIdial is only read, to look up phone numbers. Close is
              known only from uploaded files, and exports are CSV files. Money is spent only on an enrichment run an admin approved.
            </span>
          </div>
        </aside>
        <div class="main">
          <header class="bar">
            <div class="crumb">
              <span>Lead Engine</span>
              <i>/</i>
              <b>{crumb ?? title}</b>
            </div>
            <div class="right">
              <form method="get" action="/leads" role="search">
                <input type="hidden" name="tab" value="all" />
                <input class="search" type="search" name="q" placeholder="Search leads by name, phone or website" aria-label="Search leads" />
              </form>
              <a class="me" href="/account" title="Your account">
                <Avatar name={session.user.name} />
                <span class="n">
                  {session.user.name}
                  <small>{session.user.role}</small>
                </span>
              </a>
              <form method="post" action="/logout" class="inline">
                <Csrf session={session} />
                <button class="sm" type="submit">
                  Sign out
                </button>
              </form>
            </div>
          </header>
          <main class="wrap">
            <div class="head">
              <div>
                {step ? <span class="eyebrow">{step}</span> : null}
                <h1>{title}</h1>
                {sub ? <p class="sub">{sub}</p> : null}
              </div>
              {aside ?? null}
            </div>
            {children}
          </main>
        </div>
      </div>
      {nav.confirm ? <ConfirmPopup c={c} item={nav.confirm} /> : null}
      <Flash c={c} />
    </Shell>
  );
};

export const APPROVAL_WHAT: Record<string, string> = {
  export_batch: "Export a batch of leads",
  run: "Delete an import and its leads",
  dnc_list: "Delete a do-not-call list",
  known_list: "Delete a VICIdial / Close file",
  enrich_run: "Enrich leads on Apify (costs money)",
};

export const APPROVAL_KIND: Record<string, string> = {
  export_batch: "Export",
  run: "Delete an import",
  dnc_list: "Delete a DNC list",
  known_list: "Delete a VICIdial / Close file",
  enrich_run: "Spend",
};

export const approveLabel = (item: Pick<ApprovalListItem, "action_type">) =>
  item.action_type === "delete" ? "Approve and delete now" : item.action_type === "spend" ? "Approve and start the run" : "Approve";

// The confirm step of a request, on the page it was made from: what it covers, as the Approvals
// page shows it, and the same two answers. Closing it leaves the request waiting.
const ConfirmPopup: FC<{ c: Ctx; item: ApprovalListItem }> = ({ c, item }) => {
  const session = c.get("session");
  const url = new URL(c.req.url);
  const back = localPath(`${url.pathname}${url.search}`) || "/";
  return (
    <div class="modal-back">
      <form method="post" action={`/approvals/${item.id}/decide`} class="card flush modal" role="dialog" aria-modal="true" aria-labelledby="confirm-h">
        <Csrf session={session} />
        <input type="hidden" name="back" value={back} />
        <div class="pad" style="display:grid;gap:14px">
          <div style="display:grid;gap:2px">
            <span class="eyebrow">Confirm: {APPROVAL_KIND[item.subject_type] ?? item.subject_type}</span>
            <h2 id="confirm-h" style="margin:0;font-size:18px">
              {APPROVAL_WHAT[item.subject_type] ?? item.subject_type} #{item.subject_id}
            </h2>
            <span class="muted small">
              {item.requested_by === session.user.id ? "You asked for this" : `${item.requester_name} asked for this`}
              {item.note ? ` · "${item.note}"` : ""}. Nothing has been done yet.
            </span>
          </div>
          <Estimate data={item.estimate_json} />
          {item.estimate_json.dncNeverLoaded === true ? (
            <div class="note warn">
              <b>No DNC list is loaded.</b> Approving this exports leads that have not been scrubbed against any do-not-call list.
            </div>
          ) : null}
        </div>
        <div class="card-f">
          <a class="fill small" href={back} data-later title="Closes this and leaves the request waiting. It can be decided later, under Approvals.">
            Decide later
          </a>
          <button class="danger" type="submit" name="decision" value="reject">
            Cancel it
          </button>
          <button class="primary lift" type="submit" name="decision" value="approve">
            {approveLabel(item)}
          </button>
        </div>
      </form>
      <script dangerouslySetInnerHTML={{ __html: "document.addEventListener('keydown',function(e){if(e.key==='Escape'){var a=document.querySelector('[data-later]');if(a)location.href=a.getAttribute('href')}});" }} />
    </div>
  );
};

const STATUS: Record<string, [label: string, tone: string]> = {
  in_review: ["In review", "warn"],
  needs_info: ["Needs info", "info"],
  approved: ["Approved", "ok"],
  rejected: ["Rejected", "bad"],
  exported: ["Exported", "ok"],
  duplicate: ["Duplicate", ""],
  in_vici: ["In VICIdial", ""],
  in_close: ["In Close", ""],
  blocked_dnc: ["Blocked DNC", "bad"],
  invalid: ["Invalid", "bad"],
  needs_mapping: ["Match columns", "warn"],
  processing: ["Importing", "warn"],
  done: ["Imported", "ok"],
  failed: ["Failed", "bad"],
  draft: ["Draft", "warn"],
  awaiting_approval: ["Awaiting approval", "warn"],
  running: ["Running", "warn"],
  pending: ["Waiting", "warn"],
  used: ["Approved", "ok"],
  void: ["No longer applies", ""],
  loaded: ["Loaded", "ok"],
  cancelled: ["Cancelled", ""],
  matched: ["Enriched", "ok"],
  mismatch: ["Different business, discarded", "warn"],
  not_found: ["Nothing found", ""],
};

export const statusLabel = (value: string) => STATUS[value]?.[0] ?? value.replace(/_/g, " ");

export const Chip: FC<{ value: string; label?: string; tone?: string; href?: string }> = ({ value, label, tone, href }) => {
  const cls = `chip ${tone ?? STATUS[value]?.[1] ?? ""}`;
  const text = label ?? statusLabel(value);
  return href ? (
    <a class={cls} href={href}>
      {text}
    </a>
  ) : (
    <span class={cls}>{text}</span>
  );
};

export function when(value: Date | string | null | undefined): string {
  if (!value) return "";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const day = date.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  const time = date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" });
  return `${day}, ${time} UTC`;
}

export function day(value: Date | string | null | undefined): string {
  if (!value) return "";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

export const count = (value: number) => value.toLocaleString("en-US");

// A US or Canadian number reads as (512) 555-0142; any other stays in its international form.
export function phone(value: string | null | undefined): string {
  if (!value) return "";
  const match = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(value);
  return match ? `(${match[1]}) ${match[2]}-${match[3]}` : value;
}

export const Pager: FC<{ page: number; pages: number; total: number; shown: number; href: (page: number) => string; noun: string; size: number }> = ({
  page,
  pages,
  total,
  shown,
  href,
  noun,
  size,
}) => (
  <div class="pager">
    <span>
      {total === 0 ? `No ${noun}` : `Showing ${count(shown)} of ${count(total)} ${noun}`}
      {pages > 1 ? ` · page ${page} of ${pages}` : ""}
    </span>
    <span style="display:flex;gap:12px">
      {page > 1 ? <a href={href(page - 1)}>← Previous</a> : null}
      {page < pages ? <a href={href(page + 1)}>Next →</a> : null}
      <span>{size} per page</span>
    </span>
  </div>
);

const ESTIMATE_LABELS: Record<string, string> = {
  batch: "Batch",
  target: "Goes to",
  targetRef: "Destination note",
  leads: "Leads",
  dncLists: "DNC lists loaded",
  dncNeverLoaded: "DNC scrub",
  cost: "Cost",
  service: "Service",
  monthlyCap: "Monthly limit",
  source: "Source",
  fileName: "File",
  rawRecords: "Raw rows",
  inExportBatches: "Leads in an export batch, which stay",
  duplicatesPointingHere: "Duplicates elsewhere that return to review",
  duplicatesStayingOut: "Duplicates elsewhere that stay out (their original was already enriched or turned down)",
  name: "List",
  numbers: "Numbers",
  leadsUnblocked: "Leads that stop being blocked",
  system: "Exported from",
  leadsReleased: "Leads that stop being marked as already there",
  canBeUndone: "Can be undone",
};

function estimateValue(key: string, value: unknown): string {
  if (key === "dncNeverLoaded") return value ? "Not done. No DNC list is loaded." : "Checked against the loaded lists";
  if (key === "target" && value === "csv") return "CSV file download";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (value === null || value === undefined || value === "") return "—";
  return typeof value === "number" ? count(value) : String(value);
}

// What an approval request covers, as the approver should see it.
export const Estimate: FC<{ data: Record<string, unknown> }> = ({ data }) => (
  <div class="tiles">
    {Object.entries(data)
      .filter(([key]) => ESTIMATE_LABELS[key])
      .map(([key, value]) => (
        <div class={key === "dncNeverLoaded" && value === true ? "warn" : ""}>
          <span>{ESTIMATE_LABELS[key]}</span>
          <strong>{estimateValue(key, value)}</strong>
        </div>
      ))}
  </div>
);

export function render(c: Ctx, page: unknown): Response | Promise<Response> {
  return c.html(html`<!doctype html>${page}`);
}
