'use strict';
/* SBC – Smart Box Control backend. Zero required dependencies (Node >=18).
   Optional MQTT: set MQTT_URL and `npm i mqtt` (already in dependencies). */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex');
const DEVICE_KEY = process.env.DEVICE_KEY || '';
const CORS_ORIGIN = process.env.CORS_ORIGIN || 'https://jwadaa1977-crypto.github.io';
if (!process.env.JWT_SECRET) console.warn('[SBC] JWT_SECRET not set: tokens reset on restart. Set it in production.');
if (!DEVICE_KEY) console.warn('[SBC] DEVICE_KEY not set: ESP32 endpoints are DISABLED until you set it.');

// ---------- store ----------
function seedDevices() {
  return [
    { id:'d1', name:'نور الصالون', room:'الصالون', type:'LIGHT', pin:26 },
    { id:'d2', name:'مقبس التلفاز', room:'الصالون', type:'PLUG', pin:27 },
    { id:'d3', name:'بوابة الكراج', room:'الكراج', type:'GATE', pin:14 },
    { id:'d4', name:'مضخة الماء', room:'الحديقة', type:'PUMP', pin:12 },
  ].map(d => ({ ...d, state:'OFF', desiredState:'OFF', online:false, lastSeen:null, timerOffAt:null, maxOnMinutes:0, turnedOnAt:null }));
}
let db = { users:{}, devicesByUser:{}, schedulesByUser:{}, scenesByUser:{}, eventsByUser:{}, energyByUser:{} };
try { if (fs.existsSync(DATA_FILE)) db = { ...db, ...JSON.parse(fs.readFileSync(DATA_FILE,'utf8')) }; } catch(e){ console.error('data load', e.message); }
let saveTimer=null;
function save(){ clearTimeout(saveTimer); saveTimer=setTimeout(()=>{ try{ const t=DATA_FILE+'.tmp'; fs.writeFileSync(t,JSON.stringify(db,null,2)); fs.renameSync(t,DATA_FILE);}catch(e){console.error('save',e.message)} },50); }

// ---------- helpers ----------
const b64u = b => Buffer.from(b).toString('base64url');
function signToken(user){ const h=b64u(JSON.stringify({alg:'HS256',typ:'JWT'})); const p=b64u(JSON.stringify({sub:user.id,email:user.email,exp:Math.floor(Date.now()/1000)+7*86400})); const s=crypto.createHmac('sha256',JWT_SECRET).update(h+'.'+p).digest('base64url'); return h+'.'+p+'.'+s; }
function verifyToken(tok){ try{ const [h,p,s]=String(tok).split('.'); const exp=crypto.createHmac('sha256',JWT_SECRET).update(h+'.'+p).digest('base64url'); if(!crypto.timingSafeEqual(Buffer.from(s),Buffer.from(exp)))return null; const c=JSON.parse(Buffer.from(p,'base64url')); if(c.exp<Math.floor(Date.now()/1000))return null; return c; }catch{return null} }
function hashPw(pw){ const salt=crypto.randomBytes(16).toString('hex'); return salt+':'+crypto.scryptSync(pw,salt,64).toString('hex'); }
function checkPw(pw,stored){ try{ const [salt,h]=stored.split(':'); return crypto.timingSafeEqual(Buffer.from(h,'hex'),crypto.scryptSync(pw,salt,64)); }catch{return false} }
function userDevices(uid){ if(!db.devicesByUser[uid]) db.devicesByUser[uid]=seedDevices(); return db.devicesByUser[uid]; }
function logEvent(uid,text){ (db.eventsByUser[uid] ||= []).unshift({text,time:new Date().toISOString()}); db.eventsByUser[uid]=db.eventsByUser[uid].slice(0,50); }
function publicDevice(d){ const online = d.lastSeen && (Date.now()-new Date(d.lastSeen).getTime() < 15000); return {...d, online:!!online, state: online?d.state:'OFFLINE', pending: d.desiredState!==d.state}; }
function dashboard(uid){ return { devices:userDevices(uid).map(publicDevice), schedules:db.schedulesByUser[uid]||[], scenes:db.scenesByUser[uid]||[], events:db.eventsByUser[uid]||[], energy:db.energyByUser[uid]||{power:null,kwhToday:null,voltage:null} }; }

// ---------- websocket (RFC6455, server->client text + auth/ping) ----------
const wsClients = new Set();
function wsSend(sock,obj){ const data=Buffer.from(JSON.stringify(obj)); let head; if(data.length<126){head=Buffer.from([0x81,data.length]);} else if(data.length<65536){head=Buffer.alloc(4);head[0]=0x81;head[1]=126;head.writeUInt16BE(data.length,2);} else {head=Buffer.alloc(10);head[0]=0x81;head[1]=127;head.writeBigUInt64BE(BigInt(data.length),2);} try{sock.write(Buffer.concat([head,data]));}catch{} }
function broadcast(uid,obj){ for(const c of wsClients) if(c.uid===uid) wsSend(c.sock,obj); }
function handleUpgrade(req,sock){
  const url=new URL(req.url,'http://x');
  if(url.pathname!=='/ws'){ sock.destroy(); return; }
  const key=req.headers['sec-websocket-key']; if(!key){sock.destroy();return;}
  const accept=crypto.createHash('sha1').update(key+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+accept+'\r\n\r\n');
  const client={sock,uid:null}; wsClients.add(client);
  const qt=url.searchParams.get('token'); if(qt){const c=verifyToken(qt); if(c)client.uid=c.sub;}
  let buf=Buffer.alloc(0);
  sock.on('data',chunk=>{ buf=Buffer.concat([buf,chunk]);
    while(buf.length>=2){ const op=buf[0]&0x0f; let len=buf[1]&0x7f; let off=2; const masked=buf[1]&0x80;
      if(len===126){ if(buf.length<4)return; len=buf.readUInt16BE(2); off=4; } else if(len===127){ if(buf.length<10)return; len=Number(buf.readBigUInt64BE(2)); off=10; }
      const maskOff=off; if(masked)off+=4; if(buf.length<off+len)return;
      let payload=buf.slice(off,off+len); if(masked){const m=buf.slice(maskOff,maskOff+4); payload=Buffer.from(payload.map((b,i)=>b^m[i%4]));}
      buf=buf.slice(off+len);
      if(op===8){ try{sock.end();}catch{} return; }
      if(op===9){ try{sock.write(Buffer.from([0x8a,0]));}catch{} continue; }
      if(op===1){ try{ const m=JSON.parse(payload.toString()); if(m.type==='auth'&&m.token){const c=verifyToken(m.token); if(c){client.uid=c.sub; wsSend(sock,{type:'auth_ok'}); wsSend(sock,{type:'dashboard',data:dashboard(c.sub)});}} if(m.type==='ping')wsSend(sock,{type:'pong'}); }catch{} }
    }});
  const drop=()=>wsClients.delete(client); sock.on('close',drop); sock.on('error',drop);
}

// ---------- optional MQTT ----------
let mqttClient=null;
if(process.env.MQTT_URL){ import('mqtt').then(({default:mqtt})=>{ mqttClient=mqtt.connect(process.env.MQTT_URL,{username:process.env.MQTT_USER||undefined,password:process.env.MQTT_PASS||undefined}); mqttClient.on('connect',()=>{console.log('[SBC] MQTT connected'); mqttClient.subscribe('sbc/+/relay/+/state');}); mqttClient.on('message',(topic,msg)=>{ const p=topic.split('/'); const uid=p[1],id=p[3]; const devs=db.devicesByUser[uid]; if(!devs)return; const d=devs.find(x=>x.id===id); if(!d)return; d.state=String(msg).toUpperCase()==='ON'?'ON':'OFF'; d.lastSeen=new Date().toISOString(); save(); broadcast(uid,{type:'device_state',deviceId:id,state:d.state,online:true}); }); mqttClient.on('error',e=>console.error('[SBC] MQTT',e.message)); }).catch(e=>console.warn('[SBC] MQTT_URL set but mqtt package missing:',e.message)); }
function mqttPublish(uid,d){ if(mqttClient&&mqttClient.connected) mqttClient.publish(`sbc/${uid}/relay/${d.id}/set`,d.desiredState,{retain:true}); }

// ---------- relay command core ----------
function setDesired(uid,d,action,source='app'){
  d.desiredState = action.toUpperCase()==='ON'?'ON':'OFF';
  if(d.desiredState==='OFF') d.timerOffAt=null;
  logEvent(uid,`${d.name}: أمر ${d.desiredState} (${source})`);
  mqttPublish(uid,d); save();
  broadcast(uid,{type:'device_desired',deviceId:d.id,desiredState:d.desiredState});
  return d;
}

// schedules + timers + max-on safety, checked every 20s (server local time; set TZ=Africa/Casablanca)
let lastMinute='';
setInterval(()=>{ const now=new Date(); const hm=String(now.getHours()).padStart(2,'0')+':'+String(now.getMinutes()).padStart(2,'0'); const day=now.getDay();
  for(const uid of Object.keys(db.devicesByUser)){
    for(const d of db.devicesByUser[uid]){
      if(d.timerOffAt && Date.now()>=d.timerOffAt){ d.timerOffAt=null; setDesired(uid,d,'OFF','timer'); }
      if(d.maxOnMinutes>0 && d.state==='ON' && d.turnedOnAt && Date.now()-d.turnedOnAt>d.maxOnMinutes*60000) setDesired(uid,d,'OFF','max-on safety');
    }
    if(hm!==lastMinute) for(const s of (db.schedulesByUser[uid]||[])){ if(s.enabled!==false && s.time===hm && (!s.days||!s.days.length||s.days.includes(day))){ const d=db.devicesByUser[uid].find(x=>x.id===s.deviceId); if(d)setDesired(uid,d,s.action,'schedule'); } }
  }
  lastMinute=hm;
},20000);

// ---------- http ----------
const hits=new Map();
function rateLimit(req){ const ip=req.socket.remoteAddress||'?'; const now=Date.now(); const a=(hits.get(ip)||[]).filter(t=>now-t<60000); a.push(now); hits.set(ip,a); return a.length>120; }
function send(res,code,obj,req){ const origin=req&&req.headers.origin; const allow=(origin&&(origin===CORS_ORIGIN||/^https:\/\/[a-z0-9-]+\.github\.io$/i.test(origin)||/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)))?origin:CORS_ORIGIN;
  res.writeHead(code,{'Content-Type':'application/json; charset=utf-8','Access-Control-Allow-Origin':allow,'Access-Control-Allow-Headers':'Content-Type, Authorization, X-Device-Key','Access-Control-Allow-Methods':'GET,POST,PUT,DELETE,OPTIONS','X-Content-Type-Options':'nosniff','Cache-Control':'no-store'}); res.end(JSON.stringify(obj)); }
function readBody(req){ return new Promise((resolve,reject)=>{ let b=''; req.on('data',c=>{b+=c; if(b.length>65536){reject(new Error('too large')); req.destroy();}}); req.on('end',()=>{ try{resolve(b?JSON.parse(b):{});}catch{reject(new Error('bad json'));} }); }); }
function authUser(req){ const h=req.headers.authorization||''; const c=h.startsWith('Bearer ')?verifyToken(h.slice(7)):null; if(!c)return null; return Object.values(db.users).find(u=>u.id===c.sub)||null; }

const server=http.createServer(async(req,res)=>{
  const url=new URL(req.url,'http://x'); const p=url.pathname.replace(/\/+$/,'')||'/';
  if(req.method==='OPTIONS') return send(res,204,{},req);
  if(rateLimit(req)) return send(res,429,{message:'طلبات كثيرة، انتظر قليلًا'},req);
  try{
    if(p==='/'&&req.method==='GET') return send(res,200,{name:'SBC – Smart Box Control',status:'ok',health:'/api/health'},req);
    if(p==='/api/health') return send(res,200,{ok:true,time:new Date().toISOString(),mqtt:!!(mqttClient&&mqttClient.connected),deviceKeyConfigured:!!DEVICE_KEY},req);
    if(p==='/privacy') {res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});return res.end('<h1>SBC Privacy</h1><p>We store your email, hashed password and device settings only to operate your smart box.</p>');}
    if(p==='/terms') {res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});return res.end('<h1>SBC Terms</h1><p>Use only with safe electrical installation by a qualified person.</p>');}

    // ----- ESP32 device endpoints (shared key, never in frontend) -----
    if(p.startsWith('/api/device/')){
      if(!DEVICE_KEY) return send(res,503,{message:'DEVICE_KEY غير مضبوط في الخادم'},req);
      if(req.headers['x-device-key']!==DEVICE_KEY) return send(res,401,{message:'مفتاح الجهاز غير صحيح'},req);
      const body=await readBody(req);
      const owner=body.userId?Object.values(db.users).find(u=>u.id===body.userId):Object.values(db.users)[0]; // single-home default: first account
      if(!owner) return send(res,404,{message:'لا يوجد حساب بعد: أنشئ حسابك في التطبيق أولًا'},req);
      const uid=owner.id;
      const devs=userDevices(uid);
      if(Array.isArray(body.relays)) for(const r of body.relays){ const d=devs.find(x=>x.id===r.id); if(!d)continue; const st=String(r.state).toUpperCase()==='ON'?'ON':'OFF'; if(st==='ON'&&d.state!=='ON')d.turnedOnAt=Date.now(); if(st==='OFF')d.turnedOnAt=null; d.state=st; d.lastSeen=new Date().toISOString(); broadcast(uid,{type:'device_state',deviceId:d.id,state:d.state,online:true}); }
      if(body.energy){ db.energyByUser[uid]={power:body.energy.power??null,kwhToday:body.energy.kwhToday??null,voltage:body.energy.voltage??null}; broadcast(uid,{type:'energy',data:db.energyByUser[uid]}); }
      save();
      return send(res,200,{ok:true,userId:uid,relays:devs.map(d=>({id:d.id,pin:d.pin,desiredState:d.desiredState}))},req);
    }

    // ----- auth -----
    if(p==='/api/auth/register'&&req.method==='POST'){ const {email,password}=await readBody(req);
      if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email||'')) return send(res,400,{message:'بريد غير صحيح'},req);
      if(!password||password.length<8) return send(res,400,{message:'كلمة المرور 8 أحرف على الأقل'},req);
      const key=email.toLowerCase(); if(db.users[key]) return send(res,409,{message:'الحساب موجود'},req);
      const user={id:crypto.randomUUID(),email:key,pass:hashPw(password),createdAt:new Date().toISOString()};
      db.users[key]=user; userDevices(user.id); logEvent(user.id,'إنشاء الحساب'); save();
      return send(res,201,{token:signToken(user),user:{id:user.id,email:user.email}},req); }
    if(p==='/api/auth/login'&&req.method==='POST'){ const {email,password}=await readBody(req); const user=db.users[String(email||'').toLowerCase()];
      if(!user||!checkPw(password||'',user.pass)) return send(res,401,{message:'البريد أو كلمة المرور غير صحيحة'},req);
      return send(res,200,{token:signToken(user),user:{id:user.id,email:user.email}},req); }
    if(p==='/api/auth/logout'&&req.method==='POST') return send(res,200,{ok:true},req);

    const user=authUser(req);
    if(!user) return send(res,401,{message:'سجّل الدخول أولًا'},req);
    const uid=user.id; const devs=userDevices(uid);

    if(p==='/api/auth/account'&&req.method==='DELETE'){ delete db.users[user.email]; delete db.devicesByUser[uid]; delete db.schedulesByUser[uid]; delete db.scenesByUser[uid]; delete db.eventsByUser[uid]; save(); return send(res,200,{ok:true},req); }
    if(p==='/api/dashboard'&&req.method==='GET') return send(res,200,dashboard(uid),req);
    if(p==='/api/me'&&req.method==='GET') return send(res,200,{id:uid,email:user.email,deviceUserId:uid},req);

    if(p==='/api/devices'&&req.method==='POST'){ const b=await readBody(req); const id=String(b.id||('d'+Date.now())).slice(0,40);
      if(devs.find(d=>d.id===id)) return send(res,409,{message:'المعرّف موجود'},req);
      const d={id,name:String(b.name||id).slice(0,60),room:String(b.room||'-').slice(0,40),type:String(b.type||'RELAY'),pin:Number(b.pin)||null,state:'OFF',desiredState:'OFF',online:false,lastSeen:null,timerOffAt:null,maxOnMinutes:0,turnedOnAt:null};
      devs.push(d); logEvent(uid,'إضافة جهاز '+d.name); save(); return send(res,201,publicDevice(d),req); }
    const devMatch=p.match(/^\/api\/devices\/([^/]+)$/);
    if(devMatch&&(req.method==='PUT'||req.method==='DELETE')){ const d=devs.find(x=>x.id===decodeURIComponent(devMatch[1])); if(!d)return send(res,404,{message:'الجهاز غير موجود'},req);
      if(req.method==='DELETE'){ db.devicesByUser[uid]=devs.filter(x=>x!==d); save(); return send(res,200,{ok:true},req); }
      const b=await readBody(req); for(const k of ['name','room','type']) if(b[k]!=null)d[k]=String(b[k]).slice(0,60); if(b.pin!=null)d.pin=Number(b.pin)||null; if(b.maxOnMinutes!=null)d.maxOnMinutes=Math.max(0,Number(b.maxOnMinutes)||0); save(); return send(res,200,publicDevice(d),req); }

    const allMatch=p.match(/^\/api\/relays\/all\/(on|off)$/i);
    if(allMatch&&req.method==='POST'){ devs.forEach(d=>setDesired(uid,d,allMatch[1])); return send(res,200,{ok:true,devices:devs.map(publicDevice)},req); }
    const relayMatch=p.match(/^\/api\/relays\/([^/]+)\/(on|off)$/i);
    if(relayMatch&&req.method==='POST'){ const d=devs.find(x=>x.id===decodeURIComponent(relayMatch[1])); if(!d)return send(res,404,{message:'الجهاز غير موجود'},req);
      const b=await readBody(req).catch(()=>({})); setDesired(uid,d,relayMatch[2]);
      if(relayMatch[2].toLowerCase()==='on'&&b.minutes>0){ d.timerOffAt=Date.now()+Number(b.minutes)*60000; save(); }
      return send(res,200,{ok:true,device:publicDevice(d)},req); }
    const timerMatch=p.match(/^\/api\/relays\/([^/]+)\/timer$/);
    if(timerMatch&&req.method==='POST'){ const d=devs.find(x=>x.id===decodeURIComponent(timerMatch[1])); if(!d)return send(res,404,{message:'الجهاز غير موجود'},req);
      const b=await readBody(req); const mins=Math.min(1440,Math.max(1,Number(b.minutes)||15)); setDesired(uid,d,'ON','timer'); d.timerOffAt=Date.now()+mins*60000; save(); return send(res,200,{ok:true,minutes:mins,device:publicDevice(d)},req); }

    if(p==='/api/schedules'&&req.method==='GET') return send(res,200,db.schedulesByUser[uid]||[],req);
    if(p==='/api/schedules'&&req.method==='POST'){ const b=await readBody(req);
      if(!devs.find(d=>d.id===b.deviceId)||!/^\d{2}:\d{2}$/.test(b.time||'')||!['ON','OFF'].includes(String(b.action).toUpperCase())) return send(res,400,{message:'جدولة غير صحيحة'},req);
      const s={id:crypto.randomUUID(),deviceId:b.deviceId,time:b.time,action:String(b.action).toUpperCase(),days:Array.isArray(b.days)?b.days.filter(x=>x>=0&&x<=6):[],enabled:true};
      (db.schedulesByUser[uid] ||= []).push(s); save(); return send(res,201,s,req); }
    const schedMatch=p.match(/^\/api\/schedules\/([^/]+)$/);
    if(schedMatch&&req.method==='DELETE'){ db.schedulesByUser[uid]=(db.schedulesByUser[uid]||[]).filter(s=>s.id!==schedMatch[1]); save(); return send(res,200,{ok:true},req); }

    if(p==='/api/scenes'&&req.method==='GET') return send(res,200,db.scenesByUser[uid]||[],req);
    if(p==='/api/scenes'&&req.method==='POST'){ const b=await readBody(req); const scene={id:crypto.randomUUID(),name:String(b.name||'مشهد').slice(0,40),actions:(b.actions||[]).filter(a=>devs.find(d=>d.id===a.deviceId)).map(a=>({deviceId:a.deviceId,action:String(a.action).toUpperCase()==='ON'?'ON':'OFF'}))};
      (db.scenesByUser[uid] ||= []).push(scene); save(); return send(res,201,scene,req); }
    const sceneMatch=p.match(/^\/api\/scenes\/([^/]+)\/apply$/);
    if(sceneMatch&&req.method==='POST'){ const scene=(db.scenesByUser[uid]||[]).find(s=>s.id===sceneMatch[1]); if(!scene)return send(res,404,{message:'المشهد غير موجود'},req);
      for(const a of scene.actions){ const d=devs.find(x=>x.id===a.deviceId); if(d)setDesired(uid,d,a.action,'scene:'+scene.name); } return send(res,200,{ok:true},req); }
    const sceneDel=p.match(/^\/api\/scenes\/([^/]+)$/);
    if(sceneDel&&req.method==='DELETE'){ db.scenesByUser[uid]=(db.scenesByUser[uid]||[]).filter(s=>s.id!==sceneDel[1]); save(); return send(res,200,{ok:true},req); }

    return send(res,404,{message:'المسار غير موجود'},req);
  }catch(e){ return send(res,400,{message:e.message||'خطأ'},req); }
});
server.on('upgrade',handleUpgrade);
if(require.main===module) server.listen(PORT,()=>console.log('[SBC] listening on',PORT));
module.exports={server};
