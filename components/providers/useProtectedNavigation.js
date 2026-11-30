'use client';

import { useCallback, useEffect, useRef } from 'react';
import { useRouter } from 'next/navigation';

export function useProtectedNavigation(dialogResolverRef) {
  const router = useRouter();
  const leaveProtectionRef = useRef(null);
  const askingRef = useRef(false);

  const confirmLeave = useCallback(async () => {
    if (askingRef.current) return false;
    const confirm = leaveProtectionRef.current;
    if (!confirm) return true;
    if (dialogResolverRef.current) return false;
    askingRef.current = true;
    try {
      return await confirm.ask();
    } finally {
      askingRef.current = false;
    }
  }, [dialogResolverRef]);

  useEffect(() => {
    let historyAttempt = null;
    let replayingHistory = false;

    function handlePopState(event) {
      if (replayingHistory) {
        replayingHistory = false;
        return;
      }
      if (historyAttempt) {
        event.stopImmediatePropagation();
        if (window.location.href !== historyAttempt.url) {
          const correction = historyAttempt.index - window.navigation?.currentEntry?.index;
          if (Number.isInteger(correction) && correction !== 0) window.history.go(correction);
          else if (!Number.isInteger(historyAttempt.index)) {
            window.history.pushState(historyAttempt.state, '', historyAttempt.url);
          }
        } else if (historyAttempt.waiting) {
          historyAttempt.waiting = false;
          void askAfterRestore(historyAttempt.step);
        }
        return;
      }
      const protectedEntry = leaveProtectionRef.current;
      if (!protectedEntry || window.location.href === protectedEntry.url) return;
      event.stopImmediatePropagation();
      const destination = window.navigation?.currentEntry;
      const offset = protectedEntry.index - destination?.index;

      if (Number.isInteger(offset) && offset !== 0) {
        historyAttempt = { url: protectedEntry.url, index: protectedEntry.index, step: -offset, waiting: true };
        window.history.go(offset);
      } else {
        // Older browsers do not expose the index of a history entry.
        historyAttempt = { url: protectedEntry.url, state: protectedEntry.state, waiting: false };
        window.history.pushState(protectedEntry.state, '', protectedEntry.url);
        void askAfterRestore(-1);
      }
    }

    async function askAfterRestore(step) {
      try {
        if (await confirmLeave()) {
          replayingHistory = true;
          window.history.go(step);
        }
      } finally {
        historyAttempt = null;
      }
    }

    function handleLink(event) {
      if (!leaveProtectionRef.current || event.defaultPrevented || event.button !== 0
        || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target?.closest?.('a[href]');
      if (!link || (link.target && link.target !== '_self') || link.hasAttribute('download')) return;
      const url = new URL(link.href);
      if (url.origin !== window.location.origin || url.pathname === window.location.pathname
        || url.pathname.startsWith('/api/')) return;
      event.preventDefault();
      void confirmLeave().then((allowed) => {
        if (allowed) router.push(url.pathname + url.search + url.hash);
      });
    }

    document.addEventListener('click', handleLink, true);
    window.addEventListener('popstate', handlePopState, true);
    return () => {
      document.removeEventListener('click', handleLink, true);
      window.removeEventListener('popstate', handlePopState, true);
    };
  }, [confirmLeave, router]);

  return { leaveProtectionRef, confirmLeave };
}
