import type { Member, MovieInfo } from "../api";
import { Play, Trash } from "../icons";
import { AvatarBox } from "./AvatarPicker";

export function fmtSize(bytes: number) {
  if (bytes >= 1e9) return (bytes / 1e9).toFixed(1) + " GB";
  return Math.round(bytes / 1e6) + " MB";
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

export function StatusTag({ movie }: { movie: MovieInfo }) {
  if (movie.status === "ready") return <span className="tag ready">Ready</span>;
  if (movie.status === "partial")
    return <span className="tag partial">Partial {Math.floor(movie.progress * 100)}%</span>;
  return <span className="tag missing">Not downloaded</span>;
}

type Props = {
  movie: MovieInfo;
  base: string;
  /** People watching it right now (in a room); clicking the card walks in. */
  watchers?: Member[];
  onClick?: () => void;
  /** Delete this computer's copy. Shown as a bin on hover; a string means it can't be deleted now, and why. */
  onDelete?: (() => void) | string;
};

export default function MovieCard({ movie, base, watchers, onClick, onDelete }: Props) {
  const names = watchers?.map((w) => w.name) ?? [];
  const who = names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return (
    <div className="card" onClick={onClick} title={names.length ? `${movie.title}: ${who} ${names.length === 1 ? "is" : "are"} watching. Click to join.` : movie.title}>
      {movie.hasThumb && base ? (
        <img src={`${base}/thumb/${movie.id}`} alt="" draggable={false} />
      ) : (
        <div className="poster-fallback">
          <span className="clip">{movie.title}</span>
        </div>
      )}
      {watchers && watchers.length > 0 && (
        <div className="card-live">
          <span className="card-live-faces">
            {watchers.slice(0, 5).map((w) => (
              <AvatarBox key={w.id} avatar={w.avatar} name={w.name} className={`slot-${w.slot}`} />
            ))}
          </span>
          Watching
        </div>
      )}
      {onDelete && (
        <button
          className="card-delete"
          aria-disabled={typeof onDelete === "string"}
          title={typeof onDelete === "string" ? onDelete : "Delete from this computer"}
          onClick={(e) => {
            e.stopPropagation();
            if (typeof onDelete === "function") onDelete();
          }}
        >
          <Trash />
        </button>
      )}
      <div className="play-hint">
        <Play />
      </div>
      <div className="card-info">
        <div className="card-title">{movie.title}</div>
        <div className="card-meta">
          <StatusTag movie={movie} />
          <span>{fmtDuration(movie.duration)}</span>
          <span>{fmtSize(movie.size)}</span>
        </div>
      </div>
      {movie.status === "partial" && <div className="bar" style={{ width: `${movie.progress * 100}%` }} />}
    </div>
  );
}
