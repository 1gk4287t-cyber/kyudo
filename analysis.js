// 弓道アプリの解析ロジック（画面や保存に触れない部分）。kyudo_app_idb_1.html が <script src> で先に読み込む。
// tests/analysis.test.js もこのファイルをそのまま読んで試す（ブラウザ不要）。
// ここに置くもの: 撮影角度の表・八節の判定・採点・弱点・お手本の較正・骨格の重ね合わせ用の計算・幾何計算。
// DOM・IndexedDB・カメラに触れるコードは置かない。
// 外から使うもの: bowStrengthKg（HTML 側で定義。calcMetrics が呼ばれたときに読む）。
// 較正値（localStorage の kyudoTH）を TH.crit に読み込むのは HTML 側（このファイルの読込直後）。
// このファイルを変えたら node kyudo/stamp_analysis.js で HTML と sw.js の ?v= を付け直す（テストが確かめる）。

const AT={
  FRONT:{key:'front',label:'正面',badge:'ab-front',color:'#1a56a0',cam:0},
  BACK:{key:'back',label:'後方',badge:'ab-back',color:'#5a1a8b',cam:180},
  SIDE_L:{key:'side',label:'真横（左）',badge:'ab-side',color:'#0e6b6b',cam:90},
  SIDE_R:{key:'side',label:'真横（右）',badge:'ab-side',color:'#0e6b6b',cam:270},
  DIAGFL:{key:'diagf',label:'斜め前（左）',badge:'ab-diagf',color:'#1a6b3a',cam:45},
  DIAGFR:{key:'diagf',label:'斜め前（右）',badge:'ab-diagf',color:'#1a6b3a',cam:315},
  DIAGBL:{key:'diagb',label:'斜め後（左）',badge:'ab-diagb',color:'#8a5a00',cam:135},
  DIAGBR:{key:'diagb',label:'斜め後（右）',badge:'ab-diagb',color:'#8a5a00',cam:225},
  UNKNOWN:{key:'unknown',label:'検出中',badge:'ab-unknown',color:'#4a5568',cam:null},
};
const PHASES=['足踏','胴造','弓構','打起','引分','会','離れ','残身'];

// ═══════════════════════════════════════════
// 解析パラメータ（すべて暫定値・未較正）
// 有段者データと指導者評価で較正するまでは「参考値」として扱うこと。
// 値を変えたら session.thresholds にも残るので、後から再現できる。
// ═══════════════════════════════════════════
const TH={
  calibrated:false,
  minVis:0.3,
  // 推定弓力モデル: 手首間距離/肩幅 が drawRatioHome→drawRatioFull へ増えるほど弓力に近づく（線形）
  drawRatioHome:0.4,
  drawRatioFull:2.0,
  // 八節状態機械（時間は秒、速度は「肩幅/秒」、位置は肩-腰間距離で正規化）
  emaAlpha:0.4,
  calmSpeed:1.0,      // 足踏・胴造・弓構: 手首の速さがこれ未満なら静止とみなす
  dwellPrep:0.7,      // 足踏→胴造→弓構: 静止を続ける最小時間
  uchiokoshiRel:-0.3, // 打起: 手首が肩よりこの値より上（負=上）
  hikiwakeSpan:0.9,   // 引分: 手首間距離/肩幅
  kaiSpan:1.5,        // 会: 手首間距離/肩幅
  kaiMaxSpeed:0.6,    // 会: 引き幅の変化速度の上限
  kaiDwell:0.4,       // 会: 上記を満たし続ける最小時間
  hanareSpeed:3.0,    // 離れ: いずれかの手首の速さ
  zanshinDwell:0.25,  // 離れ→残身 までの時間
  autoStopDwell:1.5,  // 自動録画: 残身に入ってからこの秒数で録画を止める
  autoCountdown:5,    // 自動録画: 構えに入るまでのカウントダウン(秒)
  resetRel:0.35,      // 手がこの高さ(腰付近)まで下がったら次の射に備えて足踏へ戻す
  resetDwell:0.8,
  lostReset:1.5,      // 検出が途切れてこの秒数たったら足踏へ戻す
  minKaiFrames:5,     // 会と判定されたフレームがこれ未満なら全フレーム評価にフォールバック
  // 採点・弱点判定の基準（お手本データで較正できる）
  crit:{shoulderWarn:1.5,shoulderBad:3,hip:2,down:30,elbMin:148,elbMax:178,twist:20,pushExtend:96,spine:15,level:25,kaiMinSec:1.0,raiseMin:0,kuchiMax:15,kuchiUpMax:40,zanSpread:1.05,kaiSway:6}
  // kaiSway: 会の間の両拳のぶれ（位置の標準偏差、肩幅比%）の上限。研究では熟練者ほど会での拳の動きが小さい。値は暫定（姿勢推定の揺れ自体が数%あるため緩め）
  // pushExtend: 押手の真直度（肩→手首の直線距離/肩→肘→手首の経路）。上腕と前腕が同じ長さなら sin(肘角度/2) で、肘148°≒96%。
  //   以前の82%は肘約110°に当たり、肘角度の基準(elbMin 148°)と矛盾していた。
  // kuchiMax/kuchiUpMax: 口割り。公式の定義は「矢は口の高さ、口より上でもよいが下がってはいけない」なので、下側(kuchiMax)を厳しく、上側(kuchiUpMax)を緩くする。
};
const DEFAULT_CRIT=JSON.parse(JSON.stringify(TH.crit));
// 基準の版（critVer）。2: 押手の真直度を肘角度と整合する値に、口割りを上下別にした。それより前に保存した較正値のうち、意味が変わった項目は捨てて新しい既定値を使う
const CRIT_VER=2;

// 撮影角度ごとに意味を持つ指標。ここに無い角度では計算せず null にする（スコアにも表示にも入らない）。
// 肩・腰の水平度は画像上で肩が横に並ぶ角度でのみ意味がある。体の捩れは肩幅が見える角度のみ。
// 背骨の前後傾きは真正面/真後ろでは見えない。2D引き幅は真横のみ。
const METRIC_VALID={
  shoulderDiff:['front','back','diagf','diagb'],
  hipDiff:['front','back','diagf','diagb'],
  headTilt:['front','back'],
  torsoTwist:['front','back','diagf','diagb'],
  spineLean:['side','diagf','diagb'],
  drawDepth2D:['side'],
  // 押手の肘角度・伸び率の「採点」。真横から撮ると押手がカメラの方を向き、値がほぼ奥行き(z)の推定だけで決まって誤差が大きいため、
  // 真横では採点・弱点の指摘・較正に使わず、画面に参考値として出すだけにする（値そのものは calcMetrics で計算する）
  pushArm:['front','back','diagf','diagb']
};
const METRIC_LABEL={shoulderDiff:'肩の水平度',hipDiff:'腰の安定度',headTilt:'頭の傾き',torsoTwist:'体の捩れ',spineLean:'背骨前後',drawDepth2D:'引き幅(2D)',pushArm:'押手の肘・伸びの採点'};
// 保存済みの記録の撮影角度（表示名）から角度の種類を引く（コマごとの角度を持たない古い記録の採点し直し用）
function angleKeyOfLabel(label){for(const k in AT)if(AT[k].label===label)return AT[k].key;return 'unknown';}
function metricOk(name,key){const v=METRIC_VALID[name];return !v||v.includes(key);}
const clamp=(v,lo,hi)=>Math.max(lo,Math.min(hi,v));

// 八節ごとの評価項目。会だけが全項目、離れは瞬間動作なので採点しない（null）。
// 体の捩れ(twist)・背骨の前後傾き(spine)は MediaPipe の奥行き(z)に頼る指標で、単眼カメラの z は誤差が大きく尺度も一定でないため、
// 採点には入れず参考値として表示・指摘だけする（scoreFrame の twist/spine の分岐は較正済みデータで使う場合のために残す）。
const PHASE_CRITERIA={
  0:['shoulder','hip'],
  1:['shoulder','hip'],
  2:['shoulder','hip'],
  3:['shoulder','level'],
  4:['shoulder','pushExtend'],
  5:['shoulder','hip','down','elbow','pushExtend','kuchi'],
  6:null,
  7:['shoulder','down','pushExtend']
};
// m: calcMetrics の結果（角度で無効な指標は null）。評価できる項目が無ければ null。
// ded に配列を渡すと、減点した項目 {k,label,pen} を入れて返す（減点の内訳の表示用）
const DED_LABEL={shoulder:'肩の水平',hip:'腰の水平',down:'押手の下がり',elbow:'押手の肘角度',twist:'体の捩れ',pushExtend:'押手の伸び',spine:'背骨の傾き',level:'左右の拳の高さ',kuchi:'口割り'};
const gr=(base,extra,x)=>Math.round(base+extra*clamp(x,0,1));
function scoreFrame(m,phase,ded){
  const crit=PHASE_CRITERIA[phase];
  if(!crit)return null;
  const c=TH.crit;
  let pen=0,used=0;
  const has=v=>v!=null;
  crit.forEach(k=>{
    const before=pen;
    // 減点は「基準を外れたら base 点、外れた量に応じて最大 base+extra 点」の段階式（以前は外れたら一律の二択で、大きく崩れても減点が小さかった）
    if(k==='shoulder'&&has(m.shoulderDiff)){used++;const v=m.shoulderDiff;pen+=v>c.shoulderBad?gr(18,7,(v-c.shoulderBad)/c.shoulderBad):v>c.shoulderWarn?gr(7,11,(v-c.shoulderWarn)/Math.max(0.1,c.shoulderBad-c.shoulderWarn)):0;}
    else if(k==='hip'&&has(m.hipDiff)){used++;pen+=m.hipDiff>c.hip?gr(5,5,(m.hipDiff-c.hip)/c.hip):0;}
    else if(k==='down'&&has(m.downN)){used++;pen+=m.downN>c.down?gr(12,8,(m.downN-c.down)/c.down):0;}
    else if(k==='elbow'&&has(m.lElb)&&m.armScored!==false){used++;const e=m.lElb<c.elbMin?c.elbMin-m.lElb:m.lElb>c.elbMax?m.lElb-c.elbMax:0;pen+=e>0?gr(10,10,e/15):0;}
    else if(k==='twist'&&has(m.torsoTwist)){used++;pen+=m.torsoTwist>c.twist?8:0;}
    else if(k==='pushExtend'&&has(m.pushExtend)&&m.armScored!==false){used++;const e=c.pushExtend-m.pushExtend;pen+=e>0?gr(6,9,e/6):0;}
    else if(k==='spine'&&has(m.spineForward)){used++;pen+=Math.abs(m.spineForward)>c.spine?4:0;}
    else if(k==='level'&&has(m.sideN)){used++;pen+=m.sideN>c.level?gr(8,7,(m.sideN-c.level)/c.level):0;}
    else if(k==='kuchi'&&has(m.kuchi)){used++;const lo=m.kuchi-c.kuchiMax,hi=-m.kuchi-c.kuchiUpMax;pen+=lo>0?gr(8,8,lo/Math.max(1,c.kuchiMax)):hi>0?gr(8,8,hi/Math.max(1,c.kuchiUpMax)):0;}
    if(ded&&pen>before)ded.push({k,label:DED_LABEL[k]||k,pen:pen-before});
  });
  if(!used)return null;
  return clamp(Math.round(100-pen),0,100);
}

// ── 射法八節の状態機械 ──
// 足踏→胴造→弓構→打起→引分→会→離れ→残身 の順にだけ進む（打起以降は1段飛ばしのみ許可）。
// 足踏・胴造・弓構は姿勢だけでは区別できないため、静止時間で進める。
// 離れは「いずれかの手首の急な動き」で検出（離れでは手首間距離はむしろ広がるため、距離の急減は使わない）。
// 検出が途切れた/手が腰まで下がったら足踏へ戻る。時刻は呼び出し側から渡す（ms）ので、録画データで再現できる。
function phaseFeatures(lm,W,H){
  const P=i=>lm3(lm,i,W,H),ls=P(11),rs=P(12),lw=P(15),rw=P(16),lh=P(23),rh=P(24);
  if(![ls,rs,lw,rw,lh,rh].every(p=>p.v>TH.minVis))return null;
  const shW=dist3(ls,rs),torso=Math.abs((lh.y+rh.y)/2-(ls.y+rs.y)/2);
  if(shW<1||torso<1)return null;
  const n=p=>({x:p.x/shW,y:p.y/shW,z:p.z/shW});
  return{wristRel:((lw.y+rw.y)/2-(ls.y+rs.y)/2)/torso,span:dist3(lw,rw)/shW,lw:n(lw),rw:n(rw)};
}
function createPhaseSM(th){
  th=th||TH;
  let s;
  function reset(){s={phase:0,enterT:null,t:null,wr:null,span:null,spanVel:0,lw:null,rw:null,speed:0,calmSince:null,kaiSince:null,lowSince:null,lostSince:null,fastN:0,kaiRef:null,kaiFrom:null};}
  reset();
  const ema=(p,v,a)=>p==null?v:p+a*(v-p);
  const sm3=(p,v,a)=>p?{x:ema(p.x,v.x,a),y:ema(p.y,v.y,a),z:ema(p.z,v.z,a)}:v;
  const d3=(a,b)=>Math.sqrt((a.x-b.x)**2+(a.y-b.y)**2+(a.z-b.z)**2);
  function enter(p,t){s.phase=p;s.enterT=t;s.calmSince=null;s.kaiSince=null;}
  function update(f,t){
    if(!f){
      s.fastN=0;
      if(s.lostSince==null)s.lostSince=t;
      if(t-s.lostSince>th.lostReset*1000)reset();
      return s.phase;
    }
    s.lostSince=null;
    if(s.enterT==null)s.enterT=t;
    const dt=s.t==null?0:(t-s.t)/1000,ok=dt>0&&dt<0.5,a=th.emaAlpha;
    const wr=ema(s.wr,f.wristRel,a),span=ema(s.span,f.span,a);
    const lw=sm3(s.lw,f.lw,.6),rw=sm3(s.rw,f.rw,.6);
    if(ok){
      s.spanVel=ema(s.spanVel,(span-s.span)/dt,a);
      s.speed=Math.max(d3(lw,s.lw),d3(rw,s.rw))/dt;
      s.fastN=s.speed>th.hanareSpeed?s.fastN+1:0;
    }else s.fastN=0; // コマの間隔が空いたら、速い動きの連続は数え直す（途切れる前の数が残って離れを誤検出しないように）
    // 会の手首間距離の基準（離れで両手が開いたかの判定用）。会の間、速い動きのないコマで更新する
    if(s.phase===5&&s.speed<th.hanareSpeed)s.kaiRef=ema(s.kaiRef,f.span,.3);
    s.wr=wr;s.span=span;s.lw=lw;s.rw=rw;s.t=t;
    const calm=s.speed<th.calmSpeed&&Math.abs(s.spanVel)<th.kaiMaxSpeed;
    s.calmSince=calm?(s.calmSince==null?t:s.calmSince):null;
    const kaiPose=span>th.kaiSpan&&Math.abs(s.spanVel)<th.kaiMaxSpeed;
    s.kaiSince=kaiPose?(s.kaiSince==null?t:s.kaiSince):null;
    const calmFor=s.calmSince==null?0:(t-s.calmSince)/1000;
    const kaiFor=s.kaiSince==null?0:(t-s.kaiSince)/1000;
    const inPhase=(t-s.enterT)/1000;
    // 手が腰まで下がり続けたら（打起以降）射を中断/終了とみなして足踏へ
    s.lowSince=(s.phase>=3&&wr>th.resetRel)?(s.lowSince==null?t:s.lowSince):null;
    if(s.lowSince!=null&&(t-s.lowSince)/1000>=th.resetDwell){enter(0,t);s.lowSince=null;return s.phase;}
    const cond={
      1:()=>calmFor>=th.dwellPrep,
      2:()=>calmFor>=th.dwellPrep,
      3:()=>wr<th.uchiokoshiRel,
      4:()=>span>th.hikiwakeSpan&&wr>th.uchiokoshiRel,
      5:()=>kaiFor>=th.kaiDwell,
      // 離れ: 手首の速い動きと同時に両手が会より開いた、または速い動きが3コマ続いた。
      // 手首位置の推定が1コマだけぶれると「ぶれる・戻る」の2コマが速く見えるため、速さだけでは離れにしない（会が途中で打ち切られて「会が短い」と出ていた）
      6:()=>s.speed>th.hanareSpeed&&(s.fastN>=3||(s.kaiRef!=null&&f.span>s.kaiRef*1.08)),
      7:()=>inPhase>=th.zanshinDwell
    };
    const cands=[s.phase+1];
    if(s.phase+2>=3&&s.phase+2<=5)cands.push(s.phase+2);
    for(let i=cands.length-1;i>=0;i--){
      const j=cands[i];
      // 会は「会の姿勢を kaiDwell 秒続けた」時点で入るので、会の開始は姿勢が整った時刻（kaiSince）までさかのぼる。kaiFrom を見て呼び出し側が記録のコマを付け替える
      if(j<=7&&cond[j]()){const ks=s.kaiSince;enter(j,t);if(j===5){s.kaiFrom=ks;s.kaiRef=null;}break;}
    }
    return s.phase;
  }
  return{update,reset,get phase(){return s.phase;},get state(){return s;}};
}

// 連続する同一フェーズをまとめたタイムライン [{p,t0,t1}]
function buildTimeline(ts,ph){
  const seg=[];
  ts.forEach((t,i)=>{const last=seg[seg.length-1];if(last&&last.p===ph[i])last.t1=t;else seg.push({p:ph[i],t0:t,t1:t});});
  return seg;
}
// 録画フレームからセッションの集計を作る。
// 総合スコア: 射全体の流れで評価する。八節別スコア（各節自身の基準）を PHASE_WEIGHT で加重平均する（会を最重視、離れは採点しない）。
//   打起しの高さ・会の長さ・残身の開きは、節全体を見て八節別スコアから減点する。
//   八節別スコアが1つも無ければ、従来どおり会（無ければ全フレーム）の平均。
// 各指標（肩のずれ等）は「会」と判定されたフレームだけで集計（会が minKaiFrames 未満なら全フレーム）。
function summarizeFrames(frames,aspect){
  const avg=arr=>arr.length?arr.reduce((a,b)=>a+b,0)/arr.length:null;
  const kai=frames.filter(f=>f.phase===5);
  const useKai=kai.length>=TH.minKaiFrames;
  const basis=useKai?kai:frames;
  const mv=k=>avg(basis.map(f=>f.m[k]).filter(v=>v!=null));
  const metrics={
    score:Math.round(avg(basis.map(f=>f.m.score))||0),
    shoulderDiff:mv('shoulderDiff'),elbAngle:mv('lElb'),downN:mv('downN'),pushN:mv('pushN'),
    torsoTwist:mv('torsoTwist'),drawDepth3D:mv('drawDepth3D'),pushExtend:mv('pushExtend'),
    pullExtend:mv('pullExtend'),spineForward:mv('spineForward')
  };
  const fs=flowScore(frames,aspect);
  const phaseScores=fs.phaseScores,wtot=fs.score!=null?1:0;
  if(fs.score!=null)metrics.score=fs.score;
  const r1=v=>v==null?null:Math.round(v*10)/10;
  const col=(k,fn)=>frames.map(f=>fn?fn(f):r1(f.m[k]));
  const series={
    t:frames.map(f=>f.ts),ph:frames.map(f=>f.phase),sc:frames.map(f=>f.m.phaseScore),
    sh:col('shoulderDiff'),hip:col('hipDiff'),elb:col('lElb'),tw:col('torsoTwist'),
    dd:col('drawDepth3D'),pe:col('pushExtend'),qe:col('pullExtend'),sp:col('spineForward'),
    dn:col('downN'),pn:col('pushN'),sn:col('sideN'),rh:col('raiseH'),ku:col('kuchi'),
    // ak: そのコマで押手の肘角度・伸び率を採点に使えるか（1/0。真横などは 0）
    ak:frames.map(f=>f.m.armScored===false?0:1)
  };
  return{metrics,phaseScores:phaseScores.some(v=>v!=null)?phaseScores:null,basis:wtot>0?'flow':useKai?'kai':'all',series,timeline:buildTimeline(series.t,series.ph)};
}
// 八節別スコア（流れの減点込み）と、その加重平均の総合スコア。八節別スコアが1つも無ければ score は null
// 会が無いまま離れ・残身まで進んだ射（早気など）は、会を評価できないのではなく「会が無い」として会を KAI_MISSING_SCORE 点にする。
// 以前は会が評価対象から外れ、残りの節だけの平均になって、雑に引いても点数が高めに出ていた。
const KAI_MISSING_SCORE=40;
function flowScore(frames,aspect){
  const avg=a=>a.length?a.reduce((x,y)=>x+y,0)/a.length:null;
  const phaseScores=PHASES.map((_,p)=>{
    const v=frames.filter(f=>f.phase===p&&f.m.phaseScore!=null).map(f=>f.m.phaseScore);
    return v.length>=3?Math.round(avg(v)):null;
  });
  const kaiMissing=phaseScores[5]==null&&frames.some(f=>f.phase>=6);
  if(kaiMissing)phaseScores[5]=KAI_MISSING_SCORE;
  const fl=flowChecks(frames,TH.crit,aspect);
  // 会が無いとして40点にしたときは、会の短さ・拳のぶれの減点を重ねない（1〜2コマの会が「会が無い」より低い点になっていた）
  if(kaiMissing)delete fl.pen[5];
  Object.entries(fl.pen).forEach(([p,v])=>{if(phaseScores[p]!=null)phaseScores[p]=clamp(phaseScores[p]-v,0,100);});
  let wsum=0,wtot=0;
  phaseScores.forEach((v,p)=>{if(v!=null){wsum+=v*PHASE_WEIGHT[p];wtot+=PHASE_WEIGHT[p];}});
  return{phaseScores,score:wtot>0?Math.round(wsum/wtot):null,flow:fl};
}
// 会の間の両拳のぶれ（肩幅比%）。lms: 会のコマのランドマーク（33点×[x,y,z,v] の平らな配列）。
// 会に入った直後（最初の2割）は引き収めの動きが残るので除き、両手首それぞれの位置（肩の中点基準・肩幅で正規化）の標準偏差の大きい方を返す。10コマ未満は null
function kaiSwayPct(lms,aspect){
  aspect=aspect||4/3;
  const use=lms.slice(Math.floor(lms.length*0.2));
  if(use.length<10)return null;
  const pts={15:[],16:[]};
  use.forEach(l=>{
    const P=i=>({x:l[i*4]*aspect,y:l[i*4+1],v:l[i*4+3]});
    const ls=P(11),rs=P(12),sw=Math.hypot(ls.x-rs.x,ls.y-rs.y);
    if(sw<1e-3||ls.v<.5||rs.v<.5)return;
    const cx=(ls.x+rs.x)/2,cy=(ls.y+rs.y)/2;
    [15,16].forEach(i=>{const w=P(i);if(w.v>=.5)pts[i].push({x:(w.x-cx)/sw,y:(w.y-cy)/sw});});
  });
  const sd=a=>{if(a.length<10)return null;const mx=a.reduce((s,p)=>s+p.x,0)/a.length,my=a.reduce((s,p)=>s+p.y,0)/a.length;return Math.sqrt(a.reduce((s,p)=>s+(p.x-mx)**2+(p.y-my)**2,0)/a.length)*100;};
  const v=[sd(pts[15]),sd(pts[16])].filter(x=>x!=null);
  return v.length?Math.round(Math.max(...v)*10)/10:null;
}
// 採点方式の版。採点の仕方を変えたら上げる（保存済みの記録は、読込時に保存済みの時系列から今の方式で採点し直す）
//   3: 減点を段階式に、会が無い射は会を40点、会の短さの減点を最大30点に、会の拳のぶれを追加
//   4: 押手の肘角度・伸び率を、真横など奥行き頼みになる撮影角度では採点しない（METRIC_VALID.pushArm）
const SCORE_VER=4;
// 保存済みの記録を今の採点方式で採点し直す。推移グラフで新旧の点数が混ざらないようにするため。最初の元の点数は metrics.scoreOld に残す。
// 指標の時系列があれば各コマを今の基準で採点し直し、無ければ保存済みのコマごとの点(sc)を使う。時系列が無い記録（スナップ等）はそのまま。
// 返り値: 採点し直したら true
function rescoreSession(s){
  if(!s||s.scoreVer===SCORE_VER||!s.series||!s.series.t||!s.series.ph||!s.metrics)return false;
  const se=s.series,at=(k,i)=>se[k]?se[k][i]:null,canRebuild=!!(se.sh&&se.elb&&se.pe);
  // コマごとの角度を持たない古い記録は、記録全体の撮影角度で押手の肘・伸びを採点に使うか決める
  if(!se.ak){const a=metricOk('pushArm',angleKeyOfLabel(s.angle))?1:0;se.ak=se.t.map(()=>a);}
  const frames=se.t.map((t,i)=>{
    const m={raiseH:at('rh',i),drawDepth3D:at('dd',i)};
    if(canRebuild){Object.assign(m,{shoulderDiff:at('sh',i),hipDiff:at('hip',i),downN:at('dn',i),lElb:at('elb',i),pushExtend:at('pe',i),sideN:at('sn',i),kuchi:at('ku',i),armScored:se.ak[i]!==0});m.phaseScore=scoreFrame(m,se.ph[i]);}
    else m.phaseScore=at('sc',i);
    const lm=s.lm&&s.lm.length>=(i+1)*132?s.lm.slice(i*132,(i+1)*132):null;
    return{ts:t,phase:se.ph[i],m,lm};
  });
  const fs=flowScore(frames,s.aspect);
  if(fs.score==null)return false;
  if(canRebuild)se.sc=frames.map(f=>f.m.phaseScore);
  s.metrics=Object.assign({},s.metrics,{score:fs.score,scoreOld:s.metrics.scoreOld!=null?s.metrics.scoreOld:s.metrics.score});
  s.phaseScores=fs.phaseScores;s.scoreBasis='flow';s.rescored=true;s.scoreVer=SCORE_VER;
  return true;
}
// 互換のため（以前の名前）
const rescoreLegacySession=rescoreSession;
// 八節の重み（総合スコア用）。会を最重視、離れ(6)は採点しない
const PHASE_WEIGHT=[0.5,0.5,0.5,1,1.5,3,0,1];
// 節全体を見て分かること（1コマでは判定できない）: 打起しの高さ・会の長さ・離れの縮み。
// frames: [{ts,phase,m}] → {pen:{節:減点}, raiseMax, kaiSec, kaiSpan, zanSpan}
function flowChecks(frames,c,aspect){
  const avg=a=>a.length?a.reduce((x,y)=>x+y,0)/a.length:null;
  const of=(p,k)=>frames.filter(f=>f.phase===p&&f.m[k]!=null).map(f=>f.m[k]);
  const out={pen:{},raiseMax:null,kaiSec:0,kaiSpan:null,zanSpan:null};
  const rh=of(3,'raiseH');
  if(rh.length>=3){out.raiseMax=Math.max(...rh);if(out.raiseMax<c.raiseMin)out.pen[3]=8;}
  // 会の長さ（連続する会の区間の合計）
  let t0=null,prev=null;
  frames.forEach(f=>{if(f.phase===5){if(t0==null)t0=f.ts;prev=f.ts;}else if(t0!=null){out.kaiSec+=(prev-t0)/1000;t0=null;}});
  if(t0!=null)out.kaiSec+=(prev-t0)/1000;
  // 会が短い（早気）: 会の点から最大30点減点（以前は最大10点で、会の短い雑な射でも点数がほとんど下がらなかった）
  if(out.kaiSec>0&&out.kaiSec<c.kaiMinSec)out.pen[5]=Math.round(30*(1-out.kaiSec/c.kaiMinSec));
  // 会の間の両拳のぶれ（伸合いで静かに保てているか）
  const kf=frames.filter(f=>f.phase===5&&f.lm&&f.lm.length>=132);
  out.kaiSway=kaiSwayPct(kf.map(f=>f.lm),aspect);
  if(out.kaiSway!=null&&out.kaiSway>c.kaiSway)out.pen[5]=(out.pen[5]||0)+gr(5,10,(out.kaiSway-c.kaiSway)/c.kaiSway);
  // 離れで両手が開いたか: 残身の手首間距離が会より広がっているか
  const ks=of(5,'drawDepth3D'),zs=of(7,'drawDepth3D');
  if(ks.length>=3&&zs.length>=3){out.kaiSpan=avg(ks);out.zanSpan=avg(zs);if(out.zanSpan<out.kaiSpan*c.zanSpread)out.pen[7]=8;}
  return out;
}
// ランドマーク33点を [x,y,z,visibility]×33 の一次元配列にする（回帰テスト・較正用の保存）
function flatLm(lm){
  const out=new Array(33*4);
  for(let i=0;i<33;i++){const p=lm[i]||{};out[i*4]=Math.round((p.x||0)*1000)/1000;out[i*4+1]=Math.round((p.y||0)*1000)/1000;out[i*4+2]=Math.round((p.z||0)*1000)/1000;out[i*4+3]=Math.round((p.visibility||0)*100)/100;}
  return out;
}

// ── 弱点フィードバック（八節ごと） ──
// 保存済みの時系列(series)を局面ごとに平均し、基準(TH.crit)を外れた項目を重大度順に並べる。
// 重大度 sev は 1 で「要改善ライン」程度。基準値は暫定（お手本データで較正できる）。
const WEAK_RULES=[
  {id:'shoulder',ph:[0,1,2,3,4,5,7],k:'sh',sev:(v,c)=>v>c.shoulderWarn?(v-c.shoulderWarn)/Math.max(0.1,c.shoulderBad-c.shoulderWarn):0,
   text:(v,p)=>PHASES[p]+'で両肩の高さがずれています（'+v.toFixed(1)+'%）',tip:'肩甲骨を下げ、両肩を水平に保つ。引き手側の肩が上がっていないか確認する',
   // 体への負担の注意（調査: 研究の裏付けがあるのはこの癖だけ。洋弓の研究で、肩がすくみ首〜肩の筋肉が働きすぎる人ほど肩の痛みが多いという関連が報告されている。因果は未確認なので断定しない）
   care:'肩がすくむ癖が続くと、肩まわり（首から肩にかけての筋肉）に負担が集まりやすいという報告があります（洋弓の研究）。痛みが続くときは練習量を減らし、医療機関に相談してください。'},
  {id:'hip',ph:[0,1,2,5],k:'hip',sev:(v,c)=>v>c.hip?(v-c.hip)/Math.max(0.1,c.hip):0,
   text:(v,p)=>PHASES[p]+'で腰の高さがずれています（'+v.toFixed(1)+'%）',tip:'両足に均等に体重を乗せ、腰を水平に据える'},
  // 捩れ・背骨は奥行き推定に頼る参考値。重大度を下げ、文に（参考値）と付ける
  {id:'twist',ph:[0,1,2,5,7],k:'tw',ref:true,sev:(v,c)=>v>c.twist?(v-c.twist)/Math.max(1,c.twist):0,
   text:(v,p)=>PHASES[p]+'で肩と腰の向きがずれています（'+Math.round(v)+'°）',tip:'胴造りで肩・腰・足の線を揃え、首だけで的を見るようにする'},
  {id:'spine',ph:[0,1,5],k:'sp',abs:true,ref:true,sev:(v,c)=>v>c.spine?(v-c.spine)/Math.max(1,c.spine):0,
   text:(v,p)=>PHASES[p]+'で背骨が前後に傾いています（'+Math.round(v)+'°）',tip:'尾てい骨から頭頂まで一本の軸になるよう、背筋を伸ばす'},
  {id:'push',ph:[4,5,7],k:'pe',sev:(v,c)=>v<c.pushExtend?(c.pushExtend-v)/10:0,
   text:(v,p)=>PHASES[p]+'で押手が十分に伸びていません（伸び率'+Math.round(v)+'%）',tip:'押手を的の方向へ伸ばし、肘が曲がらないよう肩根から押し込む'},
  {id:'elbow',ph:[5],k:'elb',sev:(v,c)=>v<c.elbMin?(c.elbMin-v)/10:v>c.elbMax?(v-c.elbMax)/10:0,
   text:(v,p)=>PHASES[p]+'で押手の肘角度が基準外です（'+Math.round(v)+'°）',tip:'肘を突っ張りすぎず、曲げすぎず、自然に伸びた状態を保つ'},
  {id:'down',ph:[5,7],k:'dn',sev:(v,c)=>v>c.down?(v-c.down)/Math.max(1,c.down):0,
   text:(v,p)=>PHASES[p]+'で押手が肩より下がっています（肩幅比'+Math.round(v)+'%）',tip:'押手の拳が下がらないよう、肩を落としたまま的の中心へ向ける'},
  {id:'level',ph:[3],k:'sn',sev:(v,c)=>v>c.level?(v-c.level)/Math.max(1,c.level):0,
   text:(v,p)=>PHASES[p]+'で左右の拳の高さが揃っていません（肩幅比'+Math.round(v)+'%）',tip:'打起しでは両拳を同じ高さで、静かに持ち上げる'},
  // 口割り: 口より下(kuD)は厳しく、口より上(kuU)は緩く判定する（公式の定義「口より上でもよいが下がってはいけない」）
  {id:'kuchi-low',ph:[5],k:'kuD',sev:(v,c)=>v>c.kuchiMax?(v-c.kuchiMax)/Math.max(1,c.kuchiMax):0,
   text:(v,p)=>PHASES[p]+'で勝手が口割りより下がっています（肩幅比'+Math.round(v)+'%）',tip:'矢が口の高さで水平になるよう、勝手を顔に沿って口割りまで引き込む（口より下がらないように）'},
  {id:'kuchi-high',ph:[5],k:'kuU',sev:(v,c)=>v>c.kuchiUpMax?(v-c.kuchiUpMax)/Math.max(1,c.kuchiUpMax):0,
   text:(v,p)=>PHASES[p]+'で勝手が口割りより大きく上にあります（肩幅比'+Math.round(v)+'%）',tip:'口より少し上は許されるが、離れすぎないよう、矢が口の線に近い高さで引き収める'}
];
function phaseMeans(series){
  const out={},keys=['sh','hip','elb','tw','pe','qe','sp','dn','sn','sc','ku','rh','dd','kuD','kuU'],n=series.t.length;
  for(let i=0;i<n;i++){
    const p=series.ph[i],o=out[p]||(out[p]={n:0,sum:{},cnt:{},m:{}});o.n++;
    // 口割り(ku)・背骨(sp)は上下・前後どちらのずれも問題なので、コマごとに絶対値にしてから平均する（採点・較正と同じ扱い。平均してから絶対値にすると打ち消し合う）
    // kuD/kuU: 口割りの「口より下」「口より上」のずれだけを取り出した値（反対側は0）。上下が打ち消し合わないよう別々に平均する
    const ku=series.ku&&series.ku[i],armRef=series.ak&&series.ak[i]===0; // 真横など: 押手の肘・伸びは参考値なので弱点の判定に使わない
    keys.forEach(k=>{if(armRef&&(k==='elb'||k==='pe'))return;let v=k==='kuD'?(ku==null?null:Math.max(0,ku)):k==='kuU'?(ku==null?null:Math.max(0,-ku)):series[k]&&series[k][i];if(v!=null){if(k==='ku'||k==='sp')v=Math.abs(v);o.sum[k]=(o.sum[k]||0)+v;o.cnt[k]=(o.cnt[k]||0)+1;}});
  }
  Object.values(out).forEach(o=>{for(const k in o.sum)o.m[k]=o.sum[k]/o.cnt[k];});
  return out;
}
// → {findings:[{id,phase,sev,text,tip}] 重大度順, notEvaluated:[局面名]}
function analyzeWeakness(sess,crit){
  crit=crit||TH.crit;
  const res={findings:[],notEvaluated:[]};
  if(!sess||!sess.series||!sess.series.t)return res;
  const pm=phaseMeans(sess.series);
  PHASES.forEach((nm,p)=>{if(p!==6&&(!pm[p]||pm[p].n<3))res.notEvaluated.push(nm);});
  WEAK_RULES.forEach(r=>r.ph.forEach(p=>{
    const o=pm[p];if(!o||o.n<3||o.m[r.k]==null)return;
    const v=r.abs?Math.abs(o.m[r.k]):o.m[r.k],sev=r.sev(v,crit);
    if(sev>0)res.findings.push(r.ref?{id:r.id,phase:p,sev:sev*0.3,text:r.text(v,p)+'（参考値: 奥行きの推定に頼るため誤差が大きい）',tip:r.tip}:{id:r.id,phase:p,sev,text:r.text(v,p),tip:r.tip,care:r.care});
  }));
  // 打起しの高さ（打起の区間で一番高くなった位置）
  const se=sess.series,rhs=(se.rh||[]).filter((v,i)=>v!=null&&se.ph[i]===3);
  if(rhs.length>=3){const mx=Math.max(...rhs);if(mx<crit.raiseMin)res.findings.push({id:'raise',phase:3,sev:(crit.raiseMin-mx)/20+0.5,text:'打起しが低いです（拳が顔の高さまで上がっていません）',tip:'両拳を額より上、腕がおよそ45°になる高さまで、両拳を揃えて静かに打ち起こす'});}
  // 離れの縮み（残身の両手の開きが会より広がっていない）
  if(pm[5]&&pm[7]&&pm[5].n>=3&&pm[7].n>=3&&pm[5].m.dd!=null&&pm[7].m.dd!=null&&pm[7].m.dd<pm[5].m.dd*crit.zanSpread)
    res.findings.push({id:'zan',phase:7,sev:0.8,text:'離れで両手が開いていません（縮んだ離れ）',tip:'会で左右に伸び合い、その勢いのまま押手・勝手が肩の線に沿って大きく開くように離す'});
  // 会の拳のぶれ（伸合いで静かに保てているか）
  if(sess.lm&&sess.lm.length){
    const lms=[];se.ph.forEach((p,i)=>{if(p===5&&sess.lm.length>=(i+1)*132)lms.push(sess.lm.slice(i*132,(i+1)*132));});
    const sw=kaiSwayPct(lms,sess.aspect);
    if(sw!=null&&sw>crit.kaiSway)res.findings.push({id:'kai-sway',phase:5,sev:(sw-crit.kaiSway)/crit.kaiSway+0.3,text:'会で拳が動いています（ぶれ 肩幅比'+sw.toFixed(1)+'%）',tip:'引き収めたら拳の位置を保ったまま、詰合いから伸合いへ。左右に静かに伸び続け、拳を上下・前後に動かさない'});
  }
  // 会の長さ（目安。基準は kaiMinSec）
  const kaiMs=(sess.timeline||[]).filter(g=>g.p===5).reduce((a,g)=>a+g.t1-g.t0,0);
  if(sess.timeline&&sess.timeline.length&&!sess.isDemo){
    if(kaiMs===0)res.findings.push({id:'kai-none',phase:5,sev:0.5,text:'会を検出できませんでした',tip:'引き終わった位置で一度しっかり止まると、会として判定されます'});
    else if(kaiMs/1000<crit.kaiMinSec)res.findings.push({id:'kai-short',phase:5,sev:(crit.kaiMinSec-kaiMs/1000)/crit.kaiMinSec,text:'会が短いです（'+(kaiMs/1000).toFixed(1)+'秒）',tip:'引き込んだあと、詰合いから伸合いへと移る時間をとり、焦って離さない'});
  }
  res.findings.sort((a,b)=>b.sev-a.sev);
  return res;
}

// ── お手本データによる基準の較正 ──
function percentile(a,p){
  if(!a.length)return null;
  const s=[...a].sort((x,y)=>x-y),i=(s.length-1)*p,lo=Math.floor(i),hi=Math.ceil(i);
  return s[lo]+(s[hi]-s[lo])*(i-lo);
}
// refs: series を持つお手本セッション。会(5)のフレームだけを集める
function refStats(refs){
  const keys=['sh','hip','elb','tw','pe','sp','dn','sn','ku'],pool={};keys.forEach(k=>pool[k]=[]);
  const kai=[];
  refs.forEach(s=>{
    const se=s.series;if(!se||!se.ph)return;
    se.ph.forEach((p,i)=>{if(p!==5)return;const armRef=se.ak&&se.ak[i]===0;keys.forEach(k=>{if(armRef&&(k==='elb'||k==='pe'))return;const v=se[k]&&se[k][i];if(v!=null)pool[k].push(k==='sp'?Math.abs(v):k==='ku'?Math.max(0,v):v);});});
    const ms=(s.timeline||[]).filter(g=>g.p===5).reduce((a,g)=>a+g.t1-g.t0,0);
    if(ms>0)kai.push(ms/1000);
  });
  return{pool,kai,n:refs.length};
}
// お手本が3件以上で、各指標に約1秒分(30フレーム)以上のデータがある項目だけ提案する。
// データが少ない・偏っている場合に極端な基準（例: 腰のずれ0%）になるのを防ぐため、既定値の 0.6〜2 倍（下限系は固定の範囲）に制限する。
function suggestCrit(st){
  if(st.n<3)return null;
  const P=percentile,D=DEFAULT_CRIT,r1=v=>Math.round(v*10)/10,r0=Math.round,ok=k=>st.pool[k].length>=30,out={};
  const up=(v,d)=>clamp(v,d*0.6,d*2); // 上限系: 既定の0.6〜2倍
  if(ok('sh')){out.shoulderWarn=r1(up(P(st.pool.sh,.75),D.shoulderWarn));out.shoulderBad=r1(Math.max(up(P(st.pool.sh,.95),D.shoulderBad),out.shoulderWarn*1.5,out.shoulderWarn+0.5));}
  if(ok('hip'))out.hip=r1(up(P(st.pool.hip,.95),D.hip));
  if(ok('dn'))out.down=r0(up(P(st.pool.dn,.95),D.down));
  if(ok('elb')){out.elbMin=r0(clamp(P(st.pool.elb,.05),130,165));out.elbMax=r0(clamp(P(st.pool.elb,.95),170,180));}
  if(ok('tw'))out.twist=r0(up(P(st.pool.tw,.95),D.twist));
  if(ok('pe'))out.pushExtend=r0(clamp(P(st.pool.pe,.05),90,99)); // 肘角度の下限(130〜165°)とおおむね整合する範囲
  if(ok('sp'))out.spine=r0(up(P(st.pool.sp,.95),D.spine));
  if(ok('sn'))out.level=r0(up(P(st.pool.sn,.95),D.level));
  if(st.pool.ku&&st.pool.ku.length>=30)out.kuchiMax=r0(clamp(P(st.pool.ku,.95),5,30)); // 口より下側のずれ（上側 kuchiUpMax は固定）
  if(st.kai.length>=3)out.kaiMinSec=r1(clamp(P(st.kai,.5)*0.6,0.5,3));
  return Object.keys(out).length?out:null;
}

// ── 骨格の重ね合わせ ──
const BONES=[[11,12],[11,13],[13,15],[12,14],[14,16],[11,23],[12,24],[23,24],[23,25],[25,27],[24,26],[26,28]];
// 局面 phase のフレーム列のうち frac(0..1) の位置の骨格を返す。無ければ null。x は aspect(幅/高さ)倍して縦横比を保つ
function poseAt(sess,phase,frac){
  if(!sess||!sess.series||!sess.lm||!sess.lm.length)return null;
  const idx=[];sess.series.ph.forEach((p,i)=>{if(p===phase)idx.push(i);});
  if(!idx.length)return null;
  const i=idx[Math.round(clamp(frac,0,1)*(idx.length-1))],asp=sess.aspect||4/3,pts=[];
  if((i+1)*132>sess.lm.length)return null;
  for(let j=0;j<33;j++)pts.push({x:sess.lm[i*132+j*4]*asp,y:sess.lm[i*132+j*4+1],v:sess.lm[i*132+j*4+3]});
  return pts;
}
// 腰中点を原点、肩中点〜腰中点の距離を1として正規化（体格・撮影距離の違いを吸収）
function normPose(pts){
  const hx=(pts[23].x+pts[24].x)/2,hy=(pts[23].y+pts[24].y)/2,sx=(pts[11].x+pts[12].x)/2,sy=(pts[11].y+pts[12].y)/2;
  const t=Math.hypot(sx-hx,sy-hy)||1;
  return pts.map(p=>({x:(p.x-hx)/t,y:(p.y-hy)/t,v:p.v}));
}

// 撮影位置の確認: 全身が画面内に収まり、大きさが適切か
// opt.file: 動画ファイルの解析中（カメラを動かせないので、撮り方の案内ではなく動画の条件を伝える）
function framingCheck(lm,opt){
  const file=!!(opt&&opt.file);
  const vis=i=>lm[i].visibility||0,inFrame=i=>lm[i].x>0.02&&lm[i].x<0.98&&lm[i].y>0.02&&lm[i].y<0.98;
  const miss=[0,11,12,23,24,27,28].filter(i=>vis(i)<0.5||!inFrame(i));
  if(miss.length){
    if(file&&miss.some(i=>i>=27||i===0))return{ok:false,msg:'この動画は頭や足元が映っていません。全身が映った動画のほうが正しく判定できます'};
    if(miss.some(i=>i>=27))return{ok:false,msg:'足元まで入っていません。カメラを離す（目安: 横向き3〜4m、縦向き2.5〜3m）か、「🔭 広角」に切り替えてください'};
    if(miss.includes(0))return{ok:false,msg:'頭が切れています。カメラを離すか上へ向けるか、「🔭 広角」に切り替えてください'};
    return{ok:false,msg:'体の一部がはっきり映っていません。全身が映る位置にしてください'};
  }
  const h=Math.max(lm[27].y,lm[28].y)-lm[0].y;
  if(h<0.5)return{ok:false,msg:'遠すぎます。もう少し近づくと精度が上がります'};
  if(h>0.92)return{ok:false,msg:'近すぎます。少し離れてください'};
  return{ok:true,msg:''};
}

// ── 幾何計算 ──
// 座標系の統一: MediaPipe の x,y は画像の幅・高さで正規化、z は x とほぼ同じスケール。
// 距離・角度は x*W, y*H, z*W に揃えてから計算する（旧実装は x,y=px / z=正規化値が混在し、z がほぼ効いていなかった）。
// 注意: z は単眼推定のため x,y より精度が低い。
function lm3(lm,i,W,H){const p=lm[i];return{x:p.x*W,y:p.y*H,z:(p.z||0)*W,v:p.visibility||0};}
function ang3pt(a,b,c){
  const ab={x:a.x-b.x,y:a.y-b.y,z:(a.z||0)-(b.z||0)};
  const cb={x:c.x-b.x,y:c.y-b.y,z:(c.z||0)-(b.z||0)};
  const dot=ab.x*cb.x+ab.y*cb.y+ab.z*cb.z;
  const mag=Math.sqrt(ab.x**2+ab.y**2+ab.z**2)*Math.sqrt(cb.x**2+cb.y**2+cb.z**2);
  return mag>0?Math.acos(Math.max(-1,Math.min(1,dot/mag)))*180/Math.PI:0;
}
function dist3(a,b){return Math.sqrt((a.x-b.x)**2+(a.y-b.y)**2+((a.z||0)-(b.z||0))**2);}
// 体の捩れ：肩ラインと腰ラインの水平面(x-z)での角度差 (度)
function calcTorsoTwist(ls,rs,lh,rh){
  if(ls.v<TH.minVis||rs.v<TH.minVis||lh.v<TH.minVis||rh.v<TH.minVis)return null;
  let d=Math.abs((Math.atan2(rs.z-ls.z,rs.x-ls.x)-Math.atan2(rh.z-lh.z,rh.x-lh.x))*180/Math.PI);
  if(d>180)d=360-d;
  return d;
}
// 背骨の前後傾き (度)：肩中点が腰中点より前(+)/後(-)へどれだけ傾いているか
function calcSpineLean(ls,rs,lh,rh){
  if(ls.v<TH.minVis||rs.v<TH.minVis||lh.v<TH.minVis||rh.v<TH.minVis)return null;
  const dz=(ls.z+rs.z)/2-(lh.z+rh.z)/2,dy=(lh.y+rh.y)/2-(ls.y+rs.y)/2;
  return Math.round(Math.atan2(dz,dy)*180/Math.PI);
}
// 腕の伸び率：肩→手首の直線距離 / 肩→肘→手首の経路長 (%)。100=完全に伸びている
function calcArmExtend(sh,el,wr){
  if(sh.v<TH.minVis||el.v<TH.minVis||wr.v<TH.minVis)return null;
  const via=dist3(sh,el)+dist3(el,wr);
  return via>0?Math.round(dist3(sh,wr)/via*100):null;
}

// 返す値のうち、撮影角度で意味を持たない指標は null。
// 力の値は実測ではなく推定: pushN/pullN = 弓力 × 引き尺比（手首間距離/肩幅を drawRatioHome..drawRatioFull で線形に0..1へ）。
// 押手と引手は釣り合うので同じ値になる。downN/sideN は N ではなく肩幅比(%)の指数。
function calcMetrics(lm,ang,W,H){
  const P=i=>lm3(lm,i,W,H);
  const nose=P(0),ls=P(11),rs=P(12),le=P(13),re=P(14),lw=P(15),rw=P(16),lh=P(23),rh=P(24);
  const key=ang.key,ok=n=>metricOk(n,key),vis=(...ps)=>ps.every(p=>p.v>TH.minVis);
  const disabled=Object.keys(METRIC_VALID).filter(n=>!ok(n)).map(n=>METRIC_LABEL[n]);

  const shoulderDiff=ok('shoulderDiff')&&vis(ls,rs)?Math.abs(ls.y-rs.y)/H*100:null;
  const hipDiff=ok('hipDiff')&&vis(lh,rh)?Math.abs(lh.y-rh.y)/H*100:null;
  const lElb=vis(ls,le,lw)?ang3pt(ls,le,lw):null;
  const rElb=vis(rs,re,rw)?ang3pt(rs,re,rw):null;

  const shW=vis(ls,rs)?dist3(ls,rs):0;
  const ratio=shW>1&&vis(lw,rw)?dist3(lw,rw)/shW:null;
  const drawDepth3D=ratio!=null?Math.round(ratio*100):null;
  const frac=ratio!=null?clamp((ratio-TH.drawRatioHome)/(TH.drawRatioFull-TH.drawRatioHome),0,1):null;
  const pushN=frac!=null?Math.round(bowStrengthKg*9.8*frac):null;
  const pullN=pushN;
  const downN=shW>1&&vis(lw,ls)?Math.max(0,(lw.y-ls.y)/shW*100):null;
  const sideN=shW>1&&vis(lw,rw)?Math.abs(lw.y-rw.y)/shW*100:null;

  // 力ベクトル（表示用の幾何ベクトル）
  let pushVec=null,pullVec=null,downVec=null;
  if(key==='side'){
    if(vis(lw,ls))pushVec={ox:ls.x,oy:ls.y,fx:lw.x-ls.x,fy:lw.y-ls.y};
    if(vis(rw,rs))pullVec={ox:rw.x,oy:rw.y,fx:rs.x-rw.x,fy:rs.y-rw.y};
  } else {
    if(vis(lw,ls))pushVec={ox:lw.x,oy:lw.y,fx:(ls.x-lw.x)*.5,fy:(ls.y-lw.y)*.5};
    if(vis(rw,rs))pullVec={ox:rw.x,oy:rw.y,fx:(rs.x-rw.x)*.4,fy:(rs.y-rw.y)*.4};
  }
  if(downN>16&&pushVec)downVec={ox:pushVec.ox+pushVec.fx,oy:pushVec.oy+pushVec.fy,fx:0,fy:Math.min(40,(lw.y-ls.y)*.5)};

  const torsoTwist=ok('torsoTwist')?calcTorsoTwist(ls,rs,lh,rh):null;
  const spineForward=ok('spineLean')?calcSpineLean(ls,rs,lh,rh):null;
  const pushExtend=calcArmExtend(ls,le,lw);
  const pullExtend=calcArmExtend(rs,re,rw);

  // 打起しの高さ: 両拳の中点が鼻よりどれだけ上か（肩幅比%、正=上）
  const raiseH=shW>1&&nose.v>.4&&vis(lw,rw)?(nose.y-(lw.y+rw.y)/2)/shW*100:null;
  // 口割り: 会で勝手(右手首)が口の高さからどれだけずれているか（肩幅比%、正=口より下）
  const mL=P(9),mR=P(10);
  const kuchi=shW>1&&vis(rw)&&mL.v>.4&&mR.v>.4?(rw.y-(mL.y+mR.y)/2)/shW*100:null;
  const ex={};
  ex.headTilt=ok('headTilt')&&nose.v>.4&&vis(ls,rs)?(nose.x-(ls.x+rs.x)/2)/W*100:null;
  ex.drawDepth=ok('drawDepth2D')&&vis(rw,rs)?Math.round(Math.abs(rw.x-rs.x)/W*100):null;

  const m={shoulderDiff,hipDiff,lElb,rElb,pushN,pullN,downN,sideN,
           pushVec,pullVec,downVec,ex,torsoTwist,drawDepth3D,spineForward,pushExtend,pullExtend,
           raiseH,kuchi,disabled,ang,armScored:ok('pushArm')};
  // 局面を問わない全項目基準のスコア（スナップショット用・「会」の基準と同じ）。局面別スコアは onResults で m.phaseScore に入れる
  m.score=scoreFrame(m,5)??0;
  return m;
}
