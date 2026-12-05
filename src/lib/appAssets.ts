import locateIcon from '../assets/apps/locate.png';
import rawIcon from '../assets/apps/raw.png';
import readyIcon from '../assets/apps/ready.png';
import selectIcon from '../assets/apps/select.png';
import timelapseIcon from '../assets/apps/timelapse.png';
import type { AppId } from '../types/apps';

export const APP_ICONS: Record<AppId, string> = {
  ready: readyIcon,
  select: selectIcon,
  locate: locateIcon,
  raw: rawIcon,
  timelapse: timelapseIcon,
};

/** Formats a registry download URL into a compact host + path label for the setup menu. */
export function formatGetUrlDisplay(url: string): string {
  return url
    .replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '')
    .replace(/\/+$/, '');
}
