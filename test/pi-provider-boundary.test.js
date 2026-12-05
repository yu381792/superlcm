import './env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {existsSync,realpathSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {zstdDecompressSync} from 'node:zlib'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {findCli} from '../src/runtime.js'
import {piProviderBoundary,piAuxiliaryRequest} from '../src/pi-provider-boundary.js'
import {clonePiPayload} from '../src/pi-request.js'
import {piAssistantStreamFactory} from '../src/pi-codex-stream.js'

for(const cold of [false,true])test('installed Pi keeps late redaction on '+(cold?'cold recovery':'parallel foreground and summary'),()=>{
 const script=fileURLToPath(new URL('../scripts/verify-pi-compaction.mjs',import.meta.url))
 const result=execFileSync(process.execPath,[script,'--main-fork','--full-window','--late-redactor',...(cold?['--cold-input']:[])],{encoding:'utf8',timeout:30000,stdio:['ignore','pipe','pipe']})
 const receipt=result.trim().split('\n').map(line=>JSON.parse(line)).find(x=>x.lateRedactor)
 assert.ok(receipt);assert.equal(receipt.secretReachedProvider,false);assert.equal(receipt.originalsUnchanged,true)
 assert.equal(receipt.summaryRequests,1);assert.ok(receipt.foregroundRequests>0)
})

for(const flag of ['--oversized-native-payload','--oversized-native-output','api'])test('installed Pi final boundary: '+flag,()=>{
 const script=fileURLToPath(new URL('../scripts/verify-pi-compaction.mjs',import.meta.url))
 const result=execFileSync(process.execPath,[script,...(flag==='api'?[]:['--main-fork',flag])],{encoding:'utf8',timeout:30000,stdio:['ignore','pipe','pipe']})
 const receipt=JSON.parse(result.trim().split('\n').at(-1))
 assert.equal(receipt.ok,true);assert.equal(receipt.fullOriginalPreserved,true)
 if(flag==='--oversized-native-payload')assert.equal(receipt.mainCalls,0)
 else assert.equal(receipt.summaryModelCalls,1)
})

function fixture(onRequest){
 const wires=[]
 const original=async(_model,_context,options)=>{const payload=await options.onPayload({messages:[{role:'user',content:'PRIVATE_VALUE'}],max_tokens:4096});wires.push(payload);return payload}
 const provider={streamSimple:original},model={provider:'fixture',id:'fixture'}
 const ctx={model,sessionManager:{getSessionId:()=> 'main'},modelRegistry:{getProvider:()=>provider}}
 const boundary=piProviderBoundary(onRequest)
 return {boundary,provider,ctx,model,wires,original}
}

test('Pi boundary observes the completed payload chain and replays it for auxiliary content',async()=>{
 let captured,changes=0
 const f=fixture(async request=>{
  captured=request
  const background=await request.transformPayload({messages:[{role:'user',content:'PRIVATE_VALUE branch anchors'}],max_tokens:4096})
  assert.ok(!JSON.stringify(background).includes('PRIVATE_VALUE'))
  return request.payload
 })
 try{
  f.boundary.arm(f.ctx)
  await f.provider.streamSimple(f.model,{messages:[]},{sessionId:'main',headers:{'x-policy':'processed'},onPayload:async payload=>{
   changes++;await Promise.resolve();return JSON.parse(JSON.stringify(payload).replaceAll('PRIVATE_VALUE','[REDACTED]'))
  }})
  assert.equal(changes,2)
  assert.ok(JSON.stringify(captured.raw).includes('PRIVATE_VALUE'))
  assert.ok(!JSON.stringify(f.wires).includes('PRIVATE_VALUE'))
  assert.equal(captured.requestHeaders['x-policy'],'processed')
 }finally{f.boundary.close()}
 assert.equal(f.provider.streamSimple,f.original)
})

test('Pi auxiliary capture never consumes the foreground boundary or recursively runs its guard',async()=>{
 let calls=0
 const f=fixture(request=>{calls++;return request.payload})
 try{
  f.boundary.arm(f.ctx)
  const options={sessionId:'main',onPayload:value=>value}
  await piAuxiliaryRequest(()=>f.provider.streamSimple(f.model,{messages:[]},options))
  assert.equal(calls,0)
  await f.provider.streamSimple(f.model,{messages:[]},options)
  assert.equal(calls,1)
  await f.provider.streamSimple(f.model,{messages:[]},options)
  assert.equal(calls,1,'unarmed cache/auxiliary calls do not start background work')
 }finally{f.boundary.close()}
})

test('Pi final boundary errors are not swallowed by the extension runner',async()=>{
 const f=fixture(()=>{throw Error('final payload is unsafe')})
 try{
  f.boundary.arm(f.ctx)
  await assert.rejects(f.provider.streamSimple(f.model,{messages:[]},{sessionId:'main',onPayload:async value=>value}),/unsafe/)
  assert.equal(f.wires.length,0)
 }finally{f.boundary.close()}
})

test('Pi boundary cancellation after the handler chain blocks any final send',async()=>{
 let calls=0
 const controller=new AbortController(),f=fixture(request=>{calls++;return request.payload})
 try{
  f.boundary.arm(f.ctx)
  await assert.rejects(f.provider.streamSimple(f.model,{messages:[]},{sessionId:'main',signal:controller.signal,onPayload:async value=>{controller.abort(Error('cancelled'));return value}}),/cancelled/)
  assert.equal(calls,0);assert.equal(f.wires.length,0)
 }finally{f.boundary.close()}
})

test('Pi session switch during an asynchronous payload handler rejects the late capture',async()=>{
 let release,calls=0
 const gate=new Promise(resolve=>release=resolve),f=fixture(request=>{calls++;return request.payload})
 try{
  f.boundary.arm(f.ctx)
  const request=f.provider.streamSimple(f.model,{messages:[]},{sessionId:'main',onPayload:async value=>{await gate;return value}})
  f.boundary.disarm();release()
  await assert.rejects(request,/会话已切换/)
  assert.equal(calls,0);assert.equal(f.wires.length,0)
 }finally{release();f.boundary.close()}
})

test('Pi boundary does not overwrite a later provider wrapper on shutdown',async()=>{
 const f=fixture(request=>request.payload)
 f.boundary.arm(f.ctx)
 const ours=f.provider.streamSimple,later=(...args)=>ours(...args)
 f.provider.streamSimple=later
 f.boundary.close()
 assert.equal(f.provider.streamSimple,later)
 assert.ok(await later(f.model,{messages:[]},{sessionId:'main',onPayload:x=>x}))
})

test('native Codex retries an empty socket interruption once without replaying hooks or published output',async()=>{
 const createStream=await piAssistantStreamFactory();assert.equal(typeof createStream,'function')
 for(const scenario of ['metadata-only','output-started','hosted-tool','socket-only-input','warm-up','quota','cancelled','session-switched']){
  const controller=new AbortController(),sent=[],seen=[];let guard=0,transforms=0
  const model={provider:'openai-codex',api:'openai-codex-responses',id:'fixture'},base={role:'assistant',...model,model:model.id,timestamp:Date.now(),content:[],usage:{input:0,output:0,cacheRead:0,cacheWrite:0}}
  const provider={streamSimple(m,_context,o){const stream=createStream();void(async()=>{
   const wire=await o.onPayload({input:[{role:'user',content:'private'}],max_output_tokens:8000},m);sent.push([o.transport,wire]);stream.push({type:'start',partial:base})
   if(o.transport==='sse'){stream.push({type:'done',reason:'stop',message:{...base,stopReason:'stop'}});return}
   if(scenario==='output-started')stream.push({type:'thinking_start',contentIndex:0,partial:base})
   if(scenario==='hosted-tool')await o.onProviderStreamEvent?.({type:'response.web_search_call.in_progress'},m)
   if(scenario==='cancelled')controller.abort(Error('user cancelled'))
   if(scenario==='session-switched')boundary.disarm()
   stream.push({type:'error',reason:'error',error:{...base,stopReason:'error',errorMessage:scenario==='quota'?'rate limit 429':'WebSocket closed 1012',diagnostics:[{type:'provider_transport_failure',details:{phase:'after_message_stream_start'}}]}})
  })();return stream}}
  const ctx={model,sessionManager:{getSessionId:()=> 'main'},modelRegistry:{getProvider:()=>provider}}
  const boundary=piProviderBoundary(({payload})=>{guard++;return {...payload,max_output_tokens:128}},{createStream})
  try{
   boundary.arm(ctx)
   const stream=provider.streamSimple(model,{messages:[]},{sessionId:'main',transport:'websocket-cached',signal:controller.signal,onPayload:value=>{
    transforms++
    return {...value,input:[{role:'user',content:'[redacted]'}],...(scenario==='socket-only-input'?{previous_response_id:'socket-state'}:scenario==='warm-up'?{generate:false}:{})}
   }})
   for await(const e of stream)seen.push(e.type)
   assert.equal(guard,1);assert.equal(transforms,1)
   if(scenario==='metadata-only'){
    assert.deepEqual(sent.map(x=>x[0]),['websocket-cached','sse']);assert.deepEqual(sent[0][1],sent[1][1]);assert.deepEqual(seen,['start','done']);assert.equal((await stream.result()).stopReason,'stop')
   }else{
    assert.equal(sent.length,1);assert.ok(seen.includes('error'));assert.notEqual((await stream.result()).stopReason,'stop')
    if(scenario==='output-started'||scenario==='quota'){
     boundary.arm(ctx)
     const retry=await provider.streamSimple(model,{messages:[]},{sessionId:'main',transport:'websocket-cached',onPayload:x=>x}).result()
     assert.equal(sent[1][0],scenario==='output-started'?'sse':'websocket-cached')
     assert.equal(retry.stopReason,scenario==='output-started'?'stop':'error')
    }
   }
  }finally{boundary.close()}
 }
})

test('Codex connection defaults apply even without compaction, preserving explicit settings and payload',async()=>{
 const request={input:[{role:'developer',content:'unaltered system instructions'}],tools:[{type:'web_search'}],reasoning:{effort:'max'},service_tier:'default'}
 const model={api:'openai-codex-responses',provider:'openai-codex',id:'test'},sent=[]
 const provider={async streamSimple(_m,_ctx,opts){sent.push({timeout:opts.websocketConnectTimeoutMs,transport:opts.transport,body:await opts.onPayload(request,model)})}}
 const ctx={model,modelRegistry:{getProvider:()=>provider},sessionManager:{getSessionId:()=> 'no-compaction'}}
 const boundary=piProviderBoundary(()=>assert.fail('transport-only mode must not run the compaction guard'))
 try{
  for(const options of [{transport:'websocket-cached'},{transport:'websocket-cached',websocketConnectTimeoutMs:19000},{transport:'sse'}]){
   await boundary.arm(ctx,[],{protect:false})
   await provider.streamSimple(model,{messages:[]},{...options,sessionId:'no-compaction',onPayload:x=>x})
  }
  assert.deepEqual(sent.map(x=>x.timeout),[6000,19000,undefined]);assert.ok(sent.every(x=>x.body===request))
 }finally{boundary.close()}
})

test('installed Codex SDK falls back exactly once after WebSocket transport faults',async t=>{
 for(const fault of ['metadata-restart','stalled-handshake'])await t.test(fault,async()=>{
 const createStream=await piAssistantStreamFactory()
 let root=dirname(realpathSync(findCli('pi')));while(!existsSync(join(root,'package.json')))root=dirname(root)
 const sdk=await import(pathToFileURL(join(root,'node_modules/@earendil-works/pi-ai/dist/api/openai-codex-responses.js')))
 const native=globalThis.WebSocket;let socketWire,httpWire,closedAt,serverReadAt,checks=0,posts=0,sockets=0
 const sessionId='socket-test-'+fault
 const response={id:'resp_final',status:'completed',usage:{input_tokens:6,output_tokens:1}}
 globalThis.WebSocket=class extends EventTarget{
  readyState=0
  constructor(){super();sockets++;if(fault!=='stalled-handshake')queueMicrotask(()=>{this.readyState=1;this.dispatchEvent(new Event('open'))})}
  send(raw){socketWire=JSON.parse(raw);queueMicrotask(()=>this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({type:'response.created',response:{id:'resp_interrupted',status:'in_progress'}})})));setTimeout(()=>this.close(1012,'service restart'),20)}
  close(code,reason){if(this.readyState===3)return;this.readyState=3;closedAt=performance.now();this.dispatchEvent(Object.assign(new Event('close'),{code,reason,wasClean:false}))}
 }
 const model={provider:'openai-codex',id:'fixture',api:'openai-codex-responses',baseUrl:'http://127.0.0.1:9',contextWindow:100000,maxTokens:2000,input:['text'],reasoning:false,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}
 const apiKey='header.'+Buffer.from(JSON.stringify({'https://api.openai.com/auth':{chatgpt_account_id:'synthetic-test'}})).toString('base64url')+'.sig'
 const provider={streamSimple:sdk.streamSimple},ctx={model,modelRegistry:{getProvider:()=>provider},sessionManager:{getSessionId:()=>sessionId}}
 const boundary=piProviderBoundary(req=>{checks++;return {...req.payload,service_tier:'default'}},{createStream});const events=[]
 try{
  boundary.arm(ctx)
  const result=provider.streamSimple(model,{messages:[{role:'user',content:'Return OK',timestamp:1}]},{apiKey,sessionId,transport:'websocket-cached',websocketConnectTimeoutMs:35,signal:AbortSignal.timeout(3000),onPayload:x=>x,fetch:async(_url,opts)=>{
   posts++;serverReadAt=performance.now();httpWire=JSON.parse(opts.headers.get('content-encoding')==='zstd'?zstdDecompressSync(opts.body):opts.body)
   return new Response('data: '+JSON.stringify({type:'response.completed',response})+'\n\n',{status:200})
  }})
  for await(const event of result)events.push(event.type)
  const final=await result.result();assert.equal(final.stopReason,'stop',final.errorMessage);assert.equal(final.responseId,'resp_final');assert.equal(checks,1)
  assert.equal(posts,1);assert.equal(sockets,1);assert.deepEqual(events,['start','done'])
  if(fault==='metadata-restart'){
   const {type,...networkBody}=socketWire;assert.equal(type,'response.create');assert.deepEqual(httpWire,networkBody)
  }else{
   assert.equal(socketWire,undefined,'never send a prompt on an unopened socket')
   assert.equal(httpWire.input[0].content[0].text,'Return OK');assert.equal(httpWire.service_tier,'default')
  }
  assert.ok(serverReadAt-closedAt<1000,'no agent-level backoff before the transport fallback')
 }finally{boundary.close();sdk.closeOpenAICodexWebSocketSessions(sessionId);globalThis.WebSocket=native}
 })
})

test('Pi request cloning preserves a live Google signal without aliasing message edits',()=>{
 const controller=new AbortController(),original={contents:[{role:'user',parts:[{text:'original'}]}],config:{abortSignal:controller.signal,maxOutputTokens:1024}}
 const copy=clonePiPayload(original)
 assert.equal(copy.config.abortSignal,controller.signal)
 copy.contents[0].parts[0].text='changed'
 assert.equal(original.contents[0].parts[0].text,'original')
 controller.abort();assert.equal(copy.config.abortSignal.aborted,true)
})
