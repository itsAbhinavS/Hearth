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

/** Yours, someone else's, or yours but the file isn't where it was. */
export function StatusTag({ movie }: { movie: MovieInfo }) {
  if (!movie.mine) return <span className="tag partial clip">{movie.ownerName ? `${movie.ownerName}'s` : "Shared"}</span>;
  if (movie.status === "missing")
    return (
      <span className="tag missing" title={`Not at ${movie.path} any more. Add it again from where it is now.`}>
        File missing
      </span>
    );
  return <span className="tag ready">Yours</span>;
}

type Props = {
  movie: MovieInfo;
  base: string;
  /** People watching it right now (in a room); clicking the card walks in. */
  watchers?: Member[];
  onClick?: () => void;
  /** Remove one of your videos from Hearth (the file stays). Shown as a bin on hover; a string means it can't be removed now, and why. */
  onDelete?: (() => void) | string;
};

export default function MovieCard({ movie, base, watchers, onClick, onDelete }: Props) {
  // Only a card that does something (in a room) shows the play button and a pointer.
  // No hover tooltip: the name is on the card, cut short with "…" when it's long.
  return (
    <div className={`card ${onClick ? "playable" : ""}`} onClick={onClick}>
      <div className="card-pic">
        {movie.hasThumb && base ? (
          <img
            src={`${base}/thumb/${movie.id}`}
            alt=""
            draggable={false}
            onError={(e) => ((e.target as HTMLImageElement).style.visibility = "hidden")}
          />
        ) : (
          <div className="poster-fallback">
            <span className="clip">{movie.title}</span>
          </div>
        )}
      </div>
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
          title={typeof onDelete === "string" ? onDelete : "Remove from Hearth (the file stays where it is)"}
          onClick={(e) => {
            e.stopPropagation();
            if (typeof onDelete === "function") onDelete();
          }}
        >
          <Trash />
        </button>
      )}
      {onClick && (
        <div className="play-hint">
          <Play />
        </div>
      )}
      <div className="card-info">
        <div className="card-title">{movie.title}</div>
        <div className="card-meta">
          <StatusTag movie={movie} />
          <span>{fmtDuration(movie.duration)}</span>
          <span>{fmtSize(movie.size)}</span>
        </div>
      </div>
    </div>
  );
}
