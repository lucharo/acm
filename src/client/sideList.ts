// What the editor and a project's list beside it (src/side/SideList.tsx), which is a React
// root of its own, need of each other: a place in the list for what is put away (#98), and a
// way to open the list.

import { useSyncExternalStore } from "react";

let place: HTMLElement | null = null;
let open: () => void = () => {};
const listeners = new Set<() => void>();

/** The list says where in it the passages go (null: it is gone), and how to open it. */
export function offerPlace(element: HTMLElement | null, show: () => void): void {
  place = element;
  open = show;
  for (const listener of listeners) listener();
}

/** That place, or null when no project's list is there. */
export function usePlaceInList(): HTMLElement | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    () => place,
    () => null,
  );
}

export const openList = () => open();
