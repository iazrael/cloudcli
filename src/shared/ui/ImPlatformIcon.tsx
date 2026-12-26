import type { ImPlatform } from '@/shared/types';
import { cn } from '@/shared/utils';

type ImPlatformIconProps = {
  platform: ImPlatform;
  className?: string;
  /** Accessible name; when set the svg is exposed as an image (role="img") instead of hidden from the a11y tree. */
  ariaLabel?: string;
};

/**
 * Brand icons for supported Bot IM channel platforms (Slack and WeChat).
 * Consumers: the bots module (`BotImChannelsTab`, `WeixinLoginCard`) and the
 * sidebar module's session lists, which mark IM-originated sessions with the
 * platform their conversation is bound to.
 */
export function ImPlatformIcon({ platform, className, ariaLabel }: ImPlatformIconProps) {
  const accessibilityProps = ariaLabel
    ? { role: 'img' as const, 'aria-label': ariaLabel }
    : { 'aria-hidden': true as const };

  if (platform === 'weixin') {
    return (
      <svg
        {...accessibilityProps}
        viewBox="0 0 24 24"
        fill="#07C160"
        className={cn('h-4 w-4 shrink-0', className)}
      >
        <path d="M9.5 4C5.36 4 2 6.86 2 10.4c0 2.02 1.1 3.82 2.82 5L4.1 17.8l2.58-1.29c.88.24 1.83.39 2.82.39.32 0 .64-.02.95-.05-.2-.6-.31-1.23-.31-1.89 0-3.36 3.07-6.08 6.86-6.08.28 0 .56.02.83.05C17.16 6.07 13.68 4 9.5 4zm-2.4 4.9a1 1 0 1 1 0-2 1 1 0 0 1 0 2zm4.8 0a1 1 0 1 1 0-2 1 1 0 0 1 0 2z" />
        <path d="M17 10.1c-3.31 0-6 2.27-6 5.08 0 2.8 2.69 5.07 6 5.07.77 0 1.5-.12 2.18-.34l2.02 1.01-.56-1.88C21.48 18.14 23 16.77 23 15.18c0-2.81-2.69-5.08-6-5.08zm-2 4.1a.85.85 0 1 1 0-1.7.85.85 0 0 1 0 1.7zm4 0a.85.85 0 1 1 0-1.7.85.85 0 0 1 0 1.7z" />
      </svg>
    );
  }

  return (
    <svg
      {...accessibilityProps}
      viewBox="0 0 24 24"
      fill="none"
      className={cn('h-4 w-4 shrink-0', className)}
    >
      <path d="M6 15a2 2 0 1 1-2-2h2v2zm1 0a2 2 0 1 1 4 0v5a2 2 0 1 1-4 0v-5z" fill="#E01E5A" />
      <path d="M9 6a2 2 0 1 1 2-2v2H9zm0 1a2 2 0 1 1 0 4H4a2 2 0 1 1 0-4h5z" fill="#36C5F0" />
      <path d="M18 9a2 2 0 1 1 2 2h-2V9zm-1 0a2 2 0 1 1-4 0V4a2 2 0 1 1 4 0v5z" fill="#2EB67D" />
      <path d="M15 18a2 2 0 1 1-2 2v-2h2zm0-1a2 2 0 1 1 0-4h5a2 2 0 1 1 0 4h-5z" fill="#ECB22E" />
    </svg>
  );
}
