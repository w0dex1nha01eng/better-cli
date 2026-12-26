export type Project = { id: number; path: string }
export type Library = {
  projects: Project[]
  activeProject: number | null
  accounts: { id: number; label: string }[]
  activeAccount: number
}
export type Session = { generation: number; account: number; client: string; platform: string; cli: string }
export type Account = { type: string; email?: string; planType?: string }
export type WindowLimit = { usedPercent: number; windowDurationMins?: number; resetsAt?: number }
export function remainingQuota(w: WindowLimit) {
  const left = Math.round(Math.min(100, Math.max(0, 100 - w.usedPercent)))
  return { left, level: left <= 15 ? 'low' : left <= 40 ? 'warn' : 'good' }
}
export type Limits = { primary?: WindowLimit; secondary?: WindowLimit }
export type Model = {
  id: string
  model: string
  displayName: string
  isDefault: boolean
  defaultReasoningEffort: string
  supportedReasoningEfforts: { reasoningEffort: string; description: string }[]
  inputModalities?: string[]
}
export type Thread = {
  transcript?: string
  id: string
  name?: string
  preview: string
  updatedAt: number
  model?: string
  reasoningEffort?: string
}
export type Packet = {
  generation: number
  message: { id?: string | number; method: string; params: Record<string, unknown> }
}
export type Prefs = { model?: string; effort?: string; sandbox: 'read-only' | 'workspace-write' }

export function choose(models: Model[], pref: Prefs) {
  const current = models.find((m) => m.model === pref.model) ?? models.find((m) => m.isDefault) ?? models[0]
  const efforts = current?.supportedReasoningEfforts ?? []
  const effort =
    efforts.find((e) => e.reasoningEffort === pref.effort)?.reasoningEffort ?? current?.defaultReasoningEffort
  return { current, effort, efforts }
}
export const basename = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() || path
export const title = (t: Thread) =>
  t.name?.trim() || t.preview?.trim().replace(/\s+/g, ' ').slice(0, 90) || '未命名会话'
export const effortNames: Record<string, string> = {
  none: '关闭',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最高',
}

export type Launch = Prefs & { update?: boolean; project: string; account: number; resume?: string }
export type Tab = {
  transcript?: string
  thread?: string
  busy?: boolean
  routed?: string
  model?: string
  effort?: string
  id: string
  launch: Launch
  title: string
  ended?: number
  failure?: string
}
export function resolved(models: Model[], prefs: Prefs): Prefs {
  if (!prefs.model && !prefs.effort) return { sandbox: prefs.sandbox }
  const { current, effort } = choose(models, prefs)
  if (!current) return { sandbox: prefs.sandbox }
  return { sandbox: prefs.sandbox, model: current.model, effort: prefs.effort ? effort : undefined }
}
export function here(t: Tab, lib: Library) {
  return (
    t.launch.account === lib.activeAccount &&
    t.launch.project === lib.projects.find((p) => p.id === lib.activeProject)?.path
  )
}

export function prefsDiffer(a: Prefs, b: Prefs) {
  return a.model !== b.model || a.effort !== b.effort || a.sandbox !== b.sandbox
}
