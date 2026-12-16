const http = require('node:http')
const { randomBytes,createHash } = require('node:crypto')
const fs=require('node:fs')
const pilot=require('./pilot.cjs')
const key = () => randomBytes(24).toString('hex')

// Each complete line is a checkpoint. A torn final line is never replayed.
function journal(html,{file,resume}){
  if(!file)return {save(){}}
  const game=createHash('sha256').update(html).digest('hex')
  let last
  if(fs.existsSync(file)){
    const stat=fs.lstatSync(file)
    if(!stat.isFile()||stat.nlink!==1)throw Error('Invalid checkpoint file')
    if(resume){
      const bytes=fs.readFileSync(file)
      const end=bytes.lastIndexOf(10)+1
      if(!end)throw Error('No complete checkpoint')
      last=JSON.parse(bytes.toString('utf8',bytes.lastIndexOf(10,end-2)+1,end))
      if(last.game!==game)throw Error('Resume requires the original HTML')
      if(end!==bytes.length)fs.truncateSync(file,end)
    }else fs.renameSync(file,file+'.'+key().slice(0,12))
  }else if(resume)throw Error('No saved room')
  function save(frame,pending,scratch){
    const line=JSON.stringify({game,at:Date.now(),frame,pending,scratch})+'\n'
    const fd=fs.openSync(file,'a',0o600)
    try{fs.writeFileSync(fd,line);fs.fsyncSync(fd)}finally{fs.closeSync(fd)}
    // Keep only a bounded history. The newest line alone is sufficient.
    if(fs.statSync(file).size>8*1024*1024){
      const tmp=file+'.'+key()
      try{fs.writeFileSync(tmp,line,{flag:'wx',mode:0o600});fs.renameSync(tmp,file)}
      catch{ /* the appended checkpoint is already durable */ }
    }
  }
  if(!last)save(null,null,'')
  return {last,save}
}

function bridge(html, onClose = () => {}, pollMs=19000, clock=()=>Math.round(performance.now()),options={}) {
  const room = process.env.HP_ROOM || key(), control = key()
  const log=journal(html,options)
  let {frame,pending,scratch=''}=log.last||{}
  let origin, closing = false
  let timing
  const recent=[]
  const now=clock
  const playerBudget=5*60*1000
  let progress=now()
  if(frame?.turn==='agent')timing={start:progress,...(pending?{submitted:progress}:{})}
  const remaining=()=>Math.max(0,playerBudget-(now()-progress))
  const listeners = new Set()
  function notify() {
    for (const end of [...listeners]) end()
  }
  function close() {
    if (closing) return
    closing = true
    clearTimeout(idle)
    notify()
    server.close(onClose)
    setTimeout(() => server.closeAllConnections(), 1500).unref()
  }
  const idle = setTimeout(close, 30*60*1000)
  const server = http.createServer(async (req,res) => {
    const send = (body, code=200) => {
      res.writeHead(code, {'Content-Type':'application/json','Cache-Control':'no-store'})
      res.end(JSON.stringify(body))
    }
    const error = (message,code=400) => send({error:message},code)
    if (req.method==='GET' && (req.url==='/'||req.url==='')) {
      res.writeHead(302,{'Location':'/'+room+'/'});return res.end()
    }
    function commit(nextFrame,nextPending,notes=scratch){
      try{log.save(nextFrame,nextPending,notes)}
      catch{error('Cannot save checkpoint. Check disk and permissions.',507);return false}
      frame=nextFrame
      pending=nextPending
      scratch=notes
      return true
    }
    const pub=process.env.HP_PUBLIC_HOST||''
    const hostOk=!origin || 'http://'+req.headers.host===origin || req.headers.host===pub
    const orgOk=!req.headers.origin || req.headers.origin===origin || (pub&&req.headers.origin==='https://'+pub)
    if (!hostOk || !orgOk) return error('Forbidden',403)
    const download=req.url==='/'+room+'/game.html'
    if (req.method==='GET' && (req.url==='/'+room+'/' || download)) {
      if(download)res.setHeader('Content-Disposition','attachment; filename="happy-play.html"')
      res.writeHead(200, {'Content-Type':'text/html; charset=utf-8','Referrer-Policy':'no-referrer',
        'Cache-Control':'no-store','Content-Security-Policy':"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"})
      return res.end(html)
    }
    const page = req.url==='/'+room+'/sync'
    if(req.method==='POST' && req.url==='/'+room+'/leave' && req.headers['content-type']==='application/json'){
      send({stopped:true})
      return close()
    }
    const watch = req.url==='/'+room+'/watch'
    if (req.method!=='POST' || (!page && !watch && req.headers.authorization!=='Bearer '+control))
      return error('Not found',404)
    if (req.headers['content-type']!=='application/json') return error('Expected JSON')
    let body
    try {
      let raw=''
      req.setEncoding('utf8')
      for await(const chunk of req) {
        raw+=chunk
        if(raw.length>65536) return error('Too large',413)
      }
      body=JSON.parse(raw)
      if(!body || typeof body!=='object') throw Error()
    } catch {return error('Invalid JSON')}
    if(page || req.url==='/action')idle.refresh()
    function wait(done,ms=20000) {
      const timer=setTimeout(finish,ms)
      function clean(){clearTimeout(timer);listeners.delete(finish);res.off('close',clean)}
      function finish(){clean();done()}
      listeners.add(finish)
      res.on('close',clean)
    }
    const awaitingRematch=()=>frame?.turn==='over'&&body.after===frame.revision
    const view = () => {
      if(timing&&!pending&&!closing)timing.observed??=now()
      const paused=!closing&&(frame?.turn!=='over'||awaitingRematch())&&(frame?.turn!=='agent'||!!pending)&&remaining()===0
      const visible=frame?.agentState?{revision:frame.revision,turn:frame.turn,
        actions:frame.actions,state:frame.agentState}:frame
      send({frame:visible||null,queued:!!pending,closing,...(awaitingRematch()?{awaitingRematch:true}:{}),...(scratch?{scratch}:{}),...(paused?{paused:true}:{})})
    }
    if(req.url==='/stats')return send({unit:'ms',recent})
    if (page) {
      if(body.resume) return send({frame:frame||null,...(pending?{action:pending}:{})})
      const {revision,turn,actions,state,agentState} = body
      if (!['human','agent','round','over'].includes(turn) || !Array.isArray(actions) ||
          (turn==='round'&&!actions.length) ||
          (agentState!==undefined&&(!agentState||typeof agentState!=='object')) ||
          !actions.every(a=>typeof a==='string' && a.length>0) ||
          (turn==='agent' && !actions.length) || !state || typeof state!=='object')
        return error('Invalid frame')
      const reset=body.reset===true
      if (reset!==(frame?.turn==='over') || (reset&&turn==='over') ||
          revision!==(frame?.revision??-1)+1 || (frame?.turn==='agent' && !pending))
        return error('Stale revision',409)
      const prior=frame,action=pending
      if(!commit({revision,turn,actions,state,...(agentState?{agentState}:{})},null))return
      const at=now()
      progress=at
      if(timing&&action){
        const {start,observed,submitted}=timing
        recent.push({revision:prior.revision,read:observed==null?null:observed-start,
          reply:observed==null?null:submitted-observed,apply:at-submitted,total:at-start})
        if(recent.length>20)recent.shift()
      }
      timing=turn==='agent'?{start:at}:null
      notify()
      return send({ok:true})
    }
    if(watch && frame?.turn==='agent' && body.revision===frame.revision) {
      const result=()=>send({action:pending,closing})
      const hold=Math.max(500,Math.min(Number(body.ms)||20000,20000))
      return pending ? result() : wait(result,hold)
    }
    if(req.url==='/observe') {
      if(body.wait && !((frame?.turn==='agent' && !pending)||frame?.turn==='over'&&!awaitingRematch())){
        // Recheck after human moves and action acknowledgements.
        const duration=Number.isInteger(body.waitMs)?Math.max(1,Math.min(body.waitMs,pollMs)):pollMs
        const deadline=Date.now()+duration
        function check(){
          if(closing || !remaining() || Date.now()>=deadline || frame?.turn==='over'&&!awaitingRematch() ||
            (frame?.turn==='agent' && !pending)) return view()
          wait(check,Math.min(remaining(),deadline-Date.now()))
        }
        return check()
      }
      return view()
    }
    if(req.url==='/scratch'||req.url==='/action'){
      if(body.scratch!==undefined&&(typeof body.scratch!=='string'||[...body.scratch].length>2000))
        return error('scratch must be a string of up to 2000 characters')
      if(req.url==='/scratch'){
        if(typeof body.scratch!=='string')return error('Expected scratch')
        if(commit(frame,pending,body.scratch))send({saved:true})
        return
      }
      const say=body.say??''
      if(typeof say!=='string'||[...say].length>500)return error('say must be a string of up to 500 characters')
      if(frame?.turn!=='agent'||pending||body.revision!==frame.revision||
          !frame.actions.includes(body.move))return error('Illegal, stale or duplicate move',409)
      const action={revision:body.revision,move:body.move,say}
      const live=frame.state?.mode==='happy-live'
      if(body.pilot!==undefined||live&&body.move==='update'){
        if(!live||body.move!=='update')return error('Use update in a live session')
        try{action.pilot=pilot.check(body.pilot,frame.state.commands,frame.state.events)}
        catch(e){return error(e.message)}
      }
      if(!commit(frame,action,body.scratch))return
      timing.submitted=now()
      progress=timing.submitted
      notify()
      return send({queued:true})
    }
    if(req.url==='/stop'){send({stopped:true});return close()}
    error('Unknown request',404)
  })
  return new Promise((resolve,reject)=>{
    server.on('error',reject)
    server.listen(Number(process.env.PORT||0),'127.0.0.1',()=>{
      origin='http://127.0.0.1:'+server.address().port
      resolve({origin,control,url:origin+'/'+room+'/',close})
    })
  })
}
module.exports=bridge
