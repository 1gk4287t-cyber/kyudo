// オフライン用 Service Worker（http(s) で配信したときだけ有効。file:// では動かない）
// 方針:
//  - cdn.jsdelivr.net（MediaPipe / Chart.js。バージョン固定済み）: キャッシュ優先。初回オンライン時に取得したものを以後オフラインで使う
//  - 同一オリジン（アプリ本体）: ネットワーク優先、失敗したらキャッシュ
// 初回は必ずオンラインで開き、カメラを起動して（モデルファイルを読み込ませて）ください。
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
function prefetchOne(c,u){
  // すでにキャッシュにあれば取り直さない（URL にバージョンが入っているので、同じ URL なら中身も同じ。更新のたびに数MBを落とし直さない）
  return c.match(u).then(hit=>{
    if(hit)return;
    const ac=new AbortController(),tm=setTimeout(()=>ac.abort(),PREFETCH_TIMEOUT_MS);
    return fetch(u,{mode:'cors',signal:ac.signal}).then(r=>{if(r.ok)return c.put(u,r);}).catch(()=>{}).finally(()=>clearTimeout(tm));
  });
}
self.addEventListener('install',e=>{
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then(c=>Promise.all(PREFETCH.map(u=>prefetchOne(c,u)))).catch(()=>{}));
});
self.addEventListener('activate',e=>e.waitUntil(
  caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==CACHE).map(k=>caches.delete(k)))).then(()=>self.clients.claim())
));
self.addEventListener('fetch',e=>{
  const req=e.request;
  if(req.method!=='GET')return;
  const u=new URL(req.url),cdn=u.hostname==='cdn.jsdelivr.net';
  if(!cdn&&u.origin!==location.origin)return;
  e.respondWith((async()=>{
    const cache=await caches.open(CACHE),hit=await cache.match(req);
    if(cdn&&hit)return hit;
    try{
      const res=await fetch(req);
      if(res&&(res.ok||res.type==='opaque'))cache.put(req,res.clone());
      return res;
    }catch(err){
      if(hit)return hit;
      throw err;
    }
  })());
});
