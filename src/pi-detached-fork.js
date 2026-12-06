import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { findCli } from './runtime.js'
import { summaryAttempt } from './summary-attempt.js'

const JOB_DIR = 'pi-fork-jobs'
const STALE_HEARTBEAT_MS = 10 * 60 * 1000
const POLL_INTERVAL_MS = 500

export const piForkJobPath = (home, sessionId) => {
  const safe = String(sessionId || '').replace(/[^a-zA-Z0-9._-]/g, '_')
  return join(home, JOB_DIR, `${safe}.json`)
}

export function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true }
  catch (error) { return error?.code === 'EPERM' }
}

export function readPiForkJob(home, sessionId) {
  if (!home || !sessionId) return null
  const file = piForkJobPath(home, sessionId)
  if (!existsSync(file)) return null
  try { return JSON.parse(readFileSync(file, 'utf8')) }
  catch { return null }
}

export function writePiForkJob(home, sessionId, record) {
  const file = piForkJobPath(home, sessionId)
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmp, JSON.stringify(record) + '\n', { mode: 0o600 })
  renameSync(tmp, file)
}

export function isLivePiForkJob(job, now = Date.now()) {
  if (!job || job.status !== 'running') return false
  if (!isProcessAlive(job.pid)) return false
  const beat = Number(job.heartbeatAt || job.startedAt || 0)
  return Number.isFinite(beat) && beat > 0 && now - beat < STALE_HEARTBEAT_MS
}

export function canUseDetachedCodexFork(options, model, ctx) {
  return Boolean(
    options?.node &&
    options?.script &&
    options?.home &&
    existsSync(options.node) &&
    existsSync(options.script) &&
    model?.api === 'openai-codex-responses' &&
    typeof ctx?.modelRegistry?.getApiKeyAndHeaders === 'function'
  )
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new DOMException('Cancelled', 'AbortError')); return }
    const onAbort = () => { clearTimeout(timer); reject(signal.reason ?? new DOMException('Cancelled', 'AbortError')) }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export async function waitForDetachedPiFork(home, sessionId, jobId, { signal, progress, pollMs = POLL_INTERVAL_MS } = {}) {
  let lastHeartbeat = 0
  for (;;) {
    signal?.throwIfAborted()
    const job = readPiForkJob(home, sessionId)
    if (!job || (jobId && job.jobId !== jobId)) {
      throw Object.assign(Error('Pi 独立后台摘要已被新任务替换'), { code: 'SUPERLCM_PI_DRAFT_SUPERSEDED' })
    }
    if (job.heartbeatAt && job.heartbeatAt !== lastHeartbeat) {
      lastHeartbeat = job.heartbeatAt
      progress?.()
    }
    if (job.status === 'done') return job
    if (job.status === 'error') {
      throw Object.assign(Error(job.error?.message || 'Pi 独立后台摘要失败'), job.error?.code ? { code: job.error.code } : {})
    }
    if (!isLivePiForkJob(job)) {
      throw Error('Pi 独立后台摘要进程已提前退出，将重试')
    }
    await sleepAbortable(pollMs, signal)
  }
}

export async function spawnDetachedPiFork(options, payload, { signal, progress, pollMs = POLL_INTERVAL_MS } = {}) {
  const jobId = randomUUID()
  const startedAt = Date.now()
  const sessionId = payload.snapshot.session_id
  const child = spawn(options.node, [options.script, 'pi-fork-worker', '--home', options.home], {
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore'],
    windowsHide: true,
  })
  if (!child.pid) throw Error('无法启动 Pi 独立后台摘要进程')
  // Record initial running marker immediately before unref so concurrent Pi restarts see it.
  writePiForkJob(options.home, sessionId, {
    jobId,
    pid: child.pid,
    sessionId,
    draftKey: payload.snapshot.draftKey,
    firstKeptEntryId: payload.snapshot.firstKeptEntryId,
    leafId: payload.snapshot.leafId,
    revision: payload.staged.revision,
    model: payload.model.id,
    provider: payload.model.provider,
    startedAt,
    heartbeatAt: startedAt,
    status: 'running',
  })
  child.on('error', () => {})
  child.stdin.on('error', () => {})
  child.stdin.end(JSON.stringify({ ...payload, jobId, startedAt }))
  child.unref()
  return waitForDetachedPiFork(options.home, sessionId, jobId, { signal, progress, pollMs })
}

let codexStreamSimple
async function loadCodexStreamSimple() {
  if (codexStreamSimple) return codexStreamSimple
  let root = dirname(realpathSync(findCli('pi')))
  while (!existsSync(join(root, 'package.json'))) {
    const parent = dirname(root)
    if (parent === root) throw Error('未找到 Pi Codex 接口')
    root = parent
  }
  const mod = await import(pathToFileURL(join(root, 'node_modules/@earendil-works/pi-ai/dist/api/openai-codex-responses.js')).href)
  codexStreamSimple = mod.streamSimple
  if (typeof codexStreamSimple !== 'function') throw Error('Pi Codex streamSimple 不可用')
  return codexStreamSimple
}

export async function runDetachedPiForkWorker(job, { store, streamSimple, preparePi, validatePiForkResult }) {
  const { jobId, startedAt = Date.now(), model, apiKey, headers, reasoning, finalizedWire, snapshot, staged, plan, planningOptions, wirePrefix, wireSettings, nativeReserve, safety, timeoutMs = 600000 } = job
  const sessionId = snapshot.session_id
  const home = store.dir
  const baseRecord = {
    jobId,
    pid: process.pid,
    sessionId,
    draftKey: snapshot.draftKey,
    firstKeptEntryId: snapshot.firstKeptEntryId,
    leafId: snapshot.leafId,
    revision: staged.revision,
    model: model.id,
    provider: model.provider,
    startedAt,
  }
  const isStillOwner = () => {
    const cur = readPiForkJob(home, sessionId)
    return !cur || cur.jobId === jobId
  }
  const touch = () => {
    if (!isStillOwner()) return
    writePiForkJob(home, sessionId, { ...baseRecord, heartbeatAt: Date.now(), status: 'running' })
  }
  touch()
  const heartbeatTimer = setInterval(touch, 15000)
  heartbeatTimer.unref?.()
  try {
    const send = streamSimple || await loadCodexStreamSimple()
    let sent = false
    const result = await summaryAttempt(async (abort, renew) => {
      const stream = send(model, { messages: [{ role: 'user', content: 'summary', timestamp: Date.now() }] }, {
        apiKey,
        ...(headers && Object.keys(headers).length ? { headers } : {}),
        sessionId,
        reasoning,
        transport: 'sse',
        signal: abort,
        onPayload() {
          abort.throwIfAborted()
          sent = true
          return finalizedWire
        },
      })
      if (typeof stream?.[Symbol.asyncIterator] === 'function') {
        let lastBeat = Date.now()
        for await (const event of stream) {
          abort.throwIfAborted()
          if (['text_delta', 'thinking_delta'].includes(event.type) && typeof event.delta === 'string' && event.delta.trim()) {
            renew()
            const now = Date.now()
            if (now - lastBeat >= 5000) { lastBeat = now; touch() }
          }
        }
      }
      return stream.result()
    }, undefined, timeoutMs)

    const forkSummary = validatePiForkResult(result, {
      sent, model, plan, planningOptions, wirePrefix, wireSettings, nativeReserve, safety, snapshot,
    })
    await preparePi(store, {
      ...snapshot,
      sourceMessages: undefined,
      forkSummary,
      forkRevision: staged.revision,
      draftPublication: staged.draftPublication,
    })
    const finishedAt = Date.now()
    if (isStillOwner()) {
      writePiForkJob(home, sessionId, {
        ...baseRecord,
        heartbeatAt: finishedAt,
        finishedAt,
        elapsedMs: finishedAt - startedAt,
        usage: result.usage || null,
        status: 'done',
      })
    }
    return { ok: true, draftKey: snapshot.draftKey, elapsedMs: finishedAt - startedAt, usage: result.usage || null }
  } catch (error) {
    const finishedAt = Date.now()
    if (isStillOwner()) {
      writePiForkJob(home, sessionId, {
        ...baseRecord,
        heartbeatAt: finishedAt,
        finishedAt,
        elapsedMs: finishedAt - startedAt,
        status: 'error',
        error: { code: error?.code || null, message: String(error?.message || error).slice(0, 2000) },
      })
    }
    throw error
  } finally {
    clearInterval(heartbeatTimer)
  }
}
