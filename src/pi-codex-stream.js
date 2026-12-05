import { existsSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { findCli } from './runtime.js'
import { clonePiPayload, piCodexSocketInterrupted } from './pi-request.js'

let factory
export function piAssistantStreamFactory() {
  return factory??=(async()=>{
    let root=dirname(realpathSync(findCli('pi')))
    while(!existsSync(join(root,'package.json'))){const up=dirname(root);if(up===root)return null;root=up}
    const ai=await import(pathToFileURL(join(root,'node_modules/@earendil-works/pi-ai/dist/index.js')))
    return ai.createAssistantMessageEventStream
  })().catch(()=>null)
}

// A Codex socket can fail after response.created but before any output. Pi's
// native transport switches to SSE only before that first metadata event.
export function recoverPiCodexStream(create,send,model,options,check,onInterrupted) {
  const started=performance.now()
  let finalized, providerOutput=false
  const first=send({...options,async onPayload(value,model){
    finalized=await options.onPayload(value,model)
    return finalized
  },onProviderStreamEvent(event,model){
    // Native hosted tools can start before a visible text event. Treat any
    // output item/delta/tool event as provider work; only metadata is replayable.
    const type=event?.type
    if(typeof type==='string'&&type.startsWith('response.')&&!['response.created','response.queued','response.in_progress'].includes(type))providerOutput=true
    return options.onProviderStreamEvent?.(event,model)
  }})
  if(typeof first?.[Symbol.asyncIterator]!=='function'||typeof first.result!=='function')return first
  const output=create()
  const finish=(event,result)=>{
    const message={...result,durationMs:Math.round(performance.now()-started)}
    if(event)output.push(event.type==='error'?{...event,error:message}:{...event,message})
    output.end(message)
  }
  void (async()=>{
    let result
    try{
      for(let attempt=0,stream=first;;attempt++){
        let start,terminal,published=false
        for await(const event of stream){
          if(event.type==='start')start=event
          else if(event.type==='done'||event.type==='error')terminal=event
          else{if(!published&&start)output.push(start);published=true;output.push(event)}
        }
        result=await stream.result()
        const interrupted=attempt===0&&finalized&&piCodexSocketInterrupted(result)
        const paid=['input','output','cacheRead','cacheWrite'].some(k=>(result.usage?.[k]??0)!==0)
        // Never put a socket-scoped continuation ID or a warm-up on HTTP.
        const complete=finalized&&Array.isArray(finalized.input)&&finalized.previous_response_id==null&&finalized.generate!==false
        if(interrupted&&complete&&!providerOutput&&!published&&!paid&&Array.isArray(result.content)&&result.content.length===0){
          check()
          stream=send({...options,transport:'sse',onPayload:()=>{check();return clonePiPayload(finalized)}})
          continue
        }
        // Once output has reached Pi, let the native agent retry policy own
        // the attempt. Only select a different transport for its next request.
        if(interrupted&&complete&&!options.signal?.aborted)onInterrupted?.()
        if(!published&&start)output.push(start)
        finish(terminal,result)
        return
      }
    }catch(error){
      const reason=options.signal?.aborted?'aborted':'error'
      const failure={...(result??{role:'assistant',api:model.api,provider:model.provider,model:model.id,timestamp:Date.now(),content:[],usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}}),stopReason:reason,errorMessage:String(error.message||error)}
      finish({type:'error',reason},failure)
    }
  })()
  return output
}
