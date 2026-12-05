import { migrateSummaryModes } from './summary-migration.js'
import {privateDirectory,privateFile} from './private-path.js'
import {summarySource} from './summary-source.js'
import { initializeEventCounts } from './event-counts.js'
import { codexHeadlessRecord, codexHeadlessStatus } from './codex.js'
import { initializeSummaryRuns, latestSummaryRun, summaryRunHistory, recoverSummaryRuns } from './summary-runs.js'
import { claudeSidecarTitle } from './conversation-names.js'
import {claudeDirectSources,rescueHash,rescueSourceHash} from './claude-checkpoints.js'
import {coversSummaryRange} from './summary-merge.js'
import {isReducedSummary} from './summary-fitting.js'
import {hasUnrepresentedContent} from './source-completeness.js'
import { validModel } from './runtime.js'
import { summaryMode } from './mode.js'
import {legacyDshSource} from './dsh-evidence.js'
import { dshCoverage, dshNodeSources, dshVisibleNodes } from './dsh-summaries.js'
import { normalizeApiEndpoint, loopbackEndpoint, EFFORTS, validApiModel } from './api-endpoint.js'
import { readApiKey, saveApiKey, bindApiKey, queueApiCredentialCleanup, cleanupApiCredential, retryApiCredentialCleanup } from './api-credentials.js'
import { takeoverDefaults, takeoverLimits } from './compaction.js'
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, existsSync, fstatSync, ftruncateSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const hash = value => createHash('sha256').update(value).digest('hex')
export const maxFile = 4 * 1024 * 1024 * 1024 // read in 64 KiB pieces, so the size costs disk (the private copy), not memory
export const maxRecord = 32 * 1024 * 1024 // Codex compacted records can contain an entire replacement history.
// Preserve the existing index path; both Claude and Codex must point at the same home.
const CLAUDE_RECERT_VERSION = 2
// Summaries written before fork 0.6.6 never saw a prompt typed during a turn; such a piece is written again.
const queuedPrompt = raw => {try{const r=JSON.parse(raw);return r.type==='attachment'&&r.attachment?.type==='queued_command'&&r.attachment.commandMode==='prompt'}catch{return false}}
export const home = () => resolve(process.env.SUPERLCM_HOME || process.env.SUPERLCM_CLAUDE_HOME || join(homedir(), '.superlcm-claude'))
const ensurePrivate=privateDirectory
function inside(parent, child) { const rel = relative(parent, child); return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) }
export function claudeTranscript(path, env = process.env) {
  const root = realpathSync(resolve(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects'))
  const file = realpathSync(path)
  if (!inside(root, file) || !file.endsWith('.jsonl')) throw new Error('transcript_path must be a JSONL file inside the Claude projects directory')
  return file
}
function visible(record) {
  const parts = record?.message?.content ?? record?.content ?? record?.message ?? ''
  if (typeof parts === 'string') return parts
  if (!Array.isArray(parts)) return ''
  return parts.filter(p => ['text','input_text','output_text'].includes(p?.type) && typeof p.text === 'string').map(p => p.text).join('\n')
}
// Indexed text is capped; a cut says so, so summaries and searches know the record goes on.
const PREVIEW_CHARS = 16000
const clip = text => text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)} …[${text.length - PREVIEW_CHARS} more characters; lcm_read has the full record]` : text
function extract(raw, kind) {
  if (kind === 'text') return raw.toString('utf8')
  try {
    const record = JSON.parse(raw.toString('utf8'))
    if (record?.type==='custom-title' && typeof record.customTitle==='string') return `custom-title: ${record.customTitle}`.slice(0,16000)
    if (record?.type==='ai-title' && typeof record.aiTitle==='string') return `ai-title: ${record.aiTitle}`.slice(0,16000)
    // Portable JSONL: {role:'user'|'assistant',content:'...'}; Claude Code;
    // and visible Codex rollout messages. Every raw record remains exact on disk.
    let role = record?.role ?? record?.type, item = record
    if (record?.type === 'response_item' && record.payload?.type === 'message') { role=record.payload.role; item=record.payload }
    if (record?.type === 'message' && record.message?.role) role=record.message.role // Pi session entries
    if (record?.type === 'event_msg') {
      const event=record.payload?.type
      role=event === 'user_message' ? 'user' : event === 'agent_message' ? 'assistant' : null
      item=record.payload
    }
    if (role !== 'user' && role !== 'assistant') return ''
    const text=visible(item).trim()
    return text ? clip(`${role}: ${text}`) : ''
  } catch { return '' }
}
function jsonRecord(raw) { try { return JSON.parse(raw.toString('utf8')) } catch { return null } }
// Raised when the takeover copy rule changes, so archives indexed by the older rule are replayed once.
const TAKEOVER_COPY_VERSION = 1
// After a takeover Claude Code writes the packet and then the kept messages again (state.remaining counts them).
// A packet prepared ahead of time (precompute) is swapped in with the messages written since appended after
// its kept ones, so `keep` undercounts them (remaining -2): each of those repeats, in order, a message recorded
// after the packet's `through` and before the compact boundary (state.low..state.high). Anything else is new,
// even when its text repeats an older record word for word, as /compact and its output do at every compaction.
// Returns the record's preview and the next state, or null when the state does not change.
function takeoverCopy(state, record, preview, ordinal, { same, next }) {
  const remaining = state?.remaining || 0, low = state?.low ?? -1, high = state?.high ?? -1
  if (record?.type === 'system' && record.subtype === 'compact_boundary') return { preview, state: { remaining: -1, low: -1, high: ordinal } }
  if (record?.type !== 'user' && record?.type !== 'assistant') return null
  if (remaining === -1) {
    // Only the first message after the boundary can be a packet, so the same text pasted into a prompt is
    // indexed like any other message.
    const packet = /^user: <superlcm-context [^>]*keep="(\d+)"/.exec(preview)
    if (!packet) return { preview, state: { remaining: 0, low, high } }
    const through = /^user: <superlcm-context [^>]*through="(\d+)"/.exec(preview)
    return { preview: '', state: { remaining: Number(packet[1]) || -2, low: through ? Number(through[1]) : -1, high } }
  }
  if (remaining > 0) {
    const original = preview ? same(low, high, preview) : null
    return { preview: '', state: { remaining: remaining > 1 ? remaining - 1 : -2, low: original ?? low, high } }
  }
  if (remaining === -2 && preview) {
    const expected = next(low, high)
    if (expected && expected.preview === preview) return { preview: '', state: { remaining: -2, low: expected.ordinal, high } }
    return { preview, state: { remaining: 0, low, high } }
  }
  return null
}
function derivedName(preview) { return typeof preview==='string' ? preview.replace(/^(user|assistant):\s*/,'').replace(/\s+/g,' ').trim().slice(0,90) : '' }
export const shortCode = session => hash(String(session)).slice(0,5)
function bounded(value, fallback, max) { return Number.isSafeInteger(value) && value > 0 ? Math.min(value, max) : fallback }
export class ClaudeStore {
  constructor(dir = home()) {
    this.dir = resolve(dir)
    ensurePrivate(this.dir)
    this.realDir = realpathSync(this.dir)
    privateFile(join(this.dir,'lcm.sqlite'))
    for(const suffix of ['-wal','-shm'])if(existsSync(join(this.dir,'lcm.sqlite'+suffix)))privateFile(join(this.dir,'lcm.sqlite'+suffix))
    this.db = new DatabaseSync(join(this.dir, 'lcm.sqlite'))
    this.db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA cache_size=-65536; PRAGMA temp_store=MEMORY; PRAGMA mmap_size=268435456;')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sources(session TEXT PRIMARY KEY, path TEXT NOT NULL, kind TEXT NOT NULL, offset INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'ok');
      CREATE TABLE IF NOT EXISTS events(session TEXT NOT NULL, ordinal INTEGER NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL, digest TEXT NOT NULL, preview TEXT NOT NULL, PRIMARY KEY(session, ordinal));
      CREATE INDEX IF NOT EXISTS events_native_titles ON events(session,ordinal) WHERE preview GLOB 'custom-title: *' OR preview GLOB 'ai-title: *';
      CREATE VIRTUAL TABLE IF NOT EXISTS event_fts USING fts5(session UNINDEXED, ordinal UNINDEXED, preview);
      CREATE TABLE IF NOT EXISTS nodes(session TEXT NOT NULL, id TEXT NOT NULL, level INTEGER NOT NULL, first INTEGER NOT NULL, last INTEGER NOT NULL, children TEXT NOT NULL, summary TEXT NOT NULL, digest TEXT NOT NULL, model TEXT NOT NULL, PRIMARY KEY(session,id));
      CREATE INDEX IF NOT EXISTS nodes_level ON nodes(session,level,first);
      CREATE INDEX IF NOT EXISTS nodes_coverage ON nodes(session,last);
      CREATE TABLE IF NOT EXISTS summary_node_quality(session TEXT,id TEXT,complete INTEGER NOT NULL,PRIMARY KEY(session,id));
      CREATE TABLE IF NOT EXISTS claude_node_coverage_v2(session TEXT,id TEXT,PRIMARY KEY(session,id));
      CREATE TABLE IF NOT EXISTS claude_node_coverage_v3(session TEXT,id TEXT,PRIMARY KEY(session,id));
      CREATE TABLE IF NOT EXISTS claude_node_coverage_v4(session TEXT,id TEXT,PRIMARY KEY(session,id));
      CREATE TABLE IF NOT EXISTS credential_bindings(scope TEXT PRIMARY KEY,revision TEXT);
      CREATE VIRTUAL TABLE IF NOT EXISTS node_fts USING fts5(session UNINDEXED, id UNINDEXED, summary);
      CREATE TABLE IF NOT EXISTS leases(session TEXT PRIMARY KEY, until_ms INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS summary_retries(session TEXT PRIMARY KEY,batch_id TEXT NOT NULL,revision TEXT NOT NULL,attempts INTEGER NOT NULL,until_ms INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS summary_flush(session TEXT PRIMARY KEY,ordinal INTEGER NOT NULL,until_ms INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS summary_policies(session TEXT PRIMARY KEY REFERENCES sources(session), mode TEXT NOT NULL CHECK(mode IN ('off','cli','api')));
      CREATE TABLE IF NOT EXISTS session_origins(session TEXT PRIMARY KEY REFERENCES sources(session), harness TEXT NOT NULL, external_id TEXT, display_name TEXT, name_source TEXT);
      CREATE TABLE IF NOT EXISTS summary_preferences(session TEXT PRIMARY KEY REFERENCES sources(session), mode TEXT NOT NULL CHECK(mode IN ('auto','off','cli','codex-cli','api','agent')), model TEXT);
      CREATE TABLE IF NOT EXISTS deliveries(id INTEGER PRIMARY KEY AUTOINCREMENT, source_session TEXT NOT NULL REFERENCES sources(session), target_session TEXT NOT NULL REFERENCES sources(session), target_harness TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')), issued_at TEXT, CHECK(source_session<>target_session));
      CREATE TABLE IF NOT EXISTS delivery_packets(id INTEGER PRIMARY KEY REFERENCES deliveries(id),content TEXT NOT NULL,source_json TEXT NOT NULL,details_json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS deliveries_target ON deliveries(target_harness,target_session,issued_at);
      CREATE TABLE IF NOT EXISTS client_seen(client TEXT NOT NULL, seen_at TEXT NOT NULL, kind TEXT NOT NULL, PRIMARY KEY(client,kind));
      CREATE TABLE IF NOT EXISTS global_summary_settings(id INTEGER PRIMARY KEY CHECK(id=1), mode TEXT NOT NULL CHECK(mode IN ('off','cli','codex-cli','api','agent')), model TEXT);
      CREATE TABLE IF NOT EXISTS summary_tuning(id INTEGER PRIMARY KEY CHECK(id=1), target_chars INTEGER NOT NULL, target_tokens INTEGER, batch_size INTEGER NOT NULL, fanout INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS harness_summary_settings(harness TEXT PRIMARY KEY, mode TEXT NOT NULL CHECK(mode IN ('off','cli','codex-cli','api','agent')), model TEXT);
      CREATE TABLE IF NOT EXISTS integrations(harness TEXT PRIMARY KEY,enabled INTEGER NOT NULL,revision INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS deleted_sessions(session TEXT PRIMARY KEY, deleted_ms INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS deleted_session_files(session TEXT NOT NULL,path TEXT NOT NULL,PRIMARY KEY(session,path));
      CREATE TABLE IF NOT EXISTS import_staging(token TEXT PRIMARY KEY,session TEXT NOT NULL,path TEXT NOT NULL,pid INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS compactions(session TEXT NOT NULL, ordinal INTEGER NOT NULL, PRIMARY KEY(session,ordinal));
      CREATE TABLE IF NOT EXISTS takeover_settings(id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL, window INTEGER NOT NULL, previous TEXT);
      CREATE TABLE IF NOT EXISTS takeover_copies(session TEXT PRIMARY KEY, remaining INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS takeover_copy_repair(session TEXT PRIMARY KEY, version INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS host_writers(session TEXT PRIMARY KEY, until_ms INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS host_forkers(session TEXT PRIMARY KEY, until_ms INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS host_summary_claims(session TEXT PRIMARY KEY,batch_id TEXT NOT NULL,revision TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS takeover_runs(session TEXT PRIMARY KEY, at_ms INTEGER NOT NULL, before INTEGER NOT NULL, after INTEGER NOT NULL);
    `)
    initializeEventCounts(this.db)
    initializeSummaryRuns(this.db)
    const hostColumns=new Set(this.db.prepare('PRAGMA table_info(host_summary_claims)').all().map(c=>c.name))
    // Retire old registrations without deleting their archives or settings.
    this.db.prepare("INSERT INTO integrations(harness,enabled,revision) VALUES('hermes',0,1) ON CONFLICT(harness) DO UPDATE SET enabled=0,revision=integrations.revision+1 WHERE integrations.enabled<>0").run()
    for(const [column,type] of [['claim_id',"TEXT NOT NULL DEFAULT ''"],['leaf_only','INTEGER NOT NULL DEFAULT 0'],['deadline_ms','INTEGER NOT NULL DEFAULT 0'],['run_id','TEXT']])if(!hostColumns.has(column))this.db.exec(`ALTER TABLE host_summary_claims ADD COLUMN ${column} ${type}`)
    const deliveryColumns=new Set(this.db.prepare('PRAGMA table_info(deliveries)').all().map(c=>c.name))
    {const names=new Set(this.db.prepare('PRAGMA table_info(takeover_copies)').all().map(c=>c.name));for(const column of ['low','high'])if(!names.has(column))this.db.exec(`ALTER TABLE takeover_copies ADD COLUMN ${column} INTEGER NOT NULL DEFAULT -1`)}
    if(!new Set(this.db.prepare('PRAGMA table_info(leases)').all().map(c=>c.name)).has('owner'))this.db.exec("ALTER TABLE leases ADD COLUMN owner TEXT NOT NULL DEFAULT ''")
    if(!new Set(this.db.prepare('PRAGMA table_info(takeover_settings)').all().map(c=>c.name)).has('keep_tokens'))this.db.exec('ALTER TABLE takeover_settings ADD COLUMN keep_tokens INTEGER NOT NULL DEFAULT 40000')
    if(!new Set(this.db.prepare('PRAGMA table_info(takeover_settings)').all().map(c=>c.name)).has('compression_ratio'))this.db.exec('ALTER TABLE takeover_settings ADD COLUMN compression_ratio REAL')
    if(!deliveryColumns.has('issued_via'))this.db.exec('ALTER TABLE deliveries ADD COLUMN issued_via TEXT')
    if(!deliveryColumns.has('delivery_route'))this.db.exec("ALTER TABLE deliveries ADD COLUMN delivery_route TEXT NOT NULL DEFAULT 'hook'")
    // Existing alpha.5 indexes have only (session,harness); preserve every row.
    const columns=new Set(this.db.prepare('PRAGMA table_info(session_origins)').all().map(c=>c.name))
    for (const [column,type] of [['external_id','TEXT'],['display_name','TEXT'],['name_source','TEXT'],['headless','INTEGER NOT NULL DEFAULT 0'],['headless_scanned','INTEGER NOT NULL DEFAULT 0'],['headless_scan_ms','INTEGER NOT NULL DEFAULT 0'],['headless_scan_version','INTEGER NOT NULL DEFAULT 0']]) if (!columns.has(column)) this.db.exec(`ALTER TABLE session_origins ADD COLUMN ${column} ${type}`)
    const sourceColumns=new Set(this.db.prepare('PRAGMA table_info(sources)').all().map(c=>c.name))
    if(!sourceColumns.has('updated_ms')){
      this.db.exec('ALTER TABLE sources ADD COLUMN updated_ms INTEGER')
      for(const row of this.db.prepare('SELECT session,path FROM sources').all()){let ms=null;try{ms=Math.round(statSync(row.path).mtimeMs)}catch{}this.db.prepare('UPDATE sources SET updated_ms=? WHERE session=?').run(ms,row.session)}
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS sources_recent ON sources(updated_ms IS NULL,updated_ms DESC,session)')
    for(const table of ['global_summary_settings','harness_summary_settings']){const names=new Set(this.db.prepare(`PRAGMA table_info(${table})`).all().map(c=>c.name));for(const column of ['api_provider','api_url'])if(!names.has(column))this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`)}
    if(!new Set(this.db.prepare('PRAGMA table_info(harness_summary_settings)').all().map(c=>c.name)).has('api_ref'))this.db.exec('ALTER TABLE harness_summary_settings ADD COLUMN api_ref TEXT')
    if(!new Set(this.db.prepare('PRAGMA table_info(harness_summary_settings)').all().map(c=>c.name)).has('api_fallbacks'))this.db.exec('ALTER TABLE harness_summary_settings ADD COLUMN api_fallbacks TEXT')
    // Custom API models are added once in Settings and picked per tool; each keeps its own key ('model:<id>').
    if(!this.db.prepare('PRAGMA table_info(summary_tuning)').all().some(c=>c.name==='target_tokens'))this.db.exec('ALTER TABLE summary_tuning ADD COLUMN target_tokens INTEGER')
    const hadModels=!!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='api_models'").get()
    this.db.exec('CREATE TABLE IF NOT EXISTS api_models(id TEXT PRIMARY KEY, provider TEXT, url TEXT, model TEXT NOT NULL, created_ms INTEGER NOT NULL)')
    {const names=new Set(this.db.prepare('PRAGMA table_info(api_models)').all().map(c=>c.name));for(const column of ['label','effort'])if(!names.has(column))this.db.exec(`ALTER TABLE api_models ADD COLUMN ${column} TEXT`)}
    if(!hadModels){
      // Earlier versions kept the endpoint on the global or a tool's setting; turn each into an added model.
      const adopt=(choice,scope)=>{
        let m=this.apiModels().find(y=>y.provider===choice.api_provider&&y.url===choice.api_url&&y.model===choice.model)
        if(!m){m={id:randomBytes(4).toString('hex'),provider:choice.api_provider,url:choice.api_url,model:choice.model};this.db.prepare('INSERT INTO api_models(id,provider,url,model,created_ms) VALUES(?,?,?,?,?)').run(m.id,m.provider,m.url,m.model,Date.now())}
        try{const key=readApiKey(this.dir,scope,m.url);if(key&&!readApiKey(this.dir,'model:'+m.id))saveApiKey(this.dir,'model:'+m.id,key,m.url)}catch{}
        return m.id
      }
      const g=this.globalSetting();if(g?.mode==='api'&&g.model)adopt(g,'global')
      for(const x of this.db.prepare("SELECT harness,mode,model,api_provider,api_url FROM harness_summary_settings WHERE mode='api' AND api_ref IS NULL").all())if(x.model)this.db.prepare('UPDATE harness_summary_settings SET api_ref=? WHERE harness=?').run(adopt(x,'harness:'+x.harness),x.harness)
    }
    // v1: background writing is "the conversation's own tool" ('cli'), no longer a chosen Claude or Codex CLI.
    // A model picked for one CLI moves to that tool's own setting; anywhere else it no longer applies.
    if(this.db.prepare('PRAGMA user_version').get().user_version<1){
      this.db.exec('BEGIN')
      const owner={cli:'claude-code','codex-cli':'codex'},g=this.globalSetting()
      if(owner[g?.mode]&&g.model)this.db.prepare("INSERT OR IGNORE INTO harness_summary_settings(harness,mode,model) VALUES(?,'cli',?)").run(owner[g.mode],g.model)
      this.db.exec("UPDATE global_summary_settings SET mode='cli',model=NULL WHERE mode IN ('cli','codex-cli')")
      for(const x of this.harnessSettings())if(owner[x.mode])this.db.prepare("UPDATE harness_summary_settings SET mode='cli',model=? WHERE harness=?").run(owner[x.mode]===x.harness?x.model:null,x.harness)
      this.db.exec('PRAGMA user_version=1');this.db.exec('COMMIT')
    }
    migrateSummaryModes(this.db)
    this.backfillHeadless()
    retryApiCredentialCleanup(this.db,this.dir)
    try{this.recoverAbandonedImports();this.cleanupDeletedFiles()}catch{}
  }
  close() { this.db.close() }
  classifyHeadless(session) {
    const first=this.db.prepare('SELECT start,end FROM events WHERE session=? AND ordinal=0').get(session)
    if(!first)return codexHeadlessStatus(this.source(session)?.path)
    if(first.end-first.start>4*1024*1024)return null
    try{return codexHeadlessRecord(this.exact(session,0))}catch{return null}
  }
  backfillHeadless(limit=64) {
    const rows=this.db.prepare("SELECT o.session FROM session_origins o JOIN sources s ON s.session=o.session WHERE o.harness='codex' AND (o.headless_scanned=0 OR o.headless_scan_version<2) ORDER BY o.headless_scan_ms,o.session LIMIT ?").all(limit)
    const update=this.db.prepare('UPDATE session_origins SET headless=?,headless_scanned=1,headless_scan_version=2 WHERE session=? AND (headless_scanned=0 OR headless_scan_version<2)')
    for(const row of rows){
      const classification=this.classifyHeadless(row.session)
      if(classification!==null)update.run(classification?1:0,row.session)
      else this.db.prepare('UPDATE session_origins SET headless_scanned=0,headless_scan_ms=? WHERE session=? AND (headless_scanned=0 OR headless_scan_version<2)').run(Date.now(),row.session)
    }
    return rows.length
  }
  latestSummaryRun(session) { return latestSummaryRun(this,session) }
  summaryRunHistory(session) { return summaryRunHistory(this,session) }
  recoverSummaryRuns(options) { return recoverSummaryRuns(this,options) }
  recordSummaryError(session, error) {
    // Only locally constructed protocol diagnostics are safe to persist. Other
    // exceptions can contain upstream bodies, source text or credentials.
    this.db.exec('CREATE TABLE IF NOT EXISTS summary_errors(session TEXT PRIMARY KEY,detail TEXT NOT NULL)')
    const detail = error.summaryDiagnostic === true ? error.message.slice(0, 500) : 'Summary generation failed; see the explicit summarize command for details'
    this.db.prepare('INSERT INTO summary_errors(session,detail) VALUES(?,?) ON CONFLICT(session) DO UPDATE SET detail=excluded.detail').run(session, detail)
  }
  summaryError(session) {
    const run=latestSummaryRun(this,session)
    if(run&&['queued','starting','running','done'].includes(run.state))return null
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='summary_errors'").get()) return null
    return this.db.prepare('SELECT detail FROM summary_errors WHERE session=?').get(session)?.detail || null
  }
  // Temporary pressure mark only closes source at a complete tool boundary.
  summaryFlush(session) { return this.db.prepare('SELECT ordinal FROM summary_flush WHERE session=? AND until_ms>?').get(session,Date.now())?.ordinal ?? null }
  setSummaryFlush(session,ordinal,duration=3600000) { if(Number.isSafeInteger(ordinal)&&ordinal>=0)this.db.prepare('INSERT INTO summary_flush(session,ordinal,until_ms) VALUES(?,?,?) ON CONFLICT(session) DO UPDATE SET ordinal=MAX(ordinal,excluded.ordinal),until_ms=excluded.until_ms').run(session,ordinal,Date.now()+duration) }
  summaryRetry(session,batchId,revision) {
    const row=this.db.prepare('SELECT * FROM summary_retries WHERE session=? AND batch_id=? AND revision=?').get(session,batchId,revision)
    return row && (row.attempts>=3 || row.until_ms>Date.now()) ? row : null
  }
  failSummaryBatch(session,batchId,revision) {
    const row=this.db.prepare('SELECT attempts FROM summary_retries WHERE session=? AND batch_id=? AND revision=?').get(session,batchId,revision)
    const attempts=(row?.attempts||0)+1,until=Date.now()+Math.min(3600000,300000*2**Math.min(attempts-1,4))
    this.db.prepare('INSERT INTO summary_retries VALUES(?,?,?,?,?) ON CONFLICT(session) DO UPDATE SET batch_id=excluded.batch_id,revision=excluded.revision,attempts=excluded.attempts,until_ms=excluded.until_ms').run(session,batchId,revision,attempts,until)
  }
  completeSummaryBatch(session,batchId,revision) {
    this.db.prepare('DELETE FROM summary_retries WHERE session=? AND batch_id=? AND revision=?').run(session,batchId,revision)
  }
  setStatus(session,status) {
    this.db.prepare('UPDATE sources SET status=? WHERE session=?').run(status,session)
    if (status === 'ok' && this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='summary_errors'").get()) this.db.prepare("UPDATE summary_errors SET detail='' WHERE session=?").run(session)
  }
  setSummaryMode(session,mode) {
    if (!['off','cli','api','main-fork'].includes(mode) || !this.source(session)) throw new Error('Invalid session summary mode')
    this.db.prepare('INSERT INTO summary_policies(session,mode) VALUES(?,?) ON CONFLICT(session) DO UPDATE SET mode=excluded.mode').run(session,mode)
  }
  summaryMode(session) { return this.db.prepare('SELECT mode FROM summary_policies WHERE session=?').get(session)?.mode || null }
  setPreference(session,mode,model=null) {
    if (!this.source(session) || !['auto','off','cli','codex-cli','api','main-fork'].includes(mode) || (model!==null && (typeof model!=='string' || !validModel(model)))) throw new Error('Invalid summary preference')
    this.db.prepare('INSERT INTO summary_preferences(session,mode,model) VALUES(?,?,?) ON CONFLICT(session) DO UPDATE SET mode=excluded.mode,model=excluded.model').run(session,mode,model)
    return this.preference(session)
  }
  preference(session) {return this.db.prepare('SELECT mode,model FROM summary_preferences WHERE session=?').get(session)||{mode:'auto',model:null}}
  // Legacy conversation preferences remain in SQLite for migration; routing ignores them.
  validateSetting(mode,model,apiProvider=null,apiURL=null,{allowForkModel=false}={}) {
    if (!['off','cli','api','main-fork'].includes(mode) || (model!==null && (typeof model!=='string' || !(mode==='api'?validApiModel(model):validModel(model))))) throw new Error('Invalid summary setting or model ID')
    if(mode==='api') {if(!model)throw new Error('Custom API requires an explicit model ID');return {api_provider:apiProvider,api_url:normalizeApiEndpoint(apiProvider,apiURL)}}
    if ((mode==='off'||mode==='main-fork'&&!allowForkModel) && model!==null) throw new Error('This summary mode does not use a model')
    return {api_provider:null,api_url:null}
  }
  // Granularity applies to batches planned from now on; saved nodes keep their original ranges.
  tuning() { return this.db.prepare('SELECT target_chars,target_tokens,batch_size,fanout FROM summary_tuning WHERE id=1').get() || {target_chars:80000,target_tokens:20000,batch_size:32,fanout:4} }
  setTuning({target_chars,target_tokens,batch_size=this.tuning().batch_size,fanout=this.tuning().fanout}) {
    const within=(n,lo,hi)=>Number.isSafeInteger(n)&&n>=lo&&n<=hi
    const tokenMode=target_tokens!=null
    if (!(tokenMode?within(target_tokens,2000,64000):within(target_chars,2000,48000)) || !within(batch_size,2,64) || !within(fanout,2,8)) throw new Error('Unsupported summary granularity')
    // Keep a character ceiling for old readers; current planners always use
    // target_tokens when present. Explicit old character settings remain valid.
    this.db.prepare('INSERT INTO summary_tuning(id,target_chars,target_tokens,batch_size,fanout) VALUES(1,?,?,?,?) ON CONFLICT(id) DO UPDATE SET target_chars=excluded.target_chars,target_tokens=excluded.target_tokens,batch_size=excluded.batch_size,fanout=excluded.fanout').run(tokenMode?target_tokens*4:target_chars,tokenMode?target_tokens:null,batch_size,fanout)
    return this.tuning()
  }
  // Where the host tool last compacted this conversation: records from this ordinal on were seen by the
  // AI after that compaction, so it can still summarize them from memory.
  // 接管压缩: off by default; window is the auto-compact window SuperLcm sets in Claude Code while on.
  // previous holds Claude Code's own values from before as JSON: {window, env} (older rows: the window alone).
  // 本工具后台写 inside Claude Code itself (hooks/compact-mod.js): while a session's own Claude Code writes its
  // summaries, the Stop hook does not start a separate `claude -p` for it.
  hostWriter(session) { return Boolean(this.db.prepare('SELECT 1 FROM host_writers WHERE session=? AND until_ms>?').get(session,Date.now())) }
  setHostWriter(session,on,duration=6*3600000) { if(on)this.db.prepare('INSERT INTO host_writers(session,until_ms) VALUES(?,?) ON CONFLICT(session) DO UPDATE SET until_ms=excluded.until_ms').run(session,Date.now()+duration); else this.db.prepare('DELETE FROM host_writers WHERE session=?').run(session) }
  // The same module on a Claude Code with $.model.fork writes main-fork summaries from the session's own cached
  // request. Each turn renews the mark, so a session without the module falls back to `claude --resume` soon.
  hostForker(session) { return Boolean(this.db.prepare('SELECT 1 FROM host_forkers WHERE session=? AND until_ms>?').get(session,Date.now())) }
  setHostForker(session,on,duration=900000) { if(on)this.db.prepare('INSERT INTO host_forkers(session,until_ms) VALUES(?,?) ON CONFLICT(session) DO UPDATE SET until_ms=excluded.until_ms').run(session,Date.now()+duration); else this.db.prepare('DELETE FROM host_forkers WHERE session=?').run(session) }
  takeover() { const r=this.db.prepare('SELECT enabled,window,previous,keep_tokens,compression_ratio FROM takeover_settings WHERE id=1').get(); return r?{enabled:Boolean(r.enabled),window:r.window,keep:r.keep_tokens,previous:r.previous,...(r.compression_ratio!=null?{ratio:r.compression_ratio}:{})}:{...takeoverDefaults,previous:null} }
  setTakeover({enabled,ratio=this.takeover().ratio??null,window=this.takeover().window,keep=this.takeover().keep,previous=this.takeover().previous}) {
    if (typeof enabled!=='boolean' || !Number.isSafeInteger(window) || window<takeoverLimits.window[0] || window>takeoverLimits.window[1] || !Number.isSafeInteger(keep) || keep<takeoverLimits.keep[0] || keep>takeoverLimits.keep[1]) throw new Error('Unsupported compaction takeover setting')
    if(ratio!==null&&(!Number.isFinite(ratio)||ratio<.11||ratio>.99))throw Error('压缩比例必须在 11% 到 99% 之间')
    this.db.prepare('INSERT INTO takeover_settings(id,enabled,window,previous,keep_tokens,compression_ratio) VALUES(1,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled,window=excluded.window,previous=excluded.previous,keep_tokens=excluded.keep_tokens,compression_ratio=excluded.compression_ratio').run(enabled?1:0,window,previous,keep,ratio)
    return this.takeover()
  }
  // The newest packet SuperLcm handed Claude Code for a conversation, so the SessionStart hook after the
  // compaction can tell the user it was ours and how much it freed. Taken (read and cleared) once.
  noteCompaction(session,{status,code,reason,through=-1,records=0,before=0,trigger='unknown',stage='first',pendingSegments=null,pending=pendingSegments,after=null,catchupMs=null,catchup_ms=catchupMs,coverage_lag=null}) {
    this.db.exec('CREATE TABLE IF NOT EXISTS compaction_diagnostics(session TEXT PRIMARY KEY,status TEXT NOT NULL,code TEXT NOT NULL,reason TEXT NOT NULL,at_ms INTEGER NOT NULL,through_record INTEGER NOT NULL,records INTEGER NOT NULL,before_tokens INTEGER NOT NULL,trigger TEXT NOT NULL)')
    this.db.exec('CREATE TABLE IF NOT EXISTS compaction_history(session TEXT NOT NULL,at_ms INTEGER NOT NULL,status TEXT NOT NULL,code TEXT NOT NULL,reason TEXT NOT NULL,stage TEXT NOT NULL,through_record INTEGER NOT NULL,records INTEGER NOT NULL,coverage_lag INTEGER NOT NULL,pending_segments INTEGER,before_tokens INTEGER NOT NULL,after_tokens INTEGER,catchup_ms INTEGER,trigger TEXT NOT NULL); CREATE INDEX IF NOT EXISTS compaction_history_session_at ON compaction_history(session,at_ms)')
    const at=Date.now(),safeTrigger=['auto','manual','precompute','cold','turn-end'].includes(trigger)?trigger:'unknown'
    const number=n=>Number.isFinite(n)&&n>=0?Math.round(n):null
    this.db.exec('SAVEPOINT compaction_note')
    try {
      this.db.prepare('INSERT INTO compaction_diagnostics VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(session) DO UPDATE SET status=excluded.status,code=excluded.code,reason=excluded.reason,at_ms=excluded.at_ms,through_record=excluded.through_record,records=excluded.records,before_tokens=excluded.before_tokens,trigger=excluded.trigger').run(session,status,code,reason,at,through,records,number(before)||0,safeTrigger)
      this.db.prepare('INSERT INTO compaction_history VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(session,at,status,code,reason,['first','inline','catchup','parent'].includes(stage)?stage:'first',through,records,number(coverage_lag)??Math.max(0,records-1-through),number(pending),number(before)||0,number(after),number(catchup_ms),safeTrigger)
      this.db.prepare('DELETE FROM compaction_history WHERE session=? AND rowid NOT IN (SELECT rowid FROM compaction_history WHERE session=? ORDER BY at_ms DESC,rowid DESC LIMIT 50)').run(session,session)
      this.db.exec('RELEASE compaction_note')
    } catch(error){this.db.exec('ROLLBACK TO compaction_note');this.db.exec('RELEASE compaction_note');throw error}
  }
  lastCompactionDiagnostic(session) {
    if(!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='compaction_diagnostics'").get())return null
    return this.db.prepare('SELECT status,code,reason,at_ms,through_record,records,before_tokens,trigger FROM compaction_diagnostics WHERE session=?').get(session)||null
  }
  compactionHistory(session,limit=50) {
    if(!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='compaction_history'").get())return []
    return this.db.prepare('SELECT at_ms,status,code,reason,stage,through_record,records,coverage_lag,coverage_lag AS lag_records,pending_segments,pending_segments AS pending,before_tokens,before_tokens AS before,after_tokens,after_tokens AS after,catchup_ms,trigger FROM compaction_history WHERE session=? ORDER BY at_ms DESC,rowid DESC LIMIT ?').all(session,bounded(limit,50,50))
  }
  compactionStats(session) {
    const recent=this.compactionHistory(session),total=recent.length,takeover=recent.filter(r=>r.status==='takeover').length,native=recent.filter(r=>r.status==='native').length
    return {total,takeover,native,rate:total?takeover/total:null,recent}
  }
  reducedSummaryCount(session) { return this.db.prepare("SELECT count(*) AS n FROM nodes WHERE session=? AND instr(summary,'[SuperLcm reduced navigation]')>0").get(session).n }
  // 缓存过期压缩 (src/summary-background.js): the last request outside the transcript that may have read the
  // main cache (a fork, another mod's keep-warm ping), and the main response a skipped compaction followed.
  #cacheTouches() { this.db.exec('CREATE TABLE IF NOT EXISTS cache_touches(session TEXT PRIMARY KEY,at_ms INTEGER NOT NULL DEFAULT 0,tried_ms INTEGER)') }
  noteCacheTouch(session,at) { if(!Number.isSafeInteger(at)||at<=0)return;this.#cacheTouches();this.db.prepare('INSERT INTO cache_touches(session,at_ms) VALUES(?,?) ON CONFLICT(session) DO UPDATE SET at_ms=MAX(at_ms,excluded.at_ms)').run(session,at) }
  noteColdTried(session,responseAt) { if(!Number.isSafeInteger(responseAt))return;this.#cacheTouches();this.db.prepare('INSERT INTO cache_touches(session,tried_ms) VALUES(?,?) ON CONFLICT(session) DO UPDATE SET tried_ms=excluded.tried_ms').run(session,responseAt) }
  cacheTouch(session) { this.#cacheTouches();const r=this.db.prepare('SELECT at_ms,tried_ms FROM cache_touches WHERE session=?').get(session);return r?{at:r.at_ms,tried:r.tried_ms}:null }
  noteTakeover(session,before,after) { this.db.prepare('INSERT INTO takeover_runs(session,at_ms,before,after) VALUES(?,?,?,?) ON CONFLICT(session) DO UPDATE SET at_ms=excluded.at_ms,before=excluded.before,after=excluded.after').run(session,Date.now(),Math.round(before)||0,Math.round(after)||0) }
  takeTakeover(session,maxAge=3600000) { const r=this.db.prepare('SELECT at_ms,before,after FROM takeover_runs WHERE session=?').get(session); this.db.prepare('DELETE FROM takeover_runs WHERE session=?').run(session); return r&&Date.now()-r.at_ms<=maxAge?{before:r.before,after:r.after}:null }
  markCompaction(session,ordinal=this.stats(session).records) { if(this.source(session))this.db.prepare('INSERT OR IGNORE INTO compactions(session,ordinal) VALUES(?,?)').run(session,ordinal) }
  lastCompaction(session) { return this.db.prepare('SELECT MAX(ordinal) AS o FROM compactions WHERE session=?').get(session)?.o ?? 0 }
  globalSetting() { return this.db.prepare('SELECT mode,model,api_provider,api_url FROM global_summary_settings WHERE id=1').get() || null }
  // A tool on an added API model reads that model's current endpoint, so editing it in Settings applies everywhere.
  static SETTING="SELECT h.harness,h.mode,CASE WHEN m.id IS NULL THEN h.model ELSE m.model END AS model,COALESCE(m.provider,h.api_provider) AS api_provider,COALESCE(m.url,h.api_url) AS api_url,h.api_ref,h.api_fallbacks,m.effort AS api_effort FROM harness_summary_settings h LEFT JOIN api_models m ON m.id=h.api_ref"
  harnessSetting(harness) {
    if(typeof harness!=='string'||!/^[a-z][a-z0-9-]{0,39}$/.test(harness))throw new Error('Invalid harness')
    const x=this.db.prepare(ClaudeStore.SETTING+' WHERE h.harness=?').get(harness);if(!x)return null
    const {harness:_,...rest}=this.normalizeHarnessSetting(x);return rest
  }
  normalizeHarnessSetting(row) {let ids;try{ids=JSON.parse(row.api_fallbacks)}catch{};return {...row,api_fallbacks:Array.isArray(ids)?[...new Set(ids.filter(id=>typeof id==='string'&&id!==row.api_ref&&this.apiModel(id)))]:[]}}
  apiModels() {return this.db.prepare('SELECT id,label,provider,url,model,effort FROM api_models ORDER BY created_ms,id').all()}
  apiModel(id) {return typeof id==='string'?this.db.prepare('SELECT id,label,provider,url,model,effort FROM api_models WHERE id=?').get(id)||null:null}
  // Checks a model entry without saving it; returns the normalized fields.
  checkApiModel({provider=null,url=null,model,label=null,effort=null}) {
    const api=this.validateSetting('api',model||null,provider,url)
    if(effort!==null&&!EFFORTS.includes(effort))throw new Error('Unknown reasoning effort')
    if(label!==null&&(typeof label!=='string'||label.length>60||/[\u0000-\u001f]/.test(label)))throw new Error('Name must be up to 60 characters')
    return {provider:api.api_provider,url:api.api_url,model,label:label?.trim()||null,effort}
  }
  saveApiModel({id=null,...fields}) {
    const m=this.checkApiModel(fields)
    if(id!==null&&!this.apiModel(id))throw new Error('Unknown API model')
    // The same model may be added again with another 思考程度.
    if(this.apiModels().some(y=>y.id!==id&&y.provider===m.provider&&y.url===m.url&&y.model===m.model&&y.effort===m.effort))throw new Error('This model is already added with the same reasoning effort')
    if(id)this.db.prepare('UPDATE api_models SET label=?,provider=?,url=?,model=?,effort=? WHERE id=?').run(m.label,m.provider,m.url,m.model,m.effort,id)
    else {
      const retired=this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='credential_retired_scopes'").get()?this.db.prepare('SELECT 1 FROM credential_retired_scopes WHERE scope=?'):null
      do{id=randomBytes(4).toString('hex')}while(this.apiModel(id)||retired?.get('model:'+id))
      this.db.prepare('INSERT INTO api_models(id,label,provider,url,model,effort,created_ms) VALUES(?,?,?,?,?,?,?)').run(id,m.label,m.provider,m.url,m.model,m.effort,Date.now())
    }
    return this.apiModel(id)
  }
  deleteApiModel(id) {
    const scope='model:'+id
    this.db.exec('BEGIN IMMEDIATE')
    try{
      if(!this.apiModel(id))throw new Error('Unknown API model')
      const users=this.db.prepare("SELECT harness FROM harness_summary_settings WHERE api_ref=? AND harness<>'hermes'").all(id).map(x=>x.harness)
      if(users.length)throw new Error('Still used by '+users.join(', ')+'; pick another method for it first')
      this.db.prepare("UPDATE harness_summary_settings SET api_ref=NULL WHERE harness='hermes' AND api_ref=?").run(id)
      for(const row of this.db.prepare('SELECT harness,api_fallbacks FROM harness_summary_settings').all()){let ids;try{ids=JSON.parse(row.api_fallbacks)}catch{};if(Array.isArray(ids)&&ids.includes(id)){ids=ids.filter(x=>x!==id);this.db.prepare('UPDATE harness_summary_settings SET api_fallbacks=? WHERE harness=?').run(ids.length?JSON.stringify(ids):null,row.harness)}}
      bindApiKey(this.db,scope,null)
      this.db.exec('CREATE TABLE IF NOT EXISTS credential_retired_scopes(scope TEXT PRIMARY KEY)')
      this.db.prepare('INSERT OR IGNORE INTO credential_retired_scopes VALUES(?)').run(scope)
      queueApiCredentialCleanup(this.db,scope)
      this.db.prepare('DELETE FROM api_models WHERE id=?').run(id)
      this.db.exec('COMMIT')
    }catch(error){if(this.db.isTransaction)this.db.exec('ROLLBACK');throw error}
    // A failed cleanup stays queued and is reported by the console; it must
    // not make the already committed model deletion appear to have failed.
    try{cleanupApiCredential(this.db,this.dir,scope)}catch{}
    return true
  }
  setGlobalSetting(mode,model=null,apiProvider=null,apiURL=null) {
    const api=this.validateSetting(mode,model,apiProvider,apiURL)
    this.db.prepare('INSERT INTO global_summary_settings(id,mode,model,api_provider,api_url) VALUES(1,?,?,?,?) ON CONFLICT(id) DO UPDATE SET mode=excluded.mode,model=excluded.model,api_provider=excluded.api_provider,api_url=excluded.api_url').run(mode,model,api.api_provider,api.api_url)
    return this.globalSetting()
  }
  setHarnessSetting(harness,mode,model=null,apiProvider=null,apiURL=null,apiRef=null) {
    if(harness==='hermes')throw Error('Unsupported harness')
    this.harnessSetting(harness)
    if(apiRef!==null){const m=this.apiModel(apiRef);if(mode!=='api'||!m)throw new Error('Unknown API model');[model,apiProvider,apiURL]=[m.model,m.provider,m.url]}
    const api=this.validateSetting(mode,model,apiProvider,apiURL,{allowForkModel:['pi','claude-code'].includes(harness)})
    this.db.prepare('INSERT INTO harness_summary_settings(harness,mode,model,api_provider,api_url,api_ref) VALUES(?,?,?,?,?,?) ON CONFLICT(harness) DO UPDATE SET mode=excluded.mode,model=excluded.model,api_provider=excluded.api_provider,api_url=excluded.api_url,api_ref=excluded.api_ref').run(harness,mode,model,api.api_provider,api.api_url,apiRef)
    return this.harnessSetting(harness)
  }
  setHarnessFallbacks(harness,ids) {
    const setting=this.harnessSetting(harness)
    if(!setting||setting.mode!=='api')throw new Error('Fallback models need a custom API model first')
    if(!Array.isArray(ids)||ids.length>5||ids.some(id=>typeof id!=='string'))throw new Error('Fallback models must be an array of up to 5 model IDs')
    if(ids.some(id=>!this.apiModel(id)))throw new Error('Unknown API model')
    ids=[...new Set(ids)].filter(id=>id!==setting.api_ref)
    this.db.prepare('UPDATE harness_summary_settings SET api_fallbacks=? WHERE harness=?').run(ids.length?JSON.stringify(ids):null,harness)
    return this.harnessSetting(harness)
  }
  // Where a tool's API key lives: its added model's, else (older settings) its own.
  harnessKeyScope(harness,setting=this.harnessSetting(harness)) {return setting?.api_ref?'model:'+setting.api_ref:'harness:'+harness}
  clearHarnessSetting(harness) {this.harnessSetting(harness);this.db.prepare('DELETE FROM harness_summary_settings WHERE harness=?').run(harness);return null}
  harnessSettings() {return this.db.prepare(ClaudeStore.SETTING+' ORDER BY h.harness').all().map(row=>this.normalizeHarnessSetting(row))}
  integrationEnabled(harness) { return harness!=='hermes' && this.db.prepare('SELECT enabled FROM integrations WHERE harness=?').get(harness)?.enabled !== 0 }
  setIntegrationEnabled(harness, enabled) {
    if(harness==='hermes'&&enabled)throw Error('Unsupported harness')
    this.db.prepare('INSERT INTO integrations VALUES(?,?,1) ON CONFLICT(harness) DO UPDATE SET enabled=excluded.enabled,revision=integrations.revision+1').run(harness,enabled?1:0)
    if(!enabled) {
      this.db.prepare('UPDATE host_writers SET until_ms=0 WHERE session IN (SELECT session FROM session_origins WHERE harness=?)').run(harness)
      this.db.prepare('UPDATE host_forkers SET until_ms=0 WHERE session IN (SELECT session FROM session_origins WHERE harness=?)').run(harness)
      this.db.prepare("UPDATE leases SET until_ms=0 WHERE owner='host' AND session IN (SELECT session FROM session_origins WHERE harness=?)").run(harness)
    }
  }
  integrationRevision(harness) { return this.db.prepare('SELECT enabled,revision FROM integrations WHERE harness=?').get(harness) || {enabled:1,revision:0} }
  effectiveSetting(session,env=process.env) {
    if(!this.source(session))throw new Error('Unknown session')
    const harness=this.db.prepare('SELECT harness FROM session_origins WHERE session=?').get(session)?.harness||'legacy'
    if(legacyDshSource(this.db,session))return {mode:'off',model:null,scope:'historical-originals',harness}
    if(!this.integrationEnabled(harness))return {mode:'off',model:null,scope:'disconnected',harness}
    const specific=harness!=='legacy'?this.harnessSetting(harness):null
    const choice=specific||this.globalSetting()
    const r=choice ? {...choice,scope:specific?'harness':'global',harness} : {mode:summaryMode(env),model:null,api_provider:null,api_url:null,scope:'environment',harness}
    // A model belongs to one tool's CLI, so only a tool's own setting (or the environment) names one.
    if(r.mode==='agent')r.mode='main-fork'
    if(r.mode==='codex-cli')r.mode='cli'
    if(r.mode==='cli'&&r.scope==='global')r.model=null
    if(harness==='dsh'&&!['api','off','main-fork'].includes(r.mode))return {...r,mode:'off',model:null,scope:'needs-api'}
    return r
  }
  apiCredential(session,env=process.env) {
    const chosen=this.effectiveSetting(session,env)
    if(chosen.mode!=='api')return null
    const scope=chosen.scope==='harness'?this.harnessKeyScope(chosen.harness,chosen):'global'
    // '' = no key needed (a local gateway); null = not configured.
    return readApiKey(this.dir,scope,chosen.api_url||undefined) || (!chosen.api_url && !chosen.api_provider ? env.SUPERLCM_ANTHROPIC_API_KEY||null : null) || (loopbackEndpoint(chosen.api_url) ? '' : null)
  }
  apiFallbacks(session,env=process.env) {
    const setting=this.effectiveSetting(session,env)
    if(setting.mode!=='api'||setting.scope!=='harness')return []
    return setting.api_fallbacks.flatMap(id=>{const m=this.apiModel(id);if(!m)return [];const key=readApiKey(this.dir,'model:'+id,m.url||undefined)||(loopbackEndpoint(m.url)?'':null);return key===null?[]:[{id,model:m.model,apiProvider:m.provider||'anthropic',apiURL:m.url,effort:m.effort||null,apiKey:key}]})
  }
  // A saved custom API (this conversation's tool first, then global) usable for a one-off catch-up in any mode.
  apiConfig(session,env=process.env) {
    if(!this.source(session))throw new Error('Unknown session')
    const harness=this.db.prepare('SELECT harness FROM session_origins WHERE session=?').get(session)?.harness||'legacy'
    if(harness==='hermes')return null
    const own=harness!=='legacy'?this.harnessSetting(harness):null
    for (const [scope,choice] of [[this.harnessKeyScope(harness,own),own],['global',this.globalSetting()]]) {
      if (choice?.mode!=='api') continue
      const apiKey=readApiKey(this.dir,scope,choice.api_url||undefined) || (scope==='global' && !choice.api_url && !choice.api_provider ? env.SUPERLCM_ANTHROPIC_API_KEY||null : null) || (loopbackEndpoint(choice.api_url) ? '' : null)
      if (apiKey!==null) return {model:choice.model,api_provider:choice.api_provider,api_url:choice.api_url,effort:choice.api_effort||null,apiKey}
    }
    return null
  }
  hasApiCredential(scope){return Boolean(readApiKey(this.dir,scope))}
  markClient(client,kind='mcp') {if(typeof client!=='string'||!client.trim()||client.length>100)return;this.db.prepare("INSERT INTO client_seen(client,seen_at,kind) VALUES(?,datetime('now'),?) ON CONFLICT(client,kind) DO UPDATE SET seen_at=excluded.seen_at").run(client,kind)}
  clients() {return this.db.prepare('SELECT client,seen_at,kind FROM client_seen ORDER BY seen_at DESC LIMIT 30').all()}
  setOrigin(session,harness) {
    if (typeof harness !== 'string' || !/^[a-z][a-z0-9-]{0,39}$/.test(harness) || !this.source(session)) throw new Error('Invalid session harness or unknown session')
    const prior=this.db.prepare('SELECT harness FROM session_origins WHERE session=?').get(session)?.harness
    if (prior && prior!==harness) throw new Error('Session already belongs to a different harness; choose a new session ID')
    this.db.prepare('INSERT OR IGNORE INTO session_origins(session,harness) VALUES(?,?)').run(session,harness)
  }
  setMetadata(session,{harness,externalId,name,nameSource='derived',headless}) {
    if(headless===undefined&&harness==='codex'){const classification=this.classifyHeadless(session);if(classification!==null)headless=classification}
    if (typeof externalId!=='string' || !externalId || externalId.length>200) throw new Error('Invalid source conversation ID')
    this.setOrigin(session,harness)
    const old=this.db.prepare('SELECT external_id,display_name,name_source FROM session_origins WHERE session=?').get(session)
    if (old.external_id && old.external_id!==externalId) throw new Error('Source conversation ID changed; use a distinct session ID')
    const rawName=typeof name==='string' ? name : this.eventRows(session).find(e=>e.preview.startsWith('user:'))?.preview.replace(/^user:\s*/,'')
    const title=typeof rawName==='string' ? rawName.replace(/\s+/g,' ').trim().slice(0,160) : ''
    if (title && !['derived','native','manual'].includes(nameSource)) throw new Error('Invalid name provenance')
    const priority={derived:1,native:2,manual:3}
    const replace=title && (!old.display_name || priority[nameSource]>=priority[old.name_source||'derived'])
    this.db.prepare('UPDATE session_origins SET external_id=COALESCE(external_id,?),display_name=?,name_source=? WHERE session=?').run(externalId,replace ? title : old.display_name,replace ? nameSource : old.name_source,session)
    if(headless!==undefined){if(typeof headless!=='boolean')throw Error('Invalid headless classification');this.db.prepare('UPDATE session_origins SET headless=?,headless_scanned=1,headless_scan_version=2 WHERE session=?').run(headless?1:0,session)}
  }
  nativeClaudeTitle(session) {
    const sidecar=claudeSidecarTitle(session,this.source(session)?.path)
    if(sidecar)return sidecar
    const rows=this.db.prepare("SELECT preview FROM events WHERE session=? AND (preview GLOB 'custom-title: *' OR preview GLOB 'ai-title: *') ORDER BY ordinal DESC").all(session)
    const ai=rows.find(e=>e.preview.startsWith('custom-title: '))||rows.find(e=>e.preview.startsWith('ai-title: '))
    return ai?.preview.replace(/^(custom-title|ai-title):\s*/,'').trim() || null
  }
  nameSession(session,name) {
    const origin=this.metadata(session)
    if (typeof name!=='string' || !name.trim() || name.length>160) throw new Error('Name must be 1–160 characters')
    this.setMetadata(session,{harness:origin.harness,externalId:origin.conversation_id,name,nameSource:'manual'})
    return this.metadata(session)
  }
  metadata(session) {
    if (!this.source(session)) throw new Error('Unknown session')
    const row=this.db.prepare('SELECT harness,external_id,display_name,name_source,headless FROM session_origins WHERE session=?').get(session)
    const first=row?.display_name&&row.name_source?null:this.db.prepare("SELECT preview FROM events WHERE session=? AND preview<>'' ORDER BY ordinal LIMIT 1").get(session)?.preview
    return {session,headless:Boolean(row?.headless),...(legacyDshSource(this.db,session)?{historical_archive:legacyDshSource(this.db,session)}:{}),code:shortCode(session),harness:row?.harness||'legacy',conversation_id:row?.external_id||session,name:row?.display_name||derivedName(first)||session,name_source:row?.name_source||(first?'derived':'id')}
  }
  sources() { return this.listSessions(2147483647,0).sessions }
  listSessions(limit=20,offset=0,harness,view='all',excludeRetired=false) {
    this.backfillHeadless()
    if(!['all','attention','headless'].includes(view))throw Error('Invalid conversation view')
    const scope=view==='headless'?"COALESCE(o.headless,0)=1":view==='attention'?"COALESCE(o.headless,0)=0 AND s.status IN ('summary_error','summary_unconfigured') AND NOT EXISTS(SELECT 1 FROM summary_runs r WHERE r.session=s.session AND r.state IN ('queued','starting','running'))":null
    const clauses=[...(excludeRetired?["COALESCE(o.harness,'legacy')<>'hermes'"]:[]),...(harness?["COALESCE(o.harness,'legacy')=?"]:[]),...(scope?[scope]:[])]
    const where=clauses.length?' WHERE '+clauses.join(' AND '):''
    const params=harness ? [harness] : []
    const total=this.db.prepare('SELECT COUNT(*) AS n FROM sources s LEFT JOIN session_origins o ON s.session=o.session'+where).get(...params).n
    const visible = dshVisibleNodes(this.db)
    const select="SELECT s.session,s.kind,s.offset,s.status,s.updated_ms,COALESCE(o.harness,'legacy') AS harness,COALESCE(o.headless,0) AS headless,o.external_id AS conversation_id,o.display_name AS name,o.name_source,(SELECT COUNT(*) FROM nodes n WHERE n.session=s.session AND "+visible+") AS summary_count,COALESCE((SELECT records FROM session_event_counts e WHERE e.session=s.session),0) AS records,(SELECT COALESCE(MAX(n.last)+1,0) FROM nodes n WHERE n.session=s.session AND "+visible+") AS summarized_to,(SELECT COALESCE(MAX(n.level)+1,0) FROM nodes n WHERE n.session=s.session AND "+visible+") AS levels,CASE WHEN COALESCE(o.display_name,'')<>'' AND COALESCE(o.name_source,'')<>'' THEN NULL ELSE (SELECT substr(e.preview,1,160) FROM events e WHERE e.session=s.session AND e.preview<>'' ORDER BY e.ordinal LIMIT 1) END AS first_message FROM page p JOIN sources s ON p.session=s.session LEFT JOIN session_origins o ON s.session=o.session"
    const page="WITH page AS MATERIALIZED (SELECT s.session FROM sources s LEFT JOIN session_origins o ON s.session=o.session"+where+' ORDER BY s.updated_ms IS NULL,s.updated_ms DESC,s.session LIMIT ? OFFSET ?) '
    const sessions=this.db.prepare(page+select+' ORDER BY s.updated_ms IS NULL,s.updated_ms DESC,s.session').all(...params,limit,offset).map(row=>{const setting=this.effectiveSetting(row.session);return {...row,...(row.harness==='dsh'?dshCoverage(this,row.session,row.records):{}),code:shortCode(row.session),summary_mode:setting.scope==='compaction-plugin'?'compaction-plugin':setting.mode,summary_model:setting.model,conversation_id:row.conversation_id||row.session,name:row.name||derivedName(row.first_message)||row.session,name_source:row.name_source||(row.first_message?'derived':'id')}})
    return {sessions,total,next_offset:offset+sessions.length<total ? offset+sessions.length : null}
  }
  resolveSession(query,harness) {
    if (typeof query!=='string' || !query.trim() || query.length>200) throw new Error('Provide a conversation name or ID of 1–200 characters')
    if (harness!==undefined && (typeof harness!=='string' || !/^[a-z][a-z0-9-]{0,39}$/.test(harness))) throw new Error('Invalid harness filter')
    const ids=this.db.prepare("SELECT s.session FROM sources s LEFT JOIN session_origins o ON s.session=o.session WHERE (s.session=? OR o.external_id=? OR o.display_name=? COLLATE NOCASE)"+(harness ? " AND COALESCE(o.harness,'legacy')=?" : '')+' ORDER BY s.session LIMIT 21').all(query,query,query,...(harness?[harness]:[]))
    return {query,matches:ids.slice(0,20).map(row=>this.metadata(row.session)),ambiguous:ids.length>1,truncated:ids.length>20}
  }
  // Accepts #code, code, internal/source ID or name. Exact identity wins over partial names.
  resolve(query) {
    if (typeof query!=='string' || !query.trim() || query.length>200) throw new Error('Provide a conversation code, ID or name')
    const q=query.trim().replace(/^#/,'')
    const all=this.db.prepare('SELECT s.session,o.external_id,o.display_name FROM sources s LEFT JOIN session_origins o ON s.session=o.session').all()
    const exact=all.filter(r=>shortCode(r.session)===q.toLowerCase()||r.session===q||r.external_id===q||(r.display_name||'').toLowerCase()===q.toLowerCase())
    const rows=exact.length?exact:all.filter(r=>(r.display_name||this.metadata(r.session).name).toLowerCase().includes(q.toLowerCase()))
    return rows.slice(0,20).map(r=>this.metadata(r.session))
  }
  resolveOne(query) {
    const matches=this.resolve(query)
    if(matches.length===1) return matches[0].session
    if(!matches.length) throw new Error(`No conversation matches "${query}". Use lcm_find to list conversations.`)
    throw new Error(`"${query}" matches ${matches.length} conversations: `+matches.slice(0,8).map(m=>`#${m.code} ${m.name} (${m.harness})`).join('; ')+'. Retry with a #code.')
  }
  stats(session) {
    const visible=dshVisibleNodes(this.db)
    const stats=this.db.prepare('SELECT COALESCE((SELECT records FROM session_event_counts WHERE session=?),0) AS records,(SELECT COALESCE(MAX(n.last)+1,0) FROM nodes n WHERE n.session=? AND '+visible+') AS summarized_to,(SELECT COUNT(*) FROM nodes n WHERE n.session=? AND '+visible+') AS summary_count,(SELECT COALESCE(MAX(n.level)+1,0) FROM nodes n WHERE n.session=? AND '+visible+') AS levels,(SELECT updated_ms FROM sources WHERE session=?) AS updated_ms').get(session,session,session,session,session)
    return this.db.prepare('SELECT harness FROM session_origins WHERE session=?').get(session)?.harness==='dsh'?{...stats,...dshCoverage(this,session,stats.records)}:stats
  }
  // Roots of the summary forest in time order: the shortest outline that covers everything summarized.
  roots(session) {
    const nodes=this.db.prepare('SELECT n.id,n.level,n.first,n.last,n.children,n.summary FROM nodes n WHERE n.session=? AND '+dshVisibleNodes(this.db)+' ORDER BY n.first,n.level DESC').all(session)
    const owned=new Set(nodes.flatMap(n=>JSON.parse(n.children)))
    return nodes.filter(n=>!owned.has(n.id)).map(n=>dshNodeSources(this.db,session,{...n,children:JSON.parse(n.children),directSources:claudeDirectSources(this,session,n)}))
  }
  outline(session, nodeId) {
    const source=this.metadata(session), stats=this.stats(session)
    const tail=stats.coverage==='selected-records'?stats.latest_tail:stats.summarized_to<stats.records?{from:stats.summarized_to,to:stats.records-1}:null
    const variants=!!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='fork_parent_variants'").get()
    if(!nodeId) {
      const alternate_summaries=variants?this.db.prepare('SELECT n.id,n.level,n.first,n.last,substr(v.summary,1,400) AS preview FROM fork_parent_variants v JOIN nodes n ON n.session=v.session AND n.id=v.id WHERE v.session=? ORDER BY n.first,n.level DESC').all(session):[]
      return {source,...stats,nodes:this.roots(session),unsummarized:tail,...(alternate_summaries.length?{alternate_summaries}:{})}
    }
    const node=this.node(session,nodeId)
    if(!node) throw new Error('Unknown summary node')
    const children=JSON.parse(node.children)
    const directSources=claudeDirectSources(this,session,node)
    const variant=variants?this.db.prepare('SELECT summary FROM fork_parent_variants WHERE session=? AND id=?').get(session,nodeId)?.summary:null
    const described=dshNodeSources(this.db,session,{...node,children,directSources,...(variant?{model_variant:variant}:{})})
    if(children.length) return {source,node:described,directSources,nodes:children.map(id=>this.node(session,id)).filter(Boolean).map(n=>dshNodeSources(this.db,session,{...n,children:JSON.parse(n.children),directSources:claudeDirectSources(this,session,n)}))}
    const selected=described.source_records?new Set(described.source_records):null
    const events=this.db.prepare("SELECT ordinal,substr(preview,1,400) AS preview FROM events WHERE session=? AND ordinal BETWEEN ? AND ? AND preview<>'' ORDER BY ordinal").all(session,node.first,node.last).filter(e=>!selected||selected.has(e.ordinal))
    return {source,node:described,directSources,events}
  }
  // Exact raw events by ordinal range, verified against the original file.
  readRange(session, from, to=from, charOffset=0, maxChars=12000) {
    if (!Number.isSafeInteger(from) || from<0 || !Number.isSafeInteger(to) || to<from) throw new Error('Invalid ordinal range')
    if (!Number.isSafeInteger(charOffset) || charOffset<0) throw new Error('Invalid character offset')
    const records=this.stats(session).records
    if (from>=records) throw new Error(`Ordinal ${from} is past the last record (${records-1})`)
    const last=Math.min(to,records-1), cap=bounded(maxChars,12000,50000), chunks=[]
    let left=cap
    for (let i=from;i<=last&&left;i++) {
      const raw=this.exact(session,i), start=i===from?charOffset:0
      if (start>raw.length) throw new Error('Offset past end of event')
      const content=raw.slice(start,start+left)
      chunks.push({ordinal:i,charOffset:start,content});left-=content.length
      if (start+content.length<raw.length) return {source:this.metadata(session),chunks,next:{ordinal:i,charOffset:start+content.length}}
    }
    const end=chunks.at(-1)?.ordinal
    return {source:this.metadata(session),chunks,next:end!==undefined&&end<last?{ordinal:end+1,charOffset:0}:null}
  }
  // Readable previews for the console; exact bytes stay behind readRange.
  eventPreviews(session, from, to) {
    if (!Number.isSafeInteger(from) || from<0 || !Number.isSafeInteger(to) || to<from) throw new Error('Invalid record range')
    return this.db.prepare('SELECT ordinal,preview FROM events WHERE session=? AND ordinal BETWEEN ? AND ? ORDER BY ordinal LIMIT 400').all(session,from,Math.min(to,from+399))
  }
  bands(session) {
    const firstLevel=this.db.prepare('SELECT harness FROM session_origins WHERE session=?').get(session)?.harness==='dsh'?0:1
    return this.db.prepare('SELECT n.id,n.level,n.first,n.last,n.children FROM nodes n WHERE n.session=? AND n.level>=? AND '+dshVisibleNodes(this.db)+' ORDER BY n.level DESC,n.first').all(session,firstLevel).map(node=>dshNodeSources(this.db,session,{...node,children:JSON.parse(node.children)}))
  }
  harnessGroups(excludeRetired=false) { return this.db.prepare("SELECT COALESCE(o.harness,'legacy') AS harness,COUNT(*) AS n FROM sources s LEFT JOIN session_origins o ON o.session=s.session"+(excludeRetired?" WHERE COALESCE(o.harness,'legacy')<>'hermes'":'')+" GROUP BY 1 ORDER BY 2 DESC").all() }
  summarizing(session) { return Boolean(this.db.prepare('SELECT 1 FROM leases WHERE session=? AND until_ms>?').get(session,Date.now())) }
  // Most recent visible messages, oldest first, within a character budget.
  recent(session, maxChars=6000) {
    const out=[];let left=maxChars
    for (const e of this.db.prepare("SELECT ordinal,preview FROM events WHERE session=? AND preview<>'' AND preview NOT LIKE 'custom-title:%' AND preview NOT LIKE 'ai-title:%' ORDER BY ordinal DESC LIMIT 200").iterate(session)) {
      const text=e.preview.length>1500?e.preview.slice(0,1500)+' …[truncated; lcm_read for full text]':e.preview
      if (text.length>left && out.length) break
      out.unshift({ordinal:e.ordinal,text});left-=text.length
      if (left<=0) break
    }
    return out
  }
  // Substring search (works for CJK) across one or all conversations.
  find(query, {session, harness, limit=20,excludeRetired=false,cursor}={}) {
    const cap=bounded(limit,20,50)
    if (query===undefined || query==='') {
      const list=this.listSessions(cap,0,harness,'all',excludeRetired)
      return {conversations:list.sessions.map(({session,code,harness,name,records,summary_count,updated_ms})=>({session,code,harness,name,records,summary_count,updated_ms})),total:list.total}
    }
    if (typeof query!=='string' || query.length>200) throw new Error('Query must be 1–200 characters')
    const like='%'+query.trim().replace(/[\\%_]/g,m=>'\\'+m)+'%'
    const scope=(session?' AND x.session=?':harness?" AND x.session IN (SELECT session FROM session_origins WHERE harness=?)":'')+(excludeRetired?" AND x.session NOT IN (SELECT session FROM session_origins WHERE harness='hermes')":'')
    const args=session?[session]:harness?[harness]:[]
    const conversations=session?[]:this.resolve(query).filter(m=>(!harness||m.harness===harness)&&(!excludeRetired||m.harness!=='hermes')).slice(0,10)
    const hasVariants=!!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='fork_parent_variants'").get()
    const summaries=(hasVariants
      ? this.db.prepare(`SELECT x.session,x.id,x.level,x.first,x.last,CASE WHEN x.summary LIKE ? ESCAPE '\\' AND ${dshVisibleNodes(this.db,'x',{history:true})} THEN x.summary ELSE v.summary END AS summary FROM nodes x LEFT JOIN fork_parent_variants v ON v.session=x.session AND v.id=x.id WHERE ((x.summary LIKE ? ESCAPE '\\' AND ${dshVisibleNodes(this.db,'x',{history:true})}) OR v.summary LIKE ? ESCAPE '\\')${scope} ORDER BY x.level DESC,x.first DESC LIMIT ?`).all(like,like,like,...args,cap)
      : this.db.prepare(`SELECT x.session,x.id,x.level,x.first,x.last,x.summary FROM nodes x WHERE x.summary LIKE ? ESCAPE '\\' AND ${dshVisibleNodes(this.db,'x',{history:true})}${scope} ORDER BY x.level DESC,x.first DESC LIMIT ?`).all(like,...args,cap)
    ).map(r=>({...r,conversation:this.metadata(r.session)}))
    const originals=this.searchOriginals(query,{scope,args,cap,cursor})
    return {query,conversations,summaries,...originals}
  }
  searchOriginals(query,{scope='',args=[],cap=20,cursor}={}) {
    if(cursor!==undefined&&(!Number.isSafeInteger(cursor)||cursor<=0))throw Error('Invalid original search cursor')
    const rows=this.db.prepare(`SELECT x.rowid AS search_id,x.session,x.ordinal,x.start,x.end,x.digest FROM events x WHERE 1=1${scope}${cursor?' AND x.rowid<?':''} ORDER BY x.rowid DESC LIMIT 2001`).all(...args,...(cursor?[cursor]:[]))
    const needle=query.trim().toLowerCase(),events=[],errors=[];let bytes=0,visited=0,next=null
    const sessionCache=new Map()
    const getSession=session=>{
      let entry=sessionCache.get(session)
      if(entry!==undefined)return entry
      const src=this.source(session)
      if(!src){entry={error:'Unknown source event'};sessionCache.set(session,entry);return entry}
      const copies=this.#originals(session)
      if(!copies.length){entry={error:'Original transcript is missing and no archived copy exists'};sessionCache.set(session,entry);return entry}
      entry={src,files:copies.map(path=>({path})),meta:null}
      sessionCache.set(session,entry)
      return entry
    }
    try{
      for(const row of rows){
        if(visited>=2000||bytes>=64*1024*1024||events.length>=cap){next=row.search_id+1;break}
        visited++
        try{
          const s=getSession(row.session)
          if(s.error)throw new Error(s.error)
          let actual=null
          for(const file of s.files){
            if(file.fd===undefined){file.fd=openSync(file.path,'r');file.size=fstatSync(file.fd).size}
            actual=this.#readRange(file.fd,row.start,row.end,file.size)
            if(actual?.digest===row.digest)break
            actual=null
          }
          if(!actual)throw new Error('Raw transcript changed: exact expansion refused')
          const raw=actual.raw.toString('utf8');bytes+=actual.raw.length
          const text=summarySource(raw,s.src.kind)+'\n'+raw,index=text.toLowerCase().indexOf(needle)
          if(index>=0){
            if(!s.meta)s.meta=this.metadata(row.session)
            events.push({session:row.session,ordinal:row.ordinal,snippet:text.slice(Math.max(0,index-120),index+240),conversation:s.meta})
          }
        }catch(error){errors.push({session:row.session,ordinal:row.ordinal,error:String(error.message).slice(0,150)})}
      }
    }finally{
      for(const s of sessionCache.values())for(const f of s.files||[])if(f.fd!==undefined)try{closeSync(f.fd)}catch{}
    }
    return {events,search_complete:next===null&&!errors.length,next_cursor:next,...(errors.length?{search_errors:errors}:{}),searched_records:visited}
  }
  summaries(session, limit=10, offset=0) {
    const source=this.metadata(session)
    if (!Number.isSafeInteger(limit) || limit<1 || limit>50 || !Number.isSafeInteger(offset) || offset<0) throw new Error('Invalid summary page; limit must be 1–50 and offset nonnegative')
    const total=this.db.prepare('SELECT COUNT(*) AS n FROM nodes n WHERE n.session=? AND '+dshVisibleNodes(this.db)).get(session).n
    const rows=this.db.prepare('SELECT n.id,n.level,n.first,n.last,n.children,n.summary,n.model FROM nodes n WHERE n.session=? AND '+dshVisibleNodes(this.db)+' ORDER BY n.level DESC,n.first ASC,n.id ASC LIMIT ? OFFSET ?').all(session,limit,offset).map(row=>({...row,children:JSON.parse(row.children)}))
    return {session,source,total,nodes:rows,next_offset:offset+rows.length<total ? offset+rows.length : null}
  }
  source(session) { return this.db.prepare('SELECT * FROM sources WHERE session=?').get(session) }
  #verifySource(session, path, kind) {
    if (!session || typeof session !== 'string' || session.length > 200 || !/^[\w.-]+$/.test(session)) throw new Error('Invalid session id')
    const file = realpathSync(path)
    if (!statSync(file).isFile()) throw new Error('Source is not a regular file')
    const prior = this.source(session)
    if (prior && (prior.path !== file || prior.kind !== kind)) {
      if (prior.kind !== kind || !this.#continuesSource(session,prior.offset,file)) throw new Error('Session already bound to a different source; use a distinct session id')
      this.db.prepare('UPDATE sources SET path=? WHERE session=?').run(file,session)
    }
    this.db.prepare('INSERT OR IGNORE INTO sources(session,path,kind) VALUES(?,?,?)').run(session, file, kind)
    return file
  }
  // Hosts may move a transcript between workspaces. Only follow a move when
  // every indexed byte still agrees with both the private archive and its digest.
  // This runs once per path change, under the ingest transaction, never per append.
  #continuesSource(session,offset,file) {
    if (offset === 0) return !this.db.prepare('SELECT 1 FROM events WHERE session=? LIMIT 1').get(session)
    const archive=this.archivePath(session)
    if (!existsSync(archive)) return false
    const archived=openSync(archive,'r')
    try {
      const source=openSync(file,'r')
      try {
        const archiveSize=fstatSync(archived).size,sourceSize=fstatSync(source).size
        if (archiveSize < offset || sourceSize < offset) return false
        let through=0
        for (const row of this.db.prepare('SELECT start,end,digest FROM events WHERE session=? ORDER BY ordinal').iterate(session)) {
          if (row.start !== through || row.end > offset) return false
          const a=this.#readRange(archived,row.start,row.end,archiveSize),b=this.#readRange(source,row.start,row.end,sourceSize)
          if (!a || !b || a.digest !== row.digest || !a.raw.equals(b.raw)) return false
          through=row.end
        }
        return through === offset
      } finally { closeSync(source) }
    } finally { closeSync(archived) }
  }
  ingest(session, path, kind = 'jsonl', {automatic = false, origin = null, inTransaction = false} = {}) {
    // Serialize the cursor snapshot, archive copy and indexing across processes.
    // Commit completed records even if a later malformed/oversized row fails,
    // preserving the established incremental recovery and status behavior.
    const owned=!inTransaction
    if(owned)this.db.exec('BEGIN IMMEDIATE')
    else if(!this.db.isTransaction)throw Error('Ingest requires an active transaction')
    const wasDeleted=this.isDeleted(session)
    try {
      if(automatic&&wasDeleted){if(owned)this.db.exec('COMMIT');return {session,skipped:'deleted'}}
      const result=this.#ingestLocked(session,path,kind)
      if(wasDeleted&&!result.added&&!result.offset)throw Error('Re-import has no complete records; the conversation remains deleted')
      // The origin and source appear atomically, so deletion can always find
      // the corresponding host rows even during the first DSH capture.
      if(origin){
        if(typeof origin.externalId!=='string'||!origin.externalId||origin.externalId.length>200)throw Error('Invalid source conversation ID')
        this.setOrigin(session,origin.harness)
        const previous=this.db.prepare('SELECT external_id FROM session_origins WHERE session=?').get(session)?.external_id
        if(previous&&previous!==origin.externalId)throw Error('Source conversation ID changed; use a distinct session ID')
        this.db.prepare('UPDATE session_origins SET external_id=COALESCE(external_id,?) WHERE session=?').run(origin.externalId,session)
      }
      if(owned)this.db.exec('COMMIT');return result
    } catch(error) {
      if(!owned)throw error
      if(this.db.isTransaction){
        try{this.db.exec(wasDeleted||origin?'ROLLBACK':'COMMIT')}
        catch(commitError){try{this.db.exec('ROLLBACK')}catch{};throw commitError}
      }
      if(wasDeleted)try{
        this.db.exec('BEGIN IMMEDIATE')
        if(this.isDeleted(session)&&!this.source(session)){
          const queue=this.db.prepare('INSERT OR IGNORE INTO deleted_session_files(session,path) VALUES(?,?)')
          queue.run(session,this.archivePath(session))
          if(origin?.harness==='dsh'){
            let source;try{source=realpathSync(path)}catch{}
            if(source&&inside(join(this.realDir,'dsh'),source))queue.run(session,source)
            for(const table of ['dsh_mirrors','dsh_event_digests','dsh_activity','dsh_legacy_sources'])
              if(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))this.db.prepare(`DELETE FROM ${table} WHERE session=?`).run(session)
          }
        }
        this.db.exec('COMMIT');this.cleanupDeletedFiles(session)
      }catch{if(this.db.isTransaction)try{this.db.exec('ROLLBACK')}catch{}}
      throw error
    }
  }
  #ingestLocked(session, path, kind) {
    if (!['jsonl','text'].includes(kind)) throw new Error('Unsupported source type')
    this.db.prepare('DELETE FROM deleted_sessions WHERE session=?').run(session) // an explicit (re)index revives a deleted conversation
    const file = this.#verifySource(session, path, kind)
    const src = this.source(session)
    if (src.offset > 0) this.archive(session)
    const fd = openSync(file, 'r'), copy = this.#archiveWriter(session, src.offset)
    try {
      const size = fstatSync(fd).size
      if (size > maxFile) { this.db.prepare("UPDATE sources SET status='too-large' WHERE session=?").run(session); throw new Error('Source exceeds 4 GiB per session; split it first') }
      const last = this.db.prepare('SELECT * FROM events WHERE session=? ORDER BY ordinal DESC LIMIT 1').get(session)
      if (size < src.offset || (last && this.#readRange(fd, last.start, last.end, size)?.digest !== last.digest)) {
        this.db.prepare("UPDATE sources SET status='changed' WHERE session=?").run(session)
        throw new Error('Source history changed or was truncated; existing pointers may be stale; do not silently rebuild')
      }
      let offset = src.offset, readAt = offset, ordinal = last ? last.ordinal + 1 : 0, parts = [], pendingBytes = 0, added = 0
      const chunk = Buffer.alloc(64 * 1024)
      while (readAt < size) {
        const n = readSync(fd, chunk, 0, Math.min(chunk.length, size - readAt), readAt)
        if (!n) break
        readAt += n
        const data = chunk.subarray(0, n)
        for (let from = 0; from < n;) {
          const cut = data.indexOf(10, from), end = cut < 0 ? n : cut + 1
          parts.push(Buffer.from(data.subarray(from, end))); pendingBytes += end - from; from = end
          if (pendingBytes > maxRecord) throw new Error('Individual JSONL line exceeds 32 MiB')
          if (cut < 0) break
          // Copy fragments once per complete record, rather than repeatedly copying
          // the growing line for every 64 KiB read (large compaction records).
          const raw = Buffer.concat(parts, pendingBytes)
          if (kind === 'jsonl') { try { JSON.parse(raw.toString('utf8')) } catch { return { session, added, offset, warning: 'Incomplete or invalid JSONL line; waiting for a complete record' } } }
          if (copy !== null) writeSync(copy, raw, 0, raw.length, offset)
          this.#addEvent(session, ordinal++, offset, offset + raw.length, raw, kind)
          added++; offset += raw.length; parts = []; pendingBytes = 0
        }
      }
      if (kind === 'text' && pendingBytes) { const pending = Buffer.concat(parts, pendingBytes); if (copy !== null) writeSync(copy, pending, 0, pending.length, offset); this.#addEvent(session,ordinal,offset,offset+pending.length,pending,kind);added++;offset+=pending.length }
      return { session, added, offset, ...(pendingBytes && kind==='jsonl' ? { warning: 'Trailing partial line not indexed yet' } : {}) }
    } finally { closeSync(fd); if (copy !== null) closeSync(copy) }
  }
  // Private copy of every indexed byte, so originals survive the host moving or deleting its transcript.
  // The copy is exactly source bytes [0, offset), so event offsets address it unchanged.
  // Deleted conversations stay deleted: automatic capture (hooks) checks this before indexing again.
  isDeleted(session) { return Boolean(this.db.prepare('SELECT 1 FROM deleted_sessions WHERE session=?').get(session)) }
  recoverAbandonedImports() {
    this.db.exec('BEGIN IMMEDIATE')
    try{
      for(const stage of this.db.prepare('SELECT * FROM import_staging').all()){
        let alive=true
        try{process.kill(stage.pid,0)}catch(error){if(error.code==='ESRCH')alive=false}
        if(alive)continue
        const queue=this.db.prepare('INSERT OR IGNORE INTO deleted_session_files(session,path) VALUES(?,?)')
        queue.run(stage.session,stage.path);queue.run(stage.session,this.archivePath(stage.session))
        this.db.prepare('DELETE FROM import_staging WHERE token=?').run(stage.token)
      }
      this.db.exec('COMMIT')
    }catch(error){if(this.db.isTransaction)this.db.exec('ROLLBACK');throw error}
  }
  cleanupDeletedFiles(session=null) {
    const sessions=session?[{session}]:this.db.prepare('SELECT DISTINCT session FROM deleted_session_files').all()
    for(const row of sessions){
      this.db.exec('BEGIN IMMEDIATE')
      try{
        // Import and cleanup serialize on this transaction. Protect the new
        // source and archive individually, while still cleaning unrelated old files.
        const current=this.source(row.session),archive=this.archivePath(row.session)
        let currentArchive=null
        if(current)try{currentArchive=join(realpathSync(dirname(archive)),basename(archive))}catch{}
        for(const {path} of this.db.prepare('SELECT path FROM deleted_session_files WHERE session=?').all(row.session)){
          let canonical
          try{canonical=join(realpathSync(dirname(path)),basename(path))}
          catch(error){if(error.code==='ENOENT'){this.db.prepare('DELETE FROM deleted_session_files WHERE session=? AND path=?').run(row.session,path)}continue}
          if(canonical===this.realDir||!inside(this.realDir,canonical))continue
          const staging=this.db.prepare('SELECT session,path FROM import_staging').all().some(stage=>{
            let staged;try{staged=join(realpathSync(dirname(stage.path)),basename(stage.path))}catch{staged=resolve(stage.path)}
            let stagedArchive;try{const p=this.archivePath(stage.session);stagedArchive=join(realpathSync(dirname(p)),basename(p))}catch{}
            return canonical===staged||canonical===stagedArchive
          })
          if(staging)continue
          // Older databases can contain an alias with a symlinked ancestor.
          // Treat it as a live reference before deleting the canonical path.
          const referenced=this.db.prepare('SELECT path FROM sources').all().some(source=>{
            try{return realpathSync(source.path)===canonical}catch{return resolve(source.path)===canonical}
          })
          if(canonical!==currentArchive&&!referenced){
            try{unlinkSync(canonical)}catch(error){if(error.code!=='ENOENT')continue}
          }
          this.db.prepare('DELETE FROM deleted_session_files WHERE session=? AND path=?').run(row.session,path)
        }
        this.db.exec('COMMIT')
      }catch(error){if(this.db.isTransaction)this.db.exec('ROLLBACK');throw error}
    }
    return this.db.prepare('SELECT COUNT(DISTINCT session) AS n FROM deleted_session_files').get().n
  }
  // Remove one conversation from SuperLcm: records, summaries, settings and SuperLcm's own copies.
  // The host tool's transcript is never touched.
  deleteSession(session) {
    let src,records,dshId,ownCopy
    this.db.exec('BEGIN IMMEDIATE')
    try {
      src=this.source(session);if(!src)throw new Error('Unknown session')
      records=this.stats(session).records
      const origin=this.db.prepare('SELECT harness,external_id FROM session_origins WHERE session=?').get(session)
      dshId=origin?.harness==='dsh'&&typeof origin.external_id==='string'?origin.external_id:null
      // Older captures may have committed the mirror before recording origin.
      if(!dshId&&(!origin||origin.harness==='dsh')&&this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='dsh_mirrors'").get()){
        const mirror=this.db.prepare('SELECT header FROM dsh_mirrors WHERE session=?').get(session)
        try{const id=JSON.parse(mirror?.header)?.id;if(typeof id==='string'&&/^[\w.-]{1,190}$/.test(id)&&session==='dsh-'+id)dshId=id}catch{}
      }
      ownCopy=src.path!==this.realDir&&inside(this.realDir,src.path)
      const deliveries = this.db.prepare('SELECT id FROM deliveries WHERE source_session=? OR target_session=?').all(session, session).map(x => x.id)
      for (const id of deliveries) { this.db.prepare('DELETE FROM delivery_packets WHERE id=?').run(id); this.db.prepare('DELETE FROM deliveries WHERE id=?').run(id) }
      const exists=table=>!!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)
      if(exists('fork_summary_plans'))this.db.prepare('DELETE FROM fork_summary_plans WHERE run_id IN (SELECT id FROM summary_runs WHERE session=?)').run(session)
      for(const table of ['pi_compaction_chunks','pi_prepared_compactions','pi_draft_publication','pi_rejected_chunks','fork_parent_variants','fork_summary_receipts',
        'claude_host_drafts','claude_compaction_rescues','host_summary_claims','summary_runs','summary_errors','compaction_diagnostics','compaction_history','takeover_runs',
        'dsh_mirrors','dsh_event_digests','dsh_activity','dsh_legacy_sources','dsh_node_sources','dsh_shared_nodes','dsh_record_kinds','dsh_record_revisions','dsh_revision_scan'])
        if(exists(table))this.db.prepare(`DELETE FROM ${table} WHERE session=?`).run(session)
      if(dshId!==null){
        for(const table of ['sl_events','sl_nodes','sl_jobs','sl_recoveries','sl_recovered_events','sl_legacy_sources','sl_node_native','sl_summary_variants','sl_fork_receipts'])
          if(exists(table))this.db.prepare(`DELETE FROM ${table} WHERE session=?`).run(dshId)
        if(exists('sl_sessions'))this.db.prepare('DELETE FROM sl_sessions WHERE id=?').run(dshId)
        for(const table of ['lcm_nodes_fts','lcm_edges','lcm_nodes','lcm_index_state','lcm_scan_state','lcm_compaction_drafts','lcm_summary_blocks'])
          if(exists(table))this.db.prepare(`DELETE FROM ${table} WHERE session_id=?`).run(dshId)
        // Lifecycle ownership has no summary or original text. Keep it so an
        // interrupted native commit can still close safely after deletion.
      }
      for (const table of ['event_fts', 'events', 'session_event_counts', 'node_fts', 'nodes', 'summary_node_quality', 'claude_node_coverage_v2', 'claude_node_coverage_v3', 'claude_node_coverage_v4', 'leases', 'summary_retries', 'summary_flush', 'compactions', 'takeover_copies', 'takeover_copy_repair', 'host_writers', 'summary_policies', 'summary_preferences', 'session_origins', 'sources']) this.db.prepare(`DELETE FROM ${table} WHERE session=?`).run(session)
      this.db.prepare('INSERT INTO deleted_sessions(session,deleted_ms) VALUES(?,?) ON CONFLICT(session) DO UPDATE SET deleted_ms=excluded.deleted_ms').run(session, Date.now())
      const queue=this.db.prepare('INSERT OR IGNORE INTO deleted_session_files(session,path) VALUES(?,?)')
      queue.run(session,this.archivePath(session))
      if(ownCopy)queue.run(session,src.path)
      this.db.exec('COMMIT')
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
    try{this.cleanupDeletedFiles(session)}catch{}
    const file_cleanup_pending=!!this.db.prepare('SELECT 1 FROM deleted_session_files WHERE session=?').get(session)
    return { session, deleted: true, records, ...(file_cleanup_pending?{file_cleanup_pending}:{} ) }
  }
  // Conversations whose last activity is before a cutoff, optionally for one tool.
  staleSessions(beforeMs, harness) {
    if (!Number.isSafeInteger(beforeMs)) throw new Error('Invalid cutoff')
    return this.db.prepare("SELECT s.session,COALESCE(o.harness,'legacy') AS harness,o.display_name AS name,s.updated_ms,COALESCE((SELECT records FROM session_event_counts e WHERE e.session=s.session),0) AS records FROM sources s LEFT JOIN session_origins o ON o.session=s.session WHERE s.updated_ms IS NOT NULL AND s.updated_ms<?" + (harness ? " AND COALESCE(o.harness,'legacy')=?" : '') + ' ORDER BY s.updated_ms').all(...(harness ? [beforeMs, harness] : [beforeMs]))
  }
  storageStats() {
    const size = file => { try { return statSync(file).size } catch { return 0 } }
    const row = this.db.prepare('SELECT (SELECT COUNT(*) FROM sources) AS conversations,(SELECT COUNT(*) FROM events) AS records,(SELECT COUNT(*) FROM nodes) AS summaries').get()
    const originals = this.db.prepare('SELECT session FROM sources').all().reduce((n, x) => n + size(this.archivePath(x.session)), 0)
    return { ...row, index_bytes: size(join(this.dir, 'lcm.sqlite')) + size(join(this.dir, 'lcm.sqlite-wal')), originals_bytes: originals, dir: this.dir }
  }
  archivePath(session) { return join(this.dir, 'originals', hash(String(session)).slice(0, 40) + '.raw') }
  #archiveWriter(session, offset) {
    const path = this.archivePath(session)
    if (offset > 0 && !(existsSync(path) && statSync(path).size >= offset)) return null
    ensurePrivate(dirname(path))
    const fd = openSync(path, existsSync(path) ? 'r+' : 'w', 0o600)
    if (fstatSync(fd).size > offset) ftruncateSync(fd, offset) // bytes from an append whose index write never committed
    return fd
  }
  // Hosts move finished transcripts; Codex archives rollouts from sessions/YYYY/MM/DD/ into archived_sessions/.
  #moved(path) {
    const candidate = path.replace(/([\\/])sessions[\\/]\d{4}[\\/]\d{2}[\\/]\d{2}[\\/]/, '$1archived_sessions$1')
    return candidate !== path && existsSync(candidate) ? candidate : null
  }
  // Build or complete the private copy from the source, keeping it only if every indexed record verifies.
  archive(session) {
    const src = this.source(session)
    if (!src) throw new Error('Unknown session')
    const target = this.archivePath(session)
    if (existsSync(target) && statSync(target).size >= src.offset) return { session, archived: true, copied: 0 }
    const path = existsSync(src.path) ? src.path : this.#moved(src.path)
    if (!path) return { session, archived: false, error: 'Original transcript is missing' }
    const rows = this.db.prepare('SELECT ordinal,start,end,digest FROM events WHERE session=? ORDER BY ordinal').all(session)
    ensurePrivate(dirname(target))
    const tmp = target + '.tmp', input = openSync(path, 'r')
    let ok = false
    try {
      if (fstatSync(input).size < src.offset) return { session, archived: false, error: 'Original transcript is shorter than what was indexed' }
      const out = openSync(tmp, 'w', 0o600), chunk = Buffer.alloc(1024 * 1024)
      try { for (let at = 0; at < src.offset;) { const n = readSync(input, chunk, 0, Math.min(chunk.length, src.offset - at), at); if (!n) break; writeSync(out, chunk, 0, n, at); at += n } } finally { closeSync(out) }
      const check = openSync(tmp, 'r'), size = src.offset
      try { ok = rows.every(row => this.#readRange(check, row.start, row.end, size)?.digest === row.digest) } finally { closeSync(check) }
      if (!ok) return { session, archived: false, error: 'Original transcript no longer matches the index' }
      renameSync(tmp, target)
      return { session, archived: true, copied: src.offset, ...(path !== src.path ? { found_at: path } : {}) }
    } finally { closeSync(input); if (!ok && existsSync(tmp)) unlinkSync(tmp) }
  }
  archiveAll() { return this.db.prepare('SELECT session FROM sources ORDER BY session').all().map(r => this.archive(r.session)) }
  // Readable copies in preference order: private archive first, then the host's transcript.
  #originals(session) {
    const src = this.source(session), archive = this.archivePath(session)
    if (!(existsSync(archive) && statSync(archive).size >= src.offset)) this.archive(session)
    return [archive, src.path, this.#moved(src.path)].filter(p => p && existsSync(p))
  }
  #addEvent(session, ordinal, start, end, raw, kind) {
    let preview = extract(raw, kind)
    this.db.exec('SAVEPOINT archive_event')
    try {
      // A SuperLcm compaction packet, and the kept messages Claude Code writes again right after it, are
      // already recorded: their bytes stay in the archive, but they are not indexed or summarized twice.
      const record = kind === 'jsonl' ? jsonRecord(raw) : null
      const state = this.db.prepare('SELECT remaining,low,high FROM takeover_copies WHERE session=?').get(session)
      const next = takeoverCopy(state, record, preview, ordinal, this.#takeoverLookups(session))
      if (next) { preview = next.preview; this.#saveTakeoverCopies(session, next.state) }
      this.db.prepare('INSERT INTO events VALUES(?,?,?,?,?,?)').run(session, ordinal, start, end, hash(raw), preview)
      this.db.prepare('INSERT INTO event_fts(session,ordinal,preview) VALUES(?,?,?)').run(session, ordinal, preview)
      this.db.prepare("UPDATE sources SET offset=?,status=CASE WHEN status='summary_error' THEN status ELSE 'ok' END,updated_ms=? WHERE session=?").run(end, Date.now(), session)
      this.db.exec('RELEASE archive_event')
    } catch (e) { this.db.exec('ROLLBACK TO archive_event'); this.db.exec('RELEASE archive_event'); throw e }
  }
  #takeoverLookups(session) {
    // The caveat Claude Code writes before a local command is never sent to the model, so it is not copied.
    const visible = "(preview GLOB 'user: *' OR preview GLOB 'assistant: *') AND preview NOT GLOB 'user: <local-command-caveat>*'"
    return {
      same: (low, high, preview) => this.db.prepare('SELECT ordinal FROM events WHERE session=? AND ordinal>? AND ordinal<? AND preview=? ORDER BY ordinal LIMIT 1').get(session, low, high, preview)?.ordinal ?? null,
      next: (low, high) => this.db.prepare(`SELECT ordinal,preview FROM events WHERE session=? AND ordinal>? AND ordinal<? AND ${visible} ORDER BY ordinal LIMIT 1`).get(session, low, high) || null,
    }
  }
  #saveTakeoverCopies(session, { remaining, low, high }) {
    this.db.prepare('INSERT INTO takeover_copies(session,remaining,low,high) VALUES(?,?,?,?) ON CONFLICT(session) DO UPDATE SET remaining=excluded.remaining,low=excluded.low,high=excluded.high').run(session, remaining, low, high)
  }
  // Before fork 0.6.10 every message after a takeover's kept copies that repeated any earlier preview was
  // taken for a copy, so the /compact command, its caveat and its output (word for word the same at every
  // compaction) lost their previews and the next takeover could not find them in context. Replay the
  // current rule over the session once and give those records their previews back.
  repairTakeoverCopies(session) {
    if (this.source(session)?.kind !== 'jsonl') return 0
    if (this.db.prepare('SELECT version FROM takeover_copy_repair WHERE session=?').get(session)?.version >= TAKEOVER_COPY_VERSION) return 0
    const mark = () => this.db.prepare('INSERT INTO takeover_copy_repair(session,version) VALUES(?,?) ON CONFLICT(session) DO UPDATE SET version=excluded.version').run(session, TAKEOVER_COPY_VERSION)
    if (!this.db.prepare('SELECT 1 FROM takeover_copies WHERE session=?').get(session)) { mark(); return 0 }
    const rows = this.db.prepare('SELECT ordinal,start,end,digest,preview FROM events WHERE session=? ORDER BY ordinal').all(session)
    const restored = []
    let state = null, ok = true
    const copies = this.#originals(session)
    const fds = copies.map(path => { try { return openSync(path, 'r') } catch { return null } }).filter(fd => fd !== null)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const lookups = this.#takeoverLookups(session)
      for (const row of rows) {
        // An indexed message needs no bytes: its preview names its role. Only blank records are read.
        let raw = null, record = null
        const role = /^(user|assistant): /.exec(row.preview)?.[1]
        if (role) record = { type: role }
        else if (!row.preview) {
          for (const fd of fds) { const got = this.#readRange(fd, row.start, row.end, fstatSync(fd).size); if (got?.digest === row.digest) { raw = got.raw; break } }
          if (!raw) { ok = false; break }
          record = jsonRecord(raw)
        }
        const preview = row.preview || (raw ? extract(raw, 'jsonl') : '')
        const next = takeoverCopy(state, record, preview, row.ordinal, lookups)
        if (next) state = next.state
        const indexed = next ? next.preview : preview
        if (!row.preview && indexed) {
          this.db.prepare('UPDATE events SET preview=? WHERE session=? AND ordinal=?').run(indexed, session, row.ordinal)
          restored.push([row.ordinal, indexed])
        }
      }
      if (ok && restored.length) {
        const fts = new Map(this.db.prepare('SELECT rowid,ordinal FROM event_fts WHERE session=?').all(session).map(r => [Number(r.ordinal), r.rowid]))
        for (const [ordinal, preview] of restored) {
          if (fts.has(ordinal)) this.db.prepare('DELETE FROM event_fts WHERE rowid=?').run(fts.get(ordinal))
          this.db.prepare('INSERT INTO event_fts(session,ordinal,preview) VALUES(?,?,?)').run(session, ordinal, preview)
        }
      }
      if (ok) {
        if (state) this.#saveTakeoverCopies(session, state)
        mark()
        this.db.exec('COMMIT')
      } else this.db.exec('ROLLBACK')
    } catch (e) { this.db.exec('ROLLBACK'); throw e }
    finally { for (const fd of fds) closeSync(fd) }
    return ok ? restored.length : 0
  }
  #readRange(fd, start, end, size) {
    if (end > size || end < start) return null
    const raw = Buffer.alloc(end - start)
    let got = 0
    while (got < raw.length) { const n = readSync(fd, raw, got, raw.length - got, start + got); if (!n) return null; got += n }
    return { raw, digest: hash(raw) }
  }
  exact(session, ordinal) {
    const event = this.db.prepare('SELECT * FROM events WHERE session=? AND ordinal=?').get(session, ordinal)
    const source = this.source(session)
    if (!event || !source) throw new Error('Unknown source event')
    const copies = this.#originals(session)
    if (!copies.length) throw new Error('Original transcript is missing and no archived copy exists')
    for (const path of copies) {
      const fd = openSync(path, 'r')
      try {
        const actual = this.#readRange(fd, event.start, event.end, fstatSync(fd).size)
        if (actual && actual.digest === event.digest) return actual.raw.toString('utf8')
      } finally { closeSync(fd) }
    }
    throw new Error('Raw transcript changed: exact expansion refused')
  }
  // Bulk readers reuse open descriptors and one index query. Each record still
  // needs its own digest match, including when it falls back to the archive.
  *exactEvents(session,ordinals) {
    if(!this.source(session))throw new Error('Unknown source event')
    const files=this.#originals(session).map(path=>({path}))
    if(!files.length)throw new Error('Original transcript is missing and no archived copy exists')
    const CHUNK=4*1024*1024
    const readBuffered=(file,start,end)=>{
      if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||end<start||end>file.size||end-start>maxRecord)return null
      const len=end-start
      if(len>CHUNK)return this.#readRange(file.fd,start,end,file.size)
      if(!file.buf||start<file.bufStart||end>file.bufEnd){
        const toRead=Math.min(CHUNK,file.size-start)
        if(!file.buf||file.buf.length<toRead)file.buf=Buffer.allocUnsafe(Math.max(toRead,Math.min(CHUNK,file.size)))
        let got=0
        while(got<toRead){const n=readSync(file.fd,file.buf,got,toRead-got,start+got);if(!n)break;got+=n}
        file.bufStart=start;file.bufEnd=start+got
        if(end>file.bufEnd)return null
      }
      const raw=file.buf.subarray(start-file.bufStart,end-file.bufStart)
      return {raw,digest:hash(raw)}
    }
    try{
      const rows=this.db.prepare('SELECT ordinal,start,end,digest FROM events WHERE session=? ORDER BY ordinal')
      for(const row of rows.iterate(session)){
        if(ordinals&&!ordinals.has(row.ordinal))continue
        let actual
        for(const file of files){
          if(file.fd===undefined){file.fd=openSync(file.path,'r');file.size=fstatSync(file.fd).size}
          actual=readBuffered(file,row.start,row.end)
          if(actual?.digest===row.digest)break
          actual=null
        }
        if(!actual)throw new Error('Raw transcript changed: exact expansion refused')
        yield {ordinal:row.ordinal,digest:row.digest,raw:actual.raw.toString('utf8')}
      }
    }finally{for(const {fd} of files)if(fd!==undefined)closeSync(fd)}
  }
  readEvent(session, ordinal, charOffset = 0, maxChars = 12000) {
    if (!Number.isSafeInteger(ordinal) || ordinal < 0) throw new Error('Invalid event ordinal')
    if (!Number.isSafeInteger(charOffset) || charOffset < 0) throw new Error('Invalid character offset')
    const raw = this.exact(session,ordinal), cap = bounded(maxChars,12000,50000)
    if (charOffset > raw.length) throw new Error('Offset past end of event')
    const content = raw.slice(charOffset,charOffset+cap)
    return {session,source:this.metadata(session),...(legacyDshSource(this.db,session)?{sequenceMode:legacyDshSource(this.db,session).sequence_mode}:{}),ordinal,charOffset,content,next:charOffset+content.length < raw.length ? {ordinal,charOffset:charOffset+content.length} : null}
  }
  eventRows(session) { return this.db.prepare('SELECT ordinal,digest,preview FROM events WHERE session=? ORDER BY ordinal').all(session) }
  eventRowsFrom(session, start) { return this.db.prepare('SELECT ordinal,digest,preview FROM events WHERE session=? AND ordinal>=? ORDER BY ordinal').all(session, start) }
  nodeRows(session, level) { const cache=new Map();return this.db.prepare("SELECT n.* FROM nodes n WHERE n.session=? AND n.level=? AND n.id NOT LIKE 'dsh-native-%' ORDER BY n.first").all(session, level).map(n=>({...n,sourceIncomplete:this.nodeSourceIncomplete(session,n,new Set(),cache)})) }
  nodeSourceIncomplete(session,node,seen=new Set(),cache=new Map()) {
    if(!node||seen.has(node.id))return true
    if(cache.has(node.id))return cache.get(node.id)
    seen.add(node.id)
    const done=value=>{seen.delete(node.id);cache.set(node.id,value);return value}
    const known=this.db.prepare('SELECT complete FROM summary_node_quality WHERE session=? AND id=?').get(session,node.id)
    if(known){
      if(known.complete!==1||isReducedSummary(node.summary))return done(true)
      const origin=this.db.prepare('SELECT harness FROM session_origins WHERE session=?').get(session)?.harness
      if(origin!=='claude-code')return done(false)
      if(!this.db.prepare('SELECT 1 FROM claude_node_coverage_v3 WHERE session=? AND id=?').get(session,node.id))return done(true)
      if(!this.db.prepare('SELECT 1 FROM claude_node_coverage_v4 WHERE session=? AND id=?').get(session,node.id))return done(true)
      let ids;try{ids=Array.isArray(node.children)?node.children:JSON.parse(node.children)}catch{return done(true)}
      if(!Array.isArray(ids)||new Set(ids).size!==ids.length)return done(true)
      const children=ids.map(id=>this.node(session,id))
      if(children.some(child=>!child||this.nodeSourceIncomplete(session,child,seen,cache)))return done(true)
      if(node.id.startsWith('claude-rescue-')){
        if(!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='claude_compaction_rescues'").get())return done(true)
        const row=this.db.prepare("SELECT preparation FROM claude_compaction_rescues WHERE session=? AND node_id=? AND state='saved'").get(session,node.id)
        let proof;try{proof=JSON.parse(row?.preparation)}catch{return done(true)}
        if(proof?.evidenceVersion!==3||proof.nodeId!==node.id||node.first!==0||proof.through!==node.last||
          proof.sourceHash!==rescueSourceHash(this,session,node.last)||JSON.stringify(proof.children)!==JSON.stringify(ids)||
          !Array.isArray(proof.childHashes)||proof.childHashes.length!==children.length||
          proof.childHashes.some((pair,i)=>!Array.isArray(pair)||pair.length!==2||pair[0]!==ids[i]||pair[1]!==rescueHash(children[i].summary)))return done(true)
        return done(false)
      }
      if(node.level===0)return done(ids.length!==0)
      return done(!coversSummaryRange(children,node.first,node.last))
    }
    // Legacy summaries did not store which budget or source projection was used.
    // Today's setting cannot prove that an earlier summary saw the full source.
    return done(true)
  }
  node(session, id) { return this.db.prepare('SELECT * FROM nodes WHERE session=? AND id=?').get(session, id) }
  // Fork: summaries written before source-quality tracking (fork 0.6.3 and earlier), or marked incomplete by a
  // rule that did not know current Claude Code bookkeeping records, are checked once per session against the
  // archive with today's rule, the same checks addNode makes, so usable summaries authorize takeover again
  // without being bought twice. A summary that fails (mechanically shortened, non-contiguous source, content
  // the text projection does not carry, children that do not cover it) stays navigation-only.
  recertifyClaudeNodes(session) {
    if(this.db.prepare('SELECT harness FROM session_origins WHERE session=?').get(session)?.harness!=='claude-code')return 0
    this.db.exec('CREATE TABLE IF NOT EXISTS claude_node_recert(session TEXT PRIMARY KEY,version INTEGER NOT NULL,at_ms INTEGER NOT NULL)')
    if(this.db.prepare('SELECT version FROM claude_node_recert WHERE session=?').get(session)?.version>=CLAUDE_RECERT_VERSION)return 0
    const own=!this.db.isTransaction
    if(own)this.db.exec('BEGIN IMMEDIATE')
    let certified=0
    try{
      const kind=this.source(session)?.kind
      const rows=this.db.prepare("SELECT n.* FROM nodes n LEFT JOIN summary_node_quality q ON q.session=n.session AND q.id=n.id WHERE n.session=? AND n.id NOT LIKE 'dsh-native-%' AND n.id NOT LIKE 'claude-rescue-%' AND (q.complete IS NULL OR q.complete<>1) ORDER BY n.level,n.first").all(session)
      for(const node of rows){
        if(isReducedSummary(node.summary)||!Number.isSafeInteger(node.first)||!Number.isSafeInteger(node.last)||node.first<0||node.last<node.first)continue
        let ids;try{ids=JSON.parse(node.children)}catch{continue}
        if(node.level===0){
          if(ids.length)continue
          const events=this.db.prepare('SELECT ordinal FROM events WHERE session=? AND ordinal BETWEEN ? AND ? ORDER BY ordinal').all(session,node.first,node.last)
          if(events.length!==node.last-node.first+1)continue
          let ok=true
          for(const e of events){let raw;try{raw=this.exact(session,e.ordinal)}catch{ok=false;break};if(hasUnrepresentedContent(raw,kind,{strictRecords:true})||queuedPrompt(raw)){ok=false;break}}
          if(!ok)continue
        }else{
          const children=ids.map(id=>this.node(session,id))
          if(!children.length||children.some(child=>!child||this.nodeSourceIncomplete(session,child))||!coversSummaryRange(children,node.first,node.last))continue
        }
        this.db.prepare('INSERT INTO summary_node_quality VALUES(?,?,1) ON CONFLICT(session,id) DO UPDATE SET complete=1').run(session,node.id)
        this.db.prepare('INSERT OR IGNORE INTO claude_node_coverage_v3 VALUES(?,?)').run(session,node.id)
        this.db.prepare('INSERT OR IGNORE INTO claude_node_coverage_v4 VALUES(?,?)').run(session,node.id)
        certified++
      }
      this.db.prepare('INSERT INTO claude_node_recert VALUES(?,?,?) ON CONFLICT(session) DO UPDATE SET version=excluded.version,at_ms=excluded.at_ms').run(session,CLAUDE_RECERT_VERSION,Date.now())
      if(own)this.db.exec('COMMIT')
    }catch(error){if(own&&this.db.isTransaction)this.db.exec('ROLLBACK');throw error}
    return certified
  }
  addNode(node, { leaseOwner,validate } = {}) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if(!this.source(node.session)||this.isDeleted(node.session))throw Error('Conversation was deleted; summary not saved')
      if (leaseOwner && !this.ownsLease(node.session, leaseOwner)) throw new Error('Summary writer lost its lease; result not saved')
      if(validate&&!validate())throw Error('Summary setting changed; result not saved')
      const claude=this.db.prepare('SELECT harness FROM session_origins WHERE session=?').get(node.session)?.harness==='claude-code'
      if(claude&&node.level>0&&!node.id.startsWith('claude-rescue-')){
        const children=Array.isArray(node.children)?node.children.map(id=>this.node(node.session,id)):[]
        if(children.some(child=>!child)||!coversSummaryRange(children,node.first,node.last))throw Error('Summary children do not cover the declared source range')
      }
      const inserted=this.db.prepare('INSERT OR IGNORE INTO nodes VALUES(?,?,?,?,?,?,?,?,?)').run(node.session,node.id,node.level,node.first,node.last,JSON.stringify(node.children),node.summary,node.digest,node.model)
      // A previously saved node may predate source-quality tracking. A later
      // attempt with the same id must not certify the old stored summary.
      if(inserted.changes){
        const children=claude&&node.level>0&&!node.id.startsWith('claude-rescue-')?node.children.map(id=>this.node(node.session,id)):[]
        const rows=claude&&node.level===0?this.db.prepare('SELECT ordinal FROM events WHERE session=? AND ordinal BETWEEN ? AND ? ORDER BY ordinal').all(node.session,node.first,node.last):[]
        const unrepresented=claude&&node.level===0&&(!Number.isSafeInteger(node.first)||!Number.isSafeInteger(node.last)||node.first<0||node.last<node.first||rows.length!==node.last-node.first+1||rows.some(row=>hasUnrepresentedContent(this.exact(node.session,row.ordinal),this.source(node.session).kind,{strictRecords:true})))
        const complete=node.sourceComplete!==false&&!unrepresented&&!children.some(child=>this.nodeSourceIncomplete(node.session,child))
        this.db.prepare('INSERT INTO summary_node_quality VALUES(?,?,?) ON CONFLICT(session,id) DO UPDATE SET complete=excluded.complete').run(node.session,node.id,complete?1:0)
        if(claude)
          this.db.prepare('INSERT OR IGNORE INTO claude_node_coverage_v3 VALUES(?,?)').run(node.session,node.id)
        if(claude)
          this.db.prepare('INSERT OR IGNORE INTO claude_node_coverage_v4 VALUES(?,?)').run(node.session,node.id)
      }
      if (inserted.changes) this.db.prepare('INSERT INTO node_fts(session,id,summary) VALUES(?,?,?)').run(node.session,node.id,node.summary)
      if(node.sourceRecords) {
        this.db.exec('CREATE TABLE IF NOT EXISTS dsh_node_sources(session TEXT NOT NULL,id TEXT NOT NULL,seq INTEGER NOT NULL,PRIMARY KEY(session,id,seq))')
        const insert=this.db.prepare('INSERT OR IGNORE INTO dsh_node_sources VALUES(?,?,?)')
        for(const seq of node.sourceRecords) {
          if(!Number.isSafeInteger(seq)||seq<node.first||seq>node.last)throw Error('Invalid summary source record')
          insert.run(node.session,node.id,seq)
        }
      }
      this.db.exec('COMMIT')
    } catch (e) { this.db.exec('ROLLBACK'); throw e }
  }
  // One writer per conversation at a time. owner is 'host' for the summaries Claude Code writes inside the
  // conversation and 'worker:<pid>' for a separate run; only the owner renews or releases its lease.
  lease(session, duration = 120000, owner = `worker:${process.pid}`) {
    const now = Date.now()
    const result=this.db.prepare("INSERT INTO leases(session,until_ms,owner) VALUES(?,?,?) ON CONFLICT(session) DO UPDATE SET until_ms=excluded.until_ms,owner=excluded.owner WHERE leases.until_ms < ?").run(session, now+duration, owner, now)
    return result.changes === 1
  }
  ownsLease(session, owner) { return !!this.db.prepare('SELECT 1 FROM leases WHERE session=? AND owner=? AND until_ms>=?').get(session, owner, Date.now()) }
  renewLease(session, duration = 120000, owner = `worker:${process.pid}`) {
    const now = Date.now()
    return this.db.prepare('UPDATE leases SET until_ms=? WHERE session=? AND owner=? AND until_ms>=?').run(now+duration, session, owner, now).changes === 1
  }
  release(session, owner = `worker:${process.pid}`) { this.db.prepare('UPDATE leases SET until_ms=0 WHERE session=? AND owner=?').run(session, owner) }
  releaseHostClaim(session,claimId) { this.db.prepare("UPDATE leases SET until_ms=0 WHERE session=? AND owner='host' AND EXISTS (SELECT 1 FROM host_summary_claims c WHERE c.session=leases.session AND c.claim_id=?)").run(session,claimId) }
  search(session, query, limit = 10) {
    if (typeof query !== 'string' || !query.trim() || query.length > 200) throw new Error('Provide a query of 1–200 characters')
    const tokens = query.normalize('NFKC').match(/[\p{L}\p{N}_]+/gu)?.slice(0, 8) || []
    if (!tokens.length) return { source:this.metadata(session),events: [], nodes: [] }
    const q = tokens.map(t => `"${t.replaceAll('"','""')}"`).join(' OR ')
    const cap = bounded(limit, 10, 50)
    return {
      source:this.metadata(session),
      ...this.searchOriginals(query,{scope:' AND x.session=?',args:[session],cap}),
      nodes: this.db.prepare('SELECT n.id,n.level,n.first,n.last,n.summary FROM node_fts f JOIN nodes n ON n.session=f.session AND n.id=f.id WHERE node_fts MATCH ? AND f.session=? AND '+dshVisibleNodes(this.db,'n',{history:true})+' ORDER BY n.level DESC,n.first DESC LIMIT ?').all(q,session,cap)
    }
  }
  describe(session, id) {
    const node = this.node(session,id)
    if (!node) throw new Error('Unknown node')
    const parents = this.db.prepare('SELECT n.id FROM nodes n WHERE n.session=? AND '+dshVisibleNodes(this.db)+' AND EXISTS (SELECT 1 FROM json_each(n.children) WHERE value=?) ORDER BY n.level LIMIT 20').all(session,node.id).map(r=>r.id)
    const variant=this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='fork_parent_variants'").get()?this.db.prepare('SELECT summary FROM fork_parent_variants WHERE session=? AND id=?').get(session,id)?.summary:null
    return { ...node, source:this.metadata(session), children: JSON.parse(node.children), parents,...(variant?{model_variant:variant}:{} ) }
  }
  expand(session, id, ordinal, charOffset = 0, maxChars = 12000) {
    const node = this.node(session,id)
    if (!node) throw new Error('Unknown node')
    const first = ordinal === undefined ? node.first : ordinal
    if (!Number.isSafeInteger(first) || first < node.first || first > node.last) throw new Error('Ordinal outside node range')
    if (!Number.isSafeInteger(charOffset) || charOffset < 0) throw new Error('Invalid character offset')
    const cap = bounded(maxChars,12000,50000), chunks = []
    let left = cap
    for (let i = first; i <= node.last && left; i++) {
      const raw = this.exact(session,i)
      const from = i === first ? charOffset : 0
      if (from > raw.length) throw new Error('Offset past end of event')
      const slice = raw.slice(from, from+left)
      chunks.push({ ordinal:i, charOffset:from, content:slice })
      left -= slice.length
      if (from+slice.length < raw.length) return { source:this.metadata(session),chunks, next:{ ordinal:i, charOffset:from+slice.length } }
    }
    return { source:this.metadata(session),chunks, next: chunks.at(-1)?.ordinal < node.last ? { ordinal:chunks.at(-1).ordinal+1,charOffset:0 } : null }
  }
  overview(session) {
    const nodes = this.db.prepare('SELECT n.id,n.level,n.first,n.last,substr(n.summary,1,320) AS summary FROM nodes n WHERE n.session=? AND '+dshVisibleNodes(this.db)+' ORDER BY n.level DESC,n.last DESC LIMIT 5').all(session)
    return { session, nodes, source:this.metadata(session),kind:this.source(session)?.kind || null }
  }
  doctor(session) {
    const src = this.source(session)
    if (!src) throw new Error('Unknown session')
    const rows = this.db.prepare('SELECT ordinal,start,end,digest FROM events WHERE session=? ORDER BY ordinal').all(session)
    const issues = [], [path] = this.#originals(session)
    if (!path) issues.push('original transcript missing and not archived')
    else {
      if (path !== this.archivePath(session)) issues.push('no archived copy yet')
      const fd = openSync(path,'r')
      try {
        const size = fstatSync(fd).size
        for (const row of rows) if (this.#readRange(fd,row.start,row.end,size)?.digest !== row.digest) issues.push(`bad source pointer ${row.ordinal}`)
        if (size < src.offset) issues.push('source truncated')
      } finally { closeSync(fd) }
    }
    const nodes = this.db.prepare('SELECT id,first,last,children FROM nodes WHERE session=?').all(session)
    for (const n of nodes) {
      if (n.first > n.last || n.first < 0 || n.last >= rows.length) issues.push(`bad node range ${n.id}`)
      for (const id of JSON.parse(n.children)) if (typeof id === 'string' && !this.node(session,id)) issues.push(`missing child ${id}`)
    }
    return { session, events:rows.length, nodes:nodes.length, status:src.status, sqlite:this.db.prepare('PRAGMA integrity_check').get().integrity_check, issues }
  }
}
export function importFile(store, path, label, origin = 'import', name) {
  if (typeof origin!=='string' || !/^[a-z][a-z0-9-]{0,39}$/.test(origin)) throw new Error('Invalid harness origin')
  if (label!==undefined && (typeof label!=='string' || label.length>200 || !/^[\w.-]+$/.test(label))) throw new Error('Invalid session ID')
  const original = realpathSync(path), st = statSync(original)
  if (!/\.(jsonl|txt)$/i.test(original)) throw new Error('Import requires .jsonl or .txt source')
  if (!st.isFile() || st.size > 32*1024*1024 || !st.size) throw new Error('Import requires a nonempty regular file of at most 32 MiB')
  const raw = readFileSync(original)
  if (raw.includes(0)) throw new Error('Binary imports are not supported')
  new TextDecoder('utf-8',{fatal:true}).decode(raw)
  const digest = hash(raw)
  const isJsonl = /\.jsonl$/i.test(original)
  if (isJsonl) {
    const content=raw.toString('utf8')
    if (!content.endsWith('\n')) throw new Error('JSONL imports require a final newline')
    let visibleCount=0
    for (const line of content.split('\n').slice(0,-1)) {
      if (Buffer.byteLength(line)+1>maxRecord) throw new Error('Individual JSONL line exceeds 32 MiB')
      try { JSON.parse(line) } catch { throw new Error('Invalid JSONL import; use portable {role,content} records or a UTF-8 .txt export') }
      if (extract(Buffer.from(line), 'jsonl')) visibleCount++
    }
    if (!visibleCount) throw new Error('No visible user/assistant messages in JSONL; export {role,content} records or a UTF-8 .txt file')
  }
  const folder = join(store.realDir,'imports'); ensurePrivate(folder)
  const dest = join(folder,`${digest}.${isJsonl?'jsonl':'txt'}`)
  const session = label || `import-${digest.slice(0,16)}`
  const token=randomBytes(16).toString('hex')
  store.db.prepare('INSERT INTO import_staging VALUES(?,?,?,?)').run(token,session,dest,process.pid)
  try{
    store.db.exec('BEGIN IMMEDIATE')
    if (!existsSync(dest)) writeFileSync(dest,raw,{flag:'wx',mode:0o600})
    else if (hash(readFileSync(dest)) !== digest) throw new Error('Existing imported original was modified; refusing to reuse it')
    const result=store.ingest(session,dest,isJsonl?'jsonl':'text',{inTransaction:true})
    store.setMetadata(session,{harness:origin,externalId:session,name:name||derivedName(store.eventRows(session).find(e=>e.preview.startsWith('user:'))?.preview),nameSource:name?'manual':'derived'})
    store.db.prepare('DELETE FROM import_staging WHERE token=?').run(token)
    store.db.exec('COMMIT');return result
  }catch(error){
    if(store.db.isTransaction)try{store.db.exec('ROLLBACK')}catch{}
    try{
      store.db.exec('BEGIN IMMEDIATE')
      const queue=store.db.prepare('INSERT OR IGNORE INTO deleted_session_files(session,path) VALUES(?,?)')
      queue.run(session,dest);queue.run(session,store.archivePath(session))
      store.db.prepare('DELETE FROM import_staging WHERE token=?').run(token)
      store.db.exec('COMMIT');store.cleanupDeletedFiles(session)
    }catch{if(store.db.isTransaction)try{store.db.exec('ROLLBACK')}catch{}}
    throw error
  }
}
export const nodeId = (session, level, first, last, digest) => `s${level}-${hash(`${session}:${level}:${first}:${last}:${digest}`).slice(0,24)}`

export const SuperLcmStore = ClaudeStore
