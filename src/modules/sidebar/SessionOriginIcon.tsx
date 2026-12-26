import { Bot, CalendarClock } from 'lucide-react';

import type { ProjectSession, SidebarProjectListProps } from '@/shared/types';
import { ImPlatformIcon } from '@/shared/ui';

type Props = {
  session: Pick<ProjectSession, 'imChannelType' | 'scheduledJobId'>;
  /** Translates the accessible label; the list components pass their `t` down like every other row text. */
  t: SidebarProjectListProps['t'];
  compact?: boolean;
};

/** SidebarSessionItem and SidebarRecentConversations show the most specific Bot origin. */
export function SessionOriginIcon({ session, t, compact = false }: Props) {
  const size = compact ? 'h-2.5 w-2.5 flex-shrink-0' : 'h-3 w-3 flex-shrink-0';
  if (session.imChannelType) {
    return (
      <ImPlatformIcon
        platform={session.imChannelType}
        className={size}
        ariaLabel={t(session.imChannelType === 'weixin' ? 'sessionOrigin.weixin' : 'sessionOrigin.slack')}
      />
    );
  }
  if (session.scheduledJobId) {
    return <CalendarClock aria-label={t('sessionOrigin.scheduledJob')} className={`${size} text-amber-500`} />;
  }
  return <Bot aria-label={t('sessionOrigin.bot')} className={compact ? size : `${size} text-primary/75`} />;
}
