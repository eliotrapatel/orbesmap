import "../../styles/avatar.css";
import { useCallback, useState } from "react";
import { useStore } from "../../lib/store";
import { SUPABASE_URL } from "../../lib/supabase";
import { avatarUrl, initialOf, isPictograph } from "../../lib/avatar";

/** What goes INSIDE a bubble (the container keeps its own element, classes and aria): the letter ("" = a person mark), and the photo over it.
 *  The letter stays under the photo: it shows while the photo loads and when it fails to load. */
export function AvatarFace({ letter, src }: { letter: string; src?: string | null }) {
  // WHICH src loaded / failed (a key on the <img> would not reset this state): a new src starts hidden again
  const [loaded, setLoaded] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [now, setNow] = useState<string | null>(null);
  // already in the HTTP cache (the « Mon compte » button remounts often): shown at once, without the fade
  const ref = useCallback(
    (img: HTMLImageElement | null) => {
      if (src && img?.complete && img.naturalWidth) {
        setNow(src);
        setLoaded(src);
      }
    },
    [src],
  );
  return (
    <>
      {letter ? (
        <span className={"av-l" + (isPictograph(letter) ? " is-pic" : "")} aria-hidden="true" translate="no">{letter}</span>
      ) : (
        // no name and no e-mail: a quiet person mark, never a stray dot
        <svg className="av-who" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <circle cx="12" cy="8.6" r="3.6" />
          <path d="M5.2 19.4c.9-3.4 3.6-5.3 6.8-5.3s5.9 1.9 6.8 5.3" />
        </svg>
      )}
      {src && failed !== src && (
        <img
          key={src}
          ref={ref}
          className={"av-img" + (loaded === src ? " is-in" : "") + (now === src ? " is-now" : "")}
          src={src}
          alt=""
          decoding="async"
          draggable={false}
          referrerPolicy="no-referrer"
          onLoad={() => setLoaded(src)}
          onError={() => setFailed(src)}
        />
      )}
    </>
  );
}

/** This account's letter and photo URL (null: no photo, signed out, or before supabase/saas-17.sql) */
export function useMyAvatar(): { letter: string; src: string | null } {
  const name = useStore((s) => (s.profile.name as string) || "");
  const email = useStore((s) => s.session?.user.email) || "";
  const uid = useStore((s) => s.session?.user.id) || null;
  const avatar = useStore((s) => s.profile.avatar);
  return { letter: initialOf(name, email), src: avatarUrl(SUPABASE_URL, { avatar }, uid) };
}
