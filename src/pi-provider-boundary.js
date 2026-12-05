// Session-local instrumentation of Pi's effective provider, after the complete
// extension payload chain. No provider registration, credentials or settings change.
import { AsyncLocalStorage } from 'node:async_hooks'
import { clonePiPayload } from './pi-request.js'
import { piAssistantStreamFactory, recoverPiCodexStream } from './pi-codex-stream.js'
import { piDigest } from './pi-snapshot.js'

const scope = new AsyncLocalStorage()
// Bound only the opening handshake: no prompt is sent before the socket opens.
// The SDK owns the HTTP fallback; leave connected-stream deadlines unchanged.
const CODEX_CONNECT_TIMEOUT_MS = 6000
export const piAuxiliaryRequest = run => scope.run('auxiliary', run)
export const isPiAuxiliaryRequest = () => scope.getStore() === 'auxiliary'

export function piProviderBoundary(onRequest,{createStream}={}) {
  const installed = new Map()
  let armed = null, closed = false, generation = 0, loadingStream, retrySocket=null
  const prime=ctx=>{
    if(ctx.model?.api==='openai-codex-responses'&&!createStream){
      return loadingStream??=piAssistantStreamFactory().then(make=>{createStream=make})
    }
  }
  return {
    prime,
    arm(ctx, _messages, {protect = true} = {}) {
      if (closed) throw Error('Pi 请求边界已关闭')
      armed = null; generation++
      const provider = ctx.modelRegistry?.getProvider?.(ctx.model?.provider)
      if (!provider || typeof provider.streamSimple !== 'function') throw Error('Pi 未提供可核验的请求边界，原文保留')
      if (!installed.has(provider) || provider.streamSimple !== installed.get(provider).wrapped) {
        const original = provider.streamSimple
        const wrapped = function(model, context, options = {}) {
          const current = armed
          if (closed || isPiAuxiliaryRequest() || !current || options.sessionId !== current.sessionId)
            return original.call(this, model, context, options)
          armed = null
          const check=()=>{
            options.signal?.throwIfAborted()
            if(closed||generation!==current.generation||current.ctx.sessionManager.getSessionId()!==current.sessionId)throw Error('Pi 请求所属会话已切换，原文保留')
          }
          const transform = options.onPayload
          if (current.protect&&typeof transform !== 'function') throw Error('Pi 主请求缺少完整处理链，原文保留')
          const request={
            ...options,
            onPayload: async (value, actualModel) => {
              check()
              if(!current.protect){
                const result=(await transform?.(value,actualModel))??value
                check();return result
              }
              const raw = clonePiPayload(value)
              const final = (await transform(value, actualModel)) ?? value
              check()
              const replay = payload => piAuxiliaryRequest(async () => (await transform(payload, actualModel)) ?? payload)
              const result=await onRequest({ raw, payload: final, model, messages: context.messages, transformPayload: replay,
                requestHeaders: structuredClone(options.headers || {}), signal: options.signal }, current.ctx)
              check()
              return result
            },
          }
          const retry=retrySocket;retrySocket=null
          if(model.api==='openai-codex-responses'&&request.transport!=='sse'){
            request.websocketConnectTimeoutMs??=CODEX_CONNECT_TIMEOUT_MS
            if(!createStream)return original.call(this,model,context,request)
            const identity=()=>{try{return piDigest([current.sessionId,model.provider,model.id,model.baseUrl,request.reasoning,context])}catch{return null}}
            if(retry&&retry===identity())return original.call(this,model,context,{...request,transport:'sse'})
            const send=opts=>original.call(this,model,context,opts)
            return recoverPiCodexStream(createStream,send,model,request,check,()=>{
              if(!closed&&generation===current.generation)retrySocket=identity()
            })
          }
          return original.call(this, model, context, request)
        }
        provider.streamSimple = wrapped
        installed.set(provider, { original, wrapped })
      }
      armed = {ctx,generation,sessionId:ctx.sessionManager.getSessionId(),protect}
      return prime(ctx)
    },
    disarm() { armed = null; retrySocket=null; generation++ },
    close() {
      closed = true; armed = null; retrySocket=null; generation++
      for (const [provider, { original, wrapped }] of installed)
        if (provider.streamSimple === wrapped) provider.streamSimple = original
      installed.clear()
    },
  }
}
