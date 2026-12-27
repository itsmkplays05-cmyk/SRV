const http=require('http'),fs=require('fs'),path=require('path'),os=require('os');
const {spawn,execFileSync}=require('child_process');
const {pipeline}=require('stream/promises'),{Readable}=require('stream');
const DATA=path.resolve(process.env.DATA_DIR||'data'),MC=path.join(DATA,'server'),CFG=path.join(DATA,'config.json');
fs.mkdirSync(MC,{recursive:true});
let cfg=null;try{cfg=JSON.parse(fs.readFileSync(CFG))}catch{}
let proc=null,limiter=null,state='offline',logs=[],seq=0,used=0;
const online=new Set();let playit=null,claim='',tunnel=[];
const log=t=>{for(const l of String(t).split(/\r?\n/))if(l){const j=l.match(/: (\.?\w{1,16}) (joined|left) the game$/);if(j)j[2]==='joined'?online.add(j[1]):online.delete(j[1]);logs.push([++seq,l]);if(logs.length>600)logs.shift()}};
const save=()=>fs.writeFileSync(CFG,JSON.stringify(cfg,null,1));
const UA={'User-Agent':'mc-panel/1.0 (self-hosted)'};
async function get(u){const r=await fetch(u,{headers:UA});if(!r.ok)throw Error(r.status+' '+u);return r}
const json=async u=>(await get(u)).json();
const dl=async(u,f)=>{await pipeline(Readable.fromWeb((await get(u)).body),fs.createWriteStream(f+'.tmp'));fs.renameSync(f+'.tmp',f)};
const MOJANG='https://piston-meta.mojang.com/mc/game/version_manifest_v2.json',PAPER='https://fill.papermc.io/v3/projects/paper';
async function versions(type){
  if(type==='paper')return Object.values((await json(PAPER)).versions).flat().filter(v=>!/-(rc|pre)/.test(v));
  return (await json(MOJANG)).versions.filter(v=>v.type==='release').map(v=>v.id);
}
async function jar(){
  const man=await json(MOJANG);let ver=cfg.version,url;
  const list=ver==='latest'?await versions(cfg.type):[ver];
  if(cfg.type==='paper'){
    for(const v of list.slice(0,8)){
      const b=await json(`${PAPER}/versions/${v}/builds`);
      const hit=b.find(x=>x.channel==='STABLE')||(cfg.version!=='latest'&&b[0]);
      if(hit){ver=v;url=hit.downloads['server:default'].url;break}
    }
  }else ver=list[0];
  const meta=man.versions.find(v=>v.id===ver),info=meta?await json(meta.url):null;
  if(cfg.type==='vanilla')url=info?.downloads?.server?.url;
  if(!url)throw Error('No server jar found for '+ver);
  const file=path.join(MC,'server.jar');
  if(cfg.jarUrl!==url||!fs.existsSync(file)){log('[panel] Downloading '+cfg.type+' '+ver);await dl(url,file);cfg.jarUrl=url}
  cfg.installed=ver;save();
  return info?.javaVersion?.majorVersion||25;
}
async function java(major){
  const dir=path.join(DATA,'java',String(major)),bin=path.join(dir,'bin','java');
  if(fs.existsSync(bin))return bin;
  if(process.platform!=='linux')return 'java';
  log('[panel] Downloading Java '+major);
  fs.mkdirSync(dir,{recursive:true});
  const tgz=dir+'.tar.gz',arch=os.arch()==='arm64'?'aarch64':'x64';
  await dl(`https://api.adoptium.net/v3/binary/latest/${major}/ga/linux/${arch}/jre/hotspot/normal/eclipse`,tgz);
  execFileSync('tar',['-xzf',tgz,'-C',dir,'--strip-components=1']);fs.unlinkSync(tgz);
  return bin;
}
function props(){
  const f=path.join(MC,'server.properties');let t='';try{t=fs.readFileSync(f,'utf8')}catch{}
  for(const [k,v] of [['server-port',cfg.port],['query.port',cfg.port],['max-players',cfg.players]]){
    const re=new RegExp('^'+k.replace('.','\\.')+'=.*$','m');t=re.test(t)?t.replace(re,k+'='+v):t+`\n${k}=${v}`;
  }
  fs.writeFileSync(f,t);fs.writeFileSync(path.join(MC,'eula.txt'),'eula=true\n');
}
function dirSize(d){let s=0;try{for(const e of fs.readdirSync(d,{withFileTypes:true})){const p=path.join(d,e.name);if(e.isDirectory())s+=dirSize(p);else try{s+=fs.lstatSync(p).size}catch{}}}catch{}return s}
const full=()=>used>cfg.disk*1024**3;
async function start(){
  if(!cfg||state!=='offline')return;
  state='preparing';
  try{
    used=dirSize(MC);if(full())throw Error('Storage limit full. Delete some files first.');
    let major;
    try{major=await jar()}catch(e){if(!cfg.java||!fs.existsSync(path.join(MC,'server.jar')))throw e;log('[panel] Update check failed, using installed jar: '+e.message);major=cfg.java}
    cfg.java=major;save();
    const bin=await java(major);
    if(state!=='preparing')return;
    props();
    const cores=Math.max(1,Math.ceil(cfg.cpu/100));
    proc=spawn(bin,[`-Xms${Math.min(cfg.ram,1024)}M`,`-Xmx${cfg.ram}M`,`-XX:ActiveProcessorCount=${cores}`,'-jar','server.jar','nogui'],{cwd:MC});
    state='starting';
    proc.stdout.on('data',d=>{log(d);if(/Done \(.*\)!/.test(d))state='online'});
    proc.stderr.on('data',log);
    proc.stdin.on('error',()=>{});
    const end=m=>{log(m);proc=null;online.clear();state='offline';limiter?.kill();limiter=null};
    proc.on('error',e=>end('[panel] Java failed: '+e.message));
    proc.on('exit',c=>end('[panel] Server stopped (code '+c+')'));
    limiter=spawn('cpulimit',['-l',String(cfg.cpu),'-i','-p',String(proc.pid)],{stdio:'ignore'});
    limiter.on('error',()=>log('[panel] cpulimit not installed: CPU limit is set by core count only ('+cores+')'));
  }catch(e){state='offline';log('[panel] '+e.message)}
}
const cmd=c=>proc?.stdin.write(c.replace(/[\r\n]/g,' ')+'\n');
function power(a){
  if(a==='start')start();
  else if(a==='kill'){proc?proc.kill('SIGKILL'):state='offline'}
  else{ if(a==='restart'&&proc)proc.once('exit',()=>setTimeout(start,1000)); proc?cmd('stop'):state='offline' }
}
const read=f=>{try{return fs.readFileSync(f,'utf8').trim()}catch{return ''}};
const cpuNow=()=>{const q=read('/sys/fs/cgroup/cpu.max').split(' '),lim=q[0]>0?q[0]/q[1]:0;
  const u=+(read('/sys/fs/cgroup/cpu.stat').match(/usage_usec (\d+)/)||[])[1];
  let idle=0,tot=0;for(const c of os.cpus()){idle+=c.times.idle;tot+=Object.values(c.times).reduce((a,b)=>a+b)}
  return{lim,u,idle,tot,t:Date.now()}};
let prev=cpuNow(),sys={};
function sample(){
  const n=cpuNow(),cores=n.lim||os.cpus().length;
  const cpu=n.lim&&n.u?(n.u-prev.u)/((n.t-prev.t)*1000*n.lim)*100:(1-(n.idle-prev.idle)/Math.max(1,n.tot-prev.tot))*100;
  prev=n;
  let rt=os.totalmem(),ru=rt-os.freemem();
  const max=+read('/sys/fs/cgroup/memory.max');
  if(max&&max<rt){rt=max;ru=+read('/sys/fs/cgroup/memory.current')}
  let dt=0,du=0;try{const s=fs.statfsSync(DATA);dt=s.blocks*s.bsize;du=(s.blocks-s.bfree)*s.bsize}catch{}
  sys={cores,cpu:Math.min(100,Math.max(0,cpu)),ramTotal:rt,ramUsed:ru,diskTotal:dt,diskUsed:du};
}
setInterval(sample,2000);sample();
setInterval(()=>{used=dirSize(MC);if(cfg&&proc&&full()){log('[panel] Storage limit reached, stopping server');cmd('stop')}},20000);
function safe(p){const f=path.resolve(MC,'.'+path.sep+(p||''));if(f!==MC&&!f.startsWith(MC+path.sep))throw Error('Invalid path');return f}
const body=async req=>{let b='';for await(const c of req){b+=c;if(b.length>5e6)throw Error('Too large')}return b};
function clean(b){
  const n=(v,min,max)=>{v=Math.round(+v);if(!(v>=min&&v<=max))throw Error(`Value must be between ${min} and ${max}`);return v};
  return{name:String(b.name||'My Server').slice(0,40),type:b.type==='vanilla'?'vanilla':'paper',version:String(b.version||'latest'),
    port:n(b.port,1024,65535),players:n(b.players,1,1000),ram:n(b.ram,512,1048576),cpu:n(b.cpu,10,12800),disk:n(b.disk,1,100000)};
}
const run=(c,a)=>new Promise((ok,no)=>require('child_process').execFile(c,a,e=>e?no(e):ok()));
const MR='https://api.modrinth.com/v2';
async function plugin(id,done=new Set()){
  if(done.has(id))return;done.add(id);
  const qs='loaders='+encodeURIComponent('["paper","spigot","bukkit"]')+(cfg.installed?'&game_versions='+encodeURIComponent(JSON.stringify([cfg.installed])):'');
  const v=(await json(`${MR}/project/${encodeURIComponent(id)}/version?${qs}`))[0];
  if(!v)throw Error('No build of this plugin for '+(cfg.installed||'this server'));
  const f=v.files.find(x=>x.primary)||v.files[0];
  fs.mkdirSync(path.join(MC,'plugins'),{recursive:true});
  await dl(f.url,path.join(MC,'plugins',path.basename(f.filename)));log('[panel] Plugin installed: '+f.filename);
  for(const d of v.dependencies)if(d.dependency_type==='required'&&d.project_id)await plugin(d.project_id,done);
}
async function backup(name){
  if(state!=='offline')throw Error('Stop the server first');
  const dir=path.join(MC,'backups');fs.mkdirSync(dir,{recursive:true});
  state='busy';
  try{
    const items=fs.readdirSync(MC).filter(n=>n.startsWith('world')||n==='plugins');
    if(name){const file=path.join(dir,path.basename(name));await run('tar',['-tzf',file]);for(const n of items)fs.rmSync(path.join(MC,n),{recursive:true,force:true});await run('tar',['-xzf',file,'-C',MC])}
    else{if(full())throw Error('Storage limit full');if(!items.length)throw Error('Nothing to back up yet. Start the server once.');
      await run('tar',['-czf',path.join(dir,new Date().toISOString().replace(/[:.]/g,'-')+'.tar.gz'),'-C',MC,...items])}
  }finally{state='offline';used=dirSize(MC)}
}
async function tunnelToggle(){
  if(playit){playit.kill();return}
  const bin=path.join(DATA,'playit');
  if(!fs.existsSync(bin)){await dl('https://github.com/playit-cloud/playit-agent/releases/download/v0.15.26/playit-linux-'+(os.arch()==='arm64'?'aarch64':'amd64'),bin);fs.chmodSync(bin,0o755)}
  if(playit)return;
  claim='';tunnel=[];
  const p=playit=spawn(bin,['-s','--secret_path',path.join(DATA,'playit.toml')]);
  const read=d=>{const t=String(d).replace(/\x1b\[[0-9;]*m/g,'');const m=t.match(/https:\/\/playit\.gg\/claim\/\w+/);if(m)claim=m[0];tunnel.push(...t.split('\n').filter(Boolean));tunnel=tunnel.slice(-15)};
  p.stdout.on('data',read);p.stderr.on('data',read);
  p.on('error',e=>{tunnel.push(e.message);playit=null});p.on('exit',()=>{playit=null;claim=''});
}
async function api(req,res,url){
  const q=url.searchParams,r=url.pathname.slice(5),m=req.method;
  const send=(d,c=200)=>{res.writeHead(c,{'Content-Type':'application/json'});res.end(JSON.stringify(d))};
  if(m!=='GET'&&req.headers['x-panel']!=='1')return send({error:'Forbidden'},403);
  if(r==='status')return send({cfg,state,sys,used,players:[...online],tunnel:{on:!!playit,claim,log:tunnel},logs:logs.filter(l=>l[0]>+q.get('since'))});
  if(r==='versions')return send(await versions(q.get('type')));
  if(r==='server'&&m==='POST'){
    const b=JSON.parse(await body(req));
    if(proc||state!=='offline')throw Error('Stop the server first');
    if(!cfg&&!b.eula)throw Error('Accept the Minecraft EULA');
    const next=clean(b);if(next.port===+(process.env.PORT||3000))throw Error('This port is used by the panel');
    cfg={...cfg,...next};save();return send({ok:1});
  }
  if(!cfg)throw Error('Create a server first');
  if(r==='server'&&m==='DELETE'){if(state!=='offline')throw Error('Stop the server first');
    fs.rmSync(MC,{recursive:true,force:true});fs.mkdirSync(MC);fs.rmSync(CFG);cfg=null;logs=[];used=0;return send({ok:1})}
  if(r==='power'){power(q.get('a'));return send({ok:1})}
  if(r==='command'){cmd(await body(req));return send({ok:1})}
  if(r==='playit'){await tunnelToggle();return send({ok:1})}
  if(r==='plugin'){if(cfg.type!=='paper')throw Error('Plugins need Paper');await plugin(q.get('id'));used=dirSize(MC);return send({ok:1})}
  if(r==='backup'){await backup(q.get('name'));return send({ok:1})}
  const f=safe(q.get('p'));
  if(r==='files')return send(fs.readdirSync(f,{withFileTypes:true}).map(e=>({name:e.name,dir:e.isDirectory(),size:e.isDirectory()?0:fs.statSync(path.join(f,e.name)).size})).sort((a,b)=>b.dir-a.dir||a.name.localeCompare(b.name)));
  if(r==='file'&&m==='GET'){if(!fs.statSync(f).isFile())throw Error('Not a file');
    res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Disposition':`attachment; filename*=UTF-8''${encodeURIComponent(path.basename(f))}`});return pipeline(fs.createReadStream(f),res)}
  if(r==='file'&&m==='PUT'){if(full())throw Error('Storage limit full');await pipeline(req,fs.createWriteStream(f));used=dirSize(MC);return send({ok:1})}
  if(r==='file'&&m==='DELETE'){if(f===MC)throw Error('Cannot delete root');fs.rmSync(f,{recursive:true,force:true});return send({ok:1})}
  if(r==='mkdir'){fs.mkdirSync(f);return send({ok:1})}
  if(r==='unzip'){execFileSync('unzip',['-o','-q',f,'-d',path.dirname(f)]);used=dirSize(MC);return send({ok:1})}
  send({error:'Not found'},404);
}
const PASS=process.env.PANEL_PASSWORD;
http.createServer(async(req,res)=>{
  try{
    if(PASS&&Buffer.from((req.headers.authorization||'').slice(6),'base64').toString().split(':').slice(1).join(':')!==PASS){
      res.writeHead(401,{'WWW-Authenticate':'Basic realm="panel"'});return res.end()}
    const url=new URL(req.url,'http://x');
    if(url.pathname.startsWith('/api/'))return await api(req,res,url);
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});res.end(fs.readFileSync(path.join(__dirname,'index.html')));
  }catch(e){if(!res.headersSent){res.writeHead(400,{'Content-Type':'application/json'});res.end(JSON.stringify({error:e.message}))}else res.destroy()}
}).listen(process.env.PORT||3000,'0.0.0.0',()=>console.log('Panel on port '+(process.env.PORT||3000)));
for(const s of ['SIGTERM','SIGINT'])process.on(s,()=>{if(!proc)process.exit();proc.once('exit',()=>process.exit());cmd('stop');setTimeout(()=>process.exit(),25000)});
