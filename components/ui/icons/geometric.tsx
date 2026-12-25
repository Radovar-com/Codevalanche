import { useId } from "react"
import { outline, type IconProps } from "./icon"

/*
 * Studio grid: 24 units, round joins, 1.6-unit contour. Most silhouettes
 * occupy an 18-unit envelope. Circular forms and diagonals are given room
 * at the extrema so they read at the same weight as flat edges.
 */
export const geometry = {
  SmilePlus: outline(<><path d="M19.9 11.2a8.2 8.2 0 1 1-7.1-7.1M18.25 3.25v5.5M15.5 6H21M8.6 14.1a4.1 4.1 0 0 0 6.8 0" /><circle cx="9.4" cy="10.2" r=".95" fill="currentColor" stroke="none" /><circle cx="14.6" cy="10.2" r=".95" fill="currentColor" stroke="none" /></>),
  Bell: outline(<><path d="M5 16.75h14c-1.16-1.2-1.75-2.55-1.75-4.15V9a5.25 5.25 0 0 0-10.5 0v3.6C6.75 14.2 6.16 15.55 5 16.75Z" /><path d="M10 19.5a2.35 2.35 0 0 0 4 0" /></>),
  Camera: outline(<><path d="M5.75 6.75h2.3l1-1.55a1.7 1.7 0 0 1 1.43-.8h3.04a1.7 1.7 0 0 1 1.43.8l1 1.55h2.3A2.75 2.75 0 0 1 21 9.5v6.75A2.75 2.75 0 0 1 18.25 19H5.75A2.75 2.75 0 0 1 3 16.25V9.5a2.75 2.75 0 0 1 2.75-2.75Z" /><circle cx="12" cy="12.6" r="3.25" /></>),
  Download: outline(<path d="M12 3.75v10.5m-4-4 4 4 4-4M4.5 14.75v2.5A2.75 2.75 0 0 0 7.25 20h9.5a2.75 2.75 0 0 0 2.75-2.75v-2.5" />),
  ExternalLink: outline(<path d="M13.25 4.5h6.25v6.25m0-6.25-8.25 8.25M10 6.5H7A2.5 2.5 0 0 0 4.5 9v8A2.5 2.5 0 0 0 7 19.5h8a2.5 2.5 0 0 0 2.5-2.5v-3" />),
  GitBranch: outline(<><path d="M7 9v6.5m0 0c0-4.85 1.95-6.5 6.8-6.5" /><circle cx="7" cy="6.5" r="2.25" /><circle cx="7" cy="18" r="2.25" /><circle cx="16.5" cy="9" r="2.25" /></>),
  LayoutGrid: outline(<><rect x="4.25" y="4.25" width="6" height="6" rx="1.6" /><rect x="13.75" y="4.25" width="6" height="6" rx="1.6" /><rect x="4.25" y="13.75" width="6" height="6" rx="1.6" /><rect x="13.75" y="13.75" width="6" height="6" rx="1.6" /></>),
  PictureInPicture2: outline(<><rect x="3.25" y="4.75" width="17.5" height="14.5" rx="2.5" /><rect x="12.15" y="11.75" width="5.9" height="4.35" rx=".95" fill="currentColor" stroke="none" /></>),
  ShieldAlert: outline(<><path d="M12 3.5 19.5 6v5.1c0 4.1-3 7.1-7.5 9.4-4.5-2.3-7.5-5.3-7.5-9.4V6Z" /><path d="M12 8.25v3.85" /><circle cx="12" cy="15.1" r=".9" fill="currentColor" stroke="none" /></>),
  Terminal: outline(<path d="m5.5 7 4.5 4.5L5.5 16m7.5 1h5.5" />),
  SquareTerminal: outline(<><rect x="3.25" y="4.75" width="17.5" height="14.5" rx="2.5" /><path d="m7.1 9 2.85 2.85-2.85 2.9M13 15h3.9" /></>),
  Volume2: outline(<><path d="M4 9.2h3.2l4.8-4v13.6l-4.8-4H4Zm11.6-.45a4.7 4.7 0 0 1 0 6.5m2.55-9a8.2 8.2 0 0 1 0 11.5" /></>),
  WandSparkles: outline(<><path d="m7 18-1.05-1.05a1.25 1.25 0 0 1 0-1.77l7.9-7.9a1.25 1.25 0 0 1 1.77 0l1.05 1.05a1.25 1.25 0 0 1 0 1.77l-7.9 7.9A1.25 1.25 0 0 1 7 18Zm5-8.85 2.85 2.85M6.75 3.25v4.5M4.5 5.5H9m10.25-.25v-3m-1.5 1.5h3M18.5 16v4m-2-2h4" /></>),
  Search: outline(<><circle cx="10.75" cy="10.75" r="5.75" /><path d="m15 15 4.25 4.25" /></>),
  Filter: outline(<path d="M4.75 6.75h14.5M7.25 12h9.5m-7 5.25h4.5" />),
  Plus: outline(<path d="M12 5.25v13.5M5.25 12h13.5" />),
  X: outline(<path d="m6.75 6.75 10.5 10.5m0-10.5L6.75 17.25" />),
  Check: outline(<path d="m5.25 12.25 4.45 4.45 9.05-9.15" />),
  ChevronDown: outline(<path d="m6.75 9.5 5.25 5.25 5.25-5.25" />),
  ChevronUp: outline(<path d="m6.75 14.5 5.25-5.25 5.25 5.25" />),
  ChevronLeft: outline(<path d="m14.5 6.75-5.25 5.25 5.25 5.25" />),
  ChevronRight: outline(<path d="m9.5 6.75 5.25 5.25-5.25 5.25" />),
  ArrowUp: outline(<path d="M12 19V5m-5.25 5.25L12 5l5.25 5.25" />),
  ArrowLeft: outline(<path d="M19 12H5m5.25-5.25L5 12l5.25 5.25" />),
  ArrowRight: outline(<path d="M5 12h14m-5.25-5.25L19 12l-5.25 5.25" />),
  ArrowDown: outline(<path d="M12 5v14m-5.25-5.25L12 19l5.25-5.25" />),
  PanelLeft: outline(<><rect x="3.25" y="4.75" width="17.5" height="14.5" rx="2.5" /><path d="M9 5v14" /></>),
  PanelRight: outline(<><rect x="3.25" y="4.75" width="17.5" height="14.5" rx="2.5" /><path d="M15 5v14" /></>),
  Ellipsis: outline(<g fill="currentColor" stroke="none"><circle cx="5.5" cy="12" r="1.3" /><circle cx="12" cy="12" r="1.3" /><circle cx="18.5" cy="12" r="1.3" /></g>),
  EllipsisVertical: outline(<g fill="currentColor" stroke="none"><circle cx="12" cy="5.5" r="1.3" /><circle cx="12" cy="12" r="1.3" /><circle cx="12" cy="18.5" r="1.3" /></g>),
  Folder: outline(<path d="M3.5 8a2.5 2.5 0 0 1 2.5-2.5h3.2a2 2 0 0 1 1.42.59l1.1 1.1a2 2 0 0 0 1.42.59H18A2.5 2.5 0 0 1 20.5 10.3V16a2.5 2.5 0 0 1-2.5 2.5H6A2.5 2.5 0 0 1 3.5 16Z" />),
  FolderOpen: outline(<path d="M4.1 18.15 6.3 11a1.8 1.8 0 0 1 1.72-1.25H19a1.5 1.5 0 0 1 1.44 1.92l-1.55 5.32a2.1 2.1 0 0 1-2.02 1.51H6a2.5 2.5 0 0 1-2.5-2.5V8A2.5 2.5 0 0 1 6 5.5h3.2a2 2 0 0 1 1.42.59l1.1 1.1" />),
  Mail: outline(<><rect x="3.25" y="5.75" width="17.5" height="12.5" rx="2.5" /><path d="m4 7 6.9 5a1.9 1.9 0 0 0 2.2 0L20 7" /></>),
  MessageSquare: outline(<path d="M20.5 7.5v6a3 3 0 0 1-3 3h-6l-4.8 3a.9.9 0 0 1-1.37-.77V16.4a3 3 0 0 1-1.83-2.76V7.5a3 3 0 0 1 3-3h11a3 3 0 0 1 3 3Z" />),
  SquarePen: outline(<><path d="M11 5H7a2.5 2.5 0 0 0-2.5 2.5v9A2.5 2.5 0 0 0 7 19h9a2.5 2.5 0 0 0 2.5-2.5v-4" /><path d="m11 12.75.5-2.85 5.2-5.2a1.8 1.8 0 0 1 2.55 2.55l-5.2 5.2Z" /></>),
  Paperclip: outline(<path d="m8.25 13.7 6.07-6.12a2.05 2.05 0 0 1 2.9 2.9l-7.28 7.34a3.75 3.75 0 0 1-5.3-5.3l8.36-8.43a4.72 4.72 0 0 1 6.67 6.67l-7.35 7.43" />),
  Send: outline(<path d="M19.6 4.45 4.2 10.3a.8.8 0 0 0 .08 1.52l6.1 1.63 1.68 6.15a.8.8 0 0 0 1.52.08L19.6 4.45Zm-9.2 9 4.7-4.7" />),
  Play: outline(<path fill="currentColor" stroke="none" d="M7.5 5.45a1 1 0 0 1 1.52-.85l10.1 6.55a1 1 0 0 1 0 1.7L9.02 19.4a1 1 0 0 1-1.52-.85Z" />),
  Pause: outline(<g fill="currentColor" stroke="none"><rect x="6.25" y="4.75" width="3.6" height="14.5" rx="1.25" /><rect x="14.15" y="4.75" width="3.6" height="14.5" rx="1.25" /></g>),
  StopPlayback: outline(<rect x="5" y="5" width="14" height="14" rx="3" fill="currentColor" stroke="none" />),
  Mic: outline(<><rect x="9" y="3.25" width="6" height="11" rx="3" /><path d="M6 11.5a6 6 0 0 0 12 0M12 17.5v3.25m-2.75 0h5.5" /></>),
  MicOff: outline(<path d="m4 4 16 16M9 9v2a3 3 0 0 0 4.9 2.32M9.5 4.65A3 3 0 0 1 15 6.25v4.3m-9 .95a6 6 0 0 0 9.9 4.55M18 11.5a6 6 0 0 1-.3 1.9M12 17.5v3.25m-2.75 0h5.5" />),
  AudioLines: outline(<path d="M4.5 10v4M8.25 7.75v8.5M12 4.75v14.5m3.75-11.5v8.5M19.5 10v4" />),
  Shield: outline(<path d="M12 3.5 19.5 6v5.1c0 4.1-3 7.1-7.5 9.4-4.5-2.3-7.5-5.3-7.5-9.4V6Z" />),
  ShieldCheck: outline(<><path d="M12 3.5 19.5 6v5.1c0 4.1-3 7.1-7.5 9.4-4.5-2.3-7.5-5.3-7.5-9.4V6Z" /><path d="m8.75 11.75 2.25 2.25 4.25-4.25" /></>),
  Warning: outline(<><path d="M10.45 5.45a1.8 1.8 0 0 1 3.1 0l6.65 11.4A1.8 1.8 0 0 1 18.65 19H5.35a1.8 1.8 0 0 1-1.55-2.15Z" /><path d="M12 9.2v3.65" /><circle cx="12" cy="16" r=".92" fill="currentColor" stroke="none" /></>),
  CircleAlert: outline(<><circle cx="12" cy="12" r="8.4" /><path d="M12 7.75v4.7" /><circle cx="12" cy="16" r="0.95" fill="currentColor" stroke="none" /></>),
  CircleCheck: outline(<><circle cx="12" cy="12" r="8.4" /><path d="m8 12 2.65 2.65L16 9.3" /></>),
  CircleDashed: outline(<circle cx="12" cy="12" r="8.15" strokeDasharray="2.8 3.6" />),
  StatusPending: outline(<><circle cx="12" cy="12" r="8.15" /><path d="M12 6.25a5.75 5.75 0 0 1 0 11.5Z" fill="currentColor" stroke="none" /></>),
  StatusQueued: outline(<g fill="currentColor" stroke="none">
    <circle cx="12" cy="4.5" r="1.15" /><circle cx="17.3" cy="6.7" r="1.15" /><circle cx="19.5" cy="12" r="1.15" /><circle cx="17.3" cy="17.3" r="1.15" />
    <circle cx="12" cy="19.5" r="1.15" /><circle cx="6.7" cy="17.3" r="1.15" /><circle cx="4.5" cy="12" r="1.15" /><circle cx="6.7" cy="6.7" r="1.15" />
  </g>),
  StatusDot: outline(<circle cx="12" cy="12" r="4.25" fill="currentColor" stroke="none" />),
  StatusStopped: outline(<path fill="currentColor" stroke="none" fillRule="evenodd" d="M9 3.8h6l5.2 5.2v6L15 20.2H9L3.8 15V9Zm-1 7.35h8v1.7H8Z" />),
  StatusWorking: outline(<><circle cx="12" cy="12" r="8.15" strokeOpacity=".25" /><path className="cv-status-icon-arc" d="M12 3.85a8.15 8.15 0 0 1 8.15 8.15" /></>),
  StatusDone: outline(<path fill="currentColor" stroke="none" fillRule="evenodd" d="M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18Zm-4.67 8.58a.8.8 0 0 1 1.13 0l2.24 2.24 4.65-4.65a.8.8 0 0 1 1.13 1.13l-5.22 5.22a.8.8 0 0 1-1.13 0l-2.8-2.81a.8.8 0 0 1 0-1.13Z" />),
  StatusError: outline(<path fill="currentColor" stroke="none" fillRule="evenodd" d="M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18ZM8.9 8.9a.8.8 0 0 1 1.13 0L12 10.87l1.97-1.97a.8.8 0 1 1 1.13 1.13L13.13 12l1.97 1.97a.8.8 0 1 1-1.13 1.13L12 13.13l-1.97 1.97a.8.8 0 1 1-1.13-1.13L10.87 12 8.9 10.03a.8.8 0 0 1 0-1.13Z" />),
  YouTubeBrand: outline(<><rect x="2" y="5" width="20" height="14" rx="3.75" fill="var(--cv-color-video-brand)" stroke="none" /><path d="m10 8.75 5.5 3.25-5.5 3.25z" fill="var(--cv-color-brand-on-dark)" stroke="none" /></>),
} as const


export function BrowserCursorDrawing({ gradient, ...props }: IconProps) {
  const id = useId()
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" stroke="var(--cv-surface)" strokeLinejoin="round" {...props}>
      {gradient ? <defs><linearGradient id={id} gradientUnits="userSpaceOnUse" {...gradient.vector}>
        {gradient.stops.map((stop, index) => <stop key={index} offset={stop.offset} stopColor={stop.color} />)}
      </linearGradient></defs> : null}
      <path d="M4.25 3 19.5 13.75l-7.15 1.65-3.65 5.55Z" fill={gradient ? "url(#" + id + ")" : undefined} />
    </svg>
  )
}
