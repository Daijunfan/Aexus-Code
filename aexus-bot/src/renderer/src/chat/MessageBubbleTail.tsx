// Overlap the side border and stroke only the exposed contour. The other side is mirrored in CSS.
const contour = 'M8.5 0 C8.5 6 6 9.5 1 12.2 Q0 13.5 1.8 13.5 H13'

export function MessageBubbleTail() {
  return (
    <svg className="message-bubble-tail" width="13" height="14" viewBox="0 0 13 14" aria-hidden="true">
      <path d={contour + ' V0 Z'} fill="var(--bubble-fill)" />
      <path d={contour} fill="none" stroke="var(--bubble-edge)" />
    </svg>
  )
}
