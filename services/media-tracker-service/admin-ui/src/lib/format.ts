/** Human-readable formatting helpers shared by the admin UI. */

const dateTimeFormatter = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
});

const relativeFormatter = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });

/** Formats an ISO-8601 timestamp, falling back to the raw value if unparseable. */
export function formatDateTime(value: string | null | undefined): string {
  if (value === null || value === undefined || value === '') return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return dateTimeFormatter.format(date);
}

/** Formats an ISO-8601 timestamp as "3 hours ago" for recent values. */
export function formatRelativeTime(value: string | null | undefined, now = Date.now()): string {
  if (value === null || value === undefined || value === '') return '—';
  const time = Date.parse(value);
  if (Number.isNaN(time)) return value;

  const differenceSeconds = Math.round((time - now) / 1000);
  const magnitude = Math.abs(differenceSeconds);

  if (magnitude < 60) return relativeFormatter.format(differenceSeconds, 'second');
  if (magnitude < 3_600) return relativeFormatter.format(Math.round(differenceSeconds / 60), 'minute');
  if (magnitude < 86_400) return relativeFormatter.format(Math.round(differenceSeconds / 3_600), 'hour');
  if (magnitude < 2_592_000) {
    return relativeFormatter.format(Math.round(differenceSeconds / 86_400), 'day');
  }
  if (magnitude < 31_536_000) {
    return relativeFormatter.format(Math.round(differenceSeconds / 2_592_000), 'month');
  }
  return relativeFormatter.format(Math.round(differenceSeconds / 31_536_000), 'year');
}

const SIZE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const;

/** Formats a byte count with binary units, e.g. `12.4 MB`. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';

  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < SIZE_UNITS.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }

  const unit = SIZE_UNITS[unitIndex] ?? 'B';
  const digits = unitIndex === 0 || value >= 10 ? 0 : 1;
  return `${value.toFixed(digits)} ${unit}`;
}

/** Formats a count with locale-aware thousands separators. */
export function formatNumber(value: number): string {
  return new Intl.NumberFormat().format(value);
}
