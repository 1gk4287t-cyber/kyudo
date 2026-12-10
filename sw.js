// オフライン用 Service Worker（http(s) で配信したときだけ有効。file:// では動かない）
// 方針:
//  - cdn.jsdelivr.net（MediaPipe / Chart.js。バージョン固定済み）: キャッシュ優先。初回オンライン時に取得したものを以後オフラインで使う
//  - 同一オリジン（アプリ本体）: ネットワーク優先、失敗したらキャッシュ
// 初回はオンラインで開いてください（アプリ本体・ライブラリ・骨格推定のモデルを先に取り込みます）。
// v2: 外部ライブラリを integrity 付き（CORS）で読み込むようにしたため、以前の no-cors の応答が残ったキャッシュを捨てる
const CACHE='kyudo-v2';
// 更新したら、古いキャッシュを消す前に外部ライブラリと骨格推定のモデルを取り込んでおく
// （以前はキャッシュ名を変えると、次にオンラインで開いてカメラを起動するまで、オフラインでは使えなかった）。
// mode:'cors' で取り込むと、<script>（no-cors）からも fetch（cors）からも使える。取り込めなかったものは、使ったときにキャッシュされる
const MP='https://cdn.jsdelivr.net/npm/@mediapipe/pose@0.5.1675469404/';
const PREFETCH=[
  'https://cdn.jsdelivr.net/npm/@mediapipe/drawing_utils@0.3.1675466124/drawing_utils.js?v=2',
  MP+'pose.js?v=2',
  'https://cdn.jsdelivr.net/npm/chart.js@4.4.0/dist/chart.umd.js?v=2',
  // SIMD 版は新しいブラウザ向け、wasm_bin 版は WebAssembly SIMD に対応していない古いブラウザ（iOS 16.4 より前の Safari など）向け
  ...['pose_solution_packed_assets_loader.js','pose_solution_packed_assets.data','pose_solution_simd_wasm_bin.js','pose_solution_simd_wasm_bin.wasm','pose_solution_simd_wasm_bin.data',
      'pose_solution_wasm_bin.js','pose_solution_wasm_bin.wasm','pose_web.binarypb','pose_landmark_full.tflite'].map(f=>MP+f)
];
// 1ファイルの取り込みにかける上限。電波が弱く止まったファイルは飛ばし（使ったときにキャッシュされる）、更新そのものは止めない
const PREFETCH_TIMEOUT_MS=20000;
// 同じオリジン（アプリ本体）をネットワークから待つ上限。キャッシュがあればこれを過ぎるとキャッシュで開く
const NET_TIMEOUT_MS=4000;
function prefetchOne(c,u){
  // すでにキャッシュにあれば取り直さない（URL にバージョンが入っているので、同じ URL なら中身も同じ。更新のたびに数MBを落とし直さない）
  return c.match(u).then(hit=>{
    if(hit)return;
    const ac=new AbortController(),tm=setTimeout(()=>ac.abort(),PREFETCH_TIMEOUT_MS);
    return fetch(u,{mode:'cors',signal:ac.signal}).then(r=>{if(r.ok)return c.put(u,r);}).catch(()=>{}).finally(()=>clearTimeout(tm));
  });
}
// アプリ本体（同じオリジン）。初めて開いたときの HTML は SW が動く前に読み込まれてキャッシュに入らないため、
// install のときに取り込んでおく（入れておかないと、1回開いただけでオフラインにすると起動できない）。
// 公開版は './' と index.html、開発版は kyudo_app_idb_1.html。無いものは 404 になるので飛ばす。
// 同じ URL でも中身は更新で変わるので、prefetchOne と違い毎回取り直す（cache:'reload' で HTTP キャッシュも通さない）
// 解析ロジック（analysis.js）は中身から決めた版を URL に付けて読む（HTML と組み合わせがずれないように）。
// 版は node stamp_analysis.js で HTML とここの両方に書き込む。古い版は activate で消す
const ANALYSIS='analysis.js?v=4a2dd379';
const APP_SHELL=['./','index.html','kyudo_app_idb_1.html',ANALYSIS,'manifest.webmanifest','icon-180.png','icon-192.png','icon-512.png'];
function fetchShell(c,u){
  const ac=new AbortController(),tm=setTimeout(()=>ac.abort(),PREFETCH_TIMEOUT_MS);
  return fetch(u,{cache:'reload',signal:ac.signal}).then(r=>{if(r.ok&&!r.redirected)return c.put(u,r);}).catch(()=>{}).finally(()=>clearTimeout(tm));
}
self.addEventListener('install',e=>{
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then(c=>Promise.all([...APP_SHELL.map(u=>fetchShell(c,u)),...PREFETCH.map(u=>prefetchOne(c,u))])).catch(()=>{}));
});
// 古い版の analysis.js を消す（キャッシュ番号は上げないので、残しておくと更新のたびにたまる）
function dropOldAnalysis(){
  const cur=new URL(ANALYSIS,self.registration.scope).href;
  return caches.open(CACHE).then(c=>c.keys().then(rs=>Promise.all(rs.filter(r=>new URL(r.url).pathname.endsWith('/analysis.js')&&r.url!==cur).map(r=>c.delete(r)))));
}
self.addEventListener('activate',e=>e.waitUntil(
  caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==CACHE).map(k=>caches.delete(k))))
    .then(()=>dropOldAnalysis().catch(()=>{})).then(()=>self.clients.claim())
));
self.addEventListener('fetch',e=>{
  const req=e.request;
  if(req.method!=='GET')return;
  const u=new URL(req.url),cdn=u.hostname==='cdn.jsdelivr.net';
  if(!cdn&&u.origin!==location.origin)return;
  // キャッシュを先に返したときも、取り直しが終わるまで SW を止めないよう、取り直しの完了を待たせる
  let netDone;e.waitUntil(new Promise(r=>{netDone=r;}));
  e.respondWith((async()=>{
    const cache=await caches.open(CACHE),hit=await cache.match(req);
    if(cdn&&hit){netDone();return hit;}
    // ネットワーク優先。ただし手元にキャッシュがあるときは、電波が弱くて NET_TIMEOUT_MS 以内に返ってこなければキャッシュを返す
    // （道場のつながりにくい Wi-Fi で起動が長く止まっていた）。取り直しはそのまま続け、届いたらキャッシュを新しくする
    // 応答はキャッシュへの書き込みを待たずに返す（書き込みは裏で続け、終わったら netDone）
    const net=fetch(req).then(res=>{
      if(res&&(res.ok||res.type==='opaque'))cache.put(req,res.clone()).catch(()=>{}).then(netDone);
      else netDone();
      return res;
    },err=>{netDone();throw err;});
    try{
      if(!hit)return await net;
      let tm;
      const slow=new Promise(r=>{tm=setTimeout(()=>r(hit),NET_TIMEOUT_MS);});
      const res=await Promise.race([net,slow]);
      clearTimeout(tm);
      return res;
    }catch(err){
      if(hit)return hit;
      // ページを開くとき（ホーム画面から ?… 付きで開いた場合も含む）は、キャッシュしておいたアプリ本体を返す
      if(req.mode==='navigate'){
        const page=await cache.match(req,{ignoreSearch:true})||await cache.match('./')||await cache.match('index.html')||await cache.match('kyudo_app_idb_1.html');
        if(page)return page;
      }
      throw err;
    }
  })());
});
