// Shared by the browser, local builder and bridge. Strategy files are data.
;((root)=>{
  const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x)
  const simple=x=>['string','number','boolean'].includes(typeof x)&&
    (typeof x!=='number'||Number.isFinite(x))
  const validName=x=>typeof x==='string'&&/^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/.test(x)
  function check(script,actions,events){
    if(!object(script)||JSON.stringify(script).length>5000||
       Object.keys(script).some(k=>!['interval','on','rules'].includes(k)))throw Error('Expected interval, on and rules')
    const {interval,on,rules}=script
    if(!Number.isInteger(interval)||interval<0||interval>300)throw Error('interval: 0 to 300 seconds')
    if(!Array.isArray(on)||on.length>30||on.some(x=>!validName(x)||(events&&!events.includes(x))))
      throw Error('Unknown event')
    if(!Array.isArray(rules)||!rules.length||rules.length>30)throw Error('Expected 1 to 30 rules')
    for(const rule of rules){
      if(!object(rule)||!validName(rule.do)||(actions&&!actions.includes(rule.do))||
        Object.keys(rule).some(k=>!['when','do'].includes(k)))throw Error('Unknown action')
      if(rule.when!==undefined){
        if(!object(rule.when))throw Error('when must be an object')
        for(const [field,test] of Object.entries(rule.when)){
          if(!validName(field)||(!simple(test)&&!(object(test)&&Object.keys(test).length&&
              Object.entries(test).every(([op,n])=>['lt','lte','gt','gte'].includes(op)&&Number.isFinite(n)))))
            throw Error('Invalid condition: '+field)
        }
      }
    }
    if(Object.keys(rules.at(-1).when||{}).length)throw Error('Last rule must be unconditional')
    return script
  }
  function decide(script,state){
    for(const rule of script.rules){
      const matches=Object.entries(rule.when||{}).every(([key,test])=>{
        if(!Object.hasOwn(state,key))return false
        const v=state[key]
        if(simple(test))return test===v
        return Number.isFinite(v)&&Object.entries(test).every(([op,n])=>
          ({lt:v<n,lte:v<=n,gt:v>n,gte:v>=n})[op])
      })
      if(matches)return rule.do
    }
  }
  const api={check,decide}
  if(typeof module!=='undefined'&&module.exports)module.exports=api
  else root.HappyPilot=api
})(globalThis)
