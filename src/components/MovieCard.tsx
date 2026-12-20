import type { Member, MovieInfo } from "../api";
import { Play } from "../icons";
import { AvatarBox } from "./AvatarPicker";

export function fmtSize(bytes: number) {
  if (bytes >= 1e9) return (bytes / 1e9).toFixed(1) + " GB";
  return Math.round(bytes / 1e6) + " MB";
}

export function fmtDuration(sec: number) {
  if (!sec) return "";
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
};

export default function MovieCard({ movie, base, watchers, onClick }: Props) {
  const names = watchers?.map((w) => w.name) ?? [];
  const who = names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return (
    <div className="card" onClick={onClick} title={names.length ? `${movie.title}: ${who} ${names.length === 1 ? "is" : "are"} watching. Click to join.` : movie.title}>
      {movie.hasThumb && base ? (
        <img src={`${base}/thumb/${movie.id}`} alt="" draggable={false} />
      ) : (
        <div className="poster-fallback">{movie.title}</div>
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
