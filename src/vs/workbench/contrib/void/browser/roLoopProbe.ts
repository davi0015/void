/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Apache Source Code License. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

// Name the element whose ResizeObserver is looping.
//
// A transcript that "keeps looping back" while text streams is, in this codebase,
// either a layout feedback loop or the auto-follow pin; Chrome reports the first as
// `Uncaught ResizeObserver loop completed with undelivered notifications`, which
// carries no element, no size and no stack — a reporter's console showed 27 of them
// and nothing else. A loop is a delivery that re-arms the observer *inside* the
// same observation batch, so counting deliveries per element per frame names the
// element and the shape of the change.
//
// Wrapped rather than added, because the loop can be in any of the sidebar's
// observers — the transcript's two, a code block, the input's auto-grow — and the
// point is to find out which. Reads only: no layout is touched, and a healthy
// session adds one comparison per delivery.
//
// Installed on import, so it is in place before the sidebar's React tree mounts.

const FRAME_MS = 8
const TRACE_AT = 3

/** `div.void-flex.foo[data-virtualized-content]` — enough to recognise the element. */
function describeElement(el: Element | null): string {
	if (!el) return 'null'
	const parts: string[] = [el.tagName.toLowerCase()]
	if (el.id) parts.push(`#${el.id}`)
	const classes = (el.getAttribute('class') ?? '').split(/\s+/).filter(Boolean)
	if (classes.length) parts.push(`.${classes.slice(0, 3).join('.')}`)
	const attrs = ['data-virtualized-content', 'data-void-chat-input', 'data-virtualized', 'data-crash-fallback-thread']
		.filter((a) => el.hasAttribute(a))
	if (attrs.length) parts.push(`[${attrs.join('][')}]`)
	return parts.join('')
}

export function installResizeObserverLoopProbe(): void {
	const g = globalThis as any
	if (g.__voidRoLoopProbe) return
	const Native = g.ResizeObserver as typeof ResizeObserver | undefined
	if (!Native) return
	g.__voidRoLoopProbe = true

	const counts = new WeakMap<Element, { frame: number, count: number }>()

	class ProbedResizeObserver extends Native {
		constructor(callback: ResizeObserverCallback) {
			const wrapped: ResizeObserverCallback = (entries, observer) => {
				const frame = Math.floor(performance.now() / FRAME_MS)
				for (const entry of entries) {
					const el = entry.target
					const slot = counts.get(el) ?? { frame: -1, count: 0 }
					if (slot.frame !== frame) {
						slot.frame = frame
						slot.count = 0
					}
					slot.count++
					counts.set(el, slot)
					if (slot.count === TRACE_AT) {
						const html = el as HTMLElement
						const box = entry.contentRect
						// eslint-disable-next-line no-console
						console.log(`[void-ro-loop] ${describeElement(el)} deliveries=${slot.count}/frame box=${Math.round(box.width)}x${Math.round(box.height)} offsetH=${html.offsetHeight ?? 0} clientH=${html.clientHeight ?? 0} scrollH=${html.scrollHeight ?? 0} scrollTop=${Math.round(html.scrollTop ?? 0)} children=${html.children?.length ?? 0}`)
					}
				}
				callback(entries, observer)
			}
			super(wrapped)
		}
	}

	g.ResizeObserver = ProbedResizeObserver as any
}

installResizeObserverLoopProbe()
