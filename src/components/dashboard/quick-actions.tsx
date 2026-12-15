"use client"

import Link from 'next/link'
import { UserPlus, Briefcase, Radio, Zap } from 'lucide-react'
import type { ComponentType } from 'react'
import { cn } from '@/lib/utils'

interface Action {
  label: string
  href: string
  icon: ComponentType<{ className?: string }>
  tint: string
}

const ACTIONS: Action[] = [
  { label: 'New Contact', href: '/contacts', icon: UserPlus, tint: 'bg-primary-soft text-primary' },
  { label: 'New Deal', href: '/pipelines', icon: Briefcase, tint: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400' },
  { label: 'New Broadcast', href: '/broadcasts/new', icon: Radio, tint: 'bg-amber-500/10 text-amber-600 dark:text-amber-400' },
  { label: 'New Automation', href: '/automations/new', icon: Zap, tint: 'bg-violet-500/10 text-violet-600 dark:text-violet-400' },
]

export function QuickActions() {
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
      {ACTIONS.map((a) => {
        const Icon = a.icon
        return (
          <Link
            key={a.href}
            href={a.href}
            className="group flex items-center gap-3 rounded-xl border border-border bg-card p-3 shadow-xs transition-all hover:border-primary/40 hover:bg-card hover:shadow-sm"
          >
            <div className={cn("flex h-9 w-9 shrink-0 items-center justify-center rounded-xl transition-transform group-hover:scale-105", a.tint)}>
              <Icon className="h-4 w-4" />
            </div>
            <span className="font-heading text-sm font-semibold tracking-tight text-foreground">{a.label}</span>
          </Link>
        )
      })}
    </div>
  )
}
