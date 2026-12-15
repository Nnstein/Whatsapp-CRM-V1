/**
 * Shared display config for message_templates.status.
 *
 * The DB stores Meta's raw enum (DRAFT / APPROVED / PENDING / REJECTED /
 * PAUSED / DISABLED / IN_APPEAL / PENDING_DELETION) — the UI maps it to
 * a human label + theme badge classes here so the template manager,
 * inbox picker, and broadcast picker stay aligned.
 *
 * Tuned for contrast on both light-first surfaces and dark mode.
 */

import type { MessageTemplateStatus } from '@/types';

export interface TemplateStatusDisplay {
  label: string;
  classes: string;
}

export const templateStatusConfig: Record<
  MessageTemplateStatus,
  TemplateStatusDisplay
> = {
  DRAFT: {
    label: 'Draft',
    classes: 'bg-muted/80 text-muted-foreground border-border',
  },
  PENDING: {
    label: 'Pending',
    classes: 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20',
  },
  APPROVED: {
    label: 'Approved',
    classes: 'bg-primary-soft text-primary border-primary/20',
  },
  REJECTED: {
    label: 'Rejected',
    classes: 'bg-red-500/10 text-red-600 dark:text-red-400 border-red-500/20',
  },
  PAUSED: {
    label: 'Paused',
    classes: 'bg-orange-500/10 text-orange-600 dark:text-orange-400 border-orange-500/20',
  },
  DISABLED: {
    label: 'Disabled',
    classes: 'bg-red-500/10 text-red-600 dark:text-red-400 border-red-500/20',
  },
  IN_APPEAL: {
    label: 'In Appeal',
    classes: 'bg-blue-500/10 text-blue-600 dark:text-blue-400 border-blue-500/20',
  },
  PENDING_DELETION: {
    label: 'Pending Deletion',
    classes: 'bg-muted/80 text-muted-foreground border-border',
  },
};
