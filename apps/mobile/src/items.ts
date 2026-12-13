import type { Library } from './types';

/** Applies an authoritative local snapshot without replacing the surrounding list. */
export class Items {
 static update(list: HTMLElement, libraries: Library[], render: (values: { library: Library; snippet: Library['records'][number] }) => string) {
  let next = list.firstElementChild;
  const elements = new Map([...list.children].map(element => [(element as HTMLElement).dataset.key!, element as HTMLElement]));
  for (const library of libraries) for (const snippet of library.records) {
   const key = `${library._id}:${snippet.id}`;
   const signature = JSON.stringify([snippet, library.name, library.permissions.edit]);
   const existing = elements.get(key);
   elements.delete(key);
   let element = existing;
   if (!element || element.dataset.signature !== signature) {
    const parser = new list.ownerDocument.defaultView!.DOMParser();
    element = parser.parseFromString(render({ library, snippet }), 'text/html').body.firstElementChild as HTMLElement;
    element.dataset.key = key; element.dataset.signature = signature;
    element.dataset.search = `${snippet.title || ''} ${snippet.effective_trigger ?? snippet.trigger ?? ''} ${snippet.content.text || snippet.content.markdown || ''} ${library.name}`.toLocaleLowerCase();
   }
   if (element !== next) {
    const active = list.ownerDocument.activeElement as HTMLElement | null;
    const focused = active && existing?.contains(active);
    const control = active?.dataset.swipeSide ? `[data-swipe-side="${active.dataset.swipeSide}"]` : '[data-use]';
    list.insertBefore(element, next);
    if (existing && existing !== element) existing.remove();
    if (focused) (existing === element ? active : element.querySelector<HTMLElement>(control))?.focus({ preventScroll: true });
   }
   next = element.nextElementSibling;
  }
  for (const element of elements.values()) element.remove();
 }
}
