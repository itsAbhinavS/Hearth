import { useEffect, useState } from "react";
import { errText } from "../api";
import { WEB } from "../platform";
import AvatarPicker, { AvatarBox } from "./AvatarPicker";

/** Opened from your own name or avatar: rename yourself or pick another picture. */
export default function ProfilePanel({
  name,
  avatar,
  onSave,
  onClose,
}: {
  name: string;
  avatar: string;
  onSave: (name: string, avatar: string) => Promise<void>;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState(name);
  const [pick, setPick] = useState(avatar);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [onClose]);

  const changed = draft.trim() !== name || pick !== avatar;
  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!draft.trim()) return;
    if (!changed) return onClose();
    setBusy(true);
    try {
      await onSave(draft.trim(), pick);
      onClose();
    } catch (err) {
      setError(errText(err));
      setBusy(false);
    }
  }

  return (
    <div className="modal-back frosted" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <form className="modal profile-panel" onSubmit={save} role="dialog" aria-label="Your profile">
        <h2>Your profile</h2>
        <div className="profile-head">
          <AvatarBox avatar={pick} name={draft || name} className="profile-preview" />
          <label className="profile-name">
            <span>Name</span>
            <input className="input" autoFocus maxLength={32} value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="Your name" />
          </label>
        </div>
        <AvatarPicker name={draft || name} value={pick} onChange={setPick} />
        <p className="profile-note">{WEB ? "Saved in this browser." : "Everyone in your room sees the change straight away."}</p>
        {error && <p className="error">{error}</p>}
        <div className="modal-actions">
          <button type="button" className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="btn red" disabled={!draft.trim() || busy}>
            Save
          </button>
        </div>
      </form>
    </div>
  );
}
