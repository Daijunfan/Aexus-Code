import kali from '../assets/os/kali.svg'
import apple from '../assets/os/macos-device.svg'

type OsKind='windows'|'macos'|'kali'|'ubuntu'|'debian'|'enterprise-linux'|'linux'

const LABELS:Record<OsKind,string>={windows:'Windows',macos:'macOS',kali:'Kali',ubuntu:'Ubuntu',debian:'Debian','enterprise-linux':'Enterprise Linux',linux:'Linux'}

export function TeamOSIcon({os,distribution,hint}:{os:'linux'|'macos'|'windows';distribution?:string;hint?:string}) {
  const source=`${distribution ?? ''} ${hint ?? ''}`
  const kind:OsKind=os==='windows'?'windows':os==='macos'?'macos':/\bkali\b/i.test(source)?'kali':/\bubuntu\b/i.test(source)?'ubuntu':/\bdebian\b/i.test(source)?'debian':/\b(centos|rocky|alma|rhel|redhat|fedora)\b/i.test(source)?'enterprise-linux':'linux'
  const label=LABELS[kind]
  return <span className={`team-os team-os-${kind}`} data-os={kind} title={label} aria-label={label}>
    {kind==='macos'?<span className="team-os-apple" style={{maskImage:`url("${apple}")`,WebkitMaskImage:`url("${apple}")`}} aria-hidden="true"/>:kind==='kali'?<img src={kali} alt=""/>:kind==='windows'?<svg viewBox="0 0 32 32" aria-hidden="true"><rect x="3" y="3" width="12" height="12" rx="1.5" fill="#0078D4"/><rect x="17" y="3" width="12" height="12" rx="1.5" fill="#0078D4"/><rect x="3" y="17" width="12" height="12" rx="1.5" fill="#0078D4"/><rect x="17" y="17" width="12" height="12" rx="1.5" fill="#0078D4"/></svg>:kind==='ubuntu'?<svg viewBox="0 0 32 32" aria-hidden="true"><circle cx="16" cy="16" r="15" fill="#E95420"/><circle cx="16" cy="16" r="6.3" fill="none" stroke="#fff" strokeWidth="2"/><circle cx="16" cy="4.5" r="2.1" fill="#fff"/><circle cx="25.96" cy="21.75" r="2.1" fill="#fff"/><circle cx="6.04" cy="21.75" r="2.1" fill="#fff"/></svg>:kind==='debian'?<svg viewBox="0 0 32 32" aria-hidden="true"><circle cx="16" cy="16" r="15" fill="#D70A53"/><path d="M16 6.5a9.5 9.5 0 1 0 9.4 10.7M16 6.5a9.5 9.5 0 0 1 7.6 3.8" fill="none" stroke="#fff" strokeWidth="2.6" strokeLinecap="round"/><circle cx="22.6" cy="12.3" r="2" fill="#fff"/></svg>:kind==='enterprise-linux'?<svg viewBox="0 0 32 32" aria-hidden="true"><circle cx="16" cy="16" r="15" fill="#2563eb"/><path d="M16 6.5 24.5 10v6.2c0 4.4-3.4 7.6-8.5 9.3-5.1-1.7-8.5-4.9-8.5-9.3V10L16 6.5Z" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinejoin="round"/><path d="m12.5 16 2.6 2.6 4.6-5" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"/></svg>:<svg viewBox="0 0 32 32" aria-hidden="true"><rect x="2.5" y="2.5" width="27" height="27" rx="6" fill="#1e293b" stroke="#334155" strokeWidth="1.25"/><path d="M10.5 12.5 15.5 17l-5 4.5" fill="none" stroke="#f8fafc" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"/><path d="M17.5 21.5h4.5" fill="none" stroke="#38bdf8" strokeWidth="2.2" strokeLinecap="round"/></svg>}
  </span>
}
