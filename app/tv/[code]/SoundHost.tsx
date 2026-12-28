"use client";

// WHO OWNS THE AUDIO CONTEXT.
//
// This used to live inside TvBoard, which was right while a board showed one
// artist for the whole night. It is wrong the moment a screen can be pointed
// at a different act without reloading: the board itself WANTS to remount on
// a swap, because every "is this news?" guard on it (the Top-5 seen set, the
// last tip, the last gong, the game winner, the phrase key) is a ref holding
// the previous artist's state, and a remount is the only way to reset all of
// them without hand-writing a re-prime that the next ref added to that file
// would silently miss.
//
// But a remount tore down the engine with it — the cleanup calls close(), and
// it must, because each swap would otherwise abandon a live audio device and
// re-decode every take. So the engine moves UP, above the remount boundary,
// and the board borrows it.
//
// Fullscreen needs no such help: it is requested on document.documentElement,
// which React never unmounts, so it survives a remount already. Only a real
// navigation drops it. That is what makes an in-place swap possible at all.

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from "react";

import { createSoundBoard, type SoundBoard } from "@/lib/soundFx";

interface SoundHostValue {
  // A REF, not the board itself.
  //
  // Deliberate: every call site in TvBoard reads `soundRef.current` from
  // inside a useCallback with no dependencies, and several of those callbacks
  // are themselves dependencies of effects that fire cues. Handing over the
  // instance instead would change those callbacks' identity the moment the
  // engine finished arming, re-running the gong, fanfare and reveal effects
  // for events that had already happened. A stable ref keeps all of that
  // exactly as it was.
  soundRef: MutableRefObject<SoundBoard | null>;
  soundReady: boolean;
  // null while healthy. Set when the engine condemns a dead audio device, so
  // the board can say "the sound died" instead of "press to enable sound" —
  // two states that looked identical on screen and sent the desk hunting for
  // a gesture that was never the problem.
  soundFailure: string | null;
  enableSound: () => void;
}

const SoundContext = createContext<SoundHostValue | null>(null);

export const useSound = (): SoundHostValue => {
  const value = useContext(SoundContext);
  if (!value) {
    throw new Error("useSound must be used inside a <SoundHost>");
  }
  return value;
};

// WHAT THE BOARD TELLS THE DESK WHEN IT CANNOT MAKE A NOISE.
//
// Fire and forget, on purpose: a report that failed must never be the reason
// a board does not arm, and `keepalive` lets the last one survive the page
// going away. See app/api/sound-report/route.ts for why this exists at all.
// Bumped by hand whenever something here changes that a report needs to be
// read against. Adrian's first question when a fix does not work is whether
// the board is even running it, and this is the answer in the log rather than
// an argument about caches.
const SOUND_BUILD = "2026-12-28b-device-failure";

const report = (why: string, sounds: SoundBoard | null, armed: boolean) => {
  if (typeof window === "undefined" || !sounds) return;
  try {
    const mem = (
      performance as unknown as {
        memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number };
      }
    ).memory;
    const body = {
      why,
      armed,
      build: SOUND_BUILD,
      at: new Date().toISOString(),
      // Which board. The path is the only place this component can learn it
      // without threading the code down from the page.
      path: window.location.pathname + window.location.search,
      ...sounds.diagnostics(),
      // The decode is held outside the JS heap, so these do not measure the
      // takes directly -- they measure whether the tab is under pressure at
      // all, which is the question after today's set grew by 27%.
      heapMb: mem ? Math.round(mem.usedJSHeapSize / 1048576) : null,
      heapCapMb: mem ? Math.round(mem.jsHeapSizeLimit / 1048576) : null,
      deviceMemoryGb:
        (navigator as unknown as { deviceMemory?: number }).deviceMemory ??
        null,
      ua: navigator.userAgent,
    };
    void fetch("/api/sound-report", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      keepalive: true,
    }).catch(() => undefined);
  } catch {
    // Diagnostics must not be able to break the thing they diagnose.
  }
};

export const SoundHost: React.FC<{ children: ReactNode }> = ({ children }) => {
  const soundRef = useRef<SoundBoard | null>(null);
  const [soundReady, setSoundReady] = useState(false);
  const [soundFailure, setSoundFailure] = useState<string | null>(null);

  useEffect(() => {
    const sounds = createSoundBoard();
    soundRef.current = sounds;
    // Try without a gesture first. A kiosk-mode or autoplay-allowed browser
    // lets this through, and then the venue never sees a prompt at all.
    let mounted = true;
    sounds.unlock().then(
      (ok) => {
        report("mount", sounds, ok);
        if (mounted) setSoundReady(ok);
      },
      // unlock() is written never to reject, and this is here anyway: if it
      // ever does, an unhandled rejection leaves the board reporting
      // `locked` with no way back, which is a bad way to find out.
      () => {
        if (mounted) setSoundReady(false);
      }
    );

    // ── KEEPING IT ARMED, not just getting it armed ────────────────────
    //
    // Adrian, 2026-12-23: a laptop on the board page feeding the mixing
    // board, "it worked for a while then it didnt". The context had left
    // "running" -- a lid, a display sleep, a backgrounded tab -- and nothing
    // ever asked for it back, because the only two unlock() calls in this
    // file are "on mount" and "when the button is pressed". The engine now
    // heals itself where it can and reports when it cannot; these three are
    // the prods for the cases where the browser wants a page-level event
    // before it will resume.
    const unsubscribe = sounds.onStateChange((armed) => {
      if (!mounted) return;
      // Only the bad news. An armed board reporting every resume would bury
      // the one line that matters.
      if (!armed) report("state-change", sounds, armed);
      setSoundReady(armed);
      setSoundFailure(sounds.failure());
    });
    const rearm = () => {
      if (document.visibilityState !== "visible") return;
      sounds.unlock().then(
        (ok) => {
          if (!ok) report("rearm", sounds, ok);
          if (!mounted) return;
          setSoundReady(ok);
          setSoundFailure(sounds.failure());
        },
        () => {
          if (mounted) setSoundReady(false);
        }
      );
    };
    document.addEventListener("visibilitychange", rearm);
    // Coming back from the bfcache runs no effect and fires no
    // visibilitychange, and the context is suspended on the way in.
    window.addEventListener("pageshow", rearm);
    // The laptop case specifically: waking a display does not always change
    // visibility, but the window does take focus again.
    window.addEventListener("focus", rearm);

    // Hand the audio context back BEFORE the document goes away.
    //
    // React's cleanup does not reliably run on a reload, so the device is
    // handed back here instead.
    //
    // This used to say the board hit a cap on how many contexts a page may
    // hold. Measured on 2026-12-28 against the live board: it does not.
    // `new AudioContext()` built eighty without complaining. What a tired
    // audio device actually does is fire an `error` event and keep reporting
    // "running", which lib/soundFx.ts now listens for. Handing the device
    // back early is still the polite thing to do — it is just not the thing
    // that was keeping the board silent.
    const release = () => sounds.close();
    window.addEventListener("pagehide", release);

    return () => {
      window.removeEventListener("pagehide", release);
      document.removeEventListener("visibilitychange", rearm);
      window.removeEventListener("pageshow", rearm);
      window.removeEventListener("focus", rearm);
      unsubscribe();
      mounted = false;
      // Only surrender the ref if it still points at THIS board. React runs
      // this effect twice in development, and an older instance's cleanup
      // landing after the newer one has claimed the ref would blank it —
      // leaving a board that reports itself armed while every play() call
      // quietly no-ops through the optional chain.
      if (soundRef.current === sounds) soundRef.current = null;
      sounds.close();
    };
  }, []);

  const enableSound = useCallback(() => {
    const sounds = soundRef.current;
    if (!sounds) return;
    // This is now the recovery as well as the arming. A condemned context is
    // replaced inside unlock(), so pressing the button after a device failure
    // builds a fresh one rather than resuming a corpse — which is what made
    // reloading the page useless while closing the tab worked.
    sounds.unlock().then(
      (ok) => {
        // ALWAYS reported, pass or fail. This is the press Adrian makes when
        // the room has gone quiet, so it is the one moment where knowing the
        // board armed fine is as useful as knowing it did not.
        report("button", sounds, ok);
        setSoundReady(ok);
        setSoundFailure(sounds.failure());
        // Immediate proof it works, and it doubles as the level-setting tone.
        if (ok) {
          const played = sounds.play("test", { force: true });
          // Whether the engine thinks the tone actually went out. A true here
          // with silence in the room means the device, not the engine.
          report(played ? "test-tone-played" : "test-tone-refused", sounds, ok);
        }
      },
      () => {
        report("button-rejected", sounds, false);
        setSoundReady(false);
      }
    );
  }, []);

  const value = useMemo(
    () => ({ soundRef, soundReady, soundFailure, enableSound }),
    [soundReady, soundFailure, enableSound]
  );

  return (
    <SoundContext.Provider value={value}>{children}</SoundContext.Provider>
  );
};

export default SoundHost;
