'use client'

import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Globe,
  Headset,
  Loader2,
  Phone,
  Plus,
  Save,
  Send,
  Tag,
  Trash2,
  UserCheck,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { SettingsPanelHead } from './settings-panel-head'
import {
  DEFAULT_HANDOFF_SETTINGS,
  HANDOFF_LANGUAGES,
  isValidNotificationPhone,
  type HandoffMemberPhone,
  type HandoffSettingsData,
  type HandoffTopicRule,
} from '@/lib/handoff/settings'
import { RELAY_TEMPLATE_NAME } from '@/lib/handoff/relay-types'

export interface RelayTemplateInfo {
  name: string
  language: string
  status: string
  category: string
  rejection_reason?: string | null
}

interface RelayTemplateStatusCardProps {
  template: RelayTemplateInfo | null
  creating: boolean
  onCreate: () => void
}

export function RelayTemplateStatusCard({
  template,
  creating,
  onCreate,
}: RelayTemplateStatusCardProps) {
  const statusUpper = (template?.status ?? 'MISSING').toUpperCase()
  const isApproved = statusUpper === 'APPROVED'
  const isPending = statusUpper === 'PENDING'
  const isRejected = statusUpper === 'REJECTED'
  const showCreate = !template || isRejected || statusUpper === 'DRAFT'

  const label = isApproved
    ? 'Approved'
    : isPending
      ? 'Pending'
      : isRejected
        ? 'Rejected'
        : 'Missing'

  const badgeClass = isApproved
    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-400'
    : isPending
      ? 'border-amber-500/30 bg-amber-500/10 text-amber-400'
      : 'border-red-500/30 bg-red-500/10 text-red-400'

  return (
    <Card className="border-border bg-card">
      <CardContent className="flex flex-col gap-3 p-5 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold text-foreground">
              Relay template
            </h3>
            <code className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
              {RELAY_TEMPLATE_NAME}
            </code>
            <span
              className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase ${badgeClass}`}
            >
              {isApproved && <CheckCircle2 className="h-3 w-3" />}
              {isPending && <Clock className="h-3 w-3" />}
              {!isApproved && !isPending && <AlertCircle className="h-3 w-3" />}
              {label}
            </span>
            {template?.category && (
              <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium uppercase text-muted-foreground">
                {template.category}
              </span>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            Used only when an agent&rsquo;s 24-hour WhatsApp window has closed.
            {template?.category?.toUpperCase() === 'MARKETING' &&
              ' Meta categorised this template as MARKETING.'}
          </p>
          {template?.rejection_reason && (
            <p className="text-xs text-red-400">
              Rejected: {template.rejection_reason}
            </p>
          )}
        </div>

        {showCreate && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={creating}
            onClick={onCreate}
            className="shrink-0 border-border text-xs"
          >
            {creating && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
            Create template
          </Button>
        )}
      </CardContent>
    </Card>
  )
}

export function HandoffSettings() {
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [creatingTemplate, setCreatingTemplate] = useState(false)
  const [migrationPending, setMigrationPending] = useState(false)

  const [settings, setSettings] = useState<HandoffSettingsData>({
    ...DEFAULT_HANDOFF_SETTINGS,
  })
  const [members, setMembers] = useState<HandoffMemberPhone[]>([])
  const [agentPhones, setAgentPhones] = useState<Record<string, string>>({})
  const [relayTemplate, setRelayTemplate] = useState<RelayTemplateInfo | null>(
    null,
  )

  // Advanced routing collapsed by default
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [newTopic, setNewTopic] = useState('')
  const [newKeywords, setNewKeywords] = useState('')
  const [newTopicAgentId, setNewTopicAgentId] = useState('')

  // Send test state
  const [testAgentId, setTestAgentId] = useState('')
  const [sendingTest, setSendingTest] = useState(false)
  const [testResult, setTestResult] = useState<{
    mode?: string
    whatsappMessageId?: string | null
    error?: string
  } | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await fetch('/api/account/handoff-settings', {
        cache: 'no-store',
      })
      const data = await res.json()
      if (!res.ok) {
        toast.error(data.error || 'Failed to load handoff settings')
        return
      }
      const loadedSettings = (data.settings ??
        DEFAULT_HANDOFF_SETTINGS) as HandoffSettingsData
      setSettings(loadedSettings)
      const loadedMembers = (data.members ?? []) as HandoffMemberPhone[]
      setMembers(loadedMembers)
      const phoneMap: Record<string, string> = {}
      for (const m of loadedMembers) {
        phoneMap[m.user_id] = m.notification_phone ?? ''
      }
      setAgentPhones(phoneMap)
      setRelayTemplate((data.relay_template ?? null) as RelayTemplateInfo | null)
      setMigrationPending(Boolean(data.migration_pending))
      setTestAgentId(
        (prev) =>
          prev ||
          loadedSettings.default_agent_id ||
          loadedMembers.find((m) => m.notification_phone)?.user_id ||
          loadedMembers[0]?.user_id ||
          '',
      )
    } catch {
      toast.error('Could not load handoff settings')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  async function handleSave() {
    for (const [uid, phone] of Object.entries(agentPhones)) {
      if (phone.trim() && !isValidNotificationPhone(phone)) {
        const name =
          members.find((m) => m.user_id === uid)?.full_name ?? 'Agent'
        toast.error(
          `Invalid WhatsApp phone for ${name}. Use E.164 format (e.g. +96550001234).`,
        )
        return
      }
    }

    setSaving(true)
    try {
      const res = await fetch('/api/account/handoff-settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          settings,
          agent_phones: agentPhones,
        }),
      })
      const data = await res.json()
      if (!res.ok) {
        toast.error(data.error || 'Failed to save handoff settings')
        return
      }
      toast.success('Handoff settings saved')
      await load()
    } catch {
      toast.error('Could not reach server')
    } finally {
      setSaving(false)
    }
  }

  async function handleCreateTemplate() {
    setCreatingTemplate(true)
    try {
      const res = await fetch('/api/account/handoff-settings/template', {
        method: 'POST',
      })
      const data = await res.json()
      if (!res.ok) {
        toast.error(data.error || 'Failed to submit relay template')
        return
      }
      toast.success('Relay template submitted to Meta')
      setRelayTemplate(data.template as RelayTemplateInfo)
    } catch {
      toast.error('Could not reach server')
    } finally {
      setCreatingTemplate(false)
    }
  }

  async function handleSendTest() {
    const phone = testAgentId ? (agentPhones[testAgentId] ?? '') : ''
    if (!phone.trim()) {
      toast.error('Choose an agent with a WhatsApp number first.')
      return
    }
    setSendingTest(true)
    setTestResult(null)
    try {
      const res = await fetch('/api/account/handoff-settings/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agent_user_id: testAgentId,
          agent_phone: phone,
        }),
      })
      const data = await res.json()
      if (!res.ok) {
        setTestResult({ error: data.error || 'Test failed' })
        toast.error(data.error || 'Test failed')
        return
      }
      setTestResult({
        mode: data.mode,
        whatsappMessageId: data.whatsapp_message_id ?? null,
      })
      toast.success(`Test handoff sent (${data.mode})`)
    } catch {
      toast.error('Test request failed')
    } finally {
      setSendingTest(false)
    }
  }

  function addTopicRule() {
    const topic = newTopic.trim()
    if (!topic || !newTopicAgentId) {
      toast.error('Enter a topic name and choose an agent.')
      return
    }
    const keywords = newKeywords
      .split(',')
      .map((k) => k.trim())
      .filter(Boolean)
    const rule: HandoffTopicRule = {
      id: `topic-${Date.now()}`,
      topic,
      keywords,
      agent_id: newTopicAgentId,
    }
    setSettings((prev) => ({
      ...prev,
      topic_assignments: [...prev.topic_assignments, rule],
    }))
    setNewTopic('')
    setNewKeywords('')
    setNewTopicAgentId('')
  }

  function removeTopicRule(id: string) {
    setSettings((prev) => ({
      ...prev,
      topic_assignments: prev.topic_assignments.filter((r) => r.id !== id),
    }))
  }

  if (loading) {
    return (
      <div className="flex h-64 items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-primary" />
      </div>
    )
  }

  const testPhone = testAgentId ? (agentPhones[testAgentId] ?? '') : ''

  return (
    <div className="space-y-6">
      <SettingsPanelHead
        title="WhatsApp Human Relay"
        description="Agents handle handed-off customers directly from their own WhatsApp while Prima relays both ways and keeps the full thread in the inbox."
      />

      {migrationPending && (
        <div className="flex items-start gap-2.5 rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 text-xs text-amber-300">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <div>
            <strong>Migration pending:</strong> Apply{' '}
            <code>supabase/migrations/054_agent_whatsapp_relay.sql</code> before
            using the WhatsApp relay.
          </div>
        </div>
      )}

      {/* 1. WhatsApp relay on/off + 2. Default agent */}
      <Card className="border-border bg-card">
        <CardContent className="space-y-5 p-5">
          <div className="flex items-center justify-between gap-4">
            <div className="space-y-0.5">
              <div className="flex items-center gap-2">
                <Headset className="h-4 w-4 text-primary" />
                <h3 className="text-sm font-semibold text-foreground">
                  WhatsApp relay
                </h3>
              </div>
              <p className="text-xs text-muted-foreground">
                Send handoff summaries straight to the assigned agent&rsquo;s
                WhatsApp and relay replies back and forth automatically. Send{' '}
                <code>/end</code> to finish a chat and move to the next customer.
              </p>
            </div>
            <Switch
              checked={settings.whatsapp_notifications_enabled}
              onCheckedChange={(checked) =>
                setSettings((prev) => ({
                  ...prev,
                  whatsapp_notifications_enabled: checked,
                }))
              }
            />
          </div>

          <div className="space-y-1.5 border-t border-border pt-4">
            <label className="flex items-center gap-1.5 text-xs font-medium text-foreground">
              <UserCheck className="h-3.5 w-3.5 text-primary" />
              Default agent
            </label>
            <select
              value={settings.default_agent_id ?? ''}
              onChange={(e) =>
                setSettings((prev) => ({
                  ...prev,
                  default_agent_id: e.target.value || null,
                }))
              }
              className="h-9 w-full max-w-sm rounded-lg border border-border bg-muted px-3 text-sm text-foreground"
            >
              <option value="">Fallback to workspace admins (CRM only)</option>
              {members.map((m) => (
                <option key={m.user_id} value={m.user_id}>
                  {m.full_name} ({m.account_role})
                </option>
              ))}
            </select>
          </div>
        </CardContent>
      </Card>

      {/* 3. Agent WhatsApp numbers */}
      <Card className="border-border bg-card">
        <CardContent className="space-y-4 p-5">
          <div className="flex items-center gap-2">
            <Phone className="h-4 w-4 text-primary" />
            <h3 className="text-sm font-semibold text-foreground">
              Agent WhatsApp numbers
            </h3>
          </div>
          <p className="text-xs text-muted-foreground">
            E.164 format (e.g. <code>+96550001234</code>). Numbers with no open
            relay chat behave like normal customers so you can still test flows.
          </p>
          <div className="space-y-2.5">
            {members.map((m) => (
              <div
                key={m.user_id}
                className="grid grid-cols-1 items-center gap-2 rounded-lg border border-border bg-muted/30 p-3 sm:grid-cols-[minmax(0,1fr)_240px]"
              >
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-foreground">
                    {m.full_name}
                    {settings.default_agent_id === m.user_id && (
                      <span className="ml-2 rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                        Default
                      </span>
                    )}
                  </p>
                  <p className="truncate text-xs text-muted-foreground">
                    {m.email ?? m.account_role}
                  </p>
                </div>
                <Input
                  value={agentPhones[m.user_id] ?? ''}
                  onChange={(e) =>
                    setAgentPhones((prev) => ({
                      ...prev,
                      [m.user_id]: e.target.value,
                    }))
                  }
                  placeholder="+96550001234"
                  className="h-8 border-border bg-background font-mono text-xs text-foreground"
                />
              </div>
            ))}
          </div>
        </CardContent>
      </Card>

      {/* 4. Fixed Relay Template Status */}
      <RelayTemplateStatusCard
        template={relayTemplate}
        creating={creatingTemplate}
        onCreate={() => void handleCreateTemplate()}
      />

      {/* Save Settings Bar */}
      <div className="flex justify-end">
        <Button
          onClick={handleSave}
          disabled={saving}
          className="bg-primary text-primary-foreground hover:bg-primary/90"
        >
          {saving ? (
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          ) : (
            <Save className="mr-2 h-4 w-4" />
          )}
          Save Settings
        </Button>
      </div>

      {/* 5. Send test */}
      <Card className="border-border bg-card">
        <CardContent className="space-y-3 p-5">
          <div className="flex items-center gap-2">
            <Send className="h-4 w-4 text-primary" />
            <h3 className="text-sm font-semibold text-foreground">Send test</h3>
          </div>
          <p className="text-xs text-muted-foreground">
            Sends a test handoff message directly to the chosen agent (free-form
            if their 24-hour window is open, otherwise the{' '}
            <code>{RELAY_TEMPLATE_NAME}</code> template).
          </p>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <select
              value={testAgentId}
              onChange={(e) => setTestAgentId(e.target.value)}
              className="h-9 flex-1 rounded-lg border border-border bg-muted px-3 text-xs text-foreground"
            >
              {members.map((m) => (
                <option key={m.user_id} value={m.user_id}>
                  {m.full_name} — {agentPhones[m.user_id] || 'no number'}
                </option>
              ))}
            </select>
            <Button
              type="button"
              size="sm"
              disabled={sendingTest || !testPhone.trim()}
              onClick={() => void handleSendTest()}
              className="bg-primary text-xs text-primary-foreground hover:bg-primary/90"
            >
              {sendingTest ? (
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
              ) : (
                <Send className="mr-1.5 h-3.5 w-3.5" />
              )}
              Send test
            </Button>
          </div>
          {testResult && (
            <div
              className={`rounded-lg border p-3 text-xs ${
                testResult.error
                  ? 'border-red-500/30 bg-red-500/10 text-red-300'
                  : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
              }`}
            >
              {testResult.error
                ? testResult.error
                : `Sent via ${testResult.mode}${testResult.whatsappMessageId ? ` (${testResult.whatsappMessageId})` : ''}.`}
            </div>
          )}
        </CardContent>
      </Card>

      {/* 6. Advanced routing (collapsed by default) */}
      <Card className="border-border bg-card">
        <CardContent className="p-5">
          <button
            type="button"
            onClick={() => setAdvancedOpen((v) => !v)}
            className="flex w-full items-center justify-between text-left"
          >
            <span className="text-sm font-semibold text-foreground">
              Advanced routing
            </span>
            {advancedOpen ? (
              <ChevronDown className="h-4 w-4 text-muted-foreground" />
            ) : (
              <ChevronRight className="h-4 w-4 text-muted-foreground" />
            )}
          </button>

          {advancedOpen && (
            <div className="mt-4 grid grid-cols-1 gap-4 border-t border-border pt-4 lg:grid-cols-2">
              <div className="space-y-3">
                <div className="flex items-center gap-2">
                  <Globe className="h-4 w-4 text-primary" />
                  <h4 className="text-xs font-semibold text-foreground">
                    Language-based assignment
                  </h4>
                </div>
                {HANDOFF_LANGUAGES.map((lang) => (
                  <div
                    key={lang.code}
                    className="flex items-center justify-between gap-3"
                  >
                    <span className="text-xs font-medium text-foreground">
                      {lang.label}
                    </span>
                    <select
                      value={settings.language_assignments[lang.code] ?? ''}
                      onChange={(e) => {
                        const val = e.target.value
                        setSettings((prev) => {
                          const next = { ...prev.language_assignments }
                          if (val) next[lang.code] = val
                          else delete next[lang.code]
                          return { ...prev, language_assignments: next }
                        })
                      }}
                      className="h-8 w-52 rounded-md border border-border bg-muted px-2.5 text-xs text-foreground"
                    >
                      <option value="">Use default agent</option>
                      {members.map((m) => (
                        <option key={m.user_id} value={m.user_id}>
                          {m.full_name}
                        </option>
                      ))}
                    </select>
                  </div>
                ))}
              </div>

              <div className="space-y-3">
                <div className="flex items-center gap-2">
                  <Tag className="h-4 w-4 text-primary" />
                  <h4 className="text-xs font-semibold text-foreground">
                    Topic-based assignment
                  </h4>
                </div>
                {settings.topic_assignments.map((rule) => {
                  const agentName =
                    members.find((m) => m.user_id === rule.agent_id)
                      ?.full_name ?? rule.agent_id
                  return (
                    <div
                      key={rule.id}
                      className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs"
                    >
                      <div className="min-w-0">
                        <p className="font-medium text-foreground">
                          {rule.topic} →{' '}
                          <span className="text-primary">{agentName}</span>
                        </p>
                        {rule.keywords.length > 0 && (
                          <p className="truncate text-[11px] text-muted-foreground">
                            Keywords: {rule.keywords.join(', ')}
                          </p>
                        )}
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        onClick={() => removeTopicRule(rule.id)}
                        className="h-7 w-7 text-muted-foreground hover:text-red-400"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  )
                })}
                <div className="space-y-2 rounded-lg border border-dashed border-border p-3">
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <Input
                      value={newTopic}
                      onChange={(e) => setNewTopic(e.target.value)}
                      placeholder="Topic (e.g. Returns)"
                      className="h-8 border-border bg-muted text-xs text-foreground"
                    />
                    <select
                      value={newTopicAgentId}
                      onChange={(e) => setNewTopicAgentId(e.target.value)}
                      className="h-8 rounded-md border border-border bg-muted px-2 text-xs text-foreground"
                    >
                      <option value="">Select agent…</option>
                      {members.map((m) => (
                        <option key={m.user_id} value={m.user_id}>
                          {m.full_name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="flex gap-2">
                    <Input
                      value={newKeywords}
                      onChange={(e) => setNewKeywords(e.target.value)}
                      placeholder="Keywords (comma-separated)"
                      className="h-8 flex-1 border-border bg-muted text-xs text-foreground"
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={addTopicRule}
                      className="h-8 border-border text-xs"
                    >
                      <Plus className="mr-1 h-3.5 w-3.5" />
                      Add
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
