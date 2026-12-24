import { useEffect, useRef, useState } from "react";
import type { Member, MovieInfo } from "../api";
import { HIGH_WATER, Model, OWN_LINK, RoomState, SyncController } from "../sync";
import type { VoiceController } from "../voice";
import VoiceButton from "../components/VoiceButton";
import People from "../components/People";
import { shortTitle } from "../components/MovieCard";
import {
  ArrowClockwise,
  ArrowCounterClockwise,
  ArrowLeft,
  ArrowsInSimple,
  ArrowsOutSimple,
  Pause,
  Play,
  SpeakerHigh,
  SpeakerLow,
  SpeakerX,
} from "../icons";

type Props = {
  movie: MovieInfo;
  /** Where the <video> streams it from (client/stream.ts). */
  src: string;
  ctrl: SyncController;
  voice: VoiceController | null;
  /** Every video that's on, to show who is in this one and who is elsewhere. */
  roomState: RoomState | null;
  /** Everyone connected to the server. */
  members: Member[];
  you: string;
  /** Whose computer the video plays from, for "Loading from …". */
  from: string;
  /** Seconds ready ahead of a position beyond the player's own buffer, and fetching ahead. */
  source: { ahead: (pos: number) => number; prefetch: (pos: number) => void };
  onClose: () => void;
  onProfile: () => void;
};

function fmt(t: number) {
  if (!isFinite(t) || t < 0) t = 0;
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = Math.floor(t % 60);
  const mm = String(m).padStart(h ? 2 : 1, "0");
  return (h ? `${h}:` : "") + `${mm}:${String(s).padStart(2, "0")}`;
}

export default function Player({ movie, src, ctrl, voice, roomState, members, you, from, source, onClose, onProfile }: Props) {
  const video = useRef<HTMLVideoElement>(null);
  const [model, setModel] = useState<Model>(ctrl.model);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(movie.duration);
  /** How much of the video the player holds, as a fraction (the seek bar's lighter part). */
  const [progress, setProgress] = useState(0);
  const [stalled, setStalled] = useState(true);
  const [needsClick, setNeedsClick] = useState(false);
  const [idle, setIdle] = useState(false);
  const [volume, setVolume] = useState(1);
  const [lastVolume, setLastVolume] = useState(1);
  const [fullscreen, setFullscreen] = useState(!!document.fullscreenElement);

  useEffect(() => {
    const f = () => setFullscreen(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", f);
    return () => document.removeEventListener("fullscreenchange", f);
  }, []);

  function changeVolume(v: number) {
    setVolume(v);
    if (v > 0) setLastVolume(v);
    if (video.current) video.current.volume = v;
  }
  const idleTimer = useRef<number>(0);

  const isMine = model.movieId === movie.id;
  const running = isMine && model.playing && !model.waiting;

  useEffect(() => ctrl.subscribe(() => setModel(ctrl.model)), [ctrl]);

  // Tell the server we're here, and how many seconds are ready ahead of us. Nothing is
  // downloaded for keeps, so "progress" is how full the buffer is towards starting again.
  useEffect(() => {
    const report = () => {
      const v = video.current;
      const pos = v ? v.currentTime : 0;
      let ahead = 0;
      let held = 0;
      if (v) {
        for (let i = 0; i < v.buffered.length; i++) {
          if (v.buffered.start(i) <= pos + 0.5 && v.buffered.end(i) > pos) {
            ahead = Math.max(ahead, v.buffered.end(i) - pos);
            held = v.buffered.end(i);
          }
        }
        if (v.duration > 0 && v.buffered.length && pos + ahead >= v.duration - 0.5) ahead = Math.max(ahead, HIGH_WATER);
        setProgress(v.duration > 0 ? Math.min(1, held / v.duration) : 0);
      }
      // What this tab holds beyond the player's own buffer counts too; keep fetching ahead.
      ahead = Math.min(1e6, Math.max(ahead, source.ahead(pos)));
      source.prefetch(pos);
      ctrl.setLocal({ inPlayer: true, movieId: movie.id, ahead, progress: Math.min(1, ahead / HIGH_WATER) });
    };
    report();
    const t = window.setInterval(report, 500);
    return () => {
      clearInterval(t);
      ctrl.setLocal({ inPlayer: false, movieId: null, ahead: 0, progress: 0 });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ctrl, movie.id]);

  // Follow the shared clock.
  useEffect(() => {
    const t = window.setInterval(() => {
      const v = video.current;
      if (!v || ctrl.model.movieId !== movie.id) return;
      const m = ctrl.model;
      const target = ctrl.target();
      const shouldRun = m.playing && !m.waiting;
      if (!shouldRun) {
        if (!v.paused) v.pause();
        v.playbackRate = 1;
        if (Math.abs(v.currentTime - target) > 0.35) v.currentTime = target;
      } else {
        const drift = v.currentTime - target;
        if (Math.abs(drift) > 1) {
          v.currentTime = target;
        } else {
          // Small drift: catch up by playing a touch faster or slower.
          v.playbackRate = drift > 0.08 ? 0.95 : drift < -0.08 ? 1.05 : 1;
        }
        if (v.paused) {
          v.play().then(
            () => setNeedsClick(false),
            (e) => e?.name === "NotAllowedError" && setNeedsClick(true),
          );
        }
      }
      setTime(v.currentTime);
    }, 250);
    return () => clearInterval(t);
  }, [ctrl, movie.id]);

  // Hide the controls when the mouse rests.
  function poke() {
    setIdle(false);
    clearTimeout(idleTimer.current);
    idleTimer.current = window.setTimeout(() => setIdle(true), 2500);
  }

  useEffect(() => {
    poke();
    const key = (e: KeyboardEvent) => {
      if (e.code === "Space") {
        e.preventDefault();
        togglePlay();
      } else if (e.code === "ArrowRight") ctrl.seek(ctrl.target() + 10);
      else if (e.code === "ArrowLeft") ctrl.seek(Math.max(0, ctrl.target() - 10));
      else if (e.code === "KeyF") toggleFullscreen();
      else if (e.code === "Escape" && !document.fullscreenElement) close();
      poke();
    };
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("keydown", key);
      clearTimeout(idleTimer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function togglePlay() {
    if (ctrl.model.playing) ctrl.pause();
    else ctrl.play();
  }

  function toggleFullscreen() {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen();
  }

  function close() {
    if (document.fullscreenElement) document.exitFullscreen();
    onClose();
  }

  function seekClick(e: React.MouseEvent<HTMLDivElement>) {
    const r = e.currentTarget.getBoundingClientRect();
    const frac = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    ctrl.seek(frac * (duration || movie.duration));
  }

  const dur = duration || movie.duration || 1;
  const shown = isMine ? (running ? time : ctrl.target()) : 0;
  const pct = Math.floor((model.waitPct || 0) * 100);

  // Is this video waiting for me? (The host is "" in waitId; a guest is their device id.)
  const waitingForMe = model.waitId === ctrl.myId || model.waitId === OWN_LINK;
  // Anyone else in the video can carry on without the person it waits for.
  const canSolo = !waitingForMe;
  let wait: { msg: string; sub: string; pct?: number; solo?: boolean } | null = null;
  if (!isMine) {
    wait = { msg: "Opening the video…", sub: "" };
  } else if (model.waiting && model.waitReason === "loading") {
    wait =
      waitingForMe
        ? { msg: `Loading from ${from}…`, sub: "Please wait, everyone starts together.", pct }
        : { msg: `${model.waitName} is still loading…`, sub: "Please wait patiently, it'll start for everyone.", pct };
  } else if (model.waiting && model.waitReason === "reconnecting") {
    wait =
      waitingForMe
        ? { msg: "Reconnecting…", sub: "The connection dropped. Getting you back in, then everyone carries on." }
        : {
            msg: `${model.waitName}'s connection dropped`,
            sub: "Waiting for them to come back. It usually takes a few seconds.",
            solo: canSolo,
          };
  } else if (model.waiting && model.waitReason === "absent" && !waitingForMe) {
    wait = model.invited.includes(model.waitId)
      ? {
          msg: `Waiting for ${model.waitName} to join…`,
          sub: `${model.waitName} got a "Watch together?" prompt.`,
          solo: canSolo,
        }
      : { msg: `Waiting for ${model.waitName}…`, sub: "Their player is still opening.", solo: canSolo };
  }

  // People in the room but not in this video, with where they are instead.
  const elsewhere: Record<string, string> = {};
  for (const m of members) {
    const sid = m.host ? "" : m.id;
    if (model.members.includes(sid)) continue;
    const there = roomState?.videos.find((v) => v.members.includes(sid));
    elsewhere[m.id] = there ? `watching ${shortTitle(there.title)}` : "not watching";
  }

  // The window controls live outside the player; fade them with the player's own controls.
  const hideUi = idle && !wait;
  useEffect(() => {
    document.documentElement.classList.toggle("ui-idle", hideUi);
  }, [hideUi]);
  useEffect(() => () => document.documentElement.classList.remove("ui-idle"), []);

  return (
    <div className={`player ${hideUi ? "idle" : ""}`} onMouseMove={poke} onClick={poke}>
      <video
        ref={video}
        src={src}
        preload="auto"
        onLoadedMetadata={(e) => setDuration(e.currentTarget.duration)}
        onWaiting={() => setStalled(true)}
        onPlaying={() => setStalled(false)}
        onCanPlay={() => setStalled(false)}
        onDoubleClick={toggleFullscreen}
        onClick={togglePlay}
      />

      {wait && (
        <div className="wait-overlay">
          <div className="wait-box">
            {wait.pct !== undefined ? <div className="pct">{wait.pct}%</div> : <div className="spinner" />}
            <div className="msg">{wait.msg}</div>
            {wait.sub && <div className="sub">{wait.sub}</div>}
            {wait.pct !== undefined && (
              <div className="progress">
                <div style={{ width: `${wait.pct}%` }} />
              </div>
            )}
            {wait.solo && (
              <button className="btn grey small" onClick={() => ctrl.continueSolo()}>
                Start without {model.waitName}
              </button>
            )}
          </div>
        </div>
      )}
      {!wait && running && stalled && (
        <div className="wait-overlay" style={{ background: "transparent" }}>
          <div className="spinner" />
        </div>
      )}
      {needsClick && (
        <div className="wait-overlay" onClick={() => video.current?.play().then(() => setNeedsClick(false))}>
          <button className="btn red big">
            <Play /> Click to start
          </button>
        </div>
      )}

      <div className="player-top" data-tauri-drag-region>
        <button className="icon-btn" onClick={close} title="Back">
          <ArrowLeft />
        </button>
        <div className="title" data-tauri-drag-region title={movie.title}>
          {movie.title}
        </div>
        {members.length > 1 && (
          <div className="player-people">
            <People members={members} you={you} voice={voice} onMe={onProfile} elsewhere={isMine ? elsewhere : undefined} />
            {voice && members.some((m) => m.id !== you && m.online) && (
              <>
                <span className="panel-divider" />
                <VoiceButton voice={voice} />
              </>
            )}
          </div>
        )}
      </div>

      <div className="player-bottom">
        <div className="seek" onClick={seekClick}>
          <div className="loaded" style={{ width: `${progress * 100}%` }} />
          <div className="played" style={{ width: `${(shown / dur) * 100}%` }} />
          <div className="knob" style={{ left: `${(shown / dur) * 100}%` }} />
        </div>
        <div className="controls">
          <button className="icon-btn" onClick={togglePlay} title="Play / pause (Space)">
            {model.playing ? <Pause /> : <Play />}
          </button>
          <button className="icon-btn skip" onClick={() => ctrl.seek(Math.max(0, ctrl.target() - 10))} title="Back 10s">
            <ArrowCounterClockwise />
            <span>10</span>
          </button>
          <button className="icon-btn skip" onClick={() => ctrl.seek(ctrl.target() + 10)} title="Forward 10s">
            <ArrowClockwise />
            <span>10</span>
          </button>
          <button className="icon-btn" onClick={() => changeVolume(volume > 0 ? 0 : lastVolume)} title={volume > 0 ? "Mute" : "Unmute"}>
            {volume === 0 ? <SpeakerX /> : volume < 0.5 ? <SpeakerLow /> : <SpeakerHigh />}
          </button>
          <input
            className="volume"
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={volume}
            onChange={(e) => changeVolume(Number(e.target.value))}
          />
          <span className="time">
            {fmt(shown)} / {fmt(dur)}
          </span>
          <span className="spacer" />
          <button className="icon-btn fullscreen-btn" onClick={toggleFullscreen} title={fullscreen ? "Exit full screen (F)" : "Full screen (F)"}>
            {fullscreen ? <ArrowsInSimple /> : <ArrowsOutSimple />}
          </button>
        </div>
      </div>
    </div>
  );
}
