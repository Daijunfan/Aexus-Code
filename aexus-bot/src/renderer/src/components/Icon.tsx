import { iconSpecs, type IconSpec } from './iconPaths'

/** Precision vector icon renderer; preserves .codicon / .codicon-<name> / .vector-icon DOM contract. */
export function Icon({ name, className = '' }: { name: string; className?: string }) {
  const spec: IconSpec | undefined = Object.prototype.hasOwnProperty.call(iconSpecs, name) ? iconSpecs[name] : undefined
  return (
    <span
      className={`codicon codicon-${name}${spec ? ' vector-icon' : ''}${className ? ' ' + className : ''}`}
      aria-hidden="true"
    >
      {spec ? (
        <spec.component
          strokeWidth={spec.strokeWidth ?? 1.75}
          fill={spec.filled ? 'currentColor' : 'none'}
          aria-hidden="true"
          focusable="false"
        />
      ) : null}
    </span>
  )
}
