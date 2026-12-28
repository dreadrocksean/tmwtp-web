// lib/soundFx.ts
// Audience-triggered sound effects for the venue board.
//
// The point of the feature is that the board's audio output can be patched
// into the band's PA, so a fan's tap is heard by the whole room instead of
// just seen on the screen. That makes this the one thing on the board capable
// of interrupting the show, which drives every decision here:
//
//  1. The cooldown is GLOBAL, not per-fan. Thirty phones mashing is a wall of
//     noise through a rig running at gig volume. Extras are DROPPED rather
//     than queued — a queue only moves the pile-up into the next song.
//  2. EMOTES ARE SILENT. Four reaction types used to map onto sounds, which
//     meant the emoji bar — throttled to 180ms in the client precisely
//     because it is built for a mashing thumb — could drive the PA. A fan
//     tapping a heart was not asking the room to hear anything. Sound now
//     comes only from the picker, where every option is labelled and the
//     fan knows the whole room is about to hear it.
//  3. Everything is levelled on the way in, so the first sound of the night
//     can't set the engineer's gain and the second one take the roof off.
//
// Sounds come in FAMILIES, not one file per button. A button is a family and
// a press picks a variant at random, because the thing that makes an effect
// annoying is not the effect, it is hearing the IDENTICAL waveform forty
// times in a night. Four takes of a cheer is a crowd; one take of a cheer
// four times is a sample. Governance limits how OFTEN a sound fires; families
// are what make the firings it does allow bearable.
//
// The families are read off a generated manifest (lib/sfxManifest.ts), built
// from whatever is sitting in public/sfx. Adding a variant is dropping a file
// in that folder named after the button plus a number — no count to update
// here, nothing to keep in sync, which matters because these grow during a
// soundcheck rather than during a sprint.
//
// Synthesis survives only as a FALLBACK. It was the whole implementation when
// there were no recordings; now a spec with a `render` uses it when every
// variant in its family fails to load, so a bad deploy or a dead wifi degrades
// to a placeholder instead of to a dead button.

import { SFX_FAMILIES } from "./sfxManifest.ts";
import {
  createRoomGovernor,
  SOUND_KIND,
  type SoundKind,
  DEFAULT_PRESET,
  type RoomGovernor,
  type SoundDecision,
  type SoundPlaying,
  type SoundPresetId,
} from "./soundGovernor.ts";

export type SoundId =
  // One-shots: a punctuation mark on something happening on stage.
  | "thunder"
  | "applause"
  | "cheers"
  | "fog-horn"
  | "shh"
  | "xmas-bells"
  | "explosion"
  | "we-love-you-landon"
  | "we-love-you-adrian"
  | "we-love-you-guys"
  // Phrases with NO NAME in them. The three above are the reason this
  // catalogue will eventually have to be resolved per artist; these are the
  // reason that is not urgent. "I love you" is correct in front of every act
  // on the platform, including the ones nobody has signed yet.
  | "i-love-you"
  | "dats-my-jam"
  | "love-this-song"
  // Wordless reactions from the ROOM rather than from one person, which is
  // why they are filed as crowd and not as heckle: the governor spaces a
  // room's reaction differently from a single voice.
  | "aww"
  | "oooh"
  // Hecklers: a single voice from the room, landing in a gap.
  | "freebird"
  | "boo"
  | "yeah"
  | "wow"
  | "yess"
  | "come-on"
  | "fire"
  | "damn"
  | "booyah"
  | "growl"
  | "mmm"
  // Added 2026-12-28. Anticipation, comedy and occasion -- the three things
  // the catalogue could not say.
  //
  // The list was nine. Two of the nine are not here: `happy-birthday` was
  // dropped, and `burn` ("Ohhhhh!") was cut because no take of it came out
  // usable -- a room going "ohhhh" turns out to be hard to fake and hard to
  // generate. Their two slots in the picker went to the three sounds below
  // rather than being held open for a synth nobody wants to hear through a
  // PA, so the set is one button larger than the shortlist, not three.
  | "encore"
  | "rimshot"
  | "crickets"
  | "sad-trombone"
  | "gasp"
  | "whistle"
  | "slow-clap"
  // Not on the shortlist at all. These exist because the recordings exist:
  // the comedy group turned out to want a laugh as well as the silence that
  // follows one, and "one more song" grew a greedier sibling.
  | "10-more-songs"
  | "sitcom-laugh"
  | "crazy-laugh"
  // Beds: ambience that runs for ten to thirty seconds under the band.
  | "breeze"
  | "surf"
  | "night-forest"
  | "large-crowd"
  | "rain"
  | "battle"
  // Game cues. Not sound effects and not fan-playable: the board's own voice,
  // fired by what the game does rather than by anyone pressing anything.
  | "fanfare"
  | "sparkle"
  | "gong"
  // Not a sound effect — the engineer's reference tone.
  | "test";

// Rendered offline at this rate and resampled by the browser if the output
// device differs, which is cheaper than guessing the device rate up front.
const SAMPLE_RATE = 44100;

// What every sound is scaled to. RMS tracks how loud something SEEMS better
// than peak does, so it leads; the ceiling then catches the transient sounds
// (an explosion is brief and loud, and matching its RMS to a 3s wash of
// applause would otherwise boost it into clipping). This approximates what a
// proper LUFS measurement would do and is not a substitute for one — real
// recordings should be measured rather than trusted to this.
const TARGET_RMS = 0.14;
const PEAK_CEILING = 0.89;

type RenderCtx = OfflineAudioContext;

interface SoundSpec {
  label: string;
  // Only needed to size the offline render for a synthesized sound.
  seconds: number;
  // Used when the family has no files, or when every file in it fails to
  // load. Ids with no synth at all simply go quiet, which is why the ones
  // with a plausible stand-in keep theirs.
  render?: (ctx: RenderCtx) => void;
  // A BED runs for ten to thirty seconds under the band rather than landing
  // as a hit. Three differences follow, all enforced in play():
  //   - it OVERLAPS itself, at a shared level. A second press extends the
  //     texture rather than restarting it or doubling its loudness, which is
  //     the only reading of "press rain again" that a fan ever means;
  //   - a press while it is already running is a SUSTAIN, so the ambience
  //     cooldown — which exists to space out arrivals — does not refuse it;
  //   - it is trimmed below the one-shots. Levelling everything to one target
  //     is right for hits, but a wash of surf matched to the loudness of a
  //     thunder clap sits on top of the band instead of behind it.
  bed?: boolean;
  // Applied after levelling. 1 unless a sound needs to sit back.
  trim?: number;
}

// NO PER-SOUND TRIM LIVES HERE ANY MORE. `trim` stays on SoundSpec as a hook
// and nothing sets it, because every level decision now belongs to the file.
//
// There used to be three. BED_TRIM put beds 5.2dB under the one-shots, and
// APPLAUSE_TRIM/-4dB and SHH_TRIM/-5dB were Adrian's own corrections from a
// live show on 2026-11-21 ("Applause is too loud. bring down 4db", "Shhhh ios
// too loud. reduce by 5db"). All three were compensating for the load-time
// normaliser that measureRms replaced. A bed still needs to sit under a hit,
// but that is now authored into the bed's own file, where it can be judged
// against a recording of the room instead of guessed at as a ratio.
//
// A TRIM SET HERE SILENTLY MULTIPLIES THE DAW PASS. Don't.

// HOW LONG A BED TAKES TO ARRIVE. Adrian, 2026-11-21: "sfx ambience should
// fade up."
//
// An arriving run used to be set to its share instantly while every other
// run crossfaded, which is backwards: the one sound in the room that is
// meant to be WEATHER was the only one that began on a step edge. Rain that
// is simply there is a fault in the PA; rain that comes in is rain.
//
// Shorter than the tail. Weather arrives faster than it leaves, and a fan
// who pressed it needs to hear that something happened.
const BED_RISE_S = 1.2;

// The crossfade used when a bed's level is shared out — a second run of the
// same bed arriving, or one of them ending and handing its share back.
//
// It used to be the INTERRUPTION fade, for when a bed replaced itself. Nothing
// is interrupted now: the sum is meant to stay exactly where it was, so the
// only job this length has is to keep the change off a step edge.
const BED_FADE_S = 0.25;

// The fade a bed gets as it reaches its own end, which is a different job.
// A recording stops when the recording stops, and a wash of surf that simply
// ceases mid-breath reads as a fault in the PA rather than as weather
// passing. Seconds, not milliseconds — this one is meant to be heard as the
// sound leaving, so it is roughly the length of a slow hand on a fader.
const BED_TAIL_FADE_S = 2;

// HOW MANY TAKES OF THE SAME SOUND MAY BE AUDIBLE AT ONCE.
//
// Adrian, 2026-11-18: "maybe cap at 10 for the SAME sound and leave open for
// different ones?"
//
// It was one global ceiling of ten, and that is the wrong shape. The eleventh
// take of `applause` and the eleventh DIFFERENT sound are not the same event:
// ten copies of one recording is the point past which no listener can pick
// another one out, while ten different sounds is a scene — rain under a
// battle under a cheer — and whether the room may have that many is the
// governor's density budget to answer, because it is the layer that knows
// what the sounds ARE. A count of voices cannot tell weather from a fight.
//
// So the ceiling is per id, and nothing here limits the total. The eleventh
// `applause` is the only thing being refused.
const MAX_VOICES_PER_SOUND = 10;

// HOW FAR AHEAD A SOUND IS SCHEDULED.
//
// Adrian, 2026-12-28: "the web sounds never play the first time." Sources
// were started at exactly `ctx.currentTime`, which is already in the past by
// the time the command reaches the audio thread. Chromium forgives that and
// plays from the top; WebKit -- which is what the board actually runs, a
// DuckDuckGo browser on a Mac, not the Chrome every probe here assumed --
// does not reliably. A lead of a few tens of milliseconds is inaudible, costs
// nothing, and is what every other Web Audio scheduler does.
const START_LEAD_S = 0.06;

// How long to wait for a resumed context to actually start producing, and how
// often to look. See `awaitClock`.
const CLOCK_START_TIMEOUT_MS = 600;
const CLOCK_POLL_MS = 25;

// How often to check that a context claiming "running" is really running.
// Long enough to be free, short enough that a board dying between songs is
// caught before the next fan presses something.
const WATCHDOG_MS = 4000;

// One run of one bed, and the one node that run's level is adjusted on.
//
// A bed is played through TWO gain nodes, and the split is the whole reason it
// can overlap itself. The upstream one carries trim and the tail fade, both
// scheduled once when the run starts and never touched again. This one, held
// here, carries the run's share of the bed's level and is re-ramped every
// time a run of the same bed arrives or ends.
//
// On a single node those two jobs collide: sharing out the level means
// cancelling scheduled values, which would wipe a tail fade written twenty
// seconds earlier and leave a wash of surf to stop dead.
type BedRun = {
  level: GainNode;
  source: AudioBufferSourceNode;
};

// Deterministic noise. The same seed gives the same sound every render, so a
// change to one of these is an actual change rather than a different roll of
// the dice — which matters when the only way to judge them is listening.
const mulberry32 = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const noiseSource = (ctx: RenderCtx, seconds: number, seed: number) => {
  const frames = Math.max(1, Math.ceil(seconds * ctx.sampleRate));
  const buffer = ctx.createBuffer(1, frames, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  const rnd = mulberry32(seed);
  for (let i = 0; i < frames; i += 1) data[i] = rnd() * 2 - 1;
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  return source;
};

// A cluster of short decaying noise bursts — the shape both applause and a
// handful of sleigh bells share, differing mainly in how long each burst
// rings and where the filter puts it in the spectrum.
const burstSource = (
  ctx: RenderCtx,
  opts: { seconds: number; count: number; decay: number; seed: number }
) => {
  const frames = Math.max(1, Math.ceil(opts.seconds * ctx.sampleRate));
  const buffer = ctx.createBuffer(1, frames, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  const rnd = mulberry32(opts.seed);
  const decayFrames = Math.max(1, Math.floor(opts.decay * ctx.sampleRate));
  for (let n = 0; n < opts.count; n += 1) {
    const start = Math.floor(rnd() * frames);
    const amp = 0.4 + rnd() * 0.6;
    const len = Math.min(decayFrames, frames - start);
    for (let i = 0; i < len; i += 1) {
      data[start + i] +=
        (rnd() * 2 - 1) * amp * Math.exp((-i / decayFrames) * 4);
    }
  }
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  return source;
};

const envelope = (
  ctx: RenderCtx,
  opts: { attack: number; hold: number; release: number; peak: number }
) => {
  const gain = ctx.createGain();
  // exponentialRamp can never reach or pass through zero, hence the floor.
  gain.gain.setValueAtTime(0.0001, 0);
  gain.gain.linearRampToValueAtTime(opts.peak, opts.attack);
  gain.gain.setValueAtTime(opts.peak, opts.attack + opts.hold);
  gain.gain.exponentialRampToValueAtTime(
    0.0001,
    opts.attack + opts.hold + opts.release
  );
  return gain;
};

const SOUNDS: Record<SoundId, SoundSpec> = {
  thunder: {
    label: "Thunder",
    seconds: 1.9,
    render: (ctx) => {
      const noise = noiseSource(ctx, 1.9, 3);
      const lp = ctx.createBiquadFilter();
      lp.type = "lowpass";
      lp.frequency.setValueAtTime(2400, 0);
      lp.frequency.exponentialRampToValueAtTime(90, 1.3);
      noise
        .connect(lp)
        .connect(
          envelope(ctx, { attack: 0.004, hold: 0.05, release: 1.5, peak: 1 })
        )
        .connect(ctx.destination);

      // The body. Without a sub sweep underneath, the filtered noise reads as
      // a cymbal rather than a bang.
      const boom = ctx.createOscillator();
      boom.type = "sine";
      boom.frequency.setValueAtTime(130, 0);
      boom.frequency.exponentialRampToValueAtTime(32, 0.9);
      boom
        .connect(
          envelope(ctx, { attack: 0.006, hold: 0.1, release: 1.1, peak: 1.1 })
        )
        .connect(ctx.destination);

      noise.start(0);
      boom.start(0);
    },
  },

  applause: {
    label: "Applause",
    seconds: 2.8,
    render: (ctx) => {
      const claps = burstSource(ctx, {
        seconds: 2.8,
        count: 340,
        decay: 0.045,
        seed: 11,
      });
      const bp = ctx.createBiquadFilter();
      bp.type = "bandpass";
      bp.frequency.value = 1500;
      bp.Q.value = 0.6;
      claps
        .connect(bp)
        .connect(
          envelope(ctx, { attack: 0.12, hold: 1.2, release: 1.4, peak: 1 })
        )
        .connect(ctx.destination);
      claps.start(0);
    },
  },

  cheers: { label: "Cheers", seconds: 5 },

  "fog-horn": {
    label: "Fog horn",
    seconds: 1.5,
    render: (ctx) => {
      const out = envelope(ctx, {
        attack: 0.03,
        hold: 0.95,
        release: 0.45,
        peak: 0.5,
      });
      const lp = ctx.createBiquadFilter();
      lp.type = "lowpass";
      lp.frequency.value = 3400;
      out.connect(lp).connect(ctx.destination);

      // One sawtooth is a kazoo; three stacked is a horn.
      [232, 293, 349].forEach((hz, i) => {
        const osc = ctx.createOscillator();
        osc.type = "sawtooth";
        osc.frequency.setValueAtTime(hz * 0.94, 0);
        osc.frequency.exponentialRampToValueAtTime(hz, 0.07);
        const trim = ctx.createGain();
        trim.gain.value = 1 / (i + 1.4);
        osc.connect(trim).connect(out);
        osc.start(0);
      });
    },
  },

  shh: {
    label: "Shhhhh",
    seconds: 1.5,
    render: (ctx) => {
      const noise = noiseSource(ctx, 1.5, 23);
      const bp = ctx.createBiquadFilter();
      bp.type = "bandpass";
      bp.frequency.setValueAtTime(5200, 0);
      bp.frequency.exponentialRampToValueAtTime(3200, 1.4);
      bp.Q.value = 1.1;
      noise
        .connect(bp)
        .connect(
          envelope(ctx, { attack: 0.1, hold: 0.7, release: 0.7, peak: 1 })
        )
        .connect(ctx.destination);
      noise.start(0);
    },
  },

  "xmas-bells": {
    label: "Xmas bells",
    seconds: 2.2,
    render: (ctx) => {
      const jingle = burstSource(ctx, {
        seconds: 2.2,
        count: 95,
        decay: 0.03,
        seed: 7,
      });
      const bp = ctx.createBiquadFilter();
      bp.type = "bandpass";
      bp.frequency.value = 4200;
      bp.Q.value = 1.6;
      jingle
        .connect(bp)
        .connect(
          envelope(ctx, { attack: 0.02, hold: 1.1, release: 0.9, peak: 1 })
        )
        .connect(ctx.destination);
      jingle.start(0);

      // Two partials, so it rings as metal instead of hissing as filtered
      // noise.
      [2637, 3136].forEach((hz, i) => {
        const osc = ctx.createOscillator();
        osc.type = "sine";
        osc.frequency.value = hz;
        osc
          .connect(
            envelope(ctx, {
              attack: 0.005,
              hold: 0.05,
              release: 1.6,
              peak: 0.22 / (i + 1),
            })
          )
          .connect(ctx.destination);
        osc.start(0);
      });
    },
  },

  // 12 to 15 seconds of tail, which is why it carries its own cooldown in the
  // governor: the `hit` default is 6s and would let one explosion start on top
  // of the last one still decaying.
  explosion: { label: "Explosion", seconds: 13 },

  // Named chants. These are the ones with no synthesized stand-in and no
  // generic fallback — a wrong name is worse than silence — and the reason
  // the catalogue will eventually have to be resolved per artist rather than
  // shipped as a fixed list.
  "we-love-you-landon": {
    label: "We love you Landon",
    seconds: 4,
  },
  "we-love-you-adrian": {
    label: "We love you Adrian",
    seconds: 4,
  },
  "we-love-you-guys": {
    label: "We love you guys",
    seconds: 4,
  },

  // Hecklers. Recordings only, for the same reason the chants are: a human
  // voice is the entire content here, and there is no oscillator arrangement
  // that reads as a man shouting across a room rather than as a broken synth.
  // A fetch failure leaves these silent, which is the right failure — a
  // wrong-sounding heckle is worse than a missing one.
  freebird: {
    label: "Freebird!",
    seconds: 2.5,
  },
  boo: {
    label: "Boooo",
    seconds: 2.5,
  },

  // Added 2026-11-27. Recordings only, like the hecklers above and for the
  // same reason: the content is a human voice. `seconds` is carried for shape
  // only — none of these has a render, so a fetch failure leaves them silent.
  //
  // Levelled as families, not as files. Every take inside a family is within
  // 0.05 dB of its siblings because the engine picks one AT RANDOM per press,
  // so a spread between takes reads as the board being inconsistent rather
  // than as variety. The three i-love-you takes arrived 4.5 dB apart.
  "i-love-you": {
    label: "I love you!",
    seconds: 3,
  },
  "dats-my-jam": {
    label: "Dat's my jam!",
    seconds: 3,
  },
  "love-this-song": {
    label: "Love this song!",
    seconds: 3,
  },
  aww: {
    label: "Awwww",
    seconds: 1.5,
  },
  oooh: {
    label: "Ooooohhhh",
    seconds: 2.5,
  },
  yeah: {
    label: "Yeah!",
    seconds: 1,
  },
  wow: {
    label: "Wow",
    seconds: 1,
  },
  yess: {
    label: "Yesssss",
    seconds: 1.5,
  },
  "come-on": {
    label: "Come on!",
    seconds: 1,
  },
  fire: {
    label: "Fire!",
    seconds: 1,
  },
  damn: {
    label: "Damn!",
    seconds: 1.5,
  },
  booyah: {
    label: "Booyah!",
    seconds: 2,
  },
  // The two long ones. `growl` and `mmm` run 5 and 6 seconds against the one
  // second of a "Yeah!", so they occupy a gap rather than punctuating it.
  growl: {
    label: "Growl",
    seconds: 5,
  },
  mmm: {
    label: "Mmmm",
    seconds: 6,
  },

  // ── Added 2026-12-28 ──────────────────────────────────────────────────
  //
  // These shipped as synth PLACEHOLDERS and none of them is one any more:
  // real takes for all seven landed in public/sfx the same day, and a
  // family with files wins -- see the `variants` line, where the synth is
  // only counted when the family is empty.
  //
  // The renders stay anyway. The loader falls back to the synth when EVERY
  // file in a family fails to fetch, which on a venue's wifi is the
  // difference between a button that sounds wrong and a button that sounds
  // broken. Delete a render only when its sound is deleted.

  // Ba-dum-tss. Two drum hits and a cymbal: the shape is the joke, so the
  // timing matters more than the timbre.
  rimshot: {
    label: "Ba-dum-tss",
    seconds: 1.2,
    render: (ctx) => {
      [0, 0.16].forEach((t0, i) => {
        const body = ctx.createOscillator();
        body.type = "triangle";
        body.frequency.setValueAtTime(i ? 150 : 190, t0);
        body.frequency.exponentialRampToValueAtTime(70, t0 + 0.12);
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.0001, t0);
        g.gain.linearRampToValueAtTime(0.62, t0 + 0.004);
        g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.14);
        body.connect(g).connect(ctx.destination);
        body.start(t0);
        body.stop(t0 + 0.16);

        const snap = noiseSource(ctx, 0.08, 11 + i);
        const bp = ctx.createBiquadFilter();
        bp.type = "bandpass";
        bp.frequency.setValueAtTime(1900, t0);
        const sg = ctx.createGain();
        sg.gain.setValueAtTime(0.0001, t0);
        sg.gain.linearRampToValueAtTime(0.34, t0 + 0.003);
        sg.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.07);
        snap.connect(bp).connect(sg).connect(ctx.destination);
        snap.start(t0);
      });

      // The tss. Bright, and allowed to ring well past the hits.
      const cym = noiseSource(ctx, 0.9, 13);
      const hp = ctx.createBiquadFilter();
      hp.type = "highpass";
      hp.frequency.setValueAtTime(5200, 0);
      const cg = ctx.createGain();
      cg.gain.setValueAtTime(0.0001, 0.32);
      cg.gain.linearRampToValueAtTime(0.45, 0.336);
      cg.gain.exponentialRampToValueAtTime(0.0001, 1.15);
      cym.connect(hp).connect(cg).connect(ctx.destination);
      cym.start(0.32);
    },
  },

  // Womp womp womp womp. Four falling steps with the slide between them --
  // a trombone that stops dead on each note reads as a synth, not a joke.
  "sad-trombone": {
    label: "Womp womp",
    seconds: 1.8,
    render: (ctx) => {
      const steps = [233.1, 207.7, 185.0, 155.6];
      const osc = ctx.createOscillator();
      osc.type = "sawtooth";
      osc.frequency.setValueAtTime(steps[0], 0);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, 0);
      steps.forEach((f, i) => {
        const t0 = i * 0.36;
        osc.frequency.setValueAtTime(osc.frequency.value, t0);
        osc.frequency.exponentialRampToValueAtTime(f, t0 + 0.08);
        g.gain.setValueAtTime(0.0001, t0);
        g.gain.linearRampToValueAtTime(0.85, t0 + 0.05);
        g.gain.setValueAtTime(0.85, t0 + 0.24);
        g.gain.exponentialRampToValueAtTime(0.02, t0 + 0.34);
      });
      // A trombone is nearly all low harmonics; unfiltered sawtooth buzzes.
      const lp = ctx.createBiquadFilter();
      lp.type = "lowpass";
      lp.frequency.setValueAtTime(1100, 0);
      osc.connect(g).connect(lp).connect(ctx.destination);
      osc.start(0);
      osc.stop(1.8);
    },
  },

  // Chirps in threes, which is what makes it read as crickets rather than as
  // a smoke alarm.
  crickets: {
    label: "Crickets",
    seconds: 3,
    render: (ctx) => {
      const frames = Math.ceil(3 * ctx.sampleRate);
      const buffer = ctx.createBuffer(1, frames, ctx.sampleRate);
      const data = buffer.getChannelData(0);
      const chirp = (atSec: number) => {
        const start = Math.floor(atSec * ctx.sampleRate);
        const len = Math.floor(0.03 * ctx.sampleRate);
        for (let i = 0; i < len && start + i < frames; i += 1) {
          const env = Math.sin((Math.PI * i) / len) ** 2;
          data[start + i] +=
            Math.sin((2 * Math.PI * 4600 * i) / ctx.sampleRate) * env * 0.5;
        }
      };
      // Three groups, each three chirps, with the gaps a real field has.
      [0.15, 1.05, 2.0].forEach((base) =>
        [0, 0.075, 0.15].forEach((o) => chirp(base + o))
      );
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      const bp = ctx.createBiquadFilter();
      bp.type = "bandpass";
      bp.frequency.setValueAtTime(4600, 0);
      bp.Q.setValueAtTime(6, 0);
      src.connect(bp).connect(ctx.destination);
      src.start(0);
    },
  },

  // The two-finger whistle: a pitch that scoops UP and holds, which is the
  // part that separates it from a kettle.
  whistle: {
    label: "Whistle",
    seconds: 1.2,
    render: (ctx) => {
      const osc = ctx.createOscillator();
      osc.type = "sine";
      osc.frequency.setValueAtTime(1500, 0);
      osc.frequency.exponentialRampToValueAtTime(2550, 0.12);
      osc.frequency.setValueAtTime(2550, 0.6);
      osc.frequency.exponentialRampToValueAtTime(2300, 0.95);
      osc
        .connect(
          envelope(ctx, { attack: 0.03, hold: 0.62, release: 0.3, peak: 0.8 })
        )
        .connect(ctx.destination);
      osc.start(0);
      osc.stop(1.2);

      // A whistle is air before it is a tone.
      const air = noiseSource(ctx, 1.0, 17);
      const bp = ctx.createBiquadFilter();
      bp.type = "bandpass";
      bp.frequency.setValueAtTime(2400, 0);
      bp.Q.setValueAtTime(3, 0);
      air
        .connect(bp)
        .connect(
          envelope(ctx, { attack: 0.03, hold: 0.6, release: 0.3, peak: 0.12 })
        )
        .connect(ctx.destination);
      air.start(0);
    },
  },

  // Claps that START slow and close up. Built as a buffer rather than from
  // burstSource, because burstSource places its bursts at RANDOM and the
  // whole content of a slow clap is that the spacing is deliberate.
  "slow-clap": {
    label: "Slow clap",
    seconds: 4,
    render: (ctx) => {
      const frames = Math.ceil(4 * ctx.sampleRate);
      const buffer = ctx.createBuffer(1, frames, ctx.sampleRate);
      const data = buffer.getChannelData(0);
      const rnd = mulberry32(23);
      const decay = Math.floor(0.09 * ctx.sampleRate);
      let at = 0.1;
      let gap = 0.62;
      while (at < 3.7) {
        const start = Math.floor(at * ctx.sampleRate);
        for (let i = 0; i < decay && start + i < frames; i += 1) {
          data[start + i] +=
            (rnd() * 2 - 1) * Math.exp((-i / decay) * 5) * 0.85;
        }
        at += gap;
        // Accelerating -- sarcasm turning into applause -- but FLOORED. A
        // purely geometric gap sums to a finite 2.82s, so the loop bound at
        // 3.7s would never be reached and this would spin forever. The floor
        // is also what the sound wants: a slow clap that speeds up without
        // limit becomes a buzz, where a real one tops out at applause rate.
        gap = Math.max(0.14, gap * 0.78);
      }
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      const bp = ctx.createBiquadFilter();
      bp.type = "bandpass";
      bp.frequency.setValueAtTime(1500, 0);
      bp.Q.setValueAtTime(0.9, 0);
      src.connect(bp).connect(ctx.destination);
      src.start(0);
    },
  },

  // The intake of breath. Rising filter and rising level, cut off sharply --
  // a gasp that fades out is a sigh.
  gasp: {
    label: "Gasp",
    seconds: 1.2,
    render: (ctx) => {
      const air = noiseSource(ctx, 0.75, 29);
      const bp = ctx.createBiquadFilter();
      bp.type = "bandpass";
      bp.frequency.setValueAtTime(500, 0);
      bp.frequency.exponentialRampToValueAtTime(1800, 0.42);
      bp.Q.setValueAtTime(1.4, 0);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, 0);
      g.gain.linearRampToValueAtTime(0.75, 0.34);
      g.gain.setValueAtTime(0.75, 0.42);
      g.gain.exponentialRampToValueAtTime(0.0001, 0.56);
      air.connect(bp).connect(g).connect(ctx.destination);
      air.start(0);
    },
  },

  // "One more song!" -- three syllables, twice. The synth can only carry the
  // RHYTHM of the chant, not the words, which is why this one needed the
  // real recording most. It has two now: a full room chanting it four times
  // over eight seconds.
  encore: {
    label: "One more song!",
    seconds: 3,
    render: (ctx) => {
      const syllables = [0, 0.3, 0.6, 1.5, 1.8, 2.1];
      syllables.forEach((t0, i) => {
        const voices = ctx.createGain();
        voices.gain.setValueAtTime(0.3, t0);
        [0, 6, -7].forEach((detune) => {
          const osc = ctx.createOscillator();
          osc.type = "sawtooth";
          osc.frequency.setValueAtTime(i % 3 === 2 ? 155 : 196, t0);
          osc.detune.setValueAtTime(detune, t0);
          osc.connect(voices);
          osc.start(t0);
          osc.stop(t0 + 0.26);
        });
        const vow = ctx.createBiquadFilter();
        vow.type = "bandpass";
        vow.frequency.setValueAtTime(700, t0);
        vow.Q.setValueAtTime(3.5, t0);
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.0001, t0);
        g.gain.linearRampToValueAtTime(0.9, t0 + 0.04);
        g.gain.setValueAtTime(0.9, t0 + 0.17);
        g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.25);
        voices.connect(vow).connect(g).connect(ctx.destination);
      });
    },
  },

  // ── Added 2026-12-28, after the takes came back ───────────────────────
  //
  // No `render` on any of these three. A synth exists to keep a button alive
  // until a recording lands; these arrived AS recordings, so writing one
  // would be inventing a fallback for a file that already plays. `seconds`
  // is only used to size an offline render, so it is here as documentation
  // of the take length and nothing reads it.
  //
  // "Ten more songs" is the greedy version of the encore chant and a
  // separate button on purpose: one is the room asking, the other is the
  // room pushing its luck, and they are funny for different reasons.
  "10-more-songs": {
    label: "Ten more songs!",
    seconds: 4,
  },
  // The canned sitcom laugh. Mechanical and obviously fake, which is the
  // joke -- it is the board laughing, not the room.
  "sitcom-laugh": {
    label: "Laugh track",
    seconds: 5,
  },
  // One person losing it. The opposite number to the laugh track: a single
  // real voice where that one is a machine.
  "crazy-laugh": {
    label: "Crazy laugh",
    seconds: 5,
  },

  breeze: {
    label: "Breeze",
    seconds: 30,
    bed: true,
  },
  surf: {
    label: "Surf",
    seconds: 15,
    bed: true,
  },
  "night-forest": {
    label: "Night forest",
    seconds: 15,
    bed: true,
  },
  "large-crowd": {
    label: "Large crowd",
    seconds: 10,
    bed: true,
  },

  // The synth here is the one that is not an apology. Rain IS filtered noise,
  // so this reads as weather rather than as a stand-in — which is why it was
  // the only sound originally shipped without a file. It now has recordings
  // and they win, but this stays as the fallback precisely because it is good
  // enough to go to air unnoticed.
  rain: {
    label: "Rain",
    seconds: 20,
    bed: true,
    render: (ctx) => {
      // Faded in rather than switched on. Every other bed is a recording that
      // the encoder happened to start quietly; this one would otherwise
      // arrive as a step, which through a PA is a thump.
      const out = ctx.createGain();
      out.gain.setValueAtTime(0.0001, 0);
      out.gain.linearRampToValueAtTime(1, 0.6);
      out.connect(ctx.destination);

      // Two layers, because neither is rain on its own: the wash alone is a
      // radio between stations, and the drops alone are a leaking tap.
      const wash = noiseSource(ctx, 20, 41);
      const hp = ctx.createBiquadFilter();
      hp.type = "highpass";
      hp.frequency.value = 700;
      const lp = ctx.createBiquadFilter();
      lp.type = "lowpass";
      lp.frequency.value = 7000;
      const washTrim = ctx.createGain();
      washTrim.gain.value = 0.8;
      wash.connect(hp).connect(lp).connect(washTrim).connect(out);
      wash.start(0);

      // Individual drops hitting something hard. Deliberately sparse — push
      // the count up and they smear back into the wash, which costs CPU to
      // render and changes nothing you can hear.
      const drops = burstSource(ctx, {
        seconds: 20,
        count: 900,
        decay: 0.012,
        seed: 42,
      });
      const bp = ctx.createBiquadFilter();
      bp.type = "bandpass";
      bp.frequency.value = 3200;
      bp.Q.value = 0.9;
      const dropTrim = ctx.createGain();
      dropTrim.gain.value = 0.5;
      drops.connect(bp).connect(dropTrim).connect(out);
      drops.start(0);
    },
  },

  // Battle ambience for a scene — the artist asked for this against the
  // Revolutionary Etude, which is the clearest statement yet that beds are
  // not just weather.
  battle: { label: "Battle", seconds: 20, bed: true },

  // ---- game cues ---------------------------------------------------------
  //
  // Synthesized rather than recorded, for the same reason thunder is: these
  // have to be there the first time an artist starts a round, on a board
  // opened on a borrowed laptop on venue wifi, and a file that has not
  // finished downloading is a cue that does not fire.

  // GongSong. The one game cue that is a RECORDING rather than a render:
  // a gong is a specific physical object and a synthesized one sounds like a
  // cymbal, which is the joke landing wrong in front of a paying room. The
  // tradeoff is the one the renders exist to avoid -- it has to download --
  // and it is worth taking here because the cue fires only after somebody has
  // paid, by which point the board has been open all night.
  //
  // ONE file, deliberately. The manifest groups by filename stem and the
  // engine picks from a family at random, so a second gong*.m4a would make a
  // branded moment play a different gong sometimes.
  gong: {
    label: "Gong (song gonged)",
    seconds: 6,
  },

  fanfare: {
    label: "Fanfare (winner)",
    seconds: 2.6,
    render: (ctx) => {
      // Three notes up and then the chord: the shape a room recognises as
      // "somebody won" before it has worked out what the notes were.
      //
      // Sawtooth through a filter that snaps open on each attack and closes
      // as the note decays. That filter movement is most of what separates
      // brass from a buzzer — a static sawtooth at this pitch is a doorbell.
      const brass = (freq: number, t0: number, dur: number, peak: number) => {
        const lp = ctx.createBiquadFilter();
        lp.type = "lowpass";
        lp.Q.value = 1.1;
        lp.frequency.setValueAtTime(700, t0);
        lp.frequency.linearRampToValueAtTime(4600, t0 + 0.045);
        lp.frequency.exponentialRampToValueAtTime(1500, t0 + dur);

        const g = ctx.createGain();
        g.gain.setValueAtTime(0.0001, t0);
        g.gain.linearRampToValueAtTime(peak, t0 + 0.022);
        g.gain.setValueAtTime(peak, t0 + dur * 0.55);
        g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
        lp.connect(g).connect(ctx.destination);

        // A detuned pair, not one oscillator. Two players a few cents apart
        // beat against each other and read as a section; one reads as a
        // synthesizer, which is the wrong instrument for this gesture.
        [0, 7].forEach((cents) => {
          const osc = ctx.createOscillator();
          osc.type = "sawtooth";
          osc.frequency.value = freq * Math.pow(2, cents / 1200);
          osc.connect(lp);
          osc.start(t0);
          osc.stop(t0 + dur + 0.05);
        });
      };

      const C5 = 523.25;
      const E5 = 659.25;
      const G5 = 783.99;
      const C6 = 1046.5;

      // The peaks here look low because eight detuned sawtooths summing is
      // loud: at the obvious 0.5 the raw render reached 2.54, and while
      // level() scales every buffer anyway, that only works if the OFFLINE
      // render did not clip on the way. The spec leaves clipping to the
      // hardware and Chrome renders past unity faithfully, but a cue that
      // depends on that is a cue that distorts in whatever browser the venue
      // actually opened. Scaled to land just under 1.0 raw; levelling then
      // brings it up to the same loudness as everything else in the
      // catalogue, which is where it belongs.
      //
      // The pickup: short, even, and deliberately a touch quieter than the
      // chord, so the chord lands as the arrival rather than as a fourth note.
      brass(C5, 0.0, 0.17, 0.18);
      brass(E5, 0.15, 0.17, 0.19);
      brass(G5, 0.3, 0.19, 0.2);

      // The arrival, held. Spread across the octave rather than a close
      // triad — a wide chord sounds like more players.
      [C5, E5, G5, C6].forEach((f) => brass(f, 0.48, 1.9, 0.15));

      // Timpani under the arrival. Without something below 150Hz the chord
      // sits thin on a PA and the moment has no floor.
      const drum = ctx.createOscillator();
      drum.type = "sine";
      drum.frequency.setValueAtTime(104, 0.48);
      drum.frequency.exponentialRampToValueAtTime(62, 1.5);
      const dg = ctx.createGain();
      dg.gain.setValueAtTime(0.0001, 0.48);
      dg.gain.linearRampToValueAtTime(0.33, 0.5);
      dg.gain.exponentialRampToValueAtTime(0.0001, 2.0);
      drum.connect(dg).connect(ctx.destination);
      drum.start(0.48);
      drum.stop(2.1);
    },
  },

  sparkle: {
    label: "Sparkle (reveal)",
    // Longer than the cascade, so the last bells ring out inside the render
    // rather than being cut off at the edge of the buffer.
    seconds: 3.0,
    render: (ctx) => {
      // The sound of the title arriving a letter at a time. Paced at 70ms to
      // match the 0.07s stagger on .tv-reveal-char, so on a title of any
      // length the first second of this lands letter for letter with the
      // sparkles on screen.
      //
      // Bells rather than sine pings: an FM pair at a non-integer ratio
      // gives the inharmonic clang a struck bell has, and a pure sine at
      // these frequencies is a telephone tone.
      const bell = (freq: number, t0: number, dur: number, peak: number) => {
        const carrier = ctx.createOscillator();
        carrier.type = "sine";
        carrier.frequency.value = freq;

        const mod = ctx.createOscillator();
        mod.type = "sine";
        mod.frequency.value = freq * 3.47;
        const modDepth = ctx.createGain();
        // The index decays faster than the note, which is what makes a bell
        // bright on the strike and pure as it rings out.
        modDepth.gain.setValueAtTime(freq * 1.6, t0);
        modDepth.gain.exponentialRampToValueAtTime(freq * 0.05, t0 + dur * 0.4);
        mod.connect(modDepth).connect(carrier.frequency);

        const g = ctx.createGain();
        g.gain.setValueAtTime(0.0001, t0);
        g.gain.linearRampToValueAtTime(peak, t0 + 0.004);
        g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
        carrier.connect(g).connect(ctx.destination);

        mod.start(t0);
        mod.stop(t0 + dur);
        carrier.start(t0);
        carrier.stop(t0 + dur);
      };

      // A pentatonic set, so any two bells that overlap are consonant
      // whatever order the scatter puts them in. A scale with a semitone in
      // it turns a dense cascade into a cluster.
      const SCALE = [1046.5, 1174.7, 1396.9, 1568.0, 1760.0, 2093.0, 2349.3];
      const rnd = mulberry32(17);
      for (let i = 0; i < 22; i += 1) {
        const t0 = i * 0.07 + rnd() * 0.02;
        // Walking up the scale rather than hopping about it: a rising line
        // reads as something being uncovered, which is the thing on screen.
        const step = Math.min(
          SCALE.length - 1,
          Math.floor((i / 22) * SCALE.length + rnd() * 1.4)
        );
        bell(SCALE[step], t0, 0.9 + rnd() * 0.5, 0.22 + rnd() * 0.1);
      }

      // Two last bells an octave up, held, so the cue finishes rather than
      // just running out of pings.
      bell(SCALE[SCALE.length - 1] * 2, 1.62, 1.0, 0.2);
      bell(SCALE[2] * 2, 1.68, 0.95, 0.16);

      // A breath of air under the bells. Bandpassed noise swelling and
      // falling away — on its own it is nothing, and without it the cascade
      // sounds like it is happening in a different room from the band.
      const air = noiseSource(ctx, 2.2, 91);
      const bp = ctx.createBiquadFilter();
      bp.type = "bandpass";
      bp.frequency.setValueAtTime(2600, 0);
      bp.frequency.exponentialRampToValueAtTime(7200, 1.7);
      bp.Q.value = 0.7;
      const ag = ctx.createGain();
      ag.gain.setValueAtTime(0.0001, 0);
      ag.gain.linearRampToValueAtTime(0.26, 0.9);
      ag.gain.exponentialRampToValueAtTime(0.0001, 2.2);
      air.connect(bp).connect(ag).connect(ctx.destination);
      air.start(0);
    },
  },

  test: {
    label: "Test tone",
    seconds: 1.2,
    render: (ctx) => {
      // A steady 1 kHz tone is what an engineer expects for setting a
      // channel's gain, so the level gets dialled in before doors rather than
      // discovered during a ballad. It is levelled along with everything else,
      // which is the point: it stands in for how loud the effects will be.
      const osc = ctx.createOscillator();
      osc.type = "sine";
      osc.frequency.value = 1000;
      osc
        .connect(
          envelope(ctx, { attack: 0.01, hold: 1, release: 0.15, peak: 1 })
        )
        .connect(ctx.destination);
      osc.start(0);
    },
  },
};

export const SOUND_LIST: {
  id: SoundId;
  label: string;
  bed: boolean;
  // Carried so the operator panel can group the buttons the same way the
  // fan's picker does. Seventeen buttons in one row is a wall; the same
  // seventeen under Crowd / Hits / Hecklers / Chants / Ambience is a menu.
  kind: SoundKind;
  // How many takes the button will choose between. Surfaced on the operator
  // panel so that dropping a file into public/sfx can be CONFIRMED at the
  // desk — otherwise the only way to tell a new variant loaded is to mash the
  // button and listen for something you have not heard yet.
  variants: number;
}[] = (Object.keys(SOUNDS) as SoundId[]).map((id) => ({
  id,
  label: SOUNDS[id].label,
  bed: SOUNDS[id].bed === true,
  kind: SOUND_KIND[id],
  variants: SFX_FAMILIES[id]?.length || (SOUNDS[id].render ? 1 : 0),
}));

// Ids no fan may fire, however the request is shaped.
//
// The reference tone, because it exists for whoever is setting the gain and
// would be a strange thing for a room to be able to trigger. The game cues,
// because they MEAN something — a fanfare is the board saying somebody won,
// and a fan who could fire it at will could tell the room a lie.
// The cues the game fires. Exported so the operator panel can file them
// apart from the catalogue: they still need auditioning at the desk — a cue
// nobody has heard is a cue that fails in front of a room — but listing them
// among the hits would say a fan could press them.
export const GAME_CUE_IDS: readonly SoundId[] = ["fanfare", "sparkle", "gong"];

const NOT_FAN_PLAYABLE: ReadonlySet<SoundId> = new Set<SoundId>([
  "test",
  ...GAME_CUE_IDS,
]);

export const isGameCue = (id: SoundId): boolean =>
  NOT_FAN_PLAYABLE.has(id) && id !== "test";

// Everything else. Also the gate that stops an unknown or crafted `sound`
// value reaching play().
const FAN_PLAYABLE: ReadonlySet<string> = new Set(
  (Object.keys(SOUNDS) as SoundId[]).filter((id) => !NOT_FAN_PLAYABLE.has(id))
);

export const isFanSoundId = (value: unknown): value is SoundId =>
  typeof value === "string" && FAN_PLAYABLE.has(value);

// What a buffer's RMS already is, WITHOUT touching it.
//
// A FILE IS NEVER RESCALED. Its level is a decision somebody made in a DAW
// against a recording of the actual room, and the whole point of making it
// there is that nothing downstream second-guesses it. This exists only because
// endsAbruptly needs to know how loud the tail is relative to the body before
// it decides whether to fade it.
//
// It used to be level() here, which rescaled every sample on load: RMS to
// TARGET_RMS, clamped by PEAK_CEILING. On 20 of the 26 files the CLAMP was
// what bound, so in practice it was a peak normaliser -- it handed rain2
// +25dB and shh +27dB and then wondered why a wall-of-sound shout and a
// sparse explosion, both sitting at the same RMS, were nothing like as loud
// as each other in a noisy bar. APPLAUSE_TRIM and SHH_TRIM were patches on
// exactly that. Adrian, 2026-11-26: "ideally i want the code to put them on
// full vol and let the sounds themselves be balanced."
const measureRms = (buffer: AudioBuffer): number => {
  let sumSquares = 0;
  let count = 0;
  for (let c = 0; c < buffer.numberOfChannels; c += 1) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < data.length; i += 1) {
      sumSquares += data[i] * data[i];
      count += 1;
    }
  }
  return count ? Math.sqrt(sumSquares / count) : 0;
};

// Scale a RENDERED buffer in place. Synthesized sounds have no author and no
// DAW pass behind them, so they still need putting on a target; see TARGET_RMS
// above for why RMS leads and the peak only clamps. NOT used on files.
const level = (buffer: AudioBuffer): number => {
  let sumSquares = 0;
  let peak = 0;
  let count = 0;
  for (let c = 0; c < buffer.numberOfChannels; c += 1) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < data.length; i += 1) {
      const v = data[i];
      sumSquares += v * v;
      const abs = v < 0 ? -v : v;
      if (abs > peak) peak = abs;
      count += 1;
    }
  }
  if (!count || peak === 0) return 0;
  const rms = Math.sqrt(sumSquares / count);
  let gain = rms > 0 ? TARGET_RMS / rms : 1;
  if (peak * gain > PEAK_CEILING) gain = PEAK_CEILING / peak;
  if (gain === 1) return rms;
  for (let c = 0; c < buffer.numberOfChannels; c += 1) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < data.length; i += 1) data[i] *= gain;
  }
  return rms * gain;
};

// Does this recording stop dead, or has someone already faded it?
//
// Worth asking per file rather than fading everything, because the answer is
// genuinely mixed: of the beds shipped here, breeze, surf, large-crowd and
// battle all taper on their own, while night-forest and both rains run at
// full level into the last sample. A blanket fade would leave the first group
// double-faded and would eat the tail of battle, which is still doing
// something two seconds from the end.
//
// Measured against the level the buffer was just normalised to, so it does
// not care how loud the source was.
const TAIL_WINDOW_S = 0.5;
const TAIL_HOT_RATIO = 0.45;

const endsAbruptly = (buffer: AudioBuffer, levelled: number): boolean => {
  const frames = Math.min(
    buffer.length,
    Math.ceil(TAIL_WINDOW_S * buffer.sampleRate)
  );
  if (frames < 1 || levelled <= 0) return false;
  let sumSquares = 0;
  let count = 0;
  for (let c = 0; c < buffer.numberOfChannels; c += 1) {
    const data = buffer.getChannelData(c);
    for (let i = data.length - frames; i < data.length; i += 1) {
      const v = data[i];
      sumSquares += v * v;
      count += 1;
    }
  }
  if (!count) return false;
  return Math.sqrt(sumSquares / count) > levelled * TAIL_HOT_RATIO;
};

// Random, but never twice running. Naive random repeats one time in N, and a
// back-to-back repeat is the exact thing a family exists to prevent — it is
// also the only repeat anyone actually notices. So the draw is taken from the
// OTHER variants rather than re-rolled until it differs, which stays uniform
// over them instead of quietly biasing toward whatever was not played last.
//
// Pure, and exported, because the index shift below is the one line here that
// can be wrong in a way nobody hears: an off-by-one would drop a take out of
// the rotation for the whole show and still sound fine.
export const pickNextVariant = (
  last: number | undefined,
  count: number,
  rand: () => number = Math.random
): number => {
  if (count <= 1) return 0;
  // With a previous pick to avoid there are count-1 candidates; the shift maps
  // [0, count-2] onto [0, count-1] with `last` removed.
  const span = last === undefined ? count : count - 1;
  let i = Math.floor(rand() * span);
  if (last !== undefined && i >= last) i += 1;
  return i;
};

export interface SoundBoard {
  // Must be called from a user gesture the first time. Resolves to whether
  // the board can actually make a noise.
  unlock: () => Promise<boolean>;
  // Returns whether the sound actually fired, so a caller can tell a governed
  // drop from a play.
  //
  // `playing` answers "is a song on right now?" for the when-gate and must be
  // allowed to be null — see resolvePlaying. A caller that omits it gets the
  // honest unknown, which never blocks.
  play: (
    id: SoundId,
    opts?: { force?: boolean; playing?: SoundPlaying }
  ) => boolean;
  // Why the last drop happened, for the operator panel. A room that goes quiet
  // should be explicable at the desk rather than looking broken.
  lastDecision: () => SoundDecision | null;
  // Would this fire right now? Does not consume any budget.
  check: (id: SoundId, playing?: SoundPlaying) => SoundDecision;
  // Tonight's rule set. A dueling-pianos show and a listening room want
  // opposite amounts of governance from the same catalogue.
  setPreset: (preset: SoundPresetId) => void;
  // New show: clear every clock and per-show counter.
  resetGovernor: () => void;
  // Whether a press RIGHT NOW would be audible: armed, and the context still
  // running. Not a latch -- see `running` in the implementation.
  isReady: () => boolean;
  // null while healthy, otherwise which signal caught a dead audio device
  // ("device error" from the browser's own event, "clock stalled" from the
  // watchdog). Surfaced on the board so a silent venue is diagnosable.
  failure: () => string | null;
  // A snapshot for the remote report. See the implementation for why the
  // screen alone cannot tell the three silences apart.
  diagnostics: () => Record<string, unknown>;
  // Told when that answer changes, so the host can offer the enable button
  // again. Returns an unsubscribe. One listener; the host is the only caller.
  onStateChange: (fn: (armed: boolean) => void) => () => void;
  close: () => void;
}

export const createSoundBoard = (options?: {
  volume?: number;
  preset?: SoundPresetId;
  // Only so a test can watch the stalled-clock detector fire without waiting
  // four seconds or mocking the clock out from under an async unlock.
  watchdogMs?: number;
  // Only for the fade and level tests, which assert absolute schedule times
  // against a deliberately frozen clock. They are about how runs of a bed
  // share a level, not about when a sound starts, and a lead of 0 keeps their
  // arithmetic readable. The lead itself has its own test.
  startLeadS?: number;
}): SoundBoard => {
  const volume = options?.volume ?? 1;
  const watchdogMs = options?.watchdogMs ?? WATCHDOG_MS;
  const startLead = options?.startLeadS ?? START_LEAD_S;

  // The single global cooldown this used to carry has been replaced by the
  // governor, which knows what KIND each sound is. That is a deliberate
  // loosening as much as a tightening: one cooldown for everything had to be
  // set for the worst case, so it throttled applause — the one sound whose
  // degenerate case is the desired case — to protect the room from airhorns.
  const governor: RoomGovernor = createRoomGovernor(
    options?.preset ?? DEFAULT_PRESET
  );
  let lastDecision: SoundDecision | null = null;

  let ctx: AudioContext | null = null;
  let master: GainNode | null = null;
  let ready = false;
  // WHY `state === "running"` IS NOT A HEALTH CHECK.
  //
  // Adrian, 2026-12-28: "i cant be losing sound on the tv board. i reloaded in
  // place. got the sound button. clicked it. no sound." Measured the same day
  // against the live board: `new AudioContext()` does NOT throw when the
  // device is exhausted -- it builds eighty of them without complaint -- and a
  // context whose device has died does NOT move to "closed". It sits there
  // reporting "running" while the renderer feeds the PA nothing. So the old
  // `running()` said yes, `unlock()` returned true, the enable button went
  // away, and the venue heard silence with nothing on screen to say why.
  //
  // What the browser DOES do is fire an `error` event on the context, which
  // this file used to throw on the floor: fifteen of them showed up in the
  // probe's console with no listener attached. That event, plus a clock that
  // stops advancing, are the two signals a dead device actually gives.
  let deviceFailed = false;
  let failureReason: string | null = null;
  let watchdog: ReturnType<typeof setInterval> | null = null;
  let lastClock = -1;
  let rendering: Promise<void> | null = null;
  // Told whenever the context leaves or regains "running", so the host can
  // put the enable button back. See the armed-but-silent note on `running`.
  let onState: ((armed: boolean) => void) | null = null;
  // Set while a self-heal resume is in flight, so a burst of presses against
  // a suspended context fires one resume rather than one each.
  let reviving = false;
  // EVERY RUN OF EVERY BED THAT IS STILL SOUNDING. A set per id, not one
  // entry per id.
  //
  // It went one slot for all beds (any bed killed any other — rain deleted by
  // a cheer), then one slot per bed id (rain survives the cheer, but a second
  // rain press killed the rain). Adrian, 2026-11-18: "someone pressing rain
  // while its still playing from someone else's previous press should smoothly
  // just overlap making sound keep goin on."
  //
  // He is right, and the old behaviour was worse than a cap: the press a fan
  // made to KEEP the weather going was the press that interrupted it. Twenty
  // seconds into a rain, somebody reaching for more rain got a quarter-second
  // dip and a restart from the top.
  //
  // So nothing is stopped. The runs of one bed share a level between them —
  // see renormalizeBed — which is what makes a second press read as the rain
  // carrying on past where it would have ended rather than as rain getting
  // louder. Extended, not stacked.
  const activeBeds = new Map<SoundId, Set<BedRun>>();
  const buffers = new Map<SoundId, AudioBuffer[]>();
  // How many takes of each id are sounding right now. Counted rather than
  // derived, because Web Audio will not tell you: a source that has started
  // is not enumerable, and once it ends it is gone.
  //
  // Absent means none — the entry is deleted rather than left at zero, so the
  // map stays the size of what is actually playing.
  const voices = new Map<SoundId, number>();
  const voiceCount = (id: SoundId): number => voices.get(id) ?? 0;
  // Which buffers stop dead and therefore need a tail fade scheduled. Decided
  // once at load, where the audio is already being walked for levelling,
  // rather than on every press.
  const needsTailFade = new WeakMap<AudioBuffer, boolean>();
  // The variant each family played last, so the next pick can avoid it.
  const lastVariant = new Map<SoundId, number>();
  const pickVariant = (id: SoundId, count: number): number => {
    const i = pickNextVariant(lastVariant.get(id), count);
    lastVariant.set(id, i);
    return i;
  };

  const renderAll = async (live: AudioContext) => {
    const Offline =
      window.OfflineAudioContext ??
      (window as unknown as { webkitOfflineAudioContext?: typeof OfflineAudioContext })
        .webkitOfflineAudioContext;
    if (!Offline) return;

    // Rendered up front, at unlock, so that play() is a buffer hand-off with
    // no decode or network in the path.
    //
    // A SOUND BECOMES PLAYABLE THE MOMENT ITS OWN FILE LANDS, not when the
    // last of the set does. This used to be all-or-nothing: `ready` was set
    // after the Promise.all below, so every press returned false until the
    // slowest file in the catalogue had downloaded AND decoded. That was
    // invisible — a drop looks exactly like a dead button — and it got worse
    // in proportion to the catalogue, which is how it surfaced: the set went
    // from 25 files to 46 (7.4 MB) and the dead window went with it.
    //
    // Nothing here needed to wait on anything else. Each id's buffers are
    // stored as they resolve, and play() already refuses an id it has no
    // buffer for, so arming per sound is both correct and what the room
    // expects: press a button, hear that button.
    await Promise.all(
      (Object.keys(SOUNDS) as SoundId[]).map(async (id) => {
        const spec = SOUNDS[id];
        const urls = SFX_FAMILIES[id] ?? [];

        if (urls.length) {
          // A FILE IS NOT LEVELLED. This block used to normalise every take
          // on load, and killing that is what "the files own their own
          // level" means -- measureRms below is read only to decide whether
          // the take ends abruptly enough to need a tail fade.
          //
          // The cost is that a family of takes at different levels IS a
          // volume lottery, and nothing here will save it. That is a
          // mastering job on the files, which is the right place for it:
          // see sfx-files-are-authoritative.
          const decoded = await Promise.all(
            urls.map(async (url) => {
              try {
                const res = await fetch(url);
                const buffer = await live.decodeAudioData(await res.arrayBuffer());
                needsTailFade.set(buffer, endsAbruptly(buffer, measureRms(buffer)));
                return buffer;
              } catch {
                return null;
              }
            })
          );
          const loaded = decoded.filter((b): b is AudioBuffer => b !== null);
          if (loaded.length) {
            buffers.set(id, loaded);
            // Armed as soon as anything at all can make a noise.
            ready = true;
            return;
          }
          // Every variant failed. Fall through to the synth rather than
          // leaving a dead button on the panel.
        }

        if (!spec.render) return;
        // Caught per sound, like the file path above it. An unguarded synth
        // meant one bad render rejected the whole Promise.all, which
        // rejected renderAll, which rejected unlock — and took every other
        // sound on the board down with it over one broken button.
        try {
          const offline = new Offline(
            1,
            Math.ceil(spec.seconds * SAMPLE_RATE),
            SAMPLE_RATE
          );
          spec.render(offline);
          const rendered = await offline.startRendering();
          needsTailFade.set(rendered, endsAbruptly(rendered, level(rendered)));
          buffers.set(id, [rendered]);
          ready = true;
        } catch (err) {
          console.error(`soundFx: ${id} failed to render`, err);
        }
      })
    );
  };

  // ARMED IS NOT THE SAME AS RUNNING, and this is the difference that made a
  // board go quiet mid-gig on 2026-12-23 with nothing on screen to say so.
  //
  // `ready` is a latch set once, when the buffers finished rendering. The
  // CONTEXT can leave "running" long after that and entirely on its own: a
  // laptop lid closing, the display sleeping, the OS suspending the tab,
  // Safari backgrounding the page. Nothing in the DOM changes, the board
  // keeps drawing reactions as they arrive, and `source.start()` on a frozen
  // clock throws nothing and makes no noise. So every press after that
  // returned TRUE from a silent board -- which also drew the heckler's name
  // over silence, the one thing the credit-what-reached-the-room rule in
  // TvBoard exists to prevent.
  const running = () =>
    !!ctx && ctx.state === "running" && !deviceFailed;

  // One way in to "the device is gone". Idempotent, because the error event
  // and the clock watchdog can both notice the same death, and because a
  // second report must not fire onState twice and flap the button.
  const condemn = (reason: string) => {
    if (deviceFailed) return;
    deviceFailed = true;
    failureReason = reason;
    ready = false;
    // Left loud on purpose: this is the line that tells us which of the two
    // signals caught it when the board goes quiet in a venue.
    console.error(`soundFx: audio device failed (${reason}) — rearming`);
    onState?.(false);
  };

  // A RUNNING CONTEXT WHOSE CLOCK HAS STOPPED IS A SILENT ONE.
  //
  // `currentTime` only advances while the renderer is actually pulling
  // samples, so two equal readings a few seconds apart, taken while the state
  // still claims "running", mean the device stopped feeding it. This catches
  // the deaths that never fire an error event. It is deliberately slow: it
  // costs one property read every few seconds and must never be the thing
  // that keeps a sleeping TV awake.
  const startWatchdog = () => {
    if (watchdog || typeof window === "undefined") return;
    lastClock = -1;
    watchdog = setInterval(() => {
      if (!ctx || deviceFailed) return;
      if (ctx.state !== "running") {
        // Suspended is a legitimately frozen clock; revive() owns that case.
        lastClock = -1;
        return;
      }
      const now = ctx.currentTime;
      if (lastClock >= 0 && now === lastClock) {
        condemn("clock stalled");
        return;
      }
      lastClock = now;
    }, watchdogMs);
    // Node's timers keep the process alive; a browser's do not and have no
    // unref at all. Without this the test runner hangs on every board a test
    // arms and does not explicitly close.
    (watchdog as unknown as { unref?: () => void }).unref?.();
  };

  // A CONTEXT CAN SAY "running" BEFORE IT IS PRODUCING ANYTHING.
  //
  // WebKit resolves resume() and flips the state well before the audio device
  // is actually pulling samples, and a source started inside that window is
  // simply lost. That is why the board's first press made no sound and the
  // second one did: the first press was what woke the device, and its own
  // arming tone went out into a renderer that had not started yet.
  //
  // The clock is the honest signal -- `currentTime` only moves once samples
  // are really being pulled -- so arming waits for it to move. Bounded, and
  // it returns false rather than throwing: a device that never starts is a
  // board that is not armed, which the enable button already knows how to
  // present.
  const awaitClock = async (): Promise<boolean> => {
    if (!ctx) return false;
    const started = ctx.currentTime;
    const deadline = Date.now() + CLOCK_START_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (!ctx || ctx.state !== "running") return false;
      if (ctx.currentTime > started) return true;
      await new Promise((r) => setTimeout(r, CLOCK_POLL_MS));
    }
    // Not condemned: a context that has not started is not the same as one
    // that started and died, and the press that follows may well start it.
    return !!ctx && ctx.currentTime > started;
  };

  const stopWatchdog = () => {
    if (watchdog) clearInterval(watchdog);
    watchdog = null;
    lastClock = -1;
  };

  // Ask for it back. A context suspended by the environment can usually be
  // resumed without a fresh gesture, because user activation is sticky for
  // the document once the board has been armed -- so the common case heals
  // with nobody touching the laptop. When it cannot, `onState(false)` is what
  // puts the enable button back on the screen, which is the only route left.
  const revive = () => {
    // A condemned context resumes perfectly happily and still makes no
    // sound, so asking it again is pure spin. Only a replacement helps, and
    // unlock() owns that.
    if (!ctx || reviving || deviceFailed || ctx.state === "closed") return;
    reviving = true;
    ctx.resume().then(
      () => {
        reviving = false;
        onState?.(running() && ready);
      },
      () => {
        reviving = false;
        onState?.(false);
      }
    );
  };

  // NEVER throws. Every caller treats it as "did the board arm?", and an
  // unlock that rejects instead means the board sits on `locked` forever
  // with an unhandled rejection in a console nobody is looking at — which
  // was one of three ways the sound could die on a board mid-gig and not
  // come back.
  const unlock = async () => {
    if (typeof window === "undefined") return false;
    const AC =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext;
    if (!AC) return false;

    try {
      // A context that has been closed can never resume, so a stale one is
      // replaced rather than retried. Constructing one is wrapped anyway: it
      // was long believed to throw once a page held too many, and the
      // 2026-12-28 probe showed it does not (eighty built cleanly), but a
      // throw out of a click handler must still read as "not armed".
      if (!ctx || ctx.state === "closed" || deviceFailed) {
        // A condemned context is thrown away exactly like a closed one. It
        // will never make sound again, and nothing short of a new context
        // gets the board back — which is why reloading the page used to be
        // no help while closing the tab was.
        if (deviceFailed && ctx) {
          stopWatchdog();
          ctx.close().catch(() => {});
        }
        deviceFailed = false;
        failureReason = null;
        ctx = new AC();
        // The browser's own death notice. Without this listener the event
        // fires into an empty console and the board carries on claiming it
        // is armed.
        ctx.addEventListener("error", () => condemn("device error"));
        // The board is unattended by definition -- it is a screen on a wall
        // with a cable to the PA -- so it has to notice this itself rather
        // than wait to be prodded.
        ctx.addEventListener("statechange", () => {
          const armed = running() && ready;
          onState?.(armed);
          if (!armed && ctx?.state === "suspended") revive();
        });
        master = ctx.createGain();
        master.gain.value = volume;
        master.connect(ctx.destination);
        // Whatever the dead context was playing is gone, and none of it will
        // ever report that it ended. The bed runs go with it: their nodes
        // belong to the context that is being thrown away, so holding on to
        // them would have the next press share a level with silence.
        voices.clear();
        activeBeds.clear();
        // Buffers belong to the context that decoded them.
        buffers.clear();
        rendering = null;
        ready = false;
      }

      // A context built outside a gesture starts suspended, and resume()
      // only succeeds from inside one — so this is called speculatively on
      // mount (a kiosk or autoplay-allowed browser lets it through and the
      // venue never sees a prompt) and again from the enable button when it
      // doesn't.
      await ctx.resume();
      if (ctx.state !== "running") return false;

      if (!buffers.size) {
        // Shared so a second press landing mid-render does not start over.
        //
        // Cleared again afterwards if it produced nothing. Holding a settled
        // failed promise here was the bug that made a dead board
        // unrecoverable: every later press — including the enable button —
        // awaited that same already-finished promise, found no buffers, and
        // reported failure without ever retrying. Only a brand new document
        // could escape it.
        rendering = rendering ?? renderAll(ctx);
        try {
          await rendering;
        } finally {
          if (!buffers.size) rendering = null;
        }
      }
      // Both conditions, in this order: something to play, and a device that
      // is really playing it. Reporting armed on the first alone is what put
      // the arming tone into a renderer that had not started.
      ready = buffers.size > 0 && (await awaitClock());
      if (ready) startWatchdog();
      return ready;
    } catch (err) {
      console.error("soundFx unlock failed:", err);
      if (!buffers.size) rendering = null;
      ready = false;
      return false;
    }
  };

  // ONE BED, ONE LEVEL, HOWEVER MANY RUNS OF IT ARE OPEN.
  //
  // Two takes of the same rain at full gain is two rains — louder weather,
  // not longer weather, and the fan who pressed it wanted longer. Equal power
  // (1/sqrt(n)) holds the sum where a single run sat, so an overlap is heard
  // as the texture continuing and not as somebody leaning on a fader.
  //
  // It runs on the way DOWN as well as up. A run ending hands its share back
  // to the others, and since a bed that stops dead is already fading out over
  // its last two seconds, the others coming up underneath it is exactly the
  // crossfade that makes the hand-off seamless.
  //
  // `arriving` is the run that has only just started: its level is set
  // outright rather than ramped, because ramping down from full gain would
  // put a bump at the front of every overlap.
  //
  // `over` is how long the survivors take to move. An arrival is quick — the
  // sum is not changing, so there is nothing to hear. A DEPARTURE is matched
  // to the length of the departing run's own fade, so the two slopes cross
  // and the sum holds; see retireBedRun.
  const renormalizeBed = (
    id: SoundId,
    at: number,
    arriving?: BedRun,
    over: number = BED_FADE_S
  ) => {
    const runs = activeBeds.get(id);
    if (!runs?.size) return;
    const share = 1 / Math.sqrt(runs.size);
    runs.forEach((run) => {
      try {
        if (run === arriving) {
          // From silence, over BED_RISE_S. Not from `share` -- see above.
          run.level.gain.setValueAtTime(0.0001, at);
          run.level.gain.linearRampToValueAtTime(share, at + BED_RISE_S);
          return;
        }
        run.level.gain.cancelScheduledValues(at);
        run.level.gain.setValueAtTime(run.level.gain.value, at);
        run.level.gain.linearRampToValueAtTime(share, at + over);
      } catch {
        // The node belongs to a context that has gone away.
      }
    });
  };

  // A RUN LETS GO OF ITS SHARE, AND THE OTHERS TAKE IT UP AS IT GOES.
  //
  // Timing is the whole point. Waiting for `ended` to redistribute means the
  // survivors rise AFTER the departing run is already silent, so two rains
  // become one rain by way of a 3dB dip and then a quarter-second swell back
  // — a fader move, which is exactly what the shared level exists to avoid.
  // Retiring a run as its own fade STARTS, over that fade's own length, puts
  // the two slopes on top of each other and the sum stays put.
  //
  // Idempotent by way of the set: `delete` tells us whether this run was
  // still open, so the scheduled retirement and `ended` can both fire and
  // only the first does anything.
  const retireBedRun = (id: SoundId, run: BedRun, over: number) => {
    const open = activeBeds.get(id);
    if (!open?.delete(run)) return;
    if (open.size) renormalizeBed(id, ctx?.currentTime ?? 0, undefined, over);
    else activeBeds.delete(id);
  };

  const play: SoundBoard["play"] = (id, opts) => {
    if (!ready || !ctx || !master) return false;
    // BEFORE the governor, for the same reason as the voice cap below: a drop
    // must not stamp a cooldown for a sound the room never heard.
    if (!running()) {
      lastDecision = { ok: false, reason: "asleep", retryInMs: 0 };
      revive();
      return false;
    }
    const family = buffers.get(id);
    if (!family?.length) return false;
    const spec = SOUNDS[id];

    // A drop, not a queue. See the header — a queue only moves the pile-up
    // into the next song.
    //
    // A forced play is an operator action — the engineer setting a level, or
    // the tone that confirms the board just armed — so it is neither governed
    // nor RECORDED. Letting it record cost the room the first real reaction
    // after arming every time, and would have muted the crowd after each
    // press while someone auditioned the panel.
    if (!opts?.force) {
      // BEFORE the governor, not after. tryPlay CONSUMES -- it stamps the
      // cooldown and the budget clock as it passes -- so a voice-capped drop
      // checked afterwards would silence the sound AND burn its slot, leaving
      // the room quiet for the cooldown of something nobody ever heard. Same
      // reasoning as picking the variant after governance, below.
      if (voiceCount(id) >= MAX_VOICES_PER_SOUND) {
        lastDecision = { ok: false, reason: "voices", retryInMs: 0 };
        return false;
      }

      // A SUSTAIN IS NOT AN ARRIVAL.
      //
      // Ambience carries an 8s room-wide cooldown and an 8s density budget,
      // and both were written about a texture ARRIVING. Pressing rain four
      // seconds into a twenty-five second rain is not a texture arriving — it
      // is the one already in the room being held open — and the rate limit
      // written for the first case was quietly answering the second. The
      // press that meant "keep it going" was dropped before it ever reached a
      // speaker, which is most of why this looked like a one-voice board.
      //
      // Only this layer can tell the two apart. The governor hears the whole
      // room, but it has clocks, not ears: it does not know what is still
      // AUDIBLE, and a bed is the one sound long enough for the difference to
      // matter.
      //
      // The RATE limits come off. The hard ones do not: `spent` is a lifetime
      // cap and `when` is this room saying it does not want this sound right
      // now, and neither stops being true because the sound happens to still
      // be playing. And a sustain never CONSUMES — it stamps no clock, so
      // holding the rain open does not push back the night's first thunder.
      const sustaining = !!spec.bed && (activeBeds.get(id)?.size ?? 0) > 0;
      const now = { nowMs: Date.now(), playing: opts?.playing ?? null };
      if (sustaining) {
        const seen = governor.check(id, now);
        lastDecision =
          seen.ok || seen.reason === "cooldown" || seen.reason === "budget"
            ? { ok: true }
            : seen;
        if (!lastDecision.ok) return false;
      } else {
        const decision = governor.tryPlay(id, now);
        lastDecision = decision;
        if (!decision.ok) return false;
      }
    }

    const at = ctx.currentTime + startLead;

    // Its own gain node, so a bed can be trimmed under the one-shots and
    // faded independently of everything else running.
    const gain = ctx.createGain();
    const trim = spec.trim ?? 1;
    gain.gain.setValueAtTime(trim, at);
    // A bed gets a second node downstream carrying its share of the bed's
    // level, so sharing that level out never touches the schedule the tail
    // fade lives on. One-shots have no share to carry and go straight out.
    const level = spec.bed ? ctx.createGain() : null;
    if (level) {
      gain.connect(level);
      level.connect(master);
    } else {
      gain.connect(master);
    }

    const source = ctx.createBufferSource();
    // Picked AFTER governance, so a drop does not burn a variant: otherwise a
    // blocked press would still advance the no-repeat state and the next
    // allowed press could repeat what the room last actually heard.
    const buffer = family[pickVariant(id, family.length)];
    source.buffer = buffer;
    source.connect(gain);
    // Started at the same clock reading the fades are scheduled against, so
    // the tail lands on the end of the buffer rather than near it -- and a
    // short lead ahead of now, so the audio thread receives it before the
    // moment it is meant to begin. See START_LEAD_S.
    source.start(at);

    // ── Holding a voice, and giving it back ──────────────────────────────
    //
    // A forced play neither counts nor is counted against: it is the board's
    // own voice -- the arming tone, the fanfare over a winner's name -- and
    // the cap exists to govern the crowd. A game cue that could be starved by
    // ten cheers, or that could starve them, would be the cap deciding
    // something it was never asked about.
    //
    // RELEASED TWO WAYS, because one is not enough. onended is the honest
    // signal and fires on a natural finish and on an explicit stop alike; the
    // timer is the safety net for the case that has already bitten this board
    // -- a suspended or closed context, a TV going to sleep -- where sources
    // simply never end and the counter would creep to ten and stay there,
    // muting the room for the rest of the night with nothing in any log.
    // release() is idempotent, so whichever arrives first wins and the other
    // is a no-op.
    if (!opts?.force) {
      voices.set(id, voiceCount(id) + 1);
      let held = true;
      const release = () => {
        if (!held) return;
        held = false;
        const left = voiceCount(id) - 1;
        if (left > 0) voices.set(id, left);
        else voices.delete(id);
      };
      source.addEventListener("ended", release);
      // Generous rather than exact: releasing a voice late costs one slot for
      // a moment, releasing it early lets eleven through.
      setTimeout(release, (buffer.duration + BED_TAIL_FADE_S + 1) * 1000);
    }

    if (spec.bed) {
      // Only the beds that stop dead. Any bed, including large-crowd, whose
      // kind is `crowd` but which is mechanically the same long texture as
      // the weather and would end just as hard.
      //
      // Clamped against the buffer, so a bed shorter than the fade spends a
      // third of itself fading rather than starting already on the way out.
      const runFor = buffer.duration;
      const tail = needsTailFade.get(buffer)
        ? Math.min(BED_TAIL_FADE_S, runFor / 3)
        : 0;
      if (tail > 0) {
        gain.gain.setValueAtTime(trim, at + runFor - tail);
        gain.gain.linearRampToValueAtTime(0.0001, at + runFor);
      }

      const run: BedRun = { level: level as GainNode, source };
      const runs = activeBeds.get(id) ?? new Set<BedRun>();
      runs.add(run);
      activeBeds.set(id, runs);
      // Before it can be heard: share the level out across every run now
      // open, this one included.
      renormalizeBed(id, at, run);

      // Each run clears only ITSELF, and what is left comes back up to fill
      // the gap. A set means an outgoing run can no longer wipe a successor
      // it knows nothing about.
      //
      // Two chances to retire, for two reasons. The TIMER is the good one: it
      // fires as the tail fade begins, so the hand-off is a crossfade. It
      // only exists for the recordings that stop dead, because those are the
      // only ones whose fade this code wrote and therefore the only ones
      // whose shape it knows.
      //
      // `ended` is the catch-all — a recording that fades itself out, and any
      // run stopped by something other than reaching its end. There is no
      // crossfade to aim at there, so the survivors rise over the length of a
      // slow hand on a fader instead of a quarter second, which is heard as
      // weather rather than as a level change.
      if (tail > 0) {
        setTimeout(
          () => retireBedRun(id, run, tail),
          Math.max(0, (runFor - tail) * 1000)
        );
      }
      source.onended = () => retireBedRun(id, run, BED_TAIL_FADE_S);
    }
    return true;
  };

  return {
    unlock,
    play,
    lastDecision: () => lastDecision,
    check: (id, playing) =>
      governor.check(id, { nowMs: Date.now(), playing: playing ?? null }),
    setPreset: governor.setPreset,
    resetGovernor: governor.reset,
    // Reports what the room would actually hear, not what was true at arming.
    isReady: () => ready && running(),
    // null when healthy; otherwise which signal caught the dead device. The
    // board puts this on `data-sound` so a silent room can be diagnosed from
    // outside the building instead of by asking Adrian what he can hear.
    failure: () => failureReason,
    // EVERYTHING NEEDED TO SAY WHY A BOARD IS SILENT, from outside the venue.
    //
    // There are three different ways unlock() returns false and they are
    // indistinguishable on screen: the context never reached "running", the
    // takes never decoded, or the device died. Two evenings have now been
    // spent asking Adrian what he can hear in order to tell them apart.
    diagnostics: () => ({
      ctxState: ctx?.state ?? "none",
      sampleRate: ctx?.sampleRate ?? 0,
      ready,
      deviceFailed,
      failureReason,
      // The decode is the suspect the screen can never show: a board that
      // fetched nothing and a board whose device died both just sit there.
      buffers: buffers.size,
      takes: [...buffers.values()].reduce((n, f) => n + f.length, 0),
      voices: voices.size,
      beds: activeBeds.size,
      rendering: !!rendering,
      // Does this engine even have the browser's death notice? Chromium does.
      // Whether WebKit -- which is what the board actually runs -- does is
      // unknown here, and if it does not then the clock watchdog is the only
      // detector on the board that matters.
      hasErrorEvent: !!ctx && "onerror" in ctx,
      // WebKit has a state Chromium does not: "interrupted". Worth seeing in
      // a report before writing any handling for it.
      leadS: startLead,
    }),
    onStateChange: (fn) => {
      onState = fn;
      return () => {
        if (onState === fn) onState = null;
      };
    },
    close: () => {
      ready = false;
      onState = null;
      stopWatchdog();
      deviceFailed = false;
      failureReason = null;
      // Those sources die with the context and their `ended` never fires.
      voices.clear();
      activeBeds.clear();
      buffers.clear();
      ctx?.close().catch(() => {});
      ctx = null;
      master = null;
    },
  };
};
