import {translate as uiText,useI18n} from '../i18n'
import {useEffect,useRef,useState,type CSSProperties} from 'react'
import {Terminal} from '@xterm/xterm'
import {FitAddon} from '@xterm/addon-fit'
import {PanelDivider} from './PanelDivider'
import {Icon} from './Icon'
import {api} from '../api'
import {onPluginFlush} from '../plugins'
import {resolveScopedRoot,useHostRuntime} from '../runtime/hostContext'
import '@xterm/xterm/css/xterm.css'
type Tab={id:string;employee:string;cwd:string;host?:string;running:boolean;exitCode?:number}
const INPUT_RETRY_DELAYS_MS=[250,600,1200]
const DARK_THEMES=new Set(['default','black','space','midnight','sage','dark'])
const TERMINAL_DARK_THEME={background:'#10141d',foreground:'#e1e7f0',cursor:'#a9c1ff',selectionBackground:'rgba(169,193,255,0.24)'}
const TERMINAL_LIGHT_THEME={background:'#f6f7f9',foreground:'#1f2937',cursor:'#2563eb',selectionBackground:'rgba(37,99,235,0.18)',black:'#1f2937',red:'#dc2626',green:'#15803d',yellow:'#a16207',blue:'#2563eb',magenta:'#9333ea',cyan:'#0e7490',white:'#64748b',brightBlack:'#475569',brightRed:'#ef4444',brightGreen:'#16a34a',brightYellow:'#ca8a04',brightBlue:'#3b82f6',brightMagenta:'#a855f7',brightCyan:'#06b6d4',brightWhite:'#94a3b8'}
function currentTerminalTheme(el?:Element|null,themeSource?:'self'|'host',hostTheme?:'light'|'dark'){
  if(themeSource==='host'&&hostTheme)return hostTheme==='dark'?TERMINAL_DARK_THEME:TERMINAL_LIGHT_THEME
  const root=resolveScopedRoot(el)
  const shell=root.getAttribute('data-shell-theme')
  if(shell==='light')return TERMINAL_LIGHT_THEME
  if(shell==='dark')return TERMINAL_DARK_THEME
  const theme=root.getAttribute('data-theme')??''
  return DARK_THEMES.has(theme)?TERMINAL_DARK_THEME:TERMINAL_LIGHT_THEME
}
export function isTransientTerminalInputError(error:unknown):boolean{
  const obj=error as {code?:string;status?:number;message?:string}|undefined
  if(obj?.code==='NATIVE_TERMINAL_CLOSED')return false
  const msg=error instanceof Error?error.message:String(error??'')
  // Ambiguous ack timeouts must NOT auto-replay (the shell may already have received the bytes).
  if(/Input could not be confirmed/i.test(msg))return false
  if(obj?.status===429||obj?.status===503||error instanceof TypeError)return true
  return /Too many pending requests|Connection lost|ECONNRESET|temporarily unavailable|CLIENT_UNAVAILABLE/i.test(msg)
}
export function EmployeeTerminal({employee,terminalHeight=220,settingsRevision,active:visible=true,autoOpen=true,ready=true,worker}:{employee:string;worker?:string;terminalHeight?:number;settingsRevision?:number;active?:boolean;autoOpen?:boolean;ready?:boolean}){
  useI18n()
  const host=useHostRuntime()
  const termRef=useRef<Terminal|null>(null)
  const hostThemeRef=useRef({rootElement:host.rootElement,themeSource:host.themeSource,hostTheme:host.hostTheme})
  hostThemeRef.current={rootElement:host.rootElement,themeSource:host.themeSource,hostTheme:host.hostTheme}

  const call=<T=any>(operation:string,args:Record<string,unknown>={}):Promise<T>=>{if(!worker)return api.call<T>('terminal.'+operation,args);const {id,employee:_,...rest}=args;return api.call<T>('worker.terminal',{id:worker,operation,...rest,...(id?{terminal:id}:{})})}
  const [heightDraft,setHeightDraft]=useState<number>()
  const [tabs,setTabs]=useState<Tab[]>([]),[selected,setSelected]=useState(''),[error,setError]=useState(''),[inputError,setInputError]=useState(''),[readError,setReadError]=useState(''),[creating,setCreating]=useState(false),[collapsed,setCollapsed]=useState(false)
  const recover=useRef<(()=>Promise<void>)|undefined>(undefined),creatingRef=useRef(false),flushInput=useRef<()=>Promise<unknown>>(async()=>{}),mountedRef=useRef(true)
  useEffect(()=>{mountedRef.current=true;return()=>{mountedRef.current=false}},[])
  const shown=visible&&!collapsed&&ready
  const activity=useRef(shown),resume=useRef<(()=>void)|undefined>(undefined);activity.current=shown
  useEffect(()=>{if(shown)resume.current?.()},[shown])
  const container=useRef<HTMLDivElement>(null),opening=useRef<Promise<Tab>|null>(null)
  const refresh=()=>call<Tab[]>('list',{employee}).then(list=>{if(mountedRef.current)setTabs(list)})
  const create=async()=>{if(creatingRef.current)return;creatingRef.current=true;if(mountedRef.current)setCreating(true);try{await flushInput.current();if(!mountedRef.current)return;setError('');const tab=await call<Tab>('open',{employee});if(!mountedRef.current)return;setTabs(previous=>[...previous,tab]);setSelected(tab.id);setCollapsed(false);await refresh()}catch(e){if(mountedRef.current)setError((e as Error).message)}finally{creatingRef.current=false;if(mountedRef.current)setCreating(false)}}
  useEffect(()=>{opening.current=null;if(!ready)return;let active=true;void (async()=>{try{let list=await call<Tab[]>('list',{employee});if(!list.length&&autoOpen){opening.current??=call<Tab>('open',{employee}).finally(()=>{opening.current=null});list=[await opening.current]}if(active&&mountedRef.current){setError('');setTabs(list);setSelected(previous=>list.some(tab=>tab.id===previous)?previous:list[0]?.id??'')}}catch(e){if(active&&mountedRef.current)setError((e as Error).message)}})();return()=>{active=false}},[employee,ready])
  useEffect(()=>{
    setInputError('');setReadError('')
    if(!selected||!container.current)return
    let disposed=false,cursor=0,initialized=false,pending=false,again=false,inputFailed=false,queuedInput='',writing:Promise<unknown>=Promise.resolve()
    const retryCancels=new Set<()=>void>()
    const waitRetryDelay=(delayMs:number)=>new Promise<void>((resolve,reject)=>{
      if(disposed){reject(Error('Native terminal closed before input was sent.'));return}
      const cancel=()=>{
        clearTimeout(timer)
        retryCancels.delete(cancel)
        reject(Error('Native terminal closed before input was sent.'))
      }
      const timer=setTimeout(()=>{
        retryCancels.delete(cancel)
        if(disposed)reject(Error('Native terminal closed before input was sent.'))
        else resolve()
      },delayMs)
      retryCancels.add(cancel)
    })
    const resolveTheme=()=>currentTerminalTheme(container.current??hostThemeRef.current.rootElement,hostThemeRef.current.themeSource,hostThemeRef.current.hostTheme)
    const term=new Terminal({cursorBlink:true,cursorStyle:'bar',cursorWidth:3,cursorInactiveStyle:'bar',fontFamily:'Menlo, Monaco, monospace',fontSize:14,scrollback:3000,theme:resolveTheme()}),fit=new FitAddon()
    termRef.current=term
    term.loadAddon(fit);term.open(container.current)
    const scopedRoot=resolveScopedRoot(container.current??hostThemeRef.current.rootElement)
    const themeObserver=new MutationObserver(()=>{if(!disposed)term.options.theme=resolveTheme()})
    themeObserver.observe(scopedRoot,{attributes:true,attributeFilter:['data-shell-theme','data-theme']})
    const read=async()=>{if(pending){again=true;return}pending=true;try{const value=await call<Tab&{output:string;cursor:number;reset:boolean}>('read',{id:selected,cursor});if(!disposed&&mountedRef.current){if(value.reset)term.reset();if(value.output)term.write(value.output);cursor=value.cursor;initialized=true;term.options.disableStdin=inputFailed||!value.running;setReadError('');setTabs(previous=>previous.map(t=>t.id===selected?{...t,running:value.running,exitCode:value.exitCode}:t))}return value}catch(e){if(!disposed&&mountedRef.current)setReadError((e as Error).message)}finally{pending=false;if(again&&!disposed&&mountedRef.current){again=false;void read()}}}
    const off=api.onEvent(event=>{
      if(disposed||!mountedRef.current||!activity.current)return
      if(event.channel==='client:connected'){void read();return}
      if(!event.channel.startsWith('terminal:')||event.payload?.id!==selected)return
      if(event.channel==='terminal:changed'){
        if(event.payload.closed){
          void call<Tab[]>('list',{employee}).then(next=>{if(!disposed&&mountedRef.current){setTabs(next);setSelected(next[0]?.id??'')}}).catch(e=>!disposed&&mountedRef.current&&setError(e.message))
        }else{
          const nextRunning=event.payload.running
          if(typeof nextRunning==='boolean'){
            term.options.disableStdin=inputFailed||!nextRunning
            setTabs(previous=>previous.map(t=>t.id===selected?{...t,running:nextRunning,exitCode:event.payload.exitCode}:t))
          }
          void read()
        }
        return
      }
      if(event.channel==='terminal:data'){
        const chunk=event.payload.chunk
        const nextCursor=event.payload.cursor
        if(initialized&&!pending&&!event.payload.resync&&typeof chunk==='string'&&typeof nextCursor==='number'&&cursor+chunk.length===nextCursor){
          if(chunk)term.write(chunk)
          cursor=nextCursor
          setReadError('')
          if(typeof event.payload.running==='boolean'){
            term.options.disableStdin=inputFailed||!event.payload.running
            setTabs(previous=>previous.map(t=>t.id===selected&&t.running!==event.payload.running?{...t,running:event.payload.running}:t))
          }
          return
        }
        void read()
      }
    })
    const sendBatchWithRetry=async(batch:string)=>{
      for(let attempt=0;;attempt++){
        try{
          await call('input',{id:selected,data:batch})
          return
        }catch(error){
          if(disposed||attempt>=INPUT_RETRY_DELAYS_MS.length||!isTransientTerminalInputError(error))throw error
          await waitRetryDelay(INPUT_RETRY_DELAYS_MS[attempt])
          if(disposed)throw Error('Native terminal closed before input was sent.')
        }
      }
    }
    const input=term.onData(data=>{queuedInput+=data;writing=writing.then(()=>{if(disposed)throw Error('Native terminal closed before input was sent.');if(!queuedInput)return;const batch=queuedInput;queuedInput='';return sendBatchWithRetry(batch)});void writing.catch(e=>{if(!disposed&&mountedRef.current&&!inputFailed){inputFailed=true;term.options.disableStdin=true;setInputError((e as Error).message)}})})
    recover.current=async()=>{await writing.catch(()=>{});const value=await read();if(!value||disposed||!mountedRef.current)return;writing=Promise.resolve();queuedInput='';inputFailed=false;setInputError('');term.options.disableStdin=!value.running;term.focus()}
    const dimensions=term.onResize(({cols,rows})=>{if(!disposed&&activity.current)void call('resize',{id:selected,cols,rows}).catch(e=>!disposed&&mountedRef.current&&setError(e.message))})
    const fitViewport=()=>{if(!disposed&&activity.current&&container.current?.clientWidth&&container.current.clientHeight)fit.fit()};const observer=new ResizeObserver(fitViewport);observer.observe(container.current);resume.current=()=>{fitViewport();void read()};if(activity.current)resume.current()
    flushInput.current=async()=>{if(!inputFailed)await writing}
    const flush=onPluginFlush(()=>flushInput.current().then(()=>{}))
    return()=>{disposed=true;if(termRef.current===term)termRef.current=null;for(const cancel of [...retryCancels])cancel();retryCancels.clear();resume.current=undefined;recover.current=undefined;flushInput.current=async()=>{};flush();off();themeObserver.disconnect();observer.disconnect();input.dispose();dimensions.dispose();term.dispose()}
  },[selected])
  useEffect(()=>{if(termRef.current)termRef.current.options.theme=currentTerminalTheme(container.current??host.rootElement,host.themeSource,host.hostTheme)},[host.rootElement,host.themeSource,host.hostTheme])
  const wasVisible=useRef(visible)
  useEffect(()=>{const resumed=!wasVisible.current&&visible;wasVisible.current=visible;if(!resumed||!ready)return;let current=true;void call<Tab[]>('list',{employee}).then(list=>{if(current&&mountedRef.current){setTabs(list);setSelected(previous=>list.some(tab=>tab.id===previous)?previous:list[0]?.id??'')}}).catch(cause=>{if(current&&mountedRef.current)setError(cause.message)});return()=>{current=false}},[visible,employee,ready])
  const active=tabs.find(t=>t.id===selected)
  return <section className="employee-terminal" aria-label={uiText(worker?'Worker terminal':'Employee terminal')} data-terminal-empty={!selected||undefined} data-terminal-collapsed={collapsed||undefined} style={{'--terminal-height':`${heightDraft??terminalHeight}px`} as CSSProperties}>{selected&&!collapsed&&<PanelDivider axis="y" value={terminalHeight} revision={settingsRevision} min={100} max={600} label={uiText("Resize terminal height")} onDraft={setHeightDraft} onCommit={value=>api.call('settings.set',{terminalHeight:value})}/>}<header><strong>{uiText("Terminal")}</strong><nav>{tabs.map((tab,i)=><button key={tab.id} className={tab.id===selected?'active':''} onClick={()=>void flushInput.current().then(()=>{if(mountedRef.current)setSelected(tab.id)}).catch(e=>{if(mountedRef.current)setError(e.message)})}>{tab.host?'SSH':'Shell'} {i+1}{!tab.running?' · '+uiText('Stopped'):''}</button>)}</nav><button className="terminal-action" title={uiText("New terminal")} disabled={creating||!ready} onClick={()=>void create()} aria-label={uiText("New terminal")}><Icon name="add"/></button><button className="terminal-action terminal-action-close" title={uiText("Delete current terminal")} disabled={!selected} aria-label={uiText("Close current terminal")} onClick={async()=>{try{await flushInput.current();await call('close',{id:selected});if(!mountedRef.current)return;const next=await call<Tab[]>('list',{employee});if(!mountedRef.current)return;setTabs(next);setSelected(next[0]?.id??'')}catch(e){if(mountedRef.current)setError((e as Error).message)}}}><Icon name="trash"/></button>{selected&&<button className="terminal-action" aria-label={uiText(collapsed?'Expand terminal':'Collapse terminal')} title={uiText(collapsed?'Expand terminal':'Collapse terminal')} aria-expanded={!collapsed} onClick={()=>setCollapsed(!collapsed)}><Icon name={collapsed?'chevron-up':'chevron-down'}/></button>}</header><div className="terminal-location" title={active?.cwd}>{active?.host?`${active.host} · `:''}{active?.cwd??uiText(worker?'New terminals start in this Worker’s working directory':'New terminals start in the employee’s working directory')}</div>{error&&<div className="terminal-error" role="alert">{error}<button aria-label={uiText('Dismiss error')} onClick={()=>setError('')}>×</button></div>}<div className="terminal-viewport"><div className="terminal-screen" ref={container}/></div>{(inputError||readError)&&<div className="native-terminal-error" role="alert"><span>{uiText(inputError?'Input could not be confirmed. Check the terminal before reconnecting.':'Terminal output is unavailable.')}<small>{uiText(inputError||readError)}</small></span><button type="button" onClick={()=>void recover.current?.()}>{uiText('Reconnect terminal')}</button></div>}{!selected&&<button className="terminal-empty" disabled={creating||!ready} onClick={()=>void create()}>{uiText(worker?'Open a shell in this Worker’s working directory':'Open a terminal in the employee’s working directory')}</button>}</section>
}
