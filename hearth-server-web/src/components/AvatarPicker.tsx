import { useEffect, useState } from "react";
import { AVATAR_STYLES, avatarUri, avatarUriLater, randomSeed } from "../avatar";
import { Shuffle } from "../icons";

/** What goes inside an `.avatar` box: the picture, or the first letter of the name. */
export function Face({ avatar, name }: { avatar?: string | null; name: string }) {
  const uri = avatarUri(avatar);
  if (uri) return <img className="avatar-img" src={uri} alt="" draggable={false} />;
  return <>{(name.trim().charAt(0) || "?").toUpperCase()}</>;
}

/** An `.avatar` box with a picture or a letter, e.g. for the "me" chip. */
export function AvatarBox({ avatar, name, className = "" }: { avatar?: string | null; name: string; className?: string }) {
  return (
    <span className={`avatar ${avatarUri(avatar) ? "pic" : ""} ${className}`}>
      <Face avatar={avatar} name={name} />
    </span>
  );
}

const PER_STYLE = 8;

/** A fresh set: a few of every style, mixed together rather than grouped. */
function deal(): string[] {
  const all = AVATAR_STYLES.flatMap((s) => Array.from({ length: PER_STYLE }, () => `${s.id}:${randomSeed()}`));
  for (let i = all.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [all[i], all[j]] = [all[j], all[i]];
  }
  return all;
}

/**
 * One scrolling panel of avatars: Shuffle first, then the first letter of the name
 * (the default), then bears, cats, dogs, kids and sprouts all mixed together.
 * Shuffle deals a new set; whatever is picked stays in the panel.
 */
export default function AvatarPicker({ name, value, onChange }: { name: string; value: string; onChange: (avatar: string) => void }) {
  const [dealt, setDealt] = useState<string[]>(() => (value ? [value, ...deal()] : deal()));

  function shuffle() {
    setDealt(value ? [value, ...deal()] : deal());
  }

  const letter = (name.trim().charAt(0) || "?").toUpperCase();
  return (
    <div className="avatar-picker" role="listbox" aria-label="Avatar">
      <button type="button" className="avatar-option shuffle" onClick={shuffle} title="Show other avatars" aria-label="Show other avatars">
        <Shuffle />
      </button>
      <button
        type="button"
        role="option"
        aria-selected={value === ""}
        className={`avatar-option letter ${value === "" ? "on" : ""}`}
        onClick={() => onChange("")}
        title="The first letter of your name"
        aria-label={`The letter ${letter}`}
      >
        {letter}
      </button>
      {dealt.map((a) => (
        <button
          type="button"
          role="option"
          aria-selected={a === value}
          key={a}
          className={`avatar-option ${a === value ? "on" : ""}`}
          onClick={() => onChange(a)}
          aria-label="Pick this avatar"
        >
          <Drawn avatar={a} />
        </button>
      ))}
    </div>
  );
}

/** A picture that appears once it's drawn, so a full panel opens instantly. */
function Drawn({ avatar }: { avatar: string }) {
  const [uri, setUri] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    avatarUriLater(avatar).then((u) => alive && setUri(u));
    return () => {
      alive = false;
    };
  }, [avatar]);
  return uri ? <img src={uri} alt="" draggable={false} /> : null;
}
