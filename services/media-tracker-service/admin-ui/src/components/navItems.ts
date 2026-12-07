export interface NavItem {
  to: string;
  label: string;
}

/** Shared primary navigation used by the desktop top bar and mobile tabs. */
export const NAV_ITEMS: readonly NavItem[] = [
  { to: '/queue', label: 'Queue' },
  { to: '/approved', label: 'Approved' },
  { to: '/skipped', label: 'Skipped' },
  { to: '/issues', label: 'Issues' },
  { to: '/settings', label: 'Settings' },
];
