import { useEffect, useRef, useState } from "react";
import Logo from "../components/Logo";
import WindowControls from "../components/WindowControls";
import UpdateProgress, { useUpdate } from "../components/UpdateProgress";
import { ArrowSquareOut, Check, Copy, Play, Stop } from "../icons";
import { MAX_PEOPLE, WEB_URL } from "../shared/protocol";
import { newToken, parseToken } from "../shared/token";
import { HearthServer, ServerStatus } from "./engine";
import { native } from "./native";
import { useNativeRtc } from "./native-rtc";

/** Linux's webview has no WebRTC: the page gets it from Rust instead. Asked once. */
const rtcReady = native.nativeRtc().then((on) => {
  if (on || typeof RTCPeerConnection === "undefined") useNativeRtc();
});

const TOKEN_KEY = "hearth-server-token";
/** The token the server last ran with: only a token people may have can be replaced. */
const USED_KEY = "hearth-server-used";

/** One server for the whole window. */
const server = new HearthServer();

function savedToken(): string {
  const t = localStorage.getItem(TOKEN_KEY);
  if (t && parseToken(t)) return t;
  const fresh = newToken();
  localStorage.setItem(TOKEN_KEY, fresh);
  return fresh;
}

export function fmtRate(bytesPerSec: number) {
  if (bytesPerSec >= 1e6) return `${(bytesPerSec / 1e6).toFixed(1)} MB/s`;
  return `${Math.round(bytesPerSec / 1e3)} KB/s`;
}

const PHASE_TEXT: Record<ServerStatus["phase"], string> = {
  stopped: "Stopped",
  starting: "Starting…",
  live: "Server is on",
  offline: "No internet. Reconnecting…",
};

/**
 * The desktop app: Hearth Server. Start it, copy the token for friends and family,
 * and leave it open. Nothing else happens here; watching is in Hearth web.
 */
export default function ServerApp() {
  const [status, setStatus] = useState<ServerStatus>(server.status);
  const [token, setToken] = useState(savedToken);
  const [used, setUsed] = useState(() => localStorage.getItem(USED_KEY) === token);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  const update = useUpdate();
  const copyTimer = useRef(0);

  useEffect(() => server.subscribe(setStatus), []);

  // Rust keeps the computer awake while the server is on, and holds updates while anyone is connected.
  const running = status.phase !== "stopped";
  const busy = status.people > 0;
  useEffect(() => {
    void native.serverState(running, busy);
  }, [running, busy]);

  // Hearth restarted itself for an update while the server was on: carry on.
  useEffect(() => {
    void native.takeResume().then((resume) => {
      if (resume) void start();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Automated tests (HEARTH_TEST_REPORT, scripts/e2e.mjs): start straight away and keep
  // writing the token and the numbers to the file Rust names.
  const latest = useRef({ token, status });
  latest.current = { token, status };
  useEffect(() => {
    let timer = 0;
    void native.testMode().then((on) => {
      if (!on) return;
      void start();
      timer = window.setInterval(() => void native.testReport(JSON.stringify(latest.current)), 500);
    });
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function start() {
    setError("");
    try {
      await rtcReady;
      await server.start(token);
      localStorage.setItem(USED_KEY, token);
      setUsed(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  function stop() {
    server.stop();
    setCopied(false);
  }

  function copy() {
    navigator.clipboard.writeText(token).then(
      () => {
        setCopied(true);
        clearTimeout(copyTimer.current);
        copyTimer.current = window.setTimeout(() => setCopied(false), 1800);
      },
      () => setError("Couldn't copy. Select the token and copy it."),
    );
  }

  /** The old token stops working: anyone who had it needs the new one. */
  function renew() {
    const fresh = newToken();
    localStorage.setItem(TOKEN_KEY, fresh);
    setToken(fresh);
    setUsed(false);
  }

  function openWeb(e: React.MouseEvent) {
    // In the app, Rust opens the default browser; in a browser tab the link just works.
    if (native.inApp) {
      e.preventDefault();
      void native.openWeb();
    }
  }

  return (
    <div className="server">
      <header className="server-bar" data-tauri-drag-region>
        <Logo size={22} />
        <span className="server-tag" data-tauri-drag-region>
          Server
        </span>
      </header>

      <main className="server-main" data-tauri-drag-region>
        {!running ? (
          <section className="server-card">
            <h1>Hearth Server</h1>
            <p className="muted">
              Hearth web needs a server to connect friends and family. This computer is that server: it passes the videos and voice between everyone.
              Nothing is stored here.
            </p>
            <button className="btn red big" onClick={start}>
              <Play /> Start server
            </button>
            {error && <p className="error">{error}</p>}
            {used && (
              <button className="server-renew" onClick={renew} title="Anyone with the old token won't be able to join">
                Use a new token
              </button>
            )}
          </section>
        ) : (
          <section className="server-card">
            <div className={`server-state ${status.phase}`}>
              <span className="server-dot" />
              {PHASE_TEXT[status.phase]}
            </div>

            <dl className="server-stats">
              <div>
                <dt>People</dt>
                <dd>
                  {status.people} <span className="muted">of {MAX_PEOPLE}</span>
                </dd>
              </div>
              <div>
                <dt>Sending</dt>
                <dd>{fmtRate(status.up)}</dd>
              </div>
              <div>
                <dt>Receiving</dt>
                <dd>{fmtRate(status.down)}</dd>
              </div>
            </dl>

            <div className="server-token">
              <code title={token}>{token}</code>
              <button className="btn red small" onClick={copy}>
                {copied ? <Check /> : <Copy />} {copied ? "Copied" : "Copy token"}
              </button>
            </div>
            <p className="muted server-hint">
              Friends and family open{" "}
              <a href={WEB_URL} target="_blank" rel="noopener noreferrer" onClick={openWeb}>
                Hearth web <ArrowSquareOut />
              </a>{" "}
              and join with this token. Keep this window open while they watch.
            </p>
            {error && <p className="error">{error}</p>}

            <button className="btn ghost server-stop" onClick={stop}>
              <Stop /> Stop server
            </button>
          </section>
        )}
      </main>

      <UpdateProgress status={update} />
      <WindowControls />
    </div>
  );
}
