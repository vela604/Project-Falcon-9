/* Guided Mission Pro: HUD front end on the real physics and guidance workers. */

const TAU=Math.PI*2,D2R=Math.PI/180,RE=6371000,TEND=542,MONO='"DM Mono",ui-monospace,Menlo,Consolas,monospace',SANS='"Barlow Semi Condensed",system-ui,sans-serif';
const clamp=(x,a,b)=>Math.min(b,Math.max(a,x));
const mix=(a,b,t)=>[a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t,a[2]+(b[2]-a[2])*t];
const rgb=(c,a=1)=>`rgba(${c[0]|0},${c[1]|0},${c[2]|0},${a})`;
const ss=(a,b,x)=>{const t=clamp((x-a)/(b-a),0,1);return t*t*(3-2*t)};
const wrapA=a=>{a=(a+Math.PI)%TAU;if(a<0)a+=TAU;return a-Math.PI};
const nice=x=>{const p=Math.pow(10,Math.floor(Math.log10(x))),m=x/p;return(m<2?1:m<5?2:5)*p};
const f1=v=>(v>=0?'+':'')+v.toFixed(1),vl=v=>Math.sign(v)*(8+20*Math.log10(1+Math.abs(v)/3));
const lg=(a,b,t)=>Math.exp(Math.log(a)*(1-t)+Math.log(b)*t),km=v=>v>=2000?v/1000+' km':v+' m';


const G={u:1,ef:true,grid:false,n:2,fuel:{},ph:[],toast:'',toastT:0,now:0};
const UN=[['m/s',1],['km/h',3.6],['mph',2.23694],['kn',1.94384]],$=id=>document.getElementById(id),CF=()=>(typeof CONFIG!=='undefined'?CONFIG:{EARTH_RADIUS:6371000,EARTH_OMEGA:7.2921159e-5,LAUNCH_SITE_ANGLE_0:0});
const GS=()=>window.__lastGuideStatus||null;
const say=m=>{G.toast=m;G.toastT=performance.now()+3500};
const fd=m=>Math.abs(m)>=1000?(Math.abs(m)/1000).toFixed(1)+' km':Math.round(Math.abs(m))+' m',fv=v=>(v*UN[G.u][1]).toFixed(v*UN[G.u][1]>=100?0:1)+' '+UN[G.u][0],mmss=t=>String(Math.floor(Math.max(0,t)/60)).padStart(2,'0')+':'+String(Math.floor(Math.max(0,t)%60)).padStart(2,'0');
const disp=n=>n.split(/[\s_]+/).map(w=>['MECO','RCS','GNC','GNCV1','ASDS','LEO'].includes(w.toUpperCase())?w.toUpperCase():w[0].toUpperCase()+w.slice(1).toLowerCase()).join(' ');

/* ---------- target landing pad = whatever the active guidance is aiming at ---------- */
let _tp={k:'',v:{id:'LZ-1',x:400,h:0},t:0};
function targetPad(){const now=performance.now();if(now-_tp.t<400)return _tp.v;_tp.t=now;let spec='LZ-1';
 try{const g=(GS()&&GS().active)||(document.getElementById('guideSelect')||{}).value,ap=window.__activePreset,p=ap&&ap.id&&typeof getPresetById==='function'?getPresetById(ap.id):null,c=(p&&p.constants)||((typeof getGuideDefaultPreset==='function'&&getGuideDefaultPreset(g))||{}).constants||{};spec=(c.mission&&c.mission.TARGET_LANDING_PAD)||'LZ-1'}catch(e){}
 const a=String(spec).split(',').map(x=>x.trim()),pads=(CF().LANDING_PADS||[]),pad=pads.find(x=>x&&x.id===a[0]&&x.enabled!==false);
 _tp.v=pad?{id:pad.id,x:pad.arcOffsetM||0,h:pad.heightM||0}:(a[1]&&isFinite(+a[1])?{id:a[0],x:+a[1]*1000,h:0}:{id:'LZ-1',x:400,h:0});return _tp.v}
/* ---------- real state adapter ---------- */
function snap(want,body){
 const b=typeof state!=='undefined'&&state.bodies?body||pick(want):null;if(!b||!(b.rx||b.ry))return null;
 const C=CF(),t=state.simTime,r=Math.hypot(b.rx,b.ry),ur=[b.rx/r,b.ry/r],ue=[b.ry/r,-b.rx/r];
 const vr=b.vx*ur[0]+b.vy*ur[1],vtIn=b.vx*ue[0]+b.vy*ue[1],vtEf=vtIn-C.EARTH_OMEGA*r,vt=G.ef?vtEf:vtIn;
 const nx=-Math.sin(b.theta),ny=Math.cos(b.theta),nose=Math.atan2(nx*ur[0]+ny*ur[1],nx*ue[0]+ny*ue[1]),va=Math.atan2(vr,vt),ref=Math.cos(nose-va)>=0?va:va+Math.PI;
 const x=C.EARTH_RADIUS*(Math.atan2(b.rx,b.ry)-C.EARTH_OMEGA*t-(C.LAUNCH_SITE_ANGLE_0||0)),en=(b.engines||[]).map(e=>({c:!!e.isCenter,a:e.angleDeg||0,f:e.Fmax>0?clamp(e.currentF/e.Fmax,0,1):0}));
 const m0=b.members&&b.members[0],role=b.payloadBody?'p':b.fairingHalf?'f':(m0&&m0.stageRole==='booster')?'b':'s',tank=Math.max(0,(b.fuelMass||0)-(b.memberFuel||[]).slice(1).reduce((a,v)=>a+v,0)),ref0=m0&&typeof memberMaxFuel==='function'?memberMaxFuel(m0,b.members[1]||null):0;
 const gf=b.gridFins&&b.gridFins.L?Math.abs(b.gridFins.L.deploy)<45:false;
 const pad=targetPad(),MU=3.986004418e14,eps=(b.vx*b.vx+b.vy*b.vy)/2-MU/r,hh=Math.abs(b.rx*b.vy-b.ry*b.vx),ee=Math.sqrt(Math.max(0,1+2*eps*hh*hh/(MU*MU))),aa=eps<0?-MU/(2*eps):null;
 return{dx:pad.x-x,padId:pad.id,padH:pad.h,spEf:Math.hypot(vr,vt),ha:aa?aa*(1+ee)-C.EARTH_RADIUS:null,hp:aa?aa*(1-ee)-C.EARTH_RADIUS:null,b,t,alt:Math.max(0,r-C.EARTH_RADIUS),vr,vt,vx:vt,sp:Math.hypot(vr,vt),x,nose,va,ref,aoa:wrapA(nose-ref),tilt:wrapA(Math.PI/2-nose)/D2R,en,thr:en.reduce((a,e)=>Math.max(a,e.f),0),
  fuel:ref0>0?100*tank/ref0:0,ft:tank/1000,role,id:b.id,legs:b.legs?clamp(b.legs.progress||0,0,1):0,fins:gf,stack:!!(b.members&&b.members.some(m=>m.stageRole==='stage'))&&role==='b'}}
/* ---------- mission phases: real status + the sim's own mission record; unknown times stay unknown ---------- */
const SHARED=['ASCENT','MECO','SEPARATION'],ROLE={FLIP:'b',BOOSTBACK_BURN:'b',PRE_ENTRY_STEER:'b',ENTRY_BURN:'b',POST_ENTRY_STEER:'b',LANDING_BURN_ALIGN:'b',LANDING_BURN:'b',TOUCHDOWN_COMPLETE:'b','ORBIT BURN':'s','APOGEE TRIM':'s',COAST:'s',CIRCULARIZE:'s','PAYLOAD DEPLOY':'s',DEORBIT:'s','MISSION COMPLETE':'s',IMPACT:'s',IMPACT_COAST:'s'};
const ofHalf=(list, live, b, idx) => list.filter(e => {
    if (!e || !['CHUTE_DEPLOY', 'FAIRING_SPLASHDOWN', 'SPLASHDOWN'].includes(e.name)) return true;
    const side = b && b.fairingHalf && b.fairingHalf.side;
    if (e.side != null && side != null) return e.side === side; // left/right half
    return live && e.bodyId ? !!b && e.bodyId === b.id : e.bodyIdx === idx; // older records
  });
function buildPhases(r,body){const st=GS();if(!st)return[];
 const role={b:'booster',s:'stage',f:'fairing',p:'payload'}[r],log=Object.assign({},st.phaseLog||{}),rec=window.__currentMissionRecord,rt={},ev=(st.events||[]),rev=(rec&&rec.events)||[];
 if(!st.active&&!Object.keys(log).length)return[];
 if(rec&&Array.isArray(rec.phases))rec.phases.forEach(p=>{if(Number.isFinite(p.startT))rt[p.name]=p.startT});
 let seq=(st.phaseSequence||[]).slice();
 if(role==='booster'){if(!log.Liftoff)log.Liftoff=log.ASCENT||{startT:0,endT:null};if(!seq.includes('Liftoff'))seq.unshift('Liftoff')}
 /* fairing and payload phases come from sim events, same as the sim's own panel */
 const own=role==='fairing'?[['Fairing Release','FAIRING_DEPLOY'],['Chute Deploy','CHUTE_DEPLOY'],['Ocean Splash','FAIRING_SPLASHDOWN','SPLASHDOWN']]:role==='payload'?[['Payload Release','PAYLOAD_RELEASE']]:null;
 if(own){seq=own.map(o=>o[0]);own.forEach((o,i)=>{const idx=state.bodies.indexOf(body),hit=(l,live)=>ofHalf(l,live,body,idx).find(e=>e&&o.indexOf(e.name)>0&&Number.isFinite(e.t)),h=hit(ev,true),q=hit(rev,false);delete rt[o[0]];delete log[o[0]];if(h)log[o[0]]={startT:h.t,endT:i===own.length-1?h.t:null};if(q&&rt[o[0]]==null)rt[o[0]]=q.t})}
 else{const cross=typeof _PHASE_CROSS_ROLE!=='undefined'?_PHASE_CROSS_ROLE:{};
  seq=seq.filter(n=>{if(n==='ASCENT')return false;if((cross[n]&&cross[n].includes(role))||n==='Liftoff'||SHARED.includes(n))return true;const L=log[n];return L&&L.bodyTag&&L.bodyTag!=='?'?L.bodyTag===role:ROLE[n]===r})}
 const o=seq.map(n=>{const L=log[n],live=!!L&&!L.__pending&&Number.isFinite(L.startT),known=live||rt[n]!=null;
  return{n,label:disp(n==='SEPARATION'?'Stage separation':n),live,unk:!known,pred:!live,at:live?L.startT:rt[n],end:live?L.endT:null,cur:false,burn:/BURN|Liftoff|CIRCULARIZE/i.test(n)}});
 /* current = the latest phase that has really started; earlier ones left open are finished */
 if(rt.ASCENT!=null)o.forEach(p=>{if(p.n==='Liftoff'&&!p.live){p.at=rt.ASCENT;p.unk=false}});
 let key=0;o.forEach(p=>{p.k=key=p.unk?key+.001:p.at});o.sort((a,b)=>a.k-b.k);
 let c=-1;o.forEach((p,i)=>{if(p.live&&(c<0||p.at>=o[c].at))c=i});
 if(c>=0){o[c].cur=o[c].end==null;o.forEach((p,i)=>{if(p.live&&i!==c&&p.end==null)p.end=o.filter(q=>q.live&&q.at>p.at).reduce((m,q)=>Math.min(m,q.at),o[c].at)})}
 return o}

/* Positions on the arc. Only live and recorded times are real; a phase that has not happened always stays ahead of now. */
function timed(ph,now){let prev=-45;const o=ph.map(p=>{const t0=p.live?p.at:p.unk?Math.max(prev+45,now+15):Math.max(p.at,prev+1,now+.5);prev=t0;return Object.assign({},p,{t0})});
 o.forEach((p,i)=>{p.t1=p.end!=null?p.end:o[i+1]?o[i+1].t0:Math.max(p.t0,now)+30;if(p.t1<=p.t0)p.t1=p.t0+3});return o}

/* ---------- layout ---------- */
function lay(W,H){const U=clamp(Math.min(W,H*1.25)/540,.62,1.3),land=W>=H*1.02,sw=clamp(80*U,66,100),roomy=!land&&W/2-sw-10>=76,L={U,land,roomy,sw,T:42};
 if(land){L.rw=clamp(84*U,72,104);L.lw=clamp(104*U,92,134);L.l=L.lw;L.r=L.rw;L.b=8}else{L.bh=clamp(98*U,82,118);L.l=0;L.r=0;L.b=L.bh}
 if(!land&&!roomy)L.T=62;L.fx=L.l;L.fy=L.T;L.fw=W-L.l-L.r;L.fh=H-L.T-L.b;return L}

/* ---------- indicators ---------- */
function vec(c,x,y,ux,uy,len,al,dash,lab,lx,ly,gap,fs){
 const x0=x+ux*gap+lx,y0=y+uy*gap+ly,x1=x0+ux*len,y1=y0+uy*len,px=-uy,py=ux,col=`rgba(255,255,255,${al})`;
 c.save();c.strokeStyle=col;c.fillStyle=col;c.lineWidth=1.3;c.lineCap='round';c.lineJoin='round';c.setLineDash(dash);c.beginPath();c.moveTo(x0,y0);c.lineTo(x1,y1);c.stroke();c.setLineDash([]);
 c.beginPath();c.moveTo(x1-ux*6+px*3.5,y1-uy*6+py*3.5);c.lineTo(x1,y1);c.lineTo(x1-ux*6-px*3.5,y1-uy*6-py*3.5);c.stroke();
 c.font=`500 ${fs}px ${MONO}`;c.shadowColor='#000';c.shadowBlur=6;
 if(Math.abs(ux)>.5){c.textAlign=ux>0?'left':'right';c.textBaseline='middle';put(c,lab,x1+ux*8,y1,fs)}else{c.textAlign='center';c.textBaseline='alphabetic';put(c,lab,x1,y1+(uy>0?fs+5:-6),fs)}c.restore()}
function aoaArc(c,x,y,a0,a1,r,lab,fs){const d=wrapA(a1-a0);c.save();c.strokeStyle='rgba(255,255,255,.9)';c.fillStyle='#fff';c.lineWidth=1.4;c.lineCap='round';
 c.beginPath();c.arc(x,y,r,a0,a0+d,d<0);c.stroke();
 for(const a of [a0,a1]){c.beginPath();c.moveTo(x+(r-4)*Math.cos(a),y+(r-4)*Math.sin(a));c.lineTo(x+(r+4)*Math.cos(a),y+(r+4)*Math.sin(a));c.stroke()}
 const m=a0+d/2;c.font=`500 ${fs}px ${MONO}`;c.textAlign='left';c.textBaseline='middle';c.shadowColor='#000';c.shadowBlur=6;put(c,lab,x+(r+6)*Math.cos(m)+8,y+(r+6)*Math.sin(m),fs);c.restore()}
const cvAng=(phi,a)=>Math.atan2(Math.cos(a)*Math.cos(phi)+Math.sin(a)*Math.sin(phi),-Math.cos(a)*Math.sin(phi)+Math.sin(a)*Math.cos(phi));
function vecSet(c,x,y,phi,s,P,k,gap,ar){const rx=Math.cos(phi),ry=Math.sin(phi),tx=-ry,ty=rx,fs=clamp(9.5*k+1.5,9,11.5),ln=14*k,dl=d=>(6+18*Math.log10(1+d/150))*k;
 if(P.vel){const a=Math.sign(s.vr),b=Math.sign(s.vt);
  if(Math.abs(s.vr)>1)vec(c,x,y,a*rx,a*ry,vl(Math.abs(s.vr))*k,1,[],fv(Math.abs(s.vr)),0,0,gap,fs);
  if(Math.abs(s.vt)>1)vec(c,x,y,b*tx,b*ty,vl(Math.abs(s.vt))*k,1,[],fv(Math.abs(s.vt)),0,0,gap,fs)}
 if(P.dist){const td=s.dx>0?1:-1,up=s.alt-s.padH;
  if(up>5)vec(c,x,y,-rx,-ry,dl(up),.6,[3,3],fd(up),tx*ln,ty*ln,gap,fs);
  if(Math.abs(s.dx)>5)vec(c,x,y,td*tx,td*ty,dl(s.dx),.6,[3,3],fd(s.dx)+' to '+s.padId,-rx*ln,-ry*ln,gap,fs)}
 if(P.ang&&s.spEf>10)aoaArc(c,x,y,cvAng(phi,s.ref),cvAng(phi,s.nose),ar||gap*.72,Math.abs(s.aoa/D2R).toFixed(4)+'\u00b0',fs)}
/* ---------- overlays ---------- */
function engPos(W,H,L,th){const r=clamp(21*L.U,16,29),gr=r+6;
 if(L.land){const gap=clamp(16*L.U,12,20),tot=th+gap+2*gr,y0=Math.max(L.T+8,(H-tot)/2);return{x:14+gr,y:y0+th+gap+gr,r,gr,ty:y0}}
 return L.roomy?{x:W-14-gr,y:H-14-gr,r,gr}:{x:W-14-gr,y:L.T+10+gr,r,gr}}
function drawEng(c,s,E){
 const en=s.en,run=en.filter(e=>e.f>.02),pct=run.length?run.reduce((a,e)=>a+e.f,0)/run.length:0,{x,y,r,gr}=E,S0=Math.PI*.75,SP=Math.PI*1.5;
 c.save();c.translate(x,y);c.lineCap='round';c.lineWidth=2;c.strokeStyle='rgba(255,255,255,.16)';c.beginPath();c.arc(0,0,gr,S0,S0+SP);c.stroke();
 if(pct>.01){c.strokeStyle='#fff';c.beginPath();c.arc(0,0,gr,S0,S0+SP*pct);c.stroke()}
 c.fillStyle='rgba(255,255,255,.04)';c.strokeStyle='rgba(255,255,255,.2)';c.lineWidth=1;c.beginPath();c.arc(0,0,r,0,TAU);c.fill();c.stroke();
 const n=en.length,nr=r*(n>5?.2:.3);
 en.forEach(e=>{const q=e.c?[0,0]:[Math.cos(e.a*D2R)*r*.64,-Math.sin(e.a*D2R)*r*.64],a=e.f;
  if(a>.02){const g=c.createRadialGradient(q[0],q[1],0,q[0],q[1],nr*2.2);g.addColorStop(0,`rgba(255,255,255,${.5*a})`);g.addColorStop(1,'rgba(255,255,255,0)');c.fillStyle=g;c.fillRect(q[0]-nr*2.3,q[1]-nr*2.3,nr*4.6,nr*4.6)}
  c.beginPath();c.arc(q[0],q[1],nr,0,TAU);c.fillStyle=`rgba(255,255,255,${a>.02?.15+.85*a:0})`;c.strokeStyle=`rgba(255,255,255,${.25+.6*a})`;c.fill();c.stroke()});c.restore()}
function telRows(s,P){const sp=s.sp*UN[G.u][1],rows=[['SPEED',sp>=100?sp.toFixed(0):sp.toFixed(1),UN[G.u][0]],['ALTITUDE',s.alt>=10000?(s.alt/1000).toFixed(1):s.alt>=1000?(s.alt/1000).toFixed(2):''+Math.round(s.alt),s.alt>=1000?'km':'m'],['FUEL',s.fuel.toFixed(1),'% \u00b7 '+s.ft.toFixed(1)+' t']];
 if(s.role==='p'||s.role==='f')rows.pop();if(s.ha!=null&&(s.role==='p'||(s.role==='s'&&s.alt>60000)))rows.splice(2,0,['APOGEE',(s.ha/1000).toFixed(3),'km'],['PERIGEE',(s.hp/1000).toFixed(3),'km']);
 if(P.more){const thr=s.en.reduce((a,e)=>a+e.f,0);rows.push(['DOWNRANGE',(s.x/1000).toFixed(1),'km'],['ENGINES LIT',''+s.en.filter(e=>e.f>.02).length,'/ '+s.en.length],['TILT',s.tilt.toFixed(4),'\u00b0'],['ANGLE OF ATTACK',(s.aoa/D2R).toFixed(4),'\u00b0'])}return rows}
function drawTel(c,W,H,s,P,L,y0){
 if(!L.land&&!L.roomy){const u=UN[G.u],sp=s.sp*u[1],f=clamp(10*L.U+1,10,12);P.tb=null;c.textAlign='left';c.textBaseline='alphabetic';c.fillStyle='#fff';c.font=`500 ${f}px ${MONO}`;c.shadowColor='#000';c.shadowBlur=5;c.fillText(`${sp>=100?sp.toFixed(0):sp.toFixed(1)} ${u[0]}   ${s.alt>=1000?(s.alt/1000).toFixed(2)+' km':Math.round(s.alt)+' m'}   ${s.fuel.toFixed(0)}%`,12,50);if(s.ha!=null&&(s.role==='p'||(s.role==='s'&&s.alt>60000))){c.shadowBlur=5;c.fillText(`Ap ${(s.ha/1000).toFixed(3)}  Pe ${(s.hp/1000).toFixed(3)} km`,12,50+f+4)}c.shadowBlur=0;return}
 const U=L.U,fs=clamp(14*U,12,18),rh=fs+16,lb=clamp(8.5*U,8,9.5),x=L.land?14:12,rows=telRows(s,P),h=rows.length*rh;
 let y=y0!=null?y0:L.roomy?H-12-h:L.T+12;const bw=clamp(96*U,80,118);P.tb={x:x-8,y:y-8,w:bw,h:h+14};c.textBaseline='alphabetic';c.textAlign='left';
 rows.forEach((r,i)=>{c.letterSpacing='1.3px';c.fillStyle='rgba(255,255,255,.5)';c.font=`500 ${lb}px ${SANS}`;c.fillText(r[0],x,y+lb);c.letterSpacing='0px';
  c.fillStyle='#fff';c.font=`500 ${fs}px ${MONO}`;c.fillText(r[1],x,y+lb+fs+3);const w=c.measureText(r[1]).width;c.fillStyle='rgba(255,255,255,.5)';c.font=`${clamp(fs*.62,8.5,11)}px ${MONO}`;c.fillText(r[2],x+w+4,y+lb+fs+3);
  if(r[0]==='FUEL'){c.fillStyle='rgba(255,255,255,.16)';c.fillRect(x,y+lb+fs+8,56,2);c.fillStyle='#fff';c.fillRect(x,y+lb+fs+8,56*clamp(r[1]/100,0,1),2)}
  if(i===0){c.fillStyle='rgba(255,255,255,.4)';c.font=`${lb+3}px ${SANS}`;c.textAlign='right';c.fillText(P.more?'\u2212':'+',x+bw-12,y+lb);c.textAlign='left'}y+=rh})}
function drawArc(c,W,H,s,P,L){
 const ph=timed(G.ph,s.t),U=L.U,Wl=L.land?H:W,Hl=L.land?W:H,ap=Hl-clamp(44*U,38,54),hs=Math.min(L.land?Wl/2-26:(L.roomy?Wl/2-L.sw-10:Wl/2-16),230),D=clamp(hs*.18,10,32),R=(hs*hs+D*D)/(2*D),th=Math.asin(hs/R),cx=Wl/2,cy=ap+R,pps=th*R/90,tmax=ph.length?ph[ph.length-1].t1:60,tc=clamp(s.t+P.off,0,Math.max(tmax,s.t)),A=-Math.PI/2,ang=t=>(t-tc)*pps/R,an=ang(s.t);P.pps=pps;P.tmax=Math.max(tmax,s.t);
 c.save();if(L.land){c.translate(0,H);c.rotate(-Math.PI/2)}c.lineCap='butt';
 const seg=(a0,a1,col,w,r)=>{a0=Math.max(a0,-th);a1=Math.min(a1,th);if(a1<=a0)return;c.strokeStyle=col;c.lineWidth=w;c.beginPath();c.arc(cx,cy,r,A+a0,A+a1);c.stroke()};
 if(ph.length){seg(-9,an,'rgba(255,255,255,.7)',1.4,R);seg(an,9,'rgba(255,255,255,.26)',1,R)}else seg(-9,9,'rgba(255,255,255,.2)',1,R);
 ph.forEach(p=>{if(!p.burn||p.unk)return;const a0=ang(p.t0),a1=ang(p.t1);seg(a0,Math.min(a1,an),'rgba(255,255,255,.9)',3,R-6);seg(Math.max(a0,an),a1,'rgba(255,255,255,.35)',3,R-6)});
 const lf=clamp(8.5*U,8,9.5);
 ph.forEach((p,i)=>{const a=ang(p.t0);if(Math.abs(a)>th+.01)return;c.save();c.translate(cx+R*Math.sin(a),cy-R*Math.cos(a));c.rotate(a);
  const done=!p.cur&&p.t0<=s.t&&!p.pred;c.lineWidth=1.2;c.strokeStyle='#fff';c.fillStyle=done?'#fff':'#04060b';c.beginPath();c.arc(0,0,p.cur?4.2:2.8,0,TAU);c.fill();c.stroke();
  if(p.cur){c.strokeStyle='rgba(255,255,255,.35)';c.beginPath();c.arc(0,0,8,0,TAU);c.stroke()}
  const nx=ph[i+1]?(ph[i+1].t0-p.t0)*pps:99;c.font=`500 ${lf}px ${SANS}`;c.letterSpacing='1px';const nm=p.label.toUpperCase();
  if(c.measureText(nm).width+14<nx){c.fillStyle=p.cur?'#fff':'rgba(255,255,255,.5)';c.textAlign='left';c.fillText(nm,7,17)}c.letterSpacing='0px';c.restore()});
 if(P.off&&Math.abs(an)<th){c.save();c.translate(cx+R*Math.sin(an),cy-R*Math.cos(an));c.rotate(an);c.fillStyle='#fff';c.beginPath();c.moveTo(-4,-10);c.lineTo(4,-10);c.lineTo(0,-3);c.fill();c.restore()}
 c.fillStyle='#fff';c.fillRect(cx-1,ap-13,2,8);c.restore();
 const bi=ph.findIndex(p=>tc>=p.t0&&tc<p.t1),cp=P.off?ph[Math.max(0,bi)]:ph.find(p=>p.cur)||ph.filter(p=>p.live).pop(),nx=ph.find(p=>p.t0>s.t&&!p.cur),f1s=clamp(11*U,10,13.5),f2s=clamp(9.5*U,9,11);
 const tx=L.land?ap-16:W/2,ty=L.land?H/2-4:ap-30;c.textAlign=L.land?'right':'center';c.textBaseline='alphabetic';
 c.letterSpacing='2px';c.fillStyle='#fff';c.font=`600 ${f1s}px ${SANS}`;c.fillText(ph.length?(cp?cp.label.toUpperCase():'STANDBY'):(GS()&&GS().active?'GUIDANCE':'STANDBY'),tx,ty);c.letterSpacing='0px';
 c.fillStyle='rgba(255,255,255,.55)';c.font=`${f2s}px ${MONO}`;c.fillText(P.off?'PREVIEW  T+ '+mmss(tc):nx?'NEXT  '+nx.label.toUpperCase()+'  T-'+(nx.unk?'\u2026':mmss(nx.at-s.t)):ph.length?'':'T+ '+mmss(s.t),tx,ty+f2s+6)}
function overlay(c,W,H,s,P,L){
 let g;const fade=(x0,y0,x1,y1,a)=>{g=c.createLinearGradient(x0,y0,x1,y1);g.addColorStop(0,`rgba(0,0,0,${a})`);g.addColorStop(1,'rgba(0,0,0,0)');c.fillStyle=g;c.fillRect(0,0,W,H)};
 if(L.land){fade(0,0,L.lw+30,0,.38);fade(W,0,W-L.rw-30,0,.38)}else fade(0,H,0,H-L.bh-24,.5);
 const rows=telRows(s,P),th=rows.length*(clamp(14*L.U,12,18)+16),E=engPos(W,H,L,th),eOn=P.eng&&H>=200&&W>=190&&s.en.length&&!(!L.land&&!L.roomy&&W<260);if(eOn)drawEng(c,s,E);
 drawTel(c,W,H,s,P,L,L.land?(eOn?E.ty:Math.max(L.T+8,(H-th)/2)):null);drawArc(c,W,H,s,P,L)}

/* ---------- panes: a render worker per pane (the sim's own renderer), HUD canvas on top ---------- */
/* ---------- trail history (seeds late panes), label collision, follow targets ---------- */
const HIST=new Map(),bkey=b=>{const m=b.members&&b.members[0],p=b.payloadBody&&b.payloadBody.record,h=b.fairingHalf;return b.id?'id:'+b.id:m&&m.id?'stk:'+m.id:p?'pl:'+p.id:h&&h.record?'fh:'+h.record.id+':'+(h.side||0):null};
function keep(k,q){if(!k)return;const a=HIST.get(k)||[];HIST.set(k,a);while(a.length&&a[a.length-1].t>q.t+.5)a.pop();if(!a.length||q.t-a[a.length-1].t>=.5){a.push({type:'trailSample',key:k,rx:q.rx,ry:q.ry,t:q.t,vx:q.vx,vy:q.vy});if(a.length>4000){const n=a.length>>1,o=[];for(let i=0;i<n;i++)if(!(i&1))o.push(a[i]);a.splice(0,n,...o)}}}
function rec(){if(typeof state==='undefined')return;(state.bodies||[]).forEach(b=>{if(b.rx||b.ry)keep(bkey(b),{rx:b.rx,ry:b.ry,vx:b.vx,vy:b.vy,t:state.simTime})})}
let BOX=[];
function put(c,t,x,y,fs){const w=c.measureText(t).width,l=x-(c.textAlign==='center'?w/2:c.textAlign==='right'?w:0),top=c.textBaseline==='middle'?-fs/2:-fs;
 for(const d of [0,1,-1,2,-2,3,-3]){const dy=d*(fs+3),r=[l,y+top+dy,w,fs+2];if(d===-3||!BOX.some(q=>r[0]<q[0]+q[2]&&q[0]<r[0]+r[2]&&r[1]<q[1]+q[3]&&q[1]<r[1]+r[3])){BOX.push(r);c.fillText(t,x,y+dy);return}}}
function setFollow(P,t,label){P.tgt=t;const f=P.el.querySelector('[data-f]');f.textContent=label||'Follow';f.classList.toggle('on',!!t);P.el.querySelectorAll('[data-r]').forEach(x=>x.classList.toggle('on',!t&&x.dataset.r===P.role))}
function openFollow(P,btn){const items=[];
 state.bodies.forEach((b,i)=>{const p=b.payloadBody&&b.payloadBody.record,h=b.fairingHalf,m=b.members&&b.members[0];items.push([{id:bkey(b)},p?'Payload: '+p.name:h?'Fairing '+(h.side>0?'R':'L'):(m&&m.name)||'Body '+(i+1)])});
 (CF().LANDING_PADS||[]).filter(p=>p&&p.enabled!==false).forEach(p=>items.push([{pad:p.id},(p.isASDS?'ASDS: ':'Pad: ')+(p.name||p.id)]));
 popF.innerHTML='<h6>Follow</h6>';items.forEach(([t,l])=>{const x=document.createElement('button');x.className='it';x.textContent=l;x.onclick=()=>{setFollow(P,t,l);popF.hidden=true};popF.appendChild(x)});
 popF.hidden=true;show(popF,btn)}
let RS=Math.min(2,window.devicePixelRatio||1),cb=id=>{const e=document.getElementById(id);return !!(e&&e.checked)},click=id=>{const e=document.getElementById(id);if(e)e.click()};
const PS=[['stage','auto'],['booster','local'],['stage','planet'],['booster','planet']].map(([role,view],i)=>({i,role,view,cam:{mode:'local',zoom:5,planetZoom:1,followBodyIndex:0},vel:true,dist:role==='booster',ang:true,eng:true,more:false,zf:1,off:0,drag:false,lx:0,pps:1,tmax:60,tb:null,rw:0,bh:0,land:false,w:0,h:0,worker:null,camKey:'',el:null,rc:null,hud:null})),panes=$('panes'),app=$('gmpApp');
const RN={stage:'Stage',booster:'Booster'},VN={auto:'Auto',local:'Local',planet:'Planet'},CH=[['vel','Velocity'],['dist','Distance'],['ang','Angle'],['traj','Trajectory'],['eng','Engines']],live=()=>PS.filter(p=>p.worker);
function pick(role){const B=state.bodies||[],m=b=>b.members&&b.members[0]&&b.members[0].stageRole,ok=b=>!b.payloadBody&&!b.fairingHalf;return B.find(b=>m(b)===role&&ok(b))||B.find(ok)||B[0]}
/* the bridge talks to ONE render worker; this stand-in hands every message to the sim's own worker and to ours */
let wrapped=false,lastRs=0;
function wrapRender(){const m=window._renderWorker;if(wrapped||!m||m.__gmp)return;wrapped=true;
 window._renderWorker={__gmp:1,postMessage(msg,tr){const ws=live();if(msg.type==='trailReset')HIST.clear();if(msg.type==='trailSample')keep(msg.key,msg);
  if(msg.type==='state'&&msg.data){const d=msg.data;
   if(d.bodies)ws.forEach(p=>p.has=true);else if(ws.some(p=>!p.has)&&performance.now()-lastRs>300){lastRs=performance.now();if(typeof forceRenderResync==='function')forceRenderResync()}
   if(d.hotBuffer){ws.forEach(p=>{if(ffOn()&&p.cam.mode!=='planet'&&!d.bodies)return;const c=d.hotBuffer.slice(0);p.worker.postMessage({type:'state',data:Object.assign({},d,{hotBuffer:c,trajectory:null})},[c])});m.postMessage(msg,tr);return}}
  ws.forEach(p=>p.worker.postMessage(msg.type==='toggles'?Object.assign({},msg,{showTrajectory:!!p.traj,showVectors:false}):msg));m.postMessage(msg,tr)},terminate(){m.terminate()}}}
function sendCam(P,force){const c=P.cam,key=[c.mode,c.zoom.toFixed(3),c.planetZoom.toFixed(3),c.followBodyIndex,c.followPadId,ffOn(),cb('toggleAtmosphere'),c.fit?Math.round(c.fit.x/100)+':'+Math.round(c.fit.y/100):''].join();if(!P.worker||(!force&&key===P.camKey))return;P.camKey=key;
 P.worker.postMessage({type:'camera',camera:{follow:true,zoom:c.zoom*RS,planetZoom:c.planetZoom,followBodyIndex:c.followBodyIndex,mode:c.mode,followPadId:c.followPadId||null,fit:c.fit||null,viewer:true,atmo:cb('toggleAtmosphere'),paused:ffOn()&&c.mode!=='planet',groundClamp:c.mode==='local'&&!!c.followPadId}})}
const togMsg=P=>({type:'toggles',showGrid:G.grid,showVectors:false,showTrajectory:!!(P&&P.traj)&&!ffOn(),trajectoryMode:typeof trajectoryMode!=='undefined'?trajectoryMode:'inertial',sloshEnabled:cb('toggleSlosh'),showTrail:cb('toggleTrail')}),lightMsg=()=>({type:'lighting',state:(typeof SimLighting!=='undefined'&&SimLighting.getState)?SimLighting.getState():{hour0:6,enabled:true,assist:false}});
function spawn(P){if(P.worker||!P.w||!P.h)return;const w=new Worker('js/simJs/threads/render.worker.js?v='+Date.now()),keys={};
 ['rocketSim.fleet.v1','rocketSim.selectedId.v1','rocketSim.stacks.v1','rocketSim.selectedStackId.v1','rocketSim.families.v1','rocketSim.selectedFamilyId.v1','rocketSim.componentLibrary.v1','rocketSim.payloads.v1','rocketSim.payloadSplitDone.v1'].forEach(k=>keys[k]=localStorage.getItem(k));P.worker=w;P.has=false;
 w.onmessage=e=>{if(e.data&&e.data.type==='workerError')console.error('[render '+P.i+']',e.data.message)};
 w.postMessage({type:'hydrate',keys});sendCam(P,true);w.postMessage(togMsg(P));w.postMessage(lightMsg());(CF().LANDING_PADS||[]).forEach(pad=>w.postMessage({type:'addLandingPad',pad}));HIST.forEach(a=>a.forEach(q=>w.postMessage(q)));
 const off=P.rc.transferControlToOffscreen();w.postMessage({type:'init',canvas:off,width:Math.round(P.w*RS),height:Math.round(P.h*RS)},[off]);
 if(typeof forceRenderResync==='function')forceRenderResync()}
PS.forEach(P=>{const el=document.createElement('section');el.className='pane';P.el=el;
 el.innerHTML=`<canvas class="rc"></canvas><canvas class="hud"></canvas><div class="opt"><div class="sc">${Object.entries(RN).map(([k,l])=>`<button class="tab${P.role===k?' on':''}" data-r="${k}">${l}</button>`).join('')}<button class="tab" data-f="1">Follow</button><i class="vr"></i>${Object.entries(VN).map(([k,l])=>`<button class="tab${P.view===k?' on':''}" data-v="${k}">${l}</button>`).join('')}<i class="vr"></i>${CH.map(([k,l])=>`<button class="chip${P[k]?' on':''}" data-k="${k}">${l}</button>`).join('')}</div><div class="zm"><button class="rb" data-s="1" aria-label="Smart zoom" title="Smart zoom">\u25CE</button><button class="rb" data-z="-1" aria-label="Zoom out">\u2212</button><button class="rb" data-z="1" aria-label="Zoom in">+</button></div></div>`;
 el.onclick=e=>{const b=e.target.closest('button');if(!b)return;const grp=a=>el.querySelectorAll('.tab[data-'+a+']').forEach(x=>x.classList.toggle('on',x===b));
  if(b.dataset.s){P.smart=!P.smart;P.goal=null;if(!P.smart)P.cam.fit=null;else if(P.cam.mode!=='planet'){P.view='planet';el.querySelectorAll('[data-v]').forEach(x=>x.classList.toggle('on',x.dataset.v==='planet'))}smartBtn(P)}else if(b.dataset.f){e.stopPropagation();openFollow(P,b)}else if(b.dataset.r){P.role=b.dataset.r;setFollow(P,null);grp('r');P.az=''}else if(b.dataset.v){P.view=b.dataset.v;grp('v')}
  else if(b.dataset.k){P[b.dataset.k]=!P[b.dataset.k];b.classList.toggle('on')}else if(b.dataset.z&&!e.detail)zoomBy(P,b.dataset.z>0?1.35:1/1.35)};
 panes.appendChild(el);el.addEventListener('wheel',e=>{if(e.target.closest('.sc'))return;e.preventDefault();zoomBy(P,Math.pow(1.0015,-e.deltaY))},{passive:false});el.querySelectorAll('.rb[data-z]').forEach(z=>{let t,i;const f=()=>zoomBy(P,+z.dataset.z>0?1.08:1/1.08),stop=()=>{clearTimeout(t);clearInterval(i)};z.onpointerdown=e=>{e.preventDefault();stop();z.setPointerCapture(e.pointerId);f();t=setTimeout(()=>i=setInterval(f,50),250)};z.onpointerup=z.onpointercancel=z.onlostpointercapture=stop;z.oncontextmenu=e=>e.preventDefault()});P.rc=el.querySelector('.rc');P.hud=el.querySelector('.hud');const hud=P.hud;
 hud.onpointerdown=e=>{const r=hud.getBoundingClientRect(),x=e.clientX-r.left,y=e.clientY-r.top,t=P.tb;
  if(t&&x>t.x&&x<t.x+t.w&&y>t.y&&y<t.y+t.h){P.more=!P.more;return}
  if(P.land?x>P.w-P.rw-6:y>P.h-P.bh-6){P.drag=true;P.lx=P.land?e.clientY:e.clientX;hud.setPointerCapture(e.pointerId)}};
 hud.onpointermove=e=>{if(!P.drag)return;const v=P.land?e.clientY:e.clientX,dv=v-P.lx;P.off=clamp(P.off+(P.land?dv:-dv)/P.pps,-G.now,P.tmax-G.now);P.lx=v};
 hud.onpointerup=hud.onpointercancel=()=>P.drag=false;
 new ResizeObserver(()=>{const r=el.getBoundingClientRect();P.w=r.width;P.h=r.height;hud.width=Math.max(1,Math.round(r.width*RS));hud.height=Math.max(1,Math.round(r.height*RS));
  if(P.worker)P.worker.postMessage({type:'resize',width:Math.max(1,Math.round(r.width*RS)),height:Math.max(1,Math.round(r.height*RS))});else spawn(P)}).observe(el)});
function mode(P){if(P.cam.mode!==P.lm){P.lm=P.cam.mode;P.traj=P.cam.mode==='planet';if(!P.traj){P.smart=false;P.cam.fit=null}syncChips();smartBtn(P)}}
function smartBtn(P){const b=P.el.querySelector('[data-s]');if(b)b.classList.toggle('on',!!P.smart)}
function smartFit(P,s){const now=performance.now(),c=P.cam,ef0=cb('toggleEarthFixed');
 if(ef0!==P.goalEf){P.goalEf=ef0;P.goal=null;c.fit=null}  /* fit lives in the view frame: a goal from the other frame is wrong */
 if(!P.goal||now-P.goalAt>1000){P.goalAt=now;const g=fitTarget(P,s,ffOn());
  if(!P.goal||Math.abs(g.z/P.goal.z-1)>.08||Math.hypot(g.x-P.goal.x,g.y-P.goal.y)*Math.min(P.w,P.h)*.4*g.z/CF().EARTH_RADIUS>12)P.goal=g}
 if(!P.goal)return;const k=c.fit?1-Math.exp(-Math.min(.1,(now-(P.fitAt||now))/1000)*2.5):1;P.fitAt=now;const o=c.fit||P.goal;
 c.fit={x:o.x+(P.goal.x-o.x)*k,y:o.y+(P.goal.y-o.y)*k};c.planetZoom=c.planetZoom*Math.pow(P.goal.z/c.planetZoom,k)}
function fitTarget(P,s,light){const R0=CF().EARTH_RADIUS,m=Math.min(P.w,P.h),tr=light?null:computePredictedTrajectory(s.b,500,1200),ef=cb('toggleEarthFixed');
 const hit=tr&&(ef?tr.hasEfImpact:tr.impacted);
 if(s.role==='p'||(!hit&&s.hp>100000))return{x:0,y:0,z:clamp(1.15*R0/(R0+Math.max(s.ha||s.alt,s.alt)),.05,1)};
 const a=(CF().LAUNCH_SITE_ANGLE_0||0)+CF().EARTH_OMEGA*s.t,pts=[[R0*Math.sin(a),R0*Math.cos(a)],[s.b.rx,s.b.ry]];
 if(hit)pts.push(ef?[tr.impactXEf,tr.impactYEf]:[tr.impactX,tr.impactY]);
 /* Earth-fixed planet view turns the world by -omega*t (render.js _planetView): give the fit in that frame */
 const w=ef?CF().EARTH_OMEGA*state.simTime:0,cw=Math.cos(w),sw=Math.sin(w),vp=pts.map(p=>[p[0]*cw-p[1]*sw,p[0]*sw+p[1]*cw]);
 const xs=vp.map(p=>p[0]),ys=vp.map(p=>p[1]),x0=Math.min(...xs),x1=Math.max(...xs),y0=Math.min(...ys),y1=Math.max(...ys),ex=Math.max(1e4,(x1-x0)/2),ey=Math.max(1e4,(y1-y0)/2);
 return{x:(x0+x1)/2,y:(y0+y1)/2,z:clamp(Math.min(.38*P.w/ex,.3*P.h/ey)*R0/(m*.4),.05,400)}}
const ffOn=()=>document.body.classList.contains('ff-active');
function setQuality(v){RS=v;PS.forEach(P=>{if(!P.w)return;const w=Math.round(P.w*v),h=Math.round(P.h*v);P.hud.width=w;P.hud.height=h;if(P.worker){P.worker.postMessage({type:'resize',width:w,height:h});P.camKey=''}})}
function zoomBy(P,f){P.smart=false;P.cam.fit=null;smartBtn(P);if(P.cam.mode==='planet')P.cam.planetZoom=clamp(P.cam.planetZoom*f,.05,60);else P.zf=clamp(P.zf*f,.1,20)}
function syncChips(){PS.forEach(P=>P.el.querySelectorAll('.chip').forEach(b=>b.classList.toggle('on',!!P[b.dataset.k])))}
function build(n){G.n=n;panes.dataset.n=n;PS.forEach(P=>P.el.hidden=P.i>=n);glyphs()}
const GL={p:{1:[[0,0,16,16]],2:[[0,0,16,7.5],[0,8.5,16,7.5]],3:[[0,0,16,7.5],[0,8.5,7.5,7.5],[8.5,8.5,7.5,7.5]],4:[[0,0,7.5,7.5],[8.5,0,7.5,7.5],[0,8.5,7.5,7.5],[8.5,8.5,7.5,7.5]]}};
GL.l={1:GL.p[1],2:[[0,0,7.5,16],[8.5,0,7.5,16]],3:[[0,0,7.5,16],[8.5,0,7.5,7.5],[8.5,8.5,7.5,7.5]],4:GL.p[4]};
function glyphs(){const o=app.dataset.o;$('lay').innerHTML=[1,2,3,4].map(n=>`<button class="lb${n===G.n?' on':''}" data-n="${n}" aria-label="${n} screen layout" title="Layout ${n}  (key ${n})"><svg viewBox="-.5 -.5 17 17">${GL[o][n].map(r=>`<rect x="${r[0]}" y="${r[1]}" width="${r[2]}" height="${r[3]}" rx="1.5"/>`).join('')}</svg></button>`).join('')}
function orient(){const o=innerWidth>=innerHeight*1.02?'l':'p';if(o!==app.dataset.o){app.dataset.o=o;glyphs()}}
addEventListener('resize',orient);orient();
$('lay').onclick=e=>{const b=e.target.closest('button');if(b)build(+b.dataset.n)};

/* indicators sit around the real rendered rocket, never on it */
function totalH(b){return b.members&&b.members.length?b.members.reduce((s,m)=>s+(Number.isFinite(m.height)?m.height:0),0)||45:(b.height>0?b.height:45)}
function ind(c,s,P,L){BOX=[];if(!(P.vel||P.dist||P.ang))return;const b=s.b,cam=P.cam,w=P.w,h=P.h;let x,y,phi,half,gap;
 if(cam.mode==='local'){x=w/2;y=h/2;phi=-Math.PI/2;half=totalH(b)*.5*.4*cam.zoom;gap=half+34}
 else{const R=CF().EARTH_RADIUS,mpp=R/(Math.min(w,h)*.4)/cam.planetZoom,pz=cam.planetZoom;
  /* same Earth-fixed view turn as render.js _planetView(): world -> view by -omega*t (cam.fit is already in the view frame) */
  const va=G.ef?CF().EARTH_OMEGA*state.simTime:0,vc=Math.cos(va),vs=Math.sin(va),bx=b.rx*vc-b.ry*vs,by=b.rx*vs+b.ry*vc;
  let cx=0,cy=0;if(cam.fit){cx=cam.fit.x;cy=cam.fit.y}else if(pz>1.01){const t=Math.min(1,(pz-1)/4),st=t*t*(3-2*t);cx=bx*st;cy=by*st}
  const r=Math.hypot(bx,by)||1;x=w/2+(bx-cx)/mpp;y=h/2-(by-cy)/mpp;phi=Math.atan2(-by/r,bx/r);half=4;gap=24}
 if(x<-40||y<-40||x>w+40||y>h+40)return;vecSet(c,x,y,phi,s,P,clamp(L.U*.8,.55,1),gap,half+16)}

/* ---------- controls: every action goes through the sim's own buttons, so its start sequence, gates and mission records stay intact ---------- */
const ICON={play:'<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>',pause:'<svg viewBox="0 0 24 24"><path d="M7 5h4v14H7zM13 5h4v14h-4z"/></svg>'};
const running=()=>typeof simRunning!=='undefined'&&!!simRunning;
$('play').onclick=()=>click(running()?'btnStop':'btnStart');$('rst').onclick=()=>{click('btnReset');window.__lastGuideStatus=null;PS.forEach(p=>{p.off=0;p.az='';p.sig=''});say('Reset')};
$('ff').onclick=()=>click('btnFastForward');
$('ubtn').onclick=()=>{G.u=(G.u+1)%4;$('ubtn').querySelector('span').textContent=UN[G.u][0]};
const gs=()=>GS(),engaged=()=>!!(gs()&&gs().active);
function engage(){if(engaged())return;if(!running())click('btnStart');setTimeout(()=>click('btnGuideStart'),150);say('Guidance engaged')}
function abort(){if(engaged()){click('btnGuideAbort');say('Guidance aborted')}}
$('geng').onclick=engage;$('gab').onclick=abort;
$('ef').onclick=()=>{G.efWant=G.efWant===false};$('tr').onclick=()=>click('toggleTrail');
const popG=$('popG'),popV=$('popV'),popH=$('popH'),pops=[popG,popV,popH],show=(p,b)=>{pops.forEach(o=>{if(o!==p)o.hidden=true});const r=b.getBoundingClientRect(),l=app.dataset.o==='l';p.hidden=!p.hidden;p.style.left=Math.max(8,Math.min(innerWidth-p.offsetWidth-8,l?r.right+8:r.left))+'px';p.style.top=Math.max(8,Math.min(innerHeight-p.offsetHeight-8,l?r.top:r.bottom+8))+'px'};
$('gbtn').onclick=e=>{e.stopPropagation();fillGuides();show(popG,e.currentTarget)};$('vbtn').onclick=e=>{e.stopPropagation();syncView();show(popV,e.currentTarget)};$('hbtn').onclick=e=>{e.stopPropagation();show(popH,e.currentTarget)};
pops.forEach(p=>p.onclick=e=>e.stopPropagation());document.addEventListener('click',()=>pops.forEach(p=>p.hidden=true));
const nm=g=>disp(g.replace(/([a-z])([A-Z0-9])/g,'$1 $2'));
function fillGuides(){const sel=document.getElementById('guideSelect');if(!sel)return;
 const hid=typeof GUIDE_HIDDEN_FROM_UI!=='undefined'?GUIDE_HIDDEN_FROM_UI:new Set(),reg=(typeof Guidance!=='undefined'&&Guidance.listGuides)?Guidance.listGuides():[],gl=reg.filter(g=>!hid.has(g));
 if(!gl.length)gl.push(sel.value);if(!gl.includes(sel.value)&&gl.length){sel.value=gl[0];sel.dispatchEvent(new Event('change',{bubbles:true}))}
 $('glist').innerHTML=gl.map(g=>`<button class="it${g===sel.value?' on':''}" data-g="${g}">${nm(g)}</button>`).join('');$('gname').textContent=nm(sel.value)}
$('glist').onclick=e=>{const b=e.target.closest('button'),sel=document.getElementById('guideSelect');if(!b||!sel||engaged())return;sel.value=b.dataset.g;sel.dispatchEvent(new Event('change',{bubbles:true}));fillGuides()};
popV.querySelector('#hrs').insertAdjacentHTML('beforebegin','<button class="it" data-k="night">Night assist<i class="sw"></i></button>');
const VT={night:'toggleNightAssist',traj:'toggleTrajectory',atm:'toggleAtmosphere',sun:'toggleSunLight'};
function syncView(){popV.querySelectorAll('.it').forEach(b=>b.classList.toggle('on',b.dataset.k==='grid'?G.grid:cb(VT[b.dataset.k])))}
popV.querySelectorAll('.it').forEach(b=>b.onclick=()=>{if(b.dataset.k==='grid')G.grid=!G.grid;else click(VT[b.dataset.k]);setTimeout(syncView,50)});
$('hrs').onclick=e=>{const b=e.target.closest('button');if(!b)return;const h=document.querySelector('button[data-hour="'+b.dataset.h+'"]');if(h)h.click();$('hrs').querySelectorAll('.pill').forEach(x=>x.classList.toggle('on',x===b))};
const fs=()=>{document.fullscreenElement?document.exitFullscreen():document.documentElement.requestFullscreen&&document.documentElement.requestFullscreen().catch(()=>say('Fullscreen is blocked here'))};
$('fsb').onclick=fs;document.addEventListener('fullscreenchange',()=>$('fsb').classList.toggle('on',!!document.fullscreenElement));
/* viewer page: the sim's manual flight keys must never fire, so every key is handled (or swallowed) here first */
const typing=e=>/INPUT|TEXTAREA|SELECT/.test((e.target||{}).tagName);
document.addEventListener('keydown',e=>{if(typing(e)||e.ctrlKey||e.metaKey||e.altKey)return;const k=e.key;e.stopPropagation();
 if(k===' '){e.preventDefault();$('play').click()}else if(k==='r'||k==='R')$('rst').click();else if(k==='g'||k==='G')engage();else if(k==='A')abort();
 else if(/^[1-4]$/.test(k))build(+k);else if(k==='u'||k==='U')$('ubtn').click();else if(k==='e'||k==='E')$('ef').click();else if(k==='t'||k==='T')$('tr').click();
 else if(k==='v'||k==='V'){const f=!PS[0].vel;PS.forEach(p=>p.vel=f);syncChips()}else if(k==='d'||k==='D'){const f=!PS[0].dist;PS.forEach(p=>p.dist=f);syncChips()}
 else if(k==='f'||k==='F')fs();else if(k==='+'||k==='=')PS.forEach(p=>zoomBy(p,1.35));else if(k==='-')PS.forEach(p=>zoomBy(p,1/1.35));else if(k==='?'||k==='h'||k==='H')$('hbtn').click()},true);
document.addEventListener('keyup',e=>{if(!typing(e))e.stopPropagation()},true);
const popF=document.createElement('div');popF.className='pop';popF.hidden=true;popF.style.cssText='max-height:60vh;overflow:auto';popF.onclick=e=>e.stopPropagation();document.body.appendChild(popF);pops.push(popF);
document.head.insertAdjacentHTML('beforeend','<style>.rb{touch-action:none;user-select:none;-webkit-user-select:none}#ffModal,#ffModal button,#ffModal input{background:rgba(12,15,22,.94)!important}#ffModal,#ffModal *{color:#e9eff9!important;border-color:rgba(255,255,255,.18)!important}#ffProgressFill{background:#fff!important}</style>');

popV.insertAdjacentHTML('beforeend','<h6>Quality</h6><div class="pr" id="ql">'+[['Low',.5],['Default',1],['High',2],['Max',3]].map(q=>'<button class="pill" data-q="'+q[1]+'">'+q[0]+'</button>').join('')+'</div>');
$('ql').onclick=e=>{const b=e.target.closest('button');if(!b)return;setQuality(+b.dataset.q);$('ql').querySelectorAll('.pill').forEach(x=>x.classList.toggle('on',x===b))};
popG.insertAdjacentHTML('beforeend','<div class="pr"><button class="pill" id="gcfg">Preset and constants</button></div>');
$('gcfg').onclick=()=>{popG.hidden=true;click('btnGuideConfig')};
$('ff').insertAdjacentHTML('afterend','<button class="pill" id="jump">Jump</button>');
$('jump').onclick=e=>{e.stopPropagation();const rec=window.__currentMissionRecord,now=state.simTime,list=((rec&&rec.phases)||[]).filter(p=>Number.isFinite(p.startT)),next=list.filter(p=>p.startT>now+10).sort((a,b)=>a.startT-b.startT);
 if(!next.length){say('No recorded phase times ahead');return}
 popF.innerHTML='<h6>Fast forward to just before</h6>';next.forEach(p=>{const x=document.createElement('button');x.className='it';x.textContent=disp(p.name)+'  T+'+mmss(p.startT);x.onclick=()=>{popF.hidden=true;
  let t=p.startT-8;while(list.some(q=>Math.abs(q.startT-t)<6))t-=3;const d=Math.floor(t-state.simTime);if(d<1){say('Too close to jump');return}
  click('btnFastForward');const i=document.getElementById('ffDurationInput');if(i){i.value=Math.min(3600,d);click('ffForwardBtn')}};popF.appendChild(x)});
 popF.hidden=true;show(popF,e.currentTarget)};
{const h=document.getElementById('eventToastHost');if(h)document.body.appendChild(h)}
document.head.insertAdjacentHTML('beforeend',`<style>
#eventToastHost{position:fixed!important;top:calc(env(safe-area-inset-top,0px) + 62px)!important;left:50%!important;transform:translateX(-50%);z-index:70;display:flex;flex-direction:column;align-items:center;gap:8px;visibility:visible;pointer-events:none}
.event-toast{background:rgba(10,13,20,.88)!important;border:1px solid rgba(255,255,255,.16)!important;border-radius:999px!important;box-shadow:none!important;backdrop-filter:blur(12px)}
.event-toast *{color:#e9eff9!important;text-shadow:none!important}
#gcmBackdrop{background:rgba(0,0,0,.55)!important;backdrop-filter:blur(8px)}
#gcmBackdrop .gcm-card{background:rgba(10,13,20,.95)!important;border-radius:18px!important}
#gcmBackdrop .gcm-card *{color:#e9eff9!important;border-color:rgba(255,255,255,.14)!important;box-shadow:none!important;text-shadow:none!important;font-family:"Barlow Semi Condensed",system-ui,sans-serif!important;accent-color:#fff}
#gcmBackdrop .gcm-card div:not([class*=toggle]):not([class*=switch]),#gcmBackdrop .gcm-card section{background:transparent!important}
#gcmBackdrop .gcm-card input:not([type=checkbox]),#gcmBackdrop .gcm-card select,#gcmBackdrop .gcm-card textarea{background:rgba(255,255,255,.07)!important;border-radius:10px!important}
#gcmBackdrop .gcm-card option{background:#0b0f18}
#gcmBackdrop .gcm-card button{background:rgba(255,255,255,.07)!important;border-radius:999px!important}
#gcmBackdrop .gcm-card #gcmApply{background:rgba(255,255,255,.22)!important}
</style>`);
build(1);$('ubtn').querySelector('span').textContent=UN[G.u][0];

/* ---------- loop ---------- */
let last=performance.now(),lkey='',tkey='';
/* save the mission record as new events arrive; the sim's own auto-save fires at DONE, before fairing splashdown */
let savedSig='',saveAt=0;
function autoSave(now){const st=GS();if(!st||!st.active)return;const sig=(st.events||[]).length+'|'+Object.keys(st.phaseLog||{}).length;
 if(sig!==savedSig){savedSig=sig;saveAt=now+1500}
 if(!saveAt||now<saveAt||typeof window.captureCurrentMissionRecord!=='function'||typeof saveMissionRecordWithPolicy!=='function')return;saveAt=0;
 window.captureCurrentMissionRecord().then(r=>{if(!r||r.error)return;const old=typeof getMissionRecord==='function'&&getMissionRecord(r.comboKey);
  if(old&&r.partial&&(old.phases||[]).length>(r.phases||[]).length)return;saveMissionRecordWithPolicy(r)}).catch(e=>console.warn('[gmp] save failed',e))}
/* during fast-forward the sim only feeds trail samples to renderers; keep planet panes on the same state as the arrows */
let ffT=-1,ffAt=0;
function ffSync(now){if(!ffOn()){ffT=-1;return}if(state.simTime===ffT||now-ffAt<150)return;ffT=state.simTime;ffAt=now;
 live().filter(p=>p.cam.mode==='planet'&&!p.el.hidden).forEach(p=>p.worker.postMessage({type:'state',data:{bodies:state.bodies,simTime:state.simTime,activeBodyIndex:state.activeBodyIndex,halted:state.halted,trajectory:null}}))}
function frame(now){const dt=Math.min(.1,(now-last)/1000);last=now;wrapRender();G.ef=G.efWant!==false;{const x=document.getElementById('toggleEarthFixed');if(x)x.checked=G.ef;if(typeof trajectoryMode!=='undefined')trajectoryMode=G.ef?'earthFixed':'inertial';const q=document.getElementById('guideSelect');if(q&&q.value&&q.value!==G.gsel){G.gsel=q.value;$('gname').textContent=nm(q.value)}}rec();autoSave(now);ffSync(now);
const lk=JSON.stringify(lightMsg().state),tk=JSON.stringify(togMsg());
 if(lk!==lkey){lkey=lk;live().forEach(p=>{p.worker.postMessage(lightMsg());sendCam(p,true)})}live().forEach(p=>{const k=tk+!!p.traj+ffOn();if(k!==p.tk){p.tk=k;p.worker.postMessage(togMsg(p))}});
 const st=gs(),run=!!(st&&st.active),P0=PS[0];let any=0;
 $('play').innerHTML=running()?ICON.pause:ICON.play;$('ef').classList.toggle('on',G.ef);$('ef').textContent=G.ef?'Earth-fixed':'Inertial';$('tr').classList.toggle('on',cb('toggleTrail'));
 $('geng').classList.toggle('on',run);$('gab').classList.toggle('on',!run&&!!st);$('geng').textContent=run?'Engaged':'Engage';$('gab').disabled=!run;
 for(const P of PS){if(P.el.hidden||!P.w)continue;if(ffOn()){P.wasFF=true;if(P.cam.mode!=='planet'){sendCam(P);const g=P.hud.getContext('2d');g.setTransform(RS,0,0,RS,0,0);g.clearRect(0,0,P.w,P.h);g.fillStyle='rgba(0,0,0,.55)';g.fillRect(0,0,P.w,P.h);g.fillStyle='#fff';g.textAlign='center';g.font='600 12px '+SANS;g.fillText('FAST FORWARDING',P.w/2,P.h/2);continue}}else if(P.wasFF){P.wasFF=false;if(typeof forceRenderResync==='function')forceRenderResync()}
  const T=P.tgt,tb=T&&T.id?state.bodies.find(b=>bkey(b)===T.id):null;if(T&&T.id&&!tb)setFollow(P,null);P.cam.followPadId=(T&&T.pad)||null;
  if(T&&T.pad){P.cam.mode=P.view==='planet'?'planet':'local';P.cam.zoom=Math.max(.05,.75*P.h/70*P.zf);mode(P);P.cam.fit=null;sendCam(P);const g=P.hud.getContext('2d');g.setTransform(RS,0,0,RS,0,0);g.clearRect(0,0,P.w,P.h);continue}
  const s=snap(P.role,tb);if(!s)continue;any=1;G.now=s.t;
  G.ph=buildPhases(s.role,s.b);
  P.cam.mode=P.view==='auto'?(P.role==='stage'&&s.id!==pick('booster').id&&s.alt>120000?'planet':'local'):P.view;
  const th=totalH(s.b);P.cam.zoom=Math.max(.05,.75*P.h/th*P.zf);P.cam.followBodyIndex=Math.max(0,state.bodies.indexOf(s.b));mode(P);if(P.smart&&P.cam.mode==='planet')smartFit(P,s);sendCam(P);
  const c=P.hud.getContext('2d'),L=lay(P.w,P.h);c.setTransform(RS,0,0,RS,0,0);c.clearRect(0,0,P.w,P.h);
  P.land=L.land;P.rw=L.rw||0;P.bh=L.bh||0;if(!P.drag&&P.off){P.off*=Math.exp(-dt*9);if(Math.abs(P.off)<.02)P.off=0}
  ind(c,s,P,L);overlay(c,P.w,P.h,s,P,L);if(P===P0||!P0.hud)$('clock').textContent='T+ '+mmss(s.t)+'.'+Math.floor(s.t%1*10)}
 const tt=$('toast');if(now<G.toastT){tt.textContent=G.toast;tt.classList.add('on')}else tt.classList.remove('on');
 requestAnimationFrame(frame)}
requestAnimationFrame(frame);
