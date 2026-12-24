import type { Member, MovieInfo } from "../api";
import { Eye, Play, Trash } from "../icons";

export function fmtSize(bytes: number) {
  if (bytes >= 1e9) return (bytes / 1e9).toFixed(1) + " GB";
  return Math.max(1, Math.round(bytes / 1e6)) + " MB";
}

/** A video's name inside a sentence: long ones are cut short with "…". */
export function shortTitle(title: string, max = 32) {
  const t = title.trim();
  return t.length <= max ? t : t.slice(0, max - 1).trimEnd() + "…";
}

export function fmtDuration(sec: number) {
  if (!sec) return "";
  if (sec < 60) return `${Math.max(1, Math.round(sec))}s`;
  const h = Math.floor(sec / 3600);
  const m = Math.round((sec % 3600) / 60);
  return h ? `${h}h ${m}m` : `${m}m`;
}

/** "Meera", "Meera and Riya", "Meera, Riya and Kabir" */
export function listNames(names: string[]) {
  return names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** Only shown when something needs doing; a playable video has no tag. */
function StatusTag({ movie }: { movie: MovieInfo }) {
  if (movie.status === "locked") return <span className="tag partial">Click to allow</span>;
  if (movie.status === "missing") {
    if (movie.mine) return <span className="tag missing">Find the file</span>;
    return <span className="tag missing">{movie.ownerName ? `${movie.ownerName} is away` : "Not here"}</span>;
  }
  return null;
}

type Props = {
  movie: MovieInfo;
  /** People watching it right now. */
  watchers?: Member[];
  /** Plays it (or fixes it: "Allow", "Find the file"). */
  onClick?: () => void;
  /** Takes it off the list (yours only). A string means it can't be removed now, and why. */
  onDelete?: (() => void) | string;
  /** Says whose it is ("Meera's"), in the shared library. */
  showOwner?: boolean;
};

export default function MovieCard({ movie, watchers, onClick, onDelete, showOwner }: Props) {
  const playable = movie.status === "ready" && !!onClick;
  const n = watchers?.length ?? 0;
  return (
    <div className={`card ${onClick ? "playable" : ""} ${movie.status !== "ready" ? "unavailable" : ""}`} onClick={onClick}>
      <div className="card-pic">
        {movie.thumb ? (
          <img src={movie.thumb} alt="" draggable={false} />
        ) : (
          <div className="poster-fallback">
            <span className="clip">{movie.title}</span>
          </div>
        )}
      </div>
      {onDelete && (
        <button
          className="card-delete"
          aria-disabled={typeof onDelete === "string"}
          title={typeof onDelete === "string" ? onDelete : "Remove from Hearth (the file stays on your computer)"}
          onClick={(e) => {
            e.stopPropagation();
            if (typeof onDelete === "function") onDelete();
          }}
        >
          <Trash />
        </button>
      )}
      {n > 0 && (
        // The eye: someone is watching it now. Hover (or tap) it for how many and who.
        <span className="card-eye" tabIndex={0} aria-label={`${n} watching: ${listNames(watchers!.map((w) => w.name))}`} onClick={(e) => e.stopPropagation()}>
          <Eye />
          <span className="card-eye-tip" role="tooltip">
            <b>{n} watching</b>
            <span>{listNames(watchers!.map((w) => w.name))}</span>
          </span>
        </span>
      )}
      {playable && (
        <div className="play-hint">
          <Play />
        </div>
      )}
      <div className="card-info">
        <div className="card-title">{movie.title}</div>
        <div className="card-meta">
          <StatusTag movie={movie} />
          {showOwner && movie.status === "ready" && <span className="card-owner clip">{movie.mine ? "Yours" : `${movie.ownerName}'s`}</span>}
          <span>{fmtDuration(movie.duration)}</span>
          <span>{fmtSize(movie.size)}</span>
        </div>
      </div>
    </div>
  );
}
