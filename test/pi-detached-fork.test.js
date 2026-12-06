import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  isLivePiForkJob,
  readPiForkJob,
  runDetachedPiForkWorker,
  waitForDetachedPiFork,
  writePiForkJob,
} from '../src/pi-detached-fork.js'
import { validatePiForkResult } from '../src/pi-fork.js'
import { registerPiCompaction } from '../src/pi-runtime.js'
import { ClaudeStore } from '../src/store.js'
import { capturePi } from '../src/pi.js'
import { readPreparedPi, stagePi, preparePi } from '../src/pi-compaction.js'
import { savePiPolicy } from '../src/pi-compaction-policy.js'
import { forkHash } from '../src/fork-summary.js'
import { makePiSnapshot } from '../src/pi-snapshot.js'

const tempDir = () => mkdtempSync(join(tmpdir(), 'superlcm-detached-fork-'))

function makeSessionFixture(dir) {
  const sessionId = 'detached-test-session'
  const agentDir = join(dir, 'pi-agent')
  const sessionsDir = join(agentDir, 'sessions', 'proj')
  mkdirSync(sessionsDir, { recursive: true })
  const sessionFile = join(sessionsDir, `${sessionId}.jsonl`)
  const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir }
  const entries = [
    { type: 'session', id: sessionId, timestamp: '2026-12-06T00:00:00.000Z', cwd: dir },
    { type: 'message', id: 'm1', parentId: null, timestamp: '2026-12-06T00:00:01.000Z', message: { role: 'user', content: 'A'.repeat(2000), timestamp: 1 } },
    { type: 'message', id: 'm2', parentId: 'm1', timestamp: '2026-12-06T00:00:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'B'.repeat(2000) }], timestamp: 2, stopReason: 'stop' } },
    { type: 'message', id: 'm3', parentId: 'm2', timestamp: '2026-12-06T00:00:03.000Z', message: { role: 'user', content: 'Keep recent tail', timestamp: 3 } },
  ]
  writeFileSync(sessionFile, entries.map(e => JSON.stringify(e)).join('\n') + '\n')
  const store = new ClaudeStore(dir)
  savePiPolicy(store, { enabled: true, ratio: 0.8, keep: 20000, summaryMode: 'main-fork' })
  capturePi(store, { session_id: sessionId, session_file: sessionFile }, { env, automatic: true })
  const source = 'user: ' + 'A'.repeat(2000) + '\nassistant: ' + 'B'.repeat(2000)
  const snapshot = {
    session_id: sessionId,
    session_file: sessionFile,
    leafId: 'm3',
    firstKeptEntryId: 'm3',
    tokensBefore: 100000,
    source,
    sourceTokens: 1500,
    draftKey: forkHash(['detached-fixture', sessionId, 'm3']),
    sourceEntryIds: ['m1', 'm2'],
  }
  const staged = stagePi(store, snapshot, { env })
  return { store, env, sessionId, sessionFile, snapshot, staged }
}

test('detached Pi fork worker uses original sessionId + SSE, persists to sqlite, and survives parent abort', async () => {
  const dir = tempDir()
  const { store, env, sessionId, snapshot, staged } = makeSessionFixture(dir)
  try {
    let releaseStream
    const streamGate = new Promise(r => { releaseStream = r })
    let seenOpts = null
    const mockStreamSimple = (_model, _ctx, opts) => {
      seenOpts = opts
      return {
        async *[Symbol.asyncIterator]() {
          await opts.onPayload({})
          yield { type: 'text_delta', delta: '{"blocks":[' }
          await streamGate
          yield { type: 'text_delta', delta: ']}' }
        },
        async result() {
          return {
            stopReason: 'stop',
            content: [{ type: 'text', text: JSON.stringify({ blocks: [{ index: 0, summary: '# State\nDetached summary survived Pi exit.' }] }) }],
            usage: { input: 200, cacheRead: 98000, cacheWrite: 0, output: 120 },
          }
        },
      }
    }
    const model = { id: 'gpt-6.2-sol', provider: 'openai-codex', api: 'openai-codex-responses', contextWindow: 500000, maxTokens: 16000 }
    const plan = [{ index: 0, firstMessage: 0, lastMessage: 1, entryIds: ['m1', 'm2'] }]
    const job = {
      jobId: 'job-survive-1',
      startedAt: Date.now(),
      model,
      apiKey: 'test-token',
      headers: {},
      reasoning: 'xhigh',
      finalizedWire: { model: 'gpt-6.2-sol', prompt_cache_key: sessionId, input: [{ role: 'user', content: 'hi' }] },
      snapshot,
      staged,
      plan,
      planningOptions: { fanout: 4, incremental: true, targetTokens: 16000, continuationTokens: 8000 },
      wirePrefix: [{ role: 'user', content: 'hi' }],
      wireSettings: { model: 'gpt-6.2-sol', max_output_tokens: 16000 },
      nativeReserve: 16000,
      safety: 10000,
      timeoutMs: 60000,
    }

    const workerPromise = runDetachedPiForkWorker(job, {
      store,
      streamSimple: mockStreamSimple,
      preparePi: (s, inp) => preparePi(s, inp, { env }),
      validatePiForkResult,
    })

    // Simulate Pi parent polling and then being killed by T3 after 120s idle
    const parentAbort = new AbortController()
    const waitPromise = waitForDetachedPiFork(dir, sessionId, job.jobId, { signal: parentAbort.signal, pollMs: 10 })
    await new Promise(r => setTimeout(r, 30))
    assert.equal(isLivePiForkJob(readPiForkJob(dir, sessionId)), true)
    parentAbort.abort(new DOMException('Pi killed by T3 idle reaper', 'AbortError'))
    await assert.rejects(waitPromise, /Pi killed by T3 idle reaper|AbortError/)

    // Detached worker is completely unaffected and finishes writing to SQLite
    releaseStream()
    const outcome = await workerPromise
    assert.equal(outcome.ok, true)
    assert.equal(seenOpts.sessionId, sessionId, 'must preserve original sessionId for Codex sticky cache')
    assert.equal(seenOpts.transport, 'sse', 'must use HTTP SSE to isolate from foreground WebSocket')
    assert.equal(readPiForkJob(dir, sessionId).status, 'done')

    // A brand-new Pi process immediately restores the completed compaction via pi-ready
    const restored = readPreparedPi(store, { session_id: sessionId, draftKey: snapshot.draftKey, allowEarlier: true }, { env })
    assert.ok(restored?.compaction?.summary.includes('Detached summary survived Pi exit.'))
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('new Pi runtime attaches to a live detached fork job instead of spawning a duplicate fork', async () => {
  const dir = tempDir()
  const sessionId = 'attach-dedup-session'
  let forkCalls = 0
  let prepared = null
  const handlers = new Map()
  const rows = [
    { sourceEntry: { id: 'e1', type: 'message' }, messages: [{ role: 'user', content: 'X'.repeat(40000), timestamp: 1 }] },
    { sourceEntry: { id: 'e2', type: 'message' }, messages: [{ role: 'assistant', content: [{ type: 'text', text: 'Y'.repeat(40000) }], timestamp: 2, stopReason: 'stop' }] },
    { sourceEntry: { id: 'e3', type: 'message' }, messages: [{ role: 'user', content: 'Recent message', timestamp: 3 }] },
  ]
  const ctx = {
    model: { id: 'gpt-6.2-sol', provider: 'openai-codex', api: 'openai-codex-responses', contextWindow: 500000, maxTokens: 16000 },
    isIdle: () => false,
    getContextUsage: () => ({ tokens: 380000, contextWindow: 500000 }),
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => join(dir, `${sessionId}.jsonl`),
      getLeafId: () => 'e3',
      buildSessionProjection: () => ({ entries: rows }),
    },
    ui: { setStatus() {}, notify() {} },
    abort() {},
  }
  const testPolicy = { enabled: true, summaryEnabled: true, summaryMode: 'main-fork', ratio: 0.8, keep: 5000 }
  const snap = makePiSnapshot(ctx, testPolicy, { thinkingLevel: 'xhigh' })
  assert.ok(snap, 'real makePiSnapshot should build a valid snapshot')
  const draftKey = snap.draftKey

  // Seed a live running detached job owned by current PID (alive)
  writePiForkJob(dir, sessionId, {
    jobId: 'live-job-99',
    pid: process.pid,
    sessionId,
    draftKey,
    firstKeptEntryId: snap.firstKeptEntryId,
    leafId: snap.leafId,
    model: 'gpt-6.2-sol',
    provider: 'openai-codex',
    startedAt: Date.now(),
    heartbeatAt: Date.now(),
    status: 'running',
  })

  try {
    const api = registerPiCompaction(
      { on: (n, fn) => handlers.set(n, fn), getSettings: () => ({}), getThinkingLevel: () => 'xhigh', registerCommand() {}, appendEntry() {} },
      { home: dir },
      {
        policy: () => testPolicy,
        request: async opts => (opts.command === 'pi-ready' ? prepared : null),
        fork: async () => { forkCalls++; throw Error('should not spawn duplicate fork') },
        createBoundary: () => ({ prime() {}, arm() {}, disarm() {}, close() {} }),
      }
    )

    // Trigger prepare on a cold Pi process (capture === null!)
    await handlers.get('session_start')({}, ctx)
    assert.ok(api.getState()?.promise, 'prepare should start waiting on live detached job')

    // Simulate the detached worker completing 50ms later
    await new Promise(r => setTimeout(r, 50))
    prepared = { draftKey, compaction: { summary: '# Attached\nReused in-flight detached summary.', firstKeptEntryId: snap.firstKeptEntryId, tokensBefore: 380000, details: { superlcm: true } } }
    writePiForkJob(dir, sessionId, {
      jobId: 'live-job-99',
      pid: process.pid,
      sessionId,
      draftKey,
      firstKeptEntryId: snap.firstKeptEntryId,
      leafId: snap.leafId,
      model: 'gpt-6.2-sol',
      provider: 'openai-codex',
      startedAt: Date.now(),
      heartbeatAt: Date.now(),
      finishedAt: Date.now(),
      status: 'done',
    })

    await api.getState().promise
    assert.equal(forkCalls, 0, 'must NOT spawn a duplicate fork while detached worker is live')
    assert.equal(api.getState()?.ready?.compaction?.summary, '# Attached\nReused in-flight detached summary.')
    handlers.get('session_shutdown')()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
