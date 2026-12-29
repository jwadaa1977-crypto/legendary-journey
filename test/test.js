'use strict';
const { spawn } = require('child_process');
const fs = require('fs'); const os = require('os'); const path = require('path');
const PORT = 3456, BASE = `http://127.0.0.1:${PORT}`;
const data = path.join(os.tmpdir(), 'sbc-test-' + Date.now() + '.json');
const env = { ...process.env, PORT, DATA_FILE: data, JWT_SECRET: 'test-secret', DEVICE_KEY: 'test-device-key' };
const srv = spawn('node', [path.join(__dirname, '..', 'server.js')], { env, stdio: 'pipe' });
let fails = 0;
function ok(cond, name){ console.log((cond?'✅':'❌')+' '+name); if(!cond)fails++; }
async function call(p, opts={}){ const r = await fetch(BASE+p, { headers:{'Content-Type':'application/json', ...(opts.token?{Authorization:'Bearer '+opts.token}:{}), ...(opts.device?{'X-Device-Key':'test-device-key'}:{})}, method:opts.method||'GET', body:opts.body?JSON.stringify(opts.body):undefined }); let j={}; try{j=await r.json();}catch{} return {status:r.status, j}; }
(async()=>{
  await new Promise(r=>setTimeout(r,600));
  ok((await call('/api/health')).j.ok, 'health');
  const reg = await call('/api/auth/register',{method:'POST',body:{email:'a@b.com',password:'password123'}});
  ok(reg.status===201 && reg.j.token, 'register + token'); const token = reg.j.token;
  ok((await call('/api/auth/register',{method:'POST',body:{email:'a@b.com',password:'password123'}})).status===409,'duplicate 409');
  ok((await call('/api/auth/login',{method:'POST',body:{email:'a@b.com',password:'wrong'}})).status===401,'wrong password 401');
  ok((await call('/api/auth/login',{method:'POST',body:{email:'a@b.com',password:'password123'}})).status===200,'login');
  const dash = await call('/api/dashboard',{token});
  ok(dash.j.devices.length===4 && dash.j.devices[0].online===false,'dashboard 4 devices offline honestly');
  ok((await call('/api/relays/d1/on',{method:'POST',token})).j.device.desiredState==='ON','relay on desired');
  // ESP32 heartbeat: reports OFF, receives desired ON, then reports ON
  let hb = await call('/api/device/heartbeat',{method:'POST',device:true,body:{relays:[{id:'d1',state:'OFF'}]}});
  ok(hb.j.relays.find(r=>r.id==='d1').desiredState==='ON','ESP32 receives desired ON');
  hb = await call('/api/device/heartbeat',{method:'POST',device:true,body:{relays:[{id:'d1',state:'ON'}],energy:{power:60,voltage:230,kwhToday:1.2}}});
  const dash2 = await call('/api/dashboard',{token});
  ok(dash2.j.devices[0].state==='ON' && dash2.j.devices[0].online===true,'real state ON + online after heartbeat');
  ok(dash2.j.energy.power===60,'energy stored');
  ok((await call('/api/device/heartbeat',{method:'POST',body:{relays:[]}})).status===401,'device key required');
  ok((await call('/api/relays/all/off',{method:'POST',token})).status===200,'all off');
  ok((await call('/api/relays/d2/timer',{method:'POST',token,body:{minutes:15}})).j.minutes===15,'timer');
  const sch = await call('/api/schedules',{method:'POST',token,body:{deviceId:'d1',time:'19:30',action:'ON'}});
  ok(sch.status===201,'schedule create');
  ok((await call('/api/schedules/'+sch.j.id,{method:'DELETE',token})).status===200,'schedule delete');
  const scene = await call('/api/scenes',{method:'POST',token,body:{name:'سينما',actions:[{deviceId:'d1',action:'ON'},{deviceId:'d2',action:'OFF'}]}});
  ok(scene.status===201 && (await call('/api/scenes/'+scene.j.id+'/apply',{method:'POST',token})).status===200,'scene create+apply');
  ok((await call('/api/devices',{method:'POST',token,body:{id:'relay-5',name:'إضاءة الحديقة',room:'الحديقة',type:'LIGHT',pin:25}})).status===201,'add device');
  ok((await call('/api/devices/relay-5',{method:'PUT',token,body:{name:'نور الحديقة',maxOnMinutes:120}})).j.name==='نور الحديقة','edit device');
  // WebSocket auth + broadcast
  const wsOk = await new Promise(resolve=>{
    const net=require('net'),crypto=require('crypto');
    const key=crypto.randomBytes(16).toString('base64');
    const sock=net.connect(PORT,'127.0.0.1',()=>{ sock.write(`GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`); });
    let buf='';
    sock.on('data',async d=>{ buf+=d.toString('latin1');
      if(buf.includes('101') && !sock._sent){ sock._sent=true;
        const payload=Buffer.from(JSON.stringify({type:'auth',token})); const mask=crypto.randomBytes(4);
        const masked=Buffer.from(payload.map((b,i)=>b^mask[i%4]));
        let head; if(payload.length<126)head=Buffer.from([0x81,0x80|payload.length]); else {head=Buffer.alloc(4);head[0]=0x81;head[1]=0x80|126;head.writeUInt16BE(payload.length,2);} sock.write(Buffer.concat([head,mask,masked]));
        setTimeout(()=>call('/api/device/heartbeat',{method:'POST',device:true,body:{relays:[{id:'d3',state:'ON'}]}}),200);
      }
      if(buf.includes('device_state')&&buf.includes('d3')){ sock.destroy(); resolve(true); }
    });
    setTimeout(()=>{sock.destroy();resolve(false);},4000);
  });
  ok(wsOk,'websocket auth + device_state broadcast');
  console.log(fails?`\n${fails} FAILED`:'\nALL TESTS PASSED');
  srv.kill(); try{fs.unlinkSync(data);}catch{}
  process.exit(fails?1:0);
})().catch(e=>{ console.error(e); srv.kill(); process.exit(1); });
