import { describe, expect, it } from 'vitest';
import {
  buildConversationDeepLink,
  DEFAULT_HANDOFF_SETTINGS,
  isValidNotificationPhone,
  normalizeHandoffSettings,
  resolveHandoffAssignee,
} from './settings';

describe('Handoff settings helpers', () => {
  it('normalizes partial and malformed settings safely', () => {
    expect(normalizeHandoffSettings(null)).toEqual(DEFAULT_HANDOFF_SETTINGS);

    const parsed = normalizeHandoffSettings({
      whatsapp_notifications_enabled: true,
      default_agent_id: 'agent-default',
      notification_template_name: 'bp_agent_handoff_en',
      notification_template_language: 'en',
      language_assignments: { AR: 'agent-ar', en: '  agent-en ' },
      topic_assignments: [
        {
          id: 't1',
          topic: 'Returns',
          keywords: ['refund', 'return'],
          agent_id: 'agent-returns',
        },
        { topic: '', agent_id: 'ignored' },
      ],
    });

    expect(parsed.whatsapp_notifications_enabled).toBe(true);
    expect(parsed.language_assignments).toEqual({
      ar: 'agent-ar',
      en: 'agent-en',
    });
    expect(parsed.topic_assignments).toHaveLength(1);
    expect(parsed.topic_assignments[0].topic).toBe('Returns');
  });

  it('validates E.164 agent notification phones', () => {
    expect(isValidNotificationPhone('+96550001234')).toBe(true);
    expect(isValidNotificationPhone('96550001234')).toBe(true);
    expect(isValidNotificationPhone('')).toBe(true);
    expect(isValidNotificationPhone('123')).toBe(false);
    expect(isValidNotificationPhone('not-a-phone')).toBe(false);
  });

  it('builds the authenticated conversation deep link', () => {
    expect(
      buildConversationDeepLink(
        'https://whatsapp-crm-v1.onrender.com/',
        '11111111-2222-3333-4444-555555555555',
      ),
    ).toBe(
      'https://whatsapp-crm-v1.onrender.com/inbox?c=11111111-2222-3333-4444-555555555555',
    );
  });

  it('resolves assignee in priority order: topic -> language -> default', () => {
    const settings = normalizeHandoffSettings({
      default_agent_id: 'agent-default',
      language_assignments: { ar: 'agent-ar', en: 'agent-en' },
      topic_assignments: [
        {
          id: 't1',
          topic: 'Returns',
          keywords: ['refund', 'return', 'استرجاع'],
          agent_id: 'agent-returns',
        },
      ],
    });

    expect(
      resolveHandoffAssignee(settings, {
        language: 'ar',
        text: 'I want a refund please',
      }),
    ).toEqual({ agentId: 'agent-returns', matchedBy: 'topic' });

    expect(
      resolveHandoffAssignee(settings, {
        language: 'ar_KW',
        text: 'مرحبا',
      }),
    ).toEqual({ agentId: 'agent-ar', matchedBy: 'language' });

    expect(
      resolveHandoffAssignee(settings, {
        language: 'fr',
        text: 'Bonjour',
      }),
    ).toEqual({ agentId: 'agent-default', matchedBy: 'default' });
  });
});
