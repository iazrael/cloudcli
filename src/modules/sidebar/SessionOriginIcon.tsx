import { Bot, CalendarClock } from 'lucide-react';

import type { ProjectSession } from '@/shared/types';
import { ImPlatformIcon } from '@/shared/ui';

type Props = {
  session: Pick<ProjectSession, 'imChannelType' | 'scheduledJobId'>;
  compact?: boolean;
};

/** SidebarSessionItem and SidebarRecentConversations show the most specific Bot origin. */
export function SessionOriginIcon({ session, compact = false }: Props) {
  const size = compact ? 'h-2.5 w-2.5 flex-shrink-0' : 'h-3 w-3 flex-shrink-0';
  if (session.imChannelType) {
    return (
      <ImPlatformIcon
        platform={session.imChannelType}
        className={size}
        ariaLabel={session.imChannelType === 'weixin' ? 'WeChat' : 'Slack'}
      />
    );
  }
  if (session.scheduledJobId) {
    return <CalendarClock aria-label="Scheduled job" className={`${size} text-amber-500`} />;
  }
  return <Bot aria-label="Bot" className={compact ? size : `${size} text-primary/75`} />;
}
