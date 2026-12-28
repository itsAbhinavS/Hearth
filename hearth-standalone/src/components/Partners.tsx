import { useState } from "react";
import type { PartnerStatus } from "../api";
import { SignIn, Trash } from "../icons";
import { AvatarBox } from "./AvatarPicker";

/** A remembered person plus whether we've heard back from them yet. */
export type PartnerView = PartnerStatus & { checked: boolean };

export function canJoin(p: PartnerView) {
  return p.online && p.hosting && !p.busy;
}

function statusText(p: PartnerView) {
  if (!p.checked) return "Checking…";
  if (!p.online) return "Offline";
  if (p.hosting) return p.busy ? "Watching with someone else" : "Hosting now";
  return p.busy ? "In someone's room" : "Online";
}

/** Remembered friends and family on the Home screen: live status and one-click join. */
export default function Partners({
  partners,
  onJoin,
  onForget,
}: {
  partners: PartnerView[];
  onJoin: (p: PartnerView) => void;
  onForget: (id: string) => void;
}) {
  if (partners.length === 0) return null;
  return (
    <div className="partners">
      {partners.map((p) => (
        <PartnerCard key={p.id} p={p} onJoin={onJoin} onForget={onForget} />
      ))}
    </div>
  );
}

function PartnerCard({ p, onJoin, onForget }: { p: PartnerView; onJoin: (p: PartnerView) => void; onForget: (id: string) => void }) {
  const [confirm, setConfirm] = useState(false);
  const live = canJoin(p);
  return (
    <div className={`partner-card ${live ? "live" : ""}`}>
      <AvatarBox avatar={p.avatar} name={p.name} className="blue" />
      <div className="partner-info">
        <b>{p.name}</b>
        <span className="partner-status">
          <span className={`d ${p.online ? "on" : ""}`} />
          {statusText(p)}
        </span>
      </div>
      {confirm ? (
        <span className="partner-confirm">
          Forget {p.name}?
          <button className="btn ghost small" onClick={() => onForget(p.id)}>
            Forget
          </button>
          <button className="btn ghost small" onClick={() => setConfirm(false)}>
            Keep
          </button>
        </span>
      ) : (
        <>
          {live && (
            <button className="btn red small" onClick={() => onJoin(p)}>
              <SignIn /> Join
            </button>
          )}
          <button className="icon-btn forget" title={`Forget ${p.name}. They'll need an invite again.`} onClick={() => setConfirm(true)}>
            <Trash />
          </button>
        </>
      )}
    </div>
  );
}
