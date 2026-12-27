"use client";

import { useEffect, useRef, useState } from "react";

// A board that drops into a screensaver halfway through the first set is
// useless. Everything that keeps a screen awake lives here, because having two
// places that both try is how you end up with neither working.
//
// Three mechanisms, in order of how much they are trusted:
//
// 1. THE SCREEN WAKE LOCK is the right answer and the one that fails quietest.
//    Silk's Chromium predates the API on at least some Fire TV builds, so the
//    feature check is simply false and the whole thing is a no-op. It costs
//    nothing to ask, so we ask.
//
// 2. FULLSCREEN holds the screen on some Fire builds. It is not requested
//    here — the board has its own button for it, since browsers only grant it
//    from a press — and on the Fire TV Stick HD it was tested and did not
//    stop the screensaver.
//
// 3. A PLAYING VIDEO is what is left, and on a TV stick it is the signal the
//    OS actually respects: real frames through the media pipeline, which is
//    the thing a streaming device is built not to interrupt. One 64x64 black
//    frame on a loop, 2.4KB, parked off screen.
//
// The video is MUTED on purpose, and that is a deliberate bet rather than an
// oversight. An audible track takes audio focus, and audio focus is the same
// channel the SFX engine feeds to the room's mixing desk — a board that goes
// dark is a worse night than a board that ducks the PA, but not by as much as
// it sounds, and ducking the PA mid-song is not a trade to make silently. The
// file carries a silent AAC track so that bet can be reversed by dropping the
// `muted` attribute, with no re-encode, if a muted video turns out not to
// convince Fire OS that anything is playing.
//
// data-keepalive reports which of those is actually true at the moment, the
// way data-sound does for audio: read it off the page instead of inferring an
// OS from its menu labels.
export default function ScreenAwake() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [lock, setLock] = useState<"held" | "refused" | "unsupported">(
    "unsupported"
  );
  const [video, setVideo] = useState<"playing" | "paused" | "failed">("paused");

  // ?diag=1 prints the state onto the board, because the device this has to
  // work on is a TV stick with no devtools, no console and no way to read an
  // attribute off a page. Same flag style as ?fx=1, and it survives the
  // canonical redirect — see page.tsx.
  //
  // It doubles as the stale-bundle check: if the readout does not appear at
  // all, the board is running an older bundle and nothing below is live yet.
  const [diag, setDiag] = useState(false);
  const [clock, setClock] = useState(0);
  const [agent, setAgent] = useState("");

  // ?loud=1 lets the keepalive video carry live audio instead of being muted,
  // on the theory that Fire OS counts a silent video as nothing playing.
  //
  // PER DEVICE, NEVER GLOBAL, and that is the whole reason it is a flag. Two
  // machines open the same board at a gig: the TV stick, which only displays,
  // and the laptop, which feeds the room's mixing desk. Live audio on the
  // laptop would put a silent track into the PA's audio focus alongside the
  // SFX engine. Live audio on the stick costs nothing, because nothing is
  // listening to it. So the stick gets the flag and the laptop never does.
  //
  // `muted` stays a rendered prop rather than something set on the element by
  // hand: this component re-renders twice a second in diag mode, and React
  // would put a hand-set muted back the way the JSX says on any of them.
  const [loud, setLoud] = useState(false);
  const [unmuted, setUnmuted] = useState(false);

  useEffect(() => {
    const flags = new URLSearchParams(window.location.search);
    setDiag(flags.get("diag") === "1");
    setLoud(flags.get("loud") === "1");
    setAgent(navigator.userAgent);
  }, []);

  // Going loud needs a gesture: an unmuted video is HARDER to autoplay than a
  // muted one, so this tries anyway on load (some TV builds allow it) and
  // otherwise waits for the first press, which on a stick is one OK button.
  useEffect(() => {
    if (!loud) return;
    const el = videoRef.current;
    if (!el) return;

    const goLoud = () => {
      setUnmuted(true);
      // The prop lands on the next render; unmuting the element here too
      // means the attempt and the permission happen in the same gesture,
      // which is the only moment a browser will grant it.
      el.muted = false;
      el.play().catch(() => {
        // Refused. Back to muted so we at least keep a playing video, and
        // wait for a real press.
        setUnmuted(false);
        el.muted = true;
        el.play().catch(() => {});
      });
    };

    goLoud();
    window.addEventListener("pointerdown", goLoud, { once: true });
    window.addEventListener("keydown", goLoud, { once: true });
    return () => {
      window.removeEventListener("pointerdown", goLoud);
      window.removeEventListener("keydown", goLoud);
    };
  }, [loud]);
  useEffect(() => {
    if (!diag) return;
    // currentTime ticking is the proof. A video can report "playing" and sit
    // at 0 forever if the OS has frozen the media clock, which is exactly the
    // failure this whole component exists to catch.
    const tick = setInterval(
      () => setClock(videoRef.current?.currentTime ?? -1),
      500
    );
    return () => clearInterval(tick);
  }, [diag]);

  // The wake lock. Released and re-requested across visibility, because the
  // spec drops it when the page is hidden and never hands it back by itself.
  useEffect(() => {
    let held: { release: () => Promise<void> } | null = null;
    let stopped = false;

    const request = async () => {
      const nav = navigator as Navigator & {
        wakeLock?: {
          request: (type: "screen") => Promise<{ release: () => Promise<void> }>;
        };
      };
      if (!nav.wakeLock) {
        setLock("unsupported");
        return;
      }
      try {
        held = await nav.wakeLock.request("screen");
        if (stopped) {
          held.release().catch(() => {});
          return;
        }
        setLock("held");
      } catch {
        // Refused, which a browser is allowed to do for its own reasons —
        // a battery threshold, a backgrounded tab. The video is the fallback.
        setLock("refused");
      }
    };

    request();
    const reacquire = () => {
      if (document.visibilityState === "visible") request();
    };
    document.addEventListener("visibilitychange", reacquire);
    return () => {
      stopped = true;
      document.removeEventListener("visibilitychange", reacquire);
      held?.release().catch(() => {});
    };
  }, []);

  // The video. Muted autoplay is allowed without a gesture in Chromium, but
  // Silk is not obliged to agree, and the OS can pause the element out from
  // under us when it suspends the page — so this re-kicks on everything that
  // signals the board is back, and once more on the first press, which is the
  // only moment a refused autoplay can be retried with permission.
  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;

    const kick = () => {
      const p = el.play();
      if (p && typeof p.catch === "function") {
        p.then(
          () => setVideo("playing"),
          () => setVideo("failed")
        );
      }
    };

    const onPlaying = () => setVideo("playing");
    const onPause = () => {
      setVideo("paused");
      kick();
    };

    el.addEventListener("playing", onPlaying);
    el.addEventListener("pause", onPause);

    const rekick = () => {
      if (document.visibilityState === "visible") kick();
    };
    document.addEventListener("visibilitychange", rekick);
    window.addEventListener("pageshow", rekick);
    window.addEventListener("focus", rekick);
    // A refused autoplay only becomes playable once the page has been touched.
    window.addEventListener("pointerdown", kick, { once: true });
    window.addEventListener("keydown", kick, { once: true });

    kick();

    return () => {
      el.removeEventListener("playing", onPlaying);
      el.removeEventListener("pause", onPause);
      document.removeEventListener("visibilitychange", rekick);
      window.removeEventListener("pageshow", rekick);
      window.removeEventListener("focus", rekick);
      window.removeEventListener("pointerdown", kick);
      window.removeEventListener("keydown", kick);
    };
  }, []);

  return (
    <>
      <video
        ref={videoRef}
        src="/keepalive.mp4"
        muted={!unmuted}
        loop
        autoPlay
        playsInline
        preload="auto"
        aria-hidden
        tabIndex={-1}
        data-keepalive={`${video}/${lock}`}
        /* Not display:none and not visibility:hidden — a hidden video is a
           video the browser is free to treat as not worth decoding, which
           defeats the entire point of having it. One nearly-transparent pixel
           in a corner is still a video that is playing.

           In diag mode it becomes a visible square, so "is there a video at
           all" is answerable by looking rather than by trusting this code. */
        className={
          diag
            ? "pointer-events-none fixed bottom-0 right-0 z-50 size-[4vw] border-[0.2vw] border-lime opacity-100"
            : "pointer-events-none fixed bottom-0 right-0 h-px w-px opacity-[0.01]"
        }
      />
      {diag && (
        <div className="pointer-events-none fixed bottom-0 left-0 z-50 max-w-[70vw] bg-black/80 p-[1vw] font-mono text-[1.1vw] leading-tight text-lime">
          <div>
            video <span className="text-white">{video}</span> · lock{" "}
            <span className="text-white">{lock}</span> · audio{" "}
            <span className="text-white">
              {!loud ? "muted" : unmuted ? "LIVE" : "refused"}
            </span>
          </div>
          <div>
            clock{" "}
            <span className="text-white">
              {clock < 0 ? "no element" : clock.toFixed(2)}
            </span>{" "}
            {/* A clock stuck on one value across reads is a frozen pipeline. */}
          </div>
          <div className="mt-[0.5vw] break-all text-[0.8vw] text-white/60">
            {agent}
          </div>
        </div>
      )}
    </>
  );
}
