import {defaultRecentKeep, recentKeep} from './recent-retention.js'
import {DatabaseSync} from 'node:sqlite'
import { existsSync, readFileSync, writeFileSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

const policyCache = new Map()
const statStamp = path => { try { const s = statSync(path); return `${s.mtimeMs}:${s.size}` } catch { return '0' } }
const policyStamp = home => `${statStamp(piPolicyPath(home))}|${statStamp(join(home, 'lcm.sqlite'))}|${statStamp(join(home, 'lcm.sqlite-wal'))}`

export const piPolicyPath = home => join(home, 'pi-compaction.json')
function legacyPiPolicy(home) {
  const file = piPolicyPath(home)
  if (!existsSync(file)) return { enabled: false, ratio: 0.8, keep: defaultRecentKeep }
  const value = JSON.parse(readFileSync(file, 'utf8'))
  if (typeof value.enabled !== 'boolean' || !Number.isFinite(value.ratio) || value.ratio < 0.11 || value.ratio > 0.99) throw Error('Pi 压缩设置无效')
  if (value.summaryMode !== undefined && !['api', 'main-fork'].includes(value.summaryMode)) throw Error('Pi 摘要方式无效')
  return { enabled: value.enabled, ratio: value.ratio, keep: recentKeep(value.keep), ...(value.summaryMode ? {summaryMode:value.summaryMode} : {}) }
}
// Summary routing has one authority: the shared per-tool setting. The legacy
// file carries takeover/ratio/retention compatibility for already installed hosts.
export function readPiPolicy(home, suppliedDB) {
  let stamp
  if (!suppliedDB) {
    stamp = policyStamp(home)
    const hit = policyCache.get(home)
    if (hit && hit.stamp === stamp) return { ...hit.value }
  }
  const policy=legacyPiPolicy(home),file=join(home,'lcm.sqlite')
  let resolved
  if(!existsSync(file))resolved={...policy,summaryEnabled:policy.enabled,summaryMode:policy.summaryMode||'main-fork'}
  else {
    const db=suppliedDB||new DatabaseSync(file,{readOnly:true})
    try {
      const own=db.prepare("SELECT mode,model FROM harness_summary_settings WHERE harness='pi'").get()
      const global=db.prepare('SELECT mode,model FROM global_summary_settings WHERE id=1').get()
      const connected=db.prepare("SELECT enabled FROM integrations WHERE harness='pi'").get()?.enabled!==0
      const mode=connected?((own||global)?.mode||'main-fork'):'off'
      const tuning=db.prepare('SELECT target_chars,target_tokens,fanout FROM summary_tuning WHERE id=1').get()||{target_tokens:20000,fanout:4}
      const route=mode==='auto'?'main-fork':mode,supported=['api','main-fork'].includes(route),selected=own||global
      resolved={...policy,enabled:policy.enabled&&supported,summaryEnabled:supported,summaryMode:route,targetTokens:tuning.target_tokens||Math.floor((tuning.target_chars||80000)/4),fanout:tuning.fanout,...(selected?.mode==='main-fork'&&selected.model?{summaryModel:selected.model}:{})}
    }finally{if(!suppliedDB)db.close()}
  }
  if (!suppliedDB) policyCache.set(home, { stamp, value: resolved })
  return { ...resolved }
}
export function savePiPolicy(store, value) {
  if (typeof value.enabled !== 'boolean' || !Number.isFinite(value.ratio) || value.ratio < 0.11 || value.ratio > 0.99) throw Error('Pi 压缩设置无效')
  if (value.summaryMode !== undefined && !['api', 'main-fork'].includes(value.summaryMode)) throw Error('Pi 摘要方式无效')
  const keep=recentKeep(value.keep===undefined?readPiPolicy(store.dir,store.db).keep:value.keep)
  const mode=value.summaryMode||readPiPolicy(store.dir,store.db).summaryMode
  if (value.enabled && mode !== 'main-fork' && (store.harnessSetting('pi')||store.globalSetting())?.mode !== 'api') throw Error('请先选择 Pi 的摘要 API 模型')
  if(value.summaryMode==='main-fork'&&store.harnessSetting('pi')?.mode!=='main-fork')store.setHarnessSetting('pi','main-fork')
  const file = piPolicyPath(store.dir), temp = file + '.' + randomUUID()
  writeFileSync(temp, JSON.stringify({ enabled: value.enabled, ratio: value.ratio, keep, ...(value.summaryMode ? {summaryMode:value.summaryMode} : {}) }, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  renameSync(temp, file)
  policyCache.delete(store.dir)
  return readPiPolicy(store.dir,store.db)
}
