export interface HandoffTopicRule {
  id: string;
  topic: string;
  keywords: string[];
  agent_id: string;
}

export interface HandoffSettingsData {
  whatsapp_notifications_enabled: boolean;
  default_agent_id: string | null;
  notification_template_name: string;
  notification_template_language: string;
  /** Map of language code (e.g. 'en', 'ar', 'hi') -> agent user_id */
  language_assignments: Record<string, string>;
  /** Topic keyword rules -> agent user_id */
  topic_assignments: HandoffTopicRule[];
}

export interface HandoffMemberPhone {
  user_id: string;
  full_name: string;
  email: string | null;
  account_role: string;
  notification_phone: string | null;
}

export interface HandoffDeliveryRecord {
  id: string;
  conversation_id: string | null;
  agent_user_id: string | null;
  agent_name?: string | null;
  agent_phone: string | null;
  template_name: string | null;
  status: 'pending' | 'sent' | 'delivered' | 'read' | 'failed';
  whatsapp_message_id: string | null;
  error_message: string | null;
  summary_preview?: string | null;
  created_at: string;
  source?: 'whatsapp' | 'crm_fallback';
}

export const DEFAULT_HANDOFF_SETTINGS: HandoffSettingsData = {
  whatsapp_notifications_enabled: false,
  default_agent_id: null,
  notification_template_name: 'bp_agent_handoff_en',
  notification_template_language: 'en',
  language_assignments: {},
  topic_assignments: [],
};

export const HANDOFF_LANGUAGES = [
  { code: 'en', label: 'English' },
  { code: 'ar', label: 'Arabic (العربية)' },
  { code: 'hi', label: 'Hindi / Urdu' },
] as const;

export function normalizeHandoffSettings(raw: unknown): HandoffSettingsData {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_HANDOFF_SETTINGS };
  }
  const obj = raw as Record<string, unknown>;
  const langMap: Record<string, string> = {};
  if (obj.language_assignments && typeof obj.language_assignments === 'object') {
    for (const [k, v] of Object.entries(obj.language_assignments as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim()) {
        langMap[k.trim().toLowerCase()] = v.trim();
      }
    }
  }

  const topics: HandoffTopicRule[] = [];
  if (Array.isArray(obj.topic_assignments)) {
    for (const item of obj.topic_assignments) {
      if (!item || typeof item !== 'object') continue;
      const r = item as Record<string, unknown>;
      const topic = typeof r.topic === 'string' ? r.topic.trim() : '';
      const agentId = typeof r.agent_id === 'string' ? r.agent_id.trim() : '';
      const keywords = Array.isArray(r.keywords)
        ? r.keywords
            .map((k) => (typeof k === 'string' ? k.trim() : ''))
            .filter(Boolean)
        : [];
      if (topic && agentId) {
        topics.push({
          id: typeof r.id === 'string' && r.id ? r.id : `topic-${topics.length + 1}`,
          topic,
          keywords,
          agent_id: agentId,
        });
      }
    }
  }

  return {
    whatsapp_notifications_enabled: Boolean(obj.whatsapp_notifications_enabled),
    default_agent_id:
      typeof obj.default_agent_id === 'string' && obj.default_agent_id.trim()
        ? obj.default_agent_id.trim()
        : null,
    notification_template_name:
      typeof obj.notification_template_name === 'string' &&
      obj.notification_template_name.trim()
        ? obj.notification_template_name.trim()
        : DEFAULT_HANDOFF_SETTINGS.notification_template_name,
    notification_template_language:
      typeof obj.notification_template_language === 'string' &&
      obj.notification_template_language.trim()
        ? obj.notification_template_language.trim()
        : DEFAULT_HANDOFF_SETTINGS.notification_template_language,
    language_assignments: langMap,
    topic_assignments: topics,
  };
}

/** Basic E.164 phone validator (7–15 digits, optional leading +). */
export function isValidNotificationPhone(phone: string): boolean {
  const cleaned = phone.trim().replace(/[\s()-]+/g, '');
  if (!cleaned) return true; // empty = cleared
  return /^\+?[1-9]\d{6,14}$/.test(cleaned);
}

/** Build the authenticated deep link used by the WhatsApp handoff "Open conversation" button. */
export function buildConversationDeepLink(
  baseUrl: string,
  conversationId: string,
): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  return `${trimmed}/inbox?c=${encodeURIComponent(conversationId.trim())}`;
}

/**
 * Deterministic responsible-agent lookup:
 *   1. Topic match (exact topic or keyword substring)
 *   2. Language match
 *   3. Default designated agent
 */
export function resolveHandoffAssignee(
  settings: HandoffSettingsData,
  context: { language?: string | null; topic?: string | null; text?: string | null },
): { agentId: string | null; matchedBy: 'topic' | 'language' | 'default' | 'none' } {
  const topicLower = (context.topic ?? '').trim().toLowerCase();
  const textLower = (context.text ?? '').trim().toLowerCase();

  for (const rule of settings.topic_assignments) {
    if (!rule.agent_id) continue;
    if (topicLower && rule.topic.toLowerCase() === topicLower) {
      return { agentId: rule.agent_id, matchedBy: 'topic' };
    }
    if (
      textLower &&
      rule.keywords.some((kw) => kw && textLower.includes(kw.toLowerCase()))
    ) {
      return { agentId: rule.agent_id, matchedBy: 'topic' };
    }
  }

  const lang = (context.language ?? '').trim().toLowerCase().split(/[-_]/)[0];
  if (lang && settings.language_assignments[lang]) {
    return { agentId: settings.language_assignments[lang], matchedBy: 'language' };
  }

  if (settings.default_agent_id) {
    return { agentId: settings.default_agent_id, matchedBy: 'default' };
  }

  return { agentId: null, matchedBy: 'none' };
}
